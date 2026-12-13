// 全部 SQL 都在这里：别的模块只认这些方法，不拼语句。表见 migrations/。
//
// `D1` 是这里用到的 D1 的那几个方法。生产环境是 Cloudflare 的 D1Database，测试里是 node:sqlite 包的一层
// （test/d1.ts）——两边形状一样，所以测试跑的就是这份 SQL。

export interface D1Statement {
  bind: (...values: unknown[]) => D1Statement
  first: <T = Record<string, unknown>>() => Promise<T | null>
  all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>
  run: () => Promise<{ meta: { changes: number } }>
}

export interface D1 {
  prepare: (sql: string) => D1Statement
  /** 一批语句在一个事务里；结果和语句一一对应 */
  batch: (statements: D1Statement[]) => Promise<{ meta: { changes: number } }[]>
}

export interface User {
  id: number
  username: string
  webauthn_id: string
  created_at: number
  /** JSON：面 → 级别，见 read/visibility.ts */
  visibility: string
  /** "凭链接"的只读 key；没生成过是 null */
  read_key: string | null
  /** 绑定的 GitHub 账号：数字 id 和登录名；没绑是 null */
  github_id: number | null
  github_login: string | null
  /** 主页上是否显示绑定的 GitHub（0 / 1） */
  github_shown: number
  /** 有没有恢复码：只用 GitHub 注册、还没加过通行密钥的账号没有（0 / 1） */
  has_recovery: number
}

/** 一次 GitHub 授权（oauth_states 表） */
export interface OAuthState {
  id: string
  purpose: 'login' | 'link' | 'reauth'
  verifier: string
  user_id: number | null
  next: string
  expires_at: number
}

/** 一段时间里的用量，按 (本地日, provider, 模型) 分组。day 是本地日的序号（自 1970-01-01 起的天数） */
export interface UsageByDay {
  day: number
  provider: string
  model: string
  steps: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_write_1h: number
  reasoning: number
  model_ms: number
}

/** 一段时间里的活动，按 (本地日, provider) 分组 */
export interface ActivityByDay {
  day: number
  provider: string
  sessions: number
  turns: number
  tool_calls: number
  tool_failures: number
  wall_ms: number
  lines_added: number
  lines_removed: number
  chars_added: number
  chars_removed: number
}

export interface Passkey {
  id: string
  user_id: number
  public_key: ArrayBuffer | Uint8Array | number[]
  counter: number
  transports: string
  label: string
  created_at: number
  last_used: number
}

/** 一把要登记的通行密钥 */
export interface NewPasskey {
  id: string
  public_key: Uint8Array
  counter: number
  transports: string[]
  label: string
}

export type FlowKind = 'register' | 'login' | 'add' | 'recover'

export interface Flow {
  id: string
  kind: FlowKind
  challenge: string
  username: string | null
  webauthn_id: string | null
  user_id: number | null
  expires_at: number
}

export interface Grant {
  user_code: string
  machine_id: string
  machine_name: string
  user_id: number | null
  status: 'pending' | 'approved' | 'denied'
  expires_at: number
  polled_at: number
}

export interface Machine {
  id: string
  name: string
  created_at: number
  last_seen: number
  /** 还有没有没吊销的令牌 */
  connected: number
  /** 用自己的令牌上报过 */
  self_reported: number
  /** 有数据的小时数 */
  hours: number
}

/** 一行模型用量；hour 是 unix 秒，整点 */
export interface UsageRow {
  machine: string
  hour: number
  provider: string
  model: string
  steps: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_write_1h: number
  reasoning: number
  model_ms: number
}

/** 一行活动 */
export interface ActivityRow {
  machine: string
  hour: number
  provider: string
  sessions_started: number
  turns: number
  tool_calls: number
  tool_failures: number
  wall_ms: number
  /** 编辑工具增删的行数、字符数 */
  lines_added: number
  lines_removed: number
  chars_added: number
  chars_removed: number
}

/** 按项目的行：形状和合计的一样，多一个项目名 */
export type ProjectUsageRow = UsageRow & { project: string }
export type ProjectActivityRow = ActivityRow & { project: string }

/** 项目名：用户在本地配置里起的显示名（crates/harl 的 `[[cloud.projects]]`），只有这几种字符，不分大小写 */
export const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** 一个项目和它的可见性级别（private / link / public，见 read/visibility.ts） */
export interface Project {
  name: string
  level: string
}

/** 账号名下已经上传的数据的概况 */
export interface Uploaded {
  /** 有数据的 (机器, 小时) 数 */
  hours: number
  first_hour: number | null
  last_hour: number | null
  sessions: number
  turns: number
  /** 输入（含缓存读写）+ 输出 */
  tokens: number
}

/** 一次机器令牌换出来的身份 */
export interface TokenIdentity {
  user_id: number
  username: string
  machine_id: string
  machine_name: string
}

/** 一个动态注册的 MCP 客户端（oauth_clients 表）；redirect_uris 已经解析 */
export interface OAuthClient {
  id: string
  name: string
  uri: string
  redirect_uris: string[]
  created_at: number
}

/** 一个访问令牌对应的账号和授权 */
export interface OAuthIdentity {
  user_id: number
  username: string
  grant_id: number
  client_id: string
  scope: string
}

