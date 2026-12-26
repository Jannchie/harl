//! pi（pi-coding-agent）会话日志 → Event。
//!
//! 文件：`~/.pi/agent/sessions/<cwd 编码>/<时间>_<会话 id>.jsonl`。第一行 `session` 头带 `cwd`，其余一行一条，`message` 行最多。
//! 子 agent 扩展的会话在父会话同名的目录下：`<时间>_<父 id>/<运行>/run-<n>/session.jsonl`，父会话从路径认。
//!
//! 一条 assistant 消息就是一次模型调用，可以带好几个工具调用，所以先由 `unfold` 拆开：消息自己一行（文字、推理、usage），
//! 后面每个调用一行（`type: tool_call`）；没有调用、说完了或被打断的，补一行 `turn_end`。别的行原样过。
//!
//! turn 是推断的：一条 user 消息开始一轮。行上的 `timestamp` 是写入的时刻（消息说完），`message.timestamp` 是请求发出的时刻，用前者。
//! `/fork` 出来的会话把父会话的历史抄在前面，头上有 `parentSession`：比会话头还早的行是抄来的，
//! 记为 request_header、不带 usage，`links: replay_of`。

use std::path::Path;

use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};

use super::{
    LineNormalizer, Provider, dir_name, file_stem, join_texts, split_parts, take, take_content_texts, take_str,
    take_ts, take_usage, tools,
};
use crate::event::{Event, Kind, Link, Prov, Role, Scope, Signal, Tool};
use crate::store::Line;

const SESSIONS: &str = "/.pi/agent/sessions/";

pub static PROVIDER: Provider = Provider {
    name: "pi",
    owns: |p| p.contains(SESSIONS) && p.ends_with(".jsonl"),
    default_roots: |home: &Path| vec![home.join(".pi").join("agent").join("sessions")],
    new: |path| Box::new(Normalizer::new(path)),
    superseded_by: |_| Vec::new(),
    mirror_id: |_| None,
    unfold: Some(unfold),
};

fn unfold(raw: Vec<Line>) -> Vec<Line> {
    let mut out = Vec::with_capacity(raw.len());
    for (h, line) in raw {
        // 只有 assistant 消息要拆，别的行不解析
        if !line.windows(12).any(|w| w == b"\"stopReason\"") {
            out.push((h, line));
            continue;
        }
        let Ok(Value::Object(mut row)) = serde_json::from_slice::<Value>(&line) else {
            out.push((h, line));
            continue;
        };
        let is_call = |p: &Value| p.get("type").and_then(Value::as_str) == Some("toolCall");
        let mut calls = Vec::new();
        if let Some(Value::Array(parts)) = row.get_mut("message").and_then(|m| m.get_mut("content")) {
            (calls, *parts) = std::mem::take(parts).into_iter().partition(is_call);
        }
        let of = |k: &str| row.get(k).cloned().unwrap_or_default();
        let (id, ts) = (of("id"), of("timestamp"));
        let model = row.get("message").and_then(|m| m.get("model")).cloned().unwrap_or_default();
        // 出错的不算结束：pi 会自己重试
        let stop = row.get("message").and_then(|m| m.get("stopReason")).and_then(Value::as_str);
        let end = matches!(stop, Some("stop" | "length" | "aborted"))
            .then(|| json!({ "type": "turn_end", "id": id, "timestamp": ts }));
        out.push((h, Value::Object(row).to_string().into_bytes()));
        for c in calls {
            let v = json!({ "type": "tool_call", "id": id, "timestamp": ts, "model": model, "call": c });
            out.push((h, v.to_string().into_bytes()));
        }
        out.extend(end.map(|v| (h, v.to_string().into_bytes())));
    }
    out
}

struct Normalizer {
    session: String,
    parent: Option<String>,
    /// fork 出来的会话：父会话 id 和会话头的时刻
    fork: Option<(Option<String>, DateTime<Utc>)>,
    turn: Option<Scope>,
    /// 这一轮里第几次模型调用
    step: Option<Scope>,
    effort: Option<String>,
}

/// `<时间>_<id>` → id
fn id_of(name: &str) -> &str {
    name.split_once('_').map_or(name, |(_, id)| id)
}

