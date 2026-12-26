//! 一个会话的统计：事件流 → tokens / 费用 / 时间 / 工具，纯函数。
//!
//! 时间的定义（都是从事件时间戳推的，harness 没有显式记录）：
//! - step 的模型时间 = 这一步最后一条 assistant 事件的 ts − 这一步开始前最后一个事件的 ts（tool_result / 用户输入）。
//!   含思考和流式输出的全过程。
//! - 工具时间 = tool_result.ts − tool_call.ts，按 call_id 配对。
//! - turn 的墙钟时间优先用显式时长（`duration_ms`），没有就按停止事件分段，累加每段首尾事件之差。
//! - 恢复会话时补写的记录（`backfilled`）不算时间：它的 ts 是恢复的时刻，墙钟、模型、工具时间都只到中断前最后一个事件。
//! - usage 每步取最后一份（Claude Code 同一 requestId 的每行都带一份快照，pfh 在 step_completed 上）。
//! - 推理强度 / skill 按步归属：一步取它第一条带这个字段的模型事件。
//! - skill 加载、shell 程序按事件归属到当时的 turn：加载见 composition::SkillLoad，程序见 programs（调用时计数，结果失败记 failures）。
//! - 工具调用动到的地方按 turn 累计，见 places。
//! - 上下文组成见 composition：每步的估算按这步的实际 prompt 校准后累加（billed 的输入按类别拆开），会话末尾另记当前上下文。

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::churn::{self, ByLanguage};
use crate::composition::{self, Composer, Mix};
use crate::event::{Event, Kind, Review, Role, Signal, ToolCategory, Usage, Verdict};
use crate::places::{self, Places};
use crate::programs;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// cache_write 里按 1 小时 TTL 写的部分，其余按 5 分钟算（见 event::Usage）
    #[serde(default)]
    pub cache_write_1h: u64,
    /// output 里的推理部分（只有报这个数的 harness 才有）
    #[serde(default)]
    pub reasoning: u64,
}

impl Tokens {
    fn add_usage(&mut self, u: &Usage) {
        self.input += u.input.unwrap_or(0);
        self.output += u.output.unwrap_or(0);
        self.cache_read += u.cache_read.unwrap_or(0);
        self.cache_write += u.cache_write.unwrap_or(0);
        self.cache_write_1h += u.cache_write_1h.unwrap_or(0);
        self.reasoning += u.reasoning.unwrap_or(0);
    }

    /// 一次请求的 prompt：新输入 + 缓存读写（上下文占用、组成校准都按它）
    pub fn prompt(&self) -> u64 {
        self.input + self.cache_read + self.cache_write
    }

    /// 合计：prompt 加输出（reasoning 已经算在 output 里）
    pub fn total(&self) -> u64 {
        self.prompt() + self.output
    }

