//! 测试共用的存储夹具。

use chrono::Utc;
use harl_core::store::Store;

/// 两个 Claude Code 会话：a 在 9-19 用 git + pdf skill，b 在 9-20 用 git + npm
pub fn two_sessions() -> (std::path::PathBuf, Store) {
    let dir = std::env::temp_dir().join(format!("harl-test-{}-{:?}", std::process::id(), std::thread::current().id()));
    let _ = std::fs::remove_dir_all(&dir);
    let mut store = Store::open(dir.clone()).unwrap();
    let session = |day: &str, cwd: &str, cmd: &str, extra: &str| {
        let cwd = cwd.replace('\\', "\\\\");
        [
            format!(r#"{{"type":"user","uuid":"u1","promptId":"p1","cwd":"{cwd}","timestamp":"2026-09-{day}T00:00:00Z","message":{{"role":"user","content":"go"}}}}"#),
            format!(r#"{{"type":"assistant","requestId":"r1","timestamp":"2026-09-{day}T00:00:01Z","message":{{"role":"assistant","model":"m","usage":{{"input_tokens":100,"output_tokens":1}},"content":[{{"type":"tool_use","id":"t1","name":"Bash","input":{{"command":"{cmd}"}}}}]}}}}"#),
            format!(r#"{{"type":"user","promptId":"p1","timestamp":"2026-09-{day}T00:00:02Z","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"t1","content":"ok"}}]}}}}"#),
            extra.replace("DAY", day),
        ]
        .join("\n")
            + "\n"
    };
    let skill = [
        r#"{"type":"assistant","requestId":"r2","timestamp":"2026-09-DAYT00:00:03Z","message":{"role":"assistant","model":"m","usage":{"input_tokens":200,"output_tokens":1},"content":[{"type":"tool_use","id":"t2","name":"Skill","input":{"skill":"pdf"}}]}}"#,
        r#"{"type":"user","promptId":"p1","timestamp":"2026-09-DAYT00:00:04Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"Launching skill: pdf"}]}}"#,
        r#"{"type":"user","isMeta":true,"promptId":"p1","timestamp":"2026-09-DAYT00:00:04Z","message":{"role":"user","content":[{"type":"text","text":"Base directory for this skill: E:\\p\\a\\.claude\\skills\\pdf\n\nbody"}]}}"#,
    ]
    .join("\n");
    let a = session("19", r"E:\p\a", "git status", &skill);
    let b = session("20", "/srv/b", "cd /srv/b && git pull && npm test", "");
    let now = Utc::now();
    let mut batch = store.batch().unwrap();
    for (src, bytes) in [("/h/.claude/projects/a/s1.jsonl", &a), ("/h/.claude/projects/b/s2.jsonl", &b)] {
        batch.put_snapshot("claude-code", src, now, bytes.len() as u64, bytes.as_bytes()).unwrap();
    }
    batch.commit().unwrap();
    (dir, store)
}
