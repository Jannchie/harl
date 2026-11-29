# 架构治理进度

对代码库做的系统性降熵：每一轮扫描 → 定方案 → 迁完调用方 → 删旧实现 → 验证 → 加防回归约束。
决策在 [adr/](adr/)，推迟的和待确认的在 [backlog.md](backlog.md)。这里只记做了什么、怎么验证的、下一轮从哪开始。

## 第 1 轮（2026-11）

起点 `ba46423`（0.3.1）。全部提交在分支 `worktree-arch-entropy-cont` 上（前 6 个来自 `worktree-arch-entropy`，那边后来加的侧栏按时间分组也已合进来），没有合并到 master、没有推送。

### 做了什么

| 批次 | 提交 | 内容 |
|---|---|---|
| CLI 模块环 | `154595d` | capture 和终端输出助手搬出 `main.rs`；`serve` / `sync` / `update` 不再回头调二进制根 |
| 派生缓存 | `eb60dd4` | `derived.rs` 管 stats / head 缓存、预热、GC；`summary::build` 成为纯聚合；不认识的 provider 不再让整个汇总 500 |
| 存储层 | `43d3057` | `store` 不再依赖 `normalize`（core 里唯一的环）；"最新记录"规则、布局常量、存储总览各归一处；pack 登记一开始就拿写锁、连接配置统一、machine-id 读不了不再悄悄换新 |
| normalizer | `93295af` | 四个 normalizer 重复的助手合并；`Tool::failed` / `Event::compact_summary` / `Tokens::prompt`；pfh 的 cwd 规则回到 normalizer；收窄公开面 |
| serve 拆分 | `8c0144b` | `daemon`（常驻）/ `serve`（HTTP）/ `events`（事件流与 slim）；数据目录解析唯一；未知 `/api` 路由 404 |
| 口径守护 | `c470bd5` | `golden.rs` + 四家样例；clippy 清零 |
| CI 与架构检查 | `37e95f6` | `scripts/check-arch.mjs`、`pnpm check`、`.github/workflows/ci.yml` |
| web 死代码 | `91df04b` | 无引用的导出、没人读的汇总字段及其计算、永不执行的分支、8 个文案键 × 3 种语言 |
| web 逻辑归一 | `3f8cd5d` | 一个 `request()`、一个 `describe()`；`fmtDuration` 复用 `fmtMs`、删 `fmtCompact`；类别列表、turn 锚点、调用配对各一处；纯数据模块搬进 `lib/` |
| 设计系统死项 | `5d7f92a`、`09040f1` | 死 token / shortcut / 组件 prop；等宽字体栈只留 `style.css` 一份；选中底色跟随 `--accent` |
| mock | `a91d10c` | 工具类别直接读后端的表；pfh 请求头字段名；blobs 路由 |
| store 拆分 | `8337c89` | `store/{mod,manifest,derived}.rs`，纯移动 |
| worker 纯计算链 | `a3b395f` | `tokens` / `text` / `ctxSummary` / `fleetScan` 拆出；worker 不再带 vue、vue-i18n 和全部文案（未压缩 544 kB → 192 kB） |

### 怎么验证的

- `cargo test --workspace`：98 + 28 通过；`cargo clippy --workspace --all-targets -- -D warnings` 干净。
- 口径守护的存档 `golden/stats.json` 是用起点 `ba46423` 的代码和重构后的代码各算一遍、逐字节相同后才提交的：四家样例上统计结果没有变
  （样例覆盖 Claude Code 的 skill / 压缩摘要 / 1h 缓存、Codex 的 function / custom / 服务端工具调用、dsh 的 skill 与遮蔽式压缩、pfh 的成功与失败调用）。
