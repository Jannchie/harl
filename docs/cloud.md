# harl cloud：登录、统计上传、个人主页、报表、徽章与卡片、MCP

状态：前 5 个阶段和按项目的统计已实现（本地汇总和 `harl cloud preview`；服务端骨架、通行密钥账号、`harl cloud login`；上传；可见性、徽章和卡片；主页与报表；项目），2026-12-01 起部署在 <https://harl.jannchie.com>；本地 WebUI 里的登录入口是设计。

## 目标

- 在云服务上用通行密钥或 GitHub 注册账号；命令行在浏览器里确认一次就登录。
- 登录后把**统计汇总**定时上传到 harl 云服务。
- 云服务提供个人主页 `/u/<用户名>`、按时间范围的简易报表，以及可以放进 README 和自我介绍页面的徽章和 SVG 卡片。
- 哪些数字给谁看由用户分面设置：私有、凭链接、公开三级。

## 非目标

- **不上传会话内容**。原始会话仍走 `[remote]` 同步到用户自己的对象存储，与本服务无关。
- 不做排行榜和跨用户对比（以后再说，见“待定”）。
- 不保证数据真实：数据是用户自己上报的，可以伪造。徽章和主页只代表“本人声称”。

## 决策

| 决策 | 选择 | 理由 / 放弃的方案 |
| --- | --- | --- |
| 存储位置 | 自建服务 | gist 要高频改写，还做不了个人主页 |
| 上传内容 | 只传按小时汇总的数字 | 服务端不碰代码、路径、提示词，数据泄露的代价很小 |
| 身份 | 自己的账号：用户名 + 登录方式（通行密钥、GitHub，至少一种），没有密码 | 通行密钥的做法取自 tether，不依赖任何第三方。GitHub（OAuth App，不要任何 scope）是可选的第二种登录方式，也是主页上验证过的身份；没配 client id 和 secret 时整个关掉 |
| 命令行登录 | 对自己服务端的设备授权（RFC 8628 的形状） | 通行密钥只在浏览器里；不需要本地回调端口，SSH 远程机器上的 `harl agent` 也能登录，浏览器可以在另一台设备上 |
| 域名 | `harl.jannchie.com` | 通行密钥绑定域名（rpID 就是这个主机名，不放宽到 `jannchie.com`）；有用户注册之后不宜再换 |
| 服务端 | 一个 Cloudflare Worker + 一个 D1（TypeScript），代码在本仓库 `cloud/` | 免运维、近乎零成本，徽章走边缘缓存；前端已在用 `llm-pricing`，服务端可以直接复用来算费用。页面、接口、徽章同一个 Worker：通行密钥和 Cookie 都按域名算，同源就不用跨域 |
| 时间粒度 | UTC 小时桶 | 主页可以按访问者时区显示，也能支持“最近 24h”；按天分桶做不到 |
| 费用 | 服务端读取时计算 | 客户端只传 token；价格目录会更新，存 token 才能事后重算 |
| 徽章和卡片 | 徽章交给 shields 画，卡片自己画 | 徽章的样式参数是现成的生态；卡片（趋势、占比、热力图）没有哪个现成的服务能画，SVG 由 Worker 直接拼字符串，不引图表库 |
| 命令 | 都在 `harl cloud` 下面：`login` / `logout` / `preview` | 顶层的 `harl login` 说不清登录的是什么（`[remote]` 的对象存储也有凭据）；放在一组里 `harl cloud --help` 就是这个功能的说明 |
| 上报哪些机器 | 本机看得到的全部机器，行里带各自的 machine；自己上报过的机器以它自己为准 | 只采集的远程机器（`harl agent`）不用逐台登录；规则见「客户端什么时候传」 |
| 可见性 | 分面设三级：私有 / 凭链接 / 公开 | 一个"主页公开"开关太粗：想放 tokens 徽章的人不一定愿意公开模型分布和作息 |
| 先做什么 | 先做客户端的汇总和预览，再做服务端 | 上传内容是整件事的契约，也是用户最在意的隐私边界；它不依赖域名、技术栈这些没定的事 |

## 架构

```
本机 harl ──(小时桶 + 机器令牌)──────────┐
浏览器 ────(通行密钥 → Cookie)──────────┼──▶ Worker ──▶ D1
README ──▶ shields.jannchie.com ──(取 JSON)─┤
README ──(卡片的 SVG)──────────────────────┘
```

`cloud/src` 分四块，SQL 只在 `db.ts` 里：

| 模块 | 负责 |
| --- | --- |
| `auth` | 通行密钥注册和登录、GitHub 登录和绑定、恢复码、设备授权、会话、机器令牌 |
| `ingest` | 校验上传、整桶覆盖；"自己上报的机器为准"只在这里判断 |
| `read` | 按范围汇总、折算费用、按可见性过滤；主页、报表、徽章、卡片都只从 `summarize` 这一个出口取数，它拿到的就是访问者看得到的那几个面 |
| `db` | 全部 SQL |

没用 KV、队列、Durable Objects：挑战、设备码、会话、限流计数都在 D1 里，过期的行由每天一次的定时任务清掉。

两种凭据不混用：

| 凭据 | 谁拿着 | 能做什么 |
| --- | --- | --- |
| 会话 Cookie（`__Host-harl`，HttpOnly） | 浏览器 | 账号的一切：管理通行密钥、GitHub 和机器、可见性、删号 |
| 机器令牌（`Authorization: Bearer harl_…`） | 一台机器上的 harl | 上传、看自己的状态、吊销自己 |

带 Cookie 的写请求要求 `Origin` 就是本站：`*.jannchie.com` 的别的站点在浏览器看来是同站，SameSite 挡不住它们。

测试不经过 wrangler：`cloud/test` 用 Node 自带的 SQLite 实现 D1 用到的那几个方法，直接调 Worker 的 `fetch`；通行密钥用一个软件认证器走真的 WebAuthn 校验。

## 认证

### 账号

- 注册：用户名（3–20 位小写字母、数字、下划线，就是 `/u/<用户名>`）加一把通行密钥，或者用 GitHub 授权后挑一个用户名（预填 GitHub 登录名的小写，连字符换成下划线）。没有密码。
- 用通行密钥注册时给一次**恢复码**（4 段 × 5 位），服务端只存 sha256。所有通行密钥都丢了的时候，凭用户名和恢复码绑一把新的，同时换发新的恢复码。
  只用 GitHub 注册的账号没有恢复码（GitHub 账号就是它的恢复手段），第一次加通行密钥时才给。
- 登录方式至少留一种：没绑 GitHub 时最后一把通行密钥不让删；没有通行密钥时 GitHub 不让解绑。
- 会话 Cookie 不等于全部权限：加、删通行密钥，绑定、解绑 GitHub 和删号都要当场确认身份。有通行密钥的账号做一次通行密钥断言；
  只用 GitHub 的账号去 GitHub 重新授权一次，回来后这个会话 5 分钟内可以做**一次**敏感操作。只拿到 Cookie 的人加不了新的登录方式，变不成长期的接管。
- 删掉一把通行密钥、或者用恢复码恢复之后，这个账号别处的登录全部退出。
- 会话令牌 32 字节随机数，服务端只存 sha256，30 天过期。

### GitHub

OAuth App 的授权码流程，带 PKCE（S256），不要任何 scope：只用公开资料里的数字 id 和登录名。换到的令牌查完用户就吊销，不存。
账号按数字 id 认 GitHub，GitHub 上改了名，下次登录或确认时更新显示的登录名。

- `state` 32 字节随机数，服务端存 sha256、PKCE 的 verifier、目的、发起的账号和回到哪个页面，10 分钟过期，用一次就删。
  同一个 `state` 还种在 HttpOnly Cookie（`__Host-harl-gh`）里，回调时两边对得上才认：别人拿自己的授权码骗你的浏览器打开回调，Cookie 对不上，登不进他的账号。
