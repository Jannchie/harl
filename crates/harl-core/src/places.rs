//! 一次工具调用动了哪些地方：从参数里取路径，Folder 按 turn 累计（`TurnStat::places`），harl cloud 按它把 turn 归到项目。
//! 纯函数，不碰文件：路径属于哪个仓库由用的人去认。只留在本机，不进上传内容。
//!
//! - 编辑工具（含嵌在 shell / exec 里的 apply_patch 补丁）的文件算 `edits`
//! - 读、搜索的路径，shell 命令提到的绝对路径和它所在的目录算 `touches`：命令里写没写文件看不出来
//! - 一次调用里同一处只记一次：已经有上层目录的不再记（`cd /p && cat /p/a /p/b` 是一处）
//!
//! 相对路径接在当时的工作目录后面；命令里的相对路径不解析，算在工作目录头上。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::event::ToolCategory::{self, Edit, Read, Search, Shell};
use crate::normalize::{slashed, tools};

/// 一个地方在一个 turn 里被动了几次
#[derive(Serialize, Deserialize, Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Touch {
    #[serde(default, skip_serializing_if = "is_zero")]
    pub edits: u32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub touches: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// 路径（`/` 分隔的绝对路径）→ 次数。文件记的是它所在的目录；命令里的路径分不清是文件还是目录，原样记
pub type Places = BTreeMap<String, Touch>;

/// 一条命令最多记这么多处：列一大串路径的命令说明不了在哪干活
const MAX_PER_CALL: usize = 8;

/// 把一次工具调用动到的地方记进 `into`。`cwd` 是调用时的工作目录
pub fn record_call(into: &mut Places, name: &str, category: ToolCategory, input: Option<&Value>, cwd: Option<&str>) {
    let Some(input) = input else { return };
    // 参数可能是没解开的 JSON 字符串
    let parsed = input.as_str().and_then(|t| serde_json::from_str::<Value>(t).ok()).filter(Value::is_object);
    let input = parsed.as_ref().unwrap_or(input);
    // run_code 的代码不看，看它派发的嵌套调用
    if name.eq_ignore_ascii_case("run_code") || !matches!(category, Edit | Read | Search | Shell) {
        return;
    }
    let arg = |keys: &[&str]| keys.iter().find_map(|k| input.get(k)?.as_str()).filter(|s| !s.is_empty());
    if matches!(category, Edit | Shell) {
        let mut files = Vec::new();
        patched_files(input, &mut files);
        if !files.is_empty() {
            let base = arg(&["workdir"]).and_then(|w| absolute(w, cwd)).or(cwd.map(slashed));
            let dirs = files.iter().filter_map(|f| Some(parent(&absolute(f, base.as_deref())?)));
            distinct(dirs.collect()).into_iter().for_each(|d| into.entry(d).or_default().edits += 1);
            return;
        }
    }
    if category == Shell {
        let base = arg(&["workdir", "cwd"]).and_then(|w| absolute(w, cwd)).or(cwd.map(slashed));
        let mut found = Found { windows: base.as_deref().is_some_and(has_drive), ..Default::default() };
        // workdir 已经在 base 里了
        match input {
            Value::Object(m) => m.iter().filter(|(k, _)| *k != "workdir").for_each(|(_, v)| found.scan_value(v)),
            v => found.scan_value(v),
        }
        let mut all = found.paths;
        // 命令自己换了目录，原来的目录就不算
        if !found.moved {
            all.extend(base);
        }
        distinct(all).into_iter().take(MAX_PER_CALL).for_each(|p| into.entry(p).or_default().touches += 1);
        return;
    }
    let file = arg(&["file_path", "notebook_path", "filePath", "target_file", "path"]);
    // str_replace_editor 的 view 是读
    let edit = category == Edit && arg(&["command"]) != Some("view");
    let place = match file {
        Some(f) => absolute(f, cwd).map(|f| if category == Search { f } else { parent(&f) }),
        // 不带路径的搜索搜的是工作目录
        None if category == Search => cwd.map(slashed),
        None => None,
    };
    if let Some(p) = place {
        let t = into.entry(p).or_default();
        *(if edit { &mut t.edits } else { &mut t.touches }) += 1;
    }
}

