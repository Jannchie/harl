//! 工具名 → 类别。各 harness 的名字不同（`Bash` / `bash` / `powershell`，`Read` / `read_file`），
//! 按功能归到同一类，统计和 UI 才能跨 harness 比。名字大小写不敏感；`mcp__*`（Copilot Chat 是 `mcp_*`）一律是 mcp。
//! 名单来自对本机全部会话的统计（2026-09），没见过的归 other。

use serde_json::Value;

use crate::event::Tool;
use crate::event::ToolCategory::{self, *};

/// 一次工具调用：知道名字就一定带类别，各 normalizer 都从这里造
pub fn call(call_id: String, name: String, input: Option<Value>) -> Tool {
    Tool { call_id, category: Some(categorize(&name)), name, input, ..Default::default() }
}

const TABLE: &[(&str, ToolCategory)] = &[
    // shell
    ("bash", Shell),
    ("powershell", Shell),
    ("pwsh", Shell),
    ("run_code", Shell),
    ("shell", Shell),
    ("shell_command", Shell),
    ("exec_command", Shell),
    ("write_stdin", Shell),
    // 取后台 shell 任务的输出：结果就是命令输出，带退出标记
    ("job_output", Shell),
    ("exec", Shell),
    ("local_shell", Shell),
    ("run_in_terminal", Shell),
    ("get_terminal_output", Shell),
    ("run_tests", Shell),
    ("runtests", Shell),
    ("run_vs_code_task", Shell),
    ("install_python_packages", Shell),
    ("configure_python_environment", Shell),
    ("create_virtual_environment", Shell),
    ("container.exec", Shell),
    // 读文件
    ("read", Read),
    ("read_file", Read),
    ("notebookread", Read),
    ("view_image", Read),
    ("read_image", Read),
    ("view", Read),
    ("get_errors", Read),
    ("get_search_content", Read),
    ("get_changed_files", Read),
    // 改文件
    ("edit", Edit),
    ("multiedit", Edit),
    ("write", Edit),
    ("notebookedit", Edit),
    ("edit_file", Edit),
    ("apply_patch", Edit),
    ("write_file", Edit),
    ("create_file", Edit),
    ("insert_edit_into_file", Edit),
    ("replace_string_in_file", Edit),
    ("multi_replace_string_in_file", Edit),
    ("vscode_editfile_internal", Edit),
    ("create_directory", Edit),
    // 也能只读（command: view），按名字只能归一类；web 的文件活动会再看参数
    ("str_replace_editor", Edit),
    ("str_replace_based_edit_tool", Edit),
    // 搜索
    ("grep", Search),
    ("glob", Search),
    ("lsp", Search),
    ("search", Search),
    ("find", Search),
    ("list_dir", Search),
    ("ls", Search),
    ("file_search", Search),
    ("grep_search", Search),
    ("semantic_search", Search),
    ("list_code_usages", Search),
    // 网络
    ("webfetch", Web),
    ("websearch", Web),
    ("web_fetch", Web),
    ("web_search", Web),
    ("fetch_webpage", Web),
    ("fetch_content", Web),
    ("code_search", Web),
    ("vscode_fetchwebpage_internal", Web),
    ("open_simple_browser", Web),
    ("image_generation", Web),
    // 子 agent 与后台任务
    ("agent", Agent),
    ("run_subagent", Agent),
    ("subagent", Agent),
    ("runsubagent", Agent),
    ("subagenthandback", Agent),
    ("sendmessage", Agent),
    ("listagents", Agent),
    ("workflow", Agent),
    ("taskoutput", Agent),
    ("taskstop", Agent),
    ("monitor", Agent),
    ("get_task_output", Agent),
    ("cancel_task", Agent),
    ("spawn_agent", Agent),
    ("send_message", Agent),
    ("wait", Agent),
    // 和用户交互
    ("askuserquestion", User),
    ("request_user_input", User),
    ("ask_user_question", User),
    ("vscode_askquestions", User),
    ("request_user_input_async", User),
    ("senduserfile", User),
    ("artifact", User),
    ("pushnotification", User),
    // harness 自身的控制：skill、计划模式、worktree、todo、定时……
    ("skill", Meta),
    ("load_skill", Meta),
    ("toolsearch", Meta),
    ("enterplanmode", Meta),
    ("exitplanmode", Meta),
    ("enterworktree", Meta),
    ("exitworktree", Meta),
    ("todowrite", Meta),
    ("todo_write", Meta),
    ("manage_todo_list", Meta),
    ("tool_search", Meta),
    ("memory", Meta),
    ("update_plan", Meta),
    ("sleep", Meta),
    ("set_workspace", Meta),
    ("bill_stats", Meta),
    ("croncreate", Meta),
    ("crondelete", Meta),
    ("cronlist", Meta),
    ("schedulewakeup", Meta),
    ("reportfindings", Meta),
    ("sendfeedback", Meta),
    ("create_goal", Meta),
    ("get_goal", Meta),
    ("update_goal", Meta),
];

pub fn categorize(name: &str) -> ToolCategory {
    if name.starts_with("mcp_") {
        return Mcp;
    }
    let lower = name.to_ascii_lowercase();
    TABLE.iter().find(|(n, _)| *n == lower).map(|(_, c)| *c).unwrap_or(Other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cross_harness_names_share_category() {
        assert_eq!(categorize("Bash"), Shell);
        assert_eq!(categorize("bash"), Shell);
        assert_eq!(categorize("PowerShell"), Shell);
        assert_eq!(categorize("Read"), Read);
        assert_eq!(categorize("read_file"), Read);
        assert_eq!(categorize("str_replace_editor"), Edit);
        assert_eq!(categorize("list_dir"), Search);
        assert_eq!(categorize("Agent"), Agent);
        assert_eq!(categorize("run_subagent"), Agent);
        assert_eq!(categorize("mcp__claude-in-chrome__navigate"), Mcp);
        assert_eq!(categorize("something_new"), Other);
    }
}
