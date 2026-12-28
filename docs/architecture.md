# harl 架构

README 之外的实现细节：同步协议、仓库结构、API、统计口径、canonical 事件和存储格式。

## 多机同步协议

同步全程增量：

```
packs/<上传毫秒>-<hash>.pack        不可变、内容命名，只传对方没有的；键名带时间，拉的时候只列最近上传的
manifest/<机器>/seg/<偏移>.jsonl     每次推只传本机 manifest 新增的字节
manifest/<机器>/base.jsonl           段攒到 64 个合并成一份、删掉旧段（需要删除权限；没有也能用，只是段不收）
machines/<机器>.json
```

每台机器只写自己那份 manifest，多台同时推不冲突；拉的时候从本地已有的长度接着取字节，拼出来和对方的逐字节一致。
推的时候先 pack 后 manifest，拉的时候先取 manifest 再拉 pack 最后落盘，读到的记录引用的数据一定都在。
没有新数据时一轮只有几个列表请求（每台对端机器一个）；进程启动后第一轮、以及每 6 小时，会完整列一次 pack 兜底。
拉不拉听配置里的 `remote.pull`，后台循环和手动 `harl sync` 一样（只采集的机器设 `false`）；`harl sync --pull-only` 是明说要拉，不看配置。

## 仓库结构

```
crates/harl-core   库：hash / pack / store（raw 层）、event / normalize（canonical 层）、stats / composition / programs / places / resume（派生统计）
crates/harl        CLI 二进制，含 serve（axum；web 的构建产物用 rust-embed 嵌进去）
web                Vue 3 + Vite + TS + UnoCSS 的 UI：按项目分组的会话侧栏、对话 / 事件两种视图、用量仪表盘、年度报告
cloud              harl cloud 的服务端（Cloudflare Worker + D1）和它的 web app，见 cloud.md
ui                 两套界面（web、cloud/web）共用的设计 token、组件类和组件，见下面
docs/import.md     `harl import` 的文件格式和口径
docs/backlog.md    任务池：判断"到时候再改"的项（附触发时机）和等确认的事项
docs/adr/          架构决策记录
```

模块和依赖方向（箭头是"依赖"；`scripts/check-arch.mjs` 在 CI 里守着，加依赖要先改那里的表）：

```
harl-core   hash ← pack ← store          raw 层：不知道 provider，也不知道事件。store/ 下 manifest（记录与"最新"规则）、
                                         scan（切 chunk、接着读）、compact（合并小 pack）、derived（派生缓存表与 GC）是它的子模块
            event ← normalize ← resume   canonical 层：normalize 只用 store 的 Record
            event ← composition / programs / places ← stats ← resume

harl        main      只有 clap 定义、分发和各子命令的打印
            daemon    serve / agent 的常驻部分：监听 + capture、同步、预热、上传到 cloud、自动更新；有 UI 时起 serve
            serve     HTTP：路由、读句柄池、响应缓存、静态文件
            api       /api/status（serve、mcp、harl status 共用）和 /api/sessions 的形状
            mcp       MCP 的协议和只读工具；HTTP 挂在 serve 的 /mcp，stdio 是 harl mcp
            pricing   编进来的价目表和费用折算，只有 mcp 用
            search    会话搜索：全文索引（search.db）、分词、打分、片段；用词的计数；/api/search 和 mcp 共用，见下面「搜索」
            capture   扫描、存快照、文件变化信号        events   一个快照的事件流、slim 占位与原文
            derived   stats / head 的缓存、预热、GC     summary  仪表盘聚合（纯计算，不碰存储）
            head      会话头                            cloud    harl cloud 的客户端：要上传的小时桶（纯计算）、
            sync / update / service / config                     登录 / 登出、上传一轮。不碰存储，见 cloud.md
            term      终端输出约定                      common   harl 与 harlw 共用（数据目录、退出码……）
            repo      路径 → git 仓库（远端地址），结果记在数据目录的 repos.json；只读文件，不碰存储

web/src     locales ← i18n、api ← lib ← components ← views ← 入口（main / router / App）
            api.ts    契约类型和 fetch，不带界面文案；给人看的错误文案在 lib/errors.ts
            lib/      数据推导都在这里，components/ 下只有 .vue
            worker    fleet.worker → fleetJob → context / ctxSummary / fleetScan / pricing / tokens / text / group / api：
                      这条链是纯计算，不带 vue、vue-i18n 和文案；界面那一半在 ctxView.ts、fleet.ts、format.ts

roku-ui     两套界面共用的设计语言：npm 包 @roku-ui/vue（token、组件类、R* 控件、UnoCSS 预设），仓库 roku-ui/roku-ui-vue。
            通用的控件和样式在那边改，不在这里另写；用法看 node_modules/@roku-ui/vue/llms.txt
            默认深色，<html data-scheme="light"> 换浅色。web 的模板大多还是工具类的 shortcut（web/uno.config.ts），颜色读它的 token

ui/src      只有 harl 用、两套界面又共用的：热力图的颜色（heat.css）和分档（levels.ts）。它不认识用它的页面，不带文案和路由
```

