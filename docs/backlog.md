# 任务池

判断"现在不改、到时候再改"的项，附触发时机；现状为什么够用也写在每条里，免得提前动。
来源：架构评审（2026-09）和架构治理（2026-11，过程见 [governance.md](governance.md)，决策见 [adr/](adr/)）。
最后一节「待确认」是要人拿主意的事，不是技术上做不了。

## 存储

- **Record 镜像进 index.db，`latest()` / `record_by_tree()` 走 SQL**。触发：manifest 到十万行级、每个命令解析肉眼可感。
  manifest 仍是唯一事实来源，`reindex` 同时重建 chunks 和 records。
- **`Record.v` 的语义定为"读这一行需要的最低 reader 版本"**：加可选字段（`#[serde(default)]`）不 bump，改 tree 编码或加新行种类才 bump。触发：第一次改 Record schema。
  否则加个字段就让旧版本跳过所有新行，然后重复 capture。
- **删除 / GC**：tombstone 行（`kind` 字段）+ mark（遍历 Record 走 tree）+ sweep（写新 pack、删旧 pack、reindex）。触发：第一次真的要删。
  packs 不可变、内容命名，sweep 与现有 `Writer` / `register_pack` 完全兼容。
- **并发 capture 对 `raw/` 拿目录锁**。触发：有空就做，定时任务和手动跑撞车早晚碰到。
  现在结果正确（各自 tmp、`INSERT OR IGNORE`），只是同一批 chunk 可能进两个 pack，且 `append_records` 的补换行不是原子的。
- **`known_chunks` 全量载入 → 逐 hash 点查 + 本批小集合**。触发：chunk 千万级。
- **`Reader` 读时校验 chunk hash**。触发：有空。现在 pack 内 bit rot 只有 `check` 能发现；zstd 解压大概率先报错，优先级低。
- **`ReadError { Missing, Corrupt, Io }`**。触发：加 fsck / GC。`check` 需要区分"跑 reindex 能修"和"数据丢了"。
- **`records()` 不 eprintln，返回 skipped 列表由 main 打印**。触发：lib 化或投影。

## canonical

- **`LineNormalizer::line` 改 sink 风格支持一行多事件**，事件身份变成 `(seq, sub)`。触发：第一个非"一行一事件"的 harness（Gemini CLI 整文件 JSON；Cursor 在 SQLite 里根本不是文件）。
  同时解决 `Parts::take` 每行只认第一个 tool block 的脆弱点。
- **`Provider.discover`** 取代 `.jsonl` 扩展名过滤 + `owns` 子串匹配。触发：同上。
- **`Usage` 的 serde alias 改为各 provider 自建**。触发：两个 harness 用同一个键名表示不同语义。
- **投影**：`Committed` 加 `records: Vec<Record>` 告诉投影哪些 source 变了；投影主键用 `(machine, source, seq)`，**不能用 `prov.chunk`**（chunk 跨文件去重，同一 hash 可能来自多个源文件）。`Event` 的 `&'static str` 字段要改成 `String` 才能反序列化。触发：做投影时。
- **`(provider, session)` 唯一性依赖各 harness 用 UUID 命名文件**；pfh 开发版分散在各 workspace，可能撞。投影时以 `(machine, source, seq)` 为主键即可绕开。

## 同步 / 发布

- **合并小 pack（repack）**：每次 capture 一个 pack，本地已有几千个；本地读和远端完整列表都随之变慢。触发：和 GC 一起做。
  远端换成合并后的 pack 时，旧 pack 要等所有机器都不再引用（拉取端已登记新 pack）后才能删。
- **远端 GC**：和本地删除 / GC 一起做，sweep 时同时删远端的 pack。触发：同上"删除 / GC"。
- **更新包签名**：现在只校验 sha256（和包从同一个 Release 来）。触发：有人在公共网络上依赖自动更新。改用 minisign 等离线签名。

## 统计

- **capture 时顺手算 stats 写缓存**，而不是等第一次打开仪表盘（445 个会话首次 4.5 s）。触发：会话数上千。
- **`/api/summary` 增量聚合**：现在每次请求都把全部缓存的 SessionStats 读出来重新汇总（50 ms）；到万级会话时按 (machine, source) 的 latest 变化做增量。
- **删掉 `SessionStats` 里没有读者的会话级聚合**（`turns` / `steps` / `tokens` / `by_tool` / `by_category` / `review` / `skills` / `programs` / `composition`……）：
  summary 只从 `turn_stats` 重新聚合，这些字段只有测试在读，`Folder::push` 却每个量写两遍。触发：下一次升 `STATS_VERSION` 且顺手改得动测试时（要重算全部缓存，不值得单独升一次）。
  第 2 轮升到 16 时没有带上它：那次只想让存档的差异是 reasoning 那几个数，好核对。
  注意会话级包含不属于任何 turn 的事件，turn 级不含；删之前把 `stats.rs` 的断言改成对 `turn_stats` 求和。
- **MCP 的 `usage_summary` 给出费用**：现在只给按模型拆开的 tokens，价格目录（llm-pricing + models.dev）只在 web 端（`web/src/lib/pricing.ts`），
  Rust 端没有。触发：用户想在 MCP 里直接问"花了多少钱"。做法要在 Rust 端接入价格表（内置快照，或像 web 那样联网取 models.dev 并缓存），
  口径要和 web 一致：按模型分别折算再相加，缓存读写分开计价，目录里没有的模型记为未定价而不是 0。
- **`HEAD_VERSION` 的口径守护**：和 `STATS_VERSION` 一样靠人记得 +1，现在只有 stats 有存档测试（[adr/0003](adr/0003-golden-stats-guard.md)）。触发：下一次改 `head.rs` 或标题规则。

