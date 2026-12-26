//! capture：扫描会话文件、把变了的存进 store，以及后台模式下"会话文件有变化"的信号（`Changes`）。
//! 存进去之后做什么（推远端、预热缓存）由调用方定，这里不管。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use notify::{EventKind, RecursiveMode, Watcher};
use rust_i18n::t;
use walkdir::{DirEntry, WalkDir};

use harl_core::import::Session;
use harl_core::normalize::{self, copilot, homes};
use harl_core::store::{self, Outcome, Store};

use crate::term::{human_bytes, warn};

/// 扫到的一个会话文件：source key 和目录遍历时顺手拿到的 size/mtime（Windows 上不用再 stat 一次）
pub struct Found {
    source: String,
    size: u64,
    mtime: DateTime<Utc>,
}

/// roots 为空时用各 provider 的标准位置
pub fn roots_or_default(roots: &[PathBuf]) -> Result<Vec<PathBuf>> {
    Ok(if roots.is_empty() {
        normalize::default_roots(&dirs::home_dir().context(t!("main.no_home"))?)
    } else {
        roots.to_vec()
    })
}

/// 常驻进程监听的根：命令行给了就一直用这些；没给就是各 provider 的默认根，隔一阵重新找一次，
/// 之后才装上的 agent（先装 harl 再装 Codex）、后来才起来的 WSL 发行版不用重启就能采到
pub enum Roots {
    Given(Vec<PathBuf>),
    Default,
}

impl Roots {
    pub fn from_args(roots: &[PathBuf]) -> Self {
        if roots.is_empty() { Self::Default } else { Self::Given(roots.to_vec()) }
    }

    pub fn resolve(&self) -> Result<Vec<PathBuf>> {
        match self {
            Self::Given(r) => Ok(r.clone()),
            Self::Default => roots_or_default(&[]),
        }
    }

    /// 根会不会变：只有默认根要重新找
    pub fn rescans(&self) -> bool {
        matches!(self, Self::Default)
    }
}

/// 是不是要归档的文件：`.jsonl` 看名字就行；`.json` 到处都是，只收把会话存成 `.json` 的 provider 认的
fn is_session_path(p: &Path) -> bool {
    match p.file_name().and_then(|n| n.to_str()) {
        Some(name) if name.ends_with(".json") => {
            normalize::provider_of(&store::source_key(p)).is_some_and(|pr| !pr.by_line())
        }
        name => name.is_some_and(store::is_session_file),
    }
}

/// 递归找出所有会话文件（.jsonl、.jsonl.zstd 和 Copilot Chat 的 .json，包含子 agent 目录），按 source 去重：
/// 同一个文件不管从哪个 root、用什么写法找到都只算一个
pub fn discover(roots: &[PathBuf]) -> Vec<Found> {
    let mut files: Vec<Found> = roots
        .iter()
        .flat_map(|root| {
            // VS Code 的 workspaceStorage 里大多是别的扩展的东西，几万个文件，不进去翻
            let wanted = |e: &DirEntry| !(e.file_type().is_dir() && copilot::is_unrelated_dir(&slashed(e.path())));
            WalkDir::new(root).into_iter().filter_entry(wanted).filter_map(Result::ok)
        })
        .filter(|e| e.file_type().is_file() && is_session_path(e.path()))
        .filter_map(|e| {
            let source = store::source_key(e.path());
            match e.metadata() {
                Ok(m) => {
                    let mtime = m.modified().map(DateTime::<Utc>::from).unwrap_or_else(|_| Utc::now());
                    Some(Found { source, size: m.len(), mtime })
                }
                Err(err) => {
                    warn(t!("main.skip", source = source, error = err));
                    None
                }
            }
        })
        .collect();
    files.sort_by(|a, b| a.source.cmp(&b.source));
    files.dedup_by(|a, b| a.source == b.source);
    // workspace.json 只为知道会话的工作目录：没聊过天的 workspace 不要
    let used: HashSet<String> = files.iter().filter_map(|f| copilot::workspace_file(&f.source)).collect();
    files.retain(|f| !copilot::is_workspace_file(&f.source) || used.contains(&f.source));
    files
}

