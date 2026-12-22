//! 工作目录 → 它所在的 git 仓库，认的是远端地址（origin，没有 origin 就第一个远端），写成统一的形式
//! `github.com/Owner/name`。同一个仓库的各个 clone、各个 worktree（`git worktree` 建在哪儿都行）都认成同一个，
//! 仪表盘按它把目录归成一个项目，选了要上传的项目也按它认，不用把每个目录都列出来。
//!
//! 目录删掉以后就读不到 `.git` 了（用完即删的 worktree 尤其如此），所以认出来的结果记在
//! `<data_dir>/repos.json`：目录还在时记下（记的是 `.git` 所在的那一层），删了之后往上逐层查它，查到还在的那一层就再认。
//! 地址只在本机用：上传的始终是用户起的项目名。

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use harl_core::normalize::path_key;

/// 远端地址 → `host/路径`：去掉协议、用户名、端口和结尾的 `.git`，主机名小写，路径的大小写原样留着
/// （比较时不分大小写）。本地路径当远端的（`/srv/git/x`、`C:/repos/x`）认不出是哪个仓库，返回 None
pub fn normalize(url: &str) -> Option<String> {
    let url = url.trim();
    let (host, path) = if let Some((_, rest)) = url.split_once("://") {
        rest.split_once('/')?
    } else if let Some((host, path)) = url.split_once(':')
        // `C:/x`、`C:\x` 是本地盘符，不是 `host:path`
        && !(host.len() == 1 && host.chars().all(|c| c.is_ascii_alphabetic()))
        && !host.contains('/')
    {
        (host, path)
    } else {
        // 已经是 `host/路径` 的写法（配置里手写的）：主机名得像个域名
        let (host, path) = url.split_once('/')?;
        let domain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-');
        if !host.contains('.') || host.starts_with('.') || !host.chars().all(domain) {
            return None;
        }
        (host, path)
    };
    let host = host.rsplit('@').next()?;
    let host = host.split(':').next()?.to_ascii_lowercase();
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path).trim_end_matches('/');
    if host.is_empty() || path.is_empty() {
        return None;
    }
    Some(format!("{host}/{path}"))
}

/// 两个统一过的地址是不是同一个仓库
pub fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// 地址最后一段：默认的项目名
pub fn name_of(repo: &str) -> &str {
    repo.rsplit('/').next().unwrap_or(repo)
}

/// 从 `dir` 往上找 `.git`，读它（worktree 和子模块顺着指向找到真正的仓库）的远端地址
pub fn origin_of(dir: &Path) -> Option<String> {
    dir.ancestors().find(|d| has_git(d)).and_then(origin_at)
}

/// `dir` 是不是一个仓库的根。空壳的 `.git` 目录（仓库删剩下的）git 自己也不认，接着往上找
fn has_git(dir: &Path) -> bool {
    let g = dir.join(".git");
    g.is_file() || g.join("HEAD").exists() || g.join("config").exists()
}

/// `root` 下的 `.git` 的远端地址
fn origin_at(root: &Path) -> Option<String> {
    let config = std::fs::read_to_string(common_dir(&git_dir(root)?).join("config")).ok()?;
    remote_url(&config).and_then(|u| normalize(&u))
}

/// `root` 下的 `.git`：目录就是它；文件（worktree、子模块）里写着 `gitdir: <路径>`
fn git_dir(root: &Path) -> Option<PathBuf> {
    let g = root.join(".git");
    if g.is_file() {
        let text = std::fs::read_to_string(&g).ok()?;
        let to = text.lines().find_map(|l| l.strip_prefix("gitdir:"))?.trim();
        return Some(root.join(to));
    }
    Some(g)
}

/// worktree 的 gitdir 里有 `commondir` 指回主仓库的 `.git`；配置在那边
fn common_dir(git: &Path) -> PathBuf {
    match std::fs::read_to_string(git.join("commondir")) {
        Ok(rel) => git.join(rel.trim()),
        Err(_) => git.to_path_buf(),
    }
}

