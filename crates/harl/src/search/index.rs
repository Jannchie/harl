//! 搜索用的全文索引：数据目录下的 search.db，从快照推导，删掉会重建。
//!
//! 和 index.db 分开放：建索引的写事务不挡 capture，口径变了（`VERSION`）整个重来也不碰别的数据。
//! 表 `docs` 是不存原文的 FTS5（`content=''`），也不存词的位置（`detail=none`），只回答"哪些事件里有这个词"，
//! 打分在 `super`，片段从快照现读。rowid 编码了位置，见 `DocId`。
//!
//! 表 `prose` 存人和 AI 说的话的原文（压缩），数用词要逐字数，见 `super::prose`。
//!
//! 按源文件记索引到了哪个 tree。新快照是追加时只加新行（活跃会话每次 capture 都会来一遍），否则整个会话重来。

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

use harl_core::event::{Event, Kind, Role};
use harl_core::normalize::{self, import::is_imported};
use harl_core::store::{Reader, Record, Store};

use super::prose::{self, Said};
use super::tokens;

/// 索引的口径：分词、收哪些文字变了就 +1，旧索引整个作废
const VERSION: u32 = 2;
const DB: &str = "search.db";
const LOCK: &str = "search.lock";

/// 建索引的线程上限：后台活，不和前台抢满全部核
const THREADS: usize = 4;
/// 写够这么多条就提交一次，建到一半退出也不用从头来
const COMMIT_DOCS: usize = 50_000;

/// 一个事件里的文字分三份，打分时轻重不同
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Part {
    User = 0,
    Assistant = 1,
    /// 推理、工具名、工具的输入输出
    Work = 2,
}

impl Part {
    fn of(n: i64) -> Self {
        match n & 3 {
            0 => Part::User,
            1 => Part::Assistant,
            _ => Part::Work,
        }
    }
}

pub type Sid = i64;

/// 索引里的一条：哪个会话的哪个事件的哪一份文字。按会话、事件排序
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DocId(i64);

impl DocId {
    fn new(sid: Sid, seq: u32, part: Part) -> Self {
        Self(sid << 33 | i64::from(seq & 0x7fff_ffff) << 2 | part as i64)
    }

    pub fn sid(self) -> Sid {
        self.0 >> 33
    }

    pub fn seq(self) -> u32 {
        (self.0 >> 2) as u32 & 0x7fff_ffff
    }

    pub fn part(self) -> Part {
        Part::of(self.0)
    }
}

// ---- 收哪些文字 ----

/// 工具的输入输出里，一个字符串留头尾各这么多字符；命令、路径、报错基本都在里面，整份文件内容不收
const TOOL_EDGE: usize = 400;
/// 一次工具调用的输入、输出各自最多收这么多字符
const TOOL_MAX: usize = 3000;
/// 正文（贴进来的大段日志）的上限
const TEXT_MAX: usize = 200_000;

fn clip(s: &str, max: usize) -> &str {
    s.char_indices().nth(max).map_or(s, |(i, _)| &s[..i])
}

fn strings(v: &Value, left: &mut usize, out: &mut Vec<String>) {
    match v {
        Value::String(s) if *left > 0 => {
            let n = s.chars().count();
            if n <= TOOL_EDGE * 2 {
                out.push(s.clone());
            } else {
                out.push(clip(s, TOOL_EDGE).to_string());
                let (i, _) = s.char_indices().nth(n - TOOL_EDGE).expect("n > TOOL_EDGE");
                out.push(s[i..].to_string());
            }
            *left = left.saturating_sub(n.min(TOOL_EDGE * 2));
        }
        Value::Array(a) => a.iter().for_each(|x| strings(x, left, out)),
        Value::Object(o) => o.values().for_each(|x| strings(x, left, out)),
        _ => {}
    }
}