- 目的有三种：`login`（已绑定的直接登录；没有账号的记下 GitHub 身份 30 分钟，回登录页挑用户名，凭 `__Host-harl-gh-signup` Cookie 认人）、
  `link`（给当前账号绑定，发起前要确认身份，所以是 POST）、`reauth`（只用 GitHub 的账号做敏感操作前的确认，GitHub id 必须是这个账号绑的那个）。
- 绑定和确认的回调要求浏览器还登着发起的那个账号。一个 GitHub 账号只能绑一个 harl 账号。
- 主页上显示绑定的 GitHub 登录名，本人可以在设置里关掉。

部署要配的：GitHub 上建一个 OAuth App，回调地址 `https://<域名>/v1/auth/github/callback`；`wrangler.jsonc` 的 `vars` 里写 `GITHUB_CLIENT_ID`，
`wrangler secret put GITHUB_CLIENT_SECRET` 放密钥。两样都有才开启，`GET /v1/auth/config` 告诉页面开没开。

### 命令行：`harl cloud login`

1. `POST /v1/device { machine_id, machine_name }` → `{ device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval }`。
2. 打印网址和 `user_code`，尝试打开浏览器。浏览器可以在任何设备上。
3. 用户在 `/device?code=…` 页面上用通行密钥登录，看到是哪台机器在请求，点确认（或拒绝）。
4. 命令行按 `interval` 轮询 `POST /v1/device/token { device_code }`：没确认是 `authorization_pending`，问得太勤是 `slow_down`，过期是 `expired_token`，拒绝是 `access_denied`；
   确认后拿到 **机器令牌**（`harl_` + 32 字节随机数，服务端只存 sha256）。设备码只能换一次。
5. 客户端把令牌写进 `<数据目录>/cloud.json`（Unix 下权限 0600）。

- 每台机器一个令牌：同一个账号下同一台机器再登录一次，旧令牌作废；换了账号或换了服务，旧令牌由客户端在登录成功后顺手吊销。在设置页删除机器，它的令牌一起吊销。
- 服务端给的确认页地址要交给系统去打开、授权码要打到终端上，客户端先查一遍：地址必须是 https（或回环上的 http），控制字符去掉；轮询时一次没问成（断网、网关出错）接着问，到期才算失败。
- `harl cloud logout` 调 `POST /v1/auth/revoke` 吊销令牌，再删除本地凭据。服务端连不上也照样删本地的。
- 机器名默认是 `machine-<id 前 6 位>`（不用 hostname），在设置页改。

### WebUI（第 6 阶段）

浏览器始终拿不到机器令牌。本地 `harl serve` 提供下面这些接口，由它代为执行上面的流程：

- `POST /api/cloud/login` → `{ user_code, verification_uri, expires_in }`
- `GET  /api/cloud/login/poll` → `pending | ok { username } | expired | denied`
- `POST /api/cloud/logout`
- `GET  /api/cloud/status` → 登录身份、是否开启上传、上次上传时间和错误

## 上传

### 数据模型

上传的数据分两张表，主键都包含 `machine_id`，所以多台机器的数据可以相加而不重复计数：

- **usage**：键为 `(machine_id, hour, provider, model)`，字段有 `steps`、tokens（`input / output / cache_read / cache_write / cache_write_1h / reasoning`）和 `model_ms`。
- **activity**：键为 `(machine_id, hour, provider)`，字段有：
  - `sessions_started`：按会话第一个带时间的 turn 归到小时，保证可以相加；不按“活跃会话数”统计，因为跨小时的活跃会话无法相加。一个 turn 都没有的会话不计，和仪表盘的会话数同一口径（子 agent 的会话文件也各算一个）。
  - `turns`、`tool_calls`、`tool_failures`、`wall_ms`。
  - `lines_added`、`lines_removed`、`chars_added`、`chars_removed`：编辑工具增删的行数和字符数（`crates/harl-core/src/churn.rs`）。
    只算成功的调用。Claude Code 用结果里实际落盘的 diff（覆盖写的 Write 也有）；其他 harness 看调用参数：
    `old_string` / `new_string` 一类去掉首尾相同的行后计差，`apply_patch` 的补丁按 `+` / `-` 行计（含 Codex 在 shell 和 exec 里嵌的补丁），
    dsh 按 run_code 派发的嵌套调用计。字符按 Unicode 字符计，不含换行，不含补丁的上下文行。
    看不到的：覆盖已有文件的写入没有旧内容时只记新增；agent 用 shell 命令（sed、脚本）改的文件不计；临时目录里写的文件和仓库里的一样计。

归属规则：一个 turn 的全部 token 和计数都记到该 turn `ts` 所在的小时。跨整点的 turn 不拆分，没有 `ts` 的 turn 不计。
这和本地仪表盘是同一口径，所以全部桶加起来等于不带过滤的 `/api/summary` 合计（`crates/harl/src/cloud/rollup.rs` 的测试守着）。

**不上传**：路径、session id、提示词、工具名与参数（改动量只是四个数，不带文件名和内容）（MCP 工具名里带服务器名）、skill 名（自定义 skill 名可能暴露私有信息）。机器名默认是 `machine-<id 前 6 位>`，不用 hostname，用户可以自己改。

**项目名默认也不上传**。只有用户在本地配置里逐个点了名的项目才带着他起的那个名字上传，多出两张按项目的表（见「项目」）；不属于这些项目的 turn 只进上面两张表的合计。

`harl cloud preview` 不联网，打印将要上传的内容的摘要（按机器、按模型各一张表，点过名的项目再加一张）；`--json` 是原样的请求体。上传的东西只从 `cloud::rollup` 这一个函数出来。

### 协议

`POST /v1/ingest`，请求头 `Authorization: Bearer <机器令牌>`：

```json
{
  "schema": 3,
  "stats_v": 19,
  "usage":    [{ "machine": "…", "hour": "2026-10-14T09:00:00Z", "provider": "claude-code", "model": "claude-opus-5-5", "steps": 12, "tokens": { … }, "model_ms": 81234 }],
  "activity": [{ "machine": "…", "hour": "2026-10-14T09:00:00Z", "provider": "claude-code", "sessions_started": 1, "turns": 4, "tool_calls": 30, "tool_failures": 1, "wall_ms": 610000, "lines_added": 120, "lines_removed": 18, "chars_added": 4310, "chars_removed": 602 }],
  "project_usage":    [{ "machine": "…", "hour": "…", "project": "harl", "provider": "…", "model": "…", "steps": 9, "tokens": { … }, "model_ms": 60000 }],
  "project_activity": [{ "machine": "…", "hour": "…", "project": "harl", "provider": "…", "sessions_started": 1, "turns": 3, "tool_calls": 22, "tool_failures": 0, "wall_ms": 480000, "lines_added": 80, "lines_removed": 9, "chars_added": 2950, "chars_removed": 301 }],
  "empty":    [{ "machine": "…", "hour": "2026-10-13T22:00:00Z" }]
}
```

- `schema` 是这份格式的版本；`stats_v` 是算出这些数字的统计口径版本（`STATS_VERSION`）。
- `schema: 3` 的活动行（`activity` 和 `project_activity`）多了四个改动量，必须带。`schema: 1`、`2` 的旧客户端照收，改动量记 0；
  客户端升级后 `stats_v` 变了、每个小时的行也变了，会把全部小时重报一遍，历史随之补齐。
