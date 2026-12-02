//! 代码改动量：agent 通过编辑工具增删了多少行、多少字符。纯函数，Folder 按工具调用的成败累计（失败的不算）。
//!
//! 来源按可信度取：
//! - Claude Code 的 tool_result 行带 `toolUseResult.structuredPatch`（Edit / MultiEdit / 覆盖写的 Write 都有），
//!   是实际落盘的 diff；新建文件是 `type: create` 加 `content`，全部算新增。有它就只用它
//! - 否则看调用参数：`old_string` / `new_string` 一类去掉首尾相同的行后计差，`content` / `file_text` 一类全部算新增，
//!   `apply_patch` 的补丁按 `+` / `-` 行计。覆盖已有文件的写入看不到旧内容，只记新增
//! - Codex 的 shell / exec 里嵌着的补丁：裸的 `*** Begin Patch`（heredoc），或 `apply_patch("…")` 的 JS 字符串
//! - dsh 的 run_code 不看参数（代码里写了什么不等于执行了什么），用它逐个派发的嵌套调用（`tool/*-dispatch`）
//!
//! 字符数按 Unicode 字符计，不含换行；行数不含补丁里的上下文行。agent 用 shell 命令（sed、脚本）改的文件统计不到。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Churn {
    pub lines_added: u64,
    pub lines_removed: u64,
    pub chars_added: u64,
    pub chars_removed: u64,
}

impl Churn {
    pub fn add(&mut self, o: &Churn) {
        self.lines_added += o.lines_added;
        self.lines_removed += o.lines_removed;
        self.chars_added += o.chars_added;
        self.chars_removed += o.chars_removed;
    }

    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    fn added(&mut self, line: &str) {
        self.lines_added += 1;
        self.chars_added += line.chars().count() as u64;
    }

    fn removed(&mut self, line: &str) {
        self.lines_removed += 1;
        self.chars_removed += line.chars().count() as u64;
    }

    fn all_added(&mut self, text: &str) {
        text.lines().for_each(|l| self.added(l));
    }

    /// 旧文本换成新文本：去掉首尾相同的行，剩下的旧行算删、新行算增
    fn replaced(&mut self, old: &str, new: &str) {
        let (a, b): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
        let head = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
        let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
        a[head..a.len() - tail].iter().for_each(|l| self.removed(l));
        b[head..b.len() - tail].iter().for_each(|l| self.added(l));
    }

    /// `+` / `-` 开头的 diff 行；`***`（补丁的文件头）、`@@`、`+++` / `---` 跳过
    fn diff_line(&mut self, line: &str) {
        if line.starts_with("***") || line.starts_with("+++") || line.starts_with("---") {
            return;
        }
        if let Some(l) = line.strip_prefix('+') {
            self.added(l);
        } else if let Some(l) = line.strip_prefix('-') {
            self.removed(l);
        }
    }
}

/// Codex 的 apply_patch 补丁正文
fn patch(text: &str) -> Churn {
    let mut c = Churn::default();
    text.lines().for_each(|l| c.diff_line(l.strip_suffix('\r').unwrap_or(l)));
    c
}

/// 参数里的字符串字段
fn s<'a>(a: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| a.get(*k)?.as_str())
}

/// 参数可能是对象，也可能是 JSON 字符串（function_call 的 arguments 已经解过，dsh 的派发没解）
fn object(input: &Value) -> Option<Map<String, Value>> {
    match input {
        Value::Object(m) => Some(m.clone()),
        Value::String(t) => serde_json::from_str::<Value>(t).ok()?.as_object().cloned(),
        _ => None,
    }
}

/// 按名字认的编辑工具，看参数
fn of_edit(name: &str, input: &Value) -> Churn {
    let mut c = Churn::default();
    if name == "apply_patch" {
        // custom tool 的 input 是补丁原文；也有放在 input / patch 字段里的
        let text = match input {
            Value::String(t) if t.trim_start().starts_with("***") => Some(t.clone()),
            _ => object(input).and_then(|a| s(&a, &["input", "patch"]).map(str::to_owned)),
        };
        return text.map(|t| patch(&t)).unwrap_or_default();
    }
    let Some(a) = object(input) else { return c };
    if let Some(Value::Array(edits)) = a.get("edits") {
        for e in edits.iter().filter_map(Value::as_object) {
            c.replaced(
                s(e, &["old_string", "oldString"]).unwrap_or(""),
                s(e, &["new_string", "newString"]).unwrap_or(""),
            );
        }
        return c;
    }
    let command = s(&a, &["command"]);
    if let Some(new) = s(&a, &["new_string", "newString", "new_str"]) {
        // str_replace_editor 的 insert 只有 new_str
        c.replaced(
            s(&a, &["old_string", "oldString", "old_str"]).filter(|_| command != Some("insert")).unwrap_or(""),
            new,
        );
    } else if let Some(text) = s(&a, &["content", "file_text", "new_source", "contents"]) {
        c.all_added(text);
    }
    c
}

