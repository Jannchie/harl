import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { sweep } from '../src/app.ts'
import { suggestUsername } from '../src/auth/github.ts'
import { Authenticator } from './authenticator.ts'
import type { Browser } from './kit.ts'
import { ORIGIN, Service } from './kit.ts'

const MIN = 60_000

/** 假的 GitHub：授权页按 `as` 给出一个身份；换令牌时核对 PKCE 和密钥；记下吊销了哪些令牌 */
class FakeGitHub {
  codes = new Map<string, { challenge: string, redirect: string, user: { id: number, login: string } }>()
  tokens = new Map<string, { id: number, login: string }>()
  revoked: string[] = []
  n = 0

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input))
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const f = new URLSearchParams(String(init.body))
      const grant = this.codes.get(f.get('code') ?? '')
      this.codes.delete(f.get('code') ?? '')
      const pkce = createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url')
      if (!grant || f.get('client_secret') !== 'secret' || f.get('client_id') !== 'cid' || pkce !== grant.challenge || f.get('redirect_uri') !== grant.redirect)
        return Response.json({ error: 'bad_verification_code' })
      const token = `gho_${++this.n}`
      this.tokens.set(token, grant.user)
      return Response.json({ access_token: token, token_type: 'bearer', scope: '' })
    }
    if (url.href === 'https://api.github.com/user') {
      const token = new Headers(init.headers).get('authorization')?.replace('Bearer ', '') ?? ''
      const u = this.tokens.get(token)
      return u ? Response.json({ ...u, name: 'x' }) : Response.json({ message: 'Bad credentials' }, { status: 401 })
    }
    if (url.href === 'https://api.github.com/applications/cid/token' && init.method === 'DELETE') {
      const token = JSON.parse(String(init.body)).access_token
      this.revoked.push(token)
      this.tokens.delete(token)
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  }

  /** 用户在 GitHub 的授权页上点了同意：返回跳回去的地址 */
  approve(authorizeUrl: string, user: { id: number, login: string }) {
    const u = new URL(authorizeUrl)
    assert.equal(u.origin + u.pathname, 'https://github.com/login/oauth/authorize')
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(u.searchParams.get('scope'), null)
    const code = `code_${++this.n}`
    const redirect = u.searchParams.get('redirect_uri')!
    this.codes.set(code, { challenge: u.searchParams.get('code_challenge')!, redirect, user })
    return `${redirect}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state')!)}`
  }
}

