//! 口径守护：`SessionStats` 按 tree 缓存在 index.db 里，口径（stats / composition / programs 的算法、任何 normalizer 的输出）
//! 变了而 `STATS_VERSION` 没 +1，旧缓存就悄悄继续生效。这里对六家 provider 各一段固定样例算统计，和存档
//! `golden/stats.json` 比：结果变了测试就失败，提示先升版本再更新存档。
//!
//! 更新存档：`HARL_BLESS=1 cargo test -p harl-core golden`。只有两种情况让更新：`STATS_VERSION` 升了，或者样例本身改了
//! （存档里记着样例的 hash）。样例和版本都没动而结果变了，就是口径变了没升版本，不让更新。

use std::path::Path;

use serde_json::{Map, Value};

use crate::hash::{hash, hex};
use crate::normalize::{self, Provider, claude, codex, copilot, dsh, pfh, pi};
use crate::stats::{STATS_VERSION, session_stats};

/// (provider, 样例当作哪个路径的文件, 样例内容)
const SESSIONS: [(&Provider, &str, &str); 6] = [
    (&claude::PROVIDER, "/h/.claude/projects/p/s1.jsonl", include_str!("golden/claude.jsonl")),
    (
        &codex::PROVIDER,
        "/h/.codex/sessions/2026/05/18/rollout-2026-05-18T03-15-00-019a0000-0000-7000-8000-000000000001.jsonl",
        include_str!("golden/codex.jsonl"),
    ),
    (&dsh::PROVIDER, "/h/.dsh/sessions/--p--/s1/session.v3.jsonl.zstd", include_str!("golden/dsh.jsonl")),
    (&pfh::PROVIDER, "/w/.pfh/agent/protocol-events/s1.jsonl", include_str!("golden/pfh.jsonl")),
    (
        &copilot::PROVIDER,
        "/h/.config/Code/User/workspaceStorage/ab12/chatSessions/s1.jsonl",
        include_str!("golden/copilot.jsonl"),
    ),
    (&pi::PROVIDER, "/h/.pi/agent/sessions/--p--/2026-05-10T04-00-00-000Z_s1.jsonl", include_str!("golden/pi.jsonl")),
];

/// 样例的非空行（检出时换行可能被换成 CRLF，`lines` 两种都认）
fn lines(fixture: &str) -> Vec<&str> {
    fixture.lines().filter(|l| !l.trim().is_empty()).collect()
}

/// 全部样例内容的 hash：样例改了，结果跟着变是应该的
fn fixtures_hash() -> String {
    let all: Vec<String> = SESSIONS.iter().map(|(p, _, f)| format!("{}\n{}", p.name, lines(f).join("\n"))).collect();
    hex(&hash(all.join("\n").as_bytes()))
}

fn current() -> String {
    let mut doc = Map::new();
    doc.insert("fixtures".into(), fixtures_hash().into());
    doc.insert("stats_version".into(), STATS_VERSION.into());
    for (provider, path, fixture) in SESSIONS {
        let events = normalize::run(provider, path, &lines(fixture));
        doc.insert(provider.name.into(), serde_json::to_value(session_stats(&events)).unwrap());
    }
    serde_json::to_string_pretty(&Value::Object(doc)).unwrap() + "\n"
}

#[test]
fn stats_match_golden() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/golden/stats.json");
    let got = current();
    let want = std::fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n");
    if got == want {
        return;
    }
    if !want.trim().is_empty() {
        let archived: Value = serde_json::from_str(&want)
            .unwrap_or_else(|e| panic!("{} 不是合法 JSON（{e}）：从 git 恢复它，不要直接重新生成", path.display()));
        let same_version = archived.get("stats_version").and_then(Value::as_u64) == Some(u64::from(STATS_VERSION));
        let same_fixtures = archived.get("fixtures").and_then(Value::as_str) == Some(fixtures_hash().as_str());
        assert!(
            !(same_version && same_fixtures),
            "统计结果变了，但 STATS_VERSION 还是 {STATS_VERSION}、样例也没动：index.db 里按旧口径缓存的统计会继续生效。\n\
             先把 stats.rs 的 STATS_VERSION +1，再 `HARL_BLESS=1 cargo test -p harl-core golden` 更新存档。\n\
             如果这次改动本不该影响统计，那就是改出了回归：对比下面两份找原因。\n\
             ---- 存档 ----\n{want}\n---- 现在 ----\n{got}"
        );
    }
    if std::env::var_os("HARL_BLESS").is_some() {
        std::fs::write(&path, &got).unwrap();
        return;
    }
    panic!(
        "STATS_VERSION（现在 {STATS_VERSION}）或样例变了，存档要更新：`HARL_BLESS=1 cargo test -p harl-core golden`，然后看一眼 {} 的 diff 是不是预期的",
        path.display()
    );
}
