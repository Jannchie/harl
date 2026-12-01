// 账号的接口：注册、登录、恢复、登出、自己的资料、通行密钥和机器的管理。
// 账号 = 用户名 + 通行密钥，没有密码。恢复码在注册时给一次，丢了全部通行密钥时凭它再绑一把。

import { body, fail, json, randomFrom, randomHex, sha256 } from '../http.ts'
import { loginOptions, registrationOptions, verifyLogin, verifyRegistration } from './passkey.ts'
import type { Ctx } from './session.ts'
import { at, endSession, limited, sessionUser, startSession, tokenIdentity } from './session.ts'

const USERNAME = /^[a-z0-9_]{3,20}$/
/** 留给服务自己的名字：看起来像官方账号的不让注册 */
const RESERVED = new Set(['admin', 'administrator', 'api', 'harl', 'official', 'root', 'support', 'system'])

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

/** 登录后页面要的全部：资料、通行密钥、机器 */
async function me(c: Ctx, userId: number) {
  const [user, passkeys, machines] = await Promise.all([c.db.userById(userId), c.db.passkeysOf(userId), c.db.machinesOf(userId)])
  if (!user) return null
  return {
    user: { username: user.username, created_at: user.created_at },
    passkeys: passkeys.map(p => ({ id: p.id, label: p.label, created_at: p.created_at, last_used: p.last_used })),
    machines: machines.map(m => ({ ...m, connected: !!m.connected })),
  }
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
    const userId = await c.db.createUser(
      { username: flow.username, webauthn_id: flow.webauthn_id, recovery_hash: await sha256(normRecovery(recovery)) },
      c.now,
    )
    // 选项和校验之间被别人抢注了
    if (userId == null) return fail('username_taken', 409)
    await c.db.addPasskey({ id: cred.id, user_id: userId, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) }, c.now)
    return json({ ...(await me(c, userId)), recovery, credId: cred.id }, 200, await startSession(c, userId))
  }

  // ---------- 登录 ----------
  if (at(c, 'POST', '/v1/auth/passkey/login/options')) {
    return (await limited(c, `login:${c.ip}`, 30)) ?? loginOptions(c, (await body(c.req)).credIds)
  }
  if (at(c, 'POST', '/v1/auth/passkey/login/verify')) {
    const b = await body(c.req)
    const r = await verifyLogin(c, b.flowId, b.response)
    if (!r) return fail('passkey_failed', 401)
    return json({ ...(await me(c, r.userId)), credId: r.credId }, 200, await startSession(c, r.userId))
  }

  // ---------- 恢复：用户名 + 恢复码，绑一把新的通行密钥 ----------
  if (at(c, 'POST', '/v1/auth/recover/options')) {
    const b = await body(c.req)
    const username = String(b.username ?? '').toLowerCase()
    // 不像用户名的不进限流表（key 是用户给的，别让它无限长）
    if (!USERNAME.test(username)) return fail('bad_recovery', 401)
    const slow = (await limited(c, `recover:${c.ip}`, 10)) ?? (await limited(c, `recover-name:${username}`, 5))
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
      { id: cred.id, user_id: flow.user_id, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) },
      c.now,
    )
    if (!added) return fail('passkey_failed')
    // 用过的恢复码作废，换一张新的
    const recovery = recoveryCode()
    await c.db.setRecoveryHash(flow.user_id, await sha256(normRecovery(recovery)))
    return json({ ...(await me(c, flow.user_id)), recovery, credId: cred.id }, 200, await startSession(c, flow.user_id))
  }

  if (at(c, 'POST', '/v1/auth/logout')) return json({ ok: true }, 200, await endSession(c))

  // ---------- 自己 ----------
  if (!p.startsWith('/v1/me')) return null

  // 机器令牌只能看到自己是谁、是哪台机器
  if (at(c, 'GET', '/v1/me')) {
    const t = await tokenIdentity(c)
    if (t) return json({ user: { username: t.username }, machine: { id: t.machine_id, name: t.machine_name } })
  }

  const uid = await sessionUser(c)
  if (uid == null) return fail('unauthorized', 401)

  if (at(c, 'GET', '/v1/me')) return json(await me(c, uid))
  if (at(c, 'DELETE', '/v1/me')) {
    // 删号要用通行密钥再确认一次：光有 Cookie 不够
    const b = await body(c.req)
    const r = await verifyLogin(c, b.flowId, b.response)
    if (r?.userId !== uid) return fail('passkey_failed', 401)
    await c.db.purgeUser(uid)
    return json({ ok: true }, 200, await endSession(c))
  }

  // ---------- 通行密钥管理 ----------
  if (at(c, 'POST', '/v1/me/passkeys/options')) {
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
      { id: cred.id, user_id: uid, public_key: cred.publicKey, counter: cred.counter, transports: cred.transports ?? [], label: label(b.label) },
      c.now,
    )
    return added ? json({ ...(await me(c, uid)), credId: cred.id }) : fail('passkey_failed')
  }
  const passkey = /^\/v1\/me\/passkeys\/([\w-]{8,})$/.exec(p)
  if (passkey && c.req.method === 'DELETE') {
    const r = await c.db.deletePasskey(uid, passkey[1]!)
    if (r === 'last') return fail('last_passkey')
    return r === 'missing' ? fail('not_found', 404) : json(await me(c, uid))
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
