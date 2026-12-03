// GitHub 登录和绑定（OAuth App 的授权码流程，带 PKCE）。GitHub 只用来认人：拿到数字 id 和登录名之后令牌立刻吊销，不存。
//
// 一次授权的目的（purpose）有三种：
// - login：用 GitHub 登录。已经绑了的账号直接登进去；没有账号的先记下这个 GitHub 身份，回登录页挑用户名（signup）
// - link：给已登录的账号绑上 GitHub。和加通行密钥一样多了一种登录方式，所以发起前要当场确认身份（`reverify`），
//   走 POST /v1/me/github/link，不是 GET
// - reauth：只用 GitHub 的账号做敏感操作前重新确认身份。回来后这个会话 5 分钟内可以做一次敏感操作
//
// state 一次一用，只存 sha256；同时种在 HttpOnly Cookie 里，回调时两边对得上才认——别人拿着自己的授权码
// 骗你的浏览器访问回调，Cookie 对不上，登不进他的账号。回调是从 github.com 跳回来的顶层导航，SameSite=Lax 的 Cookie 会带上。

import { base64url, body, fail, json, randomHex, randomToken, readCookie, sha256 } from '../http.ts'
import { me, RESERVED, USERNAME } from './account.ts'
import { reverify } from './proof.ts'
import type { Ctx } from './session.ts'
import { at, cookieName, limited, session, setCookie, startSession } from './session.ts'

/** 一次授权的时限：在 GitHub 上登录、两步验证都够用 */
const STATE_MS = 10 * 60_000
/** 认过 GitHub、还没挑用户名的时限 */
const SIGNUP_MS = 30 * 60_000
/** 用 GitHub 重新确认身份之后，多久之内可以做一次敏感操作 */
const FRESH_MS = 5 * 60_000

const STATE_COOKIE = 'harl-gh'
const SIGNUP_COOKIE = 'harl-gh-signup'

/** 回到站内的哪个页面：只认本站的路径 */
function safeNext(v: unknown, fallback = '/overview') {
  return typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.includes('\\') && v.length <= 512 ? v : fallback
}

/** 站内路径上加一个查询参数 */
function withParam(path: string, key: string, value: string) {
  const u = new URL(path, 'https://x')
  u.searchParams.set(key, value)
  return u.pathname + u.search
}

