//! MCP（Model Context Protocol）服务器：让 Claude Code / Claude Desktop 等直接查本机的归档。
//!
//! 只有协议和工具，不管传输：`serve` 把它挂在 `POST /mcp`（Streamable HTTP 的无状态用法，一条 JSON-RPC 对一个 JSON 应答，
//! 不开 SSE、没有会话 id），`harl mcp` 走 stdio（`stdio`）。两种传输进来的消息都交给 `handle`。
//!
//! 工具全部只读，数据都出自仪表盘用的那几处：会话列表和用量是 `summary::build`，存储总览是 `api`，
//! 会话内容是 `events`，费用按 `pricing` 里编进来的价目表折算。

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{BufRead, Write};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Duration, Local, NaiveDate, Utc};
use rust_i18n::t;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use harl_core::event::{Event, Kind};
use harl_core::normalize;
use harl_core::stats::{ModelAgg, Tokens};
use harl_core::store::{self, Record, Store};

use crate::api;
use crate::derived;
use crate::events;
use crate::pricing::{self, Cost, Window};
use crate::repo::{self, Repos};
use crate::search;
use crate::summary::{self, Day, SessionRow, Summary};

/// 支持的协议版本，新的在前；客户端要的不在其中就回第一个
pub const PROTOCOL_VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];

/// JSON-RPC 的错误码
const PARSE_ERROR: i64 = -32700;
const INVALID_REQUEST: i64 = -32600;
const METHOD_NOT_FOUND: i64 = -32601;
const INVALID_PARAMS: i64 = -32602;
const INTERNAL_ERROR: i64 = -32603;

/// 工具读存储要用的东西
pub struct Ctx<'a> {
    pub store: &'a Store,
    pub repos: &'a Repos,
}

/// 一条消息（或 2025-03-26 允许的一批）的原文 → 应答原文。全是通知时没有应答（HTTP 回 202，stdio 不写）
pub fn handle_bytes(ctx: &Ctx, body: &[u8]) -> Option<Vec<u8>> {
    let reply = match serde_json::from_slice::<Value>(body) {
        Err(e) => Some(error(Value::Null, PARSE_ERROR, &e.to_string())),
        Ok(Value::Array(batch)) if batch.is_empty() => Some(error(Value::Null, INVALID_REQUEST, "empty batch")),
        Ok(Value::Array(batch)) => {
            let out: Vec<Value> = batch.iter().filter_map(|m| handle(ctx, m)).collect();
            (!out.is_empty()).then_some(Value::Array(out))
        }
        Ok(msg) => handle(ctx, &msg),
    };
    reply.map(|v| serde_json::to_vec(&v).expect("Value 总能序列化"))
}

/// 处理一条 JSON-RPC 消息。通知（没有 id）和客户端发来的应答都不回
pub fn handle(ctx: &Ctx, msg: &Value) -> Option<Value> {
    let Some(obj) = msg.as_object() else {
        return Some(error(Value::Null, INVALID_REQUEST, "not a JSON-RPC message"));
    };
    let method = obj.get("method").and_then(Value::as_str);
    let id = obj.get("id").cloned();
    let (Some(method), Some(id)) = (method, id) else {
        // 没有 method 的是客户端对我们的应答（我们不发请求），没有 id 的是通知：都不用回
        return None;
    };
    let params = obj.get("params").cloned().unwrap_or(Value::Null);
    let res = match method {
        "initialize" => Ok(initialize(&params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => call(ctx, &params),
        _ => Err((METHOD_NOT_FOUND, t!("mcp.no_method", method = method).into_owned())),
    };
    Some(match res {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => error(id, code, &message),
    })
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// 协商版本：客户端要的我们认就用它，不认就回我们最新的（客户端不接受会自己断开）
pub fn negotiate(requested: Option<&str>) -> &'static str {
    PROTOCOL_VERSIONS.iter().find(|v| Some(**v) == requested).copied().unwrap_or(PROTOCOL_VERSIONS[0])
}

fn initialize(params: &Value) -> Value {
    let version = negotiate(params.get("protocolVersion").and_then(Value::as_str));
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": { "listChanged": false } },
        "serverInfo": { "name": "harl", "title": "harl", "version": env!("CARGO_PKG_VERSION") },
        "instructions": INSTRUCTIONS,
    })
}

/// 给模型看的说明，所以是英文
const INSTRUCTIONS: &str = "harl archives coding-agent sessions (Claude Code, Codex, pfh, dsh, Copilot Chat, Pi) on this machine. \
Use list_projects / list_sessions / search_sessions to find sessions, read_session to read one (ids are the \
`id` fields those tools return), usage_summary for tokens, cost and time, storage_status for the archive itself. \
Dates are local calendar dates (YYYY-MM-DD) in the machine's time zone unless tz_offset_min is given. \
cost_usd is what the tokens would cost at the vendors' API list prices, not a bill; tokens of models \
without a known price are left out of it and reported as unpriced_tokens. \
Copilot Chat keeps no usable token records: its tokens and cost_usd are null (unknown, not zero) and totals leave it out.";

// ---- 工具清单 ----

/// 所有工具都只读、不出本机
fn annotations(title: &str) -> Value {
    json!({
        "title": title,
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": false,
    })
}

/// 时间范围和 provider 过滤，几个工具共用
fn filter_props() -> Value {
    json!({
        "from": { "type": "string", "format": "date", "description": "First local date to include, YYYY-MM-DD" },
        "to": { "type": "string", "format": "date", "description": "Last local date to include, YYYY-MM-DD" },
        "since": { "type": "string", "format": "date-time", "description": "Only activity at or after this RFC 3339 instant" },
        "days": { "type": "integer", "minimum": 1, "description": "Only the last N days (rolling window ending now)" },
        "tz_offset_min": { "type": "integer", "description": "Time zone offset in minutes east of UTC for local dates; defaults to the machine's" },
        "provider": {
            "description": "Harness filter: claude-code, codex, pfh, dsh, copilot-chat, pi (one, an array, or comma separated)",
            "anyOf": [{ "type": "string" }, { "type": "array", "items": { "type": "string" } }],
        },
        "model": {
            "description": "Only turns that used these models (one, an array, or comma separated)",
            "anyOf": [{ "type": "string" }, { "type": "array", "items": { "type": "string" } }],
        },
        "project": {
            "type": "string",
            "description": "Project from list_projects (exact), or any part of a repo / directory path",
        },
    })
}

