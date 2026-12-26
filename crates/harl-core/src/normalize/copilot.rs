//! VS Code 的 GitHub Copilot Chat → Event。
//!
//! 文件：`<VS Code User 目录>/workspaceStorage/<hash>/chatSessions/<会话>.json|jsonl`，没开文件夹的窗口在
//! `<User 目录>/globalStorage/emptyWindowChatSessions/`。工作目录不在会话文件里，在 `<hash>/workspace.json`，
//! 那个文件一起归档，会话头从它取（`PathAgent::cwd_from`）。
//!
//! 两种格式都不是一行一事件，先由 `unfold` 还原成完整会话，再改写成一行一事件，后面和别家一样逐行归一化：
//! - `.json`：整个会话是一个对象，每次保存整份重写。
//! - `.jsonl`：第一行 `{kind:0, v}` 是当时的完整状态，后面每行改一处，`k` 是路径：
//!   1 把 `k` 设成 `v`；2 把数组 `k` 截到 `i` 项（没有 `i` 就不截）再接上 `v`；3 删掉 `k`。
//!
//! 一轮（`requests[]` 的一项）里模型调了几次、每次说了什么、调了什么工具，在 `result.metadata.toolCallRounds`，
//! 结果按调用 id 放在 `toolCallResults`。没跑完的轮次没有这些，只能看给界面用的 `response[]`：工具没有参数，只有一句说明。
//! 有 rounds 时 `response[]` 是同样内容的界面版，不进事件；renderedUserMessage 等几份大的副本也不进，原文都在 raw 层。
//!
//! 用量不映射：多数记录没有；少数新的只报一轮里最后一次请求的 prompt（不分缓存）和整轮的输出，拼不出每次请求的用量，
//! 数字原样留在轮次结束事件的 `ext`。每次模型调用的时刻也只有新的记录才有，工具什么时候返回一律不记。

use std::path::{Path, PathBuf};

use chrono::DateTime;
use serde_json::{Map, Value, json};

use super::{
    Agent, AgentKind, LineNormalizer, PathAgent, Provider, file_stem, parse_json_string, slashed, take, take_str, tools,
};
use crate::event::{Event, Kind, Prov, Role, Scope, Signal, Tool};
use crate::hash::hash;
use crate::store::Line;

const STORAGE: &str = "/workspaceStorage/";
const WORKSPACE: &str = "/workspace.json";

pub static PROVIDER: Provider = Provider {
    name: "copilot-chat",
    owns: |p| is_chat(p) || is_workspace_file(p),
    default_roots,
    new: |path| Box::new(Normalizer { path: slashed(path), session: file_stem(path).to_string(), turns: false }),
    // 换成 .jsonl 之后旧的 .json 还留着
    superseded_by: |p| p.strip_suffix(".json").map(|s| format!("{s}.jsonl")).into_iter().collect(),
    mirror_id: |_| None,
    unfold: Some(unfold),
};

fn is_chat(p: &str) -> bool {
    let Some((dir, name)) = p.rsplit_once('/') else { return false };
    (name.ends_with(".json") || name.ends_with(".jsonl"))
        && (dir.ends_with("/emptyWindowChatSessions") || dir.ends_with("/chatSessions") && dir.contains(STORAGE))
}

/// `workspaceStorage/<hash>/workspace.json`：不是会话，只为知道会话的工作目录而归档
pub fn is_workspace_file(p: &str) -> bool {
    p.strip_suffix(WORKSPACE).and_then(|d| d.rsplit_once('/')).is_some_and(|(d, _)| d.ends_with("/workspaceStorage"))
}

/// 这个会话的工作目录记在哪个文件里
pub fn workspace_file(chat: &str) -> Option<String> {
    let (dir, _) = chat.rsplit_once("/chatSessions/")?;
    Some(format!("{dir}{WORKSPACE}"))
}

/// `workspaceStorage/<hash>/` 下别的扩展存的东西，扫描时不用进去
pub fn is_unrelated_dir(p: &str) -> bool {
    p.split_once(STORAGE).and_then(|(_, rest)| rest.split_once('/')).is_some_and(|(_, d)| d != "chatSessions")
}