function setup() {
  const svc = new Service()
  const gh = new FakeGitHub()
  svc.env = { ...svc.env, GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', OUTBOUND: gh.fetch as typeof fetch }
  return { svc, gh }
}

const OCTO = { id: 583231, login: 'Octo-Cat' }

/** 从"用 GitHub 登录"按钮走到跳回本站，返回本站给的跳转 */
async function githubLogin(b: Browser, gh: FakeGitHub, user = OCTO, next = '/overview') {
  const start = await b.visit(`/v1/auth/github/start?next=${encodeURIComponent(next)}`)
  assert.equal(start.status, 302)
  return b.visit(gh.approve(start.location!, user))
}

test('没配 GitHub：开关是关的，接口都不在', async () => {
  const svc = new Service()
  assert.deepEqual((await svc.cli('GET', '/v1/auth/config')).body, { github: false })
  assert.equal((await svc.browser().visit('/v1/auth/github/start')).status, 404)
})

test('用 GitHub 注册：挑用户名，之后用 GitHub 直接登录', async () => {
  const { svc, gh } = setup()
  assert.deepEqual((await svc.cli('GET', '/v1/auth/config')).body, { github: true })
  const b = svc.browser()
  const back = await githubLogin(b, gh, OCTO, '/u/whoever')
  assert.equal(back.location, '/login?next=%2Fu%2Fwhoever&github=signup')
  // 令牌用完就吊销了
  assert.deepEqual(gh.revoked, ['gho_2'])
  assert.equal(gh.tokens.size, 0)

  const pending = await b.get('/v1/auth/github/signup')
  assert.deepEqual(pending.body, { login: 'Octo-Cat', suggested: 'octo_cat' })
  assert.equal((await b.post('/v1/auth/github/signup', { username: 'no' })).body.error, 'bad_username')
  assert.equal((await b.post('/v1/auth/github/signup', { username: 'admin' })).body.error, 'username_taken')
  const made = await b.post('/v1/auth/github/signup', { username: 'octo' })
  assert.equal(made.status, 200)
  assert.equal(made.body.user.username, 'octo')
  assert.equal(made.body.user.has_recovery, false)
  assert.deepEqual(made.body.github, { login: 'Octo-Cat', shown: true })
  assert.deepEqual(made.body.passkeys, [])
  // 挑名字的那一步用掉了
  assert.equal((await b.post('/v1/auth/github/signup', { username: 'octo2' })).body.error, 'flow_expired')

  await b.post('/v1/auth/logout')
  assert.equal((await b.get('/v1/me')).status, 401)
  const again = await githubLogin(b, gh)
  assert.equal(again.location, '/overview')
  assert.equal((await b.get('/v1/me')).body.user.username, 'octo')

  // 同一个 GitHub 账号在别的浏览器上也只能登进这个账号，不能再注册一个
  const other = svc.browser()
  assert.equal((await githubLogin(other, gh)).location, '/overview')
  assert.equal((await other.get('/v1/me')).body.user.username, 'octo')
})

test('用户名建议：小写，连字符换成下划线，不合规则的不建议', () => {
  assert.equal(suggestUsername('Octo-Cat'), 'octo_cat')
  assert.equal(suggestUsername('ab'), '')
  assert.equal(suggestUsername('Admin'), '')
  assert.equal(suggestUsername('a-very-long-github-login-name'), 'a_very_long_github_l')
})

test('回调：state 要和这个浏览器的 Cookie 对得上，一次一用', async () => {
  const { svc, gh } = setup()
  // 攻击者自己走到 GitHub 同意那一步，把回调地址骗给受害者打开：受害者的浏览器没有那个 state 的 Cookie
  const attacker = svc.browser()
  const start = await attacker.visit('/v1/auth/github/start')
  const callback = gh.approve(start.location!, { id: 1, login: 'mallory' })
  const victim = svc.browser()
  const r = await victim.visit(callback)
  assert.equal(r.location, '/login?error=github_failed')
  assert.equal(victim.cookie, null)

  // 自己的回调只能用一次
  const b = svc.browser()
  const s2 = await b.visit('/v1/auth/github/start')
  const cb = gh.approve(s2.location!, OCTO)
  const jar = new Map(b.jar)
  assert.equal((await b.visit(cb)).location, '/login?next=%2Foverview&github=signup')
  b.jar = jar
  assert.equal((await b.visit(cb)).location, '/login?error=github_failed')

  // 过期
  const s3 = await b.visit('/v1/auth/github/start')
  const cb3 = gh.approve(s3.location!, OCTO)
  svc.advance(11 * MIN)
  assert.equal((await b.visit(cb3)).location, '/login?error=github_failed')
})

test('在 GitHub 上点了取消、换令牌失败', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  const start = await b.visit('/v1/auth/github/start?next=/settings')
  const state = new URL(start.location!).searchParams.get('state')!
  const denied = await b.visit(`/v1/auth/github/callback?error=access_denied&state=${encodeURIComponent(state)}`)
  assert.equal(denied.location, '/login?next=%2Fsettings&error=github_denied')

  const s2 = await b.visit('/v1/auth/github/start')
  const cb = new URL(gh.approve(s2.location!, OCTO))
  cb.searchParams.set('code', 'forged')
  assert.equal((await b.visit(cb.href)).location, '/login?next=%2Foverview&error=github_failed')
})

test('next 只认本站的路径', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  for (const next of ['https://evil.test/', '//evil.test/x', '/\\evil.test']) {
    const start = await b.visit(`/v1/auth/github/start?next=${encodeURIComponent(next)}`)
    const r = await b.visit(gh.approve(start.location!, { id: 9, login: 'nine' }))
    assert.equal(r.location, '/login?next=%2Foverview&github=signup')
  }
})