impl Normalizer {
    fn new(path: &str) -> Self {
        let rest = path.split_once(SESSIONS).map_or(path, |(_, r)| r);
        let segs: Vec<&str> = rest.split('/').collect();
        let (session, parent) = match segs[..] {
            // 文件名都叫 session.jsonl，会话 id 用父会话加运行目录拼
            [_, parent, run, _, _] => {
                let parent = id_of(parent).to_string();
                (format!("{parent}/{run}/{}", dir_name(path)), Some(parent))
            }
            _ => (id_of(file_stem(path)).to_string(), None),
        };
        Self { session, parent, fork: None, turn: None, step: None, effort: None }
    }

    fn message(&mut self, ev: &mut Event, id: String, mut m: Map<String, Value>) -> Map<String, Value> {
        match take_str(&mut m, "role").as_deref() {
            Some("user") => {
                let n = self.turn.as_ref().and_then(|t| t.n).unwrap_or(0) + 1;
                (self.turn, self.step) = (Some(Scope { id, n: Some(n) }), None);
                (ev.kind, ev.role) = (Kind::TurnStarted, Some(Role::User));
                ev.text = text_of(&mut m);
            }
            Some("assistant") => {
                let n = self.step.as_ref().and_then(|s| s.n).unwrap_or(0) + 1;
                // 扩展塞一条 custom_message 就能让它开工，那一轮没有 user 消息
                self.turn.get_or_insert_with(|| Scope { id: id.clone(), n: Some(1) });
                self.step = Some(Scope { id, n: Some(n) });
                (ev.kind, ev.role) = (Kind::Message, Some(Role::Assistant));
                ev.model = take_str(&mut m, "model");
                ev.effort = take_str(&mut m, "thinkingLevel").or_else(|| self.effort.clone());
                ev.usage = usage(&mut m);
                if let Some(Value::Array(parts)) = m.remove("content") {
                    // 推理的正文在 `thinking` 里，换成各家通用的写法再拆
                    let parts = parts.into_iter().map(|mut p| {
                        if let Some(o) = p.as_object_mut()
                            && let Some(t) = o.remove("thinking")
                        {
                            o.insert("type".into(), "reasoning".into());
                            o.insert("text".into(), t);
                        }
                        p
                    });
                    let (text, reasoning, rest) = split_parts(parts.collect());
                    (ev.text, ev.reasoning) = (text.filter(|t| !t.is_empty()), reasoning.filter(|t| !t.is_empty()));
                    if !rest.is_empty() {
                        m.insert("content".into(), rest.into());
                    }
                }
                if m.get("stopReason").and_then(Value::as_str) == Some("aborted") {
                    ev.signal = Some(Signal::Interrupt);
                }
            }
            Some("toolResult") => {
                (ev.kind, ev.role) = (Kind::ToolResult, Some(Role::Tool));
                let name = take_str(&mut m, "toolName").unwrap_or_default();
                let failed = take::<bool>(&mut m, "isError") == Some(true);
                let tool = tools::call(take_str(&mut m, "toolCallId").unwrap_or_default(), name, None);
                let status = Some(if failed { "error" } else { "ok" }.to_string());
                ev.tool = Some(Tool { output: text_of(&mut m).map(Value::String), status, ..tool });
            }
            // 0.70 起把当时的 system prompt 也记下来
            Some("system") => {
                ev.kind = Kind::RequestHeader;
                ev.text = text_of(&mut m);
            }
            // 用户用 `!` 自己跑的命令、扩展自己的消息
            role => drop(m.insert("role".into(), json!(role))),
        }
        m
    }
}

/// 正文可以是一个字符串，也可以是分段的
fn text_of(m: &mut Map<String, Value>) -> Option<String> {
    match m.get("content") {
        Some(Value::String(_)) => take_str(m, "content"),
        _ => take_content_texts(m, &["text"]),
    }
}

/// `cacheRead` / `cacheWrite` 换成通用的键名；费用是 pi 自己算的，留在 ext
fn usage(m: &mut Map<String, Value>) -> Option<crate::event::Usage> {
    if let Some(Value::Object(u)) = m.get_mut("usage") {
        for (from, to) in
            [("cacheRead", "cache_read"), ("cacheWrite", "cache_write"), ("cacheWrite1h", "cache_write_1h")]
        {
            if let Some(v) = u.remove(from) {
                u.insert(to.into(), v);
            }
        }
    }
    let u = take_usage(m, "usage")?;
    // 出错、一开始就被打断的消息全是 0，没有发生过调用
    let spent = [u.input, u.output, u.cache_read, u.cache_write].into_iter().flatten().any(|n| n > 0);
    spent.then_some(u)
}

