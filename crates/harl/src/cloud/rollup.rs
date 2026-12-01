//! harl cloud 要上传的内容：把全部最新快照的统计按 UTC 小时汇总成两张表。契约见 docs/cloud.md。
//!
//! 纯计算，不碰存储也不联网（`scripts/check-arch.mjs` 守着）。服务端能看到的只有这里造出来的东西：
//! 机器 id、小时、provider、模型名和一组数字——没有项目、路径、会话 id、提示词、工具名与参数、skill 名。
//!
//! 归属和本地仪表盘同一口径（`summary::build`）：一个 turn 的全部数字记在它开始的那个小时，跨整点不拆；
//! 没有时间戳的 turn 不计。所以全部桶加起来等于不带过滤的仪表盘合计（测试守着）。

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::Serialize;

use harl_core::stats::{ModelAgg, STATS_VERSION};

use crate::derived::Snapshot;

/// 上传格式的版本：行的字段或语义变了就 +1，服务端按它决定怎么读
pub const SCHEMA: u32 = 1;

/// 模型用量，每个 (machine, hour, provider, model) 一行
#[derive(Serialize, Debug, Clone)]
pub struct UsageRow {
    pub machine: String,
    /// UTC 整点
    pub hour: DateTime<Utc>,
    pub provider: String,
    pub model: String,
    /// steps / tokens / model_ms，和仪表盘的 by_model 是同一个形状
    #[serde(flatten)]
    pub agg: ModelAgg,
}

/// 活动，每个 (machine, hour, provider) 一行
#[derive(Serialize, Debug, Clone)]
pub struct ActivityRow {
    pub machine: String,
    /// UTC 整点
    pub hour: DateTime<Utc>,
    pub provider: String,
    #[serde(flatten)]
    pub counts: Activity,
}

#[derive(Serialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Activity {
    /// 第一个 turn 落在这个小时的会话数。按"开始"记才能跨小时相加，"活跃会话数"加不起来
    pub sessions_started: u32,
    pub turns: u32,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub wall_ms: u64,
}

/// 一次上传的请求体。行按键排好序，同样的数据每次都是同样的字节
#[derive(Serialize, Debug, Clone)]
pub struct Upload {
    pub schema: u32,
    /// 这些数字是哪个统计口径算的：两台版本不同的机器替同一台机器上报时，服务端认高的
    pub stats_v: u32,
    pub usage: Vec<UsageRow>,
    pub activity: Vec<ActivityRow>,
}

/// 时间戳所在的 UTC 整点
fn hour_of(ts: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp(ts.timestamp().div_euclid(3600) * 3600, 0).unwrap_or(ts)
}

/// 全部最新快照 → 上传内容。每条记录带着采集它的机器，所以拉下来的别的机器的会话记在那台机器名下，
/// 两台机器都上报同一份数据也只是覆盖成相同的值
pub fn rollup(snapshots: &[Snapshot]) -> Upload {
    let mut usage: BTreeMap<(&str, DateTime<Utc>, &str, &str), ModelAgg> = BTreeMap::new();
    let mut activity: BTreeMap<(&str, DateTime<Utc>, &str), Activity> = BTreeMap::new();
    for Snapshot { rec, stats, .. } in snapshots {
        let (machine, provider) = (rec.machine.as_str(), rec.provider.as_str());
        let mut started: Option<DateTime<Utc>> = None;
        for t in &stats.turn_stats {
            let Some(ts) = t.ts else { continue };
            started = Some(started.map_or(ts, |s| s.min(ts)));
            let hour = hour_of(ts);
            let a = activity.entry((machine, hour, provider)).or_default();
            a.turns += 1;
            a.tool_calls += t.tool_calls;
            a.tool_failures += t.tool_failures;
            a.wall_ms += t.wall_ms;
            for (model, agg) in &t.by_model {
                usage.entry((machine, hour, provider, model)).or_default().add(agg);
            }
        }
        if let Some(ts) = started {
            activity.entry((machine, hour_of(ts), provider)).or_default().sessions_started += 1;
        }
    }
    Upload {
        schema: SCHEMA,
        stats_v: STATS_VERSION,
        usage: usage
            .into_iter()
            .map(|((machine, hour, provider, model), agg)| UsageRow {
                machine: machine.into(),
                hour,
                provider: provider.into(),
                model: model.into(),
                agg,
            })
            .collect(),
        activity: activity
            .into_iter()
            .map(|((machine, hour, provider), counts)| ActivityRow {
                machine: machine.into(),
                hour,
                provider: provider.into(),
                counts,
            })
            .collect(),
    }
}