/// git 配置里 origin 的 url；没有 origin 就第一个有 url 的远端
fn remote_url(config: &str) -> Option<String> {
    let mut section: Option<String> = None;
    let mut found: Vec<(String, String)> = Vec::new();
    for line in config.lines() {
        let line = line.trim();
        if let Some(head) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            // `[remote "origin"]` → Some("origin")；别的段 → None
            section = head.trim().strip_prefix("remote").map(|r| r.trim().trim_matches('"').to_string());
            continue;
        }
        let Some(remote) = &section else { continue };
        if let Some((k, v)) = line.split_once('=')
            && k.trim().eq_ignore_ascii_case("url")
        {
            found.push((remote.clone(), v.trim().trim_matches('"').to_string()));
        }
    }
    let origin = found.iter().position(|(r, _)| r == "origin").unwrap_or(0);
    found.into_iter().nth(origin).map(|(_, u)| u)
}

/// 同一个目录多久之内不再重新认一次：仪表盘每次刷新都要把全部会话过一遍
const FRESH: Duration = Duration::from_secs(300);

/// 一个路径所在的仓库
#[derive(Clone)]
struct Repo {
    /// `.git` 所在目录的键；从 repos.json 查到的是记下的那一层
    root: String,
    /// 远端地址；没有远端、读不了就是 None
    origin: Option<String>,
}

/// 带缓存的认法。`of` 线程安全，serve 里各个请求共用一个
pub struct Repos {
    file: Option<PathBuf>,
    /// 目录的键 → 认出来的仓库；落盘的那份
    known: Mutex<BTreeMap<String, String>>,
    /// 进程内的：路径的键 → (什么时候认的, 结果)，没认出来的也记，免得反复去读。经过的每一层都记，
    /// 同一个仓库里的几千个路径只有各自的那几层要碰文件
    recent: Mutex<HashMap<String, (Instant, Option<Repo>)>>,
}

impl Repos {
    /// 读 `<data_dir>/repos.json`；没有或读不了就从空的开始
    pub fn open(data_dir: &Path) -> Self {
        let file = data_dir.join("repos.json");
        let known = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { file: Some(file), known: Mutex::new(known), recent: Mutex::default() }
    }

    /// 这个工作目录属于哪个仓库
    pub fn of(&self, cwd: &str) -> Option<String> {
        self.find(cwd)?.origin
    }

    /// 认仓库用的标识：远端地址，没有远端的仓库是它的目录。文件的路径也行
    pub fn id_of(&self, path: &str) -> Option<String> {
        self.find(path).map(|r| r.origin.unwrap_or(r.root))
    }

    /// 从 `path` 往上逐层找：有 `.git` 的那一层就是；已经不在了的层查记下的
    fn find(&self, path: &str) -> Option<Repo> {
        if path_key(path).is_empty() {
            return None;
        }
        let mut recent = self.recent.lock().unwrap_or_else(|p| p.into_inner());
        let mut passed = Vec::new();
        let mut hit = None;
        for dir in Path::new(path).ancestors() {
            let key = path_key(&dir.to_string_lossy());
            if let Some((at, r)) = recent.get(&key)
                && at.elapsed() < FRESH
            {
                hit = r.clone();
                break;
            }
            passed.push(key.clone());
            if has_git(dir) {
                let origin = origin_at(dir);
                if let Some(repo) = &origin {
                    self.remember(&key, repo);
                }
                hit = Some(Repo { root: key, origin });
                break;
            }
            let known = || self.known.lock().unwrap_or_else(|p| p.into_inner()).get(&key).cloned();
            if !dir.exists()
                && let Some(repo) = known()
            {
                hit = Some(Repo { root: key, origin: Some(repo) });
                break;
            }
        }
        let now = Instant::now();
        recent.extend(passed.into_iter().map(|key| (key, (now, hit.clone()))));
        hit
    }

