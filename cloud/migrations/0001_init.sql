-- 账号、通行密钥、会话、设备授权、机器令牌。统计的表在第 3 阶段的迁移里。
-- 时间都是 unix 毫秒。令牌类的东西（会话、设备码、机器令牌、恢复码）只存 sha256。

-- AUTOINCREMENT：删掉的账号的 id 不再发给别人。会话、通行密钥、令牌都按 user_id 认人，
-- 删号和别的请求撞上时可能留下指着旧 id 的行，id 一旦复用，下一个注册的人就继承了它们
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,   -- 小写，/u/<username>
  webauthn_id   TEXT NOT NULL UNIQUE,   -- WebAuthn 的 user.id，随机的，和用户名无关
  recovery_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE passkeys (
  id         TEXT PRIMARY KEY,          -- 凭证 id（base64url）
  user_id    INTEGER NOT NULL,
  public_key BLOB NOT NULL,
  counter    INTEGER NOT NULL,
  transports TEXT NOT NULL DEFAULT '[]',
  label      TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX passkeys_user ON passkeys(user_id);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- 一次通行密钥流程的挑战：取出来就删，过期的定时清
CREATE TABLE flows (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,            -- register / login / add / recover
  challenge   TEXT NOT NULL,
  username    TEXT,                     -- register：预定的用户名
  webauthn_id TEXT,                     -- register：预定的 user.id
  user_id     INTEGER,                  -- add / recover：给哪个账号加
  expires_at  INTEGER NOT NULL
);

-- 命令行的设备授权：命令行拿 device_code 轮询，用户在浏览器里凭 user_code 确认
CREATE TABLE device_grants (
  device_hash  TEXT PRIMARY KEY,
  user_code    TEXT NOT NULL UNIQUE,
  machine_id   TEXT NOT NULL,
  machine_name TEXT NOT NULL,
  user_id      INTEGER,                 -- 确认的人
  status       TEXT NOT NULL DEFAULT 'pending',   -- pending / approved / denied
  expires_at   INTEGER NOT NULL,
  polled_at    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE machines (
  user_id    INTEGER NOT NULL,
  id         TEXT NOT NULL,             -- harl 的 machine-id
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE tokens (
  hash       TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  machine_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX tokens_machine ON tokens(user_id, machine_id);

-- 限流计数：每个 key 每分钟一行
CREATE TABLE attempts (
  key    TEXT NOT NULL,
  minute INTEGER NOT NULL,
  n      INTEGER NOT NULL,
  PRIMARY KEY (key, minute)
);