本地按仓库归项目：会话列表（`/api/sessions`）和汇总（`/api/summary`）的每个会话带 `repo`（`crates/harl/src/repo.rs` 认的远端地址），
仪表盘和侧栏有它时按仓库分组和筛选（同一个仓库的各个 clone、worktree 是一项，项目键是 `git:` 加地址），没有就按工作目录。

```
pnpm install && pnpm build     # 构建 web/dist
cargo build --release          # 嵌入 dist；没构建过 web 时 build.rs 放一个占位页，cargo 不依赖 pnpm
pnpm dev                       # 前端开发：Vite（127.0.0.1:7462）代理 /api 到 127.0.0.1:7461，另开一个 harl serve
pnpm dev:sample                # 同上，但后端读现造的样例会话（scripts/sample.mjs），自己的数据目录和端口（7463），见 adr/0005
pnpm dev:cloud                 # 云端：接口是 Node 里跑的 Worker 代码加内存库（7465），页面是 vite（7464），见 cloud.md
pnpm check                     # 架构约束（scripts/check-arch.mjs）；CI 另跑 clippy -D warnings、cargo test、web 构建、cloud 的测试
```

API（都在 `/api` 下，JSON）：`version`（当前与最新版本）、`POST update`（下载新版本并重启，只接受同源请求）、`status`、`sessions`（每个源文件的最新快照，id 是 tree hash；带标题、父会话、工作目录和 agent 身份，见下面「会话列表」）、
`/api/` 下没有的路由回 404（错误体都是 text/plain），其余路径回页面。
`sessions/{id}/events`（canonical 事件数组；`?slim=1` 把图片、文件的 base64 换成占位 `harl:elided:<seq>:<序号>:<原长度>`，上下文估算不读 base64，折出来的数字不变）、`sessions/{id}/blobs/{seq}/{序号}`（占位的原文）、`sessions/{id}/raw`（原始 JSONL）、
`summary?tz=<分钟>&from=&to=&since=`（仪表盘：tokens / 费用 / 时间 / 工具，按天、按周×小时、按模型、按会话聚合；from/to 是本地日期、两端含，不给就是全部；`since` 是 RFC 3339 时刻，滚动窗口的起点，和 from 同时给时取更晚的；过滤在 turn 级做；`provider=`、`model=` 逗号分隔多选，provider 按会话过滤，model 按 turn 过滤、只计所选模型的 tokens，工具与墙钟时间按整轮计；`project=` 是换行分隔的项目键（路径可能含逗号）——cwd 小写、`/` 分隔、去掉结尾斜杠，空串表示拿不到 cwd 的会话，按会话过滤）。返回里的 `sessions` 是范围内每个会话的聚合，web 用它做会话排行，并按 cwd 归成项目。
洞察页用的几张表（都只从范围内的 turn 推导，过滤口径同上）：`by_tool` 每项带 `last_ts`、`sessions`；`skills`（skill 加载：`n`、`last_ts`、`sessions`、`path`、`source`）；
`programs`（shell 命令用到的程序：`n`、`failures`、`last_ts`、`sessions`）；`composition`（全部 prompt 按上下文组成拆成 system / tools / user / inject / skill / assistant / tool / other）。
`daily[]` 另带 `tools` / `skills` / `programs`（名字 → 次数）和 `composition`；`sessions[]` 另带同样的三张计数表、范围内的 `composition`，
以及不受范围影响的 `last_user`（最后一条人打的消息，单行、≤ 200 字符）、`ctx` / `ctx_parts` / `ctx_estimated`（会话末尾的上下文 tokens 及组成）。

### 会话列表

`/api/sessions` 的每一行来自会话头（`crates/harl/src/head.rs`：只读快照开头 40 行，按 tree 缓存，口径版本 `HEAD_VERSION`；Copilot Chat 要读整份，算统计时顺手把会话头也存下）。
内容里读出来的进缓存；只能从路径看出来的（路径上的父会话、pfh 的 workspace、workflow 的类别和 run 目录）每次现补——同样的内容可能出现在不同路径下。
workflow 的 journal（`subagents/workflows/wf_<run>/journal.jsonl`，看路径认）整份读，只用来给同一 run 目录的 agent 补 `label`，本身不进列表。