fn default_roots(home: &Path) -> Vec<PathBuf> {
    ["AppData/Roaming", "Library/Application Support", ".config"]
        .iter()
        .flat_map(|config| ["Code", "Code - Insiders"].map(|app| home.join(config).join(app).join("User")))
        .flat_map(|user| [user.join("workspaceStorage"), user.join("globalStorage").join("emptyWindowChatSessions")])
        .collect()
}

// ---- 原文 → 一行一事件 ----

/// 读不出来的（正写到一半）给空的，和空会话一样不进列表，写完那次 capture 会补上
fn unfold(raw: Vec<Line>) -> Vec<Line> {
    let text: Vec<u8> = raw.into_iter().flat_map(|(_, l)| l).collect();
    // 一个事件来自整份文件，不是某一行：出处记整份原文的 hash（就是快照的 blob）
    let doc = hash(&text);
    let rows = match read(&text) {
        Some(Value::Object(m)) if m.contains_key("requests") => rows(m),
        Some(Value::Object(m)) => workspace(&m).into_iter().collect(),
        _ => Vec::new(),
    };
    rows.into_iter().map(|v| (doc, v.to_string().into_bytes())).collect()
}

fn read(text: &[u8]) -> Option<Value> {
    if let Ok(v) = serde_json::from_slice::<Value>(text)
        && v.get("kind").is_none()
    {
        return Some(v);
    }
    let mut state = Value::Null;
    // 末尾可能有写到一半的一行，跳过
    for mut op in text.split(|b| *b == b'\n').filter_map(|l| serde_json::from_slice::<Value>(l).ok()) {
        let kind = op.get("kind").and_then(Value::as_u64);
        let v = op.get_mut("v").map(Value::take);
        if kind == Some(0) {
            state = v?;
        } else {
            let path = op.get("k").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let keep = op.get("i").and_then(Value::as_u64).map(|i| i as usize);
            apply(&mut state, kind, path, keep, v);
        }
    }
    Some(state)
}

/// 一处修改。路径对不上（前面有读不出来的行）就不动
fn apply(state: &mut Value, kind: Option<u64>, path: &[Value], keep: Option<usize>, v: Option<Value>) {
    fn child<'a>(at: &'a mut Value, key: &Value) -> Option<&'a mut Value> {
        match key {
            Value::String(k) => at.get_mut(k.as_str()),
            k => at.get_mut(k.as_u64()? as usize),
        }
    }
    let Some((last, parents)) = path.split_last() else { return };
    let Some(at) = parents.iter().try_fold(state, child) else { return };
    match (kind, v) {
        (Some(1), Some(v)) => match (at, last) {
            (Value::Object(m), Value::String(k)) => drop(m.insert(k.clone(), v)),
            (at, k) => {
                if let Some(slot) = child(at, k) {
                    *slot = v;
                }
            }
        },
        (Some(2), v) => {
            if let (Value::Object(m), Value::String(k)) = (&mut *at, last) {
                m.entry(k.as_str()).or_insert_with(|| json!([]));
            }
            if let Some(Value::Array(list)) = child(at, last) {
                list.truncate(keep.unwrap_or(usize::MAX));
                if let Some(Value::Array(more)) = v {
                    list.extend(more);
                }
            }
        }
        // 设成 undefined 时没有 `v`
        (Some(1 | 3), _) => match (at, last) {
            (Value::Object(m), Value::String(k)) => drop(m.remove(k)),
            (Value::Array(list), k) => {
                if let Some(i) = k.as_u64().map(|i| i as usize).filter(|i| *i < list.len()) {
                    list.remove(i);
                }
            }
            _ => {}
        },
        _ => {}
    }
}