- `schema: 2` 多了 `project_usage` 和 `project_activity`：行的形状和上面两张一样，多一个 `project`，只含归到点过名的项目的 turn。
  `usage` / `activity` 照旧是全部会话的合计，按项目的行是它的一部分，不是另外加上去的。同一个桶里按项目的行也是整桶覆盖。
  各项目的行加起来，每个数都不能超过合计里对应的那一行（同一个机器、小时、provider、模型），也不能没有对应的合计，不然整个请求不收。
  `schema: 1`（不认识项目的旧客户端）照收：它推的桶里没有按项目的行，整桶覆盖时桶里原有的也清掉——
  一个桶的合计和它按项目的行永远出自同一次上传。
- 语义是**整桶覆盖**，不是累加：请求里出现的每个 (机器, 小时)——不管是在 `usage`、`activity` 还是 `empty` 里——先清空再写入。
  客户端每次都用本地全量数据重算一个桶，所以重复推送、断线重推都是幂等的；一个小时要带上这台机器在这个小时的全部行。
- `empty` 是以前推过、现在什么都没有了的小时：只清空。可以不带。
- 应答是 `{ "hours": <收下的桶数>, "dropped": [{ "machine": "…", "reason": "self_reported" | "older_stats" }] }`。`dropped` 见下面「替别的机器上报」。
- 上限：一次请求最多 500 个桶、5000 行（四张表加起来）、1 MB，一个桶里最多 64 行用量、256 行按项目的用量；每个令牌每分钟 30 次；一个账号下最多 200 台机器、200 个项目。
  超了分别是 `too_many_hours`、`bad_payload`、`too_large`、`bad_payload`、`slow_down`（429）、`too_many_machines`、`too_many_projects`。
  这些只是防着写坏的客户端和随手的滥用，账号级的存储配额还没做。
- 小时必须是 UTC 整点，不早于 2020 年、不晚于明天；数字都是非负整数。不合格的整个请求不收（`bad_payload`），格式版本不认识是 `bad_schema`。
- 两端的测试对着同一份样例请求体：`cloud/contract/upload.sample.json`。

### 客户端什么时候传

- `serve` 和 `agent` 登录着就每 5 分钟推一轮（`daemon.rs` 的 `cloud_loop`），和 `[remote]` 的同步无关。每轮都重新看凭据，登录、登出之后不用重启。
  `harl cloud upload` 是手动推一轮，走的是同一个函数。
- 每轮从全部最新快照重算全部桶（`rollup` 是纯计算，很快），算每个桶的内容哈希，和 `cloud-state.json` 里上次推上去时的比，只推变了的。
  这份状态只是省流量用的：删了、或者换了账号，就全部重推一遍。
- 首次登录就是全部都没推过：按时间倒序分批推（一批 400 个桶），主页先有最近的数据。每推完一批就落盘，中途断了或被限流了，下一轮接着推剩下的。
- 上传本机能看到的**所有机器**的记录，包括通过 `[remote]` 拉下来的，`machine` 字段取记录本身的值。因为主键包含 machine，同一账号下两台机器都上传同一份数据也只是覆盖成相同的值。

### 替别的机器上报

替别的机器上报的数据可能是旧的（还没拉到它最新的会话），会把那台机器自己刚报的新数覆盖掉。所以服务端记着每台机器有没有**用自己的令牌上报过**（`machines.self_reported`）和它现有数据的统计口径（`machines.stats_v`），只在 `cloud/src/ingest.ts` 一处判断：

- 令牌所属的机器报自己的数据：永远收，口径以它为准。
- 别的机器替它报：它自己报过就不收（`self_reported`）；没报过的（只采集、没登录的机器）谁报都收，但 `stats_v` 比已有数据旧的不收（`older_stats`）。

客户端收到这两种应答之后一天内不再替那台机器报（记在 `cloud-state.json` 的 `skip` 里），不然每一轮都会把同一批桶原样重推一遍；
一天后再试一次——那台机器可能已经登出了，这边也可能已经升级了。

## 服务端

### 路由

| 路由 | 凭据 | 说明 |
| --- | --- | --- |
| `POST /v1/auth/passkey/register/options`、`…/verify` | – | 注册：用户名 + 通行密钥，返回恢复码 |
| `POST /v1/auth/passkey/login/options`、`…/verify` | – | 通行密钥登录 |
| `POST /v1/auth/recover/options`、`…/verify` | – | 用户名 + 恢复码，绑一把新的通行密钥 |
| `GET  /v1/auth/config` | – | `{ github }`：GitHub 登录开没开 |
| `GET  /v1/auth/github/start?purpose=login\|reauth&next=` | – / 会话 | 302 到 GitHub 授权页；`reauth` 要会话 |
| `GET  /v1/auth/github/callback` | – | GitHub 跳回来：登录、挑用户名、绑定或确认，再 302 到 `next`；出错带 `?error=` |
| `GET` / `POST /v1/auth/github/signup` | 待注册的 Cookie | 看 GitHub 登录名和建议的用户名；`{ username }` 建账号并登录 |
| `POST /v1/auth/logout` | – / 会话 | 有会话就结束它，没有也回成功 |
| `POST /v1/auth/revoke` | 令牌 | 吊销当前令牌 |
| `POST /v1/device`、`POST /v1/device/token` | – | 设备授权：要码、换令牌 |
| `GET  /v1/device/grant?code=`、`POST /v1/device/approve` | 会话 | 确认页：看是哪台机器、确认或拒绝 |
| `GET  /v1/me` | 会话 / 令牌 | 会话：资料、通行密钥、机器列表（每台有多少小时的数据）、已上传数据的概况；令牌：用户名和这台机器 |
| `DELETE /v1/me` | 会话 + 确认 | 删除账号和全部数据 |
| `POST /v1/me/passkeys/options`、`DELETE /v1/me/passkeys/{id}` | 会话 + 确认 | 开始加一把、删一把 |
| `POST /v1/me/passkeys/verify` | 会话 | 加通行密钥的第二步（流程是上一步开的）；没有恢复码的账号这时拿到恢复码 |
| `POST /v1/me/github/link`、`DELETE /v1/me/github` | 会话 + 确认 | 开始绑定（回 `{ url }`，页面跳过去）、解绑 |
| `PATCH /v1/me/machines/{id}`、`DELETE /v1/me/machines/{id}` | 会话 | 改机器名；删除一台机器的数据并吊销它的令牌 |
| `POST /v1/ingest` | 令牌 | 上传，见「协议」 |
| `PATCH /v1/me` | 会话 | 修改可见性：`{ visibility: { 面: 级别 } }`，整份替换；`{ projects: { 项目名: 级别 } }` 改项目的，只改提到的那几个；`{ github_shown }` 主页上显示不显示 GitHub |
| `POST /v1/me/read-key` | 会话 | 生成或重置只读 key |
| `GET  /v1/users/{username}/summary?range=&tz=&key=&project=` | – / key / 会话 | 汇总，只含访问者看得到的面；本人带 `as=public` 是预览别人看到的样子。`project` 只算一个项目（徽章和卡片的地址也认） |
| `GET  /badge/{username}/{metric}.json?range=&tz=&key=&lang=` | – / key | shields endpoint |
| `GET  /badge/{username}/{metric}.svg?range=&tz=&key=&lang=` | – / key | 302 到 shields.jannchie.com 渲染上面那份 JSON |
| `GET  /card/{username}/{kind}.svg?range=&tz=&key=&theme=&lang=&chart=&mode=&scale=` | – / key | 自己画的 SVG 卡片 |

MCP 和它的 OAuth 端点见「MCP」：`POST /mcp`、`/.well-known/oauth-protected-resource[/mcp]`、`/.well-known/oauth-authorization-server`、`POST /oauth/register`、`/oauth/token`、`/oauth/revoke`，
确认页背后的 `POST /v1/oauth/request`、`/v1/oauth/approve`（会话），设置页的 `GET /v1/me/apps`、`DELETE /v1/me/apps/{id}`（会话）。

