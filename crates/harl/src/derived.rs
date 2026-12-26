//! 会话的派生数据：统计（`harl_core::stats`）和会话头（`head`）。快照不可变，所以按 tree 缓存，永不失效，只在口径版本变了时作废。
//!
//! 三层：index.db 的 `derived` 表（跨进程、跨重启）→ 进程内解析好的 `Snapshot`（省掉每次请求的反序列化）→
//! 活跃会话的续算检查点（`harl_core::resume`，新快照只是追加时接着算）。预热和 GC 的节奏也在这里。
//! 外面只需要 `snapshots`（全部最新快照连同派生数据）、`prime`（后台预热）、`gc_if_due` 和 `gc`。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use rust_i18n::t;

use harl_core::normalize::{self, Provider};
use harl_core::resume::{self, Checkpoint};
use harl_core::stats::{self, SessionStats};
use harl_core::store::{DerivedGc, Reader, Record, Store};

use crate::head::{self, Head};

/// `derived` 表里统计那一类的 kind
const STATS_KIND: &str = "stats";

/// index.db 里的派生缓存：kind 和本版本的口径版本。GC 只留这些版本
const KINDS: [(&str, u32); 2] = [(STATS_KIND, stats::STATS_VERSION), (head::KIND, head::HEAD_VERSION)];

/// 一个最新快照连同它的派生数据
#[derive(Clone)]
pub struct Snapshot {
    pub rec: Record,
    pub stats: Arc<SessionStats>,
    pub head: Arc<Head>,
}

/// 冷启动并行解析的线程上限
const PARSE_THREADS: usize = 8;

/// 进程内留着最近改过的几个源文件读完时的状态（见 harl_core::resume），按 (machine, source) 记。
/// 活跃会话每次 capture 换一个 tree，新快照只是追加时从这里接着算，不用把几十 MB 的 JSONL 从头归一化。
/// 每个检查点带着一份会话统计的中间状态，只留 mtime 最新的 CHECKPOINTS 个：正在写的会话总是最新的那几个
const CHECKPOINTS: usize = 32;
type Checkpoints = HashMap<(String, String), (DateTime<Utc>, Checkpoint)>;
static RESUME: Mutex<Option<Checkpoints>> = Mutex::new(None);

fn resume_memo() -> MutexGuard<'static, Option<Checkpoints>> {
    RESUME.lock().unwrap_or_else(|p| p.into_inner())
}

/// 取或算一个快照的统计
fn stats_for(store: &Store, provider: &Provider, rec: &Record) -> Result<SessionStats> {
    if let Some(s) = store.cached::<SessionStats>(STATS_KIND, stats::STATS_VERSION, &rec.tree)? {
        return Ok(s);
    }
    if !provider.by_line() {
        // 整份文件才能还原出一行一事件，会话头也要读全部：一次读出来两样都算
        let lines = provider.unfold(store.reader().lines(rec)?);
        head::keep(store, provider, rec, &lines);
        let s = resume::stats_of(provider, &rec.source, &lines)?;
        store.put_cached(STATS_KIND, stats::STATS_VERSION, &rec.tree, &s)?;
        return Ok(s);
    }
    let key = (rec.machine.clone(), rec.source.clone());
    // 拿出来算，算完放回去；两个线程同时算同一个源文件时，后到的那个从头算，结果一样
    let prev = resume_memo().as_mut().and_then(|m| m.remove(&key)).map(|(_, cp)| cp);
    let (s, cp) = resume::stats(&mut store.reader(), provider, rec, prev)?;
    if let Some(cp) = cp {
        let mut memo = resume_memo();
        let m = memo.get_or_insert_default();
        // 别的线程可能已经放进了更新的
        if m.get(&key).is_none_or(|(t, _)| *t <= rec.mtime) {
            m.insert(key, (rec.mtime, cp));
        }
        while m.len() > CHECKPOINTS {
            let oldest = m.iter().min_by_key(|(_, (t, _))| *t).map(|(k, _)| k.clone()).unwrap();
            m.remove(&oldest);
        }
    }
    store.put_cached(STATS_KIND, stats::STATS_VERSION, &rec.tree, &s)?;
    Ok(s)
}

