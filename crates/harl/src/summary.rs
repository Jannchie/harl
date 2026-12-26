//! `/api/summary`：把所有最新快照的会话统计聚合成仪表盘要的形状。纯计算，不碰存储：
//! 每个快照的统计和会话头由 `derived` 取或算（按 tree 缓存），这里只管聚合。
//!
//! 时间范围过滤在 turn 这一级做：所有聚合（totals、by_model、by_tool、按天、按会话）都只从落在
//! `[from, to]` 里的 turn 推导，这样各个数字彼此一致。不属于任何 turn 的零星事件不计。
//!
//! provider、项目过滤按会话；模型过滤也在 turn 这一级：只留用过所选模型的 turn，其中 tokens / 步数 / 模型时间
//! 只算所选模型的部分，工具和墙钟时间拆不到模型上，按整个 turn 算。
//! 上下文组成按所选模型的 prompt 占比等比取一部分；skill、程序和工具一样按整个 turn 算。

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Datelike, FixedOffset, NaiveDate, TimeZone, Timelike, Utc};
use serde::Serialize;

use harl_core::churn::{self, ByLanguage, Churn};
use harl_core::composition::Mix;
use harl_core::event::ToolCategory;
use harl_core::normalize::{self, import::is_imported};
use harl_core::stats::{self, ByTag, ModelAgg, ReviewAgg, Signals, Tokens, ToolAgg, TurnStat, UseTable, slot};

use crate::derived::Snapshot;

#[derive(Serialize, Default)]
pub struct Totals {
    pub sessions: u32,
    pub turns: u32,
    pub steps: u32,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
    /// auto 模式分类器的审查次数、拦截、没给结论，以及拦截原因
    pub review: ReviewAgg,
    /// 插话、打断、上下文压缩的次数
    pub signals: Signals,
    /// turn 边界上 hook 的执行时间（Claude Code 的 stop hook）
    pub hook_ms: u64,
}

#[derive(Serialize, Default)]
pub struct ProviderAgg {
    pub sessions: u32,
    pub turns: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub by_model: BTreeMap<String, ModelAgg>,
}

/// 一天（按客户端时区）
#[derive(Serialize, Default)]
pub struct Day {
    pub date: String,
    pub turns: u32,
    pub steps: u32,
    pub tool_calls: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub by_model: BTreeMap<String, ModelAgg>,
    /// provider → 模型 → 聚合：web 端按天定价时 provider 的费用也从这里累加，和总费用同一个口径
    pub by_provider: BTreeMap<String, BTreeMap<String, ModelAgg>>,
    /// 推理强度 → 步数：看强度的占比怎么随时间变
    pub by_effort: BTreeMap<String, u32>,
    /// 工具名 → 调用次数
    pub tools: BTreeMap<String, u32>,
    /// skill → 加载次数
    pub skills: BTreeMap<String, u32>,
    /// shell 程序 → 用到它的调用次数
    pub programs: BTreeMap<String, u32>,
    /// prompt 按上下文组成拆开（见 stats::TurnStat::composition）
    pub composition: Mix,
}

/// 一个会话落在范围里的 turn 之和。web 端拿它做会话排行，按 cwd 归成项目
#[derive(Serialize, Default)]
pub struct SessionRow {
    /// 快照 tree hash，会话页的路由参数
    pub id: String,
    pub provider: String,
    pub title: Option<String>,
    /// 工作目录（`/` 分隔）；拿不到就 None
    pub cwd: Option<String>,
    /// 工作目录所在的 git 仓库（`crate::repo` 的统一写法）；有它时项目按仓库归，没有就按目录
    pub repo: Option<String>,
    pub parent_session: Option<String>,
    /// 导入的统计，没有原文：没有会话页可看，不知道时长
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
    pub turns: u32,
    pub steps: u32,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub first_ts: Option<DateTime<Utc>>,
    pub last_ts: Option<DateTime<Utc>>,
    /// web 端按模型定价
    pub by_model: BTreeMap<String, ModelAgg>,
    /// 单步最大的 prompt（新输入 + 缓存读写），即上下文最满的时候
    pub peak_ctx: u64,
    /// 干活最久的一轮：模型时间 + 工具时间，以墙钟为上限（同时跑的工具各计各的，加起来会超过）
    pub longest_turn_ms: u64,
    pub compactions: u32,
    /// 最后一条人打的消息（单行、最多 200 字符）；整个会话的，不受范围影响
    pub last_user: Option<String>,
    /// 会话末尾的上下文 tokens（最后一次请求的实际 prompt + 之后新增的估算）；不受范围影响
    pub ctx: u64,
    /// 会话末尾上下文的组成，合计是 ctx
    pub ctx_parts: Mix,
    /// ctx 全是估算（没有一步报过 prompt）
    pub ctx_estimated: bool,
    /// 范围内各步 prompt 按上下文组成拆开之和
    pub composition: Mix,
    /// 范围内：工具名 → 调用次数、skill → 加载次数、shell 程序 → 调用次数（点排行项过滤会话用）
    pub tools: BTreeMap<String, u32>,
    pub skills: BTreeMap<String, u32>,
    pub programs: BTreeMap<String, u32>,
}

