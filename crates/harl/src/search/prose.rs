//! 用词：某个说法在哪天、和哪个模型的对话里出现几次（`count`），以及最常用的短句（`common`）。
//!
//! AI 和用户分开数（`who`）。AI 的是发给人看的正文：推理、工具的输入输出、压缩摘要不算；用户的是自己打的字，
//! harness 塞的提醒、粘贴块（`normalize::typed`）和超过 `TYPED` 个字符的不算。子 agent 的会话由调用方排除。
//! 全文索引不存原文也不存次数，数不了短语，所以正文另存一份在 search.db 的 `prose` 表，查询时整个扫一遍。
//!
//! 同一条消息只算一次：Claude Code 恢复会话时把旧消息原样抄进新文件，时间戳不变。
//! 用户的话算在接着回复的那个模型上。不知道模型的不算：Codex 导入的别家会话没有模型，时间也是导入的时刻，不是说话的时刻。

use std::collections::{BTreeMap, HashMap, HashSet};

use anyhow::{Context, Result};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use serde::Serialize;

use harl_core::event::{Event, Kind, Role};
use harl_core::normalize;
use harl_core::store::Store;

use super::index::Index;
use super::{resolve, tokens};

/// 一次最多查这么多个说法
pub const MAX_PHRASES: usize = 8;
/// 每个说法给最近的这么多处
const RECENT: usize = 20;
/// 片段在命中处前后各留这么多字符
const AROUND: usize = 40;
/// 常用短句给这么多个
const COMMON: usize = 60;
/// 用户的消息超过这么多字符就不算：几乎都是粘贴的日志、代码或整篇提示词
const TYPED: usize = 1000;
/// 用户整条就是一句短话时，至多这么多字符
const WHOLE: usize = 24;
/// 至少在这么多条消息里出现过才算常用
const COMMON_MIN: usize = 3;

/// 说的一条
#[derive(Debug, Clone, PartialEq)]
pub struct Said {
    pub seq: u32,
    /// 毫秒
    at: i64,
    user: bool,
    /// 用户的话不带。从会话中间开始读时，前几条可能还不知道，读的时候沿用同一会话前一条的
    model: Option<String>,
    text: String,
}

/// 这个事件里人和 AI 互相说的话。`model` 是会话到这里为止用的模型
pub fn said(ev: &Event, model: Option<&str>) -> Option<Said> {
    if ev.backfilled || ev.compact_summary() || ev.links.iter().any(|l| l.rel == "replay_of") {
        return None;
    }
    let text = ev.text.as_deref()?;
    let (user, text, model) = match ev.role? {
        // Claude Code 自己补的（`<synthetic>`）不是模型说的
        Role::Assistant if !model.is_some_and(|m| m.starts_with('<')) => (false, text.to_string(), model),
        // Claude Code 的提问就是开轮的那一行。带 link 的是别的会话、后台任务送来的
        Role::User if matches!(ev.kind, Kind::TurnStarted | Kind::Message) && ev.links.is_empty() => {
            (true, normalize::typed(text), None)
        }
        _ => return None,
    };
    if text.trim().is_empty() || (user && text.chars().count() > TYPED) {
        return None;
    }
    Some(Said { seq: ev.seq, at: ev.ts?.timestamp_millis(), user, model: model.map(str::to_string), text })
}

/// 一批压成一块：每条先一行 `seq 时刻 字节数 u|a 模型`，再接原文
pub fn pack(batch: &[Said]) -> Result<Vec<u8>> {
    let mut out = String::new();
    for s in batch {
        let (who, model) = (if s.user { 'u' } else { 'a' }, s.model.as_deref().unwrap_or_default());
        out.push_str(&format!("{} {} {} {who} {model}\n{}", s.seq, s.at, s.text.len(), s.text));
    }
    Ok(zstd::encode_all(out.as_bytes(), 3)?)
}

/// 一条的头和原文
struct Line<'a> {
    seq: u32,
    at: i64,
    user: bool,
    model: &'a str,
    text: &'a str,
}