fn slashed(p: &Path) -> String {
    normalize::slashed(&p.to_string_lossy())
}

/// 一次 capture 的结果
pub struct Captured {
    discovered: usize,
    new: usize,
    changed: usize,
    unchanged: usize,
    unknown: usize,
    failed: usize,
    pub done: store::Committed,
}

impl Captured {
    /// 这次有没有存进新快照
    pub fn wrote(&self) -> bool {
        self.new + self.changed > 0
    }
}

impl std::fmt::Display for Captured {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "discovered {}  new {}  changed {}  unchanged {}  unknown {}  failed {}  |  {} new chunks, {} raw → pack {}",
            self.discovered,
            self.new,
            self.changed,
            self.unchanged,
            self.unknown,
            self.failed,
            self.done.new_chunks,
            human_bytes(self.done.stored_bytes),
            self.done
                .pack
                .as_ref()
                .map(|(name, bytes)| format!(
                    "{name} ({} of {} logical)",
                    human_bytes(*bytes),
                    human_bytes(self.done.logical)
                ))
                .unwrap_or_else(|| "-".into())
        )
    }
}

/// 把 discover 出来的文件存进 store。目录遍历放在外面做，后台 capture 时不用拿着 Store 的锁扫盘
pub fn capture(store: &mut Store, files: &[Found]) -> Result<Captured> {
    let (mut new, mut changed, mut unchanged, mut unknown, mut failed) = (0usize, 0usize, 0usize, 0usize, 0usize);
    let mut batch = store.batch()?;

    for f in files {
        let Some(provider) = normalize::provider_of(&f.source) else {
            unknown += 1;
            continue;
        };
        // size/mtime 没变就不读
        if batch.unchanged_by_stat(&f.source, f.size, f.mtime) {
            unchanged += 1;
            continue;
        }
        // 活跃会话只是追加：接着上次的位置读。接不上（文件被重写过）就整份读
        let appended = match batch.read_from(&f.source, f.size).map(|from| store::read_source_from(&f.source, from)) {
            Some(Ok(bytes)) => batch.put_appended(provider.name, &f.source, f.mtime, f.size, &bytes)?,
            // 读不了的话下面整份读时会报
            Some(Err(_)) | None => None,
        };
        let outcome = match appended {
            Some(o) => o,
            None => match store::read_source(&f.source) {
                Ok(bytes) => batch.put_snapshot(provider.name, &f.source, f.mtime, f.size, &bytes)?,
                // 单个文件读不了（权限、正被独占写、已删除……）只跳过它，不让整批白做
                Err(e) => {
                    warn(t!("main.skip", source = f.source, error = e));
                    failed += 1;
                    continue;
                }
            },
        };
        match outcome {
            Outcome::New => new += 1,
            Outcome::Changed => changed += 1,
            Outcome::Unchanged => unchanged += 1,
        }
    }

    let done = batch.commit()?;
    Ok(Captured { discovered: files.len(), new, changed, unchanged, unknown, failed, done })
}

/// 导入只有统计的会话（见 `harl_core::import`）：一行一个。有一行不对就整份不导。
/// 同一个会话再导一次是换成新的那行。返回 (文件里几个, 其中新存了几个)
pub fn import(store: &mut Store, file: &Path) -> Result<(usize, usize)> {
    let text = std::fs::read_to_string(file).with_context(|| file.display().to_string())?;
    let mut sessions = Vec::new();
    let mut sources = HashSet::new();
    for (i, line) in text.lines().enumerate().filter(|(_, l)| !l.trim().is_empty()) {
        let at = || format!("{}:{}", file.display(), i + 1);
        let s = Session::parse(line.as_bytes()).with_context(at)?;
        anyhow::ensure!(sources.insert(s.source()), "{}: {} appears twice", at(), s.source());
        sessions.push((s, line));
    }
    let mut batch = store.batch()?;
    let mut wrote = 0;
    for (s, line) in &sessions {
        let bytes = format!("{line}\n").into_bytes();
        let size = bytes.len() as u64;
        if !matches!(batch.put_snapshot(s.provider(), &s.source(), s.last_ts(), size, &bytes)?, Outcome::Unchanged) {
            wrote += 1;
        }
    }
    batch.commit()?;
    Ok((sessions.len(), wrote))
}