/** 设置页列出的一次授权 */
export interface OAuthGrantInfo {
  id: number
  client_id: string
  name: string
  uri: string
  redirect_uris: string
  scope: string
  created_at: number
  last_used: number
}

const USER_COLS = "id, username, webauthn_id, created_at, visibility, read_key, github_id, github_login, github_shown, recovery_hash <> '' AS has_recovery"

export class Db {
  private d1: D1

  constructor(d1: D1) {
    this.d1 = d1
  }

  /** 底下那个数据库的身份：按库缓存东西（价格表）时当键用。同一个 Worker 实例里它是同一个对象 */
  get identity(): object {
    return this.d1
  }

  private q(sql: string, ...values: unknown[]) {
    return this.d1.prepare(sql).bind(...values)
  }

  // ---------- 账号 ----------

  userById(id: number) {
    return this.q(`SELECT ${USER_COLS} FROM users WHERE id = ?`, id).first<User>()
  }

  userByName(username: string) {
    return this.q(`SELECT ${USER_COLS} FROM users WHERE username = ?`, username).first<User>()
  }

  /**
   * 注册：账号和它的第一把通行密钥在一个事务里建，要么都有要么都没有（没有通行密钥的账号谁也登不上）。
   * 用户名被占了、或者这个凭证 id 已经登记过，返回 null
   */
  async register(u: { username: string, webauthn_id: string, recovery_hash: string }, p: NewPasskey, now: number): Promise<number | null> {
    try {
      await this.d1.batch([
        this.q('INSERT INTO users (username, webauthn_id, recovery_hash, created_at) VALUES (?, ?, ?, ?)', u.username, u.webauthn_id, u.recovery_hash, now),
        this.q(
          'INSERT INTO passkeys (id, user_id, public_key, counter, transports, label, created_at) SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE webauthn_id = ?',
          p.id,
          p.public_key,
          p.counter,
          JSON.stringify(p.transports),
          p.label,
          now,
          u.webauthn_id,
        ),
      ])
    }
    catch {
      return null
    }
    const row = await this.q('SELECT id FROM users WHERE webauthn_id = ?', u.webauthn_id).first<{ id: number }>()
    return row?.id ?? null
  }

  userByGithub(githubId: number) {
    return this.q(`SELECT ${USER_COLS} FROM users WHERE github_id = ?`, githubId).first<User>()
  }

  /** 只用 GitHub 注册：没有通行密钥、没有恢复码。用户名被占了、或者这个 GitHub 账号已经绑在别的账号上，返回 null */
  async registerGithub(u: { username: string, webauthn_id: string, github_id: number, github_login: string }, now: number): Promise<number | null> {
    try {
      const r = await this.q(
        "INSERT INTO users (username, webauthn_id, recovery_hash, created_at, github_id, github_login) VALUES (?, ?, '', ?, ?, ?) RETURNING id",
        u.username,
        u.webauthn_id,
        now,
        u.github_id,
        u.github_login,
      ).first<{ id: number }>()
      return r?.id ?? null
    }
    catch {
      return null
    }
  }

  /** 绑上 GitHub。账号已经绑了别的、或者这个 GitHub 账号绑在别的账号上，返回 false */
  async linkGithub(userId: number, githubId: number, login: string) {
    try {
      const r = await this.q('UPDATE users SET github_id = ?, github_login = ? WHERE id = ? AND (github_id IS NULL OR github_id = ?)', githubId, login, userId, githubId).run()
      return r.meta.changes > 0
    }
    catch {
      return false
    }
  }

  /** GitHub 上改了名：登录、重新确认时顺手更新 */
  async touchGithubLogin(userId: number, login: string) {
    await this.q('UPDATE users SET github_login = ? WHERE id = ?', login, userId).run()
  }

  /** 解绑；账号没有通行密钥时不解（解了就登不上了），返回 false */
  async unlinkGithub(userId: number) {
    const r = await this.q(
      'UPDATE users SET github_id = NULL, github_login = NULL WHERE id = ? AND github_id IS NOT NULL AND EXISTS (SELECT 1 FROM passkeys WHERE user_id = ?)',
      userId,
      userId,
    ).run()
    return r.meta.changes > 0
  }

  async setGithubShown(userId: number, shown: boolean) {
    await this.q('UPDATE users SET github_shown = ? WHERE id = ?', shown ? 1 : 0, userId).run()
  }

  /** 给没有恢复码的账号（只用 GitHub 注册的）补一张；已经有了就不动，返回 false */
  async setRecoveryIfMissing(userId: number, recoveryHash: string) {
    const r = await this.q("UPDATE users SET recovery_hash = ? WHERE id = ? AND recovery_hash = ''", recoveryHash, userId).run()
    return r.meta.changes > 0
  }

  recoveryHash(username: string) {
    // 没有恢复码的账号（空串）当作查无此人：空的恢复码永远对不上
    return this.q("SELECT id, recovery_hash FROM users WHERE username = ? AND recovery_hash <> ''", username).first<{ id: number, recovery_hash: string }>()
  }

