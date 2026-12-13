// 账号的接口：注册、登录、恢复、登出、自己的资料、通行密钥、GitHub 和机器的管理。
// 账号 = 用户名 + 登录方式（通行密钥、GitHub，至少一种），没有密码。恢复码在注册通行密钥时给一次，
// 丢了全部通行密钥时凭它再绑一把；只用 GitHub 注册的账号第一次加通行密钥时才拿到恢复码。
//
// 加、删通行密钥，解绑 GitHub 和删号都要当场确认身份（`reverify`，见 proof.ts）。

import { body, fail, json, randomFrom, randomHex, randomToken, sha256 } from '../http.ts'
import { LEVELS, parseLevel, parseVisibility, validVisibility } from '../read/visibility.ts'
import { loginOptions, registrationOptions, verifyLogin, verifyRegistration } from './passkey.ts'
import type { Ctx } from './session.ts'
import { reverify } from './proof.ts'
import { at, endSession, limited, session, startSession, tokenIdentity } from './session.ts'

export const USERNAME = /^[a-z0-9_]{3,20}$/
/** 留给服务自己的名字：看起来像官方账号的不让注册 */
export const RESERVED = new Set(['admin', 'administrator', 'api', 'harl', 'official', 'root', 'support', 'system'])

/** 恢复码：去掉易混字符，4 段 × 5 位（约 99 位熵，所以存 sha256 就够，不需要慢哈希） */
function recoveryCode() {
  return randomFrom('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 20).match(/.{5}/g)!.join('-')
}

/** 用户手抄的恢复码：大小写、连字符、空格都不计较 */
function normRecovery(s: unknown) {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function label(v: unknown) {
  return String(v ?? '').trim().slice(0, 40)
}

/** 机器名：去掉首尾空白，最多 40 个字符；空的不算 */
export function machineName(v: unknown) {
  return String(v ?? '').trim().slice(0, 40)
}

/** 登录成功的应答：建会话，带上页面要的全部。账号在这一刻被删了就当通行密钥不认 */
async function signedIn(c: Ctx, userId: number, extra: Record<string, unknown>) {
  const cookie = await startSession(c, userId)
  const body = cookie && (await me(c, userId))
  return cookie && body ? json({ ...body, ...extra }, 200, cookie) : fail('passkey_failed', 401)
}

/** 登录后页面要的全部：资料、通行密钥、机器 */
export async function me(c: Ctx, userId: number) {
  const [user, passkeys, machines, uploaded, projects] = await Promise.all([
    c.db.userById(userId),
    c.db.passkeysOf(userId),
    c.db.machinesOf(userId),
    c.db.uploaded(userId),
    c.db.projectsOf(userId),
  ])
  if (!user) return null
  return {
    user: { username: user.username, created_at: user.created_at, has_recovery: !!user.has_recovery },
    // 绑定的 GitHub；shown = 公开主页上显示
    // 每个面给谁看，和"凭链接"用的只读 key（没生成过是 null）
    visibility: parseVisibility(user.visibility),
    read_key: user.read_key,
    github: user.github_id == null ? null : { login: user.github_login, shown: !!user.github_shown },
    // 上传过的项目，每个一个级别
    projects: projects.map(p => ({ name: p.name, level: parseLevel(p.level) })),
    passkeys: passkeys.map(p => ({ id: p.id, label: p.label, created_at: p.created_at, last_used: p.last_used })),
    machines: machines.map(m => ({ ...m, connected: !!m.connected, self_reported: !!m.self_reported })),
    uploaded,
  }
}

/**
 * 改可见性：`visibility` 是账号各个面的级别，整份替换（`merge` 时只改提到的面，别的照旧）；`projects`（项目名 → 级别）只改提到的那几个；
 * `github_shown` 主页上显示不显示 GitHub。几样可以一起带。成功返回 null，否则是错误代码
 * （`bad_visibility`，或者提到了没有的项目 `not_found`）。设置页和 MCP 的工具共用
 */
export async function updateSettings(c: Ctx, uid: number, b: Record<string, unknown>, merge = false): Promise<string | null> {
  const levels = b.projects
  if (b.github_shown !== undefined && typeof b.github_shown !== 'boolean') return 'bad_visibility'
  if (b.visibility === undefined && levels === undefined && b.github_shown === undefined) return 'bad_visibility'
  if (levels !== undefined) {
    if (!levels || typeof levels !== 'object' || Array.isArray(levels)) return 'bad_visibility'
    if (Object.values(levels).some(l => !(LEVELS as readonly unknown[]).includes(l))) return 'bad_visibility'
    // 先确认提到的项目都在，再动手改：不留下改了一半的设置
    const known = new Set((await c.db.projectsOf(uid)).map(p => p.name.toLowerCase()))
    const names = Object.keys(levels).map(name => name.toLowerCase())
    // 同一个项目用不同的大小写写了两遍：哪个算数说不清，不收
    if (new Set(names).size !== names.length) return 'bad_visibility'
    if (names.some(name => !known.has(name))) return 'not_found'
  }
  let visibility = null
  if (b.visibility !== undefined) {
    const stored = merge ? parseVisibility((await c.db.userById(uid))?.visibility ?? '{}') : {}
    visibility = validVisibility(merge && b.visibility && typeof b.visibility === 'object' ? { ...stored, ...b.visibility } : b.visibility)
    if (!visibility) return 'bad_visibility'
  }
  if (visibility) await c.db.setVisibility(uid, JSON.stringify(visibility))
  for (const [name, level] of Object.entries((levels ?? {}) as Record<string, string>)) await c.db.setProjectLevel(uid, name, level)
  if (typeof b.github_shown === 'boolean') await c.db.setGithubShown(uid, b.github_shown)
  return null
}

export async function accountRoutes(c: Ctx): Promise<Response | null> {
  const p = c.url.pathname

  // ---------- 注册 ----------
  if (at(c, 'POST', '/v1/auth/passkey/register/options')) {
    const username = String((await body(c.req)).username ?? '').toLowerCase()
    if (!USERNAME.test(username)) return fail('bad_username')
    if (RESERVED.has(username) || (await c.db.userByName(username))) return fail('username_taken', 409)
    return (await limited(c, `register:${c.ip}`, 10)) ?? registrationOptions(c, { kind: 'register', username }, { name: username, webauthnId: randomHex(16) })
  }
  if (at(c, 'POST', '/v1/auth/passkey/register/verify')) {
    const b = await body(c.req)
    const flow = await c.db.takeFlow(String(b.flowId ?? ''), 'register', c.now)
    if (!flow?.username || !flow.webauthn_id) return fail('flow_expired')
    const cred = await verifyRegistration(c, flow, b.response)
    if (!cred) return fail('passkey_failed')
    const recovery = recoveryCode()
    const userId = await c.db.register(
      { username: flow.username, webauthn_id: flow.webauthn_id, recovery_hash: await sha256(normRecovery(recovery)) },
      { id: cred.id, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) },
      c.now,
    )
    // 没建成：选项和校验之间被别人抢注了，或者这个凭证 id 已经登记在别的账号上
    if (userId == null) return (await c.db.userByName(flow.username)) ? fail('username_taken', 409) : fail('passkey_failed')
    return signedIn(c, userId, { recovery, credId: cred.id })
  }

  // ---------- 登录 ----------
  if (at(c, 'POST', '/v1/auth/passkey/login/options')) {
    return (await limited(c, `login:${c.ip}`, 30)) ?? loginOptions(c, (await body(c.req)).credIds)
  }
  if (at(c, 'POST', '/v1/auth/passkey/login/verify')) {
    const b = await body(c.req)
    const r = await verifyLogin(c, b.flowId, b.response)
    if (!r) return fail('passkey_failed', 401)
    return signedIn(c, r.userId, { credId: r.credId })
  }

  // ---------- 恢复：用户名 + 恢复码，绑一把新的通行密钥 ----------
  if (at(c, 'POST', '/v1/auth/recover/options')) {
    const b = await body(c.req)
    const username = String(b.username ?? '').toLowerCase()
    // 只按 IP 限流。恢复码有约 99 位熵，不怕猜；按用户名限流反而让任何人都能把别人的恢复锁死
    const slow = await limited(c, `recover:${c.ip}`, 10)
    if (slow) return slow
    const row = await c.db.recoveryHash(username)
    if (!row || row.recovery_hash !== (await sha256(normRecovery(b.code)))) return fail('bad_recovery', 401)
    const user = (await c.db.userById(row.id))!
    return registrationOptions(c, { kind: 'recover', user_id: user.id }, { name: user.username, webauthnId: user.webauthn_id })
  }
  if (at(c, 'POST', '/v1/auth/recover/verify')) {
    const b = await body(c.req)
    const flow = await c.db.takeFlow(String(b.flowId ?? ''), 'recover', c.now)
    if (flow?.user_id == null) return fail('flow_expired')
    const cred = await verifyRegistration(c, flow, b.response)
    if (!cred) return fail('passkey_failed')
    const added = await c.db.addPasskey(
      flow.user_id,
      { id: cred.id, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) },
      c.now,
    )
    if (!added) return fail('passkey_failed')
    // 用过的恢复码作废，换一张新的；凭旧码开的别的恢复流程、别处的登录一起作废
    const recovery = recoveryCode()
    await c.db.afterRecovery(flow.user_id, await sha256(normRecovery(recovery)))
    return signedIn(c, flow.user_id, { recovery, credId: cred.id })
  }

  if (at(c, 'POST', '/v1/auth/logout')) return json({ ok: true }, 200, await endSession(c))

  // ---------- 自己 ----------
  if (!p.startsWith('/v1/me')) return null

  // 机器令牌只能看到自己是谁、是哪台机器
  if (at(c, 'GET', '/v1/me')) {
    const t = await tokenIdentity(c)
    if (t) return json({ user: { username: t.username }, machine: { id: t.machine_id, name: t.machine_name } })
  }

  const s = await session(c)
  if (!s) return fail('unauthorized', 401)
  const uid = s.userId

  if (at(c, 'GET', '/v1/me')) return json(await me(c, uid))
  // ---------- 可见性 ----------
  // 请求体里可以带账号各个面的 `visibility`，也可以带 `projects`（项目名 → 级别），两样都带也行
  if (at(c, 'PATCH', '/v1/me')) {
    const err = await updateSettings(c, uid, await body(c.req))
    return err ? fail(err, err === 'not_found' ? 404 : 400) : json(await me(c, uid))
  }
  // 生成或重置只读 key：旧的链接全部失效
  if (at(c, 'POST', '/v1/me/read-key')) {
    await c.db.setReadKey(uid, randomToken(18))
    return json(await me(c, uid))
  }
  if (at(c, 'DELETE', '/v1/me')) {
    const denied = await reverify(c, s, await body(c.req))
    if (denied) return denied
    await c.db.purgeUser(uid)
    return json({ ok: true }, 200, await endSession(c))
  }

  // ---------- GitHub：解绑。绑定的发起在 github.ts ----------
  if (at(c, 'DELETE', '/v1/me/github')) {
    const denied = await reverify(c, s, await body(c.req))
    if (denied) return denied
    const user = await c.db.userById(uid)
    if (user?.github_id == null) return fail('not_found', 404)
    // 没有通行密钥的账号解绑了就登不上了
    if (!(await c.db.unlinkGithub(uid))) return fail('last_method')
    return json(await me(c, uid))
  }

  // ---------- 通行密钥管理：每一步都要当场确认身份 ----------
  if (at(c, 'POST', '/v1/me/passkeys/options')) {
    const denied = await reverify(c, s, await body(c.req))
    if (denied) return denied
    const user = (await c.db.userById(uid))!
    return registrationOptions(c, { kind: 'add', user_id: uid }, { name: user.username, webauthnId: user.webauthn_id }, await c.db.passkeysOf(uid))
  }
  if (at(c, 'POST', '/v1/me/passkeys/verify')) {
    const b = await body(c.req)
    const flow = await c.db.takeFlow(String(b.flowId ?? ''), 'add', c.now)
    if (flow?.user_id !== uid) return fail('flow_expired')
    const cred = await verifyRegistration(c, flow, b.response)
    if (!cred) return fail('passkey_failed')
    const added = await c.db.addPasskey(
      uid,
      { id: cred.id, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) },
      c.now,
    )
    if (!added) return fail('passkey_failed')
    // 只用 GitHub 注册的账号第一次有了通行密钥：这时候才有恢复码可给
    const recovery = recoveryCode()
    const fresh = await c.db.setRecoveryIfMissing(uid, await sha256(normRecovery(recovery)))
    return json({ ...(await me(c, uid)), credId: cred.id, ...(fresh ? { recovery } : {}) })
  }
  const passkey = /^\/v1\/me\/passkeys\/([\w-]{8,})$/.exec(p)
  if (passkey && c.req.method === 'DELETE') {
    const denied = await reverify(c, s, await body(c.req))
    if (denied) return denied
    const r = await c.db.deletePasskey(uid, passkey[1]!)
    if (r === 'last') return fail('last_passkey')
    if (r === 'missing') return fail('not_found', 404)
    // 删通行密钥多半是因为那台设备丢了：它上面的登录一起退出
    await c.db.deleteOtherSessions(uid, s.hash)
    return json(await me(c, uid))
  }

  // ---------- 机器管理 ----------
  const machine = /^\/v1\/me\/machines\/([\w-]{1,64})$/.exec(p)
  if (machine && c.req.method === 'PATCH') {
    const name = machineName((await body(c.req)).name)
    if (!name) return fail('bad_name')
    return (await c.db.renameMachine(uid, machine[1]!, name)) ? json(await me(c, uid)) : fail('not_found', 404)
  }
  if (machine && c.req.method === 'DELETE') {
    if (!(await c.db.hasMachine(uid, machine[1]!))) return fail('not_found', 404)
    await c.db.deleteMachine(uid, machine[1]!)
    return json(await me(c, uid))
  }
  return null
}
