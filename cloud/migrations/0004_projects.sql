-- 按项目的统计。项目是用户在本地 config.toml 的 [[cloud.projects]] 里逐个点名的：上传来的只有他起的那个名字，
-- 没有路径；没点名的会话只进 usage / activity 的合计，不进这里。
--
-- 另起两张表而不是给 usage / activity 加一列：合计照旧从原来的表读，不用在每次汇总时把各个项目再加一遍；
-- 也不用动那两张表的主键（SQLite 改主键要重建整张表）。行的形状和原来的一样，多一个 project。
-- 名字不分大小写（COLLATE NOCASE）：两台机器一台写 Harl、一台写 harl，是同一个项目。

CREATE TABLE project_usage (
  user_id        INTEGER NOT NULL,
  machine_id     TEXT NOT NULL,
  hour           INTEGER NOT NULL,
  project        TEXT NOT NULL COLLATE NOCASE,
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
  PRIMARY KEY (user_id, machine_id, hour, project, provider, model)
);
CREATE INDEX project_usage_read ON project_usage(user_id, project, hour);

CREATE TABLE project_activity (
  user_id          INTEGER NOT NULL,
  machine_id       TEXT NOT NULL,
  hour             INTEGER NOT NULL,
  project          TEXT NOT NULL COLLATE NOCASE,
  provider         TEXT NOT NULL,
  sessions_started INTEGER NOT NULL,
  turns            INTEGER NOT NULL,
  tool_calls       INTEGER NOT NULL,
  tool_failures    INTEGER NOT NULL,
  wall_ms          INTEGER NOT NULL,
  PRIMARY KEY (user_id, machine_id, hour, project, provider)
);
CREATE INDEX project_activity_read ON project_activity(user_id, project, hour);

-- 每个项目一行：名字（第一次上传时的写法）和它的可见性。默认私有，在设置页里逐个放开。
-- 一个项目的数据全没了（本地把它从配置里拿掉、重新上传之后），这一行跟着删
CREATE TABLE projects (
  user_id    INTEGER NOT NULL,
  name       TEXT NOT NULL COLLATE NOCASE,
  level      TEXT NOT NULL DEFAULT 'private',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, name)
);
