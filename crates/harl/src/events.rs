//! 一个快照的 canonical 事件流：逐个取（`each`）、序列化成 JSON（`json`），以及 slim 形状——
//! 大块 base64（图片、文件）换成占位 `harl:elided:<seq>:<序号>:<原长度>`，原文另取（`blob`）。
//! 占位的格式和序号是和 web 的契约（web/src/api.ts 的 `ELIDED`）。

use std::ops::ControlFlow;

use anyhow::{Context, Result};
use rust_i18n::t;
use serde_json::Value;

use harl_core::event::Event;
use harl_core::normalize;
use harl_core::store::{Record, Store};

/// 把一个快照归一化成 canonical 事件，按顺序逐个交给 f。normalizer 有状态，总是从第 0 行跑起
pub fn each(store: &Store, rec: &Record, f: impl FnMut(Event) -> Result<()>) -> Result<()> {
    let provider =
        normalize::by_name(&rec.provider).with_context(|| t!("main.no_normalizer", provider = rec.provider))?;
    let lines = provider.unfold(store.reader().lines(rec)?);
    normalize::normalize(provider, &rec.source, &lines, f)
}

/// 和 `each` 一样，但 f 返回 Break 就停下，不再往下归一化（找到要的就走）
pub fn each_until(store: &Store, rec: &Record, mut f: impl FnMut(Event) -> ControlFlow<()>) -> Result<()> {
    let res = each(store, rec, |ev| match f(ev) {
        ControlFlow::Continue(()) => Ok(()),
        ControlFlow::Break(()) => Err(Stop.into()),
    });
    match res {
        Err(e) if !e.is::<Stop>() => Err(e),
        _ => Ok(()),
    }
}

/// normalize 没有提前结束的接口，`each_until` 用这个错误跳出去
#[derive(Debug)]
struct Stop;

impl std::fmt::Display for Stop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("stop")
    }
}

impl std::error::Error for Stop {}

/// slim 形状的事件流：和 `each` 一样逐个给，大块 base64 已经换成占位
pub fn each_slim(store: &Store, rec: &Record, mut f: impl FnMut(Event) -> Result<()>) -> Result<()> {
    // 占位的序号在同一个 seq（源文件的一行，可能出好几个事件）里从 0 数
    let mut ord = (u32::MAX, 0u32);
    each(store, rec, |mut ev| {
        if ord.0 != ev.seq {
            ord = (ev.seq, 0);
        }
        let seq = ev.seq;
        visit_blobs(&mut ev, &mut |s, at| {
            let len = s.len() - at;
            s.truncate(at);
            s.push_str(&elided_marker(seq, ord.1, len));
            ord.1 += 1;
        });
        f(ev)
    })
}

/// 一个快照的 canonical 事件，序列化成 JSON 数组；slim 时大块 base64 换成占位
pub fn json(store: &Store, rec: &Record, slim: bool) -> Result<Vec<u8>> {
    // 直接序列化成 JSON 数组的字节，省得先攒一个 Vec<Event> 再序列化一遍
    let mut out = b"[".to_vec();
    let mut first = true;
    let mut push = |ev: Event| {
        if !first {
            out.push(b',');
        }
        first = false;
        serde_json::to_writer(&mut out, &ev)?;
        Ok(())
    };
    if slim {
        each_slim(store, rec, &mut push)?
    } else {
        each(store, rec, &mut push)?
    }
    out.push(b']');
    Ok(out)
}

/// slim 省略掉的一块 base64 原文（不含 `data:…;base64,` 前缀）；没有这一块就是 None
pub fn blob(store: &Store, rec: &Record, seq: u32, ord: u32) -> Result<Option<String>> {
    let mut n = 0u32;
    let mut found = None;
    each_until(store, rec, |mut ev| {
        // 过了这一行就不用再往下
        if ev.seq > seq {
            return ControlFlow::Break(());
        }
        if ev.seq == seq && found.is_none() {
            visit_blobs(&mut ev, &mut |s, at| {
                if n == ord {
                    found = Some(s.split_off(at));
                }
                n += 1;
            });
        }
        ControlFlow::Continue(())
    })?;
    Ok(found)
}

/// 短于这个长度的 base64 不省略：省不了多少，还要多一次请求
const ELIDE_MIN: usize = 1024;

/// 省略掉的 base64 留下的占位：`harl:elided:<seq>:<序号>:<原长度>`。
/// 前端按它去 `/api/sessions/{id}/blobs/{seq}/{序号}` 取原文；token 估算不读 base64（图片按尺寸算），
/// 所以 slim 和完整版折出来的上下文数字一样
fn elided_marker(seq: u32, ord: u32, len: usize) -> String {
    format!("harl:elided:{seq}:{ord}:{len}")
}