/// 机器在云端默认叫什么：id 的前 6 位。不用主机名——主机名常常带着人名或公司名，要显示成别的由用户自己改
pub fn machine_name(id: &str) -> String {
    format!("machine-{}", id.chars().take(6).collect::<String>())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use harl_core::stats::{SessionStats, Tokens, TurnStat};
    use harl_core::store::Record;

    use super::*;
    use crate::derived;
    use crate::summary::{self, Filter, Range};
    use crate::testkit::two_sessions;

    fn at(s: &str) -> DateTime<Utc> {
        s.parse().unwrap()
    }

    fn snapshot(machine: &str, provider: &str, turns: Vec<TurnStat>) -> Snapshot {
        let rec: Record = serde_json::from_value(json!({
            "v": 3, "provider": provider, "machine": machine, "source": "/s.jsonl", "tree": "t", "blob": "b",
            "size": 0, "lines": 0, "mtime": "2026-10-14T00:00:00Z", "captured_at": "2026-10-14T00:00:00Z",
        }))
        .unwrap();
        let stats = SessionStats { turn_stats: turns, ..Default::default() };
        Snapshot { rec, stats: Arc::new(stats), head: Default::default() }
    }

    fn turn(ts: Option<&str>, model: &str, input: u64) -> TurnStat {
        let agg = ModelAgg { steps: 1, tokens: Tokens { input, ..Default::default() }, model_ms: 10 };
        TurnStat {
            ts: ts.map(at),
            steps: 1,
            tool_calls: 2,
            tool_failures: 1,
            tokens: agg.tokens,
            model_ms: 10,
            wall_ms: 100,
            by_model: BTreeMap::from([(model.to_string(), agg)]),
            ..Default::default()
        }
    }

    // 全部桶加起来就是不带过滤的仪表盘合计：云端的数和本地看到的对得上
    #[test]
    fn buckets_add_up_to_the_dashboard_totals() {
        let (dir, store) = two_sessions();
        let snapshots = derived::snapshots(&store).unwrap();
        let up = rollup(&snapshots);
        let s = summary::build(&snapshots, 0, Range::default(), Filter::default());

        let mut total = Activity::default();
        for a in &up.activity {
            total.sessions_started += a.counts.sessions_started;
            total.turns += a.counts.turns;
            total.tool_calls += a.counts.tool_calls;
            total.tool_failures += a.counts.tool_failures;
            total.wall_ms += a.counts.wall_ms;
        }
        let want = Activity {
            sessions_started: s.totals.sessions,
            turns: s.totals.turns,
            tool_calls: s.totals.tool_calls,
            tool_failures: s.totals.tool_failures,
            wall_ms: s.totals.wall_ms,
        };
        assert_eq!(total, want);
        assert!(total.turns > 0);

        let mut by_model: BTreeMap<String, ModelAgg> = BTreeMap::new();
        for u in &up.usage {
            by_model.entry(u.model.clone()).or_default().add(&u.agg);
        }
        assert_eq!(by_model.keys().collect::<Vec<_>>(), s.by_model.keys().collect::<Vec<_>>());
        for (m, a) in &by_model {
            let w = &s.by_model[m];
            assert_eq!((a.steps, a.tokens, a.model_ms), (w.steps, w.tokens, w.model_ms), "{m}");
        }
        let mut tokens = Tokens::default();
        by_model.values().for_each(|a| tokens.add(&a.tokens));
        assert_eq!(tokens, s.totals.tokens);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 请求体的形状：改了字段要同时改 SCHEMA 和 docs/cloud.md。行里只有这些键
    #[test]
    fn wire_format() {
        let (dir, store) = two_sessions();
        let machine = store.machine().to_string();
        let up = serde_json::to_value(rollup(&derived::snapshots(&store).unwrap())).unwrap();
        let zero =
            json!({ "input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "cache_write_1h": 0, "reasoning": 0 });
        let tokens = |input: u64, output: u64| {
            let mut t = zero.clone();
            t["input"] = input.into();
            t["output"] = output.into();
            t
        };
        assert_eq!(
            up,
            json!({
                "schema": 1,
                "stats_v": STATS_VERSION,
                "usage": [
                    { "machine": machine, "hour": "2026-09-19T00:00:00Z", "provider": "claude-code", "model": "m",
                      "steps": 2, "tokens": tokens(300, 2), "model_ms": 2000 },
                    { "machine": machine, "hour": "2026-09-20T00:00:00Z", "provider": "claude-code", "model": "m",
                      "steps": 1, "tokens": tokens(100, 1), "model_ms": 1000 },
                ],
                "activity": [
                    { "machine": machine, "hour": "2026-09-19T00:00:00Z", "provider": "claude-code",
                      "sessions_started": 1, "turns": 1, "tool_calls": 2, "tool_failures": 0, "wall_ms": 4000 },
                    { "machine": machine, "hour": "2026-09-20T00:00:00Z", "provider": "claude-code",
                      "sessions_started": 1, "turns": 1, "tool_calls": 1, "tool_failures": 0, "wall_ms": 2000 },
                ],
            })
        );
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // turn 记在它开始的那个 UTC 小时；会话记在第一个 turn 的小时；没有时间戳的 turn 不计
    #[test]
    fn hour_buckets() {
        let up = rollup(&[snapshot(
            "a",
            "codex",
            vec![
                turn(Some("2026-10-14T09:59:59.900Z"), "x", 1),
                turn(Some("2026-10-14T10:00:00Z"), "x", 2),
                turn(Some("2026-10-14T10:30:00+08:00"), "y", 4),
                turn(None, "x", 100),
            ],
        )]);
        let hours: Vec<_> =
            up.activity.iter().map(|a| (a.hour.to_rfc3339(), a.counts.turns, a.counts.sessions_started)).collect();
        assert_eq!(
            hours,
            [
                ("2026-10-14T02:00:00+00:00".to_string(), 1, 1),
                ("2026-10-14T09:00:00+00:00".to_string(), 1, 0),
                ("2026-10-14T10:00:00+00:00".to_string(), 1, 0),
            ]
        );
        let usage: Vec<_> =
            up.usage.iter().map(|u| (u.hour.to_rfc3339(), u.model.as_str(), u.agg.tokens.input)).collect();
        assert_eq!(
            usage,
            [
                ("2026-10-14T02:00:00+00:00".to_string(), "y", 4),
                ("2026-10-14T09:00:00+00:00".to_string(), "x", 1),
                ("2026-10-14T10:00:00+00:00".to_string(), "x", 2),
            ]
        );
    }

    // 机器和 provider 各记各的：同一个小时里不同机器、不同 provider 各占一行，同一台机器的两个会话并成一行
    #[test]
    fn machines_and_providers_stay_apart() {
        let t = || vec![turn(Some("2026-10-14T09:10:00Z"), "x", 5)];
        let up = rollup(&[
            snapshot("a", "codex", t()),
            snapshot("a", "codex", t()),
            snapshot("a", "dsh", t()),
            snapshot("b", "codex", t()),
        ]);
        let rows: Vec<_> = up
            .usage
            .iter()
            .zip(&up.activity)
            .map(|(u, a)| (u.machine.as_str(), u.provider.as_str(), u.agg.tokens.input, a.counts.sessions_started))
            .collect();
        assert_eq!(rows, [("a", "codex", 10, 2), ("a", "dsh", 5, 1), ("b", "codex", 5, 1)]);
        // 没有 turn 的会话不留下任何行
        assert!(rollup(&[snapshot("a", "codex", vec![turn(None, "x", 1)])]).activity.is_empty());
    }

    #[test]
    fn default_machine_name() {
        assert_eq!(machine_name("0123456789abcdef"), "machine-012345");
        assert_eq!(machine_name("ab"), "machine-ab");
    }
}