- `title`：第一句像样的用户提示的第一行（≤ 120 字符，`normalize::prompt_title`）。各家自己的包装由 normalizer 认（`LineNormalizer::wrapper_title`）：
  Claude Code 的 workflow harness 说明段（`[Workflow harness — …]`，取正文第一行；转述的用户请求只在没有算出来的任务时才用）和斜杠命令回显，
  Codex IDE 插件的 `# Context from my IDE setup:`（取 `## My request for Codex:` 下面的话）、`<user_action>` 和注入的上下文（AGENTS.md 等，跳过）；
  通用的再剥开头整块的 `<system-reminder>` 等、`<conversation_history>` 里的第一句 `<user>`、`<pasted_content>` 的第一行。
  斜杠命令（`/goal 继续…`）和 `<user_action>`（`/review`）只在找不到真正的提示时当标题，`/clear` 这类不带参数的跳过。
- `parent_session`：路径上看得出的优先（Claude Code 的 `subagents/`、pfh 的 `.sub-call_`）；其次是内容：Claude Code 子 agent 每行都带的
  `sessionId`（`isSidechain: true` 且不等于自己）、fork agent 首行 `fork-context-ref` 的 `parentSessionId`，Codex 的 `parent_thread_id`，dsh 文件头的 `parentSession`。
  Claude Desktop 的 ssh 镜像（`projects/ssh-<session>/`）把子 agent 平铺在一个目录里，只能靠内容；镜像里的 `workflow-agent-<id>.jsonl` 会话 id 记成 `agent-<id>`，和原文件对得上。
- `kind`：`main`、`subagent`、`fork`、`workflow`（workflow 脚本起的 agent），
  以及 provider 自己的类别：Codex 的 `source.subagent` 是字符串时原样给（`review`），dsh 是文件头的 `origin`。路径说的优先，哪里都没写的按有没有父会话分成 `main` / `subagent`。
- `label`：短名字。Codex 是 `thread_spawn` 的 agent 路径末段或昵称（带角色时 `昵称 · 角色`）；workflow agent 取同一 run 目录 journal 里 `started` 行的 `label`（`fix:creator`）。
  Claude Code Agent 工具起的子 agent 的 `description` 只记在父会话的 tool_result 里，要读整个父会话才拿得到，列表不读（Fleet 卡片读父会话事件时会用上）。
- `run` / `run_title`：同一次编排的分组键和组名，只在同一个根会话下面有意义。workflow agent 转述的用户请求（同一次运行里每个 agent 都一样）的哈希是 `req:<12 位>`，
  第一行是 `run_title`；没有转述的用 run 目录名 `wf_<id>`，平铺的镜像副本再退到发起它的 prompt（`prompt:<promptId>`）。
  同一 `session` 的几份副本取最可靠的那份（`req:` > `wf_` > `prompt:`，代码里是 `normalize::Run` 的 `RunSource` 顺序）。

父链只在 `web/src/lib/agents.ts` 的 `ancestryOf` 走一遍：要显示的根会话是列表里有的最顶上那个（父不在列表里的子 agent 自己当根），
要合计的会话家族按父链最顶上的 id 归（缺失的父也算），见 [adr/0007](adr/0007-session-family-and-failure-rules.md)。
web 侧栏和归档页只列根会话（父链拉平，子 agent 不论几层都收进根会话），同一 `session` 的几份副本只留 mtime 最新的那份；
展开后普通子 agent 直接列出，每次 workflow 运行一组。显示名统一走 `web/src/lib/agents.ts` 的 `sessionTitle`：`label` 优先，其次 `title`。

## MCP

`crates/harl/src/mcp.rs` 是 MCP 服务器的协议和工具，不管传输，两种传输把消息交给同一个 `mcp::handle`：

- HTTP：`harl serve` 的 `POST /mcp`。Streamable HTTP 的无状态用法：一条 JSON-RPC（或 2025-03-26 的一批）对一个 `application/json` 应答，
  不开 SSE、不发 `Mcp-Session-Id`；全是通知时回 202，`GET /mcp` 回 405。只在回环上听，不要登录，但校验 `Origin`：
  没有，或者是 localhost / 127.0.0.1 / [::1] 才放行，别的回 403（防 DNS rebinding）。`MCP-Protocol-Version` 给了但不认识的回 400。
  这之外 serve 的每个请求（页面、`/api/*`、`/mcp`）还要求 `Host` 是 IP 字面量或 localhost，否则 403：
  rebinding 时 Host 是攻击者的域名，挡住它，别的网页就读不走会话。
- stdio：`harl mcp`，一行一条消息，stdout 只走协议。直接打开存储读，不需要 serve 在跑，也不 capture。

协议版本认 2025-11-25、2025-06-18、2025-03-26，客户端要的不认识就回最新的。方法只有 `initialize`、`ping`、`tools/list`、`tools/call`。
工具全部只读（`readOnlyHint`），结果同时给 `content`（JSON 文本）和 `structuredContent`；参数错、找不到会话这类是工具结果里的 `isError`，
不认识的工具才是 JSON-RPC 错误。数据都出自仪表盘的同一处，不另算统计：