/// 输入的 JSON Schema：几组属性合在一起，filters 时再带上时间范围和过滤
fn schema(parts: &[Value], required: &[&str], filters: bool) -> Value {
    let common = filters.then(filter_props);
    let mut props = Map::new();
    for part in common.iter().chain(parts) {
        props.extend(part.as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())));
    }
    json!({ "type": "object", "properties": props, "required": required, "additionalProperties": false })
}

/// 一页多少条：(默认, 上限)。schema 里告诉模型的和实际夹的是同一组数
type PageSize = (usize, usize);
const SESSIONS_PAGE: PageSize = (20, 200);
const SEARCH_PAGE: PageSize = (20, 100);
const READ_PAGE: PageSize = (50, 500);

fn page_props((default, max): PageSize) -> Value {
    json!({
        "limit": { "type": "integer", "minimum": 1, "maximum": max, "description": format!("Page size (default {default}, max {max})") },
        "offset": { "type": "integer", "minimum": 0, "description": "Items to skip (default 0)" },
    })
}

fn tools() -> Vec<Value> {
    vec![
        json!({
            "name": "list_projects",
            "title": "List projects",
            "description": "Projects (git repositories, or working directories outside a repo) with session, turn, token and time totals in the range, most recently active first.",
            "inputSchema": schema(&[], &[], true),
            "annotations": annotations("List projects"),
        }),
        json!({
            "name": "list_sessions",
            "title": "List sessions",
            "description": "Sessions with activity in the range, most recent first: id, harness, title, project, first/last activity, turns, tool calls, tokens, wall time and the last user message. Subagent sessions are left out unless include_subagents is true.",
            "inputSchema": schema(&[page_props(SESSIONS_PAGE), json!({
                "include_subagents": { "type": "boolean", "description": "Also list subagent / forked sessions (default false)" },
            })], &[], true),
            "annotations": annotations("List sessions"),
        }),
        json!({
            "name": "search_sessions",
            "title": "Search sessions",
            "description": "Fuzzy full-text search, best match first, over messages, reasoning, tool calls (command, path, start and end of long inputs / outputs) and the title, last user message, repository and working directory. Case-insensitive, matches word prefixes and tolerates small typos and, with 3+ words, a missing word; words may be spread over a session. match gives where (field, seq) and a snippet; pass seq to read_session as around_seq to read there. Accepts the same filters as list_sessions.",
            "inputSchema": schema(&[page_props(SEARCH_PAGE), json!({
                "query": { "type": "string", "minLength": 1, "description": "A few distinctive words, space-separated; any language" },
                "include_subagents": { "type": "boolean", "description": "Also search subagent sessions (default false)" },
            })], &["query"], true),
            "annotations": annotations("Search sessions"),
        }),
        json!({
            "name": "read_session",
            "title": "Read session",
            "description": "Read one session, a page at a time. mode=conversation (default) gives user / assistant messages and tool calls with results; mode=events gives the canonical event stream. Long strings are cut to max_chars.",
            "inputSchema": schema(&[page_props(READ_PAGE), json!({
                "id": { "type": "string", "minLength": 1, "description": "Session id from the other tools (a snapshot tree hash or a unique prefix of one), or the harness session id" },
                "mode": { "type": "string", "enum": ["conversation", "events"], "description": "What to return (default conversation)" },
                "around_seq": { "type": "integer", "minimum": 0, "description": "Start just before this event seq (e.g. match.seq from search_sessions) instead of at offset" },
                "max_chars": { "type": "integer", "minimum": 100, "description": "Cut each text field to this many characters (default 2000)" },
                "include_reasoning": { "type": "boolean", "description": "Include model reasoning in conversation mode (default false)" },
            })], &["id"], false),
            "annotations": annotations("Read session"),
        }),
        json!({
            "name": "usage_summary",
            "title": "Usage summary",
            "description": "Token, turn and time totals for the range and filters, broken down by harness, model, project and tool; per-day rows with daily=true. Tokens are split into input / output / cache read / cache write; cost_usd is the equivalent API list price in USD (not a bill), and models with no known price are listed in cost.unpriced_models instead of being counted.",
            "inputSchema": schema(&[json!({
                "daily": { "type": "boolean", "description": "Include one row per local day (default false)" },
                "top": { "type": "integer", "minimum": 1, "maximum": 100, "description": "How many projects and tools to list (default 15)" },
            })], &[], true),
            "annotations": annotations("Usage summary"),
        }),
        json!({
            "name": "storage_status",
            "title": "Storage status",
            "description": "The archive itself, like `harl status`: data directory, machines, number of sources and snapshots, logical size, pack and index sizes.",
            "inputSchema": schema(&[], &[], false),
            "annotations": annotations("Storage status"),
        }),
    ]
}

// ---- 调用 ----

/// 工具调用。参数不对、找不到会话这类是工具结果里的错误（isError），模型看得到、可以改了重试；
/// 只有不认识的工具是协议错误
fn call(ctx: &Ctx, params: &Value) -> Result<Value, (i64, String)> {
    let name = params.get("name").and_then(Value::as_str).ok_or((INVALID_PARAMS, "missing tool name".to_string()))?;
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    let out = match name {
        "list_projects" => args_of(args).and_then(|a| list_projects(ctx, a)),
        "list_sessions" => args_of(args).and_then(|a| list_sessions(ctx, a)),
        "search_sessions" => args_of(args).and_then(|a| search_sessions(ctx, a)),
        "read_session" => args_of(args).and_then(|a| read_session(ctx, a)),
        "usage_summary" => args_of(args).and_then(|a| usage_summary(ctx, a)),
        "storage_status" => storage_status(ctx),
        _ => return Err((INVALID_PARAMS, t!("mcp.no_tool", name = name).into_owned())),
    };
    Ok(match out {
        Ok(v) => {
            let text = serde_json::to_string(&v).map_err(|e| (INTERNAL_ERROR, e.to_string()))?;
            json!({ "content": [{ "type": "text", "text": text }], "structuredContent": v, "isError": false })
        }
        Err(e) => json!({ "content": [{ "type": "text", "text": format!("{e:#}") }], "isError": true }),
    })
}

