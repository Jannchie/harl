//! 只有统计、没有原文的会话：从别的工具（用量看板、自己的脚本）导进来，补上日志已经不在了的那些。
//!
//! 一行 JSON 一个会话（`Session`），raw 层照原样存这一行，source 是 `import:/<provider>/<会话>[/<子 agent>]`，
//! 所以同步、续传、重复导入都和普通快照一样。统计直接从这一行算（`stats`），不经过事件；
//! 时长都不知道，步记成 `untimed`。同一个会话的日志在存储里时导入的不算（`normalize::live`）。

use std::collections::BTreeMap;

use anyhow::{Result, ensure};
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::churn::{self, Churn};
use crate::normalize::import::SCHEME;
use crate::stats::{ModelAgg, SessionStats, Tokens, TurnStat};

#[derive(Deserialize)]
pub struct Session {
    /// harness 的 id：`claude-code`、`codex`……
    provider: String,
    /// harness 自己的会话 id。认同一个会话的日志靠它
    session: String,
    /// 子 agent：`session` 是它所属的会话，这里是它自己的名字
    #[serde(default)]
    agent: Option<String>,
    /// 按时间先后
    turns: Vec<Turn>,
    // `cwd` 由会话头从原文里取（见 normalize::import）
}

#[derive(Deserialize)]
struct Turn {
    ts: DateTime<Utc>,
    #[serde(default)]
    tool_calls: u32,
    #[serde(default)]
    lines_added: u64,
    #[serde(default)]
    lines_removed: u64,
    /// 模型 → 请求次数和 tokens
    #[serde(default)]
    models: BTreeMap<String, Usage>,
}

#[derive(Deserialize)]
struct Usage {
    steps: u32,
    #[serde(flatten)]
    tokens: Tokens,
}

impl Session {
    pub fn parse(line: &[u8]) -> Result<Self> {
        let s: Self = serde_json::from_slice(line)?;
        let ok = |id: &str| {
            !id.is_empty()
                && !id.starts_with('.')
                && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        };
        for id in [Some(&s.provider), Some(&s.session), s.agent.as_ref()].into_iter().flatten() {
            ensure!(ok(id), "bad id {id:?}: only letters, digits, - _ . are allowed");
        }
        ensure!(!s.turns.is_empty(), "session {} has no turns", s.session);
        ensure!(s.turns.is_sorted_by_key(|t| t.ts), "turns of session {} are not in time order", s.session);
        Ok(s)
    }

    pub fn provider(&self) -> &str {
        &self.provider
    }

    pub fn source(&self) -> String {
        let id = format!("{SCHEME}{}/{}", self.provider, self.session);
        match &self.agent {
            Some(a) => format!("{id}/{a}"),
            None => id,
        }
    }

    pub fn last_ts(&self) -> DateTime<Utc> {
        self.turns.last().expect("parse 查过不空").ts
    }

    pub fn stats(&self) -> SessionStats {
        let mut out = SessionStats::default();
        for (i, t) in self.turns.iter().enumerate() {
            let mut stat =
                TurnStat { id: i.to_string(), ts: Some(t.ts), tool_calls: t.tool_calls, ..Default::default() };
            for (model, u) in &t.models {
                let agg = ModelAgg { steps: u.steps, tokens: u.tokens, model_ms: 0, untimed: u.steps };
                stat.steps += agg.steps;
                stat.tokens.add(&agg.tokens);
                out.by_model.entry(model.clone()).or_default().add(&agg);
                stat.by_model.insert(model.clone(), agg);
            }
            // 不知道是什么语言
            let c = Churn { lines_added: t.lines_added, lines_removed: t.lines_removed, ..Default::default() };
            if !c.is_empty() {
                stat.languages.insert(churn::OTHER.to_string(), c);
            }
            out.turns += 1;
            out.steps += stat.steps;
            out.tool_calls += stat.tool_calls;
            out.tokens.add(&stat.tokens);
            out.turn_stats.push(stat);
        }
        out.first_ts = self.turns.first().map(|t| t.ts);
        out.last_ts = Some(self.last_ts());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::normalize::import::PROVIDER;

    const LINE: &str = r#"{"provider":"codex","session":"s1","agent":"a1","cwd":"/p","turns":[
        {"ts":"2026-06-01T01:00:00Z","tool_calls":3,"lines_added":5,"models":{"m":{"steps":4,"input":10,"output":2,"cache_read":30,"cache_write":1}}},
        {"ts":"2026-06-01T02:00:00Z","models":{"m":{"steps":1,"input":1,"output":1,"cache_read":0,"cache_write":0},"n":{"steps":2,"input":5,"output":5,"cache_read":0,"cache_write":0}}}]}"#;

    #[test]
    fn stats_add_up_and_know_no_durations() {
        let s = Session::parse(LINE.as_bytes()).unwrap();
        let st = s.stats();
        assert_eq!((st.turns, st.steps, st.tool_calls, st.tokens.total()), (2, 7, 3, 55));
        assert_eq!((st.by_model["m"].steps, st.by_model["m"].untimed, st.wall_ms), (5, 5, 0));
        assert_eq!(st.turn_stats[0].languages[churn::OTHER].lines_added, 5);
        assert_eq!(st.last_ts, Some(s.last_ts()));
    }

    #[test]
    fn source_carries_the_identity() {
        let source = Session::parse(LINE.as_bytes()).unwrap().source();
        assert_eq!(source, "import:/codex/s1/a1");
        assert_eq!(PROVIDER.normalizer(&source).identity(), ("s1/a1".into(), Some("s1".into())));
        assert_eq!(PROVIDER.normalizer("import:/codex/s1").identity(), ("s1".into(), None));
    }

    #[test]
    fn rejects_what_would_break_the_source() {
        let parse = |s: &str| Session::parse(s.as_bytes()).is_ok();
        assert!(!parse(&LINE.replace("\"s1\"", "\"a/b\"")));
        assert!(!parse(&LINE.replace("\"s1\"", "\"\"")));
        assert!(!parse(&LINE.replace("T02:", "T00:")));
        assert!(!parse(r#"{"provider":"codex","session":"s","turns":[]}"#));
    }
}