impl LineNormalizer for Normalizer {
    fn identity(&self) -> (String, Option<String>) {
        (self.session.clone(), self.parent.clone())
    }

    fn line(&mut self, seq: u32, mut obj: Map<String, Value>, prov: Prov) -> Event {
        let ty = obj.get("type").and_then(Value::as_str).unwrap_or_default().to_string();
        let mut ev = Event {
            provider: PROVIDER.name,
            session: self.session.clone(),
            parent_session: self.parent.clone(),
            seq,
            ts: take_ts(&mut obj, "timestamp"),
            prov,
            ..Default::default()
        };
        // 会话头的 cwd 留在 ext，会话头从那里取
        if ty == "session" {
            if let Some(Value::String(from)) = obj.get("parentSession") {
                let from = Some(id_of(file_stem(from)).to_string());
                self.fork = ev.ts.map(|t| (from, t));
            }
            return Event { ext: obj, ..ev };
        }
        let id = obj.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
        match ty.as_str() {
            "message" => {
                if let Some(Value::Object(m)) = obj.remove("message") {
                    let rest = self.message(&mut ev, id, m);
                    obj.insert("message".into(), rest.into());
                }
            }
            "tool_call" => {
                (ev.kind, ev.role) = (Kind::ToolCall, Some(Role::Assistant));
                ev.model = take_str(&mut obj, "model");
                let mut c = take::<Map<String, Value>>(&mut obj, "call").unwrap_or_default();
                let mut get = |k: &str| take_str(&mut c, k).unwrap_or_default();
                let (call, name) = (get("id"), get("name"));
                ev.tool = Some(tools::call(call, name, c.remove("arguments")));
            }
            "turn_end" => ev.kind = Kind::TurnCompleted,
            "thinking_level_change" => self.effort = take_str(&mut obj, "thinkingLevel"),
            "compaction" => {
                ev.signal = Some(Signal::Compaction);
                ev.text = take_str(&mut obj, "summary");
            }
            // 扩展塞给模型的上下文
            "custom_message" => {
                ev.kind = Kind::RequestHeader;
                ev.text = join_texts(text_of(&mut obj).into_iter().collect());
            }
            _ => {}
        }
        if let Some((from, at)) = &self.fork
            && ev.ts.is_some_and(|t| t < *at)
        {
            ev.links.push(Link { rel: "replay_of", session: from.clone(), inferred: true, ..Default::default() });
            (ev.kind, ev.usage, ev.signal) = (Kind::RequestHeader, None, None);
            (self.turn, self.step) = (None, None);
        } else if !matches!(ev.kind, Kind::Meta | Kind::RequestHeader) || ev.signal.is_some() {
            ev.turn = self.turn.clone();
            if ev.kind != Kind::TurnStarted {
                ev.step = self.step.clone();
            }
            ev.inferred = vec!["turn"];
        }
        ev.ext = obj;
        ev
    }
}

#[cfg(test)]
mod tests {
    use super::super::run;
    use super::*;

    const DIR: &str = "/h/.pi/agent/sessions/--p--";

    fn events(file: &str, lines: &[Value]) -> Vec<Event> {
        let lines: Vec<String> = lines.iter().map(Value::to_string).collect();
        run(&PROVIDER, &format!("{DIR}/{file}"), &lines.iter().map(String::as_str).collect::<Vec<_>>())
    }

    fn msg(id: &str, at: &str, m: Value) -> Value {
        json!({"type":"message","id":id,"parentId":null,"timestamp":format!("2026-05-10T04:{at}.000Z"),"message":m})
    }

