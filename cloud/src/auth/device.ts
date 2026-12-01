// 命令行登录：设备授权（RFC 8628 的形状）。命令行要一对码，用户在浏览器里凭 user_code 确认，
// 命令行拿 device_code 轮询，确认后换到这台机器的令牌。通行密钥只在浏览器里，命令行始终碰不到。

import { body, fail, json, randomFrom, randomToken, sha256 } from '../http.ts'
import { machineName } from './account.ts'
import type { Ctx } from './session.ts'
import { at, limited, sessionUser, tokenIdentity } from './session.ts'

const GRANT_MS = 10 * 60_000
/** 命令行两次轮询至少隔这么久（秒） */
const INTERVAL = 5
const MACHINE_ID = /^[\w-]{1,64}$/

/** 给人抄的码：去掉易混字符，XXXX-XXXX */
function userCode() {
  return randomFrom('BCDFGHJKLMNPQRSTVWXZ23456789', 8).replace(/^(.{4})/, '$1-')
}

/** 用户手输的码：大小写、连字符、空格都不计较 */
function normCode(v: unknown) {
  const s = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '')
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : ''
}

export async function deviceRoutes(c: Ctx): Promise<Response | null> {
  // ---------- 命令行一侧：不带任何凭据 ----------
  if (at(c, 'POST', '/v1/device')) {
    const b = await body(c.req)
    const machineId = String(b.machine_id ?? '')
    if (!MACHINE_ID.test(machineId)) return fail('bad_machine')
    const slow = await limited(c, `device:${c.ip}`, 10)
    if (slow) return slow
    const deviceCode = randomToken()
    const grant = {
      device_hash: await sha256(deviceCode),
      machine_id: machineId,
      machine_name: machineName(b.machine_name) || `machine-${machineId.slice(0, 6)}`,
      expires_at: c.now + GRANT_MS,
    }
    // user_code 只有 8 位，撞上还没过期的就换一个
    let code = userCode()
    for (let i = 0; !(await c.db.putGrant({ ...grant, user_code: code })); i++) {
      if (i >= 5) return fail('internal', 500)
      code = userCode()
    }
    return json({
      device_code: deviceCode,
      user_code: code,
      verification_uri: `${c.origin}/device`,
      verification_uri_complete: `${c.origin}/device?code=${code}`,
      expires_in: GRANT_MS / 1000,
      interval: INTERVAL,
    })
  }

  if (at(c, 'POST', '/v1/device/token')) {
    const hash = await sha256(String((await body(c.req)).device_code ?? ''))
    const g = await c.db.grantByDevice(hash)
    if (!g || g.expires_at <= c.now) {
      if (g) await c.db.deleteGrant(hash)
      return fail('expired_token')
    }
    if (g.status === 'denied') {
      await c.db.deleteGrant(hash)
      return fail('access_denied')
    }
    if (g.status === 'pending') {
      // 留一秒的余量：客户端按 interval 睡，网络快慢会让间隔略短
      const tooSoon = c.now - g.polled_at < (INTERVAL - 1) * 1000
      await c.db.touchGrant(hash, c.now)
      return fail(tooSoon ? 'slow_down' : 'authorization_pending')
    }
    const token = `harl_${randomToken()}`
    const id = await c.db.redeemGrant(hash, await sha256(token), c.now)
    // 同一个 device_code 被两个请求同时拿来换：只有一个成功
    if (!id) return fail('expired_token')
    return json({ token, user: { username: id.username }, machine: { id: id.machine_id, name: id.machine_name } })
  }

  if (at(c, 'POST', '/v1/auth/revoke')) {
    const t = await tokenIdentity(c)
    if (!t) return fail('unauthorized', 401)
    await c.db.deleteToken(t.hash)
    return json({ ok: true })
  }

  // ---------- 浏览器一侧：确认页，要登录 ----------
  const grantInfo = at(c, 'GET', '/v1/device/grant')
  const approve = at(c, 'POST', '/v1/device/approve')
  if (!grantInfo && !approve) return null
  const uid = await sessionUser(c)
  if (uid == null) return fail('unauthorized', 401)
  // user_code 短，按账号限流防枚举
  const slow = await limited(c, `code:${uid}`, 20)
  if (slow) return slow

  if (grantInfo) {
    const g = await c.db.grantByCode(normCode(c.url.searchParams.get('code')), c.now)
    if (!g) return fail('unknown_code', 404)
    return json({
      machine: { id: g.machine_id, name: g.machine_name },
      // 这台机器已经在账号下：这次是重新登录，旧令牌会作废
      known: !!(await c.db.hasMachine(uid, g.machine_id)),
      expires_in: Math.ceil((g.expires_at - c.now) / 1000),
    })
  }
  const b = await body(c.req)
  const ok = await c.db.decideGrant(normCode(b.user_code), uid, b.approve === true, c.now)
  return ok ? json({ ok: true }) : fail('unknown_code', 404)
}