/// dsh run_code 里派发的一次嵌套调用（见 `churn::of_dispatch`）
pub fn record_dispatch(into: &mut Places, ext: &Map<String, Value>, cwd: Option<&str>) {
    let ty = ext.get("type").and_then(Value::as_str);
    if !matches!(ty, Some("tool/ptc-dispatch" | "tool/code-dispatch")) {
        return;
    }
    let Some(d) = ext.get("data") else { return };
    if let Some(name) = d.get("name").and_then(Value::as_str) {
        record_call(into, name, tools::categorize(name), d.get("arguments"), cwd);
    }
}

fn has_drive(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// 接在 `cwd` 后面的绝对路径，`.` 和 `..` 按字面去掉。`~` 开头的不知道是谁的家目录，不认
fn absolute(p: &str, cwd: Option<&str>) -> Option<String> {
    let p = slashed(p.trim());
    let cwd = cwd.map(slashed);
    if p.starts_with('~') {
        return None;
    }
    let full = if has_drive(&p) {
        p
    } else if p.starts_with('/') {
        match cwd.as_deref().is_some_and(has_drive).then(|| msys(&p)).flatten() {
            Some(win) => win,
            None => p,
        }
    } else {
        format!("{}/{p}", cwd?)
    };
    let mut out: Vec<&str> = Vec::new();
    for seg in full.split('/') {
        match seg {
            "." => {}
            // 开头的（POSIX 的空段、盘符）去不掉
            ".." if out.len() > 1 => drop(out.pop()),
            ".." => {}
            "" if !out.is_empty() => {}
            s => out.push(s),
        }
    }
    let joined = out.join("/");
    // `/` 自己、`C:`
    Some(if out.len() == 1 { joined + "/" } else { joined })
}

/// Git Bash 的 `/e/code` → `E:/code`
fn msys(p: &str) -> Option<String> {
    let b = p.as_bytes();
    let drive = b.len() >= 2 && b[1].is_ascii_alphabetic() && (b.len() == 2 || b[2] == b'/');
    drive.then(|| format!("{}:{}", p[1..2].to_ascii_uppercase(), if b.len() == 2 { "/" } else { &p[2..] }))
}

fn parent(p: &str) -> String {
    match p.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) if i == 2 && has_drive(p) => p[..3].into(),
        Some(i) => p[..i].into(),
    }
}

/// 去重，再去掉已经有上层目录的
fn distinct(mut paths: Vec<String>) -> Vec<String> {
    paths.sort_unstable();
    paths.dedup();
    let mut out: Vec<String> = Vec::new();
    for p in paths {
        let under = |d: &String| p.strip_prefix(d.trim_end_matches('/')).is_some_and(|r| r.starts_with('/'));
        if !out.iter().any(under) {
            out.push(p);
        }
    }
    out
}

/// apply_patch 补丁的文件头。补丁可能是原文，也可能在 JS 字符串里（换行是 `\n` 两个字符）
fn patched_files(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(t) if t.contains("*** Begin Patch") => {
            for head in ["*** Add File: ", "*** Update File: ", "*** Delete File: "] {
                for (i, _) in t.match_indices(head) {
                    let rest = &t[i + head.len()..];
                    let end = [rest.find(['\n', '\r']), rest.find("\\n")].into_iter().flatten().min();
                    out.push(rest[..end.unwrap_or(rest.len())].replace("\\\\", "\\"));
                }
            }
        }
        Value::Array(list) => list.iter().for_each(|x| patched_files(x, out)),
        Value::Object(m) => m.values().for_each(|x| patched_files(x, out)),
        _ => {}
    }
}

/// 从命令文本里找出来的绝对路径
#[derive(Default)]
struct Found {
    /// 会话在 Windows 上：只认盘符路径和 Git Bash 的 `/e/…`，别的 `/…` 多半是 sed、grep 的式子
    windows: bool,
    paths: Vec<String>,
    /// 有一处是 `cd` / `git -C` 的目标
    moved: bool,
}

