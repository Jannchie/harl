# 0003 用存档守住统计口径版本

状态：已采纳（2026-11）

## 背景

`SessionStats` 按 tree 缓存在 index.db，快照不可变所以缓存永不失效，只在 `STATS_VERSION` 变了时作废。
口径实际散在 `stats.rs`、`composition.rs`、`programs.rs` 和四个 normalizer 里：改了其中任何一处而忘了 +1，
旧缓存就悄悄继续生效，新旧会话的数字口径不一致，而且没有任何报错。

## 决定

`crates/harl-core/src/golden.rs`：四家 provider 各一段固定样例（`golden/*.jsonl`），算出 `SessionStats`，
连同 `STATS_VERSION` 存成 `golden/stats.json`，测试逐字节比对。

存档里同时记着样例内容的 hash。

- 结果变了，版本和样例都没变：测试失败，提示先把 `STATS_VERSION` +1；这种情况下 `HARL_BLESS=1` 也不让更新存档。
- 版本变了，或者样例改了（加了行、加了 provider）：`HARL_BLESS=1 cargo test -p harl-core golden` 更新存档，然后看一眼存档的 diff 是不是预期的。
- 存档文件坏了（不是合法 JSON）：测试失败，要求从 git 恢复，不让直接重新生成。
- 不该影响统计的重构如果让它失败，那就是回归：失败信息里有新旧两份 JSON 可以对比。

## 后果

- 重构 normalizer / stats 时有一个"行为没变"的机器证明（本轮重构前后的存档逐字节一致）。
- 样例要覆盖到才守得住：加 provider、加统计字段时同时往样例里补对应的行。
- 会话头的 `HEAD_VERSION` 还没有同样的守护（在任务池里）。
