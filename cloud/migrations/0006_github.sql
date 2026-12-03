-- GitHub 登录和绑定。一个账号最多绑一个 GitHub 账号，一个 GitHub 账号只能绑一个 harl 账号。
-- 只存 GitHub 的数字 id（不会变）和登录名（会改名，每次用 GitHub 登录时更新）；GitHub 的令牌用完就吊销，不存。
-- 只用 GitHub 注册的账号没有通行密钥，也没有恢复码（recovery_hash 是空串）：GitHub 账号本身就是恢复的手段。

ALTER TABLE users ADD COLUMN github_id INTEGER;
ALTER TABLE users ADD COLUMN github_login TEXT;
-- 主页上是否显示绑定的 GitHub（已验证标记）
ALTER TABLE users ADD COLUMN github_shown INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX users_github ON users(github_id);

-- 会话刚用 GitHub 重新确认过身份：到这个时间之前，敏感操作（加删通行密钥、解绑、删号）不用再做通行密钥断言
ALTER TABLE sessions ADD COLUMN fresh_until INTEGER NOT NULL DEFAULT 0;

-- 一次 GitHub 授权：state 只存 sha256，PKCE 的 verifier 留在服务端。取出来就删
CREATE TABLE oauth_states (
  id         TEXT PRIMARY KEY,
  purpose    TEXT NOT NULL,            -- login / link / reauth
  verifier   TEXT NOT NULL,
  user_id    INTEGER,                  -- link / reauth：哪个账号发起的
  next       TEXT NOT NULL,            -- 完了回到哪个页面
  expires_at INTEGER NOT NULL
);

-- GitHub 认过了、但还没有 harl 账号：等用户挑一个用户名。令牌只存 sha256，放在 HttpOnly Cookie 里
CREATE TABLE github_signups (
  id           TEXT PRIMARY KEY,
  github_id    INTEGER NOT NULL,
  github_login TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);