/// 一个 (星期, 小时) 格子；只输出有 turn 的格子
#[derive(Serialize, Default)]
pub struct HourCell {
    /// 0 = 周一
    pub weekday: u8,
    pub hour: u8,
    pub turns: u32,
    /// turn 的模型 / 工具 / 墙钟时间整块记在 turn 开始的那个小时
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub by_model: BTreeMap<String, Tokens>,
}

/// turn 墙钟时间分布的分桶上界（不含）：10 s、30 s、1、2、5、10、30、60 min；最后一桶没有上界
const TURN_EDGES_MS: [u64; 8] = [10_000, 30_000, 60_000, 120_000, 300_000, 600_000, 1_800_000, 3_600_000];
/// 最慢 turn 列表的长度
const SLOWEST: usize = 10;

/// 范围内 turn 的墙钟时间分布
#[derive(Serialize, Default)]
pub struct TurnDurations {
    pub edges_ms: Vec<u64>,
    /// 每桶的 turn 数，比 edges_ms 多一桶
    pub counts: Vec<u32>,
    pub p50_ms: u64,
    pub p90_ms: u64,
    pub max_ms: u64,
    /// 最慢的几个 turn，从慢到快
    pub slowest: Vec<SlowTurn>,
}

#[derive(Serialize, Clone)]
pub struct SlowTurn {
    /// 会话的快照 tree hash（会话页路由参数）
    pub session_id: String,
    pub provider: String,
    pub title: Option<String>,
    /// turn id，会话页的锚点是 `turn-t:<id>`
    pub turn: String,
    pub ts: DateTime<Utc>,
    pub wall_ms: u64,
    /// 模型时间 + 工具时间：墙钟里真正在干活的部分，剩下的是等人、闲置
    pub active_ms: u64,
    pub steps: u32,
    pub tool_calls: u32,
    /// web 端按模型定价
    pub by_model: BTreeMap<String, ModelAgg>,
}

impl TurnDurations {
    fn build(mut ms: Vec<u64>, slowest: Vec<SlowTurn>) -> Self {
        ms.sort_unstable();
        let mut counts = vec![0; TURN_EDGES_MS.len() + 1];
        for &v in &ms {
            counts[TURN_EDGES_MS.partition_point(|&e| e <= v)] += 1;
        }
        // 最近秩：第 ⌈p·n⌉ 个
        let pct = |p: f64| ms.get(((p * ms.len() as f64).ceil() as usize).max(1) - 1).copied().unwrap_or(0);
        Self {
            edges_ms: TURN_EDGES_MS.to_vec(),
            counts,
            p50_ms: pct(0.5),
            p90_ms: pct(0.9),
            max_ms: ms.last().copied().unwrap_or(0),
            slowest,
        }
    }
}

/// 请求的时间范围：本地日期，两端都含；since 是滚动窗口（"最近 24 小时"）的精确起点，和 from 同时给时取更晚的
#[derive(Serialize, Clone, Copy, Default)]
pub struct Range {
    pub from: Option<NaiveDate>,
    pub to: Option<NaiveDate>,
    pub since: Option<DateTime<Utc>>,
}

/// 按 provider / 模型 / 项目过滤；空集合表示不限
#[derive(Serialize, Clone, Default)]
pub struct Filter {
    pub providers: BTreeSet<String>,
    pub models: BTreeSet<String>,
    /// 项目键（见 project_key）；拿不到 cwd 的会话记作空串
    pub projects: BTreeSet<String>,
}

/// 工作目录 → 它所在仓库的统一地址；认不出是 None
pub type RepoOf<'a> = &'a dyn Fn(&str) -> Option<String>;

/// 能选的 provider、模型和项目：全部数据里出现过的，不受过滤和时间范围影响
#[derive(Serialize, Default)]
pub struct Options {
    pub providers: BTreeSet<String>,
    pub models: BTreeSet<String>,
    pub projects: BTreeSet<String>,
}