/// 进程内的 (stats, head)，按 (tree, source) 记：tree 不可变，head 里有一部分从路径推出来，所以带上 source。
/// index.db 里的缓存是 JSON，几千个会话每次请求都反序列化一遍要一秒多；这里留着解析好的，每次 `snapshots` 后只留还活着的快照
type Parsed = (Arc<SessionStats>, Arc<Head>);
type Key = (String, String);
static PARSED: Mutex<Option<HashMap<Key, Parsed>>> = Mutex::new(None);

fn parsed_memo() -> MutexGuard<'static, Option<HashMap<Key, Parsed>>> {
    PARSED.lock().unwrap_or_else(|p| p.into_inner())
}

fn key_of(rec: &Record) -> Key {
    (rec.tree.clone(), rec.source.clone())
}

fn parse(store: &Store, reader: &mut Reader<'_>, rec: &Record) -> Result<Parsed> {
    let provider = provider_of(rec)?;
    let s = stats_for(store, provider, rec)?;
    Ok((Arc::new(s), Arc::new(head::head_for(store, reader, provider, rec))))
}

fn provider_of(rec: &Record) -> Result<&'static Provider> {
    normalize::by_name(&rec.provider).with_context(|| t!("main.no_normalizer", provider = rec.provider))
}

/// 全部最新快照（`normalize::live`）连同派生数据，顺序同 manifest。进程内有的直接用，没有的并行取或算，第一个出错就整体失败。
/// 没有 normalizer 的 provider（同步来的、更新版本才认识的）算不了统计，不在其中——和 `prime` 同一口径。
/// 拿着进程内缓存的锁做完：同时来的几个请求只算一次
pub fn snapshots(store: &Store) -> Result<Vec<Snapshot>> {
    let mut memo = parsed_memo();
    let mut recs = normalize::live(store.latest()?.into_values());
    recs.retain(|r| normalize::by_name(&r.provider).is_some());
    let have = memo.get_or_insert_default();
    // 只留还活着的快照。先淘汰再算：哪怕下面有快照一直算不出来，被取代的旧条目也不会越攒越多
    let live: HashSet<Key> = recs.iter().map(key_of).collect();
    have.retain(|k, _| live.contains(k));
    let todo: Vec<&Record> = recs.iter().filter(|r| !have.contains_key(&key_of(r))).collect();
    for (r, v) in parse_many(store, todo, true)? {
        have.insert(key_of(r), v?);
    }
    // 两台机器上同一路径、同一内容的快照 key 相同，共用一份
    recs.into_iter()
        .map(|rec| {
            let (stats, head) = have.get(&key_of(&rec)).cloned().expect("每个活着的快照上面都取到或算好了");
            Ok(Snapshot { rec, stats, head })
        })
        .collect()
}

/// 放掉进程内留着的解析结果。只采集的进程（`harl agent`）用：它没有页面要服务，每五分钟为上传算一轮，
/// 中间没必要把几千个会话的统计一直留在内存里——下一轮从 index.db 的缓存读回来，一秒左右
pub fn release() {
    *parsed_memo() = None;
}

/// 后台预热：算好（或从 index.db 读出）这些快照的 stats 和 head，并放进进程内缓存，第一次打开仪表盘也不用等。
/// 并行（`parse_many`）；已经在进程内缓存里的、没有 normalizer 的跳过。一个快照失败不影响别的，失败的连同错误返回
pub fn prime(store: &Store, recs: &[Record]) -> Result<Vec<(String, anyhow::Error)>> {
    let todo: Vec<&Record> = {
        let memo = parsed_memo();
        let mut seen = HashSet::new();
        recs.iter()
            .filter(|r| normalize::by_name(&r.provider).is_some())
            .filter(|r| memo.as_ref().is_none_or(|m| !m.contains_key(&key_of(r))))
            .filter(|r| seen.insert((r.tree.as_str(), r.source.as_str())))
            .collect()
    };
    let done = parse_many(store, todo, false)?;
    let mut failed = Vec::new();
    let mut memo = parsed_memo();
    let m = memo.get_or_insert_default();
    for (r, v) in done {
        match v {
            Ok(v) => {
                m.insert(key_of(r), v);
            }
            Err(e) => failed.push((r.source.clone(), e)),
        }
    }
    Ok(failed)
}