    fn remember(&self, key: &str, repo: &str) {
        let mut known = self.known.lock().unwrap_or_else(|p| p.into_inner());
        if known.get(key).map(String::as_str) == Some(repo) {
            return;
        }
        known.insert(key.to_string(), repo.to_string());
        let Some(file) = &self.file else { return };
        // 写不了缓存不影响这一次的结果
        if let Ok(bytes) = serde_json::to_vec(&*known) {
            let tmp = file.with_extension("json.tmp");
            if std::fs::write(&tmp, bytes).is_ok() {
                let _ = std::fs::rename(&tmp, file);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_addresses_normalize() {
        let want = Some("github.com/Jannchie/harl".to_string());
        for url in [
            "https://github.com/Jannchie/harl.git",
            "https://github.com/Jannchie/harl",
            "https://user:token@GitHub.com/Jannchie/harl/",
            "git@github.com:Jannchie/harl.git",
            "ssh://git@github.com:22/Jannchie/harl.git",
            "git://github.com/Jannchie/harl",
            "github.com/Jannchie/harl",
        ] {
            assert_eq!(normalize(url), want, "{url}");
        }
        assert_eq!(
            normalize("git@gitlab.example.com:group/sub/proj.git").as_deref(),
            Some("gitlab.example.com/group/sub/proj")
        );
        for local in ["/srv/git/harl", "C:/repos/harl", r"C:\repos\harl", "../harl", "harl", ""] {
            assert_eq!(normalize(local), None, "{local}");
        }
        assert!(same("github.com/Jannchie/harl", "github.com/jannchie/HARL"));
        assert_eq!(name_of("github.com/Jannchie/harl"), "harl");
    }

    #[test]
    fn origin_first_then_any_remote() {
        let config = "[core]\n\tbare = false\n[remote \"upstream\"]\n\turl = https://github.com/a/up.git\n[remote \"origin\"]\n\turl = git@github.com:a/mine.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n";
        assert_eq!(remote_url(config).as_deref(), Some("git@github.com:a/mine.git"));
        let only = "[remote \"fork\"]\n\turl = https://github.com/a/fork\n";
        assert_eq!(remote_url(only).as_deref(), Some("https://github.com/a/fork"));
        assert_eq!(remote_url("[core]\n\tbare = false\n"), None);
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harl-repo-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 主仓库、建在别处的 worktree、仓库里的子目录，都认成同一个
    #[test]
    fn clones_and_worktrees_are_one_repo() {
        let root = temp("worktree");
        let main = root.join("harl");
        std::fs::create_dir_all(main.join(".git/worktrees/wt")).unwrap();
        std::fs::write(main.join(".git/config"), "[remote \"origin\"]\n\turl = git@github.com:Jannchie/harl.git\n")
            .unwrap();
        std::fs::write(main.join(".git/worktrees/wt/commondir"), "../..\n").unwrap();
        let wt = root.join("elsewhere/wt");
        std::fs::create_dir_all(wt.join("src")).unwrap();
        std::fs::write(wt.join(".git"), format!("gitdir: {}\n", main.join(".git/worktrees/wt").display())).unwrap();
        std::fs::create_dir_all(main.join("crates/x")).unwrap();

        let repos = Repos::open(&root);
        let want = Some("github.com/Jannchie/harl".to_string());
        for dir in [main.clone(), main.join("crates/x"), wt.clone(), wt.join("src")] {
            assert_eq!(repos.of(&dir.to_string_lossy()), want, "{}", dir.display());
        }
        assert_eq!(repos.of(&root.join("elsewhere").to_string_lossy()), None);

        // 删掉 worktree 之后，新开的进程查记下的
        std::fs::remove_dir_all(&wt).unwrap();
        assert_eq!(Repos::open(&root).of(&wt.to_string_lossy()), want);
        assert_eq!(Repos::open(&root).of(&wt.join("src/x.rs").to_string_lossy()), want);
        // 从没认过、已经删掉的仓库内目录：往上找还在的那层
        assert_eq!(Repos::open(&root).of(&main.join(".claude/worktrees/gone").to_string_lossy()), want);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 没有远端的仓库：仪表盘不按仓库归，但认得出是同一个地方；文件的路径也能认
    #[test]
    fn repositories_without_a_remote() {
        let root = temp("local");
        std::fs::create_dir_all(root.join("a/.git")).unwrap();
        std::fs::create_dir_all(root.join("a/src")).unwrap();
        std::fs::write(root.join("a/.git/config"), "[core]\n\tbare = false\n").unwrap();
        std::fs::write(root.join("a/src/x.rs"), "").unwrap();
        let repos = Repos::open(&root);
        let file = root.join("a/src/x.rs");
        assert_eq!(repos.of(&file.to_string_lossy()), None);
        assert_eq!(repos.id_of(&file.to_string_lossy()), Some(path_key(&root.join("a").to_string_lossy())));
        // 只剩个空壳的 `.git` 不是仓库
        std::fs::create_dir_all(root.join("b/.git/info")).unwrap();
        assert_eq!(repos.id_of(&root.join("b").to_string_lossy()), None);
        let _ = std::fs::remove_dir_all(&root);
    }
}
