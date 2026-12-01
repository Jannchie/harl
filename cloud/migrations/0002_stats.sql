-- 上传上来的统计：按 (账号, 机器, UTC 小时) 整桶覆盖的两张表。hour 是 unix 秒，整点。
-- 行的来历见 crates/harl/src/cloud/rollup.rs；这里没有项目、路径、会话 id 这类东西的列。

CREATE TABLE usage (
  user_id        INTEGER NOT NULL,
  machine_id     TEXT NOT NULL,
  hour           INTEGER NOT NULL,
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL,
  steps          INTEGER NOT NULL,
  input          INTEGER NOT NULL,
  output         INTEGER NOT NULL,
  cache_read     INTEGER NOT NULL,
  cache_write    INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  reasoning      INTEGER NOT NULL,
  model_ms       INTEGER NOT NULL,
  PRIMARY KEY (user_id, machine_id, hour, provider, model)
);
CREATE INDEX usage_user_hour ON usage(user_id, hour);

CREATE TABLE activity (
  user_id          INTEGER NOT NULL,
  machine_id       TEXT NOT NULL,
  hour             INTEGER NOT NULL,
  provider         TEXT NOT NULL,
  sessions_started INTEGER NOT NULL,
  turns            INTEGER NOT NULL,
  tool_calls       INTEGER NOT NULL,
  tool_failures    INTEGER NOT NULL,
  wall_ms          INTEGER NOT NULL,
  PRIMARY KEY (user_id, machine_id, hour, provider)
);
CREATE INDEX activity_user_hour ON activity(user_id, hour);

-- 一台机器的数据可以由别的机器替它报（它们同步过它的会话）。这两列决定替报的收不收：
-- 用自己的令牌报过的机器只认它自己；没报过的谁报都收，但统计口径比已有数据旧的不收
ALTER TABLE machines ADD COLUMN self_reported INTEGER NOT NULL DEFAULT 0;
ALTER TABLE machines ADD COLUMN stats_v INTEGER NOT NULL DEFAULT 0;