    pub fn add(&mut self, o: &Tokens) {
        self.input += o.input;
        self.output += o.output;
        self.cache_read += o.cache_read;
        self.cache_write += o.cache_write;
        self.cache_write_1h += o.cache_write_1h;
        self.reasoning += o.reasoning;
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct ModelAgg {
    pub steps: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    /// 其中不知道用了多久的步（没进 model_ms）：算每步平均时长时不算它们
    #[serde(default, skip_serializing_if = "is_zero")]
    pub untimed: u32,
}

impl ModelAgg {
    pub fn add(&mut self, o: &ModelAgg) {
        self.steps += o.steps;
        self.tokens.add(&o.tokens);
        self.model_ms += o.model_ms;
        self.untimed += o.untimed;
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct ToolAgg {
    pub category: ToolCategory,
    pub calls: u32,
    pub failures: u32,
    pub ms: u64,
    /// 其中不知道用了多久的调用（没进 ms）：算平均时长时不算它们
    #[serde(default, skip_serializing_if = "is_zero")]
    pub untimed: u32,
    /// 最后一次调用结果的时间
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ts: Option<DateTime<Utc>>,
    /// 用过它的会话数；只有仪表盘的范围聚合填
    #[serde(default, skip_serializing_if = "is_zero")]
    pub sessions: u32,
}

impl ToolAgg {
    pub fn add(&mut self, o: &ToolAgg) {
        self.category = o.category;
        self.calls += o.calls;
        self.failures += o.failures;
        self.ms += o.ms;
        self.untimed += o.untimed;
        self.last_ts = self.last_ts.max(o.last_ts);
        self.sessions += o.sessions;
    }
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// skill 加载、shell 程序的使用表：次数、最后一次
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct UseAgg {
    pub n: u32,
    /// 程序：所在的调用失败了几次；skill 不记
    #[serde(default, skip_serializing_if = "is_zero")]
    pub failures: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_ts: Option<DateTime<Utc>>,
    /// 用过它的会话数；只有仪表盘的范围聚合填
    #[serde(default, skip_serializing_if = "is_zero")]
    pub sessions: u32,
    /// skill 的 SKILL.md 所在目录或文件（日志里有才有：Claude Code 的 Base directory、Codex 的 `<path>`、dsh 的 source.path）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// skill 的来源：bundled / plugin / project / user，仪表盘按路径和会话 cwd 推断
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

impl UseAgg {
    pub fn add(&mut self, o: &UseAgg) {
        self.n += o.n;
        self.failures += o.failures;
        self.sessions += o.sessions;
        // 路径、来源跟着最近一次用的走
        if o.path.is_some() && (self.path.is_none() || o.last_ts >= self.last_ts) {
            self.path.clone_from(&o.path);
            self.source.clone_from(&o.source);
        }
        self.last_ts = self.last_ts.max(o.last_ts);
    }
}

pub type UseTable = BTreeMap<String, UseAgg>;

/// 把一张使用表并进另一张
pub fn merge_uses(into: &mut UseTable, from: &UseTable) {
    for (k, v) in from {
        slot(into, k).add(v);
    }
}

/// `m[k]`，没有就插入默认值；已有的键不为 entry 分配新 String（仪表盘每个 turn 都要并几张表）
pub fn slot<'a, V: Default>(m: &'a mut BTreeMap<String, V>, k: &str) -> &'a mut V {
    if !m.contains_key(k) {
        m.insert(k.to_string(), V::default());
    }
    m.get_mut(k).unwrap()
}

/// 一次使用记进表里
fn record_use(into: &mut UseTable, name: &str, ts: Option<DateTime<Utc>>, path: Option<&str>) {
    let u = into.entry(name.to_string()).or_default();
    u.n += 1;
    u.last_ts = u.last_ts.max(ts);
    if let Some(p) = path {
        u.path = Some(p.to_string());
    }
}

/// 当前上下文：最后一次请求的实际 prompt 加上之后新进来的估算；组成按它校准
#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CtxNow {
    pub tokens: u64,
    pub parts: Mix,
    /// 没有任何一步报过 prompt，全是估算
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub estimated: bool,
}

/// 标签（推理强度、skill）→ 模型 → 聚合。带着模型是因为费用要按模型折算
pub type ByTag = BTreeMap<String, BTreeMap<String, ModelAgg>>;

/// 把一步记到某个标签下
fn add_tag(into: &mut ByTag, tag: &Option<String>, model: &str, agg: &ModelAgg) {
    if let Some(tag) = tag {
        into.entry(tag.clone()).or_default().entry(model.to_string()).or_default().add(agg);
    }
}

/// 把一张 ByTag 并进另一张
pub fn merge_tags(into: &mut ByTag, from: &ByTag) {
    for (tag, models) in from {
        let dst = slot(into, tag);
        for (m, a) in models {
            slot(dst, m).add(a);
        }
    }
}

/// harness 自动审查（auto 模式分类器）的判定计数。reviews 含放行、拦截和没给结论的
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct ReviewAgg {
    pub reviews: u32,
    pub blocked: u32,
    pub unavailable: u32,
    /// 拦截原因 → 次数；日志里没写原因的记作空串
    pub by_reason: BTreeMap<String, u32>,
}

impl ReviewAgg {
    pub fn add(&mut self, o: &ReviewAgg) {
        self.reviews += o.reviews;
        self.blocked += o.blocked;
        self.unavailable += o.unavailable;
        for (r, n) in &o.by_reason {
            *self.by_reason.entry(r.clone()).or_default() += n;
        }
    }

    pub fn is_empty(&self) -> bool {
        self.reviews == 0
    }

    fn record(&mut self, r: &Review) {
        self.reviews += 1;
        match r.verdict {
            Verdict::Allowed => {}
            Verdict::Blocked => {
                self.blocked += 1;
                *self.by_reason.entry(r.reason.clone().unwrap_or_default()).or_default() += 1;
            }
            Verdict::Unavailable => self.unavailable += 1,
        }
    }
}

/// 一个 turn：仪表盘按天 / 按小时分桶的最小单位
#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct TurnStat {
    /// Event 里的 turn id：会话页用它定位到这个 turn
    #[serde(default)]
    pub id: String,
    pub ts: Option<DateTime<Utc>>,
    pub steps: u32,
    pub tool_calls: u32,
    pub tool_failures: u32,
    pub tokens: Tokens,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub wall_ms: u64,
    pub by_model: BTreeMap<String, ModelAgg>,
    pub by_tool: BTreeMap<String, ToolAgg>,
    #[serde(default, skip_serializing_if = "ReviewAgg::is_empty")]
    pub review: ReviewAgg,
    /// 推理强度 → 模型 → 聚合；只含带强度的步
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub by_effort: ByTag,
    /// skill → 模型 → 聚合；只含归属了 skill 的步
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub by_skill: ByTag,
    #[serde(default, skip_serializing_if = "Signals::is_empty")]
    pub signals: Signals,
    /// 单步最大的 prompt（新输入 + 缓存读写）：这个 turn 里上下文最满的时候
    #[serde(default)]
    pub peak_ctx: u64,
    /// turn 边界上 hook 的执行时间，算在墙钟里
    #[serde(default)]
    pub hook_ms: u64,
    /// skill 名 → 加载次数
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub skills: UseTable,
    /// shell 程序 → 用到它的调用次数
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub programs: UseTable,
    /// 这个 turn 里各步 prompt（新输入 + 缓存读写）按上下文组成拆开之和；只算报了 usage 的步
    #[serde(default, skip_serializing_if = "Mix::is_empty")]
    pub composition: Mix,
    /// 编辑工具增删的行数和字符数，按文件的语言分开，只算成功的调用（见 churn）。合计用 `churn::total`
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub languages: ByLanguage,
    /// 工具调用动到的地方（见 places）。只在本机用来认 turn 属于哪个项目，不上传
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub places: Places,
}

/// 协作节点的计数（见 event::Signal）
#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Signals {
    pub steers: u32,
    pub interrupts: u32,
    pub compactions: u32,
}

impl Signals {
    pub fn add(&mut self, o: &Signals) {
        self.steers += o.steers;
        self.interrupts += o.interrupts;
        self.compactions += o.compactions;
    }

    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn record(&mut self, s: Signal) {
        *match s {
            Signal::Steer => &mut self.steers,
            Signal::Interrupt => &mut self.interrupts,
            Signal::Compaction => &mut self.compactions,
        } += 1;
    }
}

/// SessionStats 的口径版本：本文件的算法或任何 normalizer 的输出口径变了就 +1，index.db 里按 tree 缓存的旧统计自动作废
pub const STATS_VERSION: u32 = 24;

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
pub struct SessionStats {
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
    pub by_model: BTreeMap<String, ModelAgg>,
    pub by_tool: BTreeMap<String, ToolAgg>,
    pub by_category: BTreeMap<ToolCategory, ToolAgg>,
    #[serde(default, skip_serializing_if = "ReviewAgg::is_empty")]
    pub review: ReviewAgg,
    pub turn_stats: Vec<TurnStat>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub skills: UseTable,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub programs: UseTable,
    /// 最后一条人打的消息（单行，最多 LAST_USER_CHARS 个字符）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_user: Option<String>,
    /// 会话末尾的上下文
    #[serde(default)]
    pub ctx: CtxNow,
    /// 全部 turn 的 composition 之和
    #[serde(default, skip_serializing_if = "Mix::is_empty")]
    pub composition: Mix,
}

/// last_user 截到多少个字符
pub const LAST_USER_CHARS: usize = 200;

/// 压成一行、截到 max 个字符（截了就补 …）
fn one_line(s: &str, max: usize) -> String {
    let mut out = String::new();
    let mut n = 0;
    for w in s.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
            n += 1;
        }
        for c in w.chars() {
            if n >= max {
                out.push('…');
                return out;
            }
            out.push(c);
            n += 1;
        }
    }
    out
}