页面是同一个 Worker 发的单页应用（`cloud/web`），除了上面这些前缀，其余地址都回它的 `index.html`：`/` 首页（介绍和安装）、`/overview` 概览、`/u/{username}` 主页、`/embeds` 徽章与卡片、`/machines`、`/settings`、`/login`、`/device`、`/authorize`。

"确认"是请求体里带一次通行密钥断言（`flowId` + `response`），或者这个会话刚用 GitHub 确认过（什么都不带）；都没有回 `reauth_required`。

错误体统一是 `{ "error": "<代码>" }`，给人看的文案在前端和命令行各自的词典里。

### D1 表结构

迁移在 `cloud/migrations/`，一个阶段加一份。账号这部分（`0001_init.sql`）：

```sql
users         (id AUTOINCREMENT, username UNIQUE, webauthn_id UNIQUE, recovery_hash, created_at)
passkeys      (id PK,  user_id, public_key, counter, transports, label, created_at, last_used)
sessions      (token_hash PK, user_id, expires_at)
flows         (id PK, kind, challenge, username, webauthn_id, user_id, expires_at)   -- 一次通行密钥流程，用一次就删
device_grants (device_hash PK, user_code UNIQUE, machine_id, machine_name, user_id, status, expires_at, polled_at)
machines      (user_id, id, name, created_at, last_seen, PRIMARY KEY (user_id, id))
tokens        (hash PK, user_id, machine_id, created_at, last_used)
attempts      (key, minute, n, PRIMARY KEY (key, minute))                             -- 限流计数
```

统计这部分（`0002_stats.sql`；同一份迁移给 `machines` 加了 `self_reported` 和 `stats_v` 两列）：

```sql
CREATE TABLE usage (
  user_id INTEGER NOT NULL, machine_id TEXT NOT NULL, hour INTEGER NOT NULL,  -- unix 秒，整点
  provider TEXT NOT NULL, model TEXT NOT NULL,
  steps INTEGER, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
  cache_write_1h INTEGER, reasoning INTEGER, model_ms INTEGER,
  PRIMARY KEY (user_id, machine_id, hour, provider, model)
);
CREATE TABLE activity (
  user_id INTEGER NOT NULL, machine_id TEXT NOT NULL, hour INTEGER NOT NULL, provider TEXT NOT NULL,
  sessions_started INTEGER, turns INTEGER, tool_calls INTEGER, tool_failures INTEGER, wall_ms INTEGER,
  lines_added INTEGER, lines_removed INTEGER, chars_added INTEGER, chars_removed INTEGER,  -- 0005_churn.sql，默认 0
  PRIMARY KEY (user_id, machine_id, hour, provider)
);
```

可见性（`0003_visibility.sql`）给 `users` 加两列：`visibility`（JSON，面 → `link` / `public`，没写的面是私有）和 `read_key`（只读 key，**明文**）。
只读 key 不像机器令牌那样只存哈希：制作页要一直能拼出带 key 的地址，而它只能读本人已经设成"凭链接"的面，泄露了重置就行。
同一份迁移加了价格表 `prices (model PK, schedule, updated_at)`，见「费用与缓存」。

按项目的统计（`0004_projects.sql`）：`project_usage`、`project_activity` 和 `usage`、`activity` 同形，键里多一个 `project`（不分大小写）；
`projects (user_id, name, level, created_at)` 每个项目一行，存它的可见性。另起表而不是给原来两张表加列：合计照旧从原表读，
不用在每次汇总时把各个项目再加一遍，也不用重建表来改主键。

GitHub（`0006_github.sql`）：`users` 加 `github_id`（唯一）、`github_login`、`github_shown`；只用 GitHub 注册的账号 `recovery_hash` 是空串。
`sessions` 加 `fresh_until`（GitHub 确认的时效，用一次清零）。另有 `oauth_states`（一次授权）和 `github_signups`（认过 GitHub、还没挑用户名），都短期，定时清理。

几条靠测试守着的不变式（独立审查指出的问题修成了这样，改这部分代码前先看）：

- **用户 id 不复用**（`AUTOINCREMENT`），并且会话、通行密钥、令牌写入和读出时都确认账号还在。
  别的表都按 `user_id` 认人；删号和登录撞上时可能留下指着旧 id 的行，id 一旦发给下一个注册的人，他就继承了那条会话。
- **注册是一个事务**：账号和第一把通行密钥要么都有要么都没有。凭证 id 是认证器自己定的，撞上已有的就整个不建。
- **换令牌是一个事务**：建机器、作废旧令牌、发新令牌、删授权一起做，授权只能取走一次。
- **恢复码只按 IP 限流**：它有约 99 位熵，不怕猜；按用户名限流会让任何人都能把别人的恢复锁死。
- **可见性的三条**（见「可见性」和「费用与缓存」）：别的面不比合计更开放；看不到活动面的人只能问粗的范围；本人的应答（包括 `as=public` 的预览）不进公共缓存。

数据量估算：重度用户每天 24 小时 × 3 个模型，一年约 2.6 万行 usage，在 D1 的承受范围内。以后需要再加按天的物化表。

### 费用与缓存

- 费用在读取时用 `llm-pricing` 按 `(model, tokens)` 折算，口径和本地 dashboard 一致，都是“等价 API 价，不是账单”。
- 价格有两层：`llm-pricing` 包里带的快照，和盖在它上面的 `prices` 表。快照是发包那天的，新模型不在里面，只靠它的话费用会少算一大截；
  Worker 里又不便每次请求都去拉在线目录，所以由 CI 每天（`cloud-prices.yml`）和每次发布之后跑 `cloud/scripts/prices.ts`：
  列出 `usage` 里出现过的模型，从在线目录查到价格的写进 `prices`。两层都没有的模型算“未定价”，它的 token 数单独报出来，不混进费用。
- 公开的应答（别人看的汇总、徽章的 JSON、卡片）带 `Cache-Control: public, max-age=300`，并进 Cache API 缓存 5 分钟；徽章的 JSON 里另设 `cacheSeconds: 300`，shields 那边也会缓存。
  所以改可见性、重置 key 最多 5 分钟后才在外面生效。本人看自己（包括 `as=public` 的预览）不进缓存。
- 缓存键是规范化过的：小写的路径加上决定应答的那几个参数（范围、时区、key、语言，卡片再加主题）。多带一个没用的参数、换个大小写不会各占一份。
- 没命中缓存的请求要过两道限流。一次汇总要扫这个账号在范围里的全部行，不拦的话换着参数刷就能把 D1 的读配额耗光。
- 第一道是 `READS` 绑定（标称每分钟 120 次），不碰数据库，用来在洪水到库之前挡掉它。按什么算分三种：
  - 页面的汇总接口按来源（IPv4 一个地址，IPv6 一个 /64）；
  - 登录着的人按账号，本人看自己也在内；
  - 徽章和卡片按"取的是谁的图"。来取它们的是画图的服务和 GitHub 的图片代理，所有人共用那几个出口地址，按来源算的话一个人刷就能让所有人的图 429。

  这道是近似的：计数在每个机房、每个实例里各数各的，后台再对账。上线后实测，每秒 13 次、持续 74 秒的 1000 次请求一次都没拦；
  8 条连接每秒共约 90 次时，每条连接到第 115 次左右才开始拦。所以它只管洪水。