/// 字符串里能省略的 base64 从哪开始。`data:<mime>;base64,` 的 URL 在哪都算（省略逗号后面的部分）；
/// 整串 base64 只在 slot（图片、文件的载荷位置，见 [`visit_blobs`]）上才算：工具输出里恰好是一大段 base64 的文本
/// 要按字符数估 token、数行数，不能动。不能省略就 None
fn blob_start(s: &str, slot: bool) -> Option<usize> {
    if s.len() < ELIDE_MIN {
        return None;
    }
    let at = if s.starts_with("data:") {
        let head = &s[..s.len().min(128)];
        head.find(";base64,")? + ";base64,".len()
    } else if slot {
        0
    } else {
        return None;
    };
    let body = &s.as_bytes()[at..];
    let base64 = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'\n' | b'\r');
    (body.len() >= ELIDE_MIN && body.iter().all(base64)).then_some(at)
}

/// 对象里哪个键放的是二进制载荷：
/// - Anthropic 的图片 / 文档块 `{type: "base64", media_type, data}`、MCP 的 `{type: "image", data, mimeType}`；
/// - Claude Code 读图片时 toolUseResult 的 `file.base64`；
/// - Codex 生图结果的 `result`（`image_generation_call`，或带 revisedPrompt 的 item）
fn is_slot(o: &serde_json::Map<String, Value>, key: &str) -> bool {
    let ty = o.get("type").and_then(Value::as_str);
    match key {
        "base64" => true,
        "data" => matches!(ty, Some("base64" | "image")) || o.contains_key("media_type") || o.contains_key("mimeType"),
        "result" => {
            ty == Some("image_generation_call") || o.contains_key("revisedPrompt") || o.contains_key("revised_prompt")
        }
        _ => false,
    }
}

/// 按固定顺序（ext、tool.input、tool.output，对象按键序）访问事件里能省略的 base64 串。
/// slim 序列化和取原文共用它，序号才对得上
fn visit_blobs(ev: &mut Event, f: &mut impl FnMut(&mut String, usize)) {
    fn walk(v: &mut Value, slot: bool, f: &mut impl FnMut(&mut String, usize)) {
        match v {
            Value::String(s) => {
                if let Some(at) = blob_start(s, slot) {
                    f(s, at);
                }
            }
            Value::Array(a) => a.iter_mut().for_each(|x| walk(x, false, f)),
            Value::Object(o) => {
                let slots: Vec<bool> = o.keys().map(|k| is_slot(o, k)).collect();
                for ((_, x), slot) in o.iter_mut().zip(slots) {
                    walk(x, slot, f);
                }
            }
            _ => {}
        }
    }
    ev.ext.values_mut().for_each(|x| walk(x, false, f));
    if let Some(tool) = &mut ev.tool {
        for v in [&mut tool.input, &mut tool.output].into_iter().flatten() {
            walk(v, false, f);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blob_start_only_long_base64() {
        let b64 = "QUJD".repeat(300);
        assert_eq!(blob_start(&b64, true), Some(0));
        assert_eq!(blob_start(&format!("data:image/png;base64,{b64}"), false), Some(22));
        // 太短、不是 base64、data URL 但不是 base64、不在载荷位置上的都不动
        assert_eq!(blob_start("QUJD", true), None);
        assert_eq!(blob_start(&format!("{b64} "), true), None);
        assert_eq!(blob_start(&format!("data:text/plain,{b64}"), true), None);
        assert_eq!(blob_start(&b64, false), None);
    }

    #[test]
    fn slim_markers_number_blobs_in_visit_order() {
        let b64 = "QUJD".repeat(300);
        let mut ev = Event { seq: 7, ..Default::default() };
        ev.tool = Some(harl_core::event::Tool {
            output: Some(serde_json::json!([
                { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": b64.clone() } },
                // 工具输出的正文恰好是 base64：要估 token，不省略
                { "type": "text", "text": b64.clone() }
            ])),
            ..Default::default()
        });
        ev.ext.insert("a".into(), serde_json::json!({ "file": { "base64": format!("data:image/png;base64,{b64}") } }));
        ev.ext.insert("b".into(), "short".into());
        ev.ext.insert("c".into(), serde_json::json!({ "data": b64.clone() }));
        let mut seen = Vec::new();
        visit_blobs(&mut ev, &mut |s, at| {
            seen.push(at);
            let len = s.len() - at;
            s.truncate(at);
            s.push_str(&elided_marker(7, seen.len() as u32 - 1, len));
        });
        assert_eq!(seen, [22, 0]);
        assert_eq!(ev.ext["a"]["file"]["base64"], "data:image/png;base64,harl:elided:7:0:1200");
        let output = ev.tool.as_ref().and_then(|t| t.output.as_ref()).unwrap();
        assert_eq!(output[0]["source"]["data"], "harl:elided:7:1:1200");
        assert_eq!(output[1]["text"], b64.as_str());
        assert_eq!(ev.ext["b"], "short");
        assert_eq!(ev.ext["c"]["data"], b64.as_str());
    }
}
