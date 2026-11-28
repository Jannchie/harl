# 0001 CLI crate 的模块分层

状态：已采纳（2026-11）

## 背景

`crates/harl` 是一个二进制 crate。之前 `main.rs` 既放 clap 定义，又放 capture 的实现和 `warn` / `human_bytes`，
`serve.rs`、`sync.rs`、`update.rs` 用 `crate::capture(...)`、`crate::warn(...)` 回头调它：根模块和子模块互相依赖。
`serve.rs` 同时是 HTTP API、`harl agent` 也要跑的后台循环（监听、capture、同步、预热）、以及 slim 事件的编码；
`summary.rs` 既管派生缓存又做仪表盘聚合。改其中一件事要读懂另外几件。

## 决定

- `main.rs` 只有 clap 定义、分发和各子命令的打印。别的模块不依赖它，只能经 `crate::<模块>::` 互相访问。
- 按"一件事一个模块"拆开，依赖单向：

  ```
  daemon → serve → { derived, events, summary, head, update }
  daemon → { capture, sync, derived, update }
  summary → derived（只用 Snapshot 类型）      derived → head
  capture / sync / update → term               term、common、config、events、head 不依赖别的业务模块
  ```

- `daemon` 是常驻进程（`serve` 和 `agent` 两个子命令的共同部分）；`serve` 只管 HTTP；
  `events` 是"一个快照 → canonical 事件"的唯一入口（CLI 的 `events`、`/events`、`/blobs` 都走它）；
  `derived` 管 stats / head 的三层缓存、预热和 GC；`summary::build` 是纯函数，不碰存储。
- 没有改成 lib + bin：`harlw` 只需要 `common.rs` 的几十行，继续用 `mod common;` 引入比多一个 lib target 简单。

## 后果

- 加一个 HTTP 路由只动 `serve.rs`；改 capture 的节奏只动 `capture.rs` / `daemon.rs`；改聚合口径只动 `summary.rs`，可以不起存储单测。
- 这张依赖表写在 `scripts/check-arch.mjs` 里，CI 执行（见 0004）。要加一条依赖，先改表。