  /** 恢复成功之后：换一张恢复码，这个账号别的恢复流程和别的会话全部作废（凭旧码开的流程不能再用，别处的登录都退出） */
  async afterRecovery(userId: number, recoveryHash: string) {
    await this.d1.batch([
      this.q('UPDATE users SET recovery_hash = ? WHERE id = ?', recoveryHash, userId),
      this.q("DELETE FROM flows WHERE user_id = ? AND kind = 'recover'", userId),
      this.q('DELETE FROM sessions WHERE user_id = ?', userId),
    ])
  }

  /** 删号：账号名下的东西一起删，一个事务 */
  async purgeUser(userId: number) {
    const tables = ['passkeys', 'sessions', 'flows', 'oauth_states', 'device_grants', 'machines', 'tokens', 'usage', 'activity', 'project_usage', 'project_activity', 'projects', 'oauth_grants', 'oauth_codes', 'oauth_tokens']
    await this.d1.batch([
      ...tables.map(t => this.q(`DELETE FROM ${t} WHERE user_id = ?`, userId)),
      this.q('DELETE FROM users WHERE id = ?', userId),
    ])
  }

  // ---------- 通行密钥 ----------

  passkey(id: string) {
    return this.q('SELECT * FROM passkeys WHERE id = ?', id).first<Passkey>()
  }

  async passkeysOf(userId: number) {
    const r = await this.q('SELECT id, label, transports, created_at, last_used FROM passkeys WHERE user_id = ? ORDER BY created_at', userId).all<
      Pick<Passkey, 'id' | 'label' | 'transports' | 'created_at' | 'last_used'>
    >()
    return r.results
  }

  /** 给已有的账号加一把。这个凭证 id 已经登记过（不管是谁的）、或者账号已经不在了，返回 false */
  async addPasskey(userId: number, p: NewPasskey, now: number) {
    const r = await this.q(
      `INSERT INTO passkeys (id, user_id, public_key, counter, transports, label, created_at)
       SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE id = ? ON CONFLICT DO NOTHING`,
      p.id,
      p.public_key,
      p.counter,
      JSON.stringify(p.transports),
      p.label,
      now,
      userId,
    ).run()
    return r.meta.changes > 0
  }

  async touchPasskey(id: string, counter: number, now: number) {
    await this.q('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?', counter, now, id).run()
  }

  /** 删一把通行密钥；没绑 GitHub 时最后一把不删（没有密码，删了就只剩恢复码了） */
  async deletePasskey(userId: number, id: string): Promise<'ok' | 'last' | 'missing'> {
    const r = await this.q(
      `DELETE FROM passkeys WHERE id = ? AND user_id = ?
       AND ((SELECT COUNT(*) FROM passkeys WHERE user_id = ?) > 1 OR (SELECT github_id FROM users WHERE id = ?) IS NOT NULL)`,
      id,
      userId,
      userId,
      userId,
    ).run()
    if (r.meta.changes > 0) return 'ok'
    return (await this.q('SELECT 1 AS x FROM passkeys WHERE id = ? AND user_id = ?', id, userId).first()) ? 'last' : 'missing'
  }

  // ---------- 一次通行密钥流程 ----------

  async putFlow(f: Flow) {
    await this.q(
      'INSERT INTO flows (id, kind, challenge, username, webauthn_id, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      f.id,
      f.kind,
      f.challenge,
      f.username,
      f.webauthn_id,
      f.user_id,
      f.expires_at,
    ).run()
  }

  /** 取出并作废：同一个挑战只能用一次 */
  async takeFlow(id: string, kind: FlowKind, now: number) {
    const f = await this.q('DELETE FROM flows WHERE id = ? RETURNING *', id).first<Flow>()
    return f && f.kind === kind && f.expires_at > now ? f : null
  }

  // ---------- GitHub 授权 ----------

  async putOAuthState(s: OAuthState) {
    await this.q(
      'INSERT INTO oauth_states (id, purpose, verifier, user_id, next, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      s.id,
      s.purpose,
      s.verifier,
      s.user_id,
      s.next,
      s.expires_at,
    ).run()
  }

  /** 取出并作废：同一个 state 只能用一次 */
  async takeOAuthState(id: string, now: number) {
    const s = await this.q('DELETE FROM oauth_states WHERE id = ? RETURNING *', id).first<OAuthState>()
    return s && s.expires_at > now ? s : null
  }

  async putGithubSignup(id: string, githubId: number, login: string, expiresAt: number) {
    await this.q('INSERT INTO github_signups (id, github_id, github_login, expires_at) VALUES (?, ?, ?, ?)', id, githubId, login, expiresAt).run()
  }

  async githubSignup(id: string, now: number) {
    return this.q('SELECT github_id, github_login FROM github_signups WHERE id = ? AND expires_at > ?', id, now).first<{ github_id: number, github_login: string }>()
  }

  async deleteGithubSignup(id: string) {
    await this.q('DELETE FROM github_signups WHERE id = ?', id).run()
  }

  // ---------- 会话 ----------

  /** 账号已经不在了（登录和删号撞上）就不建，返回 false */
  async putSession(tokenHash: string, userId: number, expiresAt: number) {
    const r = await this.q('INSERT INTO sessions (token_hash, user_id, expires_at) SELECT ?, id, ? FROM users WHERE id = ?', tokenHash, expiresAt, userId).run()
    return r.meta.changes > 0
  }

