//! harl cloud 要上传的内容：把全部最新快照的统计按 UTC 小时汇总成表。契约见 docs/cloud.md。
//!
//! 纯计算，不碰存储也不联网（`scripts/check-arch.mjs` 守着）。服务端能看到的只有这里造出来的东西：
//! 机器 id、小时、provider、模型名和一组数字——没有路径、会话 id、提示词、工具名与参数、skill 名。
//! 改动的行数、字符数也只是数，不带文件名和内容。
//! 项目默认也没有：只有用户在 config.toml 的 `[[cloud.projects]]` 里一个个选了的项目，才多出按项目分的两张表，
//! 里面带的是用户起的名字，不是目录（`Projects`）。
//!
//! 归属和本地仪表盘同一口径（`summary::build`）：一个 turn 的全部数字记在它开始的那个小时，跨整点不拆；
//! 没有时间戳的 turn 不计。所以 `usage` / `activity` 的全部桶加起来等于不带过滤的仪表盘合计（测试守着）。
//! 按项目的两张表是同一批数字里属于所选项目的那部分，一个 turn 整个归一个项目（`attribution`）、会话数记在
//! 它第一个 turn 的项目上：所以各项目加起来也不超过前两张表对应的行。

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::Serialize;

use harl_core::churn::{self, Churn};
use harl_core::normalize::import::is_imported;
use harl_core::stats::{ModelAgg, STATS_VERSION, TurnStat};

use super::attribution::attribute;
use super::projects::Projects;
use crate::derived::Snapshot;

/// 上传格式的版本：行的字段或语义变了就 +1，服务端按它决定怎么读。2 起多了按项目的两张表，3 起活动多了改动的行数和字符数
pub const SCHEMA: u32 = 3;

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
    /// 编辑工具增删的行数、字符数（lines_added / lines_removed / chars_added / chars_removed）
    #[serde(flatten)]
    pub churn: Churn,
}

impl Activity {
    /// 记上一个 turn。会话数不在这里记：它按会话的第一个 turn 算
    fn add_turn(&mut self, t: &TurnStat) {
        self.turns += 1;
        self.tool_calls += t.tool_calls;
        self.tool_failures += t.tool_failures;
        self.wall_ms += t.wall_ms;
        self.churn.add(&churn::total(&t.languages));
    }
}

/// 所选项目的模型用量，每个 (machine, hour, project, provider, model) 一行
#[derive(Serialize, Debug, Clone)]
pub struct ProjectUsageRow {
    pub machine: String,
    /// UTC 整点
    pub hour: DateTime<Utc>,
    /// 配置里起的名字，原样
    pub project: String,
    pub provider: String,
    pub model: String,
    #[serde(flatten)]
    pub agg: ModelAgg,
}

/// 所选项目的活动，每个 (machine, hour, project, provider) 一行
#[derive(Serialize, Debug, Clone)]
pub struct ProjectActivityRow {
    pub machine: String,
    /// UTC 整点
    pub hour: DateTime<Utc>,
    /// 配置里起的名字，原样
    pub project: String,
    pub provider: String,
    #[serde(flatten)]
    pub counts: Activity,
}

/// 一次上传的请求体。行按键排好序，同样的数据每次都是同样的字节
#[derive(Serialize, Debug, Clone)]
pub struct Upload {
    pub schema: u32,
    /// 这些数字是哪个统计口径算的：两台版本不同的机器替同一台机器上报时，服务端认高的
    pub stats_v: u32,
    /// 全部会话，不管属于哪个项目
    pub usage: Vec<UsageRow>,
    pub activity: Vec<ActivityRow>,
    /// 只有属于所选项目的 turn；一个项目都没选就是空的
    pub project_usage: Vec<ProjectUsageRow>,
    pub project_activity: Vec<ProjectActivityRow>,
}

/// 时间戳所在的 UTC 整点
fn hour_of(ts: DateTime<Utc>) -> DateTime<Utc> {
    DateTime::from_timestamp(ts.timestamp().div_euclid(3600) * 3600, 0).unwrap_or(ts)
}