- 第二道是准的，数在 D1 的 `attempts` 表里：**一个账号每分钟最多算 60 次汇总**（`SCANS_PER_MINUTE`），不管请求从多少个地址来。
  - 记在被读的那个账号上，放在真要扫表之前：没有这个用户、对来的人什么都不公开、范围不对的请求不用扫表，也不占额度。
  - 别人来读的（`read:<id>`，汇总、徽章、卡片合用）和本人看自己的（`own:<id>`，包括 `as=public` 的预览）各一份：别人把一个账号刷满了，本人照样看得到。
  - 满了以后回 429，而且不再往库里写——被拒的请求只花一次按主键的读，不能反过来耗写配额。
  - 正常的访问用不到几次：走到这里的只有缓存里没有的参数组合。一个账号被刷满时，它已经在缓存里的徽章和卡片照常显示，没缓存过的组合要等下一分钟。
- 价格表有封顶：`prices.ts` 每个账号只取用量最大的 100 个模型名、总共 2000 个，这一轮没写到的行删掉；Worker 读的时候也只读 2000 行。
  目录认名字是模糊的（`x1/gpt-4o`、`x2/gpt-4o` 都是 GPT-4o），不封顶的话传几千个这样的名字就能把表灌大。脚本的日志在 CI 里是公开的，只打印个数，不打印模型名。

## 可见性

三级：

| 级别 | 谁能看 | 用途 |
| --- | --- | --- |
| 私有 | 登录的本人 | 默认 |
| 凭链接 | URL 里带只读 key 的人 | 私有仓库的 README、内部页面 |
| 公开 | 所有人 | 个人主页、公开 README |

级别按**面**设，一个面是一组一起公开才有意义的数字：

| 面 | 内容 | 徽章 metric | 卡片 |
| --- | --- | --- | --- |
| `totals` | tokens、等价费用、会话数、时间的合计，以及和上一期的对比 | `tokens`、`cost`、`sessions`、`hours` | `summary` |
| `models` | 按模型的 tokens 和费用 | `model` | `models` |
| `providers` | 按 harness 的 tokens 和会话数 | – | – |
| `activity` | 按天的用量、星期 × 小时的热力图（看得出作息） | – | `tokens`、`cost`、`time`、`sessions`、`lines`、`chars`、`trend`、`heatmap` |

- **合计是其余各面的前提**：按模型、按 harness、按天的数字加起来就是合计，公开了它们就等于公开了合计。所以别的面不能比合计更开放——
  服务端不收这样的设置，设置页里抬高别的面会把合计带上去，压低合计会把别的面带下来。
- **看不到活动面的人只能问粗的范围**：`7d`、`30d`、`90d`、`365d`、`all`，日界按 UTC，不听他给的时区。
  合计本身不说哪天用了多少，但范围的两头要是能随便挪，两次合计一减就是一天，挪时区再一减就是一个小时，比活动面给的还细。
  月和周也不给：它们的两头是日历上的整月整周，和"最近 N 天"的两头对不齐——周六问 `7d` 和本周，差的就是上周日；
  每月 8 号问 `7d` 和本月，差的就是 1 号；周和月互相减，月初月末那几天也出得来（独立审查复现过前一种）。
  问别的范围得到的是 `bad_range`（徽章和卡片上是 `private`），主页上也不出现挑月份的输入框。
  拦不住的是盯着看：每天记一次同一个徽章，能得到今后每天的增量；几个滚动范围一起记，还能得到 7、30、90、365 天前刚滑出去的那几天。
  能拦的是不用等、一次就把历史按天查出来。
- 只读 key 每个账号一个，在设置页生成和重置；重置后旧链接全部失效。key 只证明"拿到了链接"，不能改任何东西。
  一个 key 能读所有设成"凭链接"的面：把合计的徽章贴出去，看到地址的人也就能读其他凭链接的面。
- GitHub 的图片代理是匿名访问，所以私有仓库 README 里的徽章只能用"凭链接"：在徽章地址后面带 `?key=`。
- 机器列表和机器名只有本人看得到，任何级别都不对外。
- 徽章和卡片不看登录状态：它们是嵌在别处的图，本人在制作页里预览到的必须和别人看到的一样。

## 项目

想按项目看用量（某个仓库花了多少 token、多少时间），或者给某个项目的 README 放一枚徽章。

- **本地点名，按仓库认**。在仓库里运行 `harl cloud project add`，就把这个仓库选成一个项目，名字默认是仓库名
  （`harl cloud project add <名字>` 自己起名，`--repo <远端地址>` 不在仓库里也能加）。写进 `config.toml` 的是：

  ```toml
  [[cloud.projects]]
  name = "harl"
  repo = "github.com/Jannchie/harl"
  ```

  认的是远端地址（origin，没有就第一个远端；`git@github.com:x/y.git`、`https://github.com/x/y` 都统一成 `github.com/x/y`），
  所以这个仓库在本机的所有 clone 和 worktree——不管建在哪个目录，包括用完就删的——都归这个项目，不用一个个列目录。
  每台机器的配置各管各的，要在每台上加一次；名字相同的项目在云端合在一起。
- **按 turn 归，看这一轮实际动了哪里**（`crates/harl/src/cloud/attribution.rs`）。会话在哪个目录启动只是线索之一：
  在家目录启动、实际在改某个仓库的会话算到那个仓库，一个会话先后做几个项目时各轮归各轮的。一个 turn 整个归一个项目，不拆。
  - 线索来自工具调用的参数（`crates/harl-core/src/places.rs`）：编辑工具和补丁改的文件是编辑；读、搜索的路径，
    shell 命令提到的绝对路径和命令所在的目录是触碰。命令里写没写文件看不出来，所以一条命令不管干了什么都只算触碰。
    每个路径先认到点过名的项目或别的仓库，认不出的（临时目录、已经删掉又没记过的目录）不算线索。
  - 一处得分 = 编辑 × 5 + 触碰，最高的是这一轮的项目，平手留在上一轮的项目。没点名的仓库照样参与比较，它赢了这一轮就不属于任何项目。
  - 启动目录在某个仓库里（或者是家目录、根目录以外的普通目录）时，别处只算编辑：顺手读别的仓库、在那边跑个命令不会把这一轮搬走。
    上一轮已经搬过去了，那边才也算触碰。
  - 没有线索的 turn（纯对话、任务通知）沿用上一轮。第一轮之前没有上一轮，依次取：派发这个子 agent 的那一轮（父会话里不晚于它开始的最后一轮）、
    启动目录、后面第一个有线索的 turn。启动目录排在后面的 turn 前头，因为它是当时就有的事实；在家目录启动时才往后找，
    开头的讨论多半是在说马上要动手的那个项目。
  - 子 agent 是单独的会话文件，用同一套规则。
  - `sessions_started` 只记在会话第一个带时间的 turn 所属的项目上，和合计记在同一个小时。所以它的意思是"在这个项目里开始的会话"：
    中途转过来做的项目有 turn、tokens 和时长，会话数可能是 0。不能给每个涉及的项目各记一次，那样各项目加起来会超过合计，服务端不收。
  - 会认错的：改动全靠 shell 而命令里只写相对路径时，看不出换了目录；同一轮改几个仓库，整轮归动得最多的那个；
    做完一个项目接着聊别的、又没动任何仓库，还算在上一个项目头上。
  - 路径只存在本机的统计缓存里，不进上传内容。本地仪表盘、会话列表和 MCP 仍然按启动目录把整个会话归到一个项目，数字会和这里不同。
- **认仓库的办法**（`crates/harl/src/repo.rs`）：从路径往上找 `.git`，worktree 和子模块顺着它的 `gitdir`、`commondir`
  找到真正的仓库，读远端地址。认出来的（`.git` 所在的那一层）记在 `<数据目录>/repos.json`，目录删掉以后往上逐层查它；记下之前就删掉的目录，往上找到还在的那一层再认
  （删掉的 worktree 常常就在仓库里面）。家目录本身是个仓库（dotfiles）的话，家目录下不在别的仓库里的目录都会认成它。