function redirect(to: string, cookies: string[] = []) {
  const headers = new Headers({ 'location': to, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
  for (const v of cookies) headers.append('set-cookie', v)
  return new Response(null, { status: 302, headers })
}

/** GitHub 的用户名建议成 harl 的用户名：小写、连字符换成下划线；不合规则的不建议 */
export function suggestUsername(login: string) {
  const s = login.toLowerCase().replaceAll('-', '_').slice(0, 20)
  return USERNAME.test(s) && !RESERVED.has(s) ? s : ''
}

/** 开始一次授权：记下 state，返回 GitHub 授权页的地址和要种的 Cookie */
async function begin(c: Ctx, purpose: 'login' | 'link' | 'reauth', userId: number | null, next: string) {
  const gh = c.github!
  const state = randomToken()
  const verifier = randomToken()
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  await c.db.putOAuthState({ id: await sha256(state), purpose, verifier, user_id: userId, next, expires_at: c.now + STATE_MS })
  const u = new URL('https://github.com/login/oauth/authorize')
  u.searchParams.set('client_id', gh.clientId)
  u.searchParams.set('redirect_uri', `${c.origin}/v1/auth/github/callback`)
  u.searchParams.set('state', state)
  u.searchParams.set('code_challenge', challenge)
  u.searchParams.set('code_challenge_method', 'S256')
  // 不要任何权限：公开资料（id、登录名）不需要 scope
  u.searchParams.set('allow_signup', 'true')
  return { url: u.toString(), cookie: setCookie(c, state, STATE_MS / 1000, STATE_COOKIE) }
}

/** 授权码换成 GitHub 的身份；令牌用完立刻吊销。任何一步不对都是 null */
async function identify(c: Ctx, code: string, verifier: string): Promise<{ id: number, login: string } | null> {
  const gh = c.github!
  const headers = { 'accept': 'application/vnd.github+json', 'user-agent': 'harl-cloud', 'x-github-api-version': '2022-11-28' }
  const tokenRes = await gh.fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'accept': 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'harl-cloud' },
    body: new URLSearchParams({ client_id: gh.clientId, client_secret: gh.clientSecret, code, redirect_uri: `${c.origin}/v1/auth/github/callback`, code_verifier: verifier }).toString(),
  })
  const token = ((await tokenRes.json().catch(() => null)) as { access_token?: unknown } | null)?.access_token
  if (typeof token !== 'string' || !token) return null
  try {
    const res = await gh.fetch('https://api.github.com/user', { headers: { ...headers, authorization: `Bearer ${token}` } })
    const u = (await res.json().catch(() => null)) as { id?: unknown, login?: unknown } | null
    if (!res.ok || !u || !Number.isSafeInteger(u.id) || (u.id as number) <= 0) return null
    if (typeof u.login !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(u.login)) return null
    return { id: u.id as number, login: u.login }
  }
  finally {
    // 只用这一次：吊销掉，别留着一个能代表用户的令牌。失败了也不影响登录
    await gh.fetch(`https://api.github.com/applications/${gh.clientId}/token`, {
      method: 'DELETE',
      headers: { ...headers, 'authorization': `Basic ${btoa(`${gh.clientId}:${gh.clientSecret}`)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: token }),
    }).catch(() => {})
  }
}

export async function githubRoutes(c: Ctx): Promise<Response | null> {
  if (at(c, 'GET', '/v1/auth/config')) return json({ github: !!c.github })
  if (!c.url.pathname.startsWith('/v1/auth/github/') && c.url.pathname !== '/v1/me/github/link') return null
  if (!c.github) return fail('github_disabled', 404)
  const clearState = setCookie(c, '', 0, STATE_COOKIE)

  // ---------- 发起：登录、重新确认是页面直接跳过来的 GET ----------
  if (at(c, 'GET', '/v1/auth/github/start')) {
    const purpose = c.url.searchParams.get('purpose') === 'reauth' ? 'reauth' : 'login'
    const next = safeNext(c.url.searchParams.get('next'))
    const slow = await limited(c, `github:${c.ip}`, 30)
    if (slow) return redirect(withParam('/login', 'error', 'slow_down'))
    let userId: number | null = null
    if (purpose === 'reauth') {
      userId = (await session(c))?.userId ?? null
      if (userId == null) return redirect(withParam('/login', 'next', next))
    }
    const b = await begin(c, purpose, userId, next)
    return redirect(b.url, [b.cookie])
  }

  // ---------- 发起：绑定。多一种登录方式，先当场确认身份 ----------
  if (at(c, 'POST', '/v1/me/github/link')) {
    const s = await session(c)
    if (!s) return fail('unauthorized', 401)
    const b = await body(c.req)
    const denied = await reverify(c, s, b)
    if (denied) return denied
    const user = await c.db.userById(s.userId)
    if (user?.github_id != null) return fail('github_linked', 409)
    const started = await begin(c, 'link', s.userId, safeNext(b.next, '/settings'))
    return json({ url: started.url }, 200, { 'set-cookie': started.cookie })
  }

  // ---------- 回调 ----------
  if (at(c, 'GET', '/v1/auth/github/callback')) {
    const state = c.url.searchParams.get('state') ?? ''
    const cookie = readCookie(c.req, cookieName(c, STATE_COOKIE))
    const flow = state && cookie === state ? await c.db.takeOAuthState(await sha256(state), c.now) : null
    if (!flow) return redirect(withParam('/login', 'error', 'github_failed'), [clearState])
    // 出错回到哪儿：登录回登录页，绑定和重新确认回发起的页面
    const back = (code: string) => redirect(flow.purpose === 'login' ? withParam(withParam('/login', 'next', flow.next), 'error', code) : withParam(flow.next, 'error', code), [clearState])
    const code = c.url.searchParams.get('code')
    if (!code) return back(c.url.searchParams.get('error') === 'access_denied' ? 'github_denied' : 'github_failed')
    const gh = await identify(c, code, flow.verifier)
    if (!gh) return back('github_failed')

    if (flow.purpose === 'login') {
      const user = await c.db.userByGithub(gh.id)
      if (user) {
        if (user.github_login !== gh.login) await c.db.touchGithubLogin(user.id, gh.login)
        const started = await startSession(c, user.id)
        return started ? redirect(flow.next, [clearState, started['set-cookie']!]) : back('github_failed')
      }
      // 还没有账号：记下这个 GitHub 身份，回登录页挑用户名
      const token = randomToken()
      await c.db.putGithubSignup(await sha256(token), gh.id, gh.login, c.now + SIGNUP_MS)
      return redirect(withParam(withParam('/login', 'next', flow.next), 'github', 'signup'), [clearState, setCookie(c, token, SIGNUP_MS / 1000, SIGNUP_COOKIE)])
    }

    // 绑定和重新确认：发起的账号必须还是现在这个浏览器登着的账号
    const s = await session(c)
    if (!s || s.userId !== flow.user_id) return back('github_failed')
    if (flow.purpose === 'link') {
      if (await c.db.linkGithub(s.userId, gh.id, gh.login)) return redirect(flow.next, [clearState])
      const owner = await c.db.userByGithub(gh.id)
      return back(owner && owner.id !== s.userId ? 'github_taken' : 'github_linked')
    }
    const user = await c.db.userById(s.userId)
    if (user?.github_id !== gh.id) return back('github_mismatch')
    if (user.github_login !== gh.login) await c.db.touchGithubLogin(user.id, gh.login)
    await c.db.markFresh(s.hash, c.now + FRESH_MS)
    return redirect(flow.next, [clearState])
  }

  // ---------- 用 GitHub 注册：挑用户名 ----------
  const signupToken = readCookie(c.req, cookieName(c, SIGNUP_COOKIE))
  const pending = signupToken ? await c.db.githubSignup(await sha256(signupToken), c.now) : null
  if (at(c, 'GET', '/v1/auth/github/signup')) {
    if (!pending) return fail('flow_expired', 404)
    return json({ login: pending.github_login, suggested: suggestUsername(pending.github_login) })
  }
  if (at(c, 'POST', '/v1/auth/github/signup')) {
    if (!pending || !signupToken) return fail('flow_expired')
    const slow = await limited(c, `register:${c.ip}`, 10)
    if (slow) return slow
    const username = String((await body(c.req)).username ?? '').toLowerCase()
    if (!USERNAME.test(username)) return fail('bad_username')
    if (RESERVED.has(username) || (await c.db.userByName(username))) return fail('username_taken', 409)
    const userId = await c.db.registerGithub({ username, webauthn_id: randomHex(16), github_id: pending.github_id, github_login: pending.github_login }, c.now)
    if (userId == null) {
      if (await c.db.userByName(username)) return fail('username_taken', 409)
      return fail('github_taken', 409)
    }
    await c.db.deleteGithubSignup(await sha256(signupToken))
    const started = await startSession(c, userId)
    const body2 = started && (await me(c, userId))
    if (!started || !body2) return fail('github_failed')
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    headers.append('set-cookie', started['set-cookie']!)
    headers.append('set-cookie', setCookie(c, '', 0, SIGNUP_COOKIE))
    return new Response(JSON.stringify(body2), { status: 200, headers })
  }
  return null
}