#[derive(Serialize)]
pub struct Summary {
    /// 分桶用的时区偏移（分钟，东为正）
    pub tz_offset_min: i32,
    pub range: Range,
    pub filter: Filter,
    pub options: Options,
    /// 全部数据的时间跨度（不受 range 影响），给范围选择器定边界
    pub available: (Option<DateTime<Utc>>, Option<DateTime<Utc>>),
    pub totals: Totals,
    pub by_provider: BTreeMap<String, ProviderAgg>,
    pub by_model: BTreeMap<String, ModelAgg>,
    /// 工具名 → 统计（每项带 category）
    pub by_tool: BTreeMap<String, ToolAgg>,
    /// 跨 harness 的工具类别：shell / read / edit / search / web / agent / user / mcp / meta / other
    pub by_category: BTreeMap<ToolCategory, ToolAgg>,
    /// 推理强度 → 模型 → 聚合；只含带强度的步（Claude Code、Codex）
    pub by_effort: ByTag,
    /// skill → 模型 → 聚合；只含归属了 skill 的步（Claude Code）
    pub by_skill: ByTag,
    /// skill 加载：次数、最后一次、会话数、路径与来源
    pub skills: UseTable,
    /// shell 命令用到的程序：次数、失败、最后一次、会话数
    pub programs: UseTable,
    /// 语言 → 编辑工具增删的行数和字符数。口径见 harl-core::churn：shell 命令改的文件不在内；
    /// 临时目录里的也不算，多是跑一次就扔的脚本
    pub languages: ByLanguage,
    /// 同一口径下认不出语言的文件
    pub other_lines: Churn,
    /// 范围内全部 prompt 按上下文组成拆开（billed 输入的组成）
    pub composition: Mix,
    pub daily: Vec<Day>,
    /// 本地时区的 星期 × 小时 分桶，稀疏
    pub hourly: Vec<HourCell>,
    /// 范围内有 turn 的会话，按最后活动时间倒序
    pub sessions: Vec<SessionRow>,
    pub turn_durations: TurnDurations,
}