- **不在仓库里的目录**照旧按路径：`harl cloud project add <名字> <路径>`，或者在配置里写 `paths = [...]`。
  一个项目可以同时有 `repo` 和 `paths`；目录先比（最长的赢），比不上再看仓库。同一个目录、同一个仓库都不能写在两个项目下。
  `remove <名字> [路径]` 去掉整个项目或其中一个目录，`list` 列出来。
  **离开本机的只有名字**，仓库地址和路径都不传，所以私有仓库的地址不会出现在云端。名字只能用字母、数字和 `. _ -`，最长 64 个字符，不分大小写。
- **改了配置会自己对上**。每个桶的内容哈希包含按项目的行：加一个项目、拿掉一个项目、改名，受影响的小时下一轮重推，别的小时不动。
  没有按项目的行的桶，哈希的算法和以前一样，所以升级之后不会把全部历史重推一遍。后台上传每一轮都重读配置，改完不用重启。
  一个项目的数据全没了，服务端把这个项目和它的可见性一起删掉。
- **每个项目一个级别**（私有 / 凭链接 / 公开，默认私有，在设置页里改），和账号的合计无关：账号的合计私有，也可以单独公开一个项目。
  这个级别就是该项目"合计"的级别；项目的模型、harness、活动这几个面，取账号上那个面的设置和项目级别里更严的一个——
  没公开过模型分布的人，公开一个项目也只给出这个项目的合计。看不到活动面的人只能问粗的范围，这条规则对项目同样适用。
- **读**：汇总、徽章、卡片的地址上加 `project=<名字>`，例如 `/badge/jannchie/tokens.svg?project=harl`、`/badge/jannchie/hours.svg?project=harl`。
  按仓库认的项目，这就是"花在这个仓库上的全部 turn"，适合直接放进它的 README。
  卡片的页脚会写上项目名。汇总接口的应答里有 `projects`：这个访问者能单独打开的项目，主页拿它做筛选。
- **不泄露有哪些项目**：不存在的项目和"有，但对你不公开"的项目，应答完全一样（一个面都没有，不回项目名，徽章和卡片是 `private`）。
  换着名字试探不出别人有哪些项目。
- **`project` 只有一种读法**（`routes.ts` 的 `projectParam`）：没带、带了个空的是整个账号；合规的名字转成小写；别的一律当"没有这个项目"。
  缓存键和取数用的是同一个结果。两处各读各的时候，空的 `project=` 和不带是同一个缓存键、取数却当成不存在的项目，
  谁都能拿它把别人公开的徽章刷成 `private`（独立审查复现过）。
- 公开了账号的合计、又有私有的项目时，合计减去公开的那些项目就是"其余全部"的总数——这是合计本身的含义，拦不住，也不去拦。

## 报表

报表就是一份汇总画出来：合计与上一期的对比、按天的 tokens 和等价费用（超过两个月的范围按周合并）、模型和 harness 的排行、星期 × 小时的热力图。
都从 usage / activity 两张表现算。

- 概览页（`/`）是本人看自己的全部；主页（`/u/<用户名>`）是别人看到的那些面——本人打开自己的主页看到的也是访客的样子，免得以为别人能看到更多。
- 范围：`7d`、`30d`、`90d`、`365d`、`all`，以及固定的某一月（`2026-11`）、某一周（`2026-W48`），写在地址的 `?range=` 里，可以直接发给别人。
  月和周只有看得到活动面的人能问（见「可见性」）。
  `Nd` 是按访问者的本地日历算的 N 天（含今天）。
- 时区按访问者的浏览器（`tz` 是东偏的分钟数），服务端只有 UTC 小时桶。

## 徽章

shields endpoint 格式：`{ "schemaVersion": 1, "label": "…", "message": "…", "color": "…", "labelColor": "…", "cacheSeconds": 300 }`。

| metric | `lang=en`（默认） | `zh-CN` | `ja` |
| --- | --- | --- | --- |
| `tokens` | `Harness Tokens │ 1.2B` | `Harness Tokens` | `Harness トークン` |
| `cost` | `Harness Cost │ $3.4K` | `Harness 费用` | `Harness 費用` |
| `sessions` | `Harness Sessions │ 812` | `Harness 会话` | `Harness セッション` |
| `hours` | `Harness Time │ 1234h`（取自 `wall_ms`，整小时） | `Harness 时长` | `Harness 時間` |
| `model` | `Top Model │ Claude Opus 5` | `常用模型` | `トップモデル` |

`range` 和报表的写法一样，默认 `30d`。`lang` 管标签和不是数字的值（`private`、没有模型时的 `none`），默认英语，不认识的语言退回英语；数字不分语言。

默认是黑白的：标签黑底（`161618`，和页面的底色同一个），值白底（`f4f4f5`）。要别的颜色在地址上加 `color`、`labelColor`。

访问者看不到的指标（所在的面是私有，或者是凭链接而没带对 key）返回 `private`，值那一半是灰的，不返回 404，避免 README 里显示一张破图。