/// 并行取或算这些快照的 (stats, head)，每个快照各自的结果。冷启动时几千个会话每个都要查一次 index.db、反序列化一份 JSON，
/// 新快照要读 pack、归一化，单线程要好几秒。每个线程一条自己的 SQLite 连接（`reopen`）；大的先算，免得最后剩一个大文件拖着。
/// `stop_on_error` 时第一个出错后其余线程不再领新活，结果里只有已经做完的
fn parse_many<'r>(
    store: &Store,
    mut todo: Vec<&'r Record>,
    stop_on_error: bool,
) -> Result<Vec<(&'r Record, Result<Parsed>)>> {
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get()).min(PARSE_THREADS).min(todo.len());
    if threads <= 1 {
        let mut reader = store.reader();
        let mut out = Vec::with_capacity(todo.len());
        for r in todo {
            let v = parse(store, &mut reader, r);
            let stop = stop_on_error && v.is_err();
            out.push((r, v));
            if stop {
                break;
            }
        }
        return Ok(out);
    }
    todo.sort_by_key(|r| std::cmp::Reverse(r.size));
    let next = AtomicUsize::new(0);
    let failed = AtomicBool::new(false);
    // Store 不是 Sync（SQLite 连接），每个线程拿走自己的句柄
    let stores = (0..threads).map(|_| store.reopen()).collect::<Result<Vec<_>>>()?;
    let (next, failed, todo) = (&next, &failed, &todo);
    let results: Vec<Vec<_>> = std::thread::scope(|scope| {
        let workers: Vec<_> = stores
            .into_iter()
            .map(|store| {
                scope.spawn(move || {
                    let mut reader = store.reader();
                    let mut out = Vec::new();
                    while !failed.load(Ordering::Relaxed) {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(&r) = todo.get(i) else { break };
                        let v = parse(&store, &mut reader, r);
                        if stop_on_error && v.is_err() {
                            failed.store(true, Ordering::Relaxed);
                        }
                        out.push((r, v));
                    }
                    out
                })
            })
            .collect();
        workers.into_iter().map(|w| w.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    });
    Ok(results.into_iter().flatten().collect())
}

/// serve 里两次派生缓存 GC 之间至少隔这么久
const GC_EVERY: Duration = Duration::from_secs(6 * 3600);
/// 上一次 GC 的时间；None 是这个进程还没做过
static LAST_GC: Mutex<Option<Instant>> = Mutex::new(None);

/// serve 预热完顺手清过期的派生缓存（`Store::gc_derived`），到时间了才做，返回 None 表示这次没做。
/// 第一次要等启动时那一轮预热做完——全部最新快照都在 `recs` 里或已经在进程内缓存里——免得 GC 抢在预热前头拖慢首屏；
/// 之后每 GC_EVERY 一次，清掉期间被新快照取代的那些
pub fn gc_if_due(store: &Store, recs: &[Record]) -> Result<Option<DerivedGc>> {
    let mut last = LAST_GC.lock().unwrap_or_else(|p| p.into_inner());
    match *last {
        Some(t) if t.elapsed() < GC_EVERY => return Ok(None),
        Some(_) => {}
        None => {
            let live = normalize::live(store.manifest()?.latest.values().cloned());
            let memo = parsed_memo();
            let warmed: HashSet<(&str, &str)> = recs.iter().map(|r| (r.tree.as_str(), r.source.as_str())).collect();
            let done = live.iter().all(|r| {
                normalize::by_name(&r.provider).is_none()
                    || warmed.contains(&(r.tree.as_str(), r.source.as_str()))
                    || memo.as_ref().is_some_and(|m| m.contains_key(&key_of(r)))
            });
            if !done {
                return Ok(None);
            }
        }
    }
    *last = Some(Instant::now());
    drop(last);
    Ok(Some(gc(store)?))
}

