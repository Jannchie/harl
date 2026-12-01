# 上传格式的样例

`upload.sample.json` 是一份 `POST /v1/ingest` 的请求体，两端的测试都对着它：

- 客户端（`crates/harl/src/cloud/rollup.rs` 的 `wire_format`）：测试夹具里那两个会话汇总出来的东西，逐字段等于这份样例。
- 服务端（`cloud/test/ingest.test.ts`）：把这份样例原样发给接口，收得下、读得回。

改上传格式就是改这个文件：哪一端没跟上，哪一端的测试就红。字段的含义见 `docs/cloud.md`「上传」。

样例里的 `machine` 是占位的，`stats_v` 是写样例时的统计口径版本；客户端的测试比较前会把这两个换成当时的值。