/// shell 命令和 Codex 的 exec 代码里嵌着的补丁
fn embedded(v: &Value, c: &mut Churn) {
    match v {
        Value::String(t) => {
            let mut rest = t.as_str();
            while let Some(i) = rest.find("*** Begin Patch") {
                let body = &rest[i..];
                let end = body.find("*** End Patch").map_or(body.len(), |e| e + "*** End Patch".len());
                // 后面紧跟换行才是补丁原文；`\n` 两个字符的是 JS 字符串，交给下面
                if body["*** Begin Patch".len()..].starts_with(['\n', '\r']) {
                    c.add(&patch(&body[..end]));
                }
                rest = &body[end..];
            }
            let mut rest = t.as_str();
            while let Some(i) = rest.find("apply_patch(") {
                rest = &rest[i + "apply_patch(".len()..];
                if let Some((text, n)) = js_string(rest.trim_start()) {
                    c.add(&patch(&text));
                    rest = &rest.trim_start()[n..];
                }
            }
        }
        Value::Array(list) => list.iter().for_each(|x| embedded(x, c)),
        Value::Object(m) => m.values().for_each(|x| embedded(x, c)),
        _ => {}
    }
}

/// 开头的 JS 字符串字面量（'…'、"…"、`…`）→ (内容, 占了几个字节)。模板里的 `${}` 不展开
fn js_string(src: &str) -> Option<(String, usize)> {
    let mut chars = src.char_indices();
    let (_, q) = chars.next().filter(|(_, q)| matches!(q, '"' | '\'' | '`'))?;
    let mut out = String::new();
    while let Some((i, ch)) = chars.next() {
        match ch {
            _ if ch == q => return Some((out, i + 1)),
            '\\' => {
                let (_, e) = chars.next()?;
                match e {
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    '0' => out.push('\0'),
                    'u' => {
                        let hex: String = if chars.clone().next().map(|(_, c)| c) == Some('{') {
                            chars.next();
                            chars.by_ref().map(|(_, c)| c).take_while(|c| *c != '}').collect()
                        } else {
                            chars.by_ref().take(4).map(|(_, c)| c).collect()
                        };
                        out.push(u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32).unwrap_or('\u{FFFD}'));
                    }
                    // 行尾的反斜杠是续行
                    '\n' => {}
                    other => out.push(other),
                }
            }
            _ => out.push(ch),
        }
    }
    None
}

/// 一次工具调用按参数算出的改动量；结果成功了才记（见 Folder）
pub fn of_call(name: &str, category: crate::event::ToolCategory, input: Option<&Value>) -> Churn {
    use crate::event::ToolCategory::{Edit, Shell};
    let Some(input) = input else { return Churn::default() };
    let name = name.to_ascii_lowercase();
    match category {
        Edit => of_edit(&name, input),
        // run_code 的代码不看，看它派发的嵌套调用
        Shell if name != "run_code" => {
            let mut c = Churn::default();
            embedded(input, &mut c);
            c
        }
        _ => Churn::default(),
    }
}

/// Claude Code 结果行上实际落盘的 diff；没有就 None，退回按参数算
pub fn of_result(ext: &Map<String, Value>) -> Option<Churn> {
    let r = ext.get("toolUseResult")?.as_object()?;
    let mut c = Churn::default();
    match r.get("structuredPatch") {
        Some(Value::Array(hunks)) if !hunks.is_empty() => {
            for line in hunks.iter().filter_map(|h| h.get("lines")?.as_array()).flatten().filter_map(Value::as_str) {
                c.diff_line(line);
            }
        }
        Some(Value::Array(_)) if r.get("type").and_then(Value::as_str) == Some("create") => {
            c.all_added(s(r, &["content"])?)
        }
        // 空补丁：内容没变
        Some(Value::Array(_)) => {}
        _ => return None,
    }
    Some(c)
}