fn unpack(body: &str, mut f: impl FnMut(Line)) -> Result<()> {
    let mut rest = body;
    while !rest.is_empty() {
        let (head, tail) = rest.split_once('\n').context("prose: no header")?;
        let mut h = head.splitn(5, ' ');
        let mut next = || h.next().context("prose: short header");
        let (seq, at, len) = (next()?.parse()?, next()?.parse()?, next()?.parse()?);
        let (user, model) = (next()? == "u", next()?);
        let text = tail.get(..len).context("prose: short text")?;
        f(Line { seq, at, user, model, text });
        rest = &tail[len..];
    }
    Ok(())
}

/// 过一遍这些会话里 `who` 说的每一条，重复的、不知道模型的跳过。`f` 收到的是 (会话下标, 模型, 那一条)
fn scan(store: &Store, ids: &[&str], who: Role, mut f: impl FnMut(usize, &str, &Line)) -> Result<usize> {
    let index = Index::open(store.root())?;
    let (by_sid, pending) = resolve(store, &index, ids)?;
    let mut seen: HashSet<(i64, usize)> = HashSet::new();
    let mut emit = |i: usize, model: &str, line: &Line| {
        if !model.is_empty() && seen.insert((line.at, line.text.len())) {
            f(i, model, line);
        }
    };
    let (mut current, mut model) = (None, String::new());
    // 用户说了、AI 还没回的：等到回复才知道是对哪个模型说的
    let mut waiting: Vec<(usize, u32, i64, String)> = Vec::new();
    let flush =
        |waiting: &mut Vec<(usize, u32, i64, String)>, model: &str, emit: &mut dyn FnMut(usize, &str, &Line)| {
            for (i, seq, at, text) in waiting.drain(..) {
                emit(i, model, &Line { seq, at, user: true, model, text: &text });
            }
        };
    index.prose(|sid, body| {
        let Some(&i) = by_sid.get(&sid) else { return Ok(()) };
        if current != Some(sid) {
            flush(&mut waiting, &model, &mut emit);
            current = Some(sid);
            model.clear();
        }
        let body = String::from_utf8(zstd::decode_all(body.as_slice())?)?;
        unpack(&body, |line| {
            if line.user {
                if who == Role::User {
                    waiting.push((i, line.seq, line.at, line.text.to_string()));
                }
                return;
            }
            if !line.model.is_empty() && line.model != model {
                line.model.clone_into(&mut model);
            }
            if who == Role::User {
                flush(&mut waiting, &model, &mut emit);
            } else {
                emit(i, &model, &line);
            }
        })
    })?;
    flush(&mut waiting, &model, &mut emit);
    Ok(pending)
}

fn day(at: i64, tz: i32) -> NaiveDate {
    (DateTime::<Utc>::from_timestamp_millis(at).unwrap_or_default() + Duration::minutes(tz.into())).date_naive()
}

/// 某天某个模型说了多少条、每个说法出现几次
#[derive(Debug, Serialize, PartialEq)]
pub struct Cell {
    pub date: NaiveDate,
    pub model: String,
    pub messages: usize,
    /// 和 `phrases` 一一对应
    pub counts: Vec<usize>,
}

/// 说过的一处
#[derive(Debug, Serialize)]
pub struct Place {
    /// `ids` 里的下标，调用方换成会话
    #[serde(skip)]
    pub i: usize,
    pub seq: u32,
    pub ts: DateTime<Utc>,
    pub model: String,
    /// 前文、命中、后文
    pub snippet: [String; 3],
}

pub struct Counted {
    /// 按日期、模型排；没说话的日子不出现
    pub cells: Vec<Cell>,
    /// 每个说法最近的几处，新的在前；一条消息只取第一处
    pub recent: Vec<Vec<Place>>,
    pub pending: usize,
}

/// 要找的一个说法。不分大小写；头尾是英文字母数字时要在词的边界上（`just` 不算 `adjust`）；直撇弯撇当同一个
struct Needle {
    forms: Vec<String>,
}

