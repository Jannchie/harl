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
const projects = async (b: Browser) => ((await b.get('/v1/me')).body.projects as { name: string, level: string }[]).map(p => `${p.name}=${p.level}`)
/** 本人按项目看到的 token 数 */
const projectTokens = async (b: Browser, name: string) => (await b.get(`/v1/users/alice/summary?range=all&project=${name}`)).body.totals?.total_tokens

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

test('改动量：schema 3 带着的存下来读得回，旧客户端的记 0', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const churn = { lines_added: 120, lines_removed: 30, chars_added: 4800, chars_removed: 900 }
  const [h1, h2] = ['2026-10-01T01:00:00Z', '2026-10-02T01:00:00Z']
  await post(svc, token, { schema: 3, stats_v: 17, usage: [usage(SELF, h1, 1)], activity: [{ ...activity(SELF, h1), ...churn }] })
  // 旧客户端报的行没有这几个数，带了也不认
  await post(svc, token, { schema: 2, stats_v: 16, usage: [usage(SELF, h2, 1)], activity: [{ ...activity(SELF, h2), lines_added: 7 }] })
  const s = (await b.get('/v1/users/alice/summary?range=all')).body
  const pick = (r: Record<string, number>) => [r.lines_added, r.lines_removed, r.chars_added, r.chars_removed]
  assert.deepEqual(pick(s.totals), [120, 30, 4800, 900])
  assert.deepEqual(s.activity.daily.map(pick), [[120, 30, 4800, 900], [0, 0, 0, 0]])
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
  assert.equal((await post(svc, token, { ...ok(), schema: 4 })).body.error, 'bad_schema')
  // schema 3 起活动行必须带改动量
  assert.equal((await post(svc, token, { ...ok(), schema: 3 })).body.error, 'bad_payload')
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
  await post(svc, token, {
    schema: 2,
    stats_v: 16,
    usage: [usage(SELF, hour, 1), usage(OTHER, hour, 2)],
    activity: [activity(SELF, hour), activity(OTHER, hour)],
    project_usage: [{ ...usage(SELF, hour, 1), project: 'mine' }, { ...usage(OTHER, hour, 2), project: 'theirs' }],
    project_activity: [{ ...activity(SELF, hour), project: 'mine' }, { ...activity(OTHER, hour), project: 'theirs' }],
  })
  assert.deepEqual(await projects(b), ['mine=private', 'theirs=private'])
  await b.call('DELETE', `/v1/me/machines/${OTHER}`)
  assert.deepEqual([(await uploaded(b)).tokens, (await machines(b)).length], [1, 1])
  // 那台机器带来的项目跟着它的数据一起没了
  assert.deepEqual(await projects(b), ['mine=private'])

  await b.call('DELETE', '/v1/me', await b.assertion())
  const left = async (table: string) => (await svc.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n
  assert.deepEqual(await Promise.all(['usage', 'activity', 'machines', 'project_usage', 'project_activity', 'projects'].map(left)), [0, 0, 0, 0, 0, 0])
})

test('上传按令牌限流', async () => {
  const svc = new Service()
  const { token } = await account(svc)
  const tries = []
  for (let i = 0; i < 31; i++) tries.push((await post(svc, token, { schema: 1, stats_v: 16 })).status)
  assert.deepEqual([tries.slice(0, 30).every(s => s === 200), tries[30]], [true, 429])
})