/// 工作目录：`{"folder": "file:///e%3A/code/harl"}`，远程的是 `vscode-remote://wsl%2Bubuntu/home/me/x`。
/// 多目录的 workspace 没有单一的目录，不认
fn workspace(m: &Map<String, Value>) -> Option<Value> {
    let (_, rest) = m.get("folder")?.as_str()?.split_once("://")?;
    let path = percent_decode(&rest[rest.find('/')?..]);
    let b = path.as_bytes();
    // `/e:/code` → `E:/code`
    let cwd = if b.len() > 2 && b[1].is_ascii_alphabetic() && b[2] == b':' {
        format!("{}{}", path[1..2].to_ascii_uppercase(), &path[2..])
    } else {
        path
    };
    Some(json!({ "type": "workspace", "cwd": cwd }))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        let hex = (b[i] == b'%').then(|| s.get(i + 1..i + 3)).flatten().and_then(|h| u8::from_str_radix(h, 16).ok());
        out.push(hex.unwrap_or(b[i]));
        i += if hex.is_some() { 3 } else { 1 };
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn rows(mut session: Map<String, Value>) -> Vec<Value> {
    let Some(Value::Array(requests)) = session.remove("requests") else { return Vec::new() };
    session.insert("type".into(), "session".into());
    let mut out = vec![Value::Object(session)];
    for (i, r) in requests.into_iter().enumerate() {
        if let Value::Object(r) = r {
            turn(r, i, &mut out);
        }
    }
    out
}

fn millis(v: Option<Value>) -> Option<i64> {
    v?.as_i64().filter(|t| *t > 0)
}

/// 一轮改写成几行。`t` 是毫秒时间戳，`step` 是这一轮里第几次模型调用
fn turn(mut r: Map<String, Value>, i: usize, out: &mut Vec<Value>) {
    let id = take_str(&mut r, "requestId").unwrap_or_else(|| format!("turn-{i}"));
    let start = millis(r.remove("timestamp"));
    let mut result = take::<Map<String, Value>>(&mut r, "result").unwrap_or_default();
    let mut meta = take::<Map<String, Value>>(&mut result, "metadata").unwrap_or_default();
    let elapsed = result.get("timings").and_then(|t| t.get("totalElapsed")).and_then(Value::as_u64);
    let end = start.zip(elapsed).map(|(s, e)| s + e as i64);
    let rounds: Vec<Value> = take(&mut meta, "toolCallRounds").unwrap_or_default();
    let mut results: Map<String, Value> = take(&mut meta, "toolCallResults").unwrap_or_default();
    let model = r.get("modelId").and_then(Value::as_str).and_then(model_name);
    let resolved = meta.get("resolvedModel").and_then(Value::as_str);

    let mut push = |ty: &str, t: Option<i64>, step: Option<usize>, model: Option<&str>, mut v: Value| {
        v["type"] = ty.into();
        v["turn"] = json!({ "id": id, "n": i + 1 });
        for (k, x) in [("t", json!(t)), ("step", json!(step)), ("model", json!(model))] {
            if !x.is_null() {
                v[k] = x;
            }
        }
        out.push(v);
    };
    let keep = |from: &mut Map<String, Value>, keys: &[&str]| -> Value {
        Value::Object(keys.iter().filter_map(|k| Some((k.to_string(), from.remove(*k)?))).collect())
    };

    let mut user = keep(&mut r, &["slashCommand", "variableData", "confirmation", "isSystemInitiated"]);
    user["text"] = r.get("message").and_then(|m| m.get("text")).cloned().unwrap_or_default();
    push("user", start, None, None, user);

    let last = rounds.len().saturating_sub(1);
    for (n, round) in rounds.iter().enumerate() {
        let calls = round.get("toolCalls").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        // 老记录没有每次调用的时刻；最后一次没调工具的，说完这轮就结束了
        let t = millis(round.get("timestamp").cloned()).or(end.filter(|_| n == last && calls.is_empty()));
        let named = round.get("modelId").and_then(Value::as_str).and_then(model_name);
        let model = named.or_else(|| model.clone()).or_else(|| resolved.and_then(model_name));
        let model = model.as_deref();
        let thinking = round.get("thinking").and_then(|t| t.get("text")).map(texts).unwrap_or_default();
        let text = round.get("response").and_then(Value::as_str).unwrap_or_default();
        if calls.is_empty() || !text.is_empty() || !thinking.is_empty() {
            push("assistant", t, Some(n + 1), model, json!({ "text": text, "reasoning": thinking }));
        }
        for c in calls {
            let call = c.get("id").and_then(Value::as_str).unwrap_or_default();
            let args = c.get("arguments").cloned().map(parse_json_string);
            push("call", t, Some(n + 1), model, json!({ "id": call, "name": c.get("name"), "input": args }));
        }
        for c in calls {
            let call = c.get("id").and_then(Value::as_str).unwrap_or_default();
            if let Some(res) = results.remove(call) {
                let output = texts(res.get("content").unwrap_or(&Value::Null));
                // 结果里没有成败，插件把工具抛的错写成固定开头的文字
                let failed =
                    ["ERROR while calling tool:", "ERROR: Your input to the tool", "ERROR: The user cancelled"];
                let status = if failed.iter().any(|p| output.starts_with(p)) { "error" } else { "ok" };
                push(
                    "result",
                    None,
                    Some(n + 1),
                    None,
                    json!({ "id": call, "name": c.get("name"), "output": output, "status": status }),
                );
            }
        }
    }
    if rounds.is_empty() {
        let model = model.or_else(|| resolved.and_then(model_name));
        let mut parts: Vec<Value> = Vec::new();
        for p in take::<Vec<Value>>(&mut r, "response").unwrap_or_default() {
            shown(p, &mut parts);
        }
        let only_text = parts.len() == 1;
        for mut p in parts {
            match p.get("name") {
                None => push("assistant", end.filter(|_| only_text), Some(1), model.as_deref(), p),
                Some(name) => {
                    let done = json!({ "id": p["id"], "name": name, "output": p["output"].take() });
                    let complete = p["complete"].take() == true;
                    push(
                        "call",
                        None,
                        Some(1),
                        model.as_deref(),
                        json!({ "id": p["id"], "name": done["name"], "input": p["input"].take() }),
                    );
                    if complete {
                        push("result", None, Some(1), None, done);
                    }
                }
            }
        }
    }

    let mut done = keep(&mut result, &["details", "errorDetails"]);
    let of_request = ["editedFileEvents", "promptTokens", "completionTokens", "copilotCredits", "isCanceled"];
    for (from, keys) in
        [(&mut meta, &["promptTokens", "outputTokens", "maxToolCallsExceeded"][..]), (&mut r, &of_request)]
    {
        if let (Value::Object(into), Value::Object(more)) = (&mut done, keep(from, keys)) {
            // 两处都报 promptTokens 时是同一个数
            into.extend(more);
        }
    }
    done["elapsed"] = json!(elapsed);
    push("end", end, None, None, done);
}

/// `copilot/gpt-5.5`、`github.copilot-chat/claude-sonnet-4` → 模型名。`auto` 是让 Copilot 挑，不是模型。
/// Copilot 把 Claude 的版本写成点，换成 API（和 Claude Code）的写法，同一个模型才算一个
fn model_name(id: &str) -> Option<String> {
    let name = id.rsplit('/').next().filter(|n| !n.is_empty() && *n != "auto")?;
    Some(if name.starts_with("claude-") { name.replace('.', "-") } else { name.to_string() })
}

/// 里面全部文字按顺序接起来：字符串、字符串数组、工具结果的 parts、prompt-tsx 的节点树
fn texts(v: &Value) -> String {
    fn walk(v: &Value, out: &mut String) {
        match v {
            Value::String(s) => out.push_str(s),
            Value::Array(list) => list.iter().for_each(|x| walk(x, out)),
            Value::Object(m) => {
                if let Some(Value::String(s)) = m.get("text") {
                    if m.get("lineBreakBefore") == Some(&Value::Bool(true)) && !out.is_empty() && !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str(s);
                }
                for k in ["value", "node", "children"] {
                    if let Some(x) = m.get(k) {
                        walk(x, out);
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = String::new();
    walk(v, &mut out);
    out
}

/// `response[]` 的一项：文字接在前一段后面，工具单独一项（带 `name`），别的（进度、编辑、撤销点……）不要
fn shown(mut p: Value, out: &mut Vec<Value>) {
    let kind = p.get("kind").and_then(Value::as_str).map(str::to_string);
    let (key, text) = match kind.as_deref() {
        None | Some("markdownVuln") => ("text", texts(p.get("content").or(p.get("value")).unwrap_or(&Value::Null))),
        Some("thinking") => ("reasoning", texts(p.get("value").unwrap_or(&Value::Null))),
        Some("inlineReference") => {
            let r = &p["inlineReference"];
            let path = [&r["path"], &r["uri"]["path"]].into_iter().find_map(Value::as_str);
            let file = path.and_then(|p| p.rsplit('/').next());
            let name = [&p["name"], &r["name"]].into_iter().find_map(Value::as_str).or(file).unwrap_or_default();
            ("text", format!("`{name}`"))
        }
        Some("toolInvocationSerialized") => {
            let command = &p["toolSpecificData"]["commandLine"];
            let command = [&command["original"], &p["toolSpecificData"]["command"]].into_iter().find(|c| c.is_string());
            let input = command.map(|c| json!({ "command": c }));
            let said = [&p["pastTenseMessage"], &p["invocationMessage"]].map(texts).into_iter().find(|t| !t.is_empty());
            // 早期的记录没写是哪个工具；带着命令的是终端
            let unnamed = if input.is_some() { "run_in_terminal" } else { "unknown" };
            let name = tool_name(p.get("toolId").and_then(Value::as_str).unwrap_or(unnamed));
            let (id, complete) = (p["toolCallId"].take(), p["isComplete"].take());
            out.push(json!({ "id": id, "name": name, "input": input, "output": said, "complete": complete }));
            return;
        }
        _ => return,
    };
    if text.is_empty() {
        return;
    }
    match out.last_mut().filter(|p| p.get("name").is_none()) {
        Some(prev) => match &mut prev[key] {
            Value::String(s) => s.push_str(&text),
            slot => *slot = text.into(),
        },
        None => out.push(json!({ key: text })),
    }
}

/// VS Code 里工具的 id（`copilot_readFile`）→ 模型看到的名字（`read_file`）
fn tool_name(id: &str) -> String {
    let Some(name) = id.strip_prefix("copilot_") else { return id.to_string() };
    match name {
        "replaceString" => return "replace_string_in_file".into(),
        "multiReplaceString" => return "multi_replace_string_in_file".into(),
        "findTextInFiles" => return "grep_search".into(),
        "findFiles" => return "file_search".into(),
        "insertEdit" => return "insert_edit_into_file".into(),
        "searchCodebase" => return "semantic_search".into(),
        "listDirectory" => return "list_dir".into(),
        "fetchWebPage" => return "fetch_webpage".into(),
        _ => {}
    }
    name.chars().fold(String::new(), |mut out, c| {
        if c.is_ascii_uppercase() {
            out.push('_');
        }
        out.push(c.to_ascii_lowercase());
        out
    })
}

// ---- 一行 → 事件 ----

struct Normalizer {
    path: String,
    session: String,
    /// 见过一轮没有
    turns: bool,
}

impl LineNormalizer for Normalizer {
    fn identity(&self) -> (String, Option<String>) {
        (self.session.clone(), None)
    }

    /// 每开一次聊天面板就有一个会话文件，没说过话的不算会话
    fn agent(&self) -> Agent {
        Agent { kind: if self.turns { AgentKind::Main } else { AgentKind::Empty }, ..Default::default() }
    }

    fn path_agent(&self) -> PathAgent {
        PathAgent { cwd_from: workspace_file(&self.path), ..Default::default() }
    }

    fn line(&mut self, seq: u32, mut obj: Map<String, Value>, prov: Prov) -> Event {
        let ty = take_str(&mut obj, "type").unwrap_or_default();
        let turn = take::<Map<String, Value>>(&mut obj, "turn");
        let turn = turn.and_then(|mut m| Some(Scope { id: take(&mut m, "id")?, n: take(&mut m, "n") }));
        let step = turn.as_ref().zip(take::<u32>(&mut obj, "step"));
        let mut ev = Event {
            provider: PROVIDER.name,
            session: self.session.clone(),
            seq,
            ts: take(&mut obj, "t").and_then(DateTime::from_timestamp_millis),
            step: step.map(|(t, n)| Scope { id: format!("{}/{n}", t.id), n: Some(n) }),
            turn,
            model: take_str(&mut obj, "model"),
            prov,
            ..Default::default()
        };
        let text = |obj: &mut Map<String, Value>, key: &str| take_str(obj, key).filter(|t| !t.is_empty());
        match ty.as_str() {
            "user" => {
                self.turns = true;
                (ev.kind, ev.role) = (Kind::TurnStarted, Some(Role::User));
                ev.text = text(&mut obj, "text");
            }
            "assistant" => {
                (ev.kind, ev.role) = (Kind::Message, Some(Role::Assistant));
                ev.text = text(&mut obj, "text");
                ev.reasoning = text(&mut obj, "reasoning");
            }
            "call" | "result" => {
                let call = ty == "call";
                ev.kind = if call { Kind::ToolCall } else { Kind::ToolResult };
                ev.role = Some(if call { Role::Assistant } else { Role::Tool });
                let mut get = |k: &str| obj.remove(k).filter(|v| !v.is_null());
                let mut id = |k: &str| get(k).and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
                let tool = tools::call(id("id"), id("name"), None);
                let status = get("status").and_then(|v| v.as_str().map(str::to_string));
                ev.tool = Some(Tool { input: get("input"), output: get("output"), status, ..tool });
            }
            "end" => {
                ev.kind = Kind::TurnCompleted;
                ev.duration_ms = take(&mut obj, "elapsed");
                // 用户按了停止
                if take(&mut obj, "isCanceled") == Some(true) {
                    ev.signal = Some(Signal::Interrupt);
                }
                obj.retain(|_, v| !v.is_null());
            }
            _ => {}
        }
        ev.ext = obj;
        ev
    }
}

#[cfg(test)]
mod tests {
    use super::super::{live, run};
    use super::*;

    const DIR: &str = "/h/.config/Code/User/workspaceStorage/ab12/chatSessions";

    fn events(file: &str, text: &str) -> Vec<Event> {
        run(&PROVIDER, &format!("{DIR}/{file}"), &text.lines().collect::<Vec<_>>())
    }

    /// 一轮：读文件、再回答
    fn request() -> Value {
        json!({
            "requestId": "request_1", "timestamp": 1_750_000_000_000i64, "modelId": "copilot/claude-opus-4.8",
            "message": { "text": "what is in a.txt" }, "isCanceled": false,
            "response": [{ "value": "Reading" }, { "kind": "textEditGroup", "edits": [] }],
            "result": { "timings": { "totalElapsed": 9000 }, "metadata": {
                "promptTokens": 900, "outputTokens": 7,
                "toolCallRounds": [
                    { "response": "Reading", "toolCalls": [
                        { "id": "c1", "name": "read_file", "arguments": "{\"filePath\":\"/p/a.txt\"}" },
                        { "id": "c2", "name": "read_file", "arguments": "{\"filePath\":\"/p/b.txt\"}" }] },
                    { "response": "It says hi", "toolCalls": [], "thinking": { "text": ["short", " file"] } }],
                "toolCallResults": {
                    "c1": { "content": [{ "$mid": 22, "value": { "node": { "type": 1, "children": [
                        { "type": 2, "text": "hi", "lineBreakBefore": false },
                        { "type": 2, "text": "there", "lineBreakBefore": true }] } } }] },
                    "c2": { "content": [{ "$mid": 21, "value": "ERROR while calling tool: no such file" }] } } } }
        })
    }

    fn session(requests: Value) -> Value {
        json!({ "version": 3, "sessionId": "s", "creationDate": 1_749_999_999_000i64, "requests": requests })
    }

    #[test]
    fn a_whole_json_document_becomes_one_event_per_line() {
        let text = serde_json::to_string_pretty(&session(json!([request()]))).unwrap();
        let ev = events("s.json", &text);
        use Kind::*;
        let kinds: Vec<Kind> = ev.iter().map(|e| e.kind).collect();
        assert_eq!(
            kinds,
            [Meta, TurnStarted, Message, ToolCall, ToolCall, ToolResult, ToolResult, Message, TurnCompleted]
        );
        assert!(ev.iter().enumerate().all(|(i, e)| e.seq == i as u32 && e.session == "s"));
        assert_eq!(ev[1].text.as_deref(), Some("what is in a.txt"));
        assert_eq!(ev[3].tool.as_ref().unwrap().input, Some(json!({ "filePath": "/p/a.txt" })));
        let (ok, bad) = (ev[5].tool.as_ref().unwrap(), ev[6].tool.as_ref().unwrap());
        assert_eq!((ok.output.as_ref().unwrap(), ok.failed()), (&json!("hi\nthere"), false));
        assert!(bad.failed());
        assert_eq!((ev[7].text.as_deref(), ev[7].reasoning.as_deref()), (Some("It says hi"), Some("short file")));
        assert_eq!(ev[7].model.as_deref(), Some("claude-opus-4-8"));
        assert_ne!(ev[2].step, ev[7].step);
        // 出处是整份原文
        assert_eq!(ev[1].prov.chunk, crate::hash::hex(&hash(format!("{text}\n").as_bytes())));
    }

    #[test]
    fn times_and_usage_that_were_not_recorded_stay_unknown() {
        let ev = events("s.json", &session(json!([request()])).to_string());
        assert!(ev[2].ts.is_none() && ev[5].ts.is_none());
        assert_eq!(ev[7].ts, ev[8].ts);
        assert_eq!(ev[8].duration_ms, Some(9000));
        // 只有最后一次请求的 prompt，拼不出用量：不映射，数字留在 ext
        assert!(ev.iter().all(|e| e.usage.is_none()));
        assert_eq!(ev[8].ext["promptTokens"], 900);
        let s = crate::stats::session_stats(&ev);
        assert_eq!((s.turns, s.steps, s.tool_calls, s.tool_failures, s.wall_ms), (1, 2, 2, 1, 9000));
        // 工具什么时候返回不知道，第二步从哪开始也就不知道：不拿整轮的时长充数
        let m = &s.by_model["claude-opus-4-8"];
        assert_eq!((s.tokens.total(), s.model_ms, m.untimed, s.by_tool["read_file"].untimed), (0, 0, 2, 2));
    }

    #[test]
    fn a_turn_without_model_id_has_no_model() {
        for id in [Value::Null, json!("copilot/auto")] {
            let mut r = request();
            r["modelId"] = id;
            let ev = events("s.json", &session(json!([r])).to_string());
            assert!(ev.iter().all(|e| e.model.is_none()));
        }
    }

    #[test]
    fn an_edit_log_is_replayed() {
        let mut r = request();
        let result = r["result"].take();
        let log = [
            json!({ "kind": 0, "v": session(json!([])) }),
            json!({ "kind": 2, "k": ["requests"], "v": [r] }),
            // 截到第一项再接
            json!({ "kind": 2, "k": ["requests", 0, "response"], "i": 1, "v": [{ "value": " a.txt" }] }),
            json!({ "kind": 1, "k": ["requests", 0, "modelId"], "v": "copilot/gpt-5" }),
            json!({ "kind": 1, "k": ["customTitle"], "v": "x" }),
            json!({ "kind": 3, "k": ["customTitle"] }),
            json!({ "kind": 1, "k": ["requests", 7, "result"], "v": {} }),
        ];
        let mut text = log.map(|l| l.to_string()).join("\n");
        let ev = events("s.jsonl", &text);
        assert_eq!(ev.len(), 4);
        // 没跑完：没有 rounds，看界面上显示了什么
        assert_eq!(ev[2].text.as_deref(), Some("Reading a.txt"));
        assert_eq!(ev[2].model.as_deref(), Some("gpt-5"));
        assert!(!ev[0].ext.contains_key("customTitle"));

        text += &format!(
            "\n{}\n{{\"kind\":1,\"k\":[\"requ",
            json!({ "kind": 1, "k": ["requests", 0, "result"], "v": result })
        );
        assert_eq!(events("s.jsonl", &text).len(), 9);
    }

    #[test]
    fn a_cancelled_turn_shows_the_tools_it_ran() {
        let r = json!({
            "requestId": "r", "timestamp": -1, "message": { "text": "go" }, "isCanceled": true,
            "response": [
                { "value": "Look at " }, { "kind": "inlineReference", "inlineReference": { "path": "/p/a.rs" } },
                { "kind": "toolInvocationSerialized", "toolId": "copilot_findTextInFiles", "toolCallId": "1",
                  "isComplete": true, "pastTenseMessage": { "value": "Searched text" } },
                { "kind": "toolInvocationSerialized", "toolId": "copilot_runInTerminal", "toolCallId": "2",
                  "isComplete": false, "invocationMessage": "Running",
                  "toolSpecificData": { "kind": "terminal", "command": "cargo test" } }]
        });
        let ev = events("s.json", &session(json!([r])).to_string());
        assert_eq!(ev[2].text.as_deref(), Some("Look at `a.rs`"));
        let tool = |i: usize| ev[i].tool.as_ref().unwrap();
        assert_eq!((tool(3).name.as_str(), tool(4).output.as_ref()), ("grep_search", Some(&json!("Searched text"))));
        assert_eq!(
            (tool(5).name.as_str(), tool(5).input.as_ref()),
            ("run_in_terminal", Some(&json!({ "command": "cargo test" })))
        );
        assert_eq!((ev[6].kind, ev[6].signal), (Kind::TurnCompleted, Some(Signal::Interrupt)));
        assert!(ev[1].ts.is_none());
    }

    #[test]
    fn a_session_nobody_talked_in_is_empty() {
        let mut n = PROVIDER.normalizer(&format!("{DIR}/s.json"));
        assert_eq!(n.agent().kind, AgentKind::Empty);
        n.line(0, session(json!([])).as_object().unwrap().clone(), Prov::default());
        assert_eq!(n.agent().kind, AgentKind::Empty);
        assert_eq!(events("s.json", &session(json!([])).to_string()).len(), 1);
        assert!(events("s.json", "{\"version\": 3, \"requ").is_empty());
    }

    #[test]
    fn the_folder_comes_from_the_workspace_file() {
        let chat = format!("{DIR}/s.json");
        let file = PROVIDER.normalizer(&chat).path_agent().cwd_from.unwrap();
        assert_eq!(file, "/h/.config/Code/User/workspaceStorage/ab12/workspace.json");
        assert!(is_workspace_file(&file) && (PROVIDER.owns)(&file));
        let cwd = |uri: &str| {
            let ev = run(&PROVIDER, &file, &[&json!({ "folder": uri }).to_string()]);
            ev.first().map(|e| e.ext["cwd"].as_str().unwrap().to_string())
        };
        assert_eq!(cwd("file:///e%3A/code/my%20app").as_deref(), Some("E:/code/my app"));
        assert_eq!(cwd("vscode-remote://wsl%2Bubuntu/home/me/%E9%A1%B9").as_deref(), Some("/home/me/项"));
        assert!(run(&PROVIDER, &file, &["{\"workspace\":\"file:///p/a.code-workspace\"}"]).is_empty());
    }

    #[test]
    fn only_chat_files_are_ours() {
        let owns = PROVIDER.owns;
        assert!(owns(&format!("{DIR}/s.jsonl")));
        assert!(owns("/h/.config/Code/User/globalStorage/emptyWindowChatSessions/s.json"));
        assert!(!owns("/h/.config/Code/User/workspaceStorage/ab12/chatEditingSessions/s/state.json"));
        assert!(!owns("/p/chatSessions/s.json"));
        assert!(!owns("/p/workspace.json"));
        assert!(is_unrelated_dir("/u/workspaceStorage/ab12/chatEditingSessions"));
        assert!(!is_unrelated_dir("/u/workspaceStorage/ab12/chatSessions"));
        assert!(!is_unrelated_dir("/u/workspaceStorage/ab12"));
    }

    #[test]
    fn the_old_json_gives_way_to_the_jsonl() {
        let rec = |f: &str| -> crate::store::Record {
            serde_json::from_value(json!({
                "v": 3, "provider": PROVIDER.name, "machine": "m", "source": format!("{DIR}/{f}"), "tree": f, "blob": "",
                "size": 0, "lines": 0, "mtime": "2026-01-01T00:00:00Z", "captured_at": "2026-01-01T00:00:00Z"
            }))
            .unwrap()
        };
        let kept = live([rec("a.json"), rec("a.jsonl"), rec("b.json")]);
        assert_eq!(kept.iter().map(|r| r.tree.as_str()).collect::<Vec<_>>(), ["a.jsonl", "b.json"]);
    }
}
