//! 搜索的分词：索引和查询用同一套切法，纯计算。
//!
//! - 字母数字：按非字母数字断开、转小写；驼峰和字母 / 数字的边界再切一刀，整段也留着
//!   （`sessionRows` → `sessionrows`、`session`、`rows`），搜哪种写法都找得到
//! - 中日韩：没有空格可断，切成相邻两字一组，外加每段的最后一个字（搜单字时按前缀匹配，靠它才不漏结尾）
//!
//! FTS5 只负责按空格断开：交给它的文字已经是切好的词。

use std::collections::HashSet;

/// 再长的基本是 base64、哈希拼接，没人搜，只会把词表撑大
const MAX_TERM: usize = 40;

/// 中日韩的表意字、假名、谚文：按两字一组切的那些
pub fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{3005}'..='\u{3007}' | '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7af}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{3134f}')
        && c != '\u{30fb}'
}

/// 全角 ASCII 当半角，再转小写
pub fn fold(c: char) -> impl Iterator<Item = char> {
    let c = match c {
        '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
        c => c,
    };
    c.to_lowercase()
}

pub fn lower(s: &str) -> String {
    if s.is_ascii() {
        return s.to_ascii_lowercase();
    }
    s.chars().flat_map(fold).collect()
}

/// 连续的一段：同是中日韩，或同是别的字母数字
enum Run<'a> {
    Cjk(Vec<char>),
    Word(&'a str),
}

fn runs(text: &str, mut f: impl FnMut(Run)) {
    let mut start = None;
    let mut cjk: Vec<char> = Vec::new();
    for (i, c) in text.char_indices() {
        let word = c.is_alphanumeric() && !is_cjk(c);
        if !word && let Some(s) = start.take() {
            f(Run::Word(&text[s..i]));
        }
        if !is_cjk(c) && !cjk.is_empty() {
            f(Run::Cjk(std::mem::take(&mut cjk)));
        }
        if word {
            start.get_or_insert(i);
        } else if is_cjk(c) {
            cjk.push(c);
        }
    }
    if let Some(s) = start {
        f(Run::Word(&text[s..]));
    }
    if !cjk.is_empty() {
        f(Run::Cjk(cjk));
    }
}

/// 驼峰、字母 / 数字边界：`getHTTPUrl2` → get HTTP Url 2
fn pieces(word: &str) -> Vec<&str> {
    let cs: Vec<(usize, char)> = word.char_indices().collect();
    let mut out = Vec::new();
    let mut from = 0;
    for i in 1..cs.len() {
        let (p, c) = (cs[i - 1].1, cs[i].1);
        let next_lower = cs.get(i + 1).is_some_and(|n| n.1.is_lowercase());
        let cut = (p.is_lowercase() && c.is_uppercase())
            || (p.is_uppercase() && c.is_uppercase() && next_lower)
            || (p.is_numeric() != c.is_numeric());
        if cut {
            out.push(&word[from..cs[i].0]);
            from = cs[i].0;
        }
    }
    out.push(&word[from..]);
    out
}

/// 一段文字里要索引的词，空格隔开追加到 out
pub fn index(text: &str, out: &mut String) {
    let mut push = |s: &str| {
        if !s.is_empty() && s.chars().count() <= MAX_TERM {
            out.push_str(s);
            out.push(' ');
        }
    };
    runs(text, |run| match run {
        Run::Cjk(cs) => {
            for w in cs.windows(2) {
                push(&w.iter().collect::<String>());
            }
            push(&cs[cs.len() - 1].to_string());
        }
        Run::Word(w) => {
            let parts = pieces(w);
            push(&lower(w));
            // 字母数字交错很多次的是哈希 / id，拆碎了没有意义
            if (2..=6).contains(&parts.len()) {
                for p in parts.iter().filter(|p| p.len() > 1) {
                    push(&lower(p));
                }
            }
        }
    });
}

/// 一次查询最多这么多个词、每个词最多切成这么多段：贴一大段文字进来时只看开头
const MAX_WORDS: usize = 12;
const MAX_TERMS: usize = 16;