| 工具 | 来源 |
| --- | --- |
| `list_projects` | `summary::build` 的 `sessions` 按项目键合计（项目键同 `/api/summary`：`git:` 加仓库，或工作目录） |
| `list_sessions` | 同上的 `sessions`，按项目 / harness / 模型 / 时间过滤，分页；默认不列子 agent |
| `search_sessions` | `search`：对话内容加标题、最后一条用户消息、工作目录、仓库，最相关的在前；`match.seq` 交给 `read_session` 的 `around_seq` 就从命中处读起 |
| `read_session` | `events`：对话视图（消息、工具调用与结果、信号）或 slim 的 canonical 事件，分页，长字符串截断 |
| `usage_summary` | `summary::build` 的 totals / by_provider / by_model / by_tool，可按天 |
| `storage_status` | `api::status`（同 `/api/status`、`harl status`） |

费用由 `pricing` 折算，口径同页面（按天、按模型折算再相加，见下面「统计口径」）：`usage_summary` 的各处、会话和项目都带 `cost_usd`，没有价格的模型给 null 并列在 `cost.unpriced_models`，不当成 0 元。
价目表 `crates/harl/src/prices.json` 由 `pnpm --filter harl-web run prices` 用 llm-pricing 生成，编进二进制，运行时不联网；发版构建时刷新一次，拉不到就用仓库里的。
和页面的差别：分时价（DeepSeek 的峰谷）用一周的平均价；发版之后才出的模型在升级之前是未定价。
时间参数和 `/api/summary` 同义：`from` / `to` 是本地日期，另有 `since`（RFC 3339）和 `days`（最近 N 天）；时区默认取本机的，`tz_offset_min` 可改。
项目参数先按项目键精确匹配，对不上再按路径片段匹配，一个都对不上是错误（不当成"不限"）。

## 搜索

`crates/harl/src/search/`。`/api/search?q=&limit=&provider=`（`snippets=0` 不读片段）和 MCP 的 `search_sessions` 走同一个 `search::search`，
候选会话和元数据由调用方给。web 的侧栏搜索框显示它的结果（点进去带 `?at=<seq>`，会话页展开并滚到那一条），仪表盘的会话列表拿它补内容命中。

- 索引是数据目录下的 `search.db`，从快照推导，随时可以删，会重建；口径变了 `VERSION` +1 整个重来。和 index.db 分开，建索引不挡 capture。
  用 SQLite FTS5，不存原文也不存词的位置（`content=''`、`detail=none`），只回答「哪些事件里有这个词」；片段从快照现读那一行。
- 收 turn 的提问、消息、推理、工具名和工具的输入输出；输入输出里每个字符串只留头尾各 400 字符（整份文件内容、几 MB 的输出不收）。
  system prompt、hook、注入的上下文、Codex fork 重放的历史不收。
- 分词（`tokens`）：字母数字按标点断开，驼峰再拆，整段也留；中日韩切成相邻两字一组。
- 模糊：前缀；拼错一两个字母（4–7 个字母错一个，8 个以上错两个，首字母要对），只在这个词自己几乎没有命中时才找；
  中文两字组、多个词都是命中六成就算，但全部命中的会话够多时不再给部分命中的。
- 打分：少见的词重；用户说的 > 助手说的 > 推理和工具；几个词落在同一条消息里的加分；新的略微靠前；子 agent 的会话降权。
- serve 启动时在后台补齐（最近的会话先建），之后每次 capture 补一次，新快照是追加时只索引新行。`harl mcp` 自己也每五分钟补一次，
  靠 `search.lock` 保证同时只有一个进程在建。没建完时结果里的 `pending`（MCP 是 `not_indexed`）是还只搜得到元数据的会话数。

### 用词

`search/prose.rs`，页面 `/phrases`。`/api/phrases?who=ai|user&q=`（换行分隔，至多 8 个）按 天 × 模型 给出消息数和每个说法的次数，外加最近几处；`/api/phrases/common?who=&from=&to=` 是最常用的短句，
年度报告也用它；短句是对话原文，不画进分享图。分享图也不放项目、会话标题、工具和 skill 的名字，命令行程序只放公开的那些（`web/src/lib/yearCardLong.ts`）。