- 独立复审：两个不带结论的审查 agent 分别对照起点代码读了 Rust 和 web 的全部改动；指出的问题都已修或记进任务池。
- `pnpm --filter harl-web typecheck` 通过；每次删字段、搬模块都靠它找漏掉的读者。
- `node scripts/check-arch.mjs` 通过；每条规则都用临时违规试过能报错。
- web 产物：设计系统清理前后对比 CSS，只少了被删的 token 和规则（Noto 字体的 `@font-face` 仍是 101 条，下载地址形式变了）。
- 浏览器冒烟（mock + 构建产物）：仪表盘图表、对话视图、上下文视图（含 worker 算的子 agent 数字）、turn 锚点跳转正常，控制台无报错。
- **没做到的**：这台机器上 `esbuild.exe` 写不了文件（`Access is denied`），压缩构建和 `vite dev` 都起不来；web 构建用的是
  `vite build --minify false --target esnext`（不经过 esbuild 的落盘路径）。正常的 `pnpm build` 没有在本机跑通过，CI 会跑。
  `ci.yml` 本身没有在 GitHub 上跑过；Linux / macOS 的编译也没有验证过。

### 行为上的变化（其余是纯重构）

- 不认识的 provider 的快照不进仪表盘汇总（以前是整个 `/api/summary` 500）。
- `machine-id` 读取出错或内容不合格式时报错退出（以前悄悄生成新 id / 写得进读不出）；空文件重新生成一个（以前把空串当 id 用，那份 manifest 读不出来）；
  两个进程同时第一次打开时用同一个 id（独占创建，后到的读先到的）。
- 主句柄遇到别的进程的写事务最多等 60 秒（以前 5 秒后报错）。
- `harl --data-dir X update` 判断服务是否在跑时用的是 X（以前忽略参数）。
- 路径上的 workspace 当 cwd 这条规则只对 pfh 的会话生效（以前对任何路径里带 `/.pfh/` 的会话都生效）。
- 汇总出错时进程内缓存不再清空，已算好的留着；被取代的旧条目在每次汇总开头淘汰。
- `/api/` 下不存在的路由回 404（以前回页面 + 200）。
- web：`font-mono` 和 JSON / 命令输出块（`payload-block`）改读 `style.css` 的 `--font-code`，和 `<code>` / `<pre>` 同一份字体栈
  （首选仍是 Berkeley Mono；以前这两处用的是 uno 里另一份回退顺序不同的栈）。
- web：对话视图用量小标签的数字写法和别处一致（`1,234` / `27.2k`，以前是 `1.2k` / `1.23M`）；超过 1000 小时的时长换成天；
  API 报错文案统一是"状态 — 响应体开头"（更新失败时以前只有响应体）。

## 第 2 轮（2026-11）：待确认的九条

第 1 轮合进 master（`7788002`，CI 通过）之后，任务池「待确认」里的九条交给维护者按自己的判断定。全部提交在分支 `worktree-pending-decisions` 上。

### 定了什么、做了什么

| 事项 | 决定 | 提交 |
|---|---|---|
| dsh / pfh 的 reasoning tokens | 进统计。先用本机数据核对过：dsh 590 步里没有一步超过 output；pfh 1719 步里 5 步略超，都带 `reasoningTokensEstimated`，所以截到 output。`STATS_VERSION` 16 | `617d374` |
| 文件归类和后端类别表脱节 | 后端表是权威，补上 web 认的名字；web 两处文件识别合成 `fileOps.fileCall`；命令日志的 shell 名单同样对着后端查（`check-arch`） | `617d374`、`37108a9` |
| `harl sync` 与 `pull = false` | 手动同步也听配置；`--pull-only` 明说要拉 | `ede124e` |
| 根会话 / 会话家族 | 一个父链遍历 `ancestryOf`：显示用"列表里最顶上的"，合计用"父链最顶上的 id（缺失的也算）" | `713adfb` |
| 上下文视图的失败口径 | `resultFailed` 一条规则，只对 shell 类工具认退出标记；仪表盘仍只看 status | `3e781d1` |
| `SessionRow.ctx_parts` | 用上：会话卡片「当前上下文」的悬停说明里列出组成 | `dae9c68` |
| mock 留不留 | 删。`pnpm dev:sample` 用现造的样例会话跑真后端 | `bbf8f1d` |
| Noto Sans SC 网络字体 | 去掉；栈里的名字留着，本机装了就用 | `6deb292` |
| Rust 格式化 | 用 rustfmt（120 / Max），一次性格式化，CI 检查 | `e83152e` |

