import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/server'
import { sweep } from '../src/app.ts'
import { Authenticator } from './authenticator.ts'
import { ORIGIN, Service } from './kit.ts'

const MIN = 60_000

test('注册、登出、再用通行密钥登录', async () => {
  const svc = new Service()
  const b = svc.browser()
  const r = await b.register('alice')
  assert.equal(r.status, 200)
  assert.equal(r.body.user.username, 'alice')
  assert.match(r.body.recovery, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/)
  assert.deepEqual(r.body.passkeys.map((p: { label: string }) => p.label), ['test'])
  assert.ok(b.cookie?.startsWith('__Host-harl='))

  assert.equal((await b.get('/v1/me')).body.user.username, 'alice')
  await b.post('/v1/auth/logout')
  assert.equal(b.cookie, null)
  assert.equal((await b.get('/v1/me')).status, 401)

  const again = await b.login()
  assert.equal(again.status, 200)
  assert.equal(again.body.user.username, 'alice')
  assert.equal(again.body.recovery, undefined)
  assert.equal((await b.get('/v1/me')).status, 200)
})

test('用户名：格式、保留字、已被占用', async () => {
  const svc = new Service()
  const b = svc.browser()
  const options = (username: string) => b.post('/v1/auth/passkey/register/options', { username })
  for (const bad of ['ab', 'has space', 'a'.repeat(21), '', '中文名字']) assert.equal((await options(bad)).body.error, 'bad_username', bad)
  assert.equal((await options('Harl')).body.error, 'username_taken')
  assert.equal((await b.register('Alice')).body.user.username, 'alice')
  const taken = await svc.browser().post('/v1/auth/passkey/register/options', { username: 'alice' })
  assert.deepEqual([taken.status, taken.body.error], [409, 'username_taken'])
})

test('两个人同时注册同一个名字：后校验的那个失败', async () => {
  const svc = new Service()
  const [a, b] = [svc.browser(), svc.browser()]
  const [oa, ob] = [await a.post('/v1/auth/passkey/register/options', { username: 'same' }), await b.post('/v1/auth/passkey/register/options', { username: 'same' })]
  const verify = async (br: typeof a, o: typeof oa) =>
    br.post('/v1/auth/passkey/register/verify', { flowId: o.body.flowId, response: await br.passkeys.create(o.body.options as PublicKeyCredentialCreationOptionsJSON) })
  assert.equal((await verify(a, oa)).status, 200)
  assert.deepEqual([(await verify(b, ob)).status, b.cookie], [409, null])
})

test('一次流程只能用一次，五分钟过期', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const a = await b.assertion()
  assert.equal((await b.post('/v1/auth/passkey/login/verify', a)).status, 200)
  assert.equal((await b.post('/v1/auth/passkey/login/verify', a)).status, 401)

  const late = await b.assertion()
  svc.advance(5 * MIN + 1)
  assert.equal((await b.post('/v1/auth/passkey/login/verify', late)).status, 401)
})

test('别的站点上做出来的断言不认（钓鱼页）', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  // 同一把密钥，但浏览器报告的来源是别的站
  const phish = new Authenticator('https://harl.evil.test')
  phish.creds = b.passkeys.creds
  const o = await b.post('/v1/auth/passkey/login/options')
  const r = await b.post('/v1/auth/passkey/login/verify', { flowId: o.body.flowId, response: await phish.get(o.body.options) })
  assert.deepEqual([r.status, r.body.error], [401, 'passkey_failed'])
})

test('跨站的写请求拒掉；不带 Origin 的写请求不认 Cookie', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const cross = await svc.call('POST', '/v1/auth/logout', b.cookie, { body: {}, origin: 'https://shields.jannchie.com' })
  assert.deepEqual([cross.status, cross.body.error], [403, 'bad_origin'])
  // 没被登出
  assert.equal((await b.get('/v1/me')).status, 200)
  const noOrigin = await svc.call('POST', '/v1/me/passkeys/options', b.cookie, { body: {} })
  assert.equal(noOrigin.status, 401)
  // 读请求不带 Origin 也认
  assert.equal((await svc.call('GET', '/v1/me', b.cookie)).status, 200)
})

test('恢复码：绑一把新的通行密钥，旧码作废', async () => {
  const svc = new Service()
  const old = svc.browser()
  const { recovery } = (await old.register('alice')).body

  const b = svc.browser()
  const start = (code: string) => b.post('/v1/auth/recover/options', { username: 'Alice', code })
  assert.deepEqual([(await start('AAAAA-AAAAA-AAAAA-AAAAA')).status, (await b.post('/v1/auth/recover/options', { username: 'nobody', code: recovery })).status], [401, 401])
  // 手抄的码：小写、没有连字符也行
  const o = await start(recovery.toLowerCase().replaceAll('-', ' '))
  assert.equal(o.status, 200)
  const r = await b.post('/v1/auth/recover/verify', { flowId: o.body.flowId, response: await b.passkeys.create(o.body.options), label: 'new' })
  assert.equal(r.status, 200)
  assert.equal(r.body.passkeys.length, 2)
  assert.notEqual(r.body.recovery, recovery)
  assert.equal((await b.get('/v1/me')).body.user.username, 'alice')

  svc.advance(MIN)
  assert.equal((await start(recovery)).status, 401)
  assert.equal((await start(r.body.recovery)).status, 200)
  // 新绑的那把能登录
  await b.post('/v1/auth/logout')
  assert.equal((await b.login()).status, 200)
})

