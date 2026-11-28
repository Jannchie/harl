//! 口径守护：`SessionStats` 按 tree 缓存在 index.db 里，口径（stats / composition / programs 的算法、任何 normalizer 的输出）
//! 变了而 `STATS_VERSION` 没 +1，旧缓存就悄悄继续生效。这里对四家 provider 各一段固定样例算统计，和存档
//! `golden/stats.json` 比：结果变了测试就失败，提示先升版本再更新存档。
//!
//! 更新存档：`HARL_BLESS=1 cargo test -p harl-core golden`。结果变了而版本没升时不让更新。

use std::path::Path;

use serde_json::{Map, Value};

use crate::normalize::{self, Provider, claude, codex, dsh, pfh};
use crate::stats::{STATS_VERSION, session_stats};

/// (provider, 样例当作哪个路径的文件, 样例内容)
const SESSIONS: [(&Provider, &str, &str); 4] = [
    (&claude::PROVIDER, "/h/.claude/projects/p/s1.jsonl", include_str!("golden/claude.jsonl")),
    (
        &codex::PROVIDER,
        "/h/.codex/sessions/2026/05/18/rollout-2026-05-18T03-15-00-019a0000-0000-7000-8000-000000000001.jsonl",
        include_str!("golden/codex.jsonl"),
    ),
    (&dsh::PROVIDER, "/h/.dsh/sessions/--p--/s1/session.v3.jsonl.zstd", include_str!("golden/dsh.jsonl")),
    (&pfh::PROVIDER, "/w/.pfh/agent/protocol-events/s1.jsonl", include_str!("golden/pfh.jsonl")),
];

fn current() -> String {
    let mut doc = Map::new();
    doc.insert("stats_version".into(), STATS_VERSION.into());
    for (provider, path, fixture) in SESSIONS {
        let lines: Vec<&str> = fixture.lines().filter(|l| !l.trim().is_empty()).collect();
        let events = normalize::run(provider, path, &lines);
        doc.insert(provider.name.into(), serde_json::to_value(session_stats(&events)).unwrap());
    }
    serde_json::to_string_pretty(&Value::Object(doc)).unwrap() + "\n"
}

#[test]
fn stats_match_golden() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/golden/stats.json");
    let got = current();
    // 检出时换行可能被换成 CRLF
    let want = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
    if got == want {
        return;
    }
    let archived = serde_json::from_str::<Value>(&want).ok().and_then(|v| v.get("stats_version")?.as_u64());
    assert!(
        archived != Some(u64::from(STATS_VERSION)),
        "统计结果变了，但 STATS_VERSION 还是 {STATS_VERSION}：index.db 里按旧口径缓存的统计会继续生效。\n\
         先把 stats.rs 的 STATS_VERSION +1，再 `HARL_BLESS=1 cargo test -p harl-core golden` 更新存档。\n\
         如果这次改动本不该影响统计，那就是改出了回归：对比下面两份找原因。\n\
         ---- 存档 ----\n{want}\n---- 现在 ----\n{got}"
    );
    if std::env::var_os("HARL_BLESS").is_some() {
        std::fs::write(&path, &got).unwrap();
        return;
    }
    panic!(
        "STATS_VERSION 是 {STATS_VERSION}，存档是 {archived:?} 的：`HARL_BLESS=1 cargo test -p harl-core golden` 更新 {}",
        path.display()
    );
}