impl Found {
    fn scan_value(&mut self, v: &Value) {
        match v {
            Value::String(t) => self.scan(t),
            Value::Array(list) => list.iter().for_each(|x| self.scan_value(x)),
            Value::Object(m) => m.values().for_each(|x| self.scan_value(x)),
            _ => {}
        }
    }

    fn scan(&mut self, text: &str) {
        let b = text.as_bytes();
        let sep = |i: usize| matches!(b.get(i), Some(b'/' | b'\\'));
        let mut i = 0;
        while i < b.len() {
            // 路径前面得是边界：`https://` 里的 `s:/`、`a/b` 里的 `/b` 都不是
            let boundary =
                i == 0 || matches!(b[i - 1], b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b'`' | b'=' | b'(' | b';');
            let drive = b[i].is_ascii_alphabetic() && b.get(i + 1) == Some(&b':') && sep(i + 2);
            let posix =
                b[i] == b'/' && b.get(i + 1).is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_'));
            if !boundary || !(drive || posix) {
                i += 1;
                continue;
            }
            let from = if drive { i + 2 } else { i };
            let stop = |c: char| c.is_whitespace() || c.is_control() || "\"'`;|&<>(){}[]$*?,:=".contains(c);
            let end = text[from..].find(stop).map_or(b.len(), |n| from + n);
            let raw = &text[i..end];
            let path = if posix && self.windows { msys(raw) } else { Some(raw.to_string()) };
            // 单独一段的 `/x` 不像工作的地方
            if let Some(p) =
                path.and_then(|p| absolute(&p, None)).filter(|p| p.matches('/').count() > 1 || has_drive(p))
            {
                self.moved |= changes_dir(&text[..i]);
                self.paths.push(p);
            }
            i = end.max(i + 1);
        }
    }
}

