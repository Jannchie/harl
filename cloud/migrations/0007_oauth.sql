-- MCP 的 OAuth 2.1：本站自己当授权服务器，MCP 客户端（Claude、Cursor……）凭它发的访问令牌调 `/mcp`。
-- 客户端是动态注册的公开客户端（RFC 7591，没有 client secret），授权码必须带 PKCE（S256）。
-- 令牌和授权码只存 sha256。一次授权（grant）是"这个账号允许了这个客户端"，设置页按它列出、吊销。

CREATE TABLE oauth_clients (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,          -- 客户端自报的名字，确认页上照原样显示（标明是自报的）
  uri           TEXT NOT NULL,          -- 客户端自报的主页，可以是空串
  redirect_uris TEXT NOT NULL,          -- JSON 数组
  created_at    INTEGER NOT NULL
);

CREATE TABLE oauth_grants (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  client_id  TEXT NOT NULL,
  scope      TEXT NOT NULL,             -- 空格分隔：read / write
  created_at INTEGER NOT NULL,
  last_used  INTEGER NOT NULL
);
-- 一个账号对一个客户端只有一次授权：重新授权是更新它的范围
CREATE UNIQUE INDEX oauth_grants_user_client ON oauth_grants(user_id, client_id);
CREATE INDEX oauth_grants_client ON oauth_grants(client_id);

-- 授权码：用一次就删，几分钟过期
CREATE TABLE oauth_codes (
  hash         TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  client_id    TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge    TEXT NOT NULL,           -- PKCE 的 code_challenge（S256）
  scope        TEXT NOT NULL,
  expires_at   INTEGER NOT NULL
);

-- 访问令牌和刷新令牌。刷新令牌用一次就换新的；用过的留着（used = 1）到过期，
-- 再被拿来用说明它泄露了，整个授权一起吊销
CREATE TABLE oauth_tokens (
  hash       TEXT PRIMARY KEY,
  grant_id   INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL,             -- access / refresh
  used       INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens(grant_id);
-- 删号按 user_id 删，定时清理按 expires_at 删；刷新令牌每刷一次多两行，这张表涨得快
CREATE INDEX oauth_tokens_user ON oauth_tokens(user_id);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens(expires_at);