/// 正在累计的一步
#[derive(Clone)]
struct StepAcc {
    id: String,
    model: Option<String>,
    effort: Option<String>,
    skill: Option<String>,
    usage: Option<Usage>,
    /// 这一步开始前最后一个事件的 ts
    prev_ts: Option<DateTime<Utc>>,
    last_ts: Option<DateTime<Utc>>,
    /// 这次请求时上下文的估算组成（还没校准）
    parts: Mix,
}

/// 一步的上下文组成，等会话读完知道 complete 了再校准：(所在 turn 的下标, 估算, prompt)
type StepMix = (usize, Mix, u64);

/// 还没等到结果的工具调用
#[derive(Clone)]
struct Pending {
    ts: Option<DateTime<Utc>>,
    name: String,
    category: ToolCategory,
    /// shell 调用用到的程序（结果失败时记到它们头上）
    programs: Vec<String>,
    /// 按参数算的改动量，结果成功才记
    churn: ByLanguage,
}

#[derive(Clone)]
struct TurnAcc {
    id: String,
    stat: TurnStat,
    segment_start: Option<DateTime<Utc>>,
    last_ts: Option<DateTime<Utc>>,
    /// turn_completed 显式给的时长
    explicit_ms: Option<u64>,
    step: Option<StepAcc>,
}

fn ms_between(a: Option<DateTime<Utc>>, b: Option<DateTime<Utc>>) -> u64 {
    match (a, b) {
        (Some(a), Some(b)) => (b - a).num_milliseconds().max(0) as u64,
        _ => 0,
    }
}

/// 逐个事件累计；Clone 是为了在副本上 finish、原件留着接着喂（见 resume）
#[derive(Default, Clone)]
pub struct Folder {
    out: SessionStats,
    turn: Option<TurnAcc>,
    /// 任何事件的最后一个 ts，给下一步当 prev_ts
    last_ts: Option<DateTime<Utc>>,
    pending: HashMap<String, Pending>,
    composer: Composer,
    steps_mix: Vec<StepMix>,
    /// 事件里最近一次写的工作目录
    cwd: Option<String>,
}