/// 路径前面紧挨着的词是不是换目录的
fn changes_dir(before: &str) -> bool {
    let mut words = before.trim_end_matches(['"', '\'']).split_whitespace().rev();
    let last = words.next().unwrap_or("");
    let last = if last.eq_ignore_ascii_case("-path") || last.eq_ignore_ascii_case("-literalpath") {
        words.next().unwrap_or("")
    } else {
        last
    };
    last == "-C"
        || ["cd", "pushd", "set-location", "push-location", "sl"]
            .iter()
            .any(|w| last.trim_start_matches(['(', ';', '&']).eq_ignore_ascii_case(w))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// (路径, edits, touches)
    fn call(name: &str, input: Value, cwd: Option<&str>) -> Vec<(String, u32, u32)> {
        let mut p = Places::new();
        record_call(&mut p, name, tools::categorize(name), Some(&input), cwd);
        p.into_iter().map(|(k, t)| (k, t.edits, t.touches)).collect()
    }

    fn one(p: &str, edits: u32, touches: u32) -> Vec<(String, u32, u32)> {
        vec![(p.into(), edits, touches)]
    }

    #[test]
    fn file_tools() {
        let home = Some(r"C:\Users\me");
        assert_eq!(call("Edit", json!({"file_path": r"E:\code\a\src\x.rs"}), home), one("E:/code/a/src", 1, 0));
        assert_eq!(call("Read", json!({"file_path": "/e/code/a/x.rs"}), home), one("E:/code/a", 0, 1));
        assert_eq!(call("Read", json!({"file_path": "/srv/a/x.rs"}), Some("/srv")), one("/srv/a", 0, 1));
        // 相对路径接在工作目录后面；pfh 的参数名是 path
        assert_eq!(call("read", json!({"path": "../b/x.rs"}), Some("/srv/a")), one("/srv/b", 0, 1));
        assert_eq!(call("read", json!({"path": "x.rs"}), None), []);
        // 搜索的路径本身就是目录；没写就是工作目录
        assert_eq!(call("Grep", json!({"pattern": "x", "path": "/srv/a/src"}), None), one("/srv/a/src", 0, 1));
        assert_eq!(call("Glob", json!({"pattern": "*.rs"}), Some("/srv/a")), one("/srv/a", 0, 1));
        assert_eq!(
            call("str_replace_editor", json!({"command": "view", "path": "/srv/a/x"}), None),
            one("/srv/a", 0, 1)
        );
        // 别的工具不看：提示词里提到的路径不算动过
        assert_eq!(call("Agent", json!({"prompt": "look at /srv/a/x"}), Some("/srv")), []);
    }

    #[test]
    fn shell_commands() {
        let win = Some(r"C:\Users\me");
        let bash = |cmd: &str, cwd| call("Bash", json!({"command": cmd, "description": "x"}), cwd);
        // cd 过去了，工作目录不算；目录里面的路径不重复记
        assert_eq!(bash(r"cd /e/code/a && sed -n '/^fn/,/x/p' E:\code\a\b.rs", win), one("E:/code/a", 0, 1));
        assert_eq!(bash("git -C E:/code/a log", win), one("E:/code/a", 0, 1));
        assert_eq!(bash("(cd '/e/code/a' && make)", win), one("E:/code/a", 0, 1));
        assert_eq!(
            call("PowerShell", json!({"command": r#"Set-Location -LiteralPath "E:\code\a"; ls"#}), win),
            one("E:/code/a", 0, 1)
        );
        // 一条命令走两处
        let two = bash("cd /e/code/a && make; cd /e/code/b && make", win);
        assert_eq!(two, [("E:/code/a".into(), 0, 1), ("E:/code/b".into(), 0, 1)]);
        // 没提路径：在哪跑的就是哪；网址不是路径
        assert_eq!(bash("curl https://x.com/a/b && cargo test", Some("/srv/a")), one("/srv/a", 0, 1));
        // 只是提到别处，工作目录照样算
        let both = bash("cat /opt/b/x", Some("/srv/a"));
        assert_eq!(both, [("/opt/b/x".into(), 0, 1), ("/srv/a".into(), 0, 1)]);
        // 脚本里转义过的反斜杠
        assert_eq!(bash(r#"cd /e/code && python -c "open('E:\\code\\a\\x')""#, win), one("E:/code", 0, 1));
    }

    #[test]
    fn codex_shapes() {
        let input = json!({"cmd": "cargo test", "workdir": r"E:\code\a"});
        assert_eq!(call("exec_command", input, Some(r"C:\Users\me")), one("E:/code/a", 0, 1));
        let patch =
            "*** Begin Patch\n*** Update File: src/x.rs\n@@\n-/opt/z/a\n+b\n*** Add File: src/y.rs\n+a\n*** End Patch";
        assert_eq!(call("apply_patch", json!(patch), Some("/srv/a")), one("/srv/a/src", 1, 0));
        // 嵌在 exec 的 JS 里
        let js = format!("tools.apply_patch({})", json!(patch.replace("src/", "E:\\code\\a\\")));
        assert_eq!(call("exec", json!(js), Some(r"C:\Users\me")), one("E:/code/a", 1, 0));
    }

    #[test]
    fn dsh_dispatch() {
        let mut p = Places::new();
        let ext = json!({"type": "tool/ptc-dispatch", "data": {"name": "str_replace_editor",
            "arguments": "{\"command\":\"create\",\"path\":\"/srv/a/x\",\"file_text\":\"a\"}"}});
        record_dispatch(&mut p, ext.as_object().unwrap(), None);
        assert_eq!(p["/srv/a"], Touch { edits: 1, touches: 0 });
        assert_eq!(call("run_code", json!({"code": "cat /srv/a/x"}), None), []);
    }

    #[test]
    fn odd_paths_stay_sane() {
        for (p, cwd, want) in [
            ("..", Some("C:/"), Some("C:/")),
            ("../../..", Some("/a"), Some("/")),
            ("/c", Some("E:/x"), Some("C:/")),
            ("~/x", Some("/a"), None),
        ] {
            assert_eq!(absolute(p, cwd).as_deref(), want, "{p}");
        }
        assert_eq!((parent("C:/x"), parent("/x")), ("C:/".into(), "/".into()));
        assert_eq!(call("Bash", json!({"command": "cat /e/日本語/あ 「E:\\"}), Some("C:/")).len(), 2);
    }
}