/// 变化后安静这么久才算一轮：会话文件是一行行追加的，一轮对话会连续写很多次
const QUIET: Duration = Duration::from_secs(2);
/// 一直在写（长任务）时最多攒这么久也放行一次
const MAX_DELAY: Duration = Duration::from_secs(15);
/// 收不到变化通知的根目录（WSL 的 9P 共享、WSL 里挂的 Windows 盘）隔这么久轮询一次
const POLL: Duration = Duration::from_secs(30);

/// roots 下会话文件的变化信号，已防抖。监听器跟着它活：丢掉就不再有信号
pub struct Changes {
    rx: mpsc::Receiver<()>,
    _watchers: (notify::RecommendedWatcher, notify::PollWatcher),
}

impl Changes {
    /// 开始监听。跨 WSL / Windows 的根收不到系统通知，改用轮询；两种监听发到同一个 channel。
    /// 单个根监听不了只警告；监听器本身建不起来才是错误
    pub fn watch(roots: &[PathBuf]) -> Result<Self> {
        let (tx, rx) = mpsc::channel();
        let watchers = notify::recommended_watcher(on_change(tx.clone())).and_then(|n| {
            Ok((n, notify::PollWatcher::new(on_change(tx), notify::Config::default().with_poll_interval(POLL))?))
        });
        let (mut native, mut poller) =
            watchers.map_err(|e| anyhow::anyhow!("{}", t!("serve.watcher_failed", error = e)))?;
        for r in roots.iter().filter(|r| r.is_dir()) {
            let w: &mut dyn Watcher = if homes::is_foreign(r) { &mut poller } else { &mut native };
            if let Err(e) = w.watch(r, RecursiveMode::Recursive) {
                warn(t!("serve.watch_failed", path = r.display(), error = e));
            }
        }
        Ok(Self { rx, _watchers: (native, poller) })
    }

    /// 阻塞到有变化，再等到安静 QUIET 或者累计 MAX_DELAY：Some(true)。
    /// 过了 `idle` 一直没变化：Some(false)。None 表示不会再有信号了
    pub fn wait(&self, idle: Duration) -> Option<bool> {
        match self.rx.recv_timeout(idle) {
            Ok(()) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => return Some(false),
            Err(mpsc::RecvTimeoutError::Disconnected) => return None,
        }
        let start = Instant::now();
        while start.elapsed() < MAX_DELAY && self.rx.recv_timeout(QUIET).is_ok() {}
        Some(true)
    }
}

/// 会话文件有变化就往 tx 发一个信号
fn on_change(tx: mpsc::Sender<()>) -> impl notify::EventHandler {
    move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if matches!(ev.kind, EventKind::Access(_)) {
            return;
        }
        if ev.paths.iter().any(|p| is_session_path(p)) {
            let _ = tx.send(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// VS Code 的目录里只收会话，和真有会话的 workspace 的 workspace.json
    #[test]
    fn vscode_storage_is_filtered() {
        let dir = std::env::temp_dir().join(format!("harl-vscode-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("Code/User/workspaceStorage");
        for rel in [
            "w1/workspace.json",
            "w1/state.json",
            "w1/chatSessions/s1.json",
            "w1/chatSessions/s2.jsonl",
            "w1/some.extension/data.jsonl",
            "w2/workspace.json",
        ] {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "{}").unwrap();
        }
        let files = discover(std::slice::from_ref(&root));
        let base = store::source_key(&root);
        let found: Vec<&str> = files.iter().filter_map(|f| f.source.strip_prefix(base.as_str())).collect();
        assert_eq!(found, ["/w1/chatSessions/s1.json", "/w1/chatSessions/s2.jsonl", "/w1/workspace.json"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