/// 纯聚合：`snapshots` 是全部最新快照连同派生数据（`derived::snapshots`），不碰存储。
/// `repo_of` 认工作目录在哪个仓库：同一个仓库的各个 clone、worktree 归成一个项目
pub fn build(snapshots: &[Snapshot], tz_offset_min: i32, range: Range, filter: Filter, repo_of: RepoOf) -> Summary {
    let tz = FixedOffset::east_opt(tz_offset_min * 60).unwrap_or(FixedOffset::east_opt(0).unwrap());
    // 本地日期 → UTC 边界；to 是含的那天，所以取次日零点
    let bound = |d: NaiveDate| tz.from_local_datetime(&d.and_hms_opt(0, 0, 0).unwrap()).single().map(|t| t.to_utc());
    let from_utc = range.from.and_then(bound).max(range.since);
    let to_utc = range.to.and_then(|d| bound(d.succ_opt().unwrap_or(d)));
    let in_range = |ts: DateTime<Utc>| from_utc.is_none_or(|f| ts >= f) && to_utc.is_none_or(|t| ts < t);

    let mut totals = Totals::default();
    let mut available = (None, None);
    let mut by_provider: BTreeMap<String, ProviderAgg> = BTreeMap::new();
    let mut by_model: BTreeMap<String, ModelAgg> = BTreeMap::new();
    let mut by_tool: BTreeMap<String, ToolAgg> = BTreeMap::new();
    let mut by_category: BTreeMap<ToolCategory, ToolAgg> = BTreeMap::new();
    let mut by_effort = ByTag::new();
    let mut by_skill = ByTag::new();
    let mut skills = UseTable::new();
    let mut programs = UseTable::new();
    let mut languages = ByLanguage::new();
    let mut composition = Mix::default();
    // 本地日期 → Day；NaiveDate 的顺序和 YYYY-MM-DD 字符串一致，输出时才格式化
    let mut days: BTreeMap<NaiveDate, Day> = BTreeMap::new();
    let mut hourly: BTreeMap<(u8, u8), HourCell> = BTreeMap::new();
    let mut options = Options::default();
    let mut sessions: Vec<SessionRow> = Vec::new();
    let mut turn_ms: Vec<u64> = Vec::new();
    // 保持从慢到快，最多 SLOWEST 个
    let mut slowest: Vec<SlowTurn> = Vec::new();

    for Snapshot { rec, stats: s, head } in snapshots {
        // 一轮都没有的（空会话、workflow 的运行日志）不贡献任何数字，它们的项目也不列进选项
        if s.turn_stats.is_empty() {
            continue;
        }
        let repo = head.cwd.as_deref().and_then(repo_of);
        // 项目：在仓库里的按仓库（`git:` 开头），不在的按目录
        let project = project_of(repo.as_deref(), head.cwd.as_deref());
        options.projects.insert(project.clone());
        available.0 = min_opt(available.0, s.first_ts);
        available.1 = available.1.max(s.last_ts);
        options.providers.insert(rec.provider.clone());
        options.models.extend(s.by_model.keys().cloned());
        if !filter.providers.is_empty() && !filter.providers.contains(&rec.provider) {
            continue;
        }
        if !filter.projects.is_empty() && !filter.projects.contains(&project_key(&project)) {
            continue;
        }

        let mut row = SessionRow {
            id: rec.tree.clone(),
            provider: rec.provider.clone(),
            title: head.title.clone(),
            cwd: head.cwd.clone(),
            repo,
            parent_session: head.parent.clone(),
            imported: is_imported(&rec.source),
            last_user: s.last_user.clone(),
            ctx: s.ctx.tokens,
            ctx_parts: s.ctx.parts,
            ctx_estimated: s.ctx.estimated,
            ..Default::default()
        };
        // skill 的来源要用会话的 cwd 判断，先在会话内攒着
        let mut row_skills = UseTable::new();
        let provider = rec.provider.clone();
        let p = by_provider.entry(rec.provider.clone()).or_default();

        for t in s.turn_stats.iter().filter(|t| t.ts.is_some_and(in_range)) {
            let Some(t) = filter.pick(t) else { continue };
            let t = &*t;
            let ts = t.ts.unwrap();
            // 导入的不知道用了多久，不进时长分布
            if !row.imported {
                turn_ms.push(t.wall_ms);
                if slowest.len() < SLOWEST || slowest.last().is_some_and(|s| t.wall_ms > s.wall_ms) {
                    let at = slowest.partition_point(|s| s.wall_ms >= t.wall_ms);
                    slowest.insert(
                        at,
                        SlowTurn {
                            session_id: rec.tree.clone(),
                            provider: provider.clone(),
                            title: row.title.clone(),
                            turn: t.id.clone(),
                            ts,
                            wall_ms: t.wall_ms,
                            active_ms: t.model_ms + t.tool_ms,
                            steps: t.steps,
                            tool_calls: t.tool_calls,
                            by_model: t.by_model.clone(),
                        },
                    );
                    slowest.truncate(SLOWEST);
                }
            }
            row.turns += 1;
            row.steps += t.steps;
            row.tool_calls += t.tool_calls;
            row.tokens.add(&t.tokens);
            row.model_ms += t.model_ms;
            row.tool_ms += t.tool_ms;
            row.wall_ms += t.wall_ms;
            row.first_ts = min_opt(row.first_ts, Some(ts));
            row.last_ts = row.last_ts.max(Some(ts));
            row.tool_failures += t.tool_failures;
            row.peak_ctx = row.peak_ctx.max(t.peak_ctx);
            row.longest_turn_ms = row.longest_turn_ms.max((t.model_ms + t.tool_ms).min(t.wall_ms));
            row.compactions += t.signals.compactions;
            totals.review.add(&t.review);
            totals.signals.add(&t.signals);
            totals.hook_ms += t.hook_ms;

            let local = ts.with_timezone(&tz);
            let d = days.entry(local.date_naive()).or_default();
            d.turns += 1;
            d.steps += t.steps;
            d.tool_calls += t.tool_calls;
            d.tokens.add(&t.tokens);
            d.model_ms += t.model_ms;
            d.tool_ms += t.tool_ms;
            d.wall_ms += t.wall_ms;
            let (wd, h) = (local.weekday().num_days_from_monday() as u8, local.hour() as u8);
            let cell = hourly.entry((wd, h)).or_insert_with(|| HourCell { weekday: wd, hour: h, ..Default::default() });
            cell.turns += 1;
            cell.model_ms += t.model_ms;
            cell.tool_ms += t.tool_ms;
            cell.wall_ms += t.wall_ms;

            for (m, a) in &t.by_model {
                slot(&mut row.by_model, m).add(a);
                slot(&mut by_model, m).add(a);
                slot(&mut p.by_model, m).add(a);
                slot(&mut d.by_model, m).add(a);
                slot(slot(&mut d.by_provider, &provider), m).add(a);
                slot(&mut cell.by_model, m).add(&a.tokens);
            }
            for (name, a) in &t.by_tool {
                slot(&mut by_tool, name).add(a);
                by_category.entry(a.category).or_default().add(a);
                *slot(&mut row.tools, name) += a.calls;
                *slot(&mut d.tools, name) += a.calls;
            }
            stats::merge_uses(&mut row_skills, &t.skills);
            stats::merge_uses(&mut programs, &t.programs);
            churn::merge(&mut languages, &t.languages);
            for (name, u) in &t.skills {
                *slot(&mut row.skills, name) += u.n;
                *slot(&mut d.skills, name) += u.n;
            }
            for (name, u) in &t.programs {
                *slot(&mut row.programs, name) += u.n;
                *slot(&mut d.programs, name) += u.n;
            }
            row.composition.add(&t.composition);
            d.composition.add(&t.composition);
            composition.add(&t.composition);
            stats::merge_tags(&mut by_effort, &t.by_effort);
            for (e, models) in &t.by_effort {
                *slot(&mut d.by_effort, e) += models.values().map(|a| a.steps).sum::<u32>();
            }
            stats::merge_tags(&mut by_skill, &t.by_skill);
        }
        if row.turns == 0 {
            continue;
        }
        // 会话数：这个会话在范围内用过的每一项各记一次
        for name in row.tools.keys() {
            by_tool.entry(name.clone()).or_default().sessions += 1;
        }
        for name in row.programs.keys() {
            programs.entry(name.clone()).or_default().sessions += 1;
        }
        for (name, mut u) in row_skills {
            u.sessions = 1;
            u.source = u.path.as_deref().map(|p| skill_source(p, row.cwd.as_deref()).to_string());
            skills.entry(name).or_default().add(&u);
        }

        totals.sessions += 1;
        totals.turns += row.turns;
        totals.steps += row.steps;
        totals.tool_calls += row.tool_calls;
        totals.tool_failures += row.tool_failures;
        totals.tokens.add(&row.tokens);
        totals.model_ms += row.model_ms;
        totals.tool_ms += row.tool_ms;
        totals.wall_ms += row.wall_ms;
        totals.first_ts = min_opt(totals.first_ts, row.first_ts);
        totals.last_ts = totals.last_ts.max(row.last_ts);

        p.sessions += 1;
        p.turns += row.turns;
        p.tokens.add(&row.tokens);
        p.model_ms += row.model_ms;
        p.tool_ms += row.tool_ms;
        p.wall_ms += row.wall_ms;
        sessions.push(row);
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s.last_ts));
    by_provider.retain(|_, p| p.sessions > 0);
    languages.remove(churn::SCRATCH);
    let other_lines = languages.remove(churn::OTHER).unwrap_or_default();

    let daily = days
        .into_iter()
        .map(|(date, mut d)| {
            d.date = date.format("%Y-%m-%d").to_string();
            d
        })
        .collect();
    Summary {
        tz_offset_min,
        range,
        filter,
        options,
        available,
        totals,
        by_provider,
        by_model,
        by_tool,
        by_category,
        by_effort,
        by_skill,
        skills,
        programs,
        languages,
        other_lines,
        composition,
        daily,
        hourly: hourly.into_values().collect(),
        sessions,
        turn_durations: TurnDurations::build(turn_ms, slowest),
    }
}