### 怎么验证的

- `cargo test --workspace`：98 + 29 通过；`cargo clippy -D warnings`、`cargo fmt --all --check` 干净；`pnpm --filter harl-web typecheck`、`node scripts/check-arch.mjs` 通过。
- 口径存档升到 16 前后逐行对比：只有 dsh（72）和 pfh（7）的 reasoning 几处，别的没动。
- 格式化那个提交单独验证：前后 clippy 和测试结果一样。
- `check-arch` 新加的名单检查用一个临时的假名字试过会报错。
- 独立复审：一个不带结论的审查 agent 对照改动前的代码读了除格式化以外的全部提交。它指出并已修的：`str_replace_editor` 的 view 调用被折叠头算成"改了文件"；
  `job_output`（后台 shell 任务的输出，`[status: …]` 标记的真实来源）不在 shell 类里，失败会漏标；`node scripts/sample.mjs <目录>` 会把给的目录整个清掉；
  CRLF 的补丁在折叠头里丢文件；`check-arch` 的名单检查遇到双引号会静默通过。它指出而没有改的：同一个 usage 里同时有 `reasoning` 和 `reasoningTokens`
  时整份 usage 解析失败（本机三千多份样本里没有这种情况）；样例里 dsh 的会话没有工作目录。
- 浏览器里用 `pnpm dev:sample` 的数据（26 个会话，四家都有）看过：归档页最近列表只有根会话、副本不重复；仪表盘按 provider 的 reasoning 出了数
  （dsh、pfh 不再是 0）；卡片的上下文提示列出组成；会话页打开正常；未知 `/api` 路由 404。`resultFailed`、`ancestryOf`、`fileCall`（当时叫 `filesOfCall`）在页面里逐个用例调过。
- **没做到的**：这台机器上 esbuild 写不了文件，`pnpm build` 和带依赖预打包的 `vite dev` 仍然跑不了（验证时关掉了预打包）；
  去掉 Noto 字体之后的 CSS 体积、`pnpm dev:sample` 这条命令本身（它要起 vite）都没有在本机跑通过。Linux / macOS 没有验证。

### 行为上的变化

- 仪表盘模型表里 dsh / pfh 的"其中推理"有数了；所有会话的统计缓存重算一次（口径版本变了）。
- 只采集的机器（`pull = false`）手动 `harl sync` 不再拉别的机器的数据，并提示可以用 `--pull-only`。
- 归档页的"最近的会话"：同一会话的副本只出现一次；父会话不在列表里的子 agent 会出现。会话页的子 agent 列表同样不再重复副本。
- 上下文视图的失败数：shell 调用按统一的退出标记算（多认了 Codex 的 `Process exited with code N` 等）；非 shell 工具不再因为输出末尾恰好有退出标记而算失败。
- 对话视图折叠头的"读 / 改文件数"认的参数名和上下文视图一致了（多认 `filePath`、`target_file`、对象形式的 apply_patch）。
- 没装 HarmonyOS Sans / Sarasa / Noto 的机器上，中文回退到系统字体（以前会从 Google Fonts 拉 Noto Sans SC）。
- `pnpm mock` 没有了。

### 下一轮从哪开始

1. 「待确认」已清空。任务池里触发时机到了的先做：`service.rs` 的整理（CI 的 Linux / macOS 检查已经跑绿）。
2. web 的组件层还没动：排行表、类串、弹层骨架、reset 冗余类（都在任务池的 web 一节，附了触发时机和注意点）。
3. `SessionStats` 里没有读者的会话级聚合还在，下次升 `STATS_VERSION` 时带上。