- FTS 不存原文和次数，数不了短语，所以人和 AI 说的话另存一份压缩的在 `search.db` 的 `prose` 表，查询时整个扫一遍（10 万条约 0.6 秒）。
- AI 只算主会话里发给人看的正文：推理、工具、压缩摘要、子 agent 不算。
- 用户只算自己打的字（`normalize::typed`）：harness 写的提示、IDE 上下文、粘贴块、超过 1000 个字符的消息不算。算在接着回复的那个模型上。
- 时间戳和长度都相同的消息只算一次：Claude Code 恢复会话时把旧消息原样抄进新文件。
- 不知道模型的不算：Codex 导入的别家会话没有模型，时间也都是导入的时刻。
- 不分大小写；头尾是英文字母数字时要在词的边界上（`just` 不算 `adjust`）。
- 常用短句是前后有停顿的一小段：中日文 2–8 个字，英文 2–4 个词；一条消息里说几遍算一次。用户行尾也算停顿，整条就是一句短话的原样算一个。

## 统计口径

`harl-core::stats` 从事件流算，每个快照的结果按 tree 缓存在 index.db（快照不可变，缓存永不失效；口径变了 `STATS_VERSION` +1 作废，见下面「存储」的派生缓存）。
活跃会话每次 capture 换一个 tree：serve 进程里留着最近改过的几个源文件读完时的 normalizer + 统计状态（`harl-core::resume`），新快照只是追加（旧 tree 的块是新 tree 的前缀）时只读新行接着算，结果和从头算逐字节一致；不是追加（改了旧行、半行写完）就从头算。没缓存的快照并行算。

- usage 每步取最后一份（Claude Code 同一 requestId 的每行都带快照，pfh 在 step_completed 上，dsh 在 assistant/message 上）。
  Codex 不写调用边界，一步从 usage 上报推断（`token_usage_record`，老版本是去重后的 `token_count`）；它的 input 含缓存，已换成不含缓存的口径。