impl Filter {
    /// 按模型过滤一个 turn：没选模型原样返回；没用到所选模型的 turn 丢掉；
    /// 否则只留所选模型的 by_model，并据此重算 steps / tokens / model_ms
    fn pick<'a>(&self, t: &'a TurnStat) -> Option<Cow<'a, TurnStat>> {
        if self.models.is_empty() {
            return Some(Cow::Borrowed(t));
        }
        let by_model: BTreeMap<String, ModelAgg> =
            t.by_model.iter().filter(|(m, _)| self.models.contains(*m)).map(|(m, a)| (m.clone(), a.clone())).collect();
        if by_model.is_empty() {
            return None;
        }
        let mut sum = ModelAgg::default();
        for a in by_model.values() {
            sum.add(a);
        }
        let prompt = Tokens::prompt;
        let composition =
            if prompt(&t.tokens) == 0 { Mix::default() } else { t.composition.scaled_to(prompt(&sum.tokens)) };
        Some(Cow::Owned(TurnStat {
            steps: sum.steps,
            tokens: sum.tokens,
            model_ms: sum.model_ms,
            by_model,
            by_tool: t.by_tool.clone(),
            by_effort: self.pick_tags(&t.by_effort),
            by_skill: self.pick_tags(&t.by_skill),
            id: t.id.clone(),
            review: t.review.clone(),
            skills: t.skills.clone(),
            programs: t.programs.clone(),
            languages: t.languages.clone(),
            places: t.places.clone(),
            composition,
            ..*t
        }))
    }

    /// 标签下只留所选模型，留空的标签去掉
    fn pick_tags(&self, tags: &ByTag) -> ByTag {
        tags.iter()
            .map(|(tag, models)| {
                let kept = models.iter().filter(|(m, _)| self.models.contains(*m)).map(|(m, a)| (m.clone(), a.clone()));
                (tag.clone(), kept.collect::<BTreeMap<_, _>>())
            })
            .filter(|(_, models)| !models.is_empty())
            .collect()
    }
}

