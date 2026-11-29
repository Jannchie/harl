# 0007 会话家族和"调用失败"各只有一条规则，口径差异写明

状态：已采纳（2026-11）

两件事是同一类问题：同一个概念在几处各算各的，结果对不上。定下来的是"哪一处算、口径是什么"。

## 根会话与会话家族

**背景**：侧栏、归档页、仪表盘的家族合计、Agent 网络各自沿 `parent_session` 往上走，对"父会话不在列表里"的处理不一样。

**决定**：`web/src/lib/agents.ts` 的 `ancestryOf` 是唯一的父链遍历，给出两样东西，因为确实有两种需要：

- 要**显示**一个根会话（侧栏的一行、归档页的最近列表）：`rootOf` = 父链上列表里有的最顶上那个。
  父会话不在列表里的子 agent 自己当根——总得有一行能点。
- 要**合计**一个家族（仪表盘卡片上的家族费用）：`familyKey` = 父链最顶上的会话 id，缺失的父也算。
  同一个缺失的父下面的孤儿兄弟仍是一家，不会被拆成几份。

同一个会话的几份副本（多机器、ssh 镜像）在根会话列表里只算 `bySession` 选中的那份（`forest`）。
归档页的最近列表因此变了：副本不再重复出现，孤儿子 agent 会出现。

## 工具调用失败

**背景**：`Tool.status` 各家写法不同，而且 shell 命令非零退出时很多 harness 的 status 仍是成功，失败只写在输出里。

**决定**：

- **仪表盘 / 后端统计**（`Tool::failed`，web 的 `toolFailed`）：只看 status。它要对几千个会话聚合，不解析输出。
- **上下文视图**（概况卡、浏览器红标、命令执行卡）：status，加上 shell 类工具输出里的退出标记，统一走
  `web/src/lib/commands.ts` 的 `resultFailed`（底下是 `parseExecStatus`：`[exit code: N]`、Codex 的
  `Process exited with code N`、被信号杀掉、`[status: killed|failed]`……）。退出标记只对 shell 类工具算数，
  别的工具的输出里恰好有这样一行不算失败。

所以同一个会话，上下文视图的失败数可以比仪表盘多：多出来的是"status 说成功、退出码非零"的 shell 调用。这是有意的。

## 相关：文件工具的名字

web 的文件活动要按工具名认（嵌套在 `run_code` 里的调用没有后端给的类别）。名单只在 `fileOps.ts` 的 `FILE_TOOLS`，
权威是后端的 `normalize/tools.rs`；`scripts/check-arch.mjs` 检查前者的每个名字在后者里归在对应的类别（0004）。
