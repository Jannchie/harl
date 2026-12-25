//! `harl serve` / `harl agent` 的常驻部分：监听会话目录增量 capture、后台同步、预热派生缓存、
//! 往 harl cloud 上传统计汇总、自动更新；有 UI 时再起 HTTP（`serve`）。
//!
//! Store 不是 Sync（rusqlite）。写的一方（capture、同步）共用放在 Mutex 里的那个句柄；
//! 读的一方（HTTP 请求、预热）从读句柄池借（`serve::Pool`）。
//! 后台线程监听会话目录，有变化就增量 capture：扫盘不拿锁，只有写快照时拿锁（增量时很快）。

use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use anyhow::Result;
use rust_i18n::t;

use harl_core::normalize;
use harl_core::store::{Record, Store};

use crate::capture::{self, Changes, Roots};
use crate::cloud;
use crate::config::{self, UpdateConfig};
use crate::derived;
use crate::search;
use crate::serve::{self, Http, Pool};
use crate::sync::{self, Remote};
use crate::term::{human_bytes, warn};
use crate::update::{self, Updater};

/// 写句柄：capture、同步共用
type Shared = Arc<Mutex<Store>>;

fn capture_now(state: &Shared, roots: &[PathBuf], after: &AfterCapture) {
    let files = capture::discover(roots);
    let res = {
        let mut store = state.lock().unwrap_or_else(|p| p.into_inner());
        capture::capture(&mut store, &files)
    };
    match res {
        Ok(c) if c.wrote() => {
            println!("capture  {c}");
            if let Some(kick) = &after.kick {
                let _ = kick.send(());
            }
            if let Some(index) = &after.index {
                let _ = index.send(());
            }
            if let Some(pool) = &after.warm {
                warm(pool, c.done.records);
            }
        }
        Ok(_) => {}
        Err(e) => warn(t!("serve.capture_failed", error = e : {:#})),
    }
}

/// 全部最新快照；启动时预热用
fn live_records(pool: &Pool) -> Vec<Record> {
    match pool.get().and_then(|store| {
        let m = store.manifest();
        pool.put(store);
        m
    }) {
        Ok(m) => normalize::live(m.latest.values().cloned()),
        Err(e) => {
            warn(t!("serve.warm_failed", error = e : {:#}));
            Vec::new()
        }
    }
}

/// 把这些快照的 stats 和 head 预先算好进缓存（index.db 和进程内都有），页面打开时就不用等。
/// 用读句柄，不挡 capture 也不挡 API 请求；已缓存的只是一次查表。没缓存的并行算（`derived::prime`）。
/// 预热完、到时间了顺手清掉 index.db 里用不上的派生缓存（`derived::gc_if_due`：启动那一轮之后一次，之后每几个小时一次）
fn warm(pool: &Pool, recs: Vec<Record>) {
    let store = match pool.get() {
        Ok(s) => s,
        Err(e) => {
            warn(t!("serve.warm_failed", error = e : {:#}));
            return;
        }
    };
    match derived::prime(&store, &recs) {
        Ok(failed) => {
            for (source, e) in failed {
                warn(t!("serve.stats_failed", source = source, error = e : {:#}));
            }
        }
        Err(e) => warn(t!("serve.warm_failed", error = e : {:#})),
    }
    match derived::gc_if_due(&store, &recs) {
        Ok(Some(gc)) if gc.deleted + gc.legacy > 0 => {
            println!("gc  {}", t!("serve.gc_done", removed = gc.deleted + gc.legacy, kept = gc.kept))
        }
        Ok(_) => {}
        Err(e) => warn(t!("serve.gc_failed", error = e : {:#})),
    }
    pool.put(store);
}

/// serve 的后台线程：启动时建一遍搜索索引，之后 capture 写了东西就补
fn index_loop(store: Store, rx: mpsc::Receiver<()>) {
    let mut indexer = search::Indexer::default();
    let mut first = true;
    loop {
        let start = std::time::Instant::now();
        match indexer.round(&store, true) {
            Ok(built) => {
                for (rec, e) in built.failed {
                    warn(t!("serve.index_failed", source = rec.source, error = e : {:#}));
                }
                if first && built.sources > 0 {
                    let secs = start.elapsed().as_secs();
                    println!("search  {}", t!("serve.indexed", n = built.sources, secs = secs));
                }
                first = false;
            }
            Err(e) => warn(t!("serve.index_failed", source = "search.db", error = e : {:#})),
        }
        // 断开（没有 capture 的线程）就只按时间来
        if let Err(mpsc::RecvTimeoutError::Disconnected) = rx.recv_timeout(search::INDEX_EVERY) {
            std::thread::sleep(search::INDEX_EVERY);
        }
        while rx.try_recv().is_ok() {}
    }
}

/// capture 写了新快照之后做什么
struct AfterCapture {
    /// 叫醒同步线程，尽快推上去
    kick: Option<mpsc::Sender<()>>,
    /// 预先算好统计和会话头（有 UI 时才值得），用这个池里的读句柄
    warm: Option<Arc<Pool>>,
    /// 叫醒搜索索引线程（有 UI 时才有）
    index: Option<mpsc::Sender<()>>,
}

/// 后台线程：启动时 capture 一次，然后监听 roots，会话文件有变化就（防抖后）增量 capture。
/// 监听器建不起来时先照常 capture 一次，再返回错误：agent 据此非零退出交给守护者退避重启，serve 只警告
/// 默认根隔这么久重新找一次（见 `capture::Roots`）
const RESCAN: Duration = Duration::from_secs(300);

fn watch(state: Shared, given: Roots, after: AfterCapture) -> Result<()> {
    let mut roots = given.resolve()?;
    let changes = Changes::watch(&roots);
    capture_now(&state, &roots, &after);
    if let Some(pool) = &after.warm {
        warm(pool, live_records(pool));
    }
    let mut changes = changes?;
    loop {
        match changes.wait(RESCAN) {
            None => return Ok(()),
            Some(true) => capture_now(&state, &roots, &after),
            // 安静下来之后，之前接着读的文件还欠一次整份核对
            Some(false) if state.lock().unwrap_or_else(|p| p.into_inner()).recheck_due() => {
                capture_now(&state, &roots, &after)
            }
            Some(false) if given.rescans() => {
                let Ok(now) = given.resolve() else { continue };
                if now == roots {
                    continue;
                }
                // 先换监听再扫：扫的同时新根里的写入也能收到。换不了就留着旧的，下一轮再试
                match Changes::watch(&now) {
                    Ok(c) => {
                        changes = c;
                        roots = now;
                        capture_now(&state, &roots, &after);
                    }
                    Err(e) => warn(format!("{e:#}")),
                }
            }
            Some(false) => {}
        }
    }
}

/// 两轮上传之间隔多久；进程启动后先等一会儿，让第一轮 capture 先写完
const CLOUD_INTERVAL: Duration = Duration::from_secs(300);
const CLOUD_START_DELAY: Duration = Duration::from_secs(30);

/// 后台上传到 harl cloud：登录着就每隔一阵把统计汇总推一轮（只推变了的小时），没登录就空转——
/// 每轮都重新看凭据和配置里选了的项目，所以 `harl cloud login` / `logout`、`harl cloud project add` / `remove`
/// 之后不用重启。用自己的读句柄，不挡 capture。
/// `keep_parsed`：有页面时解析好的统计本来就留着给请求用；只采集时推完就放掉
fn cloud_loop(store: Store, keep_parsed: bool) {
    let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => return warn(t!("cloud.upload_failed", error = e)),
    };
    // 同一个错（断网、令牌被吊销）每五分钟报一遍没有意义：只在它变了的时候说
    let mut last_error = String::new();
    std::thread::sleep(CLOUD_START_DELAY);
    loop {
        let round = cloud::credentials(store.root()).and_then(|cred| match cred {
            // 没登录就不去算快照
            None => Ok(None),
            Some(_) => {
                // 配置这时候读不出来（正改到一半、写错了）就跳过这一轮：宁可晚传，不能把项目行当成没选给清掉
                let projects = chosen_projects(store.root(), &config::load(store.root())?.cloud);
                rt.block_on(cloud::upload(store.root(), &derived::snapshots(&store)?, &projects))
            }
        });
        if !keep_parsed {
            derived::release();
        }
        match round {
            Ok(outcome) => {
                last_error.clear();
                if let Some(o) = outcome.filter(|o| !o.is_noop()) {
                    println!("cloud  {o}");
                }
            }
            Err(e) => {
                let message = format!("{e:#}");
                if message != last_error {
                    warn(t!("cloud.upload_failed", error = message));
                    last_error = message;
                }
            }
        }
        std::thread::sleep(CLOUD_INTERVAL);
    }
}

/// 合并小 pack：先让启动时那些活做完；有得合并就一批接一批，中间歇一下不和别人抢盘，合完了隔一阵再看
const COMPACT_START_DELAY: Duration = Duration::from_secs(120);
const COMPACT_PAUSE: Duration = Duration::from_secs(10);
const COMPACT_INTERVAL: Duration = Duration::from_secs(600);

fn compact_loop(store: Store) {
    std::thread::sleep(COMPACT_START_DELAY);
    loop {
        match store.compact() {
            Ok(Some(c)) => {
                let (before, after) = (human_bytes(c.before), human_bytes(c.after));
                println!("compact  {}", t!("serve.compacted", n = c.packs, before = before, after = after));
                std::thread::sleep(COMPACT_PAUSE);
            }
            Ok(None) => std::thread::sleep(COMPACT_INTERVAL),
            Err(e) => {
                warn(t!("serve.compact_failed", error = e : {:#}));
                std::thread::sleep(COMPACT_INTERVAL);
            }
        }
    }
}

pub struct Options {
    /// None：不起 HTTP，只采集（`harl agent`）
    pub http: Option<Http>,
    /// Some：后台监听这些目录并增量 capture
    pub watch_roots: Option<Roots>,
    /// Some：后台同步到远端
    pub remote: Option<Remote>,
    /// 新版本检查（UI 上提示）和自动更新
    pub update: UpdateConfig,
    /// 登录了 harl cloud 就在后台上传统计汇总
    pub cloud_upload: bool,
}

pub fn run(store: Store, opts: Options) -> Result<()> {
    if opts.cloud_upload {
        let (reader, keep_parsed) = (store.reopen()?, opts.http.is_some());
        std::thread::spawn(move || cloud_loop(reader, keep_parsed));
    }
    // 远端按 pack 名认有没有传过，配了同步就不合并（见 `store::compact`）
    if opts.remote.is_none() {
        let store = store.reopen()?;
        std::thread::spawn(move || compact_loop(store));
    }
    let state: Shared = Arc::new(Mutex::new(store));
    let kick = opts.remote.map(|remote| {
        let (tx, rx) = mpsc::channel();
        let state = state.clone();
        std::thread::spawn(move || sync::run_loop(remote, state, rx));
        tx
    });
    // 有 UI 才要读句柄池
    let pool = match &opts.http {
        Some(_) => Some(Arc::new(Pool::new(&state.lock().unwrap_or_else(|p| p.into_inner()))?)),
        None => None,
    };
    let index = match &pool {
        Some(pool) => {
            let (tx, rx) = mpsc::channel();
            let store = pool.get()?;
            std::thread::spawn(move || index_loop(store, rx));
            Some(tx)
        }
        None => None,
    };
    let after = AfterCapture { kick, warm: pool.clone(), index };
    let updater = Arc::new(Updater::new(opts.update.check));
    let auto = opts.update.auto && updater.can_self_update();
    let (Some(http), Some(pool)) = (opts.http, pool) else {
        // 只采集时没有 tokio runtime，自动更新单独起一个线程
        if auto {
            let (up, state) = (updater, state.clone());
            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build();
                match rt {
                    Ok(rt) => rt.block_on(auto_update(up, state)),
                    Err(e) => warn(t!("update.auto_failed", error = e)),
                }
            });
        }
        // 只采集：在当前线程监听；没有要监听的就只剩同步线程在跑
        // 监听不了就带着错误退出（非零），守护者会退避后重启；退出码 0 会让 harlw 当成正常停止
        return match opts.watch_roots {
            Some(roots) => watch(state, roots, after),
            None => loop {
                std::thread::park();
            },
        };
    };
    if let Some(roots) = opts.watch_roots {
        let state = state.clone();
        // 有 UI 时监听不了不退出：页面还能用，启动时已经 capture 过一次
        std::thread::spawn(move || {
            if let Err(e) = watch(state, roots, after) {
                warn(format!("{e:#}"));
            }
        });
    }
    let rt = tokio::runtime::Runtime::new()?;
    rt.block_on(async {
        if auto {
            tokio::spawn(auto_update(updater.clone(), state.clone()));
        }
        serve::listen(http, state, pool, updater).await
    })
}

/// 自动更新：等到装上新版本就重启
async fn auto_update(up: Arc<Updater>, state: Shared) {
    let version = update::auto(&up).await;
    println!("update  {}", t!("update.auto_installed", version = version));
    update::restart_holding(&state, up.exe())
}

/// 配置里选了要带着名字上传的项目，连同认仓库的办法（`crate::repo`，结果记在数据目录里）。
/// 后台循环、`harl cloud upload`、`harl cloud preview` 都用它，三处认出来的一样
pub fn chosen_projects(data_dir: &std::path::Path, c: &config::CloudConfig) -> cloud::Projects {
    let projects = cloud::Projects::new(c.project_dirs());
    let repos = std::sync::Arc::new(crate::repo::Repos::open(data_dir));
    projects.with_repos(c.project_repos(), std::sync::Arc::new(move |path: &str| repos.id_of(path)))
}