impl Needle {
    fn new(phrase: &str) -> Self {
        let straight = phrase.trim().to_ascii_lowercase().replace('\u{2019}', "'");
        let mut forms = vec![straight.clone()];
        if straight.contains('\'') {
            forms.push(straight.replace('\'', "\u{2019}"));
        }
        forms.retain(|f| !f.is_empty());
        Self { forms }
    }

    /// 在已经转小写的文字里找：(次数, 第一处的字节范围)
    fn find(&self, text: &str) -> (usize, Option<(usize, usize)>) {
        let (mut n, mut first) = (0, None);
        let word = |b: Option<&u8>| b.is_some_and(u8::is_ascii_alphanumeric);
        for form in &self.forms {
            let (b, f) = (text.as_bytes(), form.as_bytes());
            for (at, _) in text.match_indices(form.as_str()) {
                let end = at + form.len();
                let inside = (word(f.first()) && at > 0 && word(b.get(at - 1))) || (word(f.last()) && word(b.get(end)));
                if !inside {
                    n += 1;
                    first = first.filter(|&(a, _)| a < at).or(Some((at, end)));
                }
            }
        }
        (n, first)
    }
}

fn snippet(text: &str, (from, to): (usize, usize)) -> [String; 3] {
    let flat = |s: &str| s.replace(['\n', '\r', '\t'], " ");
    let start = text[..from].char_indices().rev().nth(AROUND - 1).map_or(0, |(i, _)| i);
    let end = text[to..].char_indices().nth(AROUND).map_or(text.len(), |(i, _)| to + i);
    [flat(&text[start..from]), flat(&text[from..to]), flat(&text[to..end])]
}

/// 这些会话里每个说法按天、按模型的次数。`tz` 是本地时区偏移（分钟）
pub fn count(store: &Store, ids: &[&str], who: Role, phrases: &[String], tz: i32) -> Result<Counted> {
    let needles: Vec<Needle> = phrases.iter().take(MAX_PHRASES).map(|p| Needle::new(p)).collect();
    let mut cells: BTreeMap<NaiveDate, HashMap<String, (usize, Vec<usize>)>> = BTreeMap::new();
    let mut recent: Vec<Vec<Place>> = needles.iter().map(|_| Vec::new()).collect();
    let pending = scan(store, ids, who, |i, model, line| {
        let by_model = cells.entry(day(line.at, tz)).or_default();
        if !by_model.contains_key(model) {
            by_model.insert(model.to_string(), (0, vec![0; needles.len()]));
        }
        let cell = by_model.get_mut(model).expect("just inserted");
        cell.0 += 1;
        // 只动 ASCII，字节位置和原文一致
        let lower = line.text.to_ascii_lowercase();
        for (k, needle) in needles.iter().enumerate() {
            let (n, Some(at)) = needle.find(&lower) else { continue };
            cell.1[k] += n;
            let ts = DateTime::from_timestamp_millis(line.at).unwrap_or_default();
            recent[k].push(Place { i, seq: line.seq, ts, model: model.to_string(), snippet: snippet(line.text, at) });
            // 攒到两倍再裁一次，不把几千处都留着
            if recent[k].len() >= RECENT * 2 {
                newest(&mut recent[k]);
            }
        }
    })?;
    recent.iter_mut().for_each(newest);
    let cells = cells
        .into_iter()
        .flat_map(|(date, by_model)| {
            let mut row: Vec<Cell> = by_model
                .into_iter()
                .map(|(model, (messages, counts))| Cell { date, model, messages, counts })
                .collect();
            row.sort_by(|a, b| a.model.cmp(&b.model));
            row
        })
        .collect();
    Ok(Counted { cells, recent, pending })
}

fn newest(places: &mut Vec<Place>) {
    places.sort_by_key(|p| std::cmp::Reverse(p.ts));
    places.truncate(RECENT);
}

/// 一个常用短句，在几条消息里说过
#[derive(Debug, Serialize, PartialEq)]
pub struct Common {
    pub text: String,
    pub messages: usize,
}

