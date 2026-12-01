import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Browser } from './kit.ts'
import { Service } from './kit.ts'

const SELF = 'aaaa1111bbbb2222'
const OTHER = 'cccc3333dddd4444'

/** 两端共用的样例请求体，机器换成 `machine` */
function sample(machine: string) {
  const text = readFileSync(new URL('../contract/upload.sample.json', import.meta.url), 'utf8')
  return JSON.parse(text.replaceAll('sample-machine', machine))
}

const ZERO = { input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0 }

function usage(machine: string, hour: string, input: number, model = 'm') {
  return { machine, hour, provider: 'codex', model, steps: 1, tokens: { ...ZERO, input }, model_ms: 10 }
}

function activity(machine: string, hour: string, turns = 1) {
  return { machine, hour, provider: 'codex', sessions_started: 1, turns, tool_calls: 0, tool_failures: 0, wall_ms: 100 }
}

async function account(svc: Service, name = 'alice') {
  const b = svc.browser()
  await b.register(name)
  return { b, token: await svc.machineToken(b, SELF) }
}

const post = (svc: Service, token: string, body: unknown) => svc.cli('POST', '/v1/ingest', { bearer: token, body })
const machines = async (b: Browser) => (await b.get('/v1/me')).body.machines as { id: string, name: string, hours: number, connected: boolean, self_reported: boolean }[]
const uploaded = async (b: Browser) => (await b.get('/v1/me')).body.uploaded

test('样例请求体收得下、读得回', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  assert.deepEqual(await uploaded(b), { hours: 0, first_hour: null, last_hour: null, sessions: 0, turns: 0, tokens: 0 })

  const r = await post(svc, token, sample(SELF))
  assert.deepEqual([r.status, r.body], [200, { hours: 2, dropped: [] }])
  assert.deepEqual(await uploaded(b), {
    hours: 2,
    first_hour: Date.UTC(2026, 8, 19) / 1000,
    last_hour: Date.UTC(2026, 8, 20) / 1000,
    sessions: 2,
    turns: 2,
    tokens: 403,
  })
  assert.deepEqual((await machines(b)).map(m => [m.id, m.hours, m.self_reported]), [[SELF, 2, true]])

  // 再推一遍是覆盖成同样的值，不是累加
  await post(svc, token, sample(SELF))
  assert.equal((await uploaded(b)).tokens, 403)
})

test('整桶覆盖：改了的小时换成新的，清空的小时没了，没提到的小时不动', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const [h1, h2, h3] = ['2026-10-01T01:00:00Z', '2026-10-01T02:00:00Z', '2026-10-01T03:00:00Z']
  const first = { schema: 1, stats_v: 16, usage: [usage(SELF, h1, 10, 'a'), usage(SELF, h1, 20, 'b'), usage(SELF, h2, 5), usage(SELF, h3, 7)], activity: [h1, h2, h3].map(h => activity(SELF, h)) }
  assert.equal((await post(svc, token, first)).body.hours, 3)
  assert.equal((await uploaded(b)).tokens, 42)

  // h1：模型 b 不见了、a 变成 1；h2：清空；h3 没提
  const second = { schema: 1, stats_v: 16, usage: [usage(SELF, h1, 1, 'a')], activity: [activity(SELF, h1, 4)], empty: [{ machine: SELF, hour: h2 }] }
  assert.equal((await post(svc, token, second)).body.hours, 2)
  assert.deepEqual(await uploaded(b), { hours: 2, first_hour: Date.parse(h1) / 1000, last_hour: Date.parse(h3) / 1000, sessions: 2, turns: 5, tokens: 8 })
})

test('替别的机器上报：它自己报过之后就只认它自己', async () => {
  const svc = new Service()
  const { b, token: hub } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  const both = (n: number) => ({ schema: 1, stats_v: 16, usage: [usage(SELF, hour, n), usage(OTHER, hour, n)], activity: [activity(SELF, hour), activity(OTHER, hour)] })

  // OTHER 没登录过：枢纽机替它报，收下，账号下多出这台机器（没有令牌，名字是默认的）
  assert.deepEqual((await post(svc, hub, both(10))).body, { hours: 2, dropped: [] })
  assert.deepEqual((await machines(b)).map(m => [m.id, m.name, m.connected, m.self_reported, m.hours]), [
    [SELF, 'machine-aaaa11', true, true, 1],
    [OTHER, 'machine-cccc33', false, false, 1],
  ])

  // OTHER 登录并自己报了一次：之后枢纽机替它报的丢掉，枢纽机自己的照收
  const other = await svc.machineToken(b, OTHER)
  assert.deepEqual((await post(svc, other, { schema: 1, stats_v: 16, usage: [usage(OTHER, hour, 99)], activity: [activity(OTHER, hour)] })).body, { hours: 1, dropped: [] })
  assert.deepEqual((await post(svc, hub, both(20))).body, { hours: 1, dropped: [{ machine: OTHER, reason: 'self_reported' }] })
  assert.equal((await uploaded(b)).tokens, 20 + 99)
  // 反过来也一样：OTHER 替 SELF 报的不收
  const r = await post(svc, other, { schema: 1, stats_v: 16, usage: [usage(SELF, hour, 1)], activity: [activity(SELF, hour)] })
  assert.deepEqual(r.body, { hours: 0, dropped: [{ machine: SELF, reason: 'self_reported' }] })
  assert.equal((await uploaded(b)).tokens, 20 + 99)
})