    #[test]
    fn a_message_with_two_calls_becomes_three_events() {
        let ev = events(
            "2026-05-10T04-00-00-000Z_s1.jsonl",
            &[
                json!({"type":"session","version":3,"id":"s1","timestamp":"2026-05-10T04:00:00.000Z","cwd":"/p"}),
                json!({"type":"thinking_level_change","id":"t","timestamp":"2026-05-10T04:00:00.000Z","thinkingLevel":"high"}),
                msg("u", "00:01", json!({"role":"user","content":[{"type":"text","text":"看看"}]})),
                msg(
                    "a",
                    "00:09",
                    json!({"role":"assistant","model":"m","stopReason":"toolUse","content":[
                        {"type":"thinking","thinking":"想","thinkingSignature":"x"},
                        {"type":"toolCall","id":"c1","name":"read","arguments":{"path":"/p/a"}},
                        {"type":"toolCall","id":"c2","name":"bash","arguments":{"command":"ls"}}],
                        "usage":{"input":10,"output":5,"cacheRead":90,"cacheWrite":0,"reasoning":2,"totalTokens":105,"cost":{"total":0.1}}}),
                ),
                msg(
                    "r",
                    "00:10",
                    json!({"role":"toolResult","toolCallId":"c1","toolName":"read","content":[{"type":"text","text":"hi"}],"isError":true}),
                ),
                msg(
                    "e",
                    "00:12",
                    json!({"role":"assistant","model":"m","stopReason":"error","content":[],"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}),
                ),
            ],
        );
        let kinds: Vec<Kind> = ev.iter().map(|e| e.kind).collect();
        use Kind::*;
        assert_eq!(kinds, [Meta, Meta, TurnStarted, Message, ToolCall, ToolCall, ToolResult, Message]);
        assert_eq!((ev[0].session.as_str(), &ev[0].ext["cwd"]), ("s1", &json!("/p")));
        let a = &ev[3];
        assert_eq!((a.reasoning.as_deref(), a.text.as_deref(), a.effort.as_deref()), (Some("想"), None, Some("high")));
        let u = a.usage.as_ref().unwrap();
        assert_eq!((u.input, u.output, u.cache_read, u.reasoning), (Some(10), Some(5), Some(90), Some(2)));
        // 调用和它的消息是同一步、同一时刻
        assert_eq!((&ev[5].step, ev[5].ts), (&a.step, a.ts));
        assert_eq!(ev[5].tool.as_ref().unwrap().input, Some(json!({"command":"ls"})));
        let r = ev[6].tool.as_ref().unwrap();
        assert!(r.failed());
        assert_eq!((r.call_id.as_str(), &r.output), ("c1", &Some(json!("hi"))));
        assert!(ev[7].usage.is_none());
    }

    #[test]
    fn subagent_runs_point_to_their_parent() {
        let n = Normalizer::new(&format!("{DIR}/2026-05-05T05-32-46-358Z_abc/00cb901a/run-1/session.jsonl"));
        assert_eq!(n.identity(), ("abc/00cb901a/run-1".into(), Some("abc".into())));
    }

    #[test]
    fn a_fork_does_not_count_the_copied_history() {
        let say =
            |at| msg("a", at, json!({"role":"assistant","model":"m","content":[],"usage":{"input":1,"output":1}}));
        let ev = events(
            "2026-05-10T04-00-05-000Z_s2.jsonl",
            &[
                json!({"type":"session","id":"s2","timestamp":"2026-05-10T04:00:05.000Z","cwd":"/p","parentSession":"/h/x/2026-05-10T04-00-00-000Z_s1.jsonl"}),
                msg("u", "00:01", json!({"role":"user","content":"旧"})),
                say("00:02"),
                msg("v", "00:06", json!({"role":"user","content":"新"})),
                say("00:07"),
            ],
        );
        assert_eq!(ev[1].links[0].session.as_deref(), Some("s1"));
        assert!(ev[2].usage.is_none() && ev[2].turn.is_none());
        assert_eq!(ev[4].turn.as_ref().unwrap().n, Some(1));
        assert!(ev[4].usage.is_some());
    }

    #[test]
    fn a_run_started_by_an_extension_is_a_turn_too() {
        let m = json!({"role":"assistant","model":"m","content":[],"usage":{"input":1,"output":1}});
        let ev = events("2026-05-10T04-00-00-000Z_s3.jsonl", &[msg("a", "00:02", m)]);
        assert_eq!(ev[0].turn.as_ref().unwrap().id, "a");
    }
}