/// 逗号、句号这类停顿。冒号不算：前面多半是「验证：」这样的标签，不是话。半角的后面要有空白，`v1.2` 不断开
fn pause(c: char, next: Option<char>) -> bool {
    matches!(c, '，' | '。' | '！' | '？' | '；')
        || (matches!(c, ',' | '.' | '!' | '?' | ';') && next.is_none_or(char::is_whitespace))
}

/// 用户常常整条就是一句短话（「继续」「合并 PR」），中英混排、单个词也算
fn whole(text: &str) -> Option<&str> {
    let t = text.trim().trim_end_matches(|c| pause(c, None)).trim_end();
    let plain = |c: char| c.is_alphanumeric() || matches!(c, ' ' | '-' | '\'' | '\u{2019}');
    (t.chars().count() <= WHOLE && t.chars().all(plain) && t.chars().any(char::is_alphabetic)).then_some(t)
}

/// 一句里前后都有停顿的短句：中日文 2–8 个字，英文 2–4 个词。代码块、行内代码、标题、表格里的不要。
/// `line_end` 是行尾也算停顿：用户打字多半不写句号
fn clauses(text: &str, line_end: bool, mut f: impl FnMut(&str)) {
    let mut fenced = false;
    for line in text.lines() {
        let line = line.trim_start();
        if line.starts_with("```") {
            fenced = !fenced;
        }
        if fenced || line.starts_with(['#', '|', '`', '>']) {
            continue;
        }
        let line = line.trim_start_matches(['-', '*', ' ']);
        let mut start = 0;
        let mut chars = line.char_indices().peekable();
        while let Some((i, c)) = chars.next() {
            if pause(c, chars.peek().map(|x| x.1)) {
                let clause = line[start..i].trim();
                if is_phrase(clause) {
                    f(clause);
                }
                start = i + c.len_utf8();
            }
        }
        if line_end && is_phrase(line[start..].trim()) {
            f(line[start..].trim());
        }
    }
}

fn is_phrase(s: &str) -> bool {
    // 太长的先挡掉，不逐字看
    if s.is_empty() || s.len() > 40 {
        return false;
    }
    if s.chars().all(tokens::is_cjk) {
        return (2..=8).contains(&s.chars().count());
    }
    s.chars().all(|c| c.is_ascii_alphabetic() || matches!(c, ' ' | '\'' | '\u{2019}'))
        && (2..=4).contains(&s.split(' ').count())
}

#[derive(Debug, Serialize)]
pub struct CommonList {
    /// 按说过它的消息数排
    pub phrases: Vec<Common>,
    /// 内容还没进索引的会话数
    pub pending: usize,
}

/// 哪几天，含头尾；没写就是不限。`tz` 是本地时区偏移（分钟）
#[derive(Debug, Clone, Copy, Default)]
pub struct Days {
    pub from: Option<NaiveDate>,
    pub to: Option<NaiveDate>,
    pub tz: i32,
}

impl Days {
    fn has(&self, at: i64) -> bool {
        let d = day(at, self.tz);
        self.from.is_none_or(|f| d >= f) && self.to.is_none_or(|t| d <= t)
    }
}

/// 这些天里最常说的短句
pub fn common(store: &Store, ids: &[&str], who: Role, days: Days) -> Result<CommonList> {
    // 值是（消息数, 上次数到它的是第几条）：一条里说几遍只算一次
    let mut found: HashMap<String, (usize, usize)> = HashMap::new();
    let mut at = 0;
    let pending = scan(store, ids, who, |_, _, line| {
        if !days.has(line.at) {
            return;
        }
        at += 1;
        let mut add = |c: &str| {
            let key = c.to_ascii_lowercase().replace('\u{2019}', "'");
            let slot = found.entry(key).or_default();
            if slot.1 != at {
                *slot = (slot.0 + 1, at);
            }
        };
        if line.user {
            whole(line.text).into_iter().for_each(&mut add);
        }
        clauses(line.text, line.user, add);
    })?;
    let mut out: Vec<Common> = found
        .into_iter()
        .filter(|(_, (n, _))| *n >= COMMON_MIN)
        .map(|(text, (messages, _))| Common { text, messages })
        .collect();
    out.sort_by(|a, b| b.messages.cmp(&a.messages).then_with(|| a.text.cmp(&b.text)));
    out.truncate(COMMON);
    Ok(CommonList { phrases: out, pending })
}