  /** 会话对应的账号；账号不在了的会话不算数 */
  async sessionUser(tokenHash: string, now: number) {
    const r = await this.q(
      'SELECT s.user_id FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?',
      tokenHash,
      now,
    ).first<{ user_id: number }>()
    return r?.user_id ?? null
  }

  /** 退出这个账号别处的登录，只留当前这一个会话 */
  /** 这个会话刚用 GitHub 重新确认过身份：到 until 之前敏感操作不用再做通行密钥断言 */
  async markFresh(tokenHash: string, until: number) {
    await this.q('UPDATE sessions SET fresh_until = ? WHERE token_hash = ?', until, tokenHash).run()
  }

  /** 用掉一次"刚确认过"：还在时效内就作废它并返回 true。一次确认只换一次敏感操作 */
  async takeFresh(tokenHash: string, now: number) {
    const r = await this.q('UPDATE sessions SET fresh_until = 0 WHERE token_hash = ? AND fresh_until > ?', tokenHash, now).run()
    return r.meta.changes > 0
  }

  async deleteOtherSessions(userId: number, keepHash: string) {
    await this.q('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, keepHash).run()
  }

  async deleteSession(tokenHash: string) {
    await this.q('DELETE FROM sessions WHERE token_hash = ?', tokenHash).run()
  }

  // ---------- 设备授权 ----------

  /** user_code 撞了返回 false（调用方换一个再试） */
  async putGrant(g: { device_hash: string, user_code: string, machine_id: string, machine_name: string, expires_at: number }) {
    const r = await this.q(
      'INSERT INTO device_grants (device_hash, user_code, machine_id, machine_name, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      g.device_hash,
      g.user_code,
      g.machine_id,
      g.machine_name,
      g.expires_at,
    ).run()
    return r.meta.changes > 0
  }

  /** 确认页：还在等确认、没过期的那一条 */
  grantByCode(userCode: string, now: number) {
    return this.q("SELECT * FROM device_grants WHERE user_code = ? AND status = 'pending' AND expires_at > ?", userCode, now).first<Grant>()
  }

  /** 确认或拒绝；只对还在等确认的生效 */
  async decideGrant(userCode: string, userId: number, approve: boolean, now: number) {
    const r = await this.q(
      "UPDATE device_grants SET status = ?, user_id = ? WHERE user_code = ? AND status = 'pending' AND expires_at > ?",
      approve ? 'approved' : 'denied',
      userId,
      userCode,
      now,
    ).run()
    return r.meta.changes > 0
  }

  grantByDevice(deviceHash: string) {
    return this.q('SELECT * FROM device_grants WHERE device_hash = ?', deviceHash).first<Grant>()
  }

  async touchGrant(deviceHash: string, now: number) {
    await this.q('UPDATE device_grants SET polled_at = ? WHERE device_hash = ?', now, deviceHash).run()
  }

  async deleteGrant(deviceHash: string) {
    await this.q('DELETE FROM device_grants WHERE device_hash = ?', deviceHash).run()
  }

  /**
   * 把确认过的授权换成机器令牌，一个事务：建机器（已经在账号下就留着原来的名字）、作废这台机器之前的令牌、
   * 发新令牌、删掉授权。授权只能取走一次：第二个来换的在事务里已经看不到它，什么都发不出来。
   * 确认的人删号了也发不出来（JOIN users）
   */
  async redeemGrant(deviceHash: string, tokenHash: string, now: number): Promise<TokenIdentity | null> {
    const grant = `FROM device_grants g JOIN users u ON u.id = g.user_id WHERE g.device_hash = ? AND g.status = 'approved' AND g.expires_at > ?`
    await this.d1.batch([
      this.q(`INSERT INTO machines (user_id, id, name, created_at) SELECT g.user_id, g.machine_id, g.machine_name, ? ${grant} ON CONFLICT DO NOTHING`, now, deviceHash, now),
      this.q(`DELETE FROM tokens WHERE EXISTS (SELECT 1 ${grant} AND g.user_id = tokens.user_id AND g.machine_id = tokens.machine_id)`, deviceHash, now),
      this.q(`INSERT INTO tokens (hash, user_id, machine_id, created_at, last_used) SELECT ?, g.user_id, g.machine_id, ?, ? ${grant}`, tokenHash, now, now, deviceHash, now),
      this.q('DELETE FROM device_grants WHERE device_hash = ?', deviceHash),
    ])
    return this.tokenIdentity(tokenHash)
  }

  // ---------- 机器与令牌 ----------

  tokenIdentity(tokenHash: string) {
    return this.q(
      `SELECT t.user_id, u.username, t.machine_id, m.name AS machine_name
       FROM tokens t JOIN users u ON u.id = t.user_id JOIN machines m ON m.user_id = t.user_id AND m.id = t.machine_id
       WHERE t.hash = ?`,
      tokenHash,
    ).first<TokenIdentity>()
  }

  /** 记一下令牌刚用过；一分钟内用过就不写 */
  async touchToken(tokenHash: string, now: number) {
    await this.q('UPDATE tokens SET last_used = ? WHERE hash = ? AND last_used < ?', now, tokenHash, now - 60_000).run()
  }

  async deleteToken(tokenHash: string) {
    await this.q('DELETE FROM tokens WHERE hash = ?', tokenHash).run()
  }

  async machinesOf(userId: number) {
    const r = await this.q(
      `SELECT m.id, m.name, m.created_at, m.self_reported,
              MAX(m.last_seen, COALESCE((SELECT MAX(last_used) FROM tokens t WHERE t.user_id = m.user_id AND t.machine_id = m.id), 0)) AS last_seen,
              EXISTS (SELECT 1 FROM tokens t WHERE t.user_id = m.user_id AND t.machine_id = m.id) AS connected,
              (SELECT COUNT(DISTINCT hour) FROM activity a WHERE a.user_id = m.user_id AND a.machine_id = m.id) AS hours
       FROM machines m WHERE m.user_id = ? ORDER BY m.created_at`,
      userId,
    ).all<Machine>()
    return r.results
  }

  /** 接收上传时要看的：每台机器是不是自己报过、已有数据是哪个统计口径 */
  async machineStates(userId: number) {
    const r = await this.q('SELECT id, self_reported, stats_v FROM machines WHERE user_id = ?', userId).all<{ id: string, self_reported: number, stats_v: number }>()
    return r.results
  }

  hasMachine(userId: number, id: string) {
    return this.q('SELECT 1 AS x FROM machines WHERE user_id = ? AND id = ?', userId, id).first()
  }

  async renameMachine(userId: number, id: string, name: string) {
    const r = await this.q('UPDATE machines SET name = ? WHERE user_id = ? AND id = ?', name, userId, id).run()
    return r.meta.changes > 0
  }

  /** 删一台机器：它的令牌一起吊销，它的统计一起删 */
  async deleteMachine(userId: number, id: string) {
    await this.d1.batch([
      this.q('DELETE FROM tokens WHERE user_id = ? AND machine_id = ?', userId, id),
      this.q('DELETE FROM usage WHERE user_id = ? AND machine_id = ?', userId, id),
      this.q('DELETE FROM activity WHERE user_id = ? AND machine_id = ?', userId, id),
      this.q('DELETE FROM project_usage WHERE user_id = ? AND machine_id = ?', userId, id),
      this.q('DELETE FROM project_activity WHERE user_id = ? AND machine_id = ?', userId, id),
      this.pruneProjects(userId),
      this.q('DELETE FROM machines WHERE user_id = ? AND id = ?', userId, id),
    ])
  }

  // ---------- 统计 ----------

  /**
   * 整桶覆盖，一个事务：`buckets` 里每个 (机器, 小时) 的旧行全删，再写入 `usage` / `activity` 里的新行
   * （一个桶可以没有新行——那个小时现在是空的）。行经 JSON 传给 SQLite 自己展开：
   * 一次上传几千行也只是六条语句，不受每条语句 100 个绑定参数的限制。
   *
   * `machines` 是这次收下的机器：没见过的建一行（名字用默认的），`by` 是发这次请求的令牌所属的机器——
   * 它报自己的数据时记成"自己报过"，口径以它为准；别的机器的口径只升不降。
   *
   * `projects` 是这些桶里按项目的行，同样整桶覆盖：不认识项目的旧客户端推来的桶没有这些行，桶里原有的也就清掉了——
   * 一个桶的合计和它按项目的行永远出自同一次上传，不会出现合计换了、按项目的行还是旧的
   */
  async putBuckets(
    userId: number,
    by: string,
    statsV: number,
    machines: string[],
    buckets: { machine: string, hour: number }[],
    usage: UsageRow[],
    activity: ActivityRow[],
    projects: { usage: ProjectUsageRow[], activity: ProjectActivityRow[] },
    now: number,
  ) {
    const [m, b] = [JSON.stringify(machines), JSON.stringify(buckets)]
    const col = (name: string) => `json_extract(value, '$.${name}')`
    const inBuckets = `user_id = ? AND (machine_id, hour) IN (SELECT ${col('machine')}, ${col('hour')} FROM json_each(?))`
    const usageCols = ['steps', 'input', 'output', 'cache_read', 'cache_write', 'cache_write_1h', 'reasoning', 'model_ms']
    const activityCols = ['sessions_started', 'turns', 'tool_calls', 'tool_failures', 'wall_ms', 'lines_added', 'lines_removed', 'chars_added', 'chars_removed']
    await this.d1.batch([
      this.q(
        `INSERT INTO machines (user_id, id, name, created_at) SELECT ?, value, 'machine-' || substr(value, 1, 6), ? FROM json_each(?) WHERE true ON CONFLICT DO NOTHING`,
        userId,
        now,
        m,
      ),
      this.q(
        `UPDATE machines SET last_seen = ?, stats_v = CASE WHEN id = ? THEN ? ELSE MAX(stats_v, ?) END, self_reported = MAX(self_reported, id = ?)
         WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
        now,
        by,
        statsV,
        statsV,
        by,
        userId,
        m,
      ),
      this.q(`DELETE FROM usage WHERE ${inBuckets}`, userId, b),
      this.q(`DELETE FROM activity WHERE ${inBuckets}`, userId, b),
      this.q(
        `INSERT INTO usage (user_id, machine_id, hour, provider, model, ${usageCols.join(', ')})
         SELECT ?, ${['machine', 'hour', 'provider', 'model', ...usageCols].map(col).join(', ')} FROM json_each(?)`,
        userId,
        JSON.stringify(usage),
      ),
      this.q(
        `INSERT INTO activity (user_id, machine_id, hour, provider, ${activityCols.join(', ')})
         SELECT ?, ${['machine', 'hour', 'provider', ...activityCols].map(col).join(', ')} FROM json_each(?)`,
        userId,
        JSON.stringify(activity),
      ),
      this.q(`DELETE FROM project_usage WHERE ${inBuckets}`, userId, b),
      this.q(`DELETE FROM project_activity WHERE ${inBuckets}`, userId, b),
      this.q(
        `INSERT INTO project_usage (user_id, machine_id, hour, project, provider, model, ${usageCols.join(', ')})
         SELECT ?, ${['machine', 'hour', 'project', 'provider', 'model', ...usageCols].map(col).join(', ')} FROM json_each(?)`,
        userId,
        JSON.stringify(projects.usage),
      ),
      this.q(
        `INSERT INTO project_activity (user_id, machine_id, hour, project, provider, ${activityCols.join(', ')})
         SELECT ?, ${['machine', 'hour', 'project', 'provider', ...activityCols].map(col).join(', ')} FROM json_each(?)`,
        userId,
        JSON.stringify(projects.activity),
      ),
      // 没见过的项目建一行（私有）；数据全没了的项目连同它的可见性一起删
      this.q(
        'INSERT INTO projects (user_id, name, created_at) SELECT ?, value, ? FROM json_each(?) WHERE true ON CONFLICT DO NOTHING',
        userId,
        now,
        JSON.stringify([...new Set([...projects.usage, ...projects.activity].map(r => r.project))]),
      ),
      this.pruneProjects(userId),
    ])
  }

  // ---------- 项目 ----------

  /** 删掉已经没有任何数据的项目 */
  private pruneProjects(userId: number) {
    return this.q(
      `DELETE FROM projects WHERE user_id = ?
         AND NOT EXISTS (SELECT 1 FROM project_activity a WHERE a.user_id = projects.user_id AND a.project = projects.name)
         AND NOT EXISTS (SELECT 1 FROM project_usage u WHERE u.user_id = projects.user_id AND u.project = projects.name)`,
      userId,
    )
  }

  /** 这个账号的全部项目，按名字排 */
  async projectsOf(userId: number) {
    const r = await this.q('SELECT name, level FROM projects WHERE user_id = ? ORDER BY name', userId).all<Project>()
    return r.results
  }

  /** 改一个项目的可见性；没有这个项目返回 false */
  async setProjectLevel(userId: number, name: string, level: string) {
    const r = await this.q('UPDATE projects SET level = ? WHERE user_id = ? AND name = ?', level, userId, name).run()
    return r.meta.changes > 0
  }

  // ---------- 读：汇总用的分组查询。范围是 [from, to) 的 unix 秒；tz 是本地时间比 UTC 快多少秒 ----------
  // `project` 是 null 读账号的合计，给了名字读那一个项目的（另外两张表，见 0004_projects.sql）

  private scope(table: 'usage' | 'activity', project: string | null) {
    return project === null ? { table, also: '', args: [] } : { table: `project_${table}`, also: ' AND project = ?', args: [project] }
  }

  async usageByDay(userId: number, from: number, to: number, tz: number, project: string | null = null) {
    const s = this.scope('usage', project)
    const r = await this.q(
      `SELECT CAST((hour + ?) / 86400 AS INTEGER) AS day, provider, model, SUM(steps) AS steps, SUM(input) AS input, SUM(output) AS output,
              SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(cache_write_1h) AS cache_write_1h,
              SUM(reasoning) AS reasoning, SUM(model_ms) AS model_ms
       FROM ${s.table} WHERE user_id = ? AND hour >= ? AND hour < ?${s.also} GROUP BY day, provider, model`,
      tz,
      userId,
      from,
      to,
      ...s.args,
    ).all<UsageByDay>()
    return r.results
  }

  async activityByDay(userId: number, from: number, to: number, tz: number, project: string | null = null) {
    const s = this.scope('activity', project)
    const r = await this.q(
      `SELECT CAST((hour + ?) / 86400 AS INTEGER) AS day, provider, SUM(sessions_started) AS sessions, SUM(turns) AS turns,
              SUM(tool_calls) AS tool_calls, SUM(tool_failures) AS tool_failures, SUM(wall_ms) AS wall_ms,
              SUM(lines_added) AS lines_added, SUM(lines_removed) AS lines_removed, SUM(chars_added) AS chars_added, SUM(chars_removed) AS chars_removed
       FROM ${s.table} WHERE user_id = ? AND hour >= ? AND hour < ?${s.also} GROUP BY day, provider`,
      tz,
      userId,
      from,
      to,
      ...s.args,
    ).all<ActivityByDay>()
    return r.results
  }

  /** 一周里的每个小时（slot 0 是本地周四 0 点：1970-01-01 是周四）各有多少轮 */
  async turnsByWeekHour(userId: number, from: number, to: number, tz: number, project: string | null = null) {
    const s = this.scope('activity', project)
    const r = await this.q(
      `SELECT CAST((hour + ?) / 3600 AS INTEGER) % 168 AS slot, SUM(turns) AS turns
       FROM ${s.table} WHERE user_id = ? AND hour >= ? AND hour < ?${s.also} GROUP BY slot`,
      tz,
      userId,
      from,
      to,
      ...s.args,
    ).all<{ slot: number, turns: number }>()
    return r.results
  }

  /** 价格表的全部行（几十行）。写入不走这里，见 scripts/prices.ts */
  async prices() {
    // 这张表由 scripts/prices.ts 写，行数它自己封了顶；这里再封一道，表万一被灌大了也不至于每个实例都整张读进来
    const r = await this.q('SELECT model, schedule FROM prices ORDER BY updated_at DESC LIMIT 2000').all<{ model: string, schedule: string }>()
    return r.results
  }

  // ---------- 可见性 ----------

  async setVisibility(userId: number, visibility: string) {
    await this.q('UPDATE users SET visibility = ? WHERE id = ?', visibility, userId).run()
  }

  async setReadKey(userId: number, key: string) {
    await this.q('UPDATE users SET read_key = ? WHERE id = ?', key, userId).run()
  }

  /** 账号名下已经上传的数据的概况（设置页用） */
  async uploaded(userId: number): Promise<Uploaded> {
    const a = await this.q(
      `SELECT COUNT(DISTINCT machine_id || '/' || hour) AS hours, MIN(hour) AS first_hour, MAX(hour) AS last_hour,
              COALESCE(SUM(sessions_started), 0) AS sessions, COALESCE(SUM(turns), 0) AS turns
       FROM activity WHERE user_id = ?`,
      userId,
    ).first<Omit<Uploaded, 'tokens'>>()
    const u = await this.q('SELECT COALESCE(SUM(input + output + cache_read + cache_write), 0) AS tokens FROM usage WHERE user_id = ?', userId).first<{ tokens: number }>()
    return { ...a!, tokens: u!.tokens }
  }

  // ---------- MCP 的 OAuth ----------

  async putClient(c: { id: string, name: string, uri: string, redirect_uris: string[] }, now: number) {
    await this.q('INSERT INTO oauth_clients (id, name, uri, redirect_uris, created_at) VALUES (?, ?, ?, ?, ?)', c.id, c.name, c.uri, JSON.stringify(c.redirect_uris), now).run()
  }

  async client(id: string): Promise<OAuthClient | null> {
    const r = await this.q('SELECT * FROM oauth_clients WHERE id = ?', id).first<Omit<OAuthClient, 'redirect_uris'> & { redirect_uris: string }>()
    return r && { ...r, redirect_uris: JSON.parse(r.redirect_uris) as string[] }
  }

  /** 这个账号有没有授权过这个客户端（确认页上提示"之前允许过"） */
  hasOAuthGrant(userId: number, clientId: string) {
    return this.q('SELECT 1 AS x FROM oauth_grants WHERE user_id = ? AND client_id = ?', userId, clientId).first()
  }

  /** 账号已经不在了（确认和删号撞上）就不建，返回 false */
  async putCode(c: { hash: string, user_id: number, client_id: string, redirect_uri: string, challenge: string, scope: string, expires_at: number }) {
    const r = await this.q(
      'INSERT INTO oauth_codes (hash, user_id, client_id, redirect_uri, challenge, scope, expires_at) SELECT ?, id, ?, ?, ?, ?, ? FROM users WHERE id = ?',
      c.hash,
      c.client_id,
      c.redirect_uri,
      c.challenge,
      c.scope,
      c.expires_at,
      c.user_id,
    ).run()
    return r.meta.changes > 0
  }

  /** 取出并作废：同一个授权码只能换一次 */
  async takeCode(hash: string, now: number) {
    const c = await this.q('DELETE FROM oauth_codes WHERE hash = ? RETURNING *', hash).first<{ user_id: number, client_id: string, redirect_uri: string, challenge: string, scope: string, expires_at: number }>()
    return c && c.expires_at > now ? c : null
  }

  /**
   * 授权码换令牌，一个事务：建（或更新范围）这个账号对这个客户端的授权，发一对访问令牌和刷新令牌。
   * 账号不在了什么都不建，返回 null；否则返回授权的 id
   */
  async grantTokens(g: { user_id: number, client_id: string, scope: string }, tokens: { hash: string, kind: 'access' | 'refresh', expires_at: number }[], now: number): Promise<number | null> {
    const grant = 'FROM oauth_grants g JOIN users u ON u.id = g.user_id WHERE g.user_id = ? AND g.client_id = ?'
    await this.d1.batch([
      this.q(
        `INSERT INTO oauth_grants (user_id, client_id, scope, created_at, last_used) SELECT id, ?, ?, ?, ? FROM users WHERE id = ?
         ON CONFLICT (user_id, client_id) DO UPDATE SET scope = excluded.scope, last_used = excluded.last_used`,
        g.client_id,
        g.scope,
        now,
        now,
        g.user_id,
      ),
      ...tokens.map(t => this.q(`INSERT INTO oauth_tokens (hash, grant_id, user_id, kind, expires_at) SELECT ?, g.id, g.user_id, ?, ? ${grant}`, t.hash, t.kind, t.expires_at, g.user_id, g.client_id)),
    ])
    const r = await this.q(`SELECT g.id ${grant}`, g.user_id, g.client_id).first<{ id: number }>()
    return r?.id ?? null
  }

  /** 给已有的授权再发令牌（刷新时用）；授权已经被吊销了什么都不发，返回 false */
  async addTokens(grantId: number, tokens: { hash: string, kind: 'access' | 'refresh', expires_at: number }[]) {
    const results = await this.d1.batch(
      tokens.map(t => this.q('INSERT INTO oauth_tokens (hash, grant_id, user_id, kind, expires_at) SELECT ?, id, user_id, ?, ? FROM oauth_grants WHERE id = ?', t.hash, t.kind, t.expires_at, grantId)),
    )
    return results.every(r => r.meta.changes > 0)
  }

  /** 一个令牌和它所属的授权；没有这个令牌是 null。过没过期、用没用过由调用方判断 */
  oauthToken(hash: string) {
    return this.q(
      `SELECT t.grant_id, t.user_id, t.kind, t.used, t.expires_at, g.client_id, g.scope
       FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ?`,
      hash,
    ).first<{ grant_id: number, user_id: number, kind: 'access' | 'refresh', used: number, expires_at: number, client_id: string, scope: string }>()
  }

  /** 把刷新令牌记成用过了；已经用过（另一个请求抢先）返回 false */
  async useRefresh(hash: string) {
    const r = await this.q("UPDATE oauth_tokens SET used = 1 WHERE hash = ? AND kind = 'refresh' AND used = 0", hash).run()
    return r.meta.changes > 0
  }

  /** 访问令牌对应的账号和授权；过期的、账号不在了的不算数 */
  oauthIdentity(hash: string, now: number) {
    return this.q(
      `SELECT t.user_id, u.username, t.grant_id, g.client_id, g.scope
       FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN users u ON u.id = t.user_id
       WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ?`,
      hash,
      now,
    ).first<OAuthIdentity>()
  }

  /** 记一下授权刚用过；一分钟内用过就不写 */
  async touchOAuthGrant(id: number, now: number) {
    await this.q('UPDATE oauth_grants SET last_used = ? WHERE id = ? AND last_used < ?', now, id, now - 60_000).run()
  }

  async deleteOAuthToken(hash: string) {
    await this.q('DELETE FROM oauth_tokens WHERE hash = ?', hash).run()
  }

  /** 吊销一次授权和它的全部令牌。给了 userId 就只删这个账号的；没有这次授权返回 false */
  async revokeOAuthGrant(id: number, userId?: number) {
    const owned = userId === undefined ? '' : ' AND user_id = ?'
    const args = userId === undefined ? [id] : [id, userId]
    const results = await this.d1.batch([
      this.q(`DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE id = ?${owned})`, ...args),
      this.q(`DELETE FROM oauth_grants WHERE id = ?${owned}`, ...args),
    ])
    return (results[1]?.meta.changes ?? 0) > 0
  }

  async grantsOf(userId: number) {
    const r = await this.q(
      `SELECT g.id, g.client_id, c.name, c.uri, c.redirect_uris, g.scope, g.created_at, g.last_used
       FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id WHERE g.user_id = ? ORDER BY g.created_at`,
      userId,
    ).all<OAuthGrantInfo>()
    return r.results
  }

  // ---------- 限流与清理 ----------

  /** 这个 key 在这一分钟里第几次了（含这一次） */
  async hit(key: string, now: number) {
    const r = await this.q(
      'INSERT INTO attempts (key, minute, n) VALUES (?, ?, 1) ON CONFLICT (key, minute) DO UPDATE SET n = n + 1 RETURNING n',
      key,
      Math.floor(now / 60_000),
    ).first<{ n: number }>()
    return r?.n ?? 1
  }

  /**
   * 这个 key 这一分钟还有没有额度：有就记一次、返回 true；满了返回 false，而且什么都不写。
   * 和 `hit` 的区别就在"满了不写"：公开的读接口谁都能打，被拒掉的请求不能反过来耗数据库的写配额
   */
  async take(key: string, now: number, max: number) {
    const r = await this.q(
      'INSERT INTO attempts (key, minute, n) VALUES (?, ?, 1) ON CONFLICT (key, minute) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n',
      key,
      Math.floor(now / 60_000),
      max,
    ).first<{ n: number }>()
    return r !== null
  }

  /** 清掉过期的行。定时任务每天跑一次 */
  async sweep(now: number) {
    await this.d1.batch([
      this.q('DELETE FROM flows WHERE expires_at <= ?', now),
      this.q('DELETE FROM oauth_states WHERE expires_at <= ?', now),
      this.q('DELETE FROM github_signups WHERE expires_at <= ?', now),
      this.q('DELETE FROM sessions WHERE expires_at <= ?', now),
      this.q('DELETE FROM device_grants WHERE expires_at <= ?', now),
      this.q('DELETE FROM oauth_codes WHERE expires_at <= ?', now),
      this.q('DELETE FROM oauth_tokens WHERE expires_at <= ?', now),
      // 没有令牌了的授权留着：设置页上还看得到，客户端也可能再来刷新——刷新令牌过期了它就得重新授权，那时会更新这一行
      // 注册了却一个月都没人授权过的客户端删掉（随手注册的、授权半途放弃的）
      this.q('DELETE FROM oauth_clients WHERE created_at <= ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)', now - 30 * 86_400_000),
      this.q('DELETE FROM attempts WHERE minute < ?', Math.floor(now / 60_000) - 60),
    ])
  }
}