fn args_of<T: DeserializeOwned>(args: Value) -> Result<T> {
    let args = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(args).map_err(|e| anyhow::anyhow!(t!("mcp.bad_args", error = e)))
}

/// 一个、一组，或逗号分隔的字符串
#[derive(Deserialize, Default)]
#[serde(untagged)]
enum Names {
    #[default]
    None,
    One(String),
    Many(Vec<String>),
}

impl Names {
    fn set(&self) -> BTreeSet<String> {
        match self {
            Names::None => BTreeSet::new(),
            Names::One(s) => summary::csv([s.as_str()]),
            Names::Many(v) => summary::csv(v.iter().map(String::as_str)),
        }
    }
}

/// 分页参数
#[derive(Deserialize, Default)]
#[serde(default)]
struct Page {
    limit: Option<usize>,
    offset: usize,
}

impl Page {
    fn limit(&self, (default, max): PageSize) -> usize {
        self.limit.unwrap_or(default).clamp(1, max)
    }
}

/// 时间范围和过滤，几个工具共用
#[derive(Deserialize, Default)]
#[serde(default)]
struct Filters {
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
    since: Option<DateTime<Utc>>,
    days: Option<u32>,
    tz_offset_min: Option<i32>,
    provider: Names,
    model: Names,
    project: Option<String>,
}

impl Filters {
    fn tz(&self) -> i32 {
        self.tz_offset_min.unwrap_or_else(|| Local::now().offset().local_minus_utc() / 60)
    }

    fn range(&self) -> summary::Range {
        let rolling = self.days.map(|d| Utc::now() - Duration::days(d.into()));
        summary::Range { from: self.from, to: self.to, since: self.since.max(rolling) }
    }
}

/// 按过滤建一份仪表盘汇总。项目参数先认成项目键：完全相同的优先，否则路径里含这段文字的都算
fn build(ctx: &Ctx, f: &Filters) -> Result<Summary> {
    let snaps = derived::snapshots(ctx.store)?;
    let repo_of = |cwd: &str| ctx.repos.of(cwd);
    let projects = match f.project.as_deref() {
        None => BTreeSet::new(),
        Some(want) => {
            let all: BTreeSet<String> = snaps
                .iter()
                .map(|s| summary::project_of(s.head.cwd.as_deref().and_then(repo_of).as_deref(), s.head.cwd.as_deref()))
                .collect();
            resolve_project(&all, want)?
        }
    };
    let filter = summary::Filter { providers: f.provider.set(), models: f.model.set(), projects };
    Ok(summary::build(&snaps, f.tz(), f.range(), filter, &repo_of))
}

/// 项目参数 → 项目键的集合；一个都对不上是错误（空集合会被当成"不限"）
fn resolve_project(all: &BTreeSet<String>, want: &str) -> Result<BTreeSet<String>> {
    let keys: BTreeSet<String> = all.iter().map(|p| summary::project_key(p)).collect();
    let key = summary::project_key(want);
    if keys.contains(&key) {
        return Ok(BTreeSet::from([key]));
    }
    let needle = want.trim().to_lowercase().replace('\\', "/");
    let hits: BTreeSet<String> = keys.into_iter().filter(|k| !needle.is_empty() && k.contains(&needle)).collect();
    if hits.is_empty() {
        bail!(t!("mcp.no_project", project = want));
    }
    Ok(hits)
}

/// 给模型看的 tokens：四类加合计
fn tokens(t: &Tokens) -> Value {
    json!({
        "input": t.input,
        "output": t.output,
        "cache_read": t.cache_read,
        "cache_write": t.cache_write,
        "reasoning": t.reasoning,
        "total": t.total(),
    })
}

/// 项目的显示名：仓库取最后一段（同 `repo::name_of`），目录取最后一级
fn project_name(project: &str) -> String {
    if let Some(r) = project.strip_prefix("git:") {
        return repo::name_of(r).to_string();
    }
    let p = project.trim_end_matches(['/', '\\']);
    p.rsplit(['/', '\\']).next().unwrap_or(p).to_string()
}

fn row_project(r: &SessionRow) -> String {
    summary::project_of(r.repo.as_deref(), r.cwd.as_deref())
}

/// 请求过模型，却一个 token 都没有：来源没留下用量（Copilot Chat），不是没用
fn no_usage(steps: u32, t: &Tokens) -> bool {
    steps > 0 && t.total() == 0
}

/// 用量；没有记录的给 null
fn usage(steps: u32, t: &Tokens) -> Value {
    if no_usage(steps, t) { Value::Null } else { tokens(t) }
}

/// 费用；没有用量记录的给 null，不给 0：0 会被读成免费
fn cost_usd(steps: u32, t: &Tokens, cost: &Cost) -> Value {
    if no_usage(steps, t) { Value::Null } else { json!(cost.rounded()) }
}

#[derive(Default)]
struct ProjectAgg {
    sessions: u32,
    turns: u32,
    steps: u32,
    tool_calls: u32,
    tokens: Tokens,
    wall_ms: u64,
    last_ts: Option<DateTime<Utc>>,
    cost: Cost,
}

impl ProjectAgg {
    fn add(&mut self, r: &SessionRow) {
        self.sessions += 1;
        self.turns += r.turns;
        self.steps += r.steps;
        self.tool_calls += r.tool_calls;
        self.tokens.add(&r.tokens);
        self.wall_ms += r.wall_ms;
        self.last_ts = self.last_ts.max(r.last_ts);
        self.cost.add(session_cost(r));
    }
}

