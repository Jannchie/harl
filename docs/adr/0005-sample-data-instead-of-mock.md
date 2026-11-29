# 0005 用样例数据跑真后端，不要 mock 服务

状态：已采纳（2026-11）

## 背景

`web/mock/server.mjs`（约 950 行）是 API 的第二份实现：照着契约手写合成数据，为的是不编 Rust 也能开发前端。
它和真后端只靠人同步，第 1 轮治理时就修过三处漂移（工具类别、pfh 请求头字段名、缺 blobs 路由），
而且永远只覆盖一部分：没有 dsh / codex 会话，不认过滤参数，更新流程走不到。

## 决定

- 删掉 mock。预览界面用 `pnpm dev:sample`：`scripts/sample.mjs` 现造一个假的 home（四家 provider 的会话文件，
  时间从一分钟前铺到五周前，含子 agent），再起真正的 `harl serve` 读它——自己的数据目录、自己的端口（7463），
  和平时开着的那份互不影响。
- 样例会话的内容取自口径守护的样例（`crates/harl-core/src/golden/*.jsonl`，见 0003），生成器只挪时间、换标题和目录。
  各家日志长什么样只在那一处维护。

## 后果

- 页面看到的每个字节都出自真正的 normalizer / stats / serve，"样例后端和契约对不上"这类问题不再存在。
- 预览界面需要 Rust 工具链（`cargo run`）。项目本来就是 Rust 为主，`pnpm dev` 也一样要编，接受这一点。
- 样例只有四种会话形状反复出现；要看某种特殊情况（workflow 运行、压缩、上百个子 agent），往 golden 样例里加内容，
  统计口径的守护同时受益（存档要跟着更新）。
- `node:zlib` 的 zstd 需要 Node 22.15 以上（dsh 的会话文件是 zstd 压缩的）。