/// 一个事件里能搜的文字。system prompt、hook、注入的上下文这些不是对话，不收；
/// Codex fork 重放的父会话历史在父会话里已经有了
pub fn texts(ev: &Event) -> Vec<(Part, Vec<String>)> {
    if matches!(ev.kind, Kind::RequestHeader | Kind::Hook | Kind::Meta) || ev.links.iter().any(|l| l.rel == "replay_of")
    {
        return Vec::new();
    }
    let (mut out, mut work) = (Vec::new(), Vec::new());
    if let Some(t) = &ev.text {
        let text = clip(t, TEXT_MAX).to_string();
        match ev.role {
            _ if ev.compact_summary() => work.push(text),
            Some(Role::Tool) => work.push(text),
            Some(Role::Assistant) => out.push((Part::Assistant, vec![text])),
            Some(Role::User) | None => out.push((Part::User, vec![text])),
        }
    }
    if let Some(r) = &ev.reasoning {
        work.push(clip(r, TEXT_MAX).to_string());
    }
    if let Some(tool) = &ev.tool {
        work.push(tool.name.clone());
        for v in [&tool.input, &tool.output].into_iter().flatten() {
            strings(v, &mut TOOL_MAX.clone(), &mut work);
        }
    }
    if !work.is_empty() {
        out.push((Part::Work, work));
    }
    out
}

// ---- 读写 ----

pub struct Index {
    db: Connection,
}

/// 一个源文件算好的、等着写进去的词
struct Fresh<'r> {
    rec: &'r Record,
    /// 接在已有的后面；false 是先删掉这个会话原来的
    append: bool,
    docs: Vec<(u32, Part, String)>,
    said: Vec<Said>,
}