/// 项目键（`Filter::projects` 用它）：和 web 侧栏的分组一致（lib/project.ts）——小写、`/` 分隔、去掉结尾斜杠，
/// 所以 Windows 上大小写不同的同一个目录算一个项目；仓库（`git:` 开头）同样只是小写
pub fn project_key(cwd: &str) -> String {
    normalize::path_key(cwd)
}

/// 会话归到的项目（`Options::projects` 里的写法）：在仓库里的按仓库（`git:` 开头），不在的按目录，没有 cwd 是空串
pub fn project_of(repo: Option<&str>, cwd: Option<&str>) -> String {
    match repo {
        Some(r) => format!("git:{r}"),
        None => cwd.unwrap_or_default().to_string(),
    }
}

/// skill 从哪来：内置（`bundled:` 前缀）、插件目录、会话 cwd 下的项目 skill，其余算用户自己的
fn skill_source(path: &str, cwd: Option<&str>) -> &'static str {
    let p = project_key(path);
    if p.starts_with("bundled:") {
        return "bundled";
    }
    if p.contains("/plugins/") {
        return "plugin";
    }
    match cwd.map(project_key).filter(|c| !c.is_empty()) {
        Some(c) if p.strip_prefix(c.as_str()).is_some_and(|r| r.starts_with('/')) => "project",
        _ => "user",
    }
}

/// 两个可选时间里较早的；只有一个就是它（`Option::min` 会让 None 赢，较晚的直接用 `Option::max`）
fn min_opt(a: Option<DateTime<Utc>>, b: Option<DateTime<Utc>>) -> Option<DateTime<Utc>> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

