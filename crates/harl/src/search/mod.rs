//! 会话搜索：在会话的元数据（标题、目录、仓库……由调用方给）和对话内容里模糊地找，按相关程度排。
//! `/api/search` 和 MCP 的 `search_sessions` 都走这里。
//!
//! 模糊是指：不分大小写和全半角；按前缀找（`norm` 找得到 normalizer）；拼错一两个字母也行（只在这个词本身几乎没有命中时）；
//! 中文按相邻两字部分命中；词多时允许少命中几个。各词可以散在一个会话的不同消息里，落在同一条里的排前面。
//!
//! 索引在 `index`，分词在 `tokens`，片段在 `snippet`。AI 用词的计数在 `prose`。

mod index;
pub mod prose;
mod snippet;
mod tokens;

use std::collections::HashMap;

use anyhow::Result;
use chrono::{DateTime, Utc};

use harl_core::store::Store;

use index::{DocId, Index, Sid};
pub use index::{INDEX_EVERY, Indexer, Part};

/// 一个可以被搜到的会话
pub struct Candidate<'a> {
    /// 最新快照的 tree
    pub id: &'a str,
    pub last: Option<DateTime<Utc>>,
    /// 子 agent 的会话：里面的「用户」是另一个 agent，同样的命中排在人开的会话后面
    pub child: bool,
    /// 元数据：(字段名, 文字)，前面的更重要——命中多个时报第一个
    pub fields: Vec<(&'static str, &'a str)>,
}

