# 导入只有统计的会话

日志已经不在、但别处还留着用量的会话，可以用 `harl import <file.jsonl>` 补进概览和年度报告。

一行 JSON 一个会话：

```json
{"provider":"claude-code","session":"<会话 id>","agent":"<可选>","cwd":"<可选>","turns":[{"ts":"2026-06-01T01:00:00Z","tool_calls":3,"lines_added":5,"lines_removed":1,"models":{"claude-opus-4-8":{"steps":4,"input":10,"output":200,"cache_read":3000,"cache_write":100}}}]}
```

| 字段 | 说明 |
|---|---|
| `provider` | harness 的 id，和 harl 自己收录的一样：`claude-code`、`codex`、`pi`…… |
| `session` | harness 自己的会话 id，认同一个会话靠它 |
| `agent` | 子 agent 的名字，`session` 填它所属的会话 |
| `cwd` | 工作目录，用来归项目 |
| `turns` | 按时间先后；`ts` 决定算在哪天哪个小时 |
| `turns[].models` | 模型 → 请求次数 `steps` 和四种 tokens。`input` 不含缓存；另可带 `cache_write_1h`（含在 `cache_write` 里）和 `reasoning`（含在 `output` 里） |

- **不会重复计数**：任何一台机器上有同一个 provider、同一个会话 id 的日志时，导入的那份（连同它的子 agent）不算，日志后来才同步过来的也一样。
  几台机器导入了同一个会话只算一份；同一个会话再导入一次是替换。
- 有一行格式不对就整份不导入。
- 导入的会话没有对话内容，不进会话列表和搜索；时长未知，不进时长分布。
- `harl cloud` 不上传它们，只在本地和同步的机器上看。
- raw 层照原样存这一行，source 是 `import:/<provider>/<session>[/<agent>]`。