/// 清掉用不上的派生缓存（`Store::gc_derived`）：只留本版本的口径、还在会话视图里的快照（`normalize::live`）
pub fn gc(store: &Store) -> Result<DerivedGc> {
    store.gc_derived(&KINDS, |latest| normalize::live(latest.values().cloned()).into_iter().map(|r| r.tree).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::two_sessions;

    // 会话追加后再取统计：从上一次的检查点接着算，结果和从头算一样
    #[test]
    fn appended_snapshot_resumes() {
        let (dir, mut store) = two_sessions();
        let src = "/h/.claude/projects/a/s1.jsonl";
        let rec_of = |store: &Store| store.latest().unwrap().into_values().find(|r| r.source == src).unwrap();
        let first = rec_of(&store);
        let p = normalize::by_name("claude-code").unwrap();
        stats_for(&store, p, &first).unwrap();
        let mut bytes = store.reader().reconstruct(&first).unwrap();
        bytes.extend_from_slice(
            br#"{"type":"user","uuid":"u9","promptId":"p9","timestamp":"2026-09-21T00:00:00Z","message":{"role":"user","content":"more"}}
{"type":"assistant","requestId":"r9","timestamp":"2026-09-21T00:00:05Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":7,"output_tokens":2},"content":[{"type":"text","text":"ok"}]}}
"#,
        );
        let mut batch = store.batch().unwrap();
        batch.put_snapshot("claude-code", src, Utc::now(), bytes.len() as u64, &bytes).unwrap();
        batch.commit().unwrap();
        let second = rec_of(&store);
        assert_ne!(first.tree, second.tree);
        let got = stats_for(&store, p, &second).unwrap();
        let (want, _) = resume::stats(&mut store.reader(), p, &second, None).unwrap();
        assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&want).unwrap());
        assert_eq!(got.turns, 2);
        let key = (second.machine.clone(), second.source.clone());
        assert_eq!(resume_memo().as_ref().unwrap()[&key].1.lines(), second.lines as usize);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // prime 并行算好放进进程内缓存；gc_if_due 预热完第一次就做，之后按时间节流；GC 只留当前版本 × 最新快照的行。
    // （「没预热完不做」不在这里测：别的测试的 two_sessions 内容相同，会并发往同一个进程内缓存里放同样的键）
    #[test]
    fn prime_then_gc() {
        let (dir, store) = two_sessions();
        let recs = normalize::live(store.latest().unwrap().into_values());
        store.put_cached(STATS_KIND, stats::STATS_VERSION - 1, &recs[0].tree, &"old").unwrap();
        store.put_cached(head::KIND, head::HEAD_VERSION, "0000", &"gone").unwrap();
        assert!(prime(&store, &recs).unwrap().is_empty());
        for r in &recs {
            assert!(parsed_memo().as_ref().unwrap().contains_key(&key_of(r)));
        }
        // 进程内缓存可能已经有别的测试放进去的同样的键，prime 就不写 index.db 了；这里保证有一行当前版本的
        stats_for(&store, provider_of(&recs[0]).unwrap(), &recs[0]).unwrap();
        let gc = gc_if_due(&store, &recs).unwrap().expect("预热完第一次就做");
        assert_eq!(gc.deleted, 2);
        assert!(gc.kept >= 1);
        assert_eq!(store.cached::<String>(STATS_KIND, stats::STATS_VERSION - 1, &recs[0].tree).unwrap(), None);
        assert!(store.cached::<SessionStats>(STATS_KIND, stats::STATS_VERSION, &recs[0].tree).unwrap().is_some());
        assert!(gc_if_due(&store, &recs).unwrap().is_none(), "之后按时间节流");
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // snapshots 给出全部最新快照，并把它们留在进程内缓存里；不认识的 provider 跳过，不让整个汇总失败
    #[test]
    fn snapshots_cover_live_records() {
        let (dir, mut store) = two_sessions();
        let mut batch = store.batch().unwrap();
        batch
            .put_snapshot(
                "future-harness",
                "/h/.future/s3.jsonl",
                Utc::now(),
                3,
                b"{}
",
            )
            .unwrap();
        batch.commit().unwrap();
        assert_eq!(store.latest().unwrap().len(), 3);
        let got = snapshots(&store).unwrap();
        assert_eq!(got.len(), 2);
        assert!(got.iter().all(|s| s.stats.turns == 1 && s.head.title.as_deref() == Some("go")));
        for s in &got {
            assert!(parsed_memo().as_ref().unwrap().contains_key(&key_of(&s.rec)));
        }
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }
}