/// 全部最新快照 → 上传内容。每条记录带着采集它的机器，所以拉下来的别的机器的会话记在那台机器名下，
/// 两台机器都上报同一份数据也只是覆盖成相同的值。
/// `projects` 是用户选了要带着名字上传的项目：归到其中的 turn，同样的数字再按项目名记一份
pub fn rollup(snapshots: &[Snapshot], projects: &Projects) -> Upload {
    let mut usage: BTreeMap<(&str, DateTime<Utc>, &str, &str), ModelAgg> = BTreeMap::new();
    let mut activity: BTreeMap<(&str, DateTime<Utc>, &str), Activity> = BTreeMap::new();
    // 键里多一个项目名，其余和上面两张一样
    let mut project_usage: BTreeMap<(&str, DateTime<Utc>, &str, &str, &str), ModelAgg> = BTreeMap::new();
    let mut project_activity: BTreeMap<(&str, DateTime<Utc>, &str, &str), Activity> = BTreeMap::new();
    for (Snapshot { rec, stats, .. }, owners) in snapshots.iter().zip(attribute(snapshots, projects)) {
        // 导入的统计只在本机看：来历不是日志，不上传
        if is_imported(&rec.source) {
            continue;
        }
        let (machine, provider) = (rec.machine.as_str(), rec.provider.as_str());
        // 第一个 turn 的时间和项目
        let mut started: Option<(DateTime<Utc>, Option<&str>)> = None;
        for (t, project) in stats.turn_stats.iter().zip(owners) {
            let Some(ts) = t.ts else { continue };
            if started.is_none_or(|(s, _)| ts < s) {
                started = Some((ts, project));
            }
            let hour = hour_of(ts);
            activity.entry((machine, hour, provider)).or_default().add_turn(t);
            if let Some(p) = project {
                project_activity.entry((machine, hour, p, provider)).or_default().add_turn(t);
            }
            for (model, agg) in &t.by_model {
                usage.entry((machine, hour, provider, model)).or_default().add(agg);
                if let Some(p) = project {
                    project_usage.entry((machine, hour, p, provider, model)).or_default().add(agg);
                }
            }
        }
        if let Some((ts, project)) = started {
            let hour = hour_of(ts);
            activity.entry((machine, hour, provider)).or_default().sessions_started += 1;
            if let Some(p) = project {
                project_activity.entry((machine, hour, p, provider)).or_default().sessions_started += 1;
            }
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
        project_usage: project_usage
            .into_iter()
            .map(|((machine, hour, project, provider, model), agg)| ProjectUsageRow {
                machine: machine.into(),
                hour,
                project: project.into(),
                provider: provider.into(),
                model: model.into(),
                agg,
            })
            .collect(),
        project_activity: project_activity
            .into_iter()
            .map(|((machine, hour, project, provider), counts)| ProjectActivityRow {
                machine: machine.into(),
                hour,
                project: project.into(),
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
    use crate::head::Head;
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

    /// 同一个会话，工作目录是 `cwd`
    fn in_dir(mut s: Snapshot, cwd: &str) -> Snapshot {
        s.head = Arc::new(Head { cwd: Some(cwd.into()), ..Default::default() });
        s
    }

    fn projects(list: &[(&str, &[&str])]) -> Projects {
        let owned: Vec<(&str, Vec<String>)> =
            list.iter().map(|(name, paths)| (*name, paths.iter().map(|p| p.to_string()).collect())).collect();
        Projects::new(owned.iter().map(|(name, paths)| (*name, paths.as_slice())))
    }

    fn none() -> Projects {
        Projects::default()
    }

    fn turn(ts: Option<&str>, model: &str, input: u64) -> TurnStat {
        let agg = ModelAgg { steps: 1, tokens: Tokens { input, ..Default::default() }, model_ms: 10, untimed: 0 };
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

    // 全部桶加起来就是不带过滤的仪表盘合计：云端的数和本地看到的对得上。选没选项目都一样——项目行是另外两张表
    #[test]
    fn buckets_add_up_to_the_dashboard_totals() {
        let (dir, store) = two_sessions();
        let snapshots = derived::snapshots(&store).unwrap();
        let up = rollup(&snapshots, &projects(&[("a", &["E:/p/a"])]));
        assert!(!up.project_usage.is_empty() && !up.project_activity.is_empty());
        let plain = rollup(&snapshots, &none());
        assert!(plain.project_usage.is_empty() && plain.project_activity.is_empty());
        assert_eq!(json!(up.usage), json!(plain.usage));
        assert_eq!(json!(up.activity), json!(plain.activity));
        let s = summary::build(&snapshots, 0, Range::default(), Filter::default(), &|_| None);

        let mut total = Activity::default();
        for a in &up.activity {
            total.sessions_started += a.counts.sessions_started;
            total.turns += a.counts.turns;
            total.tool_calls += a.counts.tool_calls;
            total.tool_failures += a.counts.tool_failures;
            total.wall_ms += a.counts.wall_ms;
            total.churn.add(&a.counts.churn);
        }
        let mut churn = churn::total(&s.languages);
        churn.add(&s.other_lines);
        let want = Activity {
            sessions_started: s.totals.sessions,
            turns: s.totals.turns,
            tool_calls: s.totals.tool_calls,
            tool_failures: s.totals.tool_failures,
            wall_ms: s.totals.wall_ms,
            churn,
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

    // 请求体的形状：和服务端的测试对着同一份样例（cloud/contract/upload.sample.json）。
    // 改了字段要同时改 SCHEMA、那份样例和 docs/cloud.md；只改这一边，另一边的测试会红。
    // 样例里选了一个项目：9-19 那个会话的目录（`E:\p\a`）起名 harl，9-20 那个没选
    #[test]
    fn wire_format() {
        let (dir, store) = two_sessions();
        let chosen = projects(&[("harl", &["E:/p/a"])]);
        let up = serde_json::to_value(rollup(&derived::snapshots(&store).unwrap(), &chosen)).unwrap();
        let sample = include_str!("../../../../cloud/contract/upload.sample.json");
        let mut want: serde_json::Value =
            serde_json::from_str(&sample.replace("sample-machine", store.machine())).unwrap();
        want["stats_v"] = STATS_VERSION.into();
        assert_eq!(up, want);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // turn 记在它开始的那个 UTC 小时；会话记在第一个 turn 的小时；没有时间戳的 turn 不计
    #[test]
    fn hour_buckets() {
        let session = snapshot(
            "a",
            "codex",
            vec![
                turn(Some("2026-10-14T09:59:59.900Z"), "x", 1),
                turn(Some("2026-10-14T10:00:00Z"), "x", 2),
                turn(Some("2026-10-14T10:30:00+08:00"), "y", 4),
                turn(None, "x", 100),
            ],
        );
        let up = rollup(&[in_dir(session, "/w/p")], &projects(&[("p", &["/w/p"])]));
        // 项目行的归属规则一样：整个会话都在项目里，两组表除了多一个项目名之外一模一样
        let strip = |rows: serde_json::Value| -> Vec<serde_json::Value> {
            let rows = rows.as_array().unwrap().iter().cloned();
            rows.map(|mut r| {
                assert_eq!(r.as_object_mut().unwrap().remove("project"), Some(json!("p")));
                r
            })
            .collect()
        };
        assert_eq!(json!(strip(json!(up.project_usage))), json!(up.usage));
        assert_eq!(json!(strip(json!(up.project_activity))), json!(up.activity));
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
        let up = rollup(
            &[
                snapshot("a", "codex", t()),
                snapshot("a", "codex", t()),
                snapshot("a", "dsh", t()),
                snapshot("b", "codex", t()),
            ],
            &none(),
        );
        let rows: Vec<_> = up
            .usage
            .iter()
            .zip(&up.activity)
            .map(|(u, a)| (u.machine.as_str(), u.provider.as_str(), u.agg.tokens.input, a.counts.sessions_started))
            .collect();
        assert_eq!(rows, [("a", "codex", 10, 2), ("a", "dsh", 5, 1), ("b", "codex", 5, 1)]);
        // 没有 turn 的会话不留下任何行
        assert!(rollup(&[snapshot("a", "codex", vec![turn(None, "x", 1)])], &none()).activity.is_empty());
    }

    /// 项目行按 (项目, 小时) 汇总成 (会话数, turn 数, input tokens)，好比对
    fn by_project(up: &Upload) -> Vec<(String, String, u32, u32, u64)> {
        let mut out: BTreeMap<(String, String), (u32, u32, u64)> = BTreeMap::new();
        for a in &up.project_activity {
            let e = out.entry((a.project.clone(), a.hour.format("%dT%H").to_string())).or_default();
            e.0 += a.counts.sessions_started;
            e.1 += a.counts.turns;
        }
        for u in &up.project_usage {
            out.entry((u.project.clone(), u.hour.format("%dT%H").to_string())).or_default().2 += u.agg.tokens.input;
        }
        out.into_iter().map(|((p, h), (s, t, i))| (p, h, s, t, i)).collect()
    }

    // 项目行只收所选目录下的会话：子目录算，写法的大小写和斜杠不影响，嵌套的目录最长的赢；
    // 目录不在任何项目里的、没有目录的会话只进总数
    #[test]
    fn project_rows_are_the_chosen_sessions() {
        let t = |hour: u32, input: u64| vec![turn(Some(&format!("2026-10-14T{hour:02}:10:00Z")), "x", input)];
        let snapshots = [
            in_dir(snapshot("a", "codex", t(9, 1)), "E:/code/mono"),
            // 子目录，而且大小写和配置里写的不一样
            in_dir(snapshot("a", "codex", t(9, 2)), "e:/CODE/Mono/docs"),
            // 另一台机器上的同一个项目（配置里的第二个目录）
            in_dir(snapshot("b", "dsh", t(10, 4)), "/srv/mono"),
            // 嵌套在 mono 里的另一个项目
            in_dir(snapshot("a", "codex", t(9, 8)), "E:/code/mono/apps/web/src"),
            // 只是名字开头一样的兄弟目录、别的目录、没有目录
            in_dir(snapshot("a", "codex", t(9, 16)), "E:/code/mono-old"),
            in_dir(snapshot("a", "codex", t(9, 32)), "E:/other"),
            snapshot("a", "codex", t(9, 64)),
        ];
        let chosen = projects(&[("Mono", &[r"E:\code\mono\", "/srv/mono"]), ("web", &["E:/code/mono/apps/web"])]);
        let up = rollup(&snapshots, &chosen);
        assert_eq!(
            by_project(&up),
            [
                ("Mono".to_string(), "14T09".to_string(), 2, 2, 3),
                ("Mono".to_string(), "14T10".to_string(), 1, 1, 4),
                ("web".to_string(), "14T09".to_string(), 1, 1, 8),
            ]
        );
        // 总数里一个不少
        let total: u64 = up.usage.iter().map(|u| u.agg.tokens.input).sum();
        let sessions: u32 = up.activity.iter().map(|a| a.counts.sessions_started).sum();
        assert_eq!((total, sessions), (127, 7));
        // 行按 (机器, 小时, 项目, provider) 排好序；工具调用、墙钟这些数也跟着 turn 一起记
        let keys: Vec<_> = up.project_activity.iter().map(|a| (a.machine.as_str(), a.project.as_str())).collect();
        assert_eq!(keys, [("a", "Mono"), ("a", "web"), ("b", "Mono")]);
        let mono = &up.project_activity[0].counts;
        assert_eq!((mono.tool_calls, mono.tool_failures, mono.wall_ms), (4, 2, 200));

        // 一个项目都没选：没有项目行，总数不变
        let plain = rollup(&snapshots, &none());
        assert!(plain.project_usage.is_empty() && plain.project_activity.is_empty());
        assert_eq!(json!(plain.usage), json!(up.usage));
        assert_eq!(json!(plain.activity), json!(up.activity));
    }

    // 项目行是总数里属于所选项目的那部分，用真的会话（和仪表盘合计那个测试同一份夹具）再对一遍
    #[test]
    fn project_rows_are_a_subset_of_the_totals() {
        let (dir, store) = two_sessions();
        let snapshots = derived::snapshots(&store).unwrap();
        // 两个会话各归一个项目：项目行和总表一行对一行，数字一样
        let up = rollup(&snapshots, &projects(&[("a", &["e:/P/A"]), ("b", &["/srv"])]));
        assert_eq!(up.project_usage.len(), up.usage.len());
        for (p, u) in up.project_usage.iter().zip(&up.usage) {
            assert_eq!((&p.machine, p.hour, &p.provider, &p.model), (&u.machine, u.hour, &u.provider, &u.model));
            assert_eq!((p.agg.steps, p.agg.tokens, p.agg.model_ms), (u.agg.steps, u.agg.tokens, u.agg.model_ms));
        }
        assert_eq!(up.project_activity.len(), up.activity.len());
        for (p, a) in up.project_activity.iter().zip(&up.activity) {
            assert_eq!((&p.machine, p.hour, &p.provider, p.counts), (&a.machine, a.hour, &a.provider, a.counts));
        }
        let names: Vec<_> = up.project_activity.iter().map(|a| a.project.as_str()).collect();
        assert_eq!(names, ["a", "b"]);

        // 只选一个：项目行就是那个会话的那几行，另一个会话只在总数里
        let up = rollup(&snapshots, &projects(&[("b", &["/srv/b"])]));
        assert_eq!(by_project(&up), [("b".to_string(), "20T00".to_string(), 1, 1, 100)]);
        assert_eq!(up.activity.len(), 2);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 一个会话先后做两个项目：各轮的数字归各轮的项目，会话只记在第一轮的项目上；各项目加起来不超过合计，
    // 合计和没选项目时一样，动过的路径一个字都不出现在上传内容里
    #[test]
    fn a_session_split_between_projects() {
        let at_place = |hour: u32, input: u64, dir: &str| {
            let mut t = turn(Some(&format!("2026-10-14T{hour:02}:10:00Z")), "x", input);
            t.places = [(dir.to_string(), harl_core::places::Touch { edits: 1, touches: 0 })].into();
            t
        };
        let turns = vec![
            at_place(9, 1, "E:/code/pulse/secret-dir"),
            at_place(9, 2, "E:/code/sweep"),
            at_place(10, 4, "E:/code/sweep/src"),
            // 没线索：沿用上一轮
            turn(Some("2026-10-14T10:20:00Z"), "x", 8),
        ];
        let snapshots = [
            in_dir(snapshot("a", "codex", turns), "C:/Users/me"),
            in_dir(snapshot("a", "codex", vec![at_place(9, 16, "E:/elsewhere")]), "C:/Users/me"),
        ];
        let up = rollup(&snapshots, &projects(&[("pulse", &["E:/code/pulse"]), ("sweep", &["E:/code/sweep"])]));
        assert_eq!(
            by_project(&up),
            [
                ("pulse".to_string(), "14T09".to_string(), 1, 1, 1),
                ("sweep".to_string(), "14T09".to_string(), 0, 1, 2),
                ("sweep".to_string(), "14T10".to_string(), 0, 2, 12),
            ]
        );
        // 服务端的检查（cloud/src/ingest.ts 的 within）：同一个桶里各项目之和 ≤ 合计
        for a in &up.activity {
            let parts = up.project_activity.iter().filter(|p| (&p.machine, p.hour) == (&a.machine, a.hour));
            let sum = parts.fold((0, 0, 0), |s, p| {
                (s.0 + p.counts.sessions_started, s.1 + p.counts.turns, s.2 + p.counts.wall_ms)
            });
            assert!(sum.0 <= a.counts.sessions_started && sum.1 <= a.counts.turns && sum.2 <= a.counts.wall_ms);
        }
        let plain = rollup(&snapshots, &none());
        assert_eq!((json!(up.usage), json!(up.activity)), (json!(plain.usage), json!(plain.activity)));
        let sent = serde_json::to_string(&up).unwrap();
        assert!(!sent.contains("secret-dir") && !sent.contains("places") && !sent.contains("E:/"));
    }

    #[test]
    fn default_machine_name() {
        assert_eq!(machine_name("0123456789abcdef"), "machine-012345");
        assert_eq!(machine_name("ab"), "machine-ab");
    }
}