test('绑定：要当场确认身份；绑上之后可以用 GitHub 登录；同一个 GitHub 不能绑两个账号', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await b.register('alice')
  // 只有 Cookie 不行
  assert.deepEqual((await b.post('/v1/me/github/link', {})).body.error, 'reauth_required')
  const link = await b.post('/v1/me/github/link', { ...(await b.assertion()), next: '/settings' })
  assert.equal(link.status, 200)
  const r = await b.visit(gh.approve(link.body.url, OCTO))
  assert.equal(r.location, '/settings')
  const me = (await b.get('/v1/me')).body
  assert.deepEqual(me.github, { login: 'Octo-Cat', shown: true })
  assert.equal(me.user.has_recovery, true)

  await b.post('/v1/auth/logout')
  assert.equal((await githubLogin(b, gh)).location, '/overview')
  assert.equal((await b.get('/v1/me')).body.user.username, 'alice')

  // 已经绑了的不能再发起
  assert.equal((await b.post('/v1/me/github/link', await b.assertion())).body.error, 'github_linked')

  // bob 拿同一个 GitHub 来绑：不行
  const bob = svc.browser()
  await bob.register('bob')
  const l2 = await bob.post('/v1/me/github/link', await bob.assertion())
  assert.equal((await bob.visit(gh.approve(l2.body.url, OCTO))).location, '/settings?error=github_taken')
  assert.equal((await bob.get('/v1/me')).body.github, null)
})

test('绑定的回调必须回到发起的那个账号', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await b.register('alice')
  const link = await b.post('/v1/me/github/link', await b.assertion())
  // 中途登出：回调不认
  await b.post('/v1/auth/logout')
  assert.equal((await b.visit(gh.approve(link.body.url, OCTO))).location, '/settings?error=github_failed')
})

test('解绑：要确认身份；没有通行密钥时不能解', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await b.register('alice')
  const link = await b.post('/v1/me/github/link', await b.assertion())
  await b.visit(gh.approve(link.body.url, OCTO))
  assert.equal((await b.call('DELETE', '/v1/me/github', {})).body.error, 'reauth_required')
  const r = await b.call('DELETE', '/v1/me/github', await b.assertion())
  assert.equal(r.status, 200)
  assert.equal(r.body.github, null)
  await b.post('/v1/auth/logout')
  // 解了之后这个 GitHub 登录就是新用户了
  assert.equal((await githubLogin(b, gh)).location, '/login?next=%2Foverview&github=signup')

  // 只用 GitHub 的账号：解绑不了
  const { svc: svc2, gh: gh2 } = setup()
  const o = svc2.browser()
  await githubLogin(o, gh2)
  await o.post('/v1/auth/github/signup', { username: 'octo' })
  const start = await o.visit('/v1/auth/github/start?purpose=reauth&next=/settings')
  await o.visit(gh2.approve(start.location!, OCTO))
  assert.equal((await o.call('DELETE', '/v1/me/github', {})).body.error, 'last_method')
})

test('只用 GitHub 的账号：敏感操作前用 GitHub 重新确认，一次确认只换一次操作', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await githubLogin(b, gh)
  await b.post('/v1/auth/github/signup', { username: 'octo' })
  assert.equal((await b.post('/v1/me/passkeys/options', {})).body.error, 'reauth_required')

  // 用别的 GitHub 账号确认：不认
  const wrong = await b.visit('/v1/auth/github/start?purpose=reauth&next=/settings')
  assert.equal((await b.visit(gh.approve(wrong.location!, { id: 2, login: 'other' }))).location, '/settings?error=github_mismatch')
  assert.equal((await b.post('/v1/me/passkeys/options', {})).body.error, 'reauth_required')

  const start = await b.visit('/v1/auth/github/start?purpose=reauth&next=/settings')
  assert.equal((await b.visit(gh.approve(start.location!, OCTO))).location, '/settings')
  const o = await b.post('/v1/me/passkeys/options', {})
  assert.equal(o.status, 200)
  // 用过了
  assert.equal((await b.post('/v1/me/passkeys/options', {})).body.error, 'reauth_required')

  // 第一把通行密钥：这时候给恢复码
  const added = await b.post('/v1/me/passkeys/verify', { flowId: o.body.flowId, response: await b.passkeys.create(o.body.options), label: 'laptop' })
  assert.match(added.body.recovery, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/)
  assert.equal(added.body.user.has_recovery, true)
  // 第二把不再给
  const o2 = await b.post('/v1/me/passkeys/options', await b.assertion())
  const added2 = await b.post('/v1/me/passkeys/verify', { flowId: o2.body.flowId, response: await new Authenticator(ORIGIN).create(o2.body.options) })
  assert.equal(added2.body.recovery, undefined)

  // 确认 5 分钟过期
  const s2 = await b.visit('/v1/auth/github/start?purpose=reauth&next=/settings')
  await b.visit(gh.approve(s2.location!, OCTO))
  svc.advance(6 * MIN)
  assert.equal((await b.call('DELETE', '/v1/me', {})).body.error, 'reauth_required')
})