impl Index {
    pub fn open(root: &Path) -> Result<Self> {
        let db = Connection::open(root.join(DB))?;
        db.busy_timeout(Duration::from_secs(60))?;
        db.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536;")?;
        let version = |db: &Connection| db.query_row("PRAGMA user_version", [], |r| r.get::<_, u32>(0));
        if version(&db)? != VERSION {
            db.execute_batch("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE;")?;
            // 拿到写锁再看一遍：可能别的进程刚建好
            if version(&db)? != VERSION {
                db.execute_batch(&format!(
                    "DROP TABLE IF EXISTS terms; DROP TABLE IF EXISTS docs; DROP TABLE IF EXISTS sources;
                     DROP TABLE IF EXISTS prose;
                     CREATE TABLE sources(sid INTEGER PRIMARY KEY AUTOINCREMENT, machine TEXT NOT NULL,
                                          source TEXT NOT NULL, tree TEXT NOT NULL, UNIQUE(machine, source));
                     CREATE VIRTUAL TABLE docs USING fts5(t, content='', contentless_delete=1, detail=none,
                                                          tokenize=\"unicode61 remove_diacritics 0\");
                     CREATE TABLE prose(id INTEGER PRIMARY KEY, body BLOB NOT NULL);
                     CREATE VIRTUAL TABLE terms USING fts5vocab(docs, 'row');
                     PRAGMA user_version={VERSION};"
                ))?;
            }
            db.execute_batch("COMMIT")?;
        }
        Ok(Self { db })
    }

    /// (machine, source) → (sid, 索引到的 tree)
    pub fn sources(&self) -> Result<HashMap<(String, String), (Sid, String)>> {
        let mut q = self.db.prepare("SELECT sid, machine, source, tree FROM sources")?;
        let rows = q.query_map([], |r| Ok(((r.get(1)?, r.get(2)?), (r.get(0)?, r.get(3)?))))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// 含这个词（`prefix` 时是以它开头的词）的全部条目，升序
    pub fn postings(&self, term: &str, prefix: bool, mut f: impl FnMut(DocId)) -> Result<()> {
        let mut q = self.db.prepare_cached("SELECT rowid FROM docs WHERE docs MATCH ?1")?;
        let mut rows = q.query([format!("\"{term}\"{}", if prefix { " *" } else { "" })])?;
        while let Some(r) = rows.next()? {
            f(DocId(r.get(0)?));
        }
        Ok(())
    }

    /// 人和 AI 说的话，一次写入的一批是一行：(会话, 压缩的一批)，按会话、先后排
    pub fn prose(&self, mut f: impl FnMut(Sid, Vec<u8>) -> Result<()>) -> Result<()> {
        let mut q = self.db.prepare("SELECT id, body FROM prose ORDER BY id")?;
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            f(DocId(r.get(0)?).sid(), r.get(1)?)?;
        }
        Ok(())
    }

    /// 词表里和它差不超过 max 个字母的词：(词, 距离)，近的、常见的在前，至多 limit 个。
    /// 只看首字母相同的：打错首字母很少见，而全表有几百万个词
    pub fn similar(&self, term: &str, max: usize, limit: usize) -> Result<Vec<(String, usize)>> {
        let Some(first) = term.chars().next() else { return Ok(Vec::new()) };
        let end: String = char::from_u32(first as u32 + 1).unwrap_or(char::MAX).into();
        let mut q = self.db.prepare_cached("SELECT term, doc FROM terms WHERE term >= ?1 AND term < ?2")?;
        let mut rows = q.query(params![first.to_string(), end])?;
        let mut out: Vec<(usize, i64, String)> = Vec::new();
        let chars: Vec<char> = term.chars().collect();
        while let Some(r) = rows.next()? {
            let t = r.get_ref(0)?.as_str()?;
            if t.len().abs_diff(term.len()) <= max
                && let Some(d) = tokens::distance(&chars, t, max)
                && d > 0
            {
                out.push((d, -r.get::<_, i64>(1)?, t.to_string()));
            }
        }
        out.sort();
        Ok(out.into_iter().take(limit).map(|(d, _, t)| (t, d)).collect())
    }

    fn write(&self, item: &Fresh) -> Result<()> {
        let r = item.rec;
        let have: Option<Sid> = self
            .db
            .prepare_cached("SELECT sid FROM sources WHERE machine=?1 AND source=?2")?
            .query_row([&r.machine, &r.source], |r| r.get(0))
            .optional()?;
        let sid = match have {
            Some(sid) => {
                if !item.append {
                    let (from, to) = (DocId::new(sid, 0, Part::User), DocId::new(sid + 1, 0, Part::User));
                    for sql in [
                        "DELETE FROM docs WHERE rowid >= ?1 AND rowid < ?2",
                        "DELETE FROM prose WHERE id >= ?1 AND id < ?2",
                    ] {
                        self.db.prepare_cached(sql)?.execute([from.0, to.0])?;
                    }
                }
                self.db.prepare_cached("UPDATE sources SET tree=?2 WHERE sid=?1")?.execute(params![sid, r.tree])?;
                sid
            }
            None => {
                self.db
                    .prepare_cached("INSERT INTO sources(machine, source, tree) VALUES(?1,?2,?3)")?
                    .execute([&r.machine, &r.source, &r.tree])?;
                self.db.last_insert_rowid()
            }
        };
        let mut ins = self.db.prepare_cached("INSERT INTO docs(rowid, t) VALUES(?1, ?2)")?;
        for (seq, part, t) in &item.docs {
            ins.execute(params![DocId::new(sid, *seq, *part).0, t])?;
        }
        if let Some(first) = item.said.first() {
            self.db
                .prepare_cached("INSERT INTO prose(id, body) VALUES(?1, ?2)")?
                .execute(params![DocId::new(sid, first.seq, Part::Assistant).0, prose::pack(&item.said)?])?;
        }
        Ok(())
    }
}

/// 算一个快照要写的词。`old` 是索引到的那个快照，新的只是追加时只算多出来的行
fn fresh<'r>(reader: &mut Reader<'_>, old: Option<&Record>, rec: &'r Record) -> Result<Fresh<'r>> {
    let provider = normalize::of(rec).expect("没有 normalizer 的调用方已经跳过");
    let more = match old.filter(|_| provider.by_line()) {
        Some(o) => reader.appended(o, rec)?.map(|l| (o.lines, l)),
        None => None,
    };
    let append = more.is_some();
    let (from, lines) = match more {
        Some(m) => m,
        None => (0, provider.unfold(reader.lines(rec)?)),
    };
    let (mut docs, mut said, mut model) = (Vec::new(), Vec::new(), None);
    normalize::normalize_from(provider, &rec.source, from, &lines, |ev| {
        if ev.model.is_some() {
            model.clone_from(&ev.model);
        }
        said.extend(prose::said(&ev, model.as_deref()));
        for (part, texts) in texts(&ev) {
            let mut t = String::new();
            texts.iter().for_each(|s| tokens::index(s, &mut t));
            if !t.is_empty() {
                docs.push((ev.seq, part, t));
            }
        }
        Ok(())
    })?;
    Ok(Fresh { rec, append, docs, said })
}

/// 同一时间只有一个进程在建：serve 和几个 `harl mcp` 可能同时开着
fn lock(root: &Path) -> Result<File> {
    Ok(OpenOptions::new().create(true).truncate(false).write(true).open(root.join(LOCK))?)
}

#[derive(Debug, Default)]
pub struct Built {
    pub sources: usize,
    /// 读不出来的快照和原因
    pub failed: Vec<(Record, anyhow::Error)>,
}

/// 没有人通知时也隔这么久补一次：同步拉来的、别的进程 capture 的
pub const INDEX_EVERY: Duration = Duration::from_secs(300);

/// 让索引跟上归档，隔一阵调一次 `round`
#[derive(Default)]
pub struct Indexer {
    /// 上次补齐时 manifest 的版本，没变就什么都不用做
    seen: Option<u64>,
    /// 读不出来的 tree，不再反复试
    bad: HashSet<String>,
}

impl Indexer {
    /// 补到最新一次。别的进程正在建时，`wait` 就等它，否则这次不做
    pub fn round(&mut self, store: &Store, wait: bool) -> Result<Built> {
        let manifest = store.manifest()?;
        if self.seen == Some(manifest.generation) {
            return Ok(Built::default());
        }
        let mut recs = normalize::live(manifest.latest.values().cloned());
        recs.retain(|r| !self.bad.contains(&r.tree));
        let Some(built) = update(store, &recs, wait)? else { return Ok(Built::default()) };
        self.bad.extend(built.failed.iter().map(|(r, _)| r.tree.clone()));
        self.seen = Some(manifest.generation);
        Ok(built)
    }
}

/// 把索引补到这些快照：已经是最新的跳过。别的进程正在建时，`wait` 就等它，否则返回 None
fn update(store: &Store, recs: &[Record], wait: bool) -> Result<Option<Built>> {
    let guard = lock(store.root())?;
    if wait {
        guard.lock()?;
    } else if guard.try_lock().is_err() {
        return Ok(None);
    }
    let index = Index::open(store.root())?;
    let have = index.sources()?;
    let mut todo: Vec<(&Record, Option<&str>)> = recs
        .iter()
        .filter(|r| normalize::of(r).is_some() && !is_imported(&r.source))
        .map(|r| (r, have.get(&(r.machine.clone(), r.source.clone())).map(|(_, tree)| tree.as_str())))
        .filter(|(r, tree)| *tree != Some(r.tree.as_str()))
        .collect();
    let mut built = Built::default();
    if todo.is_empty() {
        return Ok(Some(built));
    }
    // 最近的先建：第一次建要一阵子，先能搜到的是最可能要找的
    todo.sort_by_key(|(r, _)| std::cmp::Reverse(r.mtime));
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let threads = THREADS.min(cores.div_ceil(2)).min(todo.len());
    let stores = (0..threads).map(|_| store.reopen()).collect::<Result<Vec<_>>>()?;
    let (next, todo) = (&AtomicUsize::new(0), &todo);
    std::thread::scope(|scope| -> Result<()> {
        // 容量小：写得慢时让算的等着，不把整个归档的词攒在内存里
        let (tx, rx) = std::sync::mpsc::sync_channel(threads * 2);
        for store in stores {
            let tx = tx.clone();
            scope.spawn(move || {
                let mut reader = store.reader();
                while let Some((rec, tree)) = todo.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let old = tree.and_then(|t| store.record_by_tree(t).ok().flatten());
                    let done = fresh(&mut reader, old.as_ref(), rec).map_err(|e| ((*rec).clone(), e));
                    // 写的一方出错走了
                    if tx.send(done).is_err() {
                        return;
                    }
                }
            });
        }
        drop(tx);
        index.db.execute_batch("BEGIN IMMEDIATE")?;
        let mut pending = 0;
        for done in rx {
            match done {
                Ok(item) => {
                    index.write(&item)?;
                    built.sources += 1;
                    pending += item.docs.len();
                }
                Err(e) => built.failed.push(e),
            }
            if pending >= COMMIT_DOCS {
                index.db.execute_batch("COMMIT; BEGIN IMMEDIATE")?;
                pending = 0;
            }
        }
        index.db.execute_batch("COMMIT")?;
        Ok(())
    })?;
    Ok(Some(built))
}