impl Folder {
    pub fn push(&mut self, ev: &Event) {
        // 回放的压缩摘要可能带着几小时前的时间戳，不把当前请求的起点拨回去。
        let clock_ts = if ev.compact_summary() && ev.ts.is_some() { ev.ts.max(self.last_ts) } else { ev.ts };
        if let Some(ts) = clock_ts {
            self.out.first_ts.get_or_insert(ts);
            self.out.last_ts = Some(ts);
        }
        if let Some(cwd) = ev.ext.get("cwd").and_then(Value::as_str)
            && self.cwd.as_deref() != Some(cwd)
        {
            self.cwd = Some(cwd.to_string());
        }
        // turn 边界
        match (&ev.turn, &mut self.turn) {
            (Some(t), Some(cur)) if cur.id != t.id => {
                self.finish_turn();
                self.turn = Some(TurnAcc::new(t.id.clone()));
            }
            (Some(t), None) => self.turn = Some(TurnAcc::new(t.id.clone())),
            _ => {}
        }
        if let Some(cur) = &mut self.turn
            && ev.turn.is_some()
        {
            // 会话在上一个事件之后断了，到恢复之间的时间不计
            if ev.backfilled {
                cur.close_segment();
            } else if let Some(ts) = clock_ts {
                cur.stat.ts.get_or_insert(ts);
                cur.segment_start.get_or_insert(ts);
                cur.last_ts = Some(ts);
            }
            // stop_hook_summary 后仍可能收到后台通知，沿用原 turn；两段之间不计时。
            if ev.kind == Kind::Hook {
                cur.close_segment();
            }
            if ev.kind == Kind::TurnCompleted {
                cur.explicit_ms = ev.duration_ms;
            }
        }

        // step 边界与模型调用
        let is_model_event = ev.role == Some(Role::Assistant) || ev.kind == Kind::StepCompleted;
        if let (Some(cur), Some(step)) = (&mut self.turn, &ev.step)
            && is_model_event
        {
            if cur.step.as_ref().is_none_or(|s| s.id != step.id) {
                if let Some(done) = cur.step.take() {
                    finish_step(&mut cur.stat, &mut self.out, &mut self.steps_mix, done);
                }
                cur.step = Some(StepAcc {
                    id: step.id.clone(),
                    model: None,
                    effort: None,
                    skill: None,
                    usage: None,
                    prev_ts: self.last_ts,
                    last_ts: None,
                    parts: self.composer.parts(),
                });
            }
            let s = cur.step.as_mut().unwrap();
            // 一步里各行取第一次出现的值
            for (slot, v) in [(&mut s.model, &ev.model), (&mut s.effort, &ev.effort), (&mut s.skill, &ev.skill)] {
                if slot.is_none() {
                    slot.clone_from(v);
                }
            }
            if let Some(u) = &ev.usage {
                s.usage = Some(u.clone());
            }
            if ev.ts.is_some() && !ev.backfilled {
                s.last_ts = ev.ts;
            }
        }

        // 打断、压缩、hook 的行常常不带 turn（在 turn 结束前后），记到当前 turn 上
        if let Some(cur) = &mut self.turn {
            if let Some(s) = ev.signal {
                cur.stat.signals.record(s);
            }
            if ev.kind == Kind::Hook {
                cur.stat.hook_ms += ev.duration_ms.unwrap_or(0);
            }
        }

        // 工具配对
        if let Some(tool) = &ev.tool {
            match ev.kind {
                Kind::ToolCall => {
                    let category = tool.category.unwrap_or_default();
                    let progs = if category == ToolCategory::Shell {
                        programs::programs_of_call(&tool.name, tool.input.as_ref())
                    } else {
                        Vec::new()
                    };
                    self.out.tool_calls += 1;
                    for p in &progs {
                        record_use(&mut self.out.programs, p, ev.ts, None);
                    }
                    if let Some(cur) = &mut self.turn {
                        cur.stat.tool_calls += 1;
                        for p in &progs {
                            record_use(&mut cur.stat.programs, p, ev.ts, None);
                        }
                        let input = tool.input.as_ref();
                        places::record_call(&mut cur.stat.places, &tool.name, category, input, self.cwd.as_deref());
                    }
                    let churn = churn::of_call(&tool.name, category, tool.input.as_ref());
                    let p = Pending { ts: ev.ts, name: tool.name.clone(), category, programs: progs, churn };
                    self.pending.insert(tool.call_id.clone(), p);
                }
                Kind::ToolResult => {
                    let Pending { ts: start, name, category: cat, programs: progs, churn: by_input } =
                        self.pending.remove(&tool.call_id).unwrap_or_else(|| Pending {
                            ts: None,
                            name: tool.name.clone(),
                            category: tool.category.unwrap_or_default(),
                            programs: Vec::new(),
                            churn: ByLanguage::new(),
                        });
                    let name = if name.is_empty() { tool.name.clone() } else { name };
                    let failed = tool.failed();
                    if !failed {
                        // 结果行上有实际落盘的 diff 就用它，参数只是意图
                        self.add_churn(&churn::of_result(&ev.ext).unwrap_or(by_input));
                    }
                    if failed {
                        for p in &progs {
                            self.out.programs.entry(p.clone()).or_default().failures += 1;
                            if let Some(cur) = &mut self.turn {
                                cur.stat.programs.entry(p.clone()).or_default().failures += 1;
                            }
                        }
                    }
                    let timed = start.is_some() && ev.ts.is_some() && !ev.backfilled;
                    let one = ToolAgg {
                        category: cat,
                        calls: 1,
                        failures: failed as u32,
                        ms: if timed { ms_between(start, ev.ts) } else { 0 },
                        untimed: !timed as u32,
                        last_ts: ev.ts,
                        sessions: 0,
                    };
                    self.out.by_tool.entry(name.clone()).or_default().add(&one);
                    self.out.by_category.entry(cat).or_default().add(&one);
                    self.out.tool_ms += one.ms;
                    self.out.tool_failures += one.failures;
                    if let Some(r) = &tool.review {
                        self.out.review.record(r);
                    }
                    if let Some(cur) = &mut self.turn {
                        if let Some(r) = &tool.review {
                            cur.stat.review.record(r);
                        }
                        cur.stat.by_tool.entry(name).or_default().add(&one);
                        cur.stat.tool_ms += one.ms;
                        cur.stat.tool_failures += one.failures;
                    }
                }
                _ => {}
            }
        }

        // dsh run_code 派发的嵌套调用：派发事件自带成败
        if let Some(c) = churn::of_dispatch(&ev.ext) {
            self.add_churn(&c);
        }
        if let Some(cur) = &mut self.turn {
            places::record_dispatch(&mut cur.stat.places, &ev.ext, self.cwd.as_deref());
        }

        // 上下文组成、skill 加载
        if let Some(load) = self.composer.push(ev) {
            let tables = std::iter::once(&mut self.out.skills).chain(self.turn.as_mut().map(|c| &mut c.stat.skills));
            for t in tables {
                if load.count {
                    record_use(t, &load.name, ev.ts, load.path.as_deref());
                } else if let (Some(u), Some(p)) = (t.get_mut(&load.name), &load.path) {
                    u.path = Some(p.clone());
                }
            }
        }

        // 最后一条人打的消息：开 turn 的提问、插话；压缩摘要不算
        let human = ev.kind == Kind::TurnStarted || (ev.kind == Kind::Message && ev.role == Some(Role::User));
        if human
            && !ev.compact_summary()
            && let Some(t) = ev.text.as_deref().filter(|t| !t.trim().is_empty())
        {
            self.out.last_user = Some(one_line(t, LAST_USER_CHARS));
        }

        // 结果没记时间（Copilot Chat）：下一步是从什么时候开始的就不知道了
        if clock_ts.is_some() || ev.kind == Kind::ToolResult {
            self.last_ts = clock_ts;
        }
    }

    fn add_churn(&mut self, by: &ByLanguage) {
        if let Some(cur) = &mut self.turn {
            churn::merge(&mut cur.stat.languages, by);
        }
    }

    fn finish_turn(&mut self) {
        let Some(mut cur) = self.turn.take() else { return };
        if let Some(done) = cur.step.take() {
            finish_step(&mut cur.stat, &mut self.out, &mut self.steps_mix, done);
        }
        cur.close_segment();
        cur.stat.id = cur.id;
        if let Some(ms) = cur.explicit_ms {
            cur.stat.wall_ms = ms;
        }
        self.out.wall_ms += cur.stat.wall_ms;
        self.out.turns += 1;
        self.out.turn_stats.push(cur.stat);
    }

    pub fn finish(mut self) -> SessionStats {
        self.finish_turn();
        // 校准要等读完：system 和工具 schema 是不是都在日志里，看完整个会话才知道
        let complete = self.composer.complete();
        for (ti, parts, prompt) in &self.steps_mix {
            let m = composition::anchor(parts, *prompt, complete);
            self.out.composition.add(&m);
            if let Some(t) = self.out.turn_stats.get_mut(*ti) {
                t.composition.add(&m);
            }
        }
        // 当前上下文：最后一次请求的实际 prompt + 之后新增的估算
        let now = self.composer.parts();
        self.out.ctx = match self.steps_mix.last() {
            Some((_, last, prompt)) => {
                let tokens = prompt + now.sum().saturating_sub(last.sum());
                CtxNow { tokens, parts: composition::anchor(&now, tokens, complete), estimated: false }
            }
            None => CtxNow { tokens: now.sum(), parts: now, estimated: true },
        };
        self.out
    }
}

impl TurnAcc {
    fn new(id: String) -> Self {
        Self { id, stat: TurnStat::default(), segment_start: None, last_ts: None, explicit_ms: None, step: None }
    }

    fn close_segment(&mut self) {
        self.stat.wall_ms += ms_between(self.segment_start.take(), self.last_ts.take());
    }
}