test('替报的数据，统计口径比已有的旧就不收；自己报的不看口径', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  const report = (machine: string, v: number, n: number) => post(svc, token, { schema: 1, stats_v: v, usage: [usage(machine, hour, n)], activity: [activity(machine, hour)] })
  assert.equal((await report(OTHER, 16, 10)).body.hours, 1)
  assert.deepEqual((await report(OTHER, 15, 20)).body, { hours: 0, dropped: [{ machine: OTHER, reason: 'older_stats' }] })
  assert.equal((await report(OTHER, 17, 30)).body.hours, 1)
  assert.equal((await uploaded(b)).tokens, 30)
  // 自己的：降级重装之类的情况，以它现在算出来的为准
  await report(SELF, 17, 1)
  assert.equal((await report(SELF, 15, 2)).body.hours, 1)
  assert.equal((await uploaded(b)).tokens, 32)
})

test('看不懂的请求体不收，也不留下半截', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  const ok = () => ({ schema: 1, stats_v: 16, usage: [usage(SELF, hour, 1)], activity: [activity(SELF, hour)] })
  const broken: [string, (p: ReturnType<typeof ok> & Record<string, unknown>) => void][] = [
    ['不是整点', p => (p.usage[0]!.hour = '2026-10-01T01:30:00Z')],
    ['不是时间', p => (p.usage[0]!.hour = 'yesterday')],
    ['明天之后', p => (p.activity[0]!.hour = '2026-12-03T00:00:00Z')],
    ['早得离谱', p => (p.activity[0]!.hour = '2001-01-01T00:00:00Z')],
    ['负数', p => (p.usage[0]!.tokens.input = -1)],
    ['小数', p => (p.activity[0]!.turns = 1.5)],
    ['数字写成字符串', p => (p.usage[0]!.steps = '1' as unknown as number)],
    ['机器名带路径', p => (p.usage[0]!.machine = '../x')],
    ['模型名带控制字符', p => (p.usage[0]!.model = 'a\u001B[31m')],
    ['主键重复', p => p.usage.push(usage(SELF, hour, 2))],
    ['没有口径版本', p => delete (p as Record<string, unknown>).stats_v],
    ['usage 不是数组', p => (p.usage = {} as never)],
  ]
  for (const [what, breakIt] of broken) {
    const p = ok()
    breakIt(p)
    const r = await post(svc, token, p)
    assert.deepEqual([r.status, r.body.error], [400, 'bad_payload'], what)
  }
  assert.equal((await post(svc, token, { ...ok(), schema: 2 })).body.error, 'bad_schema')
  const raw = await svc.dispatch('https://harl.test/v1/ingest', { method: 'POST', headers: new Headers({ authorization: `Bearer ${token}` }), body: '{not json' })
  assert.equal(raw.status, 400)
  assert.equal((await uploaded(b)).hours, 0)
})

test('一个桶里的用量行、一个账号下的机器都有上限', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  const models = (n: number) => ({ schema: 1, stats_v: 16, usage: Array.from({ length: n }, (_, i) => usage(SELF, hour, 1, `m${i}`)), activity: [activity(SELF, hour)] })
  assert.equal((await post(svc, token, models(64))).body.hours, 1)
  assert.equal((await post(svc, token, models(65))).body.error, 'bad_payload')

  const machines = (from: number, n: number) => ({ schema: 1, stats_v: 16, activity: Array.from({ length: n }, (_, i) => activity(`m-${from + i}`, hour)) })
  assert.equal((await post(svc, token, machines(0, 199))).body.hours, 199)
  const r = await post(svc, token, machines(199, 1))
  assert.deepEqual([r.status, r.body.error], [413, 'too_many_machines'])
  assert.equal((await b.get('/v1/me')).body.machines.length, 200)
})

test('一次最多 500 个小时', async () => {
  const svc = new Service()
  const { token } = await account(svc)
  const hours = (n: number) => Array.from({ length: n }, (_, i) => activity(SELF, new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString()))
  assert.equal((await post(svc, token, { schema: 1, stats_v: 16, activity: hours(500) })).body.hours, 500)
  const r = await post(svc, token, { schema: 1, stats_v: 16, activity: hours(501) })
  assert.deepEqual([r.status, r.body.error], [413, 'too_many_hours'])
})

test('只有机器令牌能上传；账号之间互不相干', async () => {
  const svc = new Service()
  const alice = await account(svc)
  const bob = await account(svc, 'bob')
  assert.equal((await svc.cli('POST', '/v1/ingest', { body: sample(SELF) })).status, 401)
  assert.equal((await alice.b.post('/v1/ingest', sample(SELF))).status, 401)
  // 同一个 machine-id 登在两个账号下：各存各的
  await post(svc, alice.token, sample(SELF))
  assert.deepEqual([(await uploaded(alice.b)).hours, (await uploaded(bob.b)).hours], [2, 0])
  await post(svc, bob.token, sample(SELF))
  assert.deepEqual([(await uploaded(alice.b)).tokens, (await uploaded(bob.b)).tokens], [403, 403])
})

test('删机器、删账号，数据一起删', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  await post(svc, token, { schema: 1, stats_v: 16, usage: [usage(SELF, hour, 1), usage(OTHER, hour, 2)], activity: [activity(SELF, hour), activity(OTHER, hour)] })
  await b.call('DELETE', `/v1/me/machines/${OTHER}`)
  assert.deepEqual([(await uploaded(b)).tokens, (await machines(b)).length], [1, 1])

  await b.call('DELETE', '/v1/me', await b.assertion())
  const left = async (table: string) => (await svc.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n
  assert.deepEqual([await left('usage'), await left('activity'), await left('machines')], [0, 0, 0])
})

test('上传按令牌限流', async () => {
  const svc = new Service()
  const { token } = await account(svc)
  const tries = []
  for (let i = 0; i < 31; i++) tries.push((await post(svc, token, { schema: 1, stats_v: 16 })).status)
  assert.deepEqual([tries.slice(0, 30).every(s => s === 200), tries[30]], [true, 429])
})