## CLI / 平台

- **`service.rs` 的平台分支整理**：Windows 的 start / stop 自己打印结果，macOS / Linux 不打印；systemd 单元名 `"harl"` 字面量 8 处；
  命令行拼接两处相同。触发：CI 的 Linux / macOS 检查跑绿之后——unix 分支在 Windows 上编不到，没有 CI 兜着不动它。
- **Linux / macOS 上跑测试**：CI 在这两个平台只 `cargo check`（[adr/0004](adr/0004-enforced-architecture.md)）。触发：第一次有人在非 Windows 上开发，或 `cargo check` 矩阵稳定之后。
- **守护日志带时间戳**：harl 自己的输出（`capture  …`、`sync  …`、警告）没有时间，harlw 往同一个日志写的行有；Linux 由 journald 补。
  触发：第一次靠日志排查问题。做法：`term.rs` 加 `log(tag, msg)`，被守护（`HARL_SUPERVISED`）时加时间前缀。
- **API 契约测试**：响应类型在 Rust（`serve.rs` / `summary.rs` / `stats.rs`）和 `web/src/api.ts` 各写一份，靠人对齐。
  触发：再出现一次字段漂移。做法：Rust 测试把各响应类型的样例序列化成 JSON 放进仓库，web 的类型检查拿它对 `api.ts` 的类型。

## web

- **排行表三份合一**（`ToolRank` / `ProgramRank` / `SkillLoads`）和进度条单元格（6 处逐字相同）抽成组件；表格单元格类串做成 shortcut（`td-num` 等）。
  触发：下一次改排行表的列或交互。合并时注意各断点的圆角补丁。
- **ctx/ 里散写的类串**（列表行、"再显示 N 个"、小按钮、开关药丸、静态药丸）做成 shortcut：`segment` 这个 shortcut 有 21 处被当"药丸"用，名字和语义已经脱钩。
  触发：下一次动上下文视图的筛选条。纯 shortcut 替换没有视觉变化；统一四种"生效中的筛选 ×"是可见变化。
- **三个弹层的开合骨架**（`MultiSelect` / `RangePicker` / `LocaleMenu` 各自实现点外面关、Esc、焦点归还）抽成 `usePopover`。触发：加第四个弹层。键盘模型各不相同，只抽骨架。
- **ECharts option 的公共片段**（axis tooltip 指针、堆叠柱样式、热图格子、小号轴字、tooltip 分隔线）进 `chartTheme.ts`；`CtxTrend` 自绘的提示和 `tooltipBase` 共用一个类。触发：加下一张图。
- **reset 已经做了的事不用再写类**：`border-0` / `bg-transparent` / `m-0` / `p-0` / `list-none` 共约 250 处是 UnoCSS preflight 已有的。
  机械删除，约 25 个文件；动之前先确认 `CtxTrend.vue` 里 `'bg-transparent ink-muted surface'` 这种互相冲突的类想要哪一个。触发：有空，且能对着真实数据截图比对。
- **中性叠层的 token**：surface 的 black 4% / white 5% 写在 `uno.config.ts`、`style.css`、`chartTheme.ts` 四处；另有 6/6、8/8、10/10、12/12 几档没有名字。
  触发：下一次调卡片或描边的深浅。做法：`--surface` / `--surface-strong` / `--hairline` 几个 token，uno 和图表都读它。
- **`TimeStamp` 加相对时间模式**：`fmtAgo` 被 7 处直接插进模板（没有 `<time>`、悬停看不到绝对时间），`fmtRelative` 只经 `TimeStamp` 用了一处。二选一。
- **`ProviderTag` 加只显示色点的模式**，替掉 6 处手写的"色点 + sr-only 名字"。
- **空 / 错状态**：`py-8 text-center text-sm ink-soft` 一类 27 处、整页失败和刷新失败横幅两页逐字相同，抽 shortcut 和 `LoadError`；会话页的失败现在没有重试按钮。
- **大文件按职责拆**：`commands.ts` 前 650 行是不依赖 Event 的 shell 程序名解析（对应后端 `programs.rs`），拆出来才好拿后端的用例对拍；`context.ts` 的估算、时间段可以独立。
  触发：web 有了测试之后（现在 `package.json` 没有 test 脚本）。
- **价格目录"就绪"的响应式信号**：`pricing.ts` 的 `loaded` 不是响应式，`ContextView` 用 `priced++`、`Dashboard` 把 `apply()` 调两次、`modelWindow.ts` 另有一个 `version`。统一成一个 epoch。
- **样例数据的花样**：`pnpm dev:sample` 的会话只有四种形状（每家一段 golden 样例）反复出现，没有 workflow 运行、长会话、上百个子 agent。
  触发：要对着样例调某个只在特殊会话上出现的界面。做法：往 `crates/harl-core/src/golden/` 加样例（口径守护的存档跟着更新），见 [adr/0005](adr/0005-sample-data-instead-of-mock.md)。
- **web 的格式化工具**：Rust 已由 rustfmt 定（[adr/0006](adr/0006-rustfmt.md)），web 没有（项目约定不用 prettier）。触发：定下用哪个工具（比如 oxfmt）。

## 待确认

要人拿主意、定了才能动的事。现在没有：第 1 轮留下的九条已在第 2 轮按维护者的判断定下并做完，过程见 [governance.md](governance.md)，
其中算得上架构决定的记在 [adr/0005](adr/0005-sample-data-instead-of-mock.md)、[adr/0006](adr/0006-rustfmt.md)、[adr/0007](adr/0007-session-family-and-failure-rules.md)。