/// 一步结束：tokens、模型时间记到 turn 和会话两级。费用不在这里算：web 端用 llm-pricing 按 (model, tokens, 时间窗) 折算
fn finish_step(turn: &mut TurnStat, out: &mut SessionStats, mixes: &mut Vec<StepMix>, s: StepAcc) {
    let model = s.model.unwrap_or_else(|| "unknown".into());
    let mut agg = ModelAgg {
        steps: 1,
        model_ms: ms_between(s.prev_ts, s.last_ts),
        untimed: (s.prev_ts.is_none() || s.last_ts.is_none()) as u32,
        ..Default::default()
    };
    if let Some(u) = &s.usage {
        agg.tokens.add_usage(u);
    }
    for (stat_steps, stat_tokens, stat_ms, by_model) in [
        (&mut turn.steps, &mut turn.tokens, &mut turn.model_ms, &mut turn.by_model),
        (&mut out.steps, &mut out.tokens, &mut out.model_ms, &mut out.by_model),
    ] {
        *stat_steps += 1;
        stat_tokens.add(&agg.tokens);
        *stat_ms += agg.model_ms;
        by_model.entry(model.clone()).or_default().add(&agg);
    }
    let t = &agg.tokens;
    let prompt = t.prompt();
    turn.peak_ctx = turn.peak_ctx.max(prompt);
    // 这一轮还没进 turn_stats，下标就是现在的长度
    if s.usage.is_some() && prompt > 0 {
        mixes.push((out.turn_stats.len(), s.parts, prompt));
    }
    add_tag(&mut turn.by_effort, &s.effort, &model, &agg);
    add_tag(&mut turn.by_skill, &s.skill, &model, &agg);
}