徽章的图不是云服务画的，它只出这份 JSON；图由 [shields.jannchie.com](https://shields.jannchie.com/)（shields.rs）的 `/endpoint?url=` 渲染，
`style`、`color`、`label`、`icon` 这些外观参数都是它的。格式和 shields.io 的 endpoint 徽章相同，所以换成 `img.shields.io/endpoint` 也能用。

`/badge/{username}/{metric}.svg` 是短地址：302 到渲染服务，把 `range`、`tz`、`key`、`lang` 带进 `url`，外观参数（`style`、`color`、`label`、`labelColor` / `label_color`、`logo`、`logoColor` / `logo_color`、`icon`、`iconColor`）转给它，别的参数丢掉。README 里写短地址，以后换渲染服务不用改 README：

```md
![](https://harl.jannchie.com/badge/jannchie/tokens.svg)
![](https://harl.jannchie.com/badge/jannchie/cost.svg?range=all&style=flat-square)
```

凭链接的徽章里，只读 key 会经过渲染服务（它要拿着 key 去取 JSON）。渲染服务是自己的，可以接受；用 `img.shields.io` 时 key 就交给了第三方。

## 卡片

比徽章大的图，Worker 自己拼 SVG（`cloud/src/read/card.ts`），不经过别的服务：

| kind | 内容 | 默认范围 |
| --- | --- | --- |
| `tokens` | tokens 总量、和上一期比的涨跌；右边是按天的折线，标出峰值 | `30d` |
| `cost` | 等价费用（美元）、涨跌；右边是按天的折线，标出峰值 | `30d` |
| `time` | Agent 时长、涨跌；右边是按天的柱子，标出峰值 | `30d` |
| `sessions` | 会话数、涨跌；右边是按天的柱子，标出峰值 | `30d` |
| `lines` | 新增和删除的行数、增删合计的涨跌；右边新增朝上、删除朝下的柱子 | `30d` |
| `chars` | 同 `lines`，按字符数 | `30d` |
| `summary` | tokens、等价费用、会话数、时长四个数 | `30d` |
| `models` | 模型占比：一条分段的横条加图例，前 5 名各一种颜色，其余并成"其他" | `30d` |
| `trend` | 按天的 tokens 柱状图，范围长了按周 | `30d` |
| `heatmap` | 日历热力图。6 周以内是月历（一行一周），18 周以内是竖着的周列，两者左边都有总量和活跃天数；更长的是整张卡宽的年历 | `365d` |

- 除了年历，宽度都是 410px：GitHub 仓库 README 的正文宽 838px，一行放得下两张。
- 版式统一：左上角图标和标题，右上角是 `项目 · 范围`，用户名只在替代文字里。没有刻度、网格和均值线，读数靠大数和峰值。图里的点超过三个月按周并，超过两年按月并。
- `tokens`、`cost`、`time` 的数和图来自活动面，涨跌来自合计面；`all` 没有上一期，就不显示涨跌。
- `theme=dark|light`、`lang=en|zh-CN|ja`；范围和时区的写法同上。看不到的面是一张写着 `private`（按 `lang` 翻译）的卡片。
- `chart=line|bar`（只对 `tokens`、`cost`、`time`、`sessions`）：右边的图换成折线或柱子，不写是上表里各自的样子。
- `mode=daily|cumulative`（指标卡和改动卡）：每个点是这一段的量（默认），还是到这一段为止的累计。累计的图不标峰值，最后一个点就是左边的大数。
- `scale=quantile|value`（只对 `heatmap`）：一天的深浅按它在所有日子里的排名（默认），还是按数值的大小（开过平方，免得一个峰值把别的都压浅）。
  两种都是连续的渐变，和本地仪表盘的日历是同一份代码（`ui/src/heatScale.ts`）。
- 不认识的 `chart`、`mode`、`scale` 当没写。
- 卡片里出现的别人给的字符串（模型名）都转义过再进 SVG；直接打开这张图时它带着 `default-src 'none'` 的 CSP，不加载也不执行任何东西。
- 配色是一套验证过的分类色板和单色的顺序色板，文字不用系列色；深浅两套各自对着自己的底色选的。

制作页（`/embeds`）挑内容、范围和样式，看预览，复制 Markdown / HTML / 地址。所在的面是私有的会提示别人看到的是 `private`；凭链接的会把只读 key 带进地址。

## MCP

`https://harl.jannchie.com/mcp` 是一个远程 MCP 服务器，Claude、Claude Code、Cursor、VS Code 这类客户端加上这个地址就能读写自己的 harl cloud：
问用量、对比时间段、改可见性、生成放进 README 的徽章。登录不用抄令牌：客户端第一次连上时打开浏览器，用通行密钥或 GitHub 登录，在确认页上点"允许"。

```sh
claude mcp add --transport http harl https://harl.jannchie.com/mcp   # Claude Code
```

Claude（网页和桌面）在 设置 → 连接器 → 添加自定义连接器 里填同一个地址。设置页「已连接的应用」列出授权过的客户端，可以随时断开。

### 授权

本站自己当 OAuth 2.1 的授权服务器（`cloud/src/auth/oauth.ts`），照 MCP 授权规范：

1. 不带令牌调 `/mcp` 得到 401，`WWW-Authenticate` 里的 `resource_metadata` 指向 `/.well-known/oauth-protected-resource/mcp`（RFC 9728）。
2. 它指向授权服务器 `/.well-known/oauth-authorization-server`（RFC 8414）。
3. 客户端在 `/oauth/register` 动态注册自己（RFC 7591）。只发公开客户端，没有 secret；回调地址只收 https、本机回环的 http（端口可以每次不同，RFC 8252）和私有协议（`cursor://…`）。
4. 浏览器打开 `/authorize`（页面，`AuthorizePage.vue`），没登录先去登录再回来。确认页显示客户端的名字（标明是自报的）、**令牌会交给哪个主机**、要哪些权限；用户可以去掉"修改"只给只读。
   页面把地址上的参数原样交给 `POST /v1/oauth/request`（检查）和 `POST /v1/oauth/approve`（发授权码），这两个要会话 Cookie 和本站的 Origin。
   客户端或回调地址不对时不跳回去，只在页面上报错；别的错误照规范带 `error` 跳回客户端。
5. `/oauth/token` 用授权码加 PKCE（只认 S256）换令牌。授权码 5 分钟、只能换一次；跳回去的地址带 `iss`（RFC 9207）。

| 东西 | 有效期 | 说明 |
| --- | --- | --- |
| 访问令牌 `harl_at_…` | 1 小时 | 只认 `/mcp` |
| 刷新令牌 `harl_rt_…` | 30 天 | 每用一次换一个新的；用过的再被拿来用说明泄露了，整个授权一起吊销 |

- 范围两个：`read`（账号、机器、项目、汇总、已连接的应用）和 `write`（可见性、只读 key、机器名、删机器、断开应用）。没写范围就是两个都要。
  刷新时可以要更小的范围，不能更大。没有 `write` 的令牌在 `tools/list` 里看不到改东西的工具。
- 令牌做不了要当场确认身份的事（加删通行密钥、绑定解绑 GitHub、删号），也碰不到上传：机器令牌和 MCP 令牌互不通用。
- 一个账号对一个客户端只有一次授权（`oauth_grants`），重新授权是更新它的范围。设置页断开、`/oauth/revoke` 吊销刷新令牌、删号，都会让这次授权的全部令牌立刻失效。
- MCP、OAuth 端点和元数据只认请求里的令牌和参数、不认 Cookie，所以放开 CORS，也不做写请求的 Origin 检查（`app.ts` 的 `OPEN`）。
- 表（`0007_oauth.sql`）：`oauth_clients`、`oauth_grants`、`oauth_codes`、`oauth_tokens`，令牌和授权码只存 sha256。
  定时任务清掉过期的授权码和令牌，以及注册了 30 天还没人授权过的客户端。

### 传输和工具

Streamable HTTP 的无状态用法（`cloud/src/mcp.ts`）：`POST /mcp` 一条 JSON-RPC 消息，直接回 JSON；不开 SSE 流，没有 `Mcp-Session-Id`，GET 回 405，通知回 202。
协议版本认 `2025-11-25`、`2025-06-18`、`2025-03-26`。工具和网页走同一批函数（`publicSummary`、`updateSettings`、`me`），口径和权限都一样：

| 工具 | 范围 | 说明 |
| --- | --- | --- |
| `get_account` | read | 资料、各个面和项目的可见性、只读 key、GitHub、机器、通行密钥的名字、已上传数据的概况 |
| `get_summary` | read | 一段范围的汇总（`range`、`tz`、`project`）；`username` 看别人公开的部分，`as_public` 看自己对外的样子。和网页本人看自己共用每分钟 60 次的额度 |
| `get_embed` | read | 徽章或卡片的地址、Markdown、HTML，以及它实际对谁可见；凭链接的自动带上只读 key |
| `list_apps` | read | 授权过的应用，标出当前这个 |
| `set_visibility` | write | 改各个面（合并进现有设置）、项目的级别、主页显示不显示 GitHub |
| `reset_read_key` | write | 生成或重置只读 key |
| `rename_machine` / `delete_machine` | write | 改名；删一台机器的数据并吊销它的上传令牌 |
| `revoke_app` | write | 断开一个应用 |

## 页面

`cloud/web` 是一个 Vue 单页应用，只有深色：侧栏直接坐在底色上，页面是一块内嵌的面板；
窗口窄了侧栏收成图标栏，手机上换成底部的标签栏。控件没有描边，靠填充的深浅区分；强调色是一块浅色的填充。

- 设计 token、组件类（`.btn`、`.panel`、`.segmented`、`.list-row`、`.popover`、`.menu`……）和控件（`RSelect`、`RSegmented`、`RDialog`……）
  来自 roku-ui（`@roku-ui/vue`），本地界面 `web/` 用的是同一份；UnoCSS 只出工具类和图标。通用的控件和样式在 roku-ui 那边改，不在这里另写。
  它的类在层叠层 `roku` 里，层外的规则总是赢，所以页面自己的样式不写 `button`、`a` 这类元素规则。
- 只有 harl 用、两套界面又共用的东西在工作区的 `ui/` 包（`harl-ui`）：热力图的颜色和分档。
- 下拉和月份选择是自己画的浮层，不用原生的 `<select>`、`<input type="month">`：原生控件的弹出层由系统画，样子不归页面管。
- 图表（柱状图、排行、热力图）是手写的元素，没有图表库；每张图都带一份只给读屏器的表格。
- 登录页和命令行授权页在外壳之外，是窗口中间的一张卡。没登录的访客看别人的主页时只有一条顶栏。
- 构建完 `scripts/check-dist.ts` 查一眼产物里有没有组件类、token 和图标：少了哪一样构建都不会失败，出来的页面却是没有样式的。

## 隐私与同意

- **登录就是开始上传**：机器令牌只有上传这一个用途，所以不另问一遍。`harl cloud login` 成功时会说明这台机器从此在后台上传、怎么看上传的内容、怎么停。
  想登录着但不传，在 `config.toml` 的 `[cloud]` 下设 `upload = false`。`harl cloud preview` 随时可以看上传的到底是什么。
- 每个面默认**私有**，逐个打开（见「可见性」）。
- 用户可以删除整个账号、删除单台机器的数据，也可以吊销单个 token。
- 服务端不记录请求体日志。

## 客户端改动

- `config.toml` 新增：
  ```toml
  [cloud]
  url = "https://harl.jannchie.com"   # 默认官方服务，自建时可以改
  upload = true                       # 登录之后后台上传；手动的 harl cloud upload 不看它

  [[cloud.projects]]                  # 要按项目上报的才写，见「项目」
  name = "harl"
  paths = ["E:/code/harl"]
  ```
- `<数据目录>/cloud.json`：登录到哪个服务、用户名、机器令牌。`<数据目录>/cloud-state.json`：每个桶上次推上去时的内容哈希。
- 命令 `harl cloud login`、`logout`、`upload`、`preview`、`project add|remove|list`；`harl status` 里显示登录身份。
- `crates/harl/src/cloud/`：`rollup`（纯计算）、`upload`（分桶、比对、分批推）、`client`（HTTP）、`state`（凭据文件），`mod.rs` 把它们接成登录 / 登出 / 上传一轮。整个模块不碰存储，快照由调用方给。
- 小时桶聚合在 `crates/harl/src/cloud/rollup.rs` 的 `rollup`（已实现）：和 `summary::build` 一样是对全部最新快照的纯聚合，输入是各会话的 `turn_stats`，输出是 usage 行和 activity 行。`harl cloud preview` 打印它的结果。
- `serve` 新增 `/api/cloud/*` 接口；WebUI 侧栏加登录入口，设置页显示上传状态（第 6 阶段）。

## 开发与部署

```
pnpm dev:cloud                       # 本地：http://localhost:7464。接口是 Node 里跑的同一份 Worker 代码，库在内存里，每次重来
pnpm --filter harl-cloud test        # 接口的测试：node:sqlite 顶替 D1，软件认证器走真的 WebAuthn 校验
pnpm --filter harl-cloud smoke       # 同样的主流程在 workerd + D1 上再走一遍
```

本地不用登录 Cloudflare，也不经过 wrangler。`/__dev/login` 建一个 demo 账号并登录，`/__dev/grant` 再造一个待确认的命令行授权——
只想看登录后的页面时不用真的注册。让本机的 harl 连本地服务：在一个临时数据目录的 `config.toml` 里写 `[cloud] url = "http://127.0.0.1:7465"`。

发布是自动的：master 上动了 `cloud/`，`.github/workflows/deploy-cloud.yml` 就把 cloud 的测试再跑一遍、
应用迁移、发布、刷新价格表、最后查一下线上。也可以在 Actions 页面手动跑这个工作流。它要两个仓库密钥：`CLOUDFLARE_API_TOKEN`
（Workers 脚本、Workers 路由、D1 的编辑权限）和 `CLOUDFLARE_ACCOUNT_ID`。

迁移先于发布，所以一份迁移要让还在跑的旧代码也能用：只加表加列，删东西放到下一次。

从自己的机器上发（数据库已经建好，id 在 `wrangler.jsonc` 里）：

```
cd cloud
pnpm exec wrangler login             # 浏览器授权一次。环境里设着 CLOUDFLARE_API_TOKEN 的话 wrangler 只认它，令牌要有 Workers 和 D1 的编辑权限
pnpm migrate                         # 把 migrations/ 里还没应用的迁移应用到线上的 D1
pnpm run deploy                      # 构建页面、检查产物（scripts/check-dist.ts）并发布；域名由 wrangler.jsonc 的 routes 绑定
```

自建一份：`wrangler d1 create <名字>`，把 `wrangler.jsonc` 里的 `database_id`、`routes` 和 `ORIGIN` 换成自己的。

还没做的加固：

- 页面的响应头现在只有禁止嵌入、不带 Referer、nosniff；完整的 CSP 要在真实的构建产物上调（样式和图标有内联的），放在第一次部署之后。
- 没有"退出所有设备"的按钮：现在只有删通行密钥和恢复会顺带退出别处的登录。
- 每个账号每分钟 60 次汇总是按次数算的，不是按扫了多少行；账号很多、每个都被刷的时候没有全站的总闸。成规模的刷量要靠域名上的限流规则；
  汇总每次都现算，数据多了要加按天的物化表。
- 一个账号能传多少数据、多少个不同的模型名没有上限。
- 第一次部署后在真实浏览器里走一遍注册、登录和授权确认：通行密钥的弹窗和线上响应头的组合，自动测试覆盖不到。

## 分阶段

1. **本地汇总**（已完成）：`cloud::rollup`、`harl cloud preview`。不联网，不依赖下面任何一项待定。
2. **骨架**（已完成，已部署）：Worker 路由、D1 迁移、通行密钥账号、设备授权、登录 / 授权确认 / 设置三个页面、`harl cloud login` 和 `harl cloud logout`。
3. **上传**（已完成）：`/v1/ingest`、增量与回填、"自己上报的机器为准"、`harl cloud upload`，设置页显示已上传数据的概况。
4. **可见性、徽章与卡片**（已完成）：设置页的分面开关和只读 key，`/v1/users/{username}/summary`、`/badge`、`/card`，价格表。
5. **主页与报表**（已完成）：`cloud/web` 改成一个完整的应用——概览、主页、徽章与卡片的制作页、机器、设置。
6. **WebUI 登录**。

阶段之外：**MCP**（已完成）——远程 MCP 服务器和它的 OAuth 2.1 授权，见「MCP」。**按项目的统计**（已完成）——本地点名的项目、`schema: 2`、每个项目单独的可见性、`project=` 参数，见「项目」。

## 待定

- 重装后数据重复：`~/.harl` 清空而各家的会话目录还在时，机器会得到新的 machine-id，把同一批历史再报一遍。打算在登录时列出账号下已有的机器，让用户选"这是新机器"还是"接替其中一台"（接替就沿用旧 id 的位置，旧数据随重新上传被覆盖）；还没定。
- 项目的排行（一个账号下各项目的占比表）：现在只能一个一个项目地看。本人的概览页加一张"各项目"的表不难，对外公开时要想清楚私有项目怎么不被反推出来。
- 在页面上删一个项目的数据：现在只能在本地把它从配置里拿掉，等下一轮上传。
- 只公开占比、不公开绝对数：现在想让别人看模型分布就得连合计一起公开。可以在合计不可见时让模型和 harness 只给占比（要取整，精确的比值能反推出绝对数），等有人要再做。
- 按面派生只读 key：现在一个 key 通吃所有凭链接的面。
- 用户名冒名：先到先得。绑定的 GitHub 在主页上显示为验证过的身份，但用户名本身不和 GitHub 登录名挂钩。
- 排行榜：数据可以伪造，需要先想清楚怎么防作弊，或者干脆只做“好友对比”。
