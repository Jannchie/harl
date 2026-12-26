//! 命中处的片段：索引里没有原文，从快照里现读那一行。

use std::sync::atomic::{AtomicUsize, Ordering};

use anyhow::Result;

use harl_core::normalize::{self, Provider};
use harl_core::store::{Line, Reader, Record, Store};

use super::{At, Candidate, Hit, Part, index, tokens};

/// 片段总长（字符），命中处前面留 LEAD
const LEN: usize = 160;
const LEAD: usize = 40;
const THREADS: usize = 8;

/// 给这一页的命中补上片段。每个都要读几个 frame，并行读
pub fn fill(store: &Store, candidates: &[Candidate], needles: &[String], hits: &mut [Hit]) -> Result<()> {
    let threads = THREADS.min(hits.iter().filter(|h| matches!(h.at, At::Content { .. })).count()).max(1);
    let stores = (0..threads).map(|_| store.reopen()).collect::<Result<Vec<_>>>()?;
    let next = &AtomicUsize::new(0);
    let shared: &[Hit] = hits;
    let done: Vec<(usize, Vec<String>)> = std::thread::scope(|scope| {
        let workers: Vec<_> = stores
            .into_iter()
            .map(|store| {
                scope.spawn(move || {
                    let mut reader = store.reader();
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(h) = shared.get(i) else { return out };
                        let c = &candidates[h.i];
                        let texts = match h.at {
                            At::Field(name) => {
                                c.fields.iter().filter(|f| f.0 == name).map(|f| f.1.to_string()).collect()
                            }
                            // 读不出来就没有片段，不影响别的结果
                            At::Content { seq, part } => {
                                content(&store, &mut reader, c.id, seq, part).unwrap_or_default()
                            }
                        };
                        out.push((i, best(&texts, needles)));
                    }
                })
            })
            .collect();
        workers.into_iter().flat_map(|w| w.join().unwrap_or_else(|p| std::panic::resume_unwind(p))).collect()
    });
    for (i, s) in done {
        hits[i].snippet = s;
    }
    Ok(())
}

fn content(store: &Store, reader: &mut Reader<'_>, id: &str, seq: u32, part: Part) -> Result<Vec<String>> {
    let mut out = Vec::new();
    if let Some(rec) = store.record_by_tree(id)?
        && let Some(provider) = normalize::by_name(&rec.provider)
        && let Some(line) = line(reader, provider, &rec, seq)?
    {
        normalize::normalize_from(provider, &rec.source, seq, &[line], |ev| {
            out = index::texts(&ev).into_iter().filter(|(p, _)| *p == part).flat_map(|(_, t)| t).collect();
            Ok(())
        })?;
    }
    Ok(out)
}

fn line(reader: &mut Reader<'_>, provider: &Provider, rec: &Record, seq: u32) -> Result<Option<Line>> {
    if provider.by_line() {
        return reader.line(rec, seq);
    }
    Ok(provider.unfold(reader.lines(rec)?).into_iter().nth(seq as usize))
}

/// 几段文字里命中最集中的一处，切成普通 / 命中交替的几截
fn best(texts: &[String], needles: &[String]) -> Vec<String> {
    texts
        .iter()
        .map(|t| window(t, needles))
        // 一样多时取前面的
        .reduce(|a, b| if b.0 > a.0 { b } else { a })
        .map(|(_, s)| s)
        .unwrap_or_default()
}

/// (窗口里命中了几个不同的词, 片段)
fn window(text: &str, needles: &[String]) -> (usize, Vec<String>) {
    let text: Vec<char> = text.chars().collect();
    // 一个字符折成一个，下标才对得上原文
    let low: Vec<char> = text.iter().map(|c| tokens::fold(*c).next().unwrap_or(*c)).collect();
    let mut marks: Vec<(usize, usize, usize)> = Vec::new();
    for (n, needle) in needles.iter().enumerate() {
        let needle: Vec<char> = needle.chars().collect();
        if needle.is_empty() {
            continue;
        }
        marks.extend(
            low.windows(needle.len()).enumerate().filter(|(_, w)| *w == needle).map(|(i, _)| (i, i + needle.len(), n)),
        );
    }
    marks.sort_unstable();
    // 每处命中当一次窗口开头，看后面 LEN - LEAD 个字符里有几个不同的词
    let mut top = (0, 0);
    let mut inside = vec![0usize; needles.len()];
    let (mut distinct, mut end) = (0, 0);
    for (k, m) in marks.iter().enumerate() {
        while end < marks.len() && marks[end].1 <= m.0 + (LEN - LEAD) {
            distinct += usize::from(inside[marks[end].2] == 0);
            inside[marks[end].2] += 1;
            end += 1;
        }
        if distinct > top.0 {
            top = (distinct, m.0);
        }
        if end > k {
            inside[m.2] -= 1;
            distinct -= usize::from(inside[m.2] == 0);
        } else {
            end = k + 1;
        }
    }
    let from = top.1.saturating_sub(LEAD);
    let to = (from + LEN).min(text.len());
    let mut hit = vec![false; to - from];
    for &(a, b, _) in &marks {
        (a.max(from)..b.min(to)).for_each(|i| hit[i - from] = true);
    }
    let mut out = vec![if from > 0 { "…".to_string() } else { String::new() }];
    let mut space = false;
    for (i, &h) in hit.iter().enumerate() {
        let c = text[from + i];
        // 换行、连续空白压成一个空格
        if c.is_whitespace() && std::mem::replace(&mut space, true) {
            continue;
        }
        space = c.is_whitespace();
        if h != (out.len() % 2 == 0) {
            out.push(String::new());
        }
        out.last_mut().expect("至少有开头那一截").push(if space { ' ' } else { c });
    }
    if to < text.len() {
        if out.len() % 2 == 0 {
            out.push(String::new());
        }
        out.last_mut().expect("同上").push('…');
    }
    (top.0, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cut(text: &str, needles: &[&str]) -> Vec<String> {
        best(&[text.to_string()], &needles.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn marks_matches_and_merges_overlaps() {
        assert_eq!(cut("Hello\n\n  World!", &["world"]), ["Hello ", "World", "!"]);
        // 相邻的两字组连成一截
        assert_eq!(cut("支持模糊搜索吗", &["模糊", "糊搜", "搜索"]), ["支持", "模糊搜索", "吗"]);
        assert_eq!(cut("nothing here", &["zzz"]), ["nothing here"]);
        assert!(best(&[], &["a".into()]).is_empty());
    }

    #[test]
    fn picks_the_densest_window() {
        let text = format!("alpha {} alpha beta {}", "x".repeat(400), "y".repeat(400));
        let s = cut(&text, &["alpha", "beta"]);
        assert!(s[0].starts_with('…') && s.last().unwrap().ends_with('…'), "{s:?}");
        assert!(s.contains(&"alpha".to_string()) && s.contains(&"beta".to_string()));
    }
}