/// 一次算完
pub fn session_stats<'a>(events: impl IntoIterator<Item = &'a Event>) -> SessionStats {
    let mut f = Folder::default();
    for ev in events {
        f.push(ev);
    }
    f.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::normalize::{self, claude, dsh};
    use serde_json::json;

    fn stats_of(lines: &[&str]) -> SessionStats {
        let evs = normalize::run(&claude::PROVIDER, "/h/.claude/projects/p/s.jsonl", lines);
        session_stats(&evs)
    }

    #[test]
    fn claude_stops_between_notifications_but_keeps_long_running_work() {
        let s = stats_of(&[
            r#"{"type":"user","promptId":"p","timestamp":"2026-12-08T00:00:00Z","message":{"content":"go"}}"#,
            r#"{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-08T02:00:00Z"}"#,
            r#"{"type":"user","timestamp":"2026-12-13T00:00:00Z","message":{"content":"<task-notification>done"}}"#,
            r#"{"type":"assistant","requestId":"r","timestamp":"2026-12-13T00:00:04Z","message":{"content":"ok"}}"#,
            r#"{"type":"system","subtype":"stop_hook_summary","timestamp":"2026-12-13T00:00:05Z"}"#,
            r#"{"type":"user","timestamp":"2026-12-14T00:00:00Z","message":{"content":"<task-notification>end"}}"#,
        ]);
        assert_eq!((s.turns, s.steps, s.wall_ms), (1, 1, 7_205_000));
        assert_eq!(s.turn_stats[0].wall_ms, s.wall_ms);
    }

    const CALL: &str = r#"{"type":"assistant","requestId":"r","timestamp":"2026-12-08T00:00:10Z","message":{"model":"m","content":[{"type":"tool_use","id":"c","name":"Bash","input":{"command":"cargo build"}}]}}"#;

    #[test]
    fn a_call_cut_off_by_the_session_ending_is_not_timed_until_the_resume() {
        let s = stats_of(&[
            r#"{"type":"user","promptId":"p","timestamp":"2026-12-08T00:00:00Z","message":{"content":"go"}}"#,
            CALL,
            r#"{"type":"user","timestamp":"2026-12-08T09:30:00Z","toolDenialKind":"interrupted","toolUseResult":"[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]","message":{"content":[{"type":"tool_result","tool_use_id":"c","is_error":true,"content":"[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]"}]}}"#,
            r#"{"type":"assistant","isApiErrorMessage":false,"timestamp":"2026-12-08T09:30:00Z","message":{"model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}"#,
            r#"{"type":"user","promptId":"q","timestamp":"2026-12-08T09:30:20Z","message":{"content":"continue"}}"#,
            r#"{"type":"assistant","requestId":"r2","timestamp":"2026-12-08T09:30:25Z","message":{"model":"m","content":"ok"}}"#,
        ]);
        assert_eq!(s.turn_stats.iter().map(|t| t.wall_ms).collect::<Vec<_>>(), [10_000, 5000]);
        assert_eq!((s.wall_ms, s.model_ms, s.tool_ms), (15_000, 15_000, 0));
        assert_eq!((s.tool_calls, s.tool_failures), (1, 1));
    }

    #[test]
    fn a_prompt_left_unanswered_by_the_session_ending_is_not_timed_until_the_resume() {
        let s = stats_of(&[
            r#"{"type":"user","promptId":"p","timestamp":"2026-12-08T00:00:00Z","message":{"content":"go"}}"#,
            r#"{"type":"attachment","attachment":{"type":"skill_listing"},"timestamp":"2026-12-08T00:00:01Z"}"#,
            r#"{"type":"assistant","isApiErrorMessage":false,"timestamp":"2026-12-08T18:36:00Z","message":{"model":"<synthetic>","content":[{"type":"text","text":"No response requested."}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-08T18:40:00Z","message":{"content":"<task-notification>done"}}"#,
            r#"{"type":"assistant","requestId":"r","timestamp":"2026-12-08T18:40:04Z","message":{"model":"m","content":"ok"}}"#,
        ]);
        // 恢复后同一轮接着做的照常计
        assert_eq!((s.turns, s.wall_ms, s.model_ms), (1, 5000, 4000));
    }

    #[test]
    fn a_long_call_that_returns_or_is_stopped_live_is_timed_in_full() {
        let hours = 3 * 3_600_000;
        for result in [
            r#"{"type":"user","timestamp":"2026-12-08T03:00:10Z","message":{"content":[{"type":"tool_result","tool_use_id":"c","content":"built"}]}}"#,
            r#"{"type":"user","timestamp":"2026-12-08T03:00:10Z","toolDenialKind":"interrupted","toolUseResult":"[Request interrupted by user for tool use]","message":{"content":[{"type":"tool_result","tool_use_id":"c","is_error":true,"content":"[Request interrupted by user for tool use]"}]}}"#,
        ] {
            let s = stats_of(&[
                r#"{"type":"user","promptId":"p","timestamp":"2026-12-08T00:00:00Z","message":{"content":"go"}}"#,
                CALL,
                result,
            ]);
            assert_eq!((s.wall_ms, s.tool_ms), (hours + 10_000, hours));
        }
    }

    #[test]
    fn replayed_compact_summary_does_not_backdate_work() {
        let s = stats_of(&[
            r#"{"type":"system","subtype":"compact_boundary","timestamp":"2026-12-13T00:00:00Z"}"#,
            r#"{"type":"user","isCompactSummary":true,"timestamp":"2026-12-08T00:00:00Z","message":{"content":"summary"}}"#,
            r#"{"type":"attachment","attachment":{"type":"skill_listing"},"timestamp":"2026-12-13T00:00:01Z"}"#,
            r#"{"type":"assistant","requestId":"r","timestamp":"2026-12-13T00:00:05Z","message":{"content":"ok"}}"#,
        ]);
        assert_eq!(s.wall_ms, 5000);
        assert_eq!(s.turn_stats[0].ts, s.first_ts);
    }

    #[test]
    fn claude_code_turn_with_tool() {
        let s = stats_of(&[
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"hi"}}"#,
            r#"{"type":"assistant","requestId":"r1","timestamp":"2026-09-19T00:00:03Z","message":{"role":"assistant","model":"claude-opus-5","usage":{"input_tokens":100,"output_tokens":10,"cache_read_input_tokens":1000,"cache_creation_input_tokens":0},"content":[{"type":"text","text":"ok"}]}}"#,
            r#"{"type":"assistant","requestId":"r1","timestamp":"2026-09-19T00:00:04Z","message":{"role":"assistant","model":"claude-opus-5","usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":1000,"cache_creation_input_tokens":0},"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{}}]}}"#,
            r#"{"type":"user","uuid":"u2","promptId":"p1","timestamp":"2026-09-19T00:00:06Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"x","is_error":true}]}}"#,
            r#"{"type":"assistant","requestId":"r2","timestamp":"2026-09-19T00:00:08Z","message":{"role":"assistant","model":"claude-opus-5","usage":{"input_tokens":20,"output_tokens":5},"content":[{"type":"text","text":"done"}]}}"#,
            r#"{"type":"system","subtype":"stop_hook_summary","hookInfos":[{"durationMs":300},{"durationMs":200}],"timestamp":"2026-09-19T00:00:09Z"}"#,
            r#"{"type":"system","subtype":"turn_duration","durationMs":9000,"timestamp":"2026-09-19T00:00:09Z"}"#,
        ]);
        assert_eq!((s.turns, s.steps, s.tool_calls, s.tool_failures), (1, 2, 1, 1));
        // 每步取最后一份 usage：r1 是 (100, 50, 1000)，r2 是 (20, 5)
        assert_eq!(s.tokens, Tokens { input: 120, output: 55, cache_read: 1000, cache_write: 0, ..Default::default() });
        // r1：00:00 → 00:04 = 4 s；r2：00:06 → 00:08 = 2 s
        assert_eq!(s.model_ms, 6000);
        assert_eq!(s.tool_ms, 2000);
        assert_eq!(s.wall_ms, 9000);
        assert_eq!(s.by_tool["Bash"].failures, 1);
        assert_eq!(s.by_tool["Bash"].category, ToolCategory::Shell);
        assert_eq!(s.by_category[&ToolCategory::Shell].calls, 1);
        assert_eq!(s.by_model["claude-opus-5"].steps, 2);
        assert_eq!(s.turn_stats.len(), 1);
        assert_eq!(s.turn_stats[0].steps, 2);
        // r1 的 prompt 100 + 1000 比 r2 的 20 大
        assert_eq!(s.turn_stats[0].peak_ctx, 1100);
        assert_eq!(s.turn_stats[0].hook_ms, 500);
        assert_eq!(s.turn_stats[0].by_tool["Bash"].failures, 1);
    }

    #[test]
    fn unknown_model_counts_and_turns_split() {
        let s = stats_of(&[
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"a"}}"#,
            r#"{"type":"assistant","requestId":"r1","timestamp":"2026-09-19T00:00:01Z","message":{"role":"assistant","model":"gpt-x","usage":{"input_tokens":1,"output_tokens":1},"content":[{"type":"text","text":"ok"}]}}"#,
            r#"{"type":"user","uuid":"u2","promptId":"p2","timestamp":"2026-09-19T00:01:00Z","message":{"role":"user","content":"b"}}"#,
            r#"{"type":"assistant","requestId":"r2","timestamp":"2026-09-19T00:01:05Z","message":{"role":"assistant","model":"gpt-x","usage":{"input_tokens":1,"output_tokens":1},"content":[{"type":"text","text":"ok"}]}}"#,
        ]);
        assert_eq!(s.turns, 2);
        assert_eq!(s.by_model["gpt-x"].steps, 2);
        assert_eq!(
            s.by_model["gpt-x"].tokens,
            Tokens { input: 2, output: 2, cache_read: 0, cache_write: 0, ..Default::default() }
        );
        // 没有显式时长：turn 内首尾之差
        assert_eq!(s.turn_stats[0].wall_ms, 1000);
        assert_eq!(s.turn_stats[1].wall_ms, 5000);
    }

    // auto 模式审查：带 serverClassifierContext 的是送审放行，automode-* 是分类器的判定，其余拒绝不算审查
    #[test]
    fn auto_mode_reviews() {
        let call = |id: &str, n: u32| {
            format!(
                r#"{{"type":"assistant","requestId":"r{n}","timestamp":"2026-09-19T00:00:0{n}Z","message":{{"role":"assistant","model":"m","content":[{{"type":"tool_use","id":"{id}","name":"Bash","input":{{}}}}]}}}}"#
            )
        };
        let result = |id: &str, extra: &str| {
            format!(
                r#"{{"type":"user","promptId":"p1","timestamp":"2026-09-19T00:00:09Z","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"{id}","content":"x"}}]}}{extra}}}"#
            )
        };
        let lines = [
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"hi"}}"#.to_string(),
            call("a", 1),
            result("a", r#","serverClassifierContext":{"request":"q1"}"#),
            call("b", 2),
            result("b", r##","serverClassifierContext":{"request":"q2"},"toolDenialKind":"automode-blocked","toolUseResult":"Error: denied. Reason: [Remote Shell Writes]. If""##),
            call("c", 3),
            result("c", r#","toolDenialKind":"automode-unavailable""#),
            call("d", 4),
            result("d", r#","serverClassifierContext":{"request":"q4"},"toolDenialKind":"permission-rule""#),
            call("e", 5),
            result("e", ""),
        ];
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let s = stats_of(&lines);
        let want = ReviewAgg {
            reviews: 3,
            blocked: 1,
            unavailable: 1,
            by_reason: BTreeMap::from([("Remote Shell Writes".to_string(), 1)]),
        };
        assert_eq!(s.review, want);
        assert_eq!(s.turn_stats[0].review, want);
    }

    // 推理强度 / skill 按步归属，没带的步不进；1h 缓存写从 cache_creation 里拆出来
    #[test]
    fn effort_skill_and_1h_cache() {
        let s = stats_of(&[
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"hi"}}"#,
            r#"{"type":"assistant","requestId":"r1","effort":"high","attributionSkill":"simplify","timestamp":"2026-09-19T00:00:02Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":1,"output_tokens":3,"cache_creation_input_tokens":50,"cache_creation":{"ephemeral_5m_input_tokens":10,"ephemeral_1h_input_tokens":40}},"content":[{"type":"text","text":"a"}]}}"#,
            r#"{"type":"assistant","requestId":"r2","effort":"max","timestamp":"2026-09-19T00:00:05Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":1,"output_tokens":7},"content":[{"type":"text","text":"b"}]}}"#,
            r#"{"type":"assistant","requestId":"r3","timestamp":"2026-09-19T00:00:06Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":1,"output_tokens":1},"content":[{"type":"text","text":"c"}]}}"#,
        ]);
        let t = &s.turn_stats[0];
        assert_eq!(t.by_effort.keys().collect::<Vec<_>>(), ["high", "max"]);
        assert_eq!((t.by_effort["high"]["m"].steps, t.by_effort["max"]["m"].tokens.output), (1, 7));
        assert_eq!(t.by_effort["max"]["m"].model_ms, 3000);
        assert_eq!(t.by_skill.keys().collect::<Vec<_>>(), ["simplify"]);
        assert_eq!(t.by_skill["simplify"]["m"].tokens.output, 3);
        assert_eq!((s.tokens.cache_write, s.tokens.cache_write_1h), (50, 40));
    }

    // shell 程序按调用计数、结果失败记 failures；skill 从 Skill 工具和斜杠命令加载，路径取自 Base directory；
    // 上下文组成按每步的实际 prompt 校准，合计等于报了 usage 的步的 prompt 之和
    #[test]
    fn programs_skills_and_composition() {
        let s = stats_of(&[
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"please run\n\n  the tests"}}"#,
            r#"{"type":"attachment","timestamp":"2026-09-19T00:00:00Z","attachment":{"type":"prompt_snapshot","systemPrompt":["You are a coding agent."],"tools":[{"name":"Bash","description":"run","input_schema":{}}]}}"#,
            r#"{"type":"assistant","requestId":"r1","timestamp":"2026-09-19T00:00:01Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":100,"output_tokens":5,"cache_read_input_tokens":900},"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"cd x && cargo test | tee log"}}]}}"#,
            r#"{"type":"user","promptId":"p1","timestamp":"2026-09-19T00:00:02Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"boom","is_error":true}]}}"#,
            r#"{"type":"assistant","requestId":"r2","timestamp":"2026-09-19T00:00:03Z","message":{"role":"assistant","model":"m","content":[{"type":"tool_use","id":"t2","name":"Skill","input":{"skill":"pdf"}}]}}"#,
            r#"{"type":"user","promptId":"p1","timestamp":"2026-09-19T00:00:04Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"Launching skill: pdf"}]}}"#,
            r#"{"type":"user","isMeta":true,"promptId":"p1","timestamp":"2026-09-19T00:00:04Z","message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: C:\\Users\\me\\.claude\\skills\\pdf\n\n# PDF"}]}}"#,
            r#"{"type":"assistant","requestId":"r3","timestamp":"2026-09-19T00:00:05Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":1500},"content":[{"type":"text","text":"done"}]}}"#,
            r#"{"type":"user","uuid":"u9","timestamp":"2026-09-19T00:01:00Z","message":{"role":"user","content":"<command-name>/simplify</command-name>"}}"#,
            r#"{"type":"user","isMeta":true,"timestamp":"2026-09-19T00:01:00Z","message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: /p/.claude/skills/simplify\n\nbody"}]}}"#,
        ]);
        let p = &s.programs;
        assert_eq!(p.keys().collect::<Vec<_>>(), ["cargo", "tee"]);
        assert_eq!((p["cargo"].n, p["cargo"].failures), (1, 1));
        assert_eq!(p["cargo"].last_ts.unwrap().to_rfc3339(), "2026-09-19T00:00:01+00:00");
        assert_eq!(s.turn_stats[0].programs, s.programs);
        assert_eq!(s.skills["pdf"].n, 1);
        assert_eq!(s.skills["pdf"].path.as_deref(), Some(r"C:\Users\me\.claude\skills\pdf"));
        assert_eq!(s.skills["simplify"].path.as_deref(), Some("/p/.claude/skills/simplify"));
        assert_eq!(s.turn_stats[0].skills["pdf"].path, s.skills["pdf"].path);
        assert_eq!(s.by_tool["Bash"].last_ts.unwrap().to_rfc3339(), "2026-09-19T00:00:02+00:00");
        assert_eq!(s.last_user.as_deref(), Some("please run the tests"));
        // r1 1000 + r3 1510；r2 没报 usage 不算。system 和工具 schema 都有，整体缩放，没有 other
        assert_eq!(s.composition.sum(), 2510);
        assert_eq!(s.composition.other, 0);
        assert!(s.composition.system > 0 && s.composition.tools > 0 && s.composition.skill > 0);
        assert_eq!(s.turn_stats[0].composition, s.composition);
        // 当前上下文 = r3 的 prompt + 之后新进来的（回复 done、两条注入）
        assert!(!s.ctx.estimated && s.ctx.tokens > 1510);
        assert_eq!(s.ctx.parts.sum(), s.ctx.tokens);
    }

    // dsh：skill 工具结果里的 <skill_content> 和 skill-invocation 注入都算加载；压缩按 shadowedSeqs 逐条移走
    #[test]
    fn dsh_skills_and_shadowed_compaction() {
        let lines = [
            json!({"type":"turn/start","seq":1,"time":1786885690000i64,"data":{"turn":1}}),
            json!({"type":"request/header","seq":2,"time":1786885690001i64,"data":{"turn":1,"header":{
                "system":"You are a coding agent.","tools":[{"name":"bash","description":"run","parameters":{}}]}}}),
            json!({"type":"user/message","seq":3,"time":1786885690002i64,"data":{"turn":1,"source":{"kind":"user"},
                "content":[{"type":"text","text":"hello there, please review"}]}}),
            json!({"type":"step/start","seq":4,"time":1786885690003i64,"data":{"turn":1,"step":1}}),
            json!({"type":"assistant/message","seq":5,"time":1786885691000i64,"data":{"turn":1,"step":1,
                "message":{"role":"assistant","content":[],"id":"m1"},"usage":{"inputTokens":1000}}}),
            json!({"type":"tool/call","seq":6,"time":1786885691001i64,"data":{"turn":1,"step":1,"callId":"c1","name":"skill",
                "arguments":"{\"name\": \"pdf\"}"}}),
            json!({"type":"tool/result","seq":7,"time":1786885691002i64,"data":{"turn":1,"step":1,"message":{
                "source":{"kind":"tool","callId":"c1"},"content":[{"type":"tool-result","toolCallId":"c1","isError":false,
                "content":[{"type":"text","text":"<skill_content name=\"pdf\">read PDFs</skill_content>"}]}]}}}),
            json!({"type":"user/message","seq":8,"time":1786885691003i64,"data":{"turn":1,
                "source":{"kind":"skill-invocation","name":"review","path":"/p/.dsh/skills/review"},
                "content":[{"type":"text","text":"review skill body"}]}}),
            json!({"type":"compaction/summary","seq":9,"time":1786885691004i64,"data":{"turn":1,"shadowedSeqs":[3]}}),
            json!({"type":"step/start","seq":10,"time":1786885691005i64,"data":{"turn":1,"step":2}}),
            json!({"type":"assistant/message","seq":11,"time":1786885692000i64,"data":{"turn":1,"step":2,
                "message":{"role":"assistant","content":[],"id":"m2"},"usage":{"inputTokens":500}}}),
        ]
        .map(|v| v.to_string());
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let evs = normalize::run(&dsh::PROVIDER, "/h/.dsh/sessions/--p--/s1/session.v3.jsonl.zstd", &lines);
        let s = session_stats(&evs);
        assert_eq!(s.skills.keys().collect::<Vec<_>>(), ["pdf", "review"]);
        assert_eq!(s.skills["review"].path.as_deref(), Some("/p/.dsh/skills/review"));
        assert_eq!(s.composition.sum(), 1500);
        // 第一次请求带着用户消息，第二次带着两个 skill
        assert!(s.composition.user > 0 && s.composition.skill > 0);
        // 用户消息被压缩遮蔽了，两个 skill 还在
        assert_eq!((s.ctx.tokens, s.ctx.parts.user), (500, 0));
        assert!(s.ctx.parts.skill > 0 && s.ctx.parts.system > 0);
        assert_eq!(s.last_user.as_deref(), Some("hello there, please review"));
    }

    #[test]
    fn last_user_is_one_line_and_truncated() {
        let long = "字".repeat(LAST_USER_CHARS + 10);
        let line = format!(
            r#"{{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{{"role":"user","content":"{long}"}}}}"#
        );
        let s = stats_of(&[&line]);
        let got = s.last_user.unwrap();
        assert_eq!(got.chars().count(), LAST_USER_CHARS + 1);
        assert!(got.ends_with('…'));
        // 没有任何 usage：当前上下文全是估算
        assert!(s.ctx.estimated && s.ctx.tokens > 0);
    }

    #[test]
    fn use_tables_merge() {
        let t = |s: &str| Some(s.parse::<DateTime<Utc>>().unwrap());
        let mut a = UseTable::from([(
            "x".into(),
            UseAgg { n: 1, last_ts: t("2026-01-01T00:00:00Z"), path: Some("old".into()), ..Default::default() },
        )]);
        let b = UseTable::from([(
            "x".into(),
            UseAgg {
                n: 2,
                failures: 1,
                last_ts: t("2026-02-01T00:00:00Z"),
                path: Some("new".into()),
                ..Default::default()
            },
        )]);
        merge_uses(&mut a, &b);
        assert_eq!(
            (a["x"].n, a["x"].failures, a["x"].last_ts, a["x"].path.as_deref()),
            (3, 1, t("2026-02-01T00:00:00Z"), Some("new"))
        );
    }

    // 插话留在当前 turn；打断标记和压缩行不带 turn，也记到当前 turn 上
    #[test]
    fn signals_attach_to_current_turn() {
        let s = stats_of(&[
            r#"{"type":"user","uuid":"u1","promptId":"p1","timestamp":"2026-09-19T00:00:00Z","message":{"role":"user","content":"go"}}"#,
            r#"{"type":"assistant","requestId":"r1","timestamp":"2026-09-19T00:00:01Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"a"}]}}"#,
            r#"{"type":"user","uuid":"u2","promptId":"p1","promptSource":"queued","timestamp":"2026-09-19T00:00:02Z","message":{"role":"user","content":"also this"}}"#,
            r#"{"type":"system","subtype":"compact_boundary","timestamp":"2026-09-19T00:00:03Z","compactMetadata":{"trigger":"auto"}}"#,
            r#"{"type":"user","uuid":"u3","timestamp":"2026-09-19T00:00:04Z","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}"#,
            r#"{"type":"user","uuid":"u4","promptId":"p2","timestamp":"2026-09-19T00:01:00Z","message":{"role":"user","content":"next"}}"#,
        ]);
        assert_eq!(s.turn_stats.len(), 2);
        assert_eq!(s.turn_stats[0].signals, Signals { steers: 1, interrupts: 1, compactions: 1 });
        assert!(s.turn_stats[1].signals.is_empty());
    }
}