/// dsh run_code 里派发的一次嵌套调用（`tool/ptc-dispatch` / `tool/code-dispatch`）；失败的不算
pub fn of_dispatch(ext: &Map<String, Value>) -> Option<Churn> {
    let ty = ext.get("type")?.as_str()?;
    if ty != "tool/ptc-dispatch" && ty != "tool/code-dispatch" {
        return None;
    }
    let d = ext.get("data")?.as_object()?;
    if d.get("isError").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let name = d.get("name")?.as_str()?;
    let category = crate::normalize::tools::categorize(name);
    Some(of_call(name, category, d.get("arguments")))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::event::ToolCategory::{Edit, Shell};

    fn c(la: u64, lr: u64, ca: u64, cr: u64) -> Churn {
        Churn { lines_added: la, lines_removed: lr, chars_added: ca, chars_removed: cr }
    }

    #[test]
    fn claude_edit_and_write_inputs() {
        // 只有中间一行变了：首尾相同的行不算
        let edit = json!({"file_path":"a","old_string":"x\nold\ny","new_string":"x\nnew line\ny"});
        assert_eq!(of_call("Edit", Edit, Some(&edit)), c(1, 1, 8, 3));
        let multi = json!({"edits":[{"old_string":"a","new_string":"bb"},{"old_string":"c\nd","new_string":""}]});
        assert_eq!(of_call("MultiEdit", Edit, Some(&multi)), c(1, 3, 2, 3));
        assert_eq!(of_call("Write", Edit, Some(&json!({"content":"一二\nthree\n"}))), c(2, 0, 7, 0));
        assert_eq!(
            of_call("str_replace_editor", Edit, Some(&json!({"command":"insert","new_str":"z","old_str":"q"}))),
            c(1, 0, 1, 0)
        );
    }

    #[test]
    fn claude_result_patch_wins() {
        let ext = json!({"toolUseResult":{"structuredPatch":[{"lines":[" ctx","-gone","+new one","+two"]}]}});
        assert_eq!(of_result(ext.as_object().unwrap()), Some(c(2, 1, 10, 4)));
        let create = json!({"toolUseResult":{"type":"create","content":"a\nbc","structuredPatch":[]}});
        assert_eq!(of_result(create.as_object().unwrap()), Some(c(2, 0, 3, 0)));
        // 别的工具的结果（Read、Bash）没有补丁
        assert_eq!(of_result(json!({"toolUseResult":{"stdout":"x"}}).as_object().unwrap()), None);
    }

    #[test]
    fn codex_patches() {
        let p = "*** Begin Patch\n*** Add File: a.md\n+# A\n+\n*** Update File: b.rs\n@@\n-x\n+yy\n ctx\n*** End Patch";
        assert_eq!(of_call("apply_patch", Edit, Some(&json!(p))), c(3, 1, 5, 1));
        // shell 的 heredoc
        let cmd = json!({"command":["bash","-lc",format!("apply_patch <<'EOF'\n{p}\nEOF")]});
        assert_eq!(of_call("shell", Shell, Some(&cmd)), c(3, 1, 5, 1));
        // exec 的 JS：补丁在字符串字面量里，换行是转义
        let js = format!("text(await tools.apply_patch({}))", serde_json::to_string(p).unwrap());
        assert_eq!(of_call("exec", Shell, Some(&json!(js))), c(3, 1, 5, 1));
        assert_eq!(
            of_call(
                "exec",
                Shell,
                Some(&json!(
                    "text(await tools.apply_patch(`*** Begin Patch\\n*** Add File: c\\n+\\u00e9\\n*** End Patch`))"
                ))
            ),
            c(1, 0, 1, 0)
        );
        // 普通命令
        assert_eq!(of_call("shell", Shell, Some(&json!({"command":"ls -la"}))), Churn::default());
    }

    #[test]
    fn dsh_dispatch() {
        let ext = json!({"type":"tool/ptc-dispatch","data":{"name":"str_replace_editor","arguments":"{\"command\":\"create\",\"file_text\":\"a\\nb\"}"}});
        assert_eq!(of_dispatch(ext.as_object().unwrap()), Some(c(2, 0, 2, 0)));
        let failed = json!({"type":"tool/code-dispatch","data":{"name":"str_replace_editor","isError":true,"arguments":{"command":"create","file_text":"a"}}});
        assert_eq!(of_dispatch(failed.as_object().unwrap()), None);
        // run_code 本身不看
        assert_eq!(
            of_call(
                "run_code",
                Shell,
                Some(&json!({"code":"apply_patch(\"*** Begin Patch\\n*** Add File: x\\n+a\")"}))
            ),
            Churn::default()
        );
    }
}