test('按项目的行跟着桶整桶覆盖，旧客户端推来的桶里没有它们；数据没了项目也没了', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const [h1, h2] = ['2026-10-01T01:00:00Z', '2026-10-01T02:00:00Z']
  const totals = { usage: [usage(SELF, h1, 10), usage(SELF, h2, 5)], activity: [activity(SELF, h1), activity(SELF, h2)] }
  const first = {
    schema: 2,
    stats_v: 16,
    ...totals,
    project_usage: [{ ...usage(SELF, h1, 7), project: 'Harl' }, { ...usage(SELF, h2, 5), project: 'side' }],
    project_activity: [{ ...activity(SELF, h1), project: 'Harl' }, { ...activity(SELF, h2), project: 'side' }],
  }
  assert.deepEqual((await post(svc, token, first)).body, { hours: 2, dropped: [] })
  // 合计照旧；每个项目建了一行，默认私有
  assert.equal((await uploaded(b)).tokens, 15)
  assert.deepEqual(await projects(b), ['Harl=private', 'side=private'])
  assert.deepEqual([await projectTokens(b, 'Harl'), await projectTokens(b, 'side')], [7, 5])

  // 名字不分大小写：另一台机器写成 harl 还是同一个项目，名字用第一次的写法
  const again = { schema: 2, stats_v: 16, usage: [usage(SELF, h1, 10)], activity: [activity(SELF, h1)], project_usage: [{ ...usage(SELF, h1, 9), project: 'harl' }], project_activity: [{ ...activity(SELF, h1), project: 'harl' }] }
  await post(svc, token, again)
  assert.deepEqual([await projects(b), await projectTokens(b, 'HARL')], [['Harl=private', 'side=private'], 9])

  // 本地把 side 从配置里拿掉，那个小时重推时不带它：行没了，项目和它的可见性也没了
  await b.call('PATCH', '/v1/me', { projects: { side: 'public' } })
  await post(svc, token, { schema: 2, stats_v: 16, usage: [usage(SELF, h2, 5)], activity: [activity(SELF, h2)], project_usage: [], project_activity: [] })
  assert.deepEqual([await projects(b), (await uploaded(b)).tokens], [['Harl=private'], 15])

  // 不认识项目的旧客户端重推一个小时：整桶覆盖，桶里按项目的行跟着清掉——合计和按项目的行永远出自同一次上传。
  // 它请求体里的 project_usage 不认
  await post(svc, token, { schema: 1, stats_v: 16, usage: [usage(SELF, h1, 11)], activity: [activity(SELF, h1)], project_usage: [{ ...usage(SELF, h1, 1), project: 'ignored' }] })
  assert.deepEqual([(await uploaded(b)).tokens, await projectTokens(b, 'harl'), await projects(b)], [16, undefined, []])

  // 旧客户端清空一个小时也一样，不留下没有合计的项目行
  await post(svc, token, first)
  await post(svc, token, { schema: 1, stats_v: 16, empty: [{ machine: SELF, hour: h1 }, { machine: SELF, hour: h2 }] })
  assert.deepEqual([(await uploaded(b)).hours, await projects(b)], [0, []])
})

test('按项目的行也要过校验，项目的个数有上限', async () => {
  const svc = new Service()
  const { b, token } = await account(svc)
  const hour = '2026-10-01T01:00:00Z'
  const ok = () => ({
    schema: 2,
    stats_v: 16,
    usage: [usage(SELF, hour, 1)],
    activity: [activity(SELF, hour)],
    project_usage: [{ ...usage(SELF, hour, 1), project: 'p' }],
    project_activity: [{ ...activity(SELF, hour), project: 'p' }],
  })
  const broken: [string, (p: ReturnType<typeof ok>) => void][] = [
    ['名字是路径', p => (p.project_usage[0]!.project = 'E:/code/p')],
    ['名字是空的', p => (p.project_activity[0]!.project = '')],
    ['名字太长', p => (p.project_usage[0]!.project = 'p'.repeat(65))],
    ['名字带空格', p => (p.project_usage[0]!.project = 'my project')],
    ['没有名字', p => delete (p.project_activity[0] as Record<string, unknown>).project],
    ['主键重复（大小写不同）', p => p.project_activity.push({ ...activity(SELF, hour), project: 'P' })],
    ['数字是负的', p => (p.project_usage[0]!.tokens.input = -1)],
    // 按项目的行是合计的一部分：不能比合计大，也不能没有对应的合计
    ['比合计大', p => (p.project_usage[0]!.tokens.input = 2)],
    ['活动比合计多', p => (p.project_activity[0]!.turns = 2)],
    ['两个项目加起来比合计大', p => p.project_activity.push({ ...activity(SELF, hour), project: 'q' })],
    ['没有对应的合计', p => (p.usage = [])],
    ['桶里只有按项目的行', p => ((p.usage = []), (p.activity = []))],
    ['一个桶里的行太多', p => (p.project_usage = Array.from({ length: 257 }, (_, i) => ({ ...usage(SELF, hour, 1, `m${i}`), project: 'p' })))],
  ]
  for (const [what, breakIt] of broken) {
    const p = ok()
    breakIt(p)
    const r = await post(svc, token, p)
    assert.deepEqual([r.status, r.body.error], [400, 'bad_payload'], what)
  }
  assert.deepEqual(await projects(b), [])

  const many = (n: number) => ({
    ...ok(),
    activity: [{ ...activity(SELF, hour, n), sessions_started: n, wall_ms: 100 * n }],
    project_usage: [],
    project_activity: Array.from({ length: n }, (_, i) => ({ ...activity(SELF, hour), project: `p${i}` })),
  })
  assert.deepEqual([(await post(svc, token, many(201))).status, (await post(svc, token, many(201))).body.error], [413, 'too_many_projects'])
  assert.equal((await post(svc, token, many(200))).status, 200)
  assert.equal((await projects(b)).length, 200)
})