/// 查询 → 空格隔开的各个词，每个词切成索引里的几段
pub fn query(q: &str) -> Vec<Vec<String>> {
    let mut out: Vec<Vec<String>> = Vec::new();
    let mut words = HashSet::new();
    for part in q.split_whitespace() {
        let mut terms: Vec<String> = Vec::new();
        runs(part, |run| match run {
            Run::Cjk(cs) if cs.len() == 1 => terms.push(cs[0].to_string()),
            Run::Cjk(cs) => terms.extend(cs.windows(2).map(|w| w.iter().collect::<String>())),
            // 不拆驼峰：整段也在索引里，拆开反而放宽了
            Run::Word(w) if w.chars().count() <= MAX_TERM => terms.push(lower(w)),
            Run::Word(_) => {}
        });
        let mut seen = HashSet::new();
        terms.retain(|t| seen.insert(t.clone()));
        terms.truncate(MAX_TERMS);
        if !terms.is_empty() && words.insert(lower(part)) {
            out.push(terms);
        }
    }
    out.truncate(MAX_WORDS);
    out
}

/// 编辑距离（相邻两个字母对调算一次），超过 max 给 None
pub fn distance(a: &[char], b: &str, max: usize) -> Option<usize> {
    if a.len().abs_diff(b.chars().count()) > max {
        return None;
    }
    let b: Vec<char> = b.chars().collect();
    let mut before: Vec<usize> = Vec::new();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut row = vec![i; b.len() + 1];
        for j in 1..=b.len() {
            let same = a[i - 1] == b[j - 1];
            row[j] = (prev[j] + 1).min(row[j - 1] + 1).min(prev[j - 1] + usize::from(!same));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                row[j] = row[j].min(before[j - 2] + 1);
            }
        }
        if row.iter().all(|&d| d > max) {
            return None;
        }
        before = std::mem::replace(&mut prev, row);
    }
    Some(prev[b.len()]).filter(|&d| d <= max)
}

/// 这个词允许错几个字母：太短的差一个就是另一个词了；中日韩不按字母算，靠两字组部分命中
pub fn typos(term: &str) -> usize {
    if term.chars().any(|c| is_cjk(c) || c.is_numeric()) {
        return 0;
    }
    match term.chars().count() {
        0..=3 => 0,
        4..=7 => 1,
        _ => 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn indexed(s: &str) -> Vec<String> {
        let mut out = String::new();
        index(s, &mut out);
        out.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn splits_identifiers_and_cjk() {
        assert_eq!(indexed("sessionRows.ts"), ["sessionrows", "session", "rows", "ts"]);
        assert_eq!(indexed("search_sessions"), ["search", "sessions"]);
        assert_eq!(pieces("getHTTPUrl2"), ["get", "HTTP", "Url", "2"]);
        assert_eq!(indexed("模糊搜索 ok"), ["模糊", "糊搜", "搜索", "索", "ok"]);
        assert_eq!(indexed("用harl搜"), ["用", "harl", "搜"]);
        assert_eq!(indexed("ＡＢＣ"), ["abc"]);
        assert!(indexed(&"a".repeat(200)).is_empty());
    }

    #[test]
    fn query_words() {
        let q = query("  Harl搜索功能 sessionRows harl搜索功能 ");
        assert_eq!(q.len(), 2);
        assert_eq!(q[0], ["harl", "搜索", "索功", "功能"]);
        assert_eq!(q[1], ["sessionrows"]);
        assert!(query(" —— ").is_empty());
    }

    #[test]
    fn typo_distance() {
        let distance = |a: &str, b, max| distance(&a.chars().collect::<Vec<_>>(), b, max);
        assert_eq!(distance("serach", "search", 1), Some(1));
        assert_eq!(distance("sesion", "session", 1), Some(1));
        assert_eq!(distance("abc", "xyz", 1), None);
        assert_eq!(distance("kubernets", "kubernetes", 2), Some(1));
    }
}