test('没有恢复码的账号：恢复接口当查无此人', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await githubLogin(b, gh)
  await b.post('/v1/auth/github/signup', { username: 'octo' })
  const r = await svc.browser().post('/v1/auth/recover/options', { username: 'octo', code: '' })
  assert.equal(r.body.error, 'bad_recovery')
})

test('只用 GitHub 的账号删号：GitHub 确认之后可以删', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await githubLogin(b, gh)
  await b.post('/v1/auth/github/signup', { username: 'octo' })
  const start = await b.visit('/v1/auth/github/start?purpose=reauth&next=/settings')
  await b.visit(gh.approve(start.location!, OCTO))
  assert.equal((await b.call('DELETE', '/v1/me', {})).status, 200)
  assert.equal(b.cookie, null)
  // GitHub 身份也一起放开了
  assert.equal((await githubLogin(b, gh)).location, '/login?next=%2Foverview&github=signup')
})

test('有 GitHub 时最后一把通行密钥可以删', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  const cred = (await b.register('alice')).body.credId
  const link = await b.post('/v1/me/github/link', await b.assertion())
  await b.visit(gh.approve(link.body.url, OCTO))
  const r = await b.call('DELETE', `/v1/me/passkeys/${cred}`, await b.assertion())
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.passkeys, [])
})

test('公开主页：显示绑定的 GitHub，可以关掉', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await b.register('alice')
  const summary = async () => (await svc.cli('GET', '/v1/users/alice/summary')).body.user
  assert.deepEqual(await summary(), { username: 'alice', github: null })
  const link = await b.post('/v1/me/github/link', await b.assertion())
  await b.visit(gh.approve(link.body.url, OCTO))
  svc.advance(10 * MIN)
  assert.deepEqual(await summary(), { username: 'alice', github: 'Octo-Cat' })
  assert.equal((await b.call('PATCH', '/v1/me', { github_shown: 'no' })).body.error, 'bad_visibility')
  const off = await b.call('PATCH', '/v1/me', { github_shown: false })
  assert.deepEqual(off.body.github, { login: 'Octo-Cat', shown: false })
  svc.advance(10 * MIN)
  assert.deepEqual(await summary(), { username: 'alice', github: null })
})

test('GitHub 改了名：下次登录时更新', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await githubLogin(b, gh)
  await b.post('/v1/auth/github/signup', { username: 'octo' })
  await b.post('/v1/auth/logout')
  await githubLogin(b, gh, { id: OCTO.id, login: 'octo-renamed' })
  assert.deepEqual((await b.get('/v1/me')).body.github, { login: 'octo-renamed', shown: true })
})

test('定时清理删掉过期的 state 和待注册', async () => {
  const { svc, gh } = setup()
  const b = svc.browser()
  await githubLogin(b, gh)
  await b.visit('/v1/auth/github/start')
  const count = async (table: string) => (await svc.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n
  assert.deepEqual([await count('oauth_states'), await count('github_signups')], [1, 1])
  svc.advance(31 * MIN)
  await sweep(svc.env, svc.now)
  assert.deepEqual([await count('oauth_states'), await count('github_signups')], [0, 0])
})