#[cfg(test)]
mod tests {
    use super::super::Indexer;
    use super::*;
    use crate::testkit;
    use serde_json::json;

    fn says(ts: &str, model: &str, text: &str) -> String {
        let content = json!([{ "type": "text", "text": text }]);
        json!({ "type": "assistant", "timestamp": ts, "message": { "role": "assistant", "model": model, "content": content } })
            .to_string()
            + "\n"
    }

    fn put(store: &mut Store, name: &str, body: &str) {
        let mut batch = store.batch().unwrap();
        let src = format!("/h/.claude/projects/t/{name}.jsonl");
        batch.put_snapshot("claude-code", &src, Utc::now(), body.len() as u64, body.as_bytes()).unwrap();
        batch.commit().unwrap();
    }

    fn counted(store: &Store, phrases: &[&str]) -> Counted {
        Indexer::default().round(store, true).unwrap();
        let recs: Vec<_> = store.latest().unwrap().into_values().collect();
        let ids: Vec<&str> = recs.iter().map(|r| r.tree.as_str()).collect();
        count(store, &ids, Role::Assistant, &phrases.iter().map(|p| p.to_string()).collect::<Vec<_>>(), 0).unwrap()
    }

    #[test]
    fn needle_respects_word_edges_and_apostrophes() {
        let n = |p: &str, t: &str| Needle::new(p).find(&t.to_ascii_lowercase()).0;
        assert_eq!(n("just", "Just adjust it, just-in-time"), 2);
        assert_eq!(n("You're right", "You\u{2019}re right. you're right"), 2);
        assert_eq!(n("敏锐", "很敏锐，敏锐的观察"), 2);
        assert_eq!(n(" ", "a b"), 0);
    }

    #[test]
    fn counts_by_day_and_model_and_skips_copies() {
        let (_dir, mut store) = testkit::two_sessions();
        let first = says("2026-01-01T10:00:00Z", "m-a", "你说得对，我改。你说得对。");
        put(&mut store, "a", &first);
        assert_eq!(counted(&store, &["你说得对"]).cells.iter().map(|c| c.counts[0]).sum::<usize>(), 2);
        // 追加一条：只索引新行，模型和旧的都还在
        let more = first.clone() + &says("2026-01-02T10:00:00Z", "m-b", "好的\n你说得对");
        put(&mut store, "a", &more);
        // 恢复会话：旧消息原样抄进新文件；harness 补的那句不是模型说的
        let copy = first + &says("2026-01-03T10:00:00Z", "<synthetic>", "你说得对");
        put(&mut store, "b", &copy);
        let c = counted(&store, &["你说得对", "没有这句"]);
        let got: Vec<_> = c.cells.iter().filter(|c| c.counts[0] > 0).collect();
        assert_eq!(got.len(), 2);
        assert_eq!((got[0].model.as_str(), got[0].messages, &got[0].counts), ("m-a", 1, &vec![2, 0]));
        assert_eq!((got[1].model.as_str(), got[1].messages, &got[1].counts), ("m-b", 1, &vec![1, 0]));
        assert_eq!(c.recent[0].len(), 2);
        assert_eq!(c.recent[0][0].snippet, ["好的 ", "你说得对", ""]);
        assert!(c.recent[1].is_empty());
    }