/// 逗号分隔的名字（provider、model）→ 集合：去掉两边空白和空项。`/api/summary` 和 MCP 的过滤共用
pub fn csv<'a>(parts: impl IntoIterator<Item = &'a str>) -> BTreeSet<String> {
    parts.into_iter().flat_map(|s| s.split(',')).map(str::trim).filter(|s| !s.is_empty()).map(String::from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::derived;
    use crate::testkit::two_sessions;

    fn agg(steps: u32, input: u64, ms: u64) -> ModelAgg {
        ModelAgg { steps, tokens: Tokens { input, ..Default::default() }, model_ms: ms, ..Default::default() }
    }

    fn turn() -> TurnStat {
        TurnStat {
            ts: Some(Utc::now()),
            steps: 3,
            tool_calls: 2,
            tokens: Tokens { input: 30, ..Default::default() },
            model_ms: 300,
            wall_ms: 1000,
            by_model: BTreeMap::from([("a".into(), agg(2, 20, 200)), ("b".into(), agg(1, 10, 100))]),
            ..Default::default()
        }
    }

    fn only(models: &[&str]) -> Filter {
        Filter { models: models.iter().map(|m| m.to_string()).collect(), ..Default::default() }
    }

    // 模型过滤：只留所选模型的份额，工具和墙钟按整个 turn；没用到所选模型的 turn 丢掉
    #[test]
    fn model_filter_splits_turn() {
        let t = turn();
        let picked = only(&["b"]).pick(&t).expect("用到了 b");
        assert_eq!((picked.steps, picked.tokens.input, picked.model_ms), (1, 10, 100));
        assert_eq!((picked.tool_calls, picked.wall_ms), (2, 1000));
        assert_eq!(picked.by_model.keys().collect::<Vec<_>>(), ["b"]);
        assert!(only(&["c"]).pick(&t).is_none());
        // 推理强度 / skill 也只留所选模型，没剩下模型的标签去掉
        let t = TurnStat {
            by_effort: BTreeMap::from([
                ("high".into(), BTreeMap::from([("a".into(), agg(1, 1, 1)), ("b".into(), agg(1, 2, 2))])),
                ("max".into(), BTreeMap::from([("a".into(), agg(1, 3, 3))])),
            ]),
            ..turn()
        };
        let picked = only(&["b"]).pick(&t).unwrap();
        assert_eq!(picked.by_effort.keys().collect::<Vec<_>>(), ["high"]);
        assert_eq!(picked.by_effort["high"].keys().collect::<Vec<_>>(), ["b"]);
        assert!(matches!(Filter::default().pick(&t), Some(Cow::Borrowed(_))));
    }

    // 范围聚合：工具 / skill / 程序带会话数和最后一次，组成合计等于 prompt 之和；范围和项目过滤照样生效
    #[test]
    fn range_tables_and_composition() {
        let (dir, store) = two_sessions();
        let s = build(&derived::snapshots(&store).unwrap(), 0, Range::default(), Filter::default(), &|_| None);
        assert_eq!((s.programs["git"].n, s.programs["git"].sessions), (2, 2));
        assert_eq!((s.programs["npm"].n, s.programs["npm"].sessions), (1, 1));
        assert!(!s.programs.contains_key("cd"));
        assert_eq!(s.by_tool["Bash"].sessions, 2);
        assert_eq!(s.by_tool["Bash"].last_ts.unwrap().to_rfc3339(), "2026-09-20T00:00:02+00:00");
        let pdf = &s.skills["pdf"];
        assert_eq!((pdf.n, pdf.sessions, pdf.source.as_deref()), (1, 1, Some("project")));
        assert_eq!(pdf.path.as_deref(), Some(r"E:\p\a\.claude\skills\pdf"));
        // a：100 + 200，b：100
        assert_eq!(s.composition.sum(), 400);
        let day: BTreeMap<_, _> = s.daily.iter().map(|d| (d.date.as_str(), d)).collect();
        assert_eq!(day["2026-09-19"].skills["pdf"], 1);
        assert_eq!(day["2026-09-20"].programs["npm"], 1);
        assert_eq!(day["2026-09-19"].composition.sum(), 300);
        let row_b = s.sessions.iter().find(|r| r.cwd.as_deref() == Some("/srv/b")).unwrap();
        assert_eq!(row_b.programs.keys().collect::<Vec<_>>(), ["git", "npm"]);
        assert_eq!(row_b.tools["Bash"], 1);
        assert_eq!(row_b.last_user.as_deref(), Some("go"));
        assert_eq!(row_b.ctx_parts.sum(), row_b.ctx);
        // 干活的时间不超过墙钟，也不超过各轮之和
        assert!(
            row_b.longest_turn_ms > 0 && row_b.longest_turn_ms <= row_b.wall_ms.min(row_b.model_ms + row_b.tool_ms)
        );

        // 只看 9-19：npm 不在了
        let d = |s: &str| Some(s.parse::<NaiveDate>().unwrap());
        let s = build(
            &derived::snapshots(&store).unwrap(),
            0,
            Range { from: d("2026-09-19"), to: d("2026-09-19"), since: None },
            Filter::default(),
            &|_| None,
        );
        assert!(!s.programs.contains_key("npm"));
        assert_eq!(s.programs["git"].sessions, 1);
        assert_eq!(s.composition.sum(), 300);
        // 只看项目 b：没有 skill
        let f = Filter { projects: BTreeSet::from(["/srv/b".to_string()]), ..Default::default() };
        let s = build(&derived::snapshots(&store).unwrap(), 0, Range::default(), f, &|_| None);
        assert!(s.skills.is_empty());
        assert_eq!(s.by_tool["Bash"].sessions, 1);
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 在仓库里的会话按仓库归项目：选项里是 `git:` 加地址，过滤用它的小写键，行上带着仓库
    #[test]
    fn projects_by_repository() {
        let (dir, store) = two_sessions();
        let snaps = derived::snapshots(&store).unwrap();
        let repo_of = |cwd: &str| (cwd == "/srv/b").then(|| "github.com/Owner/B".to_string());
        let s = build(&snaps, 0, Range::default(), Filter::default(), &repo_of);
        assert!(s.options.projects.contains("git:github.com/Owner/B"));
        assert!(!s.options.projects.contains("/srv/b"));
        let row = s.sessions.iter().find(|r| r.cwd.as_deref() == Some("/srv/b")).unwrap();
        assert_eq!(row.repo.as_deref(), Some("github.com/Owner/B"));
        let f = Filter { projects: BTreeSet::from(["git:github.com/owner/b".to_string()]), ..Default::default() };
        let only = build(&snaps, 0, Range::default(), f, &repo_of);
        assert_eq!(only.sessions.len(), 1);
        assert_eq!(only.sessions[0].cwd.as_deref(), Some("/srv/b"));
        drop(store);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 模型过滤：上下文组成按所选模型的 prompt 占比取，skill / 程序按整个 turn
    #[test]
    fn model_filter_scales_composition() {
        let t = TurnStat {
            composition: Mix { system: 15, user: 15, ..Default::default() },
            programs: UseTable::from([("git".into(), stats::UseAgg { n: 2, ..Default::default() })]),
            languages: ByLanguage::from([("Rust".into(), churn::Churn { lines_added: 3, ..Default::default() })]),
            ..turn()
        };
        let picked = only(&["b"]).pick(&t).unwrap();
        // b 的 prompt 10 / 全部 30
        assert_eq!(picked.composition.sum(), 10);
        assert_eq!((picked.composition.system, picked.composition.user), (5, 5));
        assert_eq!(picked.programs["git"].n, 2);
        assert_eq!(picked.languages["Rust"].lines_added, 3);
    }

    #[test]
    fn skill_source_from_path() {
        assert_eq!(skill_source("bundled:simplify", Some("E:/x")), "bundled");
        assert_eq!(skill_source(r"C:\Users\me\.claude\plugins\cache\p\skills\tdd", None), "plugin");
        assert_eq!(skill_source(r"E:\Code\Harl\.claude\skills\x", Some("e:/code/harl")), "project");
        assert_eq!(skill_source("E:/code/harl2/.claude/skills/x", Some("E:/code/harl")), "user");
        assert_eq!(skill_source("/home/me/.codex/skills/a/SKILL.md", Some("/srv/p")), "user");
    }

    // 项目键和 web 侧栏同一口径：大小写、分隔符、结尾斜杠不同的同一目录是一个项目
    #[test]
    fn project_key_normalizes() {
        assert_eq!(project_key(r"E:\code\Harl\"), "e:/code/harl");
        assert_eq!(project_key("e:/code/harl"), "e:/code/harl");
        assert_eq!(project_key(""), "");
    }

    // 分桶按上界（不含），百分位取最近秩
    #[test]
    fn turn_durations_buckets_and_percentiles() {
        let d = TurnDurations::build(vec![5_000, 10_000, 45_000, 3_600_000, 7_200_000], Vec::new());
        assert_eq!(d.counts, [1, 1, 1, 0, 0, 0, 0, 0, 2]);
        assert_eq!((d.p50_ms, d.p90_ms, d.max_ms), (45_000, 7_200_000, 7_200_000));
        let empty = TurnDurations::build(Vec::new(), Vec::new());
        assert_eq!((empty.p50_ms, empty.max_ms), (0, 0));
    }

    // 导入的统计：计入汇总、不进时长分布、不进会话列表、不上传；再导一次不累加；有日志的会话只算日志
    #[test]
    fn imported_sessions_count_once_and_yield_to_logs() {
        let (dir, mut store) = two_sessions();
        let line = |session: &str, input: u64| {
            format!(
                r#"{{"provider":"claude-code","session":"{session}","cwd":"/srv/b","turns":[{{"ts":"2026-09-21T00:00:00Z","models":{{"m":{{"steps":2,"input":{input},"output":1,"cache_read":0,"cache_write":0}}}}}}]}}"#
            )
        };
        let file = dir.join("stats.jsonl");
        let mut import = |text: String| {
            std::fs::write(&file, text).unwrap();
            crate::capture::import(&mut store, &file).unwrap()
        };
        // s1 有日志
        let text = [line("s1", 1_000_000), line("gone", 5000)].join("\n");
        assert_eq!(import(text.clone()), (2, 2));
        assert_eq!(import(text), (2, 0));
        assert_eq!(import(line("gone", 7000)), (1, 1));

        let snapshots = derived::snapshots(&store).unwrap();
        let s = build(&snapshots, 0, Range::default(), Filter::default(), &|_| None);
        assert_eq!((s.totals.sessions, s.totals.tokens.input), (3, 7000 + 100 + 200 + 100));
        assert_eq!(s.turn_durations.counts.iter().sum::<u32>(), 2);
        let row = &s.sessions[0];
        assert!(row.imported && row.cwd.as_deref() == Some("/srv/b"));
        assert_eq!(row.by_model["m"].untimed, 2);

        let listed = crate::api::session_list(&store, &store.latest().unwrap(), &crate::repo::Repos::open(&dir));
        assert_eq!(listed.len(), 2);
        let up = crate::cloud::rollup(&snapshots, &Default::default());
        let sent: u64 = up.usage.iter().map(|u| u.agg.tokens.input).sum();
        assert_eq!(sent, 400);
        let _ = std::fs::remove_dir_all(dir);
    }
}