test('恢复码只按 IP 限流：别人拿错的码试，锁不住本人', async () => {
  const svc = new Service()
  const { recovery } = (await svc.browser().register('alice')).body
  const attempt = (ip: string, code: string) =>
    svc.call('POST', '/v1/auth/recover/options', null, { body: { username: 'alice', code }, origin: ORIGIN, ip })
  const tries = []
  for (let i = 0; i < 11; i++) tries.push((await attempt('203.0.113.9', 'WRONG')).status)
  assert.deepEqual([tries.slice(0, 10).every(s => s === 401), tries[10]], [true, 429])
  // 攻击者自己被限流了，本人从别的地址照样能用
  assert.equal((await attempt('203.0.113.9', recovery)).status, 429)
  assert.equal((await attempt('198.51.100.7', recovery)).status, 200)
})

test('恢复成功后：同一张码开的别的流程作废，别处的登录退出', async () => {
  const svc = new Service()
  const old = svc.browser()
  const { recovery } = (await old.register('alice')).body
  const [a, b] = [svc.browser(), svc.browser()]
  const [oa, ob] = [await a.post('/v1/auth/recover/options', { username: 'alice', code: recovery }), await b.post('/v1/auth/recover/options', { username: 'alice', code: recovery })]
  const first = await a.post('/v1/auth/recover/verify', { flowId: oa.body.flowId, response: await a.passkeys.create(oa.body.options) })
  assert.equal(first.status, 200)
  // 第二个流程是凭已经作废的码开的
  const second = await b.post('/v1/auth/recover/verify', { flowId: ob.body.flowId, response: await b.passkeys.create(ob.body.options) })
  assert.deepEqual([second.status, second.body.error], [400, 'flow_expired'])
  // 第一次给的新码还有效
  assert.equal((await b.post('/v1/auth/recover/options', { username: 'alice', code: first.body.recovery })).status, 200)
  assert.equal((await old.get('/v1/me')).status, 401)
  assert.equal((await a.get('/v1/me')).status, 200)
})

test('加、删通行密钥；最后一把不让删', async () => {
  const svc = new Service()
  const b = svc.browser()
  const first = (await b.register('alice')).body.credId
  const o = await b.post('/v1/me/passkeys/options', await b.assertion())
  // 已有的凭证在排除名单里：同一个认证器不会登记两次
  assert.deepEqual(o.body.options.excludeCredentials.map((c: { id: string }) => c.id), [first])
  const phone = new Authenticator(ORIGIN)
  const added = await b.post('/v1/me/passkeys/verify', { flowId: o.body.flowId, response: await phone.create(o.body.options), label: 'phone' })
  assert.equal(added.body.passkeys.length, 2)

  // 别人删不了我的
  const other = svc.browser()
  await other.register('bob')
  assert.equal((await other.call('DELETE', `/v1/me/passkeys/${first}`, await other.assertion())).status, 404)

  // 删掉第一把（用它自己确认）；剩下手机上那一把，是最后一把
  assert.equal((await b.call('DELETE', `/v1/me/passkeys/${first}`, await b.assertion())).body.passkeys.length, 1)
  const laptop = b.passkeys
  b.passkeys = phone
  const last = await b.call('DELETE', `/v1/me/passkeys/${added.body.credId}`, await b.assertion())
  assert.deepEqual([last.status, last.body.error], [400, 'last_passkey'])
  // 删掉的那把登不了了，留下的那把可以
  await b.post('/v1/auth/logout')
  assert.equal((await b.login()).status, 200)
  b.passkeys = laptop
  assert.equal((await b.login()).status, 401)
})