    #[test]
    fn user_words_go_to_the_model_that_answers() {
        let asks = |ts: &str, text: &str| {
            json!({ "type": "user", "timestamp": ts, "message": { "role": "user", "content": text } }).to_string()
                + "\n"
        };
        let (_dir, mut store) = testkit::two_sessions();
        let long = "继续".repeat(TYPED);
        let body = asks("2026-01-01T10:00:00Z", "继续")
            + &says("2026-01-01T10:01:00Z", "m-a", "继续")
            + &asks("2026-01-01T10:02:00Z", "继续\n<pasted_content id=\"1\">\n继续\n</pasted_content>")
            + &asks("2026-01-01T10:03:00Z", &long)
            + &asks("2026-01-01T10:03:30Z", "[Request interrupted by user]")
            + &says("2026-01-01T10:04:00Z", "m-b", "好");
        put(&mut store, "a", &body);
        Indexer::default().round(&store, true).unwrap();
        let recs: Vec<_> = store.latest().unwrap().into_values().collect();
        let ids: Vec<&str> = recs.iter().map(|r| r.tree.as_str()).collect();
        let c = count(&store, &ids, Role::User, &["继续".to_string()], 0).unwrap();
        let got: Vec<_> =
            c.cells.iter().filter(|c| c.counts[0] > 0).map(|c| (c.model.as_str(), c.messages, c.counts[0])).collect();
        assert_eq!(got, [("m-a", 1, 1), ("m-b", 1, 1)]);
    }

    #[test]
    fn common_counts_messages_in_the_given_days() {
        let (_dir, mut store) = testkit::two_sessions();
        let body: String =
            (1..=5).map(|d| says(&format!("2026-01-0{d}T20:00:00Z"), "m-a", "好的，我来改。好的，继续。")).collect();
        put(&mut store, "a", &body);
        Indexer::default().round(&store, true).unwrap();
        let recs: Vec<_> = store.latest().unwrap().into_values().collect();
        let ids: Vec<&str> = recs.iter().map(|r| r.tree.as_str()).collect();
        let of = |days| {
            let c = common(&store, &ids, Role::Assistant, days).unwrap();
            c.phrases.into_iter().find(|p| p.text == "好的").map(|p| p.messages)
        };
        assert_eq!(of(Days::default()), Some(5));
        // 东九区里 20 点已经是第二天
        let to = NaiveDate::from_ymd_opt(2026, 1, 4);
        assert_eq!(of(Days { from: None, to, tz: 540 }), Some(3));
    }

    #[test]
    fn a_short_message_is_a_phrase() {
        assert_eq!(whole(" 合并 PR。\n"), Some("合并 PR"));
        assert_eq!(whole("ok"), Some("ok"));
        assert_eq!(whole("1"), None);
        assert_eq!(whole("先合并，再发版"), None);
        let mut got = Vec::new();
        clauses("不对，还是不行", true, |c| got.push(c.to_string()));
        assert_eq!(got, ["不对", "还是不行"]);
    }

    #[test]
    fn unknown_model_is_left_out() {
        let (_dir, mut store) = testkit::two_sessions();
        let line = |ty: &str, payload: serde_json::Value| {
            json!({ "timestamp": "2026-05-01T00:00:00Z", "type": ty, "payload": payload }).to_string() + "\n"
        };
        let msg = |t: &str| {
            let content = json!([{ "type": "output_text", "text": t }]);
            line("response_item", json!({ "type": "message", "role": "assistant", "content": content }))
        };
        let body = msg("导入的") + &line("turn_context", json!({ "model": "gpt-x" })) + &msg("自己说的");
        let mut batch = store.batch().unwrap();
        let src = "/h/.codex/sessions/2026/05/01/rollout-2026-05-01T00-00-00-x.jsonl";
        batch.put_snapshot("codex", src, Utc::now(), body.len() as u64, body.as_bytes()).unwrap();
        batch.commit().unwrap();
        let c = counted(&store, &["导入的", "自己说的"]);
        let sum = |k: usize| c.cells.iter().map(|c| c.counts[k]).sum::<usize>();
        assert_eq!((sum(0), sum(1)), (0, 1));
    }

    #[test]
    fn clauses_are_short_and_spoken() {
        let mut got = Vec::new();
        let text = "你说得对，这里有 v1.2 的问题。\n验证：通过\n# 标题，很好，\n```\n代码，注释，\n```\n- As you noted, it works.";
        clauses(text, false, |c| got.push(c.to_string()));
        assert_eq!(got, ["你说得对", "As you noted", "it works"]);
    }
}