/// 命中在哪
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum At {
    Field(&'static str),
    Content { seq: u32, part: Part },
}

impl At {
    /// 给 JSON 用的：(字段名，内容里的是 `content`；事件；谁说的)
    pub fn parts(self) -> (&'static str, Option<u32>, Option<Part>) {
        match self {
            At::Field(name) => (name, None, None),
            At::Content { seq, part } => ("content", Some(seq), Some(part)),
        }
    }
}

#[derive(Debug)]
pub struct Hit {
    /// `candidates` 里的下标
    pub i: usize,
    pub score: f32,
    pub at: At,
    /// 普通文字和命中的字交替：下标是奇数的是命中的。没要片段时是空的
    pub snippet: Vec<String>,
}

pub struct Found {
    /// 这一页，最相关的在前
    pub hits: Vec<Hit>,
    pub total: usize,
    /// 还没进索引的会话数：刚装上、正在建时大于 0，这些会话只搜得到元数据
    pub pending: usize,
}

pub struct Page {
    pub offset: usize,
    pub limit: usize,
    pub snippets: bool,
}

/// 词由几段组成时（中文、`a/b`），命中这个比例就算；查询的词也一样
const ENOUGH: f32 = 0.6;
/// 一个词命中的事件比这还少，才去找拼写相近的
const RARE: usize = 5;
const SIMILAR: usize = 8;
/// 全部词都命中的会话有这么多时，不再给只命中一部分的
const PLENTY: usize = 10;

const PREFIX: f32 = 0.85;
const CHILD: f32 = 0.75;

fn weight(part: Part) -> f32 {
    match part {
        Part::User => 1.0,
        Part::Assistant => 0.85,
        Part::Work => 0.5,
    }
}

/// n 段里命中了 got 段（按质量折算成 q）够不够；不够给 0
fn enough(n: usize, got: usize, q: f32) -> f32 {
    if got > 0 && got as f32 >= (n as f32 * ENOUGH).ceil() { q / n as f32 } else { 0.0 }
}

/// 查询切出来的一段，连同它在索引里的各种写法
struct Term {
    text: String,
    /// 拼写相近的写法和质量
    similar: Vec<(String, f32)>,
    idf: f32,
}

/// 一段在一条里的一次命中：(哪条, 第几段, 质量)
type Post = (DocId, u16, f32);

/// 查各段命中了哪些条目，顺带找拼写相近的写法、定轻重。只要 `by_sid` 里的会话
fn postings(index: &Index, terms: &mut [Term], by_sid: &HashMap<Sid, usize>) -> Result<Vec<Post>> {
    let mut posts: Vec<Post> = Vec::new();
    for (ti, term) in terms.iter_mut().enumerate() {
        let from = posts.len();
        let add = |posts: &mut Vec<Post>, t: &str, prefix: bool, q: f32| {
            index.postings(t, prefix, |doc| {
                if by_sid.contains_key(&doc.sid()) {
                    posts.push((doc, ti as u16, q));
                }
            })
        };
        add(&mut posts, &term.text, false, 1.0)?;
        // 中文两字组不做前缀（本来就是定长的）；单字和三个字母以上的才做
        let (n, cjk) = (term.text.chars().count(), term.text.chars().any(tokens::is_cjk));
        if if cjk { n == 1 } else { n >= 3 } {
            add(&mut posts, &term.text, true, PREFIX)?;
        }
        let max = tokens::typos(&term.text);
        if max > 0 && posts.len() - from < RARE * 2 {
            for (t, d) in index.similar(&term.text, max, SIMILAR)? {
                let q = if d == 1 { 0.6 } else { 0.45 };
                add(&mut posts, &t, false, q)?;
                term.similar.push((t, q));
            }
        }
        // 会话里的事件数作总量的近似就够了，只用来分轻重
        term.idf = (1.0 + 2_000_000.0 / (1 + posts.len() - from) as f32).ln();
    }
    // 每段的命中本来就是升序的，稳定排序直接归并这几串
    posts.sort_by_key(|&(doc, ..)| doc);
    Ok(posts)
}

/// 查询的各个词：由哪几段组成、多重
struct Words {
    shape: Vec<Vec<usize>>,
    idf: Vec<f32>,
}

impl Words {
    /// 把一条消息（或一个元数据字段）里各段的质量 `got` 折成各个词的，记进 `best`；返回这一条合计的分
    fn absorb(&self, got: &[f32], weight: f32, best: &mut Vec<f32>) -> f32 {
        best.resize(self.shape.len(), 0.0);
        let mut sum = 0.0;
        for ((terms, idf), best) in self.shape.iter().zip(&self.idf).zip(best) {
            let hit = terms.iter().filter(|&&t| got[t] > 0.0).count();
            let q = enough(terms.len(), hit, terms.iter().map(|&t| got[t]).sum()) * weight;
            *best = best.max(q);
            sum += q * idf;
        }
        sum
    }
}

#[derive(Default)]
struct Tally {
    /// 每个词在这个会话里最好的一次
    best: Vec<f32>,
    /// 最好的一条消息
    doc: Option<(f32, u32, Part)>,
}

/// 索引里的会话对上调用方给的会话（按 tree）：(sid → 下标, 还没进索引的个数)
fn resolve(store: &Store, index: &Index, ids: &[&str]) -> Result<(HashMap<Sid, usize>, usize)> {
    // 同样内容的几个副本 tree 相同，都算到同一个上
    let by_tree: HashMap<&str, usize> = ids.iter().enumerate().map(|(i, id)| (*id, i)).collect();
    let (manifest, have) = (store.manifest()?, index.sources()?);
    let mut by_sid = HashMap::new();
    let mut indexed = vec![false; ids.len()];
    for (key, rec) in manifest.latest.iter() {
        if let Some(&i) = by_tree.get(rec.tree.as_str())
            && let Some((sid, _)) = have.get(key)
        {
            by_sid.insert(*sid, i);
            indexed[i] = true;
        }
    }
    let pending = ids.iter().filter(|id| !indexed[by_tree[*id]]).count();
    Ok((by_sid, pending))
}

/// 在这些候选会话里找。索引只读；打不开、还没建时只剩元数据能搜
pub fn search(store: &Store, candidates: &[Candidate], query: &str, page: &Page) -> Result<Found> {
    let words = tokens::query(query);
    let index = Index::open(store.root())?;
    let ids: Vec<&str> = candidates.iter().map(|c| c.id).collect();
    let (by_sid, pending) = resolve(store, &index, &ids)?;
    if words.is_empty() {
        return Ok(Found { hits: Vec::new(), total: 0, pending });
    }

    // 各词的各段摊平编号，同一段只查一次
    let mut terms: Vec<Term> = Vec::new();
    let mut ids: HashMap<&str, usize> = HashMap::new();
    let shape: Vec<Vec<usize>> = words
        .iter()
        .map(|w| {
            w.iter()
                .map(|t| {
                    *ids.entry(t).or_insert_with(|| {
                        terms.push(Term { text: t.clone(), similar: Vec::new(), idf: 0.0 });
                        terms.len() - 1
                    })
                })
                .collect()
        })
        .collect();
    let posts = postings(&index, &mut terms, &by_sid)?;
    let idf: Vec<f32> =
        shape.iter().map(|ts| ts.iter().map(|&t| terms[t].idf).sum::<f32>() / ts.len() as f32).collect();
    let idf_sum: f32 = idf.iter().sum();
    let shape = Words { shape, idf };

    // 按事件扫一遍：先得出每个词在这条里的质量，再并到会话上
    let mut tallies: HashMap<usize, Tally> = HashMap::new();
    let mut got = vec![0f32; terms.len()];
    for same in posts.chunk_by(|a, b| a.0 == b.0) {
        got.fill(0.0);
        for &(_, t, q) in same {
            got[t as usize] = got[t as usize].max(q);
        }
        let doc = same[0].0;
        let tally = tallies.entry(by_sid[&doc.sid()]).or_default();
        let sum = shape.absorb(&got, weight(doc.part()), &mut tally.best);
        if sum > 0.0 && tally.doc.is_none_or(|(s, ..)| sum > s) {
            tally.doc = Some((sum, doc.seq(), doc.part()));
        }
    }

    // 元数据也算一条"消息"，直接在文字里找
    let now = Utc::now();
    let mut hits: Vec<(bool, Hit)> = Vec::new();
    for (i, c) in candidates.iter().enumerate() {
        let mut t = tallies.remove(&i).unwrap_or_default();
        let mut field: Option<(f32, &'static str)> = None;
        for (name, text) in &c.fields {
            let text = tokens::lower(text);
            for (ti, term) in terms.iter().enumerate() {
                got[ti] = if text.contains(&term.text) {
                    1.0
                } else {
                    term.similar.iter().find(|(s, _)| text.contains(s.as_str())).map_or(0.0, |(_, q)| *q)
                };
            }
            let sum = shape.absorb(&got, 1.0, &mut t.best);
            if sum > 0.0 && field.is_none_or(|(s, _)| sum > s) {
                field = Some((sum, name));
            }
        }
        let matched = t.best.iter().filter(|q| **q > 0.0).count();
        if enough(words.len(), matched, 1.0) == 0.0 {
            continue;
        }
        let spread: f32 = t.best.iter().zip(&shape.idf).map(|(q, i)| q * i).sum();
        // 元数据里命中得一样多时报内容：能跳到具体那一条
        let (together, at) = match (field, t.doc) {
            (Some((f, name)), Some((d, ..))) if f > d => (f, At::Field(name)),
            (_, Some((d, seq, part))) => (d, At::Content { seq, part }),
            (Some((f, name)), None) => (f, At::Field(name)),
            (None, None) => continue,
        };
        let cover = matched as f32 / words.len() as f32;
        let days = c.last.map_or(365.0, |l| (now - l).num_hours().max(0) as f32 / 24.0);
        let recent = 0.75 + 0.25 * (-days / 60.0).exp();
        let score = (0.5 * spread + 0.5 * together) / idf_sum * cover * recent * if c.child { CHILD } else { 1.0 };
        hits.push((matched == words.len(), Hit { i, score, at, snippet: Vec::new() }));
    }
    if hits.iter().filter(|h| h.0).count() >= PLENTY {
        hits.retain(|h| h.0);
    }
    let mut hits: Vec<Hit> = hits.into_iter().map(|h| h.1).collect();
    // 同分时新的在前
    hits.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| candidates[b.i].last.cmp(&candidates[a.i].last)));
    let total = hits.len();
    let mut hits: Vec<Hit> = hits.into_iter().skip(page.offset).take(page.limit).collect();
    if page.snippets {
        let needles: Vec<String> =
            terms.into_iter().flat_map(|t| std::iter::once(t.text).chain(t.similar.into_iter().map(|s| s.0))).collect();
        snippet::fill(store, candidates, &needles, &mut hits)?;
    }
    Ok(Found { hits, total, pending })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit;
    use harl_core::store::Record;
    use serde_json::json;

    const PAGE: Page = Page { offset: 0, limit: 20, snippets: true };

    fn line(role: &str, text: &str) -> String {
        let content = json!([{ "type": "text", "text": text }]);
        json!({ "type": role, "timestamp": "2026-09-19T00:00:00Z", "message": { "role": role, "content": content } })
            .to_string()
            + "\n"
    }

    fn put(store: &mut Store, session: &str, lines: &[(&str, &str)]) {
        let bytes: String = lines.iter().map(|(r, t)| line(r, t)).collect();
        let mut batch = store.batch().unwrap();
        let src = format!("/h/.claude/projects/t/{session}.jsonl");
        batch.put_snapshot("claude-code", &src, Utc::now(), bytes.len() as u64, bytes.as_bytes()).unwrap();
        batch.commit().unwrap();
    }

    fn live(store: &Store) -> Vec<Record> {
        store.latest().unwrap().into_values().collect()
    }

    /// 搜，返回命中的会话名，最相关的在前
    fn names(store: &Store, q: &str) -> Vec<String> {
        let recs = live(store);
        let candidates: Vec<Candidate> =
            recs.iter().map(|r| Candidate { id: &r.tree, last: None, child: false, fields: vec![] }).collect();
        let found = search(store, &candidates, q, &PAGE).unwrap();
        found.hits.iter().map(|h| harl_core::normalize::file_stem(&recs[h.i].source).to_string()).collect()
    }

    #[test]
    fn finds_content_fuzzily() {
        let (dir, mut store) = testkit::two_sessions();
        put(&mut store, "zh", &[("user", "给会话列表加上模糊搜索"), ("assistant", "好的，先看 sessionRows.ts")]);
        put(
            &mut store,
            "en",
            &[("user", "fix the kubernetes login timeout"), ("assistant", "The normalizer was wrong")],
        );
        Indexer::default().round(&store, true).unwrap();

        assert_eq!(names(&store, "模糊搜索"), ["zh"]);
        // 字序不同、中间隔着别的字
        assert_eq!(names(&store, "搜索会话列表"), ["zh"]);
        assert_eq!(names(&store, "列"), ["zh"]);
        assert_eq!(names(&store, "sessionrows"), ["zh"]);
        assert_eq!(names(&store, "rows 模糊"), ["zh"]);
        // 前缀、大小写、拼错
        assert_eq!(names(&store, "NORMAL"), ["en"]);
        assert_eq!(names(&store, "kuberntes"), ["en"]);
        assert_eq!(names(&store, "login timout"), ["en"]);
        // 三个词少命中一个可以，两个词不行
        assert_eq!(names(&store, "kubernetes timeout zzzzz"), ["en"]);
        assert!(names(&store, "kubernetes zzzzz").is_empty());
        assert!(names(&store, "\" * OR").is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn follows_appends_and_rewrites() {
        let (dir, mut store) = testkit::two_sessions();
        put(&mut store, "s", &[("user", "alpha")]);
        let mut indexer = Indexer::default();
        indexer.round(&store, true).unwrap();
        put(&mut store, "s", &[("user", "alpha"), ("assistant", "bravo")]);
        let built = indexer.round(&store, true).unwrap();
        assert_eq!(built.sources, 1);
        assert_eq!((names(&store, "alpha").len(), names(&store, "bravo").len()), (1, 1));
        // 追加的行的 seq 接着原来的
        let recs = live(&store);
        let c: Vec<Candidate> =
            recs.iter().map(|r| Candidate { id: &r.tree, last: None, child: false, fields: vec![] }).collect();
        let hit = search(&store, &c, "bravo", &PAGE).unwrap().hits.remove(0);
        assert_eq!(hit.at, At::Content { seq: 1, part: Part::Assistant });
        assert_eq!(hit.snippet, ["", "bravo"]);
        // 改写：原来的词不该还在
        put(&mut store, "s", &[("user", "charlie")]);
        indexer.round(&store, true).unwrap();
        assert!(names(&store, "alpha").is_empty() && names(&store, "bravo").is_empty());
        assert_eq!(names(&store, "charlie"), ["s"]);
        assert_eq!(Indexer::default().round(&store, true).unwrap().sources, 0);
        let _ = std::fs::remove_dir_all(dir);
    }
}