/// 按项目合计范围内的会话，最近活动的在前
fn by_project(rows: &[SessionRow]) -> Vec<(String, ProjectAgg)> {
    let mut map: BTreeMap<String, ProjectAgg> = BTreeMap::new();
    for r in rows {
        map.entry(row_project(r)).or_default().add(r);
    }
    let mut out: Vec<_> = map.into_iter().collect();
    out.sort_by_key(|(_, a)| std::cmp::Reverse(a.last_ts));
    out
}

fn project_json(project: &str, a: &ProjectAgg) -> Value {
    json!({
        "project": project,
        "name": project_name(project),
        "sessions": a.sessions,
        "turns": a.turns,
        "tool_calls": a.tool_calls,
        "tokens": usage(a.steps, &a.tokens),
        "cost_usd": cost_usd(a.steps, &a.tokens, &a.cost),
        "unpriced_tokens": a.cost.unpriced_tokens,
        "wall_ms": a.wall_ms,
        "last_ts": a.last_ts,
    })
}

fn list_projects(ctx: &Ctx, f: Filters) -> Result<Value> {
    let s = build(ctx, &f)?;
    let projects: Vec<Value> = by_project(&s.sessions).iter().map(|(p, a)| project_json(p, a)).collect();
    Ok(json!({ "projects": projects, "count": projects.len() }))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ListSessions {
    #[serde(flatten)]
    filters: Filters,
    #[serde(flatten)]
    page: Page,
    include_subagents: bool,
}

/// 会话没有按天的拆分，按首尾时间之间的平均价算（和 web 一样）
fn session_cost(r: &SessionRow) -> Cost {
    let window = match (r.first_ts, r.last_ts) {
        (Some(a), Some(b)) => (a, b),
        _ => (Utc::now(), Utc::now()),
    };
    pricing::total(&r.by_model, window)
}

fn session_json(r: &SessionRow) -> Value {
    let project = row_project(r);
    let cost = session_cost(r);
    json!({
        "id": r.id,
        "provider": r.provider,
        "title": r.title,
        "project": project,
        "cwd": r.cwd,
        "parent_session": r.parent_session,
        "first_ts": r.first_ts,
        "last_ts": r.last_ts,
        "turns": r.turns,
        "steps": r.steps,
        "tool_calls": r.tool_calls,
        "tool_failures": r.tool_failures,
        "tokens": usage(r.steps, &r.tokens),
        "cost_usd": cost_usd(r.steps, &r.tokens, &cost),
        "unpriced_tokens": cost.unpriced_tokens,
        "model_ms": r.model_ms,
        "tool_ms": r.tool_ms,
        "wall_ms": r.wall_ms,
        "models": r.by_model.keys().collect::<Vec<_>>(),
        "context_tokens": r.ctx,
        "compactions": r.compactions,
        "last_user": r.last_user,
    })
}

/// 一页：总数、这一页、下一页从哪开始（没有了就 null）
fn paged(key: &str, items: Vec<Value>, total: usize, offset: usize) -> Value {
    let next = offset + items.len();
    json!({ "total": total, "offset": offset, "next_offset": (next < total).then_some(next), key: items })
}

fn list_sessions(ctx: &Ctx, a: ListSessions) -> Result<Value> {
    let s = build(ctx, &a.filters)?;
    let rows: Vec<&SessionRow> =
        s.sessions.iter().filter(|r| a.include_subagents || r.parent_session.is_none()).collect();
    let limit = a.page.limit(SESSIONS_PAGE);
    let items = rows.iter().skip(a.page.offset).take(limit).map(|r| session_json(r)).collect();
    Ok(paged("sessions", items, rows.len(), a.page.offset))
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchSessions {
    query: String,
    #[serde(flatten)]
    filters: Filters,
    #[serde(flatten)]
    page: Page,
    include_subagents: bool,
}

fn search_sessions(ctx: &Ctx, a: SearchSessions) -> Result<Value> {
    if a.query.trim().is_empty() {
        bail!(t!("mcp.empty_query"));
    }
    let s = build(ctx, &a.filters)?;
    let rows: Vec<&SessionRow> =
        s.sessions.iter().filter(|r| a.include_subagents || r.parent_session.is_none()).collect();
    let candidates: Vec<search::Candidate> = rows
        .iter()
        .map(|r| search::Candidate {
            id: &r.id,
            last: r.last_ts,
            child: r.parent_session.is_some(),
            fields: [("title", &r.title), ("last_user", &r.last_user), ("repo", &r.repo), ("cwd", &r.cwd)]
                .into_iter()
                .filter_map(|(name, v)| Some((name, v.as_deref()?)))
                .collect(),
        })
        .collect();
    let page = search::Page { offset: a.page.offset, limit: a.page.limit(SEARCH_PAGE), snippets: true };
    let found = search::search(ctx.store, &candidates, &a.query, &page)?;
    let items = found
        .hits
        .into_iter()
        .map(|h| {
            let r = rows[h.i];
            let (field, seq, part) = h.at.parts();
            let mut v = session_json(r);
            v["match"] = json!({
                "field": field, "part": part, "seq": seq, "snippet": h.snippet.concat(), "score": h.score,
            });
            v
        })
        .collect();
    let mut out = paged("sessions", items, found.total, a.page.offset);
    out["not_indexed"] = found.pending.into();
    Ok(out)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ReadSession {
    id: String,
    mode: Option<String>,
    #[serde(flatten)]
    page: Page,
    /// 从这个事件附近读起（搜索结果给的 seq），代替 offset
    around_seq: Option<u32>,
    max_chars: Option<usize>,
    include_reasoning: bool,
}

/// 会话 id → 快照记录：完整的 tree hash 直接查；否则在最新快照里找 tree 前缀或 harness 的会话 id，必须唯一
fn find_session(store: &Store, id: &str) -> Result<Record> {
    let id = id.trim();
    if store::is_tree_hash(id)
        && let Some(rec) = store.record_by_tree(id)?
    {
        return Ok(rec);
    }
    let live = normalize::live(store.latest()?.into_values());
    let hits: Vec<&Record> = live
        .iter()
        .filter(|r| (id.len() >= 6 && r.tree.starts_with(id)) || normalize::file_stem(&r.source) == id)
        .collect();
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => bail!(t!("mcp.no_session", id = id)),
        many => bail!(t!("mcp.many_sessions", id = id, n = many.len())),
    }
}

/// 太长的字符串截到 max 个字符，注明原来多长；不用截就原样借出
fn cut(s: &str, max: usize) -> Cow<'_, str> {
    match s.char_indices().nth(max) {
        Some((i, _)) => Cow::Owned(format!("{}… [{} chars, cut]", &s[..i], s.chars().count())),
        None => Cow::Borrowed(s),
    }
}

/// JSON 里每个字符串都截一下
fn cut_value(v: &mut Value, max: usize) {
    match v {
        Value::String(s) => {
            let cut = match cut(s, max) {
                Cow::Owned(c) => Some(c),
                Cow::Borrowed(_) => None,
            };
            if let Some(c) = cut {
                *s = c;
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| cut_value(x, max)),
        Value::Object(o) => o.values_mut().for_each(|x| cut_value(x, max)),
        _ => {}
    }
}

/// 对话视图：消息、工具调用和结果、压缩 / 打断这类信号。和 web 的对话视图（lib/group.ts）同一个读法：
/// 用户的提问在 turn_started 的 text 上（Claude Code）；pfh / dsh 另记一条同文的 user 消息，跳过
struct Conversation {
    max: usize,
    reasoning: bool,
    /// 当前 turn 已经从 turn_started 记下的提问：(turn id, 原文)
    prompt: Option<(String, String)>,
    /// call_id → 工具名：工具结果有的不带名字
    names: HashMap<String, String>,
}

impl Conversation {
    fn item(&mut self, ev: &Event) -> Option<Value> {
        let max = self.max;
        let base = |kind: &str| {
            let mut m = Map::new();
            m.insert("seq".into(), ev.seq.into());
            m.insert("ts".into(), json!(ev.ts));
            m.insert("turn".into(), json!(ev.turn.as_ref().and_then(|t| t.n)));
            m.insert("kind".into(), kind.into());
            m.insert("signal".into(), json!(ev.signal));
            m
        };
        let turn_id = || ev.turn.as_ref().map(|t| t.id.clone()).unwrap_or_default();
        let mut m = match ev.kind {
            Kind::TurnStarted => {
                let text = ev.text.as_deref().filter(|t| !t.trim().is_empty())?;
                self.prompt = Some((turn_id(), text.to_string()));
                let mut m = base("message");
                m.insert("role".into(), "user".into());
                m.insert("text".into(), cut(text, max).into());
                m
            }
            Kind::Message => {
                let text = ev.text.as_deref().filter(|t| !t.trim().is_empty());
                let thought = ev.reasoning.as_deref().filter(|t| self.reasoning && !t.trim().is_empty());
                if text.is_none() && thought.is_none() {
                    return None;
                }
                let user = ev.role == Some(harl_core::event::Role::User);
                if user
                    && let (Some((id, prompt)), Some(t)) = (&self.prompt, text)
                    && *id == turn_id()
                    && prompt == t
                {
                    return None;
                }
                let mut m = base("message");
                m.insert("role".into(), json!(ev.role));
                if ev.compact_summary() {
                    m.insert("compact_summary".into(), true.into());
                }
                if let Some(t) = text {
                    m.insert("text".into(), cut(t, max).into());
                }
                if let Some(t) = thought {
                    m.insert("reasoning".into(), cut(t, max).into());
                }
                m.insert("model".into(), json!(ev.model));
                m
            }
            Kind::ToolCall | Kind::ToolResult => {
                let tool = ev.tool.as_ref()?;
                let name = if tool.name.is_empty() {
                    self.names.get(&tool.call_id).cloned().unwrap_or_default()
                } else {
                    self.names.insert(tool.call_id.clone(), tool.name.clone());
                    tool.name.clone()
                };
                let mut m = base(if ev.kind == Kind::ToolCall { "tool_call" } else { "tool_result" });
                m.insert("tool".into(), name.into());
                m.insert("call_id".into(), tool.call_id.clone().into());
                for (key, v) in [("input", &tool.input), ("output", &tool.output)] {
                    if let Some(v) = v {
                        let mut v = v.clone();
                        cut_value(&mut v, max);
                        m.insert(key.into(), v);
                    }
                }
                m.insert("status".into(), json!(tool.status));
                m
            }
            _ if ev.signal.is_some() => base("signal"),
            _ => return None,
        };
        m.retain(|_, v| !v.is_null());
        Some(Value::Object(m))
    }
}

/// 按 around_seq 读时，命中的前面带上这么多条
const BEFORE: usize = 5;

fn read_session(ctx: &Ctx, a: ReadSession) -> Result<Value> {
    let rec = find_session(ctx.store, &a.id)?;
    let max = a.max_chars.unwrap_or(2000).max(100);
    let (mut offset, limit) = (a.page.offset, a.page.limit(READ_PAGE));
    let mode = a.mode.as_deref().unwrap_or("conversation");
    let (items, total) = match mode {
        "conversation" => {
            // 对话视图有状态（提问去重、补工具名），要从头读完才知道总数
            let mut all = Vec::new();
            let mut conv = Conversation { max, reasoning: a.include_reasoning, prompt: None, names: HashMap::new() };
            events::each(ctx.store, &rec, |ev| {
                all.extend(conv.item(&ev));
                Ok(())
            })?;
            let total = all.len();
            if let Some(seq) = a.around_seq {
                offset = all.partition_point(|v| v["seq"].as_u64() < Some(seq.into())).saturating_sub(BEFORE);
            }
            (all.into_iter().skip(offset).take(limit).collect(), total)
        }
        "events" => {
            // slim：大块 base64 换成占位。只有这一页转成 JSON，别的只计数
            let (mut page, mut n) = (Vec::new(), 0usize);
            // 一行一个事件，seq 就是下标
            if let Some(seq) = a.around_seq {
                offset = (seq as usize).saturating_sub(BEFORE);
            }
            events::each_slim(ctx.store, &rec, |ev| {
                if n >= offset && page.len() < limit {
                    let mut v = serde_json::to_value(&ev)?;
                    cut_value(&mut v, max);
                    page.push(v);
                }
                n += 1;
                Ok(())
            })?;
            (page, n)
        }
        other => bail!(t!("mcp.bad_mode", mode = other)),
    };
    let mut out = paged("items", items, total, offset);
    out["session"] = json!({
        "id": rec.tree,
        "provider": rec.provider,
        "machine": rec.machine,
        "source": rec.source,
        "session": normalize::file_stem(&rec.source),
        "lines": rec.lines,
        "size": rec.size,
        "captured_at": rec.captured_at,
    });
    out["mode"] = mode.into();
    Ok(out)
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct UsageSummary {
    #[serde(flatten)]
    filters: Filters,
    daily: bool,
    top: Option<usize>,
}

/// 一段时间的费用：按模型，和按 harness × 模型
#[derive(Default)]
struct Costs {
    by_model: BTreeMap<String, Cost>,
    by_provider: BTreeMap<String, BTreeMap<String, Cost>>,
}

impl Costs {
    fn of(d: &Day, tz_offset_min: i32) -> Result<Self> {
        let start = d.date.parse::<NaiveDate>()?.and_time(chrono::NaiveTime::MIN).and_utc()
            - Duration::minutes(tz_offset_min.into());
        let window: Window = (start, start + Duration::days(1));
        Ok(Costs {
            by_model: pricing::by_model(&d.by_model, window),
            by_provider: d.by_provider.iter().map(|(p, m)| (p.clone(), pricing::by_model(m, window))).collect(),
        })
    }

    fn add(&mut self, o: &Costs) {
        for (m, c) in &o.by_model {
            self.by_model.entry(m.clone()).or_default().add(*c);
        }
        for (p, models) in &o.by_provider {
            let into = self.by_provider.entry(p.clone()).or_default();
            for (m, c) in models {
                into.entry(m.clone()).or_default().add(*c);
            }
        }
    }
}

fn usage_summary(ctx: &Ctx, a: UsageSummary) -> Result<Value> {
    let s = build(ctx, &a.filters)?;
    let top = a.top.unwrap_or(15).clamp(1, 100);
    let t = &s.totals;
    // 费用一律按天折算再累加：总计、各 harness、各模型对得上，中途改价的模型也按当天的价
    let mut costs = Costs::default();
    let days: Vec<Costs> = s.daily.iter().map(|d| Costs::of(d, s.tz_offset_min)).collect::<Result<_>>()?;
    days.iter().for_each(|d| costs.add(d));
    let models = |by: &BTreeMap<String, ModelAgg>, costs: Option<&BTreeMap<String, Cost>>| -> Map<String, Value> {
        by.iter()
            .map(|(k, m)| {
                let cost = costs.and_then(|c| c.get(k)).copied().unwrap_or_default();
                let mut v = json!({ "steps": m.steps, "tokens": usage(m.steps, &m.tokens), "model_ms": m.model_ms });
                // 没有价格的给 null，不给 0：0 会被读成免费
                v["cost_usd"] = match cost.unpriced_tokens {
                    0 => cost_usd(m.steps, &m.tokens, &cost),
                    _ => Value::Null,
                };
                (k.clone(), v)
            })
            .collect()
    };
    let providers: Map<String, Value> = s
        .by_provider
        .iter()
        .map(|(name, p)| {
            let steps = p.by_model.values().map(|m| m.steps).sum();
            let cost = pricing::sum(costs.by_provider.get(name).into_iter().flatten());
            let v = json!({
                "sessions": p.sessions,
                "turns": p.turns,
                "tokens": usage(steps, &p.tokens),
                "cost_usd": cost_usd(steps, &p.tokens, &cost),
                "model_ms": p.model_ms,
                "tool_ms": p.tool_ms,
                "wall_ms": p.wall_ms,
                "by_model": models(&p.by_model, costs.by_provider.get(name)),
            });
            (name.clone(), v)
        })
        .collect();
    let mut tools: Vec<(&String, &harl_core::stats::ToolAgg)> = s.by_tool.iter().collect();
    tools.sort_by_key(|(_, a)| std::cmp::Reverse(a.calls));
    let tools: Vec<Value> = tools
        .into_iter()
        .take(top)
        .map(|(name, a)| json!({ "tool": name, "category": a.category, "calls": a.calls, "failures": a.failures, "ms": a.ms }))
        .collect();
    let mut projects = by_project(&s.sessions);
    projects.sort_by_key(|(_, a)| std::cmp::Reverse(a.tokens.total()));
    let projects: Vec<Value> = projects.iter().take(top).map(|(p, a)| project_json(p, a)).collect();
    let mut out = json!({
        "range": s.range,
        "tz_offset_min": s.tz_offset_min,
        "filter": s.filter,
        "totals": {
            "sessions": t.sessions,
            "turns": t.turns,
            "steps": t.steps,
            "tool_calls": t.tool_calls,
            "tool_failures": t.tool_failures,
            "tokens": usage(t.steps, &t.tokens),
            "cost_usd": cost_usd(t.steps, &t.tokens, &pricing::sum(&costs.by_model)),
            "model_ms": t.model_ms,
            "tool_ms": t.tool_ms,
            "wall_ms": t.wall_ms,
            "first_ts": t.first_ts,
            "last_ts": t.last_ts,
            "compactions": t.signals.compactions,
            "interrupts": t.signals.interrupts,
        },
        "by_provider": providers,
        "by_model": models(&s.by_model, Some(&costs.by_model)),
        "top_projects": projects,
        "top_tools": tools,
        "turn_durations": { "p50_ms": s.turn_durations.p50_ms, "p90_ms": s.turn_durations.p90_ms, "max_ms": s.turn_durations.max_ms },
        "cost": {
            "basis": "API list prices, not a bill",
            "prices_as_of": pricing::synced(),
            "unpriced_tokens": pricing::sum(&costs.by_model).unpriced_tokens,
            "unpriced_models": costs.by_model.iter().filter(|(_, c)| c.unpriced_tokens > 0).map(|(m, _)| m).collect::<Vec<_>>(),
        },
    });
    if a.daily {
        out["daily"] = s
            .daily
            .iter()
            .zip(&days)
            .map(|(d, costs)| {
                json!({
                    "date": d.date,
                    "turns": d.turns,
                    "steps": d.steps,
                    "tool_calls": d.tool_calls,
                    "tokens": usage(d.steps, &d.tokens),
                    "cost_usd": cost_usd(d.steps, &d.tokens, &pricing::sum(&costs.by_model)),
                    "model_ms": d.model_ms,
                    "tool_ms": d.tool_ms,
                    "wall_ms": d.wall_ms,
                    "models": models(&d.by_model, Some(&costs.by_model)),
                })
            })
            .collect();
    }
    Ok(out)
}

fn storage_status(ctx: &Ctx) -> Result<Value> {
    Ok(serde_json::to_value(api::status(ctx.store)?)?)
}

// ---- 传输 ----

/// `harl mcp`：stdio 传输。一行一条 JSON-RPC 消息，应答也一行一条写到 stdout；stdin 关了就退出。
/// stdout 只走协议，别的输出（警告）都在 stderr
pub fn stdio(ctx: &Ctx) -> Result<()> {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let line = line.context(t!("mcp.stdin"))?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(reply) = handle_bytes(ctx, line.as_bytes()) {
            out.write_all(&reply)?;
            out.write_all(b"\n")?;
            out.flush()?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit;

    fn rpc(ctx: &Ctx, method: &str, params: Value) -> Value {
        handle(ctx, &json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params })).unwrap()
    }

    fn tool(ctx: &Ctx, name: &str, args: Value) -> Value {
        let r = rpc(ctx, "tools/call", json!({ "name": name, "arguments": args }));
        let result = &r["result"];
        assert_eq!(result["isError"], false, "{name}: {result}");
        // 文本和结构化的是同一份。比序列化后的文字，不解析回来比：serde_json 默认的浮点解析可能差最后一位，
        // 而搜索的分数随当前时间变，解析回来比会在某些钟点失败
        assert_eq!(result["content"][0]["text"], result["structuredContent"].to_string());
        result["structuredContent"].clone()
    }

    #[test]
    fn handshake_and_tool_list() {
        let (dir, store) = testkit::two_sessions();
        let repos = Repos::open(&dir);
        let ctx = Ctx { store: &store, repos: &repos };
        let init = rpc(&ctx, "initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {} }));
        assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(init["result"]["serverInfo"]["name"], "harl");
        // 不认识的版本回最新的
        let init = rpc(&ctx, "initialize", json!({ "protocolVersion": "1999-01-01" }));
        assert_eq!(init["result"]["protocolVersion"], PROTOCOL_VERSIONS[0]);
        assert_eq!(rpc(&ctx, "ping", json!({}))["result"], json!({}));
        // 通知和应答不回
        assert!(handle(&ctx, &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        assert!(handle_bytes(&ctx, br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#).is_none());
        assert_eq!(rpc(&ctx, "nope", json!({}))["error"]["code"], METHOD_NOT_FOUND);
        let bad: Value = serde_json::from_slice(&handle_bytes(&ctx, b"{oops").unwrap()).unwrap();
        assert_eq!(bad["error"]["code"], PARSE_ERROR);

        let list = rpc(&ctx, "tools/list", json!({}));
        let tools = list["result"]["tools"].as_array().unwrap();
        for t in tools {
            assert_eq!(t["annotations"]["readOnlyHint"], true, "{}", t["name"]);
            assert_eq!(t["inputSchema"]["type"], "object");
        }
        let r = rpc(&ctx, "tools/call", json!({ "name": "rm_rf" }));
        assert_eq!(r["error"]["code"], INVALID_PARAMS);
    }

    #[test]
    fn tools_read_the_sample_archive() {
        let (dir, store) = testkit::two_sessions();
        let repos = Repos::open(&dir);
        let ctx = Ctx { store: &store, repos: &repos };

        let projects = tool(&ctx, "list_projects", json!({}));
        let names: BTreeSet<&str> =
            projects["projects"].as_array().unwrap().iter().map(|p| p["project"].as_str().unwrap()).collect();
        assert_eq!(names, BTreeSet::from(["E:/p/a", "/srv/b"]));

        let sessions = tool(&ctx, "list_sessions", json!({}));
        assert_eq!(sessions["total"], 2);
        // 最近的在前：b 在 9-20
        assert_eq!(sessions["sessions"][0]["cwd"], "/srv/b");
        assert_eq!(sessions["sessions"][0]["tokens"]["input"], 100);
        // 按日期、项目（路径的一段）、provider 过滤
        let day = tool(&ctx, "list_sessions", json!({ "from": "2026-09-19", "to": "2026-09-19", "tz_offset_min": 0 }));
        assert_eq!(day["total"], 1);
        assert_eq!(tool(&ctx, "list_sessions", json!({ "project": "srv/B" }))["total"], 1);
        assert_eq!(tool(&ctx, "list_sessions", json!({ "provider": ["codex"] }))["total"], 0);
        let page = tool(&ctx, "list_sessions", json!({ "limit": 1 }));
        assert_eq!(page["next_offset"], 1);
        // 对不上的项目是工具错误，不是"不限"
        let r = rpc(&ctx, "tools/call", json!({ "name": "list_sessions", "arguments": { "project": "zzz" } }));
        assert_eq!(r["result"]["isError"], true);

        let usage = tool(&ctx, "usage_summary", json!({ "daily": true, "tz_offset_min": 0 }));
        assert_eq!(usage["totals"]["sessions"], 2);
        // a 有两步（100 + 200），b 一步（100）
        assert_eq!(usage["totals"]["tokens"]["input"], 400);
        assert_eq!(usage["by_model"]["m"]["steps"], 3);
        // 样例的模型 `m` 没有价格：不能报成 0 元
        assert_eq!(usage["by_model"]["m"]["cost_usd"], Value::Null);
        assert_eq!(usage["cost"]["unpriced_models"], json!(["m"]));
        assert_eq!(usage["cost"]["unpriced_tokens"], usage["totals"]["tokens"]["total"]);
        assert_eq!(usage["daily"].as_array().unwrap().len(), 2);
        assert_eq!(usage["top_tools"][0]["tool"], "Bash");

        let status = tool(&ctx, "storage_status", json!({}));
        assert_eq!(status["sources"], 2);

        // 没建索引时只搜得到元数据，建好了内容也搜得到
        let found = tool(&ctx, "search_sessions", json!({ "query": "npm" }));
        assert_eq!((&found["total"], &found["not_indexed"]), (&json!(0), &json!(2)));
        search::Indexer::default().round(&store, true).unwrap();
        let found = tool(&ctx, "search_sessions", json!({ "query": "NPM TEST" }));
        assert_eq!(found["not_indexed"], 0);
        assert_eq!(found["total"], 1);
        assert_eq!(found["sessions"][0]["match"]["field"], "content");
        assert!(found["sessions"][0]["match"]["snippet"].as_str().unwrap().contains("npm test"));
        assert_eq!(tool(&ctx, "search_sessions", json!({ "query": "srv" }))["sessions"][0]["match"]["field"], "cwd");

        // 用列表给的 id、它的前缀、harness 的会话 id 都能读
        let id = sessions["sessions"][0]["id"].as_str().unwrap().to_string();
        let conv = tool(&ctx, "read_session", json!({ "id": id }));
        assert_eq!(conv["session"]["session"], "s2");
        let items = conv["items"].as_array().unwrap();
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[0]["text"], "go");
        assert!(items.iter().any(|i| i["kind"] == "tool_call" && i["tool"] == "Bash"));
        // 结果不带工具名的，按 call_id 补上
        assert!(items.iter().any(|i| i["kind"] == "tool_result" && i["tool"] == "Bash" && i["output"] == "ok"));
        assert_eq!(tool(&ctx, "read_session", json!({ "id": &id[..12] }))["session"]["id"], id.as_str());
        assert_eq!(tool(&ctx, "read_session", json!({ "id": "s1" }))["session"]["session"], "s1");
        let ev = tool(&ctx, "read_session", json!({ "id": id, "mode": "events", "limit": 2 }));
        assert_eq!(ev["items"].as_array().unwrap().len(), 2);
        assert_eq!(ev["next_offset"], 2);
        let seq = found["sessions"][0]["match"]["seq"].clone();
        let near = tool(&ctx, "read_session", json!({ "id": "s2", "around_seq": seq }));
        assert!(near["items"].as_array().unwrap().iter().any(|i| i["seq"] == seq));
        let r = rpc(&ctx, "tools/call", json!({ "name": "read_session", "arguments": { "id": "nope" } }));
        assert_eq!(r["result"]["isError"], true);
    }

    /// Copilot Chat：整份 JSON 的会话读得到、搜得到，工作目录来自 workspace.json，空会话不出现，用量是 null 不是 0
    #[test]
    fn copilot_chat_reads_as_unknown_usage() {
        let (dir, mut store) = testkit::two_sessions();
        let w = "/h/.config/Code/User/workspaceStorage/w1";
        let chat = r#"{"version":3,"sessionId":"chat-1","creationDate":1782000000000,"requests":[{"requestId":"r1",
            "timestamp":1782000000000,"message":{"text":"rename the helper"},"response":[],
            "result":{"timings":{"totalElapsed":9000},"metadata":{"toolCallRounds":[
                {"id":"x","response":"Renamed the zebra helper.","toolCalls":[]}]}}}]}"#;
        let mut batch = store.batch().unwrap();
        for (source, text) in [
            (format!("{w}/workspace.json"), "{\n  \"folder\": \"file:///p/app\"\n}"),
            (format!("{w}/chatSessions/chat-1.json"), chat),
            (format!("{w}/chatSessions/chat-2.json"), r#"{"version":3,"sessionId":"chat-2","requests":[]}"#),
        ] {
            batch.put_snapshot("copilot-chat", &source, Utc::now(), text.len() as u64, text.as_bytes()).unwrap();
        }
        batch.commit().unwrap();
        search::Indexer::default().round(&store, true).unwrap();
        let repos = Repos::open(&dir);
        let ctx = Ctx { store: &store, repos: &repos };

        let only = json!({ "provider": "copilot-chat" });
        let list = tool(&ctx, "list_sessions", only.clone());
        assert_eq!(list["total"], 1);
        let s = &list["sessions"][0];
        assert_eq!((&s["title"], &s["cwd"]), (&json!("rename the helper"), &json!("/p/app")));
        assert_eq!((&s["tokens"], &s["cost_usd"], &s["wall_ms"]), (&Value::Null, &Value::Null, &json!(9000)));
        assert_eq!(tool(&ctx, "list_sessions", json!({}))["total"], 3);

        let found = tool(&ctx, "search_sessions", json!({ "query": "zebra" }));
        assert_eq!(found["total"], 1);
        assert!(found["sessions"][0]["match"]["snippet"].as_str().unwrap().contains("zebra"));
        let conv = tool(&ctx, "read_session", json!({ "id": "chat-1" }));
        assert!(conv["items"].as_array().unwrap().iter().any(|i| i["text"] == "Renamed the zebra helper."));

        let usage = tool(&ctx, "usage_summary", json!({}));
        assert_eq!(usage["by_provider"]["copilot-chat"]["cost_usd"], Value::Null);
        assert_eq!(usage["by_model"]["unknown"]["tokens"], Value::Null);
        assert_eq!(usage["totals"]["tokens"]["input"], 400);
        assert_eq!(tool(&ctx, "usage_summary", only)["totals"]["cost_usd"], Value::Null);
    }

    #[test]
    fn cut_and_names() {
        assert_eq!(cut("abcdef", 3), "abc… [6 chars, cut]");
        assert_eq!(project_name("git:github.com/Jannchie/harl"), "harl");
        assert_eq!(project_name(r"E:\p\a"), "a");
    }
}