test('只有 Cookie 加不了、删不了通行密钥；删一把会退出别处的登录', async () => {
  const svc = new Service()
  const b = svc.browser()
  const first = (await b.register('alice')).body.credId
  const other = svc.browser()
  await other.register('bob')

  // 没有断言、或者拿别人的断言：都不行
  assert.equal((await b.post('/v1/me/passkeys/options')).status, 401)
  assert.equal((await b.post('/v1/me/passkeys/options', await other.assertion())).status, 401)
  assert.equal((await b.call('DELETE', `/v1/me/passkeys/${first}`, {})).status, 401)
  assert.equal((await b.get('/v1/me')).body.passkeys.length, 1)

  // 加第二把（另一个认证器），那边也登录着
  const o = await b.post('/v1/me/passkeys/options', await b.assertion())
  const elsewhere = svc.browser()
  const second = (await b.post('/v1/me/passkeys/verify', { flowId: o.body.flowId, response: await elsewhere.passkeys.create(o.body.options) })).body.credId
  assert.equal((await elsewhere.login()).status, 200)

  // 删掉那一把：它登着的会话退出，之后也登不上
  const removed = await b.call('DELETE', `/v1/me/passkeys/${second}`, await b.assertion())
  assert.deepEqual([removed.status, removed.body.passkeys.length], [200, 1])
  assert.equal((await elsewhere.get('/v1/me')).status, 401)
  assert.equal((await elsewhere.login()).status, 401)
  assert.equal((await b.get('/v1/me')).status, 200)
})

test('删掉的账号的 id 不再发给别人；指着旧 id 的会话不算数', async () => {
  const svc = new Service()
  await svc.browser().register('alice')
  const bob = svc.browser()
  await bob.register('bob')
  const users = async () => (await svc.env.DB.prepare('SELECT id, username FROM users ORDER BY id').all<{ id: number, username: string }>()).results
  const bobId = (await users())[1]!.id
  await bob.call('DELETE', '/v1/me', await bob.assertion())
  // 模拟登录和删号撞上：删完之后才落下来的一条会话。'sha256("orphan")' 对应的 Cookie 是 orphan
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('orphan'))).toString('hex')
  await svc.env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(hash, bobId, svc.now + 1e9).run()

  await svc.browser().register('carol')
  assert.deepEqual((await users()).map(u => [u.id, u.username]), [[bobId - 1, 'alice'], [bobId + 1, 'carol']])
  assert.equal((await svc.call('GET', '/v1/me', '__Host-harl=orphan')).status, 401)
})

test('冒用别人凭证 id 的认证器：注册不成，用户名也不被占', async () => {
  const svc = new Service()
  const alice = svc.browser()
  const taken = (await alice.register('alice')).body.credId
  const b = svc.browser()
  const o = await b.post('/v1/auth/passkey/register/options', { username: 'bob' })
  const response = await b.passkeys.create(o.body.options, Buffer.from(taken, 'base64url'))
  const r = await b.post('/v1/auth/passkey/register/verify', { flowId: o.body.flowId, response })
  assert.deepEqual([r.status, r.body.error, b.cookie], [400, 'passkey_failed', null])
  assert.equal((await svc.browser().register('bob')).status, 200)
  // alice 的那把没被换掉
  await alice.post('/v1/auth/logout')
  assert.equal((await alice.login()).status, 200)
})

test('删号要用通行密钥再确认，删完什么都不剩', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  assert.equal((await b.call('DELETE', '/v1/me', {})).status, 401)
  // 拿别人的断言来确认也不行
  const bob = svc.browser()
  await bob.register('bob')
  assert.equal((await b.call('DELETE', '/v1/me', await bob.assertion())).status, 401)
  assert.equal((await b.get('/v1/me')).status, 200)

  assert.equal((await b.call('DELETE', '/v1/me', await b.assertion())).status, 200)
  assert.equal(b.cookie, null)
  assert.equal((await b.login()).status, 401)
  // 名字空出来了
  assert.equal((await svc.browser().register('alice')).status, 200)
})

test('会话 30 天过期；定时清理删掉过期的行', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  await b.post('/v1/auth/passkey/login/options')
  const count = async (table: string) => (await svc.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n
  assert.deepEqual([await count('sessions'), await count('flows')], [1, 1])
  svc.advance(30 * 86_400_000 + 1)
  assert.equal((await b.get('/v1/me')).status, 401)
  await sweep(svc.env, svc.now)
  assert.deepEqual([await count('sessions'), await count('flows'), await count('attempts'), await count('users')], [0, 0, 0, 1])
})

test('接口之外的路径、不认识的接口', async () => {
  const svc = new Service()
  assert.equal((await svc.cli('GET', '/v1/nope')).status, 404)
  assert.equal((await svc.cli('GET', '/')).status, 404)
  svc.env.ASSETS = { fetch: async () => new Response('{"page":true}', { headers: { 'content-type': 'text/html' } }) }
  assert.deepEqual((await svc.cli('GET', '/device')).body, { page: true })
  // 页面不许被别的站嵌进 iframe，授权码不随 Referer 带出去
  const page = await svc.dispatch('https://harl.test/device?code=ABCD-2345', { method: 'GET', headers: new Headers() })
  assert.deepEqual(
    ['content-security-policy', 'x-frame-options', 'referrer-policy', 'content-type'].map(h => page.headers.get(h)),
    ["frame-ancestors 'none'", 'DENY', 'no-referrer', 'text/html'],
  )
})
