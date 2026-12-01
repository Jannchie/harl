import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Browser } from './kit.ts'
import { Service } from './kit.ts'

const MACHINE = '3e56da01c77690e0f996400a6f16db0c'

async function signedIn(svc: Service, name = 'alice') {
  const b = svc.browser()
  await b.register(name)
  return b
}

/** 命令行要码 → 浏览器确认 → 命令行换令牌 */
async function login(svc: Service, b: Browser, machine = MACHINE) {
  const d = (await svc.cli('POST', '/v1/device', { body: { machine_id: machine, machine_name: '' } })).body
  await b.post('/v1/device/approve', { user_code: d.user_code, approve: true })
  return (await svc.cli('POST', '/v1/device/token', { body: { device_code: d.device_code } })).body
}

test('命令行登录：要码、等确认、换令牌', async () => {
  const svc = new Service()
  const b = await signedIn(svc)
  const d = (await svc.cli('POST', '/v1/device', { body: { machine_id: MACHINE } })).body
  assert.match(d.user_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.equal(d.verification_uri_complete, `https://harl.test/device?code=${d.user_code}`)
  assert.deepEqual([d.expires_in, d.interval], [600, 5])

  const poll = () => svc.cli('POST', '/v1/device/token', { body: { device_code: d.device_code } })
  assert.equal((await poll()).body.error, 'authorization_pending')
  // 问得太勤
  svc.advance(1000)
  assert.equal((await poll()).body.error, 'slow_down')
  svc.advance(5000)
  assert.equal((await poll()).body.error, 'authorization_pending')

  // 确认页：没登录看不了；登录后看得到是哪台机器。手输的码不计较大小写和连字符
  assert.equal((await svc.browser().get(`/v1/device/grant?code=${d.user_code}`)).status, 401)
  const info = await b.get(`/v1/device/grant?code=${d.user_code.toLowerCase().replace('-', '')}`)
  assert.deepEqual(info.body, { machine: { id: MACHINE, name: 'machine-3e56da' }, known: false, expires_in: 594 })
  assert.equal((await b.post('/v1/device/approve', { user_code: d.user_code, approve: true })).status, 200)

  svc.advance(5000)
  const t = (await poll()).body
  assert.match(t.token, /^harl_[\w-]{43}$/)
  assert.deepEqual([t.user, t.machine], [{ username: 'alice' }, { id: MACHINE, name: 'machine-3e56da' }])
  // 设备码只能换一次
  assert.equal((await poll()).body.error, 'expired_token')

  // 令牌只看得到自己是谁、是哪台机器
  const me = await svc.cli('GET', '/v1/me', { bearer: t.token })
  assert.deepEqual(me.body, { user: { username: 'alice' }, machine: { id: MACHINE, name: 'machine-3e56da' } })
  const machines = (await b.get('/v1/me')).body.machines
  assert.deepEqual(machines.map((m: { id: string, connected: boolean }) => [m.id, m.connected]), [[MACHINE, true]])
})

test('拒绝、过期、不认识的码', async () => {
  const svc = new Service()
  const b = await signedIn(svc)
  const request = async () => (await svc.cli('POST', '/v1/device', { body: { machine_id: MACHINE } })).body
  const poll = (code: string) => svc.cli('POST', '/v1/device/token', { body: { device_code: code } })

  const denied = await request()
  await b.post('/v1/device/approve', { user_code: denied.user_code, approve: false })
  assert.equal((await poll(denied.device_code)).body.error, 'access_denied')

  const expired = await request()
  svc.advance(10 * 60_000)
  assert.equal((await b.get(`/v1/device/grant?code=${expired.user_code}`)).status, 404)
  assert.equal((await b.post('/v1/device/approve', { user_code: expired.user_code, approve: true })).status, 404)
  assert.equal((await poll(expired.device_code)).body.error, 'expired_token')

  assert.equal((await poll('nope')).body.error, 'expired_token')
  assert.equal((await b.post('/v1/device/approve', { user_code: 'ZZZZ-ZZZZ', approve: true })).status, 404)
  assert.equal((await svc.cli('POST', '/v1/device', { body: { machine_id: 'has space' } })).body.error, 'bad_machine')
  // 确认过一次的码不能再确认
  const once = await request()
  assert.equal((await b.post('/v1/device/approve', { user_code: once.user_code, approve: true })).status, 200)
  assert.equal((await b.post('/v1/device/approve', { user_code: once.user_code, approve: false })).status, 404)
})

test('同一台机器再登录：旧令牌作废，改过的机器名留着', async () => {
  const svc = new Service()
  const b = await signedIn(svc)
  const first = await login(svc, b)
  await b.call('PATCH', `/v1/me/machines/${MACHINE}`, { name: '  desk  ' })

  const d = (await svc.cli('POST', '/v1/device', { body: { machine_id: MACHINE } })).body
  assert.equal((await b.get(`/v1/device/grant?code=${d.user_code}`)).body.known, true)
  await b.post('/v1/device/approve', { user_code: d.user_code, approve: true })
  const second = (await svc.cli('POST', '/v1/device/token', { body: { device_code: d.device_code } })).body
  assert.equal(second.machine.name, 'desk')
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: first.token })).status, 401)
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: second.token })).status, 200)
  assert.equal((await b.get('/v1/me')).body.machines.length, 1)
})

test('机器令牌管不了账号；吊销之后就不能用了', async () => {
  const svc = new Service()
  const b = await signedIn(svc)
  const { token } = await login(svc, b)
  for (const [method, path] of [['POST', '/v1/me/passkeys/options'], ['DELETE', `/v1/me/machines/${MACHINE}`], ['DELETE', '/v1/me'], ['POST', '/v1/device/approve']] as const)
    assert.equal((await svc.cli(method, path, { bearer: token, body: {} })).status, 401, `${method} ${path}`)

  assert.equal((await svc.cli('POST', '/v1/auth/revoke', { bearer: token })).status, 200)
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: token })).status, 401)
  assert.equal((await svc.cli('POST', '/v1/auth/revoke', { bearer: token })).status, 401)
  // 机器还在账号下，只是没有令牌了
  assert.deepEqual((await b.get('/v1/me')).body.machines.map((m: { connected: boolean }) => m.connected), [false])
})

test('设置页删机器：令牌一起吊销；别人的机器动不了', async () => {
  const svc = new Service()
  const alice = await signedIn(svc)
  const bob = await signedIn(svc, 'bob')
  const a = await login(svc, alice)
  // 同一个 machine-id 登到两个账号下互不相干
  const b = await login(svc, bob)
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: a.token })).body.user.username, 'alice')

  assert.equal((await bob.call('PATCH', `/v1/me/machines/${MACHINE}`, { name: '' })).body.error, 'bad_name')
  assert.equal((await alice.call('DELETE', '/v1/me/machines/other')).status, 404)
  assert.deepEqual((await alice.call('DELETE', `/v1/me/machines/${MACHINE}`)).body.machines, [])
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: a.token })).status, 401)
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: b.token })).status, 200)
})

test('删号之后机器令牌也没了', async () => {
  const svc = new Service()
  const b = await signedIn(svc)
  const { token } = await login(svc, b)
  await b.call('DELETE', '/v1/me', await b.assertion())
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: token })).status, 401)
})

test('要码按 IP 限流', async () => {
  const svc = new Service()
  const tries = []
  for (let i = 0; i < 11; i++) tries.push((await svc.cli('POST', '/v1/device', { body: { machine_id: MACHINE } })).status)
  assert.deepEqual([tries.slice(0, 10).every(s => s === 200), tries[10]], [true, 429])
})