- `/api/summary` 不带费用，只出 (model, tokens, 时间)（MCP 的费用见上面「MCP」）；费用由 web 端用 [llm-pricing](https://github.com/Jannchie/llm-pricing) 按各家一方 API 价折成**等价费用**（`web/src/lib/pricing.ts`）：目录来自 models.dev，联网拉不到用库内置快照；按天窗口算，峰谷价 / 历史价能对上。目录里没有的模型记为未定价，费用 0。
- `reasoning` 是 output 里的推理部分：Codex 的 `reasoning_output_tokens`，dsh / pfh 的 `reasoningTokens`（截到不超过 output：pfh 有时报的是估值）；Claude Code 不报。
- 工具调用失败只看 `Tool.status`（`Tool::failed`），不解析输出。会话页的上下文视图另认 shell 输出里的退出标记，所以它的失败数可以更多，见 [adr/0007](adr/0007-session-family-and-failure-rules.md)。
- 模型时间 = 一步最后一条 assistant 事件 − 这步开始前最后一个事件（含思考与流式输出）；工具时间 = tool_result − tool_call；
  turn 墙钟优先用显式时长（Claude Code `durationMs`），否则累加每段首尾之差。Claude Code 的 `stop_hook_summary` 结束一段，同一轮的下一条带时间戳的事件另起一段，不计中间等待后台通知的时间。回放的压缩摘要不把计时起点拨到上一条事件之前。都是从时间戳推的近似。
- 会话中断后再恢复，Claude Code 会给没返回的调用补一条结果（`[Tool call interrupted: the session ended before …`）、给没等到回复的消息补一条 `<synthetic>` 的 `No response requested.`，时间戳是恢复的时刻。
  normalizer 按这两种原文标成 `backfilled`，墙钟、模型、工具时间都只计到中断前最后一个事件；中断前那次调用实际跑了多久无从得知，记 0。不按间隔长短猜：正常返回的长命令、用户当场打断的照常计时。
- 同一台机器上的 Claude Code 日志有多份副本时（SSH 镜像、复制到另一个会话或项目目录下的同一份日志），只有会话 id（镜像里的 `workflow-agent-<id>` 就是 `agent-<id>`）和快照 tree 都相同才在会话视图和统计里合并，保留路径排在最前的一份；原始归档不变。
- shell 程序（`harl-core::programs`，算法移植自 dsh-context）：按 shell 语法切段（引号、heredoc、`$()` / 括号深度、注释；PowerShell 另认反引号、here-string、`<# #>`），
  每段剥掉重定向、`cd X &&`、`VAR=val` / export、包装命令（env、sudo、time、nohup、nice、timeout……）后取第一个词，去路径和 .exe；关键字、函数定义、子 shell 记作 `shell` / `pwsh`。
  一次调用里的程序去重后各计一次，调用失败记到每个程序的 `failures`。Codex 的 `shell_command` / `exec_command` 工作目录是盘符路径时按 PowerShell 解析。
- skill 加载（`harl-core::composition::SkillLoad`）：skill 工具的结果（名字取 `<skill_content name=…>`，没有就取参数的 `name` / `skill`）、dsh 的 `skill-invocation` 注入、
  Codex 的 `<skill>` 注入、Claude Code 的「Base directory for this skill:」（紧跟 Skill 工具结果时只补路径，否则是斜杠命令直接加载）。
  `source` 在汇总时按路径推断：`bundled:` 前缀、`/plugins/` 下、会话 cwd 下（project），其余算 user。
- 改动量（`harl-core::churn`）：编辑工具增删的行数、字符数，只算成功的调用，按结果所在的 turn 记。Claude Code 优先用结果里的 `toolUseResult.structuredPatch`
  （新建文件是 `type: create` 的 `content`），没有就看参数；`apply_patch` 的补丁也认嵌在 Codex shell / exec 里的（heredoc 或 JS 字符串）；
  dsh 不看 run_code 的代码，看它派发的嵌套调用（`tool/*-dispatch`）。shell 命令改的文件不计。
  按文件名和扩展名分语言（`churn::language`），认不出的归到 `Other`，临时目录里的文件归到 `Scratch`；路径不留。合计给 harl cloud 上传，语言不上传。`/api/summary` 的 `languages` 去掉了 `Scratch`，`Other` 单独放在 `other_lines`，年度报告用。
- 动到的地方（`harl-core::places`）：每个 turn 的工具调用碰了哪些目录，编辑和别的触碰分开计。只有 harl cloud 用它把 turn 归到项目
  （规则见 [cloud.md](cloud.md) 的「项目」）；仪表盘、会话列表和 MCP 仍按会话启动的目录归。路径不上传。
- 上下文组成（`harl-core::composition`）：重放事件流，口径同下面的上下文视图（七类、同样的字符估算和校准），每步在第一条模型事件之前拍快照，
  按这步的实际 prompt 校准后累加到 turn 的 `composition`；会话末尾另记当前上下文（最后一次请求的 prompt + 之后新增的估算）。
  和 web 的已知偏差：图片不估；快照点按 stats 的步边界（pfh 不带 assistant 角色的工具调用会晚一条）；都会在校准时被吸收（complete 时按比例摊开，否则落进 other）。
  模型过滤时 turn 的组成按所选模型的 prompt 占比等比缩小。

## 上下文视图

会话页的「上下文」视图（`web/src/lib/context.ts`、`components/ctx/`）移植自 dsh-context，但不依赖任何 harness 的运行时，只重放归档的 canonical 事件，六家 provider 通用（Copilot Chat 不记 system、工具 schema 和每次请求的 prompt，所以只有消息面，数字全是估算）：

- 上下文 = system prompt + 工具 schema + 消息面。消息面按事件顺序追加，压缩时移走（dsh 按 `shadowedSeqs` 逐条，其他整面换掉）；某次请求的快照拍在它第一条回复之前。
- 七类组成：system、工具 schema、用户消息、注入的上下文、skill、助手回复、工具结果。各家的来源：dsh 的 `request/header`、`system/message`、注入的 `user/message`；Claude Code 的 `prompt_snapshot` 与各种 attachment；Codex 的 developer 消息；pfh 的 `systemSections`。
- token 先按字符估（ASCII 4 字符 1 个、CJK 1.5 字符 1 个、每块 +4），再按 provider 报的 prompt（新输入 + 缓存读写）校准：system 和工具 schema 都在日志里时整体缩放，否则差额单列为「未记录」，不摊进别的类别。
- 压缩腾出的 token 用前后两次请求的实际 prompt 之差；费用按每次请求发生那一刻的价格折算。
- 文件活动从工具调用解析（Read / Edit / MultiEdit / Write / Grep / Glob、apply_patch、str_replace_editor、dsh `run_code` 里嵌套的调用），增删行按参数估；shell 命令不解析。

## canonical 事件

形状取自 preferred-harness 的协议日志：session → turn → step → message / tool_call / tool_result，
外加 request_header（模型这一步实际收到的上下文）和 meta。一行 raw 对一个事件，`prov.chunk` 指回那一行；Copilot Chat 和 pi 例外，见下面。

- 显式给的边界直接用（pfh、dsh 全部；Claude Code 的 `promptId`、`turn_duration`、`requestId`；Codex 的 turn），推断的在 `inferred` 里声明。
- 跨事件关系用 `links` 连边，normalizer 不合并不丢弃：`spawned`（Agent → 子会话）、`notifies`（后台任务通知 → 原调用）、`delivered_from`（SendMessage → 子会话收到的消息）、`replay_of`（Codex fork 重放的历史 → 父会话）。
- 没映射的字段原样留在 `ext`。

### 导入的统计

`harl import` 存进来的会话只有每轮的用量，没有事件（`harl-core::import`，格式见 [import.md](import.md)）。记录的 provider 是真正的来源，
所以按 source 开头的 `import:/` 认，取 provider 一律用 `normalize::of(rec)`，不直接 `by_name`。`normalize::live` 保证同一个会话有日志时只算日志。

### Pi

provider id `pi`，`normalize/pi.rs`，文件在 `~/.pi/agent/sessions/`。一条 assistant 消息可以带好几个工具调用，读出来后先由 `Provider::unfold` 拆成消息一行、每个调用一行，
所以事件的 `seq` 是拆开后的行号，`prov.chunk` 仍是原来那一行。turn 从 user 消息推断。`/fork` 抄来的父会话历史（比会话头还早的行）记为 `request_header`、`links: replay_of`，不计用量。
费用不用 pi 自己记的 `usage.cost`，和别家一样按价目表折算。

### Copilot Chat

VS Code 的 GitHub Copilot Chat（provider id `copilot-chat`，`normalize/copilot.rs`）。文件在 VS Code 用户目录（含 Insiders）的 `workspaceStorage/<hash>/chatSessions/`，没开文件夹的窗口在 `globalStorage/emptyWindowChatSessions/`。

- 两种格式：`.json` 是整个会话一个对象，每次保存整份重写；`.jsonl` 第一行是完整状态，后面每行改一处（设值、截断并追加、删除）。
  raw 层照旧按字节归档，分行切块去重；同一会话两种都有时只看 `.jsonl`。
- 都不是一行一事件，所以 `Provider::unfold` 先还原成完整会话，再改写成一行一事件，之后和别家走同一条路。
  `seq` 是改写后的行号，不是原文的行号；`prov.chunk` 是整份原文的 hash。改写要读整份，会话增长时不能接着算，每次从头算。
- 工作目录只在 `workspaceStorage/<hash>/workspace.json` 里，那个文件一起归档，但不算会话。旁边别的扩展存的东西不扫。
- 没有任何提问的会话照样归档，不进会话列表和统计。
- 用量当作未知：多数记录没有，少数新记录只报一轮里最后一次请求的 prompt，拼不出每次请求的用量，数字留在轮次结束事件的 `ext`。
  界面显示「–」，不算进费用、tokens 和命中率；MCP 的 token 和费用字段是 null。没有 `modelId` 的轮次，模型记 `unknown`。
- 工具什么时候返回一律不记，每一步的时刻只有较新的记录才有。统计里 `untimed` 是没有时间的步数或调用数，算平均时去掉；一多半的步没有时间时，年度报告不列工作时间。
- `insert_edit_into_file` 只记了改动片段，分不出增删，不计入改动量。子 agent 内部的调用记录里没有。

## 存储

数据目录 `$HARL_DATA_DIR` 或 `~/.harl`：

```
machine-id             本机标识（第一次打开存储时随机生成）
raw/machines/<id>.json 这个 id 是哪台机器：{id, hostname, os, updated_at}。主机名变了才重写
raw/manifest/<id>.jsonl 事实来源。只追加，每行 {v:3, provider, machine, source, tree, blob, size, lines, mtime, captured_at}；
                       每台机器只写自己的那份（旧的单文件 raw/manifest.jsonl 打开时自动拆开，原文件改名为 .migrated）
raw/packs/*.pack       chunk 实体。自描述、不可变、按内容命名
index.db               chunk hash → pack 位置（可由 packs 重建）；派生缓存（会话统计、会话头）
```

- dsh 的会话文件是 zstd 压缩的（`~/.dsh/sessions/<cwd>/<session>/session[.v3].jsonl.zstd`），按**解压后**的 JSONL 存：`size`/`blob`/`cat`/`check` 都是解压后的内容，磁盘上的大小另记在 `file_size`，只给 stat 跳过用。老会话迁到 v3 后旧的 `session.jsonl.zstd` 还在，raw 层照存，会话列表和统计只算 v3。
- 每条记录都带 `machine`，最新快照按 `(machine, source)` 取，所以多台机器的数据可以汇到一个存储里而不互相覆盖。machine-id 是随机串，靠 `raw/machines/` 认出是哪台机器；它和 manifest、packs 一样在 `raw/` 下，同步时一起走。
- source = 源文件的绝对路径，统一 `/` 分隔（Windows 也是），所以从不同 root 或相对路径扫到同一个文件只算一个。
- chunk = 一行（含 `\n`；末尾没换行的半行单独一块），blake3 寻址。JSONL 是追加写的，所以一次 capture 只存新增的行；fork/resume 复制的历史、未变的文件不重复存。
- tree = 一个文件快照的行 hash 列表，分两级：每 1024 个行 hash 拼成一块（32 KiB，也是 chunk），tree 是块 hash 的列表。文件只追加，所以再次快照时除最后一块外全部去重，增量只有新行 + 最后一块 + 顶层列表。`concat(tree 展开)` 逐字节等于原文件，`harl check` 就是验这个。记录的 `v` 决定 tree 编码：v2 是旧的平铺列表，仍能读；新记录都是 v3。
- pack = 若干 zstd 帧，每帧 ≤ 4 MiB 未压缩数据，帧头列出所含 chunk 的 hash 与长度。
- 接着读（`store::scan`）：常驻进程留着最近存过的源文件切到末尾时的状态（行、块的 hash 和流式的 blob hasher），文件只是追加时从旧结尾前 4 KiB 读起，对得上就只算新增的字节，tree 和 blob 与整份重算逐字节一致。更前面的内容被改过看不出来，所以接着读过的文件每 10 分钟整份读一遍核对，对不上就按改过的内容存新快照；安静下来之后也会补上这一次。
- 只是被碰过的文件（`touched` 表）：大小和修改时间与最新记录都一致就不读文件。修改时间变了、内容没变的（touch、复制、换机器）整份核对过一次后，新的修改时间记进 index.db 的 `touched`，之后和重启后都不再读。它不限个数：WSL 里几千个会话曾被一次性改了修改时间，记不全的每轮 capture 都重读一遍，一分钟二十来 GB。
- 合并小 pack（`store::compact`）：每次 capture 写一个 pack，一个活跃的月份有上万个几十 KiB 的文件。serve / agent 在后台把小于 4 MiB 的按登记顺序攒够 256 个或 64 MiB 就并成一个：逐个 chunk 核对 hash，新 pack 落盘后一个事务里切换索引、把旧的记进 `retired` 表，两分钟后才删旧文件。配了 `[remote]` 就不合并：远端按 pack 名认有没有传过，合并会让各台机器重传、再把旧的拉回来。
- 派生缓存 = index.db 的 `derived(kind, tree, v, json)`，主键 `(kind, tree, v)`：`kind` 是 `stats` / `head`，`v` 是各自的口径版本（`STATS_VERSION`、`HEAD_VERSION`），读只查当前版本。
  主键带 v，所以口径版本不同的两个进程（还开着的旧版 serve 和刚装的新版）各写各的行，不会互相 `INSERT OR REPLACE` 掉对方的、没完没了地重算。
  - 迁移：早期的库主键是 `(kind, tree)`。打开时（`Store::migrate_derived`，一个写事务）把旧表改名 `derived_legacy`、按新主键建表、只拷最新快照的行（旧主键下每个 (kind, tree) 一行，量就是会话数 × 2）；改名是瞬间的，几个 GB 的旧表不在打开时删。拿不到写锁就警告一下照旧用旧表，下次打开再迁。
    旧版二进制打开迁移后的库照常工作：它的 `CREATE TABLE IF NOT EXISTS derived` 是空操作，读按 `(kind, tree, v)` 查、写 `INSERT OR REPLACE INTO derived(kind, tree, v, json)` 都不依赖主键形状，在新主键下只替换同版本那一行；它不碰 `derived_legacy`。
  - GC（`Store::gc_derived`）：只留 kind 是本版本认识的、v 是当前版本、tree 是某个源现在的最新快照（`normalize::live`）的行，其余（旧版本、被新快照取代的 tree、不认识的 kind、`derived_legacy` 整张）都删。
    每批 512 行一个写事务，不长时间挡 capture；每批在写锁里先读行、再对 manifest 算最新快照——派生行总在它的快照进 manifest 之后才写——所以 GC 期间新 capture 的快照不会被误删。
    删的只是缓存：别的版本的进程下次要用时发现没有，重算再写一行，不会出错（两个版本长期同时开着时，对方的行每次 GC 删一遍、各重算一次）。
    serve 在启动那一轮预热（全部最新快照的 stats / head 都进了进程内缓存）之后做一次，之后每 6 小时一次；也可以手动 `harl gc`。
  - 删掉的行释放的页留在文件里给以后的写入复用，文件不变小。`harl gc --vacuum` 再 VACUUM 把空间还给文件系统：要把整个库重写一遍，慢，期间挡住写入；WAL 模式下重写的页先进 WAL，临时要再占约一份库大小的磁盘，完成后 checkpoint 并截断 WAL。所以只在显式命令里做。

实测（404 个文件，521.6 MiB）：首次 capture 3.5 s → 151 MiB（29%）；之后每次增量只存新行，一个活跃会话的变化通常是几十 KiB；`check` 2.3 s。大文件的固定开销也小：12 万行（8.6 MiB）的会话追加一行再 capture，只存 3 个 chunk、9.8 KiB（平铺 tree 时是 3.7 MiB）。升级后旧 v2 记录的文件第一次再变化时会一次性存全部块（32 B × 行数），之后才是这个量级。

