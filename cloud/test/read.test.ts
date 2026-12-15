import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourceOf } from '../src/http.ts'
import { duration } from '../src/read/format.ts'
import { parseRange, tzSeconds } from '../src/read/range.ts'
import { keyMatches, parseVisibility, validVisibility, visibleFacets } from '../src/read/visibility.ts'
import type { Browser } from './kit.ts'
import { Service } from './kit.ts'

const SELF = 'aaaa1111bbbb2222'
const ZERO = { input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0 }

interface Row { hour: string, model: string, provider?: string, input: number, output?: number, turns?: number, sessions?: number, wall_ms?: number, lines?: [number, number] }

/** 增删的行数；字符数按每行 40 个算 */
const churn = ([a, r] = [0, 0]) => ({ lines_added: a, lines_removed: r, chars_added: a * 40, chars_removed: r * 40 })

/** 把几行"某个小时某个模型用了多少"变成一份上传 */
function upload(rows: Row[]) {
  const usage = rows.map(r => ({ machine: SELF, hour: r.hour, provider: r.provider ?? 'claude-code', model: r.model, steps: 1, tokens: { ...ZERO, input: r.input, output: r.output ?? 0 }, model_ms: 0 }))
  const hours = new Map<string, Row>()
  for (const r of rows) if (!hours.has(`${r.hour}|${r.provider ?? 'claude-code'}`)) hours.set(`${r.hour}|${r.provider ?? 'claude-code'}`, r)
  const activity = [...hours.values()].map(r => ({ machine: SELF, hour: r.hour, provider: r.provider ?? 'claude-code', sessions_started: r.sessions ?? 1, turns: r.turns ?? 2, tool_calls: 0, tool_failures: 0, wall_ms: r.wall_ms ?? 3_600_000, ...churn(r.lines) }))
  return { schema: 3, stats_v: 17, usage, activity }
}

// 测试里的"现在"是 2026-12-01T00:00Z（周二）。最近 30 天从 11-02 起，上一期是 10-03 到 11-01
const DATA: Row[] = [
  { hour: '2026-11-29T16:00:00Z', model: 'claude-opus-5', input: 1_000_000, output: 100_000, turns: 3, lines: [900, 100] },
  { hour: '2026-11-30T03:00:00Z', model: 'claude-opus-5', input: 2_000_000, lines: [300, 600] },
  { hour: '2026-11-30T03:00:00Z', model: 'house-model', provider: 'codex', input: 500_000, turns: 5, sessions: 2 },
  { hour: '2026-10-15T00:00:00Z', model: 'claude-opus-5', input: 4_000_000, lines: [500, 0] },
]

async function seeded(rows = DATA) {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const token = await svc.machineToken(b, SELF)
  const r = await svc.cli('POST', '/v1/ingest', { bearer: token, body: upload(rows) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { svc, b }
}

const summary = (who: Browser | Service, query = '') => who instanceof Service ? who.cli('GET', `/v1/users/alice/summary${query}`) : who.get(`/v1/users/alice/summary${query}`)
const publish = (b: Browser, visibility: Record<string, string>) => b.call('PATCH', '/v1/me', { visibility })

test('本人看到全部：合计、上一期、模型、harness、每天、星期 × 小时', async () => {
  const { b } = await seeded()
  const s = (await summary(b, '?range=30d')).body
  assert.deepEqual([s.user, s.own, s.facets], [{ username: 'alice', github: null }, true, ['totals', 'models', 'providers', 'activity']])
  assert.deepEqual([s.totals.total_tokens, s.totals.sessions, s.totals.turns, s.totals.active_days], [3_600_000, 4, 10, 2])
  assert.equal(s.totals.tokens.output, 100_000)
  // 上一期：10 月 15 日那 400 万
  assert.deepEqual([s.totals.previous.total_tokens, s.totals.previous.sessions], [4_000_000, 1])
  assert.deepEqual(s.models.map((m: { model: string, total_tokens: number }) => [m.model, m.total_tokens]), [['claude-opus-5', 3_100_000], ['house-model', 500_000]])
  assert.deepEqual(s.providers.map((p: { provider: string, total_tokens: number, sessions: number }) => [p.provider, p.total_tokens, p.sessions]), [['claude-code', 3_100_000, 2], ['codex', 500_000, 2]])
  assert.deepEqual(s.activity.daily.map((d: { date: string, total_tokens: number }) => [d.date, d.total_tokens]), [['2026-11-29', 1_100_000], ['2026-11-30', 2_500_000]])
  // 11-29 是周日（6），11-30 是周一（0）；一个小时里两家 harness 的轮次加在一起
  assert.deepEqual(s.activity.heatmap, [{ weekday: 0, hour: 3, turns: 7 }, { weekday: 6, hour: 16, turns: 3 }])
})

test('一天从哪开始看访问者的时区', async () => {
  const { b } = await seeded()
  // 东九区：UTC 11-29 16:00 是当地 11-30 01:00
  const s = (await summary(b, '?range=30d&tz=540')).body
  assert.deepEqual(s.activity.daily.map((d: { date: string, total_tokens: number }) => [d.date, d.total_tokens]), [['2026-11-30', 3_600_000]])
  assert.deepEqual(s.activity.heatmap, [{ weekday: 0, hour: 1, turns: 3 }, { weekday: 0, hour: 12, turns: 7 }])
  assert.equal(s.totals.active_days, 1)
})

test('范围：全部、某个月、某一周；写错的不收', async () => {
  const { b } = await seeded()
  assert.equal((await summary(b, '?range=all')).body.totals.total_tokens, 7_600_000)
  assert.equal((await summary(b, '?range=all')).body.totals.previous, null)
  const oct = (await summary(b, '?range=2026-10')).body
  assert.deepEqual([oct.totals.total_tokens, oct.totals.previous.total_tokens, oct.range.key], [4_000_000, 0, '2026-10'])
  // 2026-W49 是 11-30（周一）到 12-06
  const week = (await summary(b, '?range=2026-W49')).body
  assert.deepEqual([week.totals.total_tokens, week.totals.previous.total_tokens], [2_500_000, 1_100_000])
  for (const bad of ['yesterday', '0d', '9999999d', '2026-13', '2026-W54']) assert.equal((await summary(b, `?range=${bad}`)).body.error, 'bad_range', bad)
})

test('别人默认什么都看不到；按面公开、凭链接', async () => {
  const { svc, b } = await seeded()
  const anon = (await summary(svc)).body
  assert.deepEqual([anon.user, anon.own, anon.facets, anon.totals, anon.models], [{ username: 'alice', github: null }, false, [], undefined, undefined])
  assert.equal((await svc.cli('GET', '/v1/users/nobody/summary')).status, 404)

  const set = await publish(b, { totals: 'public', models: 'link' })
  assert.deepEqual(set.body.visibility, { totals: 'public', models: 'link', providers: 'private', activity: 'private' })
  const pub = (await summary(svc)).body
  assert.deepEqual([pub.facets, pub.totals.total_tokens, pub.models, pub.activity], [['totals'], 3_600_000, undefined, undefined])

  // 凭链接：先生成 key
  assert.equal((await b.get('/v1/me')).body.read_key, null)
  const key = (await b.post('/v1/me/read-key')).body.read_key as string
  assert.match(key, /^[\w-]{24}$/)
  assert.deepEqual((await summary(svc, `?key=${key}`)).body.facets, ['totals', 'models'])
  assert.deepEqual((await summary(svc, '?key=wrong')).body.facets, ['totals'])
  // 重置之后旧链接失效
  const next = (await b.post('/v1/me/read-key')).body.read_key as string
  assert.notEqual(next, key)
  assert.deepEqual((await summary(svc, `?key=${key}`)).body.facets, ['totals'])
  assert.deepEqual((await summary(svc, `?key=${next}`)).body.facets, ['totals', 'models'])

  // 本人预览别人看到的样子；别的账号登录着也只是"别人"
  const preview = (await summary(b, '?as=public')).body
  assert.deepEqual([preview.own, preview.facets], [false, ['totals']])
  // 预览不留缓存：改完可见性马上来看，看到的得是改过之后的；别人拿到的才是能缓存五分钟的那份
  const cached = async (cookie: string | null) => (await svc.raw('/v1/users/alice/summary?as=public', cookie)).headers.get('cache-control')
  assert.deepEqual([await cached(b.cookie), await cached(null)], ['no-store', 'public, max-age=300'])
  const bob = svc.browser()
  await bob.register('bob')
  assert.deepEqual((await bob.get('/v1/users/alice/summary')).body.facets, ['totals'])
})

test('可见性只收已知的面和级别；机器令牌改不了', async () => {
  const { svc, b } = await seeded()
  for (const bad of [{ totals: 'everyone' }, { secrets: 'public' }, 'public', null, ['totals']]) assert.equal((await b.call('PATCH', '/v1/me', { visibility: bad })).body.error, 'bad_visibility', JSON.stringify(bad))
  assert.deepEqual((await b.get('/v1/me')).body.visibility, { totals: 'private', models: 'private', providers: 'private', activity: 'private' })
  const token = await svc.machineToken(b, 'cccc3333dddd4444')
  assert.equal((await svc.cli('PATCH', '/v1/me', { bearer: token, body: { visibility: { totals: 'public' } } })).status, 401)
  assert.equal((await svc.cli('POST', '/v1/me/read-key', { bearer: token, body: {} })).status, 401)
  // 没写的面回到私有：交上来的是完整的设置，不是增量
  await publish(b, { totals: 'public', activity: 'public' })
  assert.equal((await publish(b, { totals: 'link' })).body.visibility.activity, 'private')
})

test('合计是其余各面的前提：别的面不能比合计更开放', async () => {
  const { b } = await seeded()
  // 各模型的数加起来就是合计，所以"只公开模型"这种设置不收
  for (const bad of [{ models: 'public' }, { totals: 'link', activity: 'public' }, { providers: 'link' }] as Record<string, string>[]) assert.equal((await publish(b, bad)).body.error, 'bad_visibility', JSON.stringify(bad))
  assert.equal((await publish(b, { totals: 'public', models: 'link', providers: 'public' })).status, 200)
  assert.equal((await publish(b, { totals: 'link', models: 'link' })).status, 200)
  // 库里万一存着不一致的，读出来时按合计的级别夹住
  assert.deepEqual(parseVisibility('{"models":"public","activity":"link"}'), { totals: 'private', models: 'private', providers: 'private', activity: 'private' })
  assert.deepEqual(parseVisibility('{"totals":"link","models":"public"}'), { totals: 'link', models: 'link', providers: 'private', activity: 'private' })
})

test('看不到活动面的人只能问粗的范围：合计不能被挪着范围和时区减出每天、每小时的数', async () => {
  const { svc, b } = await seeded()
  await publish(b, { totals: 'public' })
  // 任意的 N 天不收，月和周也不收：它们的两头和"最近 N 天"的对不齐，周六问 7d 和本周，一减就是上周日那一天
  for (const fine of ['1d', '2d', '14d', '31d', '2026-11', '2026-W49']) assert.equal((await summary(svc, `?range=${fine}`)).body.error, 'bad_range', fine)
  for (const coarse of ['7d', '30d', '90d', '365d', 'all']) assert.equal((await summary(svc, `?range=${coarse}`)).status, 200, coarse)
  // 时区不听他的：日界一律按 UTC。东九区的本人看到今天从 15:00Z 开始，别人看到的还是 00:00Z
  const [utc, shifted, own] = [(await summary(svc, '?range=30d')).body, (await summary(svc, '?range=30d&tz=540')).body, (await summary(b, '?range=30d&tz=540')).body]
  assert.deepEqual([shifted.range, shifted.totals], [utc.range, utc.totals])
  assert.deepEqual([utc.range.tz, own.range.tz, own.range.from - utc.range.from], [0, 540, -9 * 3600])
  // 徽章和卡片走的是同一个出口：问细的范围得到的是 private
  const badge = async (q: string) => JSON.parse((await svc.raw(`/badge/alice/tokens.json${q}`)).text).message
  assert.deepEqual([await badge('?range=30d'), await badge('?range=14d'), await badge('?range=30d&tz=540')], ['3.6M', 'private', '3.6M'])
  // 本人不受这个限制；活动面也公开了，别人就可以问细的
  assert.equal((await summary(b, '?range=14d')).status, 200)
  await publish(b, { totals: 'public', activity: 'public' })
  assert.equal((await summary(svc, '?range=14d&tz=540')).body.range.tz, 540)
})

test('限流按什么算：页面的接口按来源或账号，徽章和卡片按取的是谁的图', async () => {
  const { svc, b } = await seeded()
  await publish(b, { totals: 'public' })
  const keys: string[] = []
  svc.env.READS = {
    limit: async ({ key }) => {
      keys.push(key)
      return { success: key !== 'embed:bob' && key !== '9.9.9.9' }
    },
  }
  const asked = async (act: () => Promise<unknown>) => {
    keys.length = 0
    await act()
    return [...keys]
  }
  assert.deepEqual(await asked(() => svc.cli('GET', '/v1/users/alice/summary', { ip: '1.2.3.4' })), ['1.2.3.4'])
  // IPv6 按 /64：同一户换着地址来，是同一个来源
  assert.deepEqual(await asked(() => svc.cli('GET', '/v1/users/alice/summary', { ip: '2001:db8:1:2:aaaa::1' })), ['2001:db8:1:2::/64'])
  // 本人（包括预览）按账号算，不占来源的额度
  const own = await asked(() => summary(b, '?as=public'))
  assert.match(own.join(), /^user:\d+$/)
  // 别的账号登录着：先按他自己的账号，再和匿名的人一样按来源
  const bob = svc.browser()
  await bob.register('bob')
  assert.equal((await asked(() => bob.get('/v1/users/alice/summary'))).length, 2)
  assert.deepEqual(await asked(() => svc.raw('/badge/alice/tokens.json')), ['embed:alice'])
  assert.deepEqual(await asked(() => svc.raw('/card/ALICE/summary.svg')), ['embed:alice'])
  // 不可能有账号的名字不查库、不限流；跳转也不查库
  assert.deepEqual(await asked(() => svc.raw('/badge/a%20b/tokens.json')), [])
  assert.deepEqual(await asked(() => svc.raw('/card/x/summary.svg')), [])
  assert.deepEqual(await asked(() => svc.raw('/badge/alice/tokens.svg')), [])
  // 超了是 429；不存在的用户也先过闸，探用户名同样受限
  assert.equal((await svc.raw('/badge/bob/tokens.json')).status, 429)
  assert.equal((await svc.cli('GET', '/v1/users/nobody/summary', { ip: '9.9.9.9' })).status, 429)

  assert.deepEqual(['1.2.3.4', '::ffff:1.2.3.4', '2001:DB8::1', '2001:db8:0:0:1::', '::1', null].map(sourceOf), ['1.2.3.4', '::ffff:1.2.3.4', '2001:db8:0:0::/64', '2001:db8:0:0::/64', '0:0:0:0::/64', 'local'])
})

test('一个账号每分钟算多少次汇总是有数的：满了是 429，本人和别人各算各的', async () => {
  const { svc, b } = await seeded()
  await publish(b, { totals: 'public', activity: 'public' })
  const counted = async () => (await svc.env.DB.prepare('SELECT key, n FROM attempts WHERE key LIKE ? OR key LIKE ? ORDER BY key').bind('read:%', 'own:%').all<{ key: string, n: number }>()).results.map(r => `${r.key.split(':')[0]}=${r.n}`)
  const anon = (q: string) => svc.cli('GET', `/v1/users/alice/summary${q}`)

  // 测试里没有边缘缓存，每一次都要扫表：60 次之内都答
  for (let i = 1; i <= 60; i++) assert.equal((await anon(`?range=${i}d`)).status, 200, String(i))
  // 第 61 次起是 429，汇总、徽章、卡片用的是同一份额度；被拒的不再往库里写
  const refused = [await anon('?range=61d'), await svc.raw('/badge/alice/tokens.json'), await svc.raw('/card/alice/summary.svg')]
  assert.deepEqual(refused.map(r => r.status), [429, 429, 429])
  assert.equal((refused[0] as { body: { error: string } }).body.error, 'slow_down')
  assert.deepEqual(await counted(), ['read=60'])

  // 本人看自己（包括以访客身份预览）是另一份额度：别人把这个账号刷满了，本人照样看得到
  assert.deepEqual([(await summary(b)).status, (await summary(b, '?as=public')).status], [200, 200])
  assert.deepEqual(await counted(), ['own=2', 'read=60'])

  // 不用扫表的不占额度：没有这个用户、对来的人什么都不公开、范围不对
  const bob = svc.browser()
  await bob.register('bob')
  for (let i = 0; i < 70; i++) assert.equal(JSON.parse((await svc.raw(`/badge/bob/tokens.json?range=${i % 2 ? '7d' : '30d'}`)).text).message, 'private')
  assert.equal((await svc.cli('GET', '/v1/users/bob/summary')).status, 200)
  assert.equal((await svc.cli('GET', '/v1/users/nobody/summary')).status, 404)
  assert.deepEqual(await counted(), ['own=2', 'read=60'])

  // 下一分钟重新数
  svc.advance(60_000)
  assert.equal((await anon('?range=61d')).status, 200)
})

test('费用：快照认得的模型有价，价格表盖在快照上，都没有的算未定价', async () => {
  const { svc, b } = await seeded()
  const before = (await summary(b)).body
  const cost = (s: typeof before, model: string) => s.models.find((m: { model: string }) => m.model === model)
  assert.ok(cost(before, 'claude-opus-5').cost_usd > 0)
  assert.deepEqual([cost(before, 'house-model').cost_usd, cost(before, 'house-model').unpriced, before.totals.unpriced_tokens], [0, true, 500_000])

  // 价格表里给 house-model 定价：每百万输入 2 美元。读过的价格在实例里留五分钟
  const schedule = { displayName: 'House Model', source: 'test', periods: [{ from: null, rates: { inputCostPerToken: 0.000002, outputCostPerToken: 0.00001, cacheCreationInputCostPerToken: 0.0000025, cacheReadInputCostPerToken: 0.0000002, cachedInputCostPerToken: 0.0000002 } }] }
  await svc.env.DB.prepare('INSERT INTO prices (model, schedule, updated_at) VALUES (?, ?, ?)').bind('house-model', JSON.stringify(schedule), svc.now).run()
  assert.equal(cost((await summary(b)).body, 'house-model').unpriced, true)
  svc.advance(5 * 60_000)
  const after = (await summary(b)).body
  assert.deepEqual([cost(after, 'house-model').cost_usd, cost(after, 'house-model').label, cost(after, 'house-model').unpriced, after.totals.unpriced_tokens], [1, 'House Model', false, 0])
  assert.equal(after.totals.cost_usd, before.totals.cost_usd + 1)
})

test('徽章：看不到就是灰色的 private，不是 404', async () => {
  const { svc, b } = await seeded()
  const get = async (path: string) => JSON.parse((await svc.raw(path)).text)
  // 默认是黑底的标签、白底的值；看不到的时候值那一半是灰的
  const hidden = { schemaVersion: 1, label: 'Harness Tokens', labelColor: '161618', message: 'private', color: 'lightgrey', cacheSeconds: 300 }
  assert.deepEqual(await get('/badge/alice/tokens.json'), hidden)
  assert.deepEqual(await get('/badge/nobody/tokens.json'), hidden)
  // 本人的 Cookie 不算数：徽章是嵌在别处的图，预览到的要和别人看到的一样
  assert.deepEqual(JSON.parse((await svc.raw('/badge/alice/tokens.json', b.cookie)).text), hidden)

  await publish(b, { totals: 'public', models: 'link' })
  assert.deepEqual(await get('/badge/alice/tokens.json'), { ...hidden, message: '3.6M', color: 'f4f4f5' })
  assert.equal((await get('/badge/alice/tokens.json?range=all')).message, '7.6M')
  assert.equal((await get('/badge/alice/sessions.json')).message, '4')
  assert.equal((await get('/badge/alice/hours.json')).message, '3.0h')
  assert.match((await get('/badge/alice/cost.json')).message, /^\$\d/)
  assert.equal((await get('/badge/alice/model.json')).message, 'private')
  const key = (await b.post('/v1/me/read-key')).body.read_key
  assert.deepEqual([(await get(`/badge/alice/model.json?key=${key}`)).label, (await get(`/badge/alice/model.json?key=${key}`)).message], ['Top Model', 'Claude Opus 5'])
  assert.equal((await svc.raw('/badge/alice/stars.json')).status, 404)
  // 时长写成整小时，不缩成 1.2K 这种
  assert.deepEqual([duration(30 * 60_000), duration(3 * 3_600_000), duration(1234.4 * 3_600_000)], ['30m', '3.0h', '1234h'])

  // 标签和"看不到"跟着 lang 走，默认英语，不认识的语言也退回英语；数字不分语言
  const said = async (q: string) => {
    const j = await get(`/badge/alice/hours.json${q}`)
    return [j.label, j.message]
  }
  assert.deepEqual([await said(''), await said('?lang=zh-CN'), await said('?lang=ja'), await said('?lang=xx')], [['Harness Time', '3.0h'], ['Harness 时长', '3.0h'], ['Harness 時間', '3.0h'], ['Harness Time', '3.0h']])
  assert.deepEqual([(await get('/badge/alice/model.json?lang=zh-CN')).message, (await get('/badge/nobody/model.json?lang=ja')).message], ['未公开', '非公開'])

  // .svg 跳到画图的服务：数据的参数和语言留在里层的地址上，样式的参数给画图的
  const r = await svc.raw(`/badge/alice/tokens.svg?range=7d&key=${key}&style=flat-square&lang=ja`)
  const to = new URL(r.headers.get('location')!)
  assert.deepEqual([r.status, to.origin + to.pathname, to.searchParams.get('style')], [302, 'https://shields.jannchie.com/endpoint', 'flat-square'])
  assert.equal(to.searchParams.get('url'), `https://harl.test/badge/alice/tokens.json?range=7d&key=${key}&lang=ja`)
  // 只转认识的外观参数：不让人借这个地址给画图的服务塞别的东西
  const odd = new URL((await svc.raw('/badge/alice/tokens.svg?URL=https://evil.test/x.json&link=https://evil.test&label=hi')).headers.get('location')!)
  assert.deepEqual([...odd.searchParams.keys()].sort(), ['label', 'url'])
})

test('卡片：每种都画得出来；看不到的是一张写着 private 的图', async () => {
  const { svc, b } = await seeded()
  const cards = ['tokens', 'cost', 'time', 'sessions', 'lines', 'chars', 'summary', 'models', 'trend', 'heatmap']
  for (const kind of cards) {
    const r = await svc.raw(`/card/alice/${kind}.svg`, b.cookie)
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('content-security-policy')], [200, 'image/svg+xml; charset=utf-8', 'default-src \'none\'; style-src \'unsafe-inline\''], kind)
    assert.ok(r.text.startsWith('<svg ') && r.text.includes('>private<'), kind)
  }
  await publish(b, { totals: 'public', models: 'public', activity: 'public' })
  const get = async (path: string) => (await svc.raw(path)).text
  const overview = await get('/card/alice/summary.svg?lang=zh-CN')
  for (const piece of ['>3.6M<', '>等价费用<', '>4<', '>3.0h<', '@alice · 最近 30 天']) assert.ok(overview.includes(piece), piece)
  const models = await get('/card/alice/models.svg?theme=light')
  for (const piece of ['>Claude Opus 5<', '>house-model<', '>86%<', '>14%<', 'fill="#ffffff"']) assert.ok(models.includes(piece), piece)
  // 趋势：30 天里有数据的两天各一根柱子；热力图：一年的每一天一格，外加图例的五格
  assert.equal((await get('/card/alice/trend.svg')).match(/<path class="bar"/g)?.length, 2)
  // 指标卡：大数拆成数字和单位；30 天比上一期（10 月那 400 万）少了 10%；时长按天是柱子
  const tokens = await get('/card/alice/tokens.svg')
  for (const piece of ['>3.6<tspan', '>M</tspan>', '↓</tspan> 10%', '>2.5M<']) assert.ok(tokens.includes(piece), piece)
  assert.ok((await get('/card/alice/cost.svg?lang=ja')).includes('>相当費用<'))
  assert.equal((await get('/card/alice/time.svg')).match(/<path class="bar"/g)?.length, 2)
  // 图的样子可以换：chart 换折线或柱子，mode 换累计（第一天有数据之后每根柱子都在，不标峰值）；不认识的值当没写
  const bars = (svg: string) => svg.match(/<path class="bar"/g)?.length ?? 0
  assert.equal(bars(await get('/card/alice/time.svg?chart=line')), 0)
  assert.equal(bars(await get('/card/alice/tokens.svg?chart=bar')), 2)
  const cumulative = await get('/card/alice/time.svg?mode=cumulative')
  assert.ok(bars(cumulative) > 2)
  assert.ok(!cumulative.includes('font-weight="600"'))
  assert.equal(await get('/card/alice/tokens.svg?chart=pie&mode=weekly'), tokens)
  assert.ok(bars(await get('/card/alice/lines.svg?mode=cumulative')) > 4)
  // 会话数：4 个会话，上一期 1 个
  const sessions = await get('/card/alice/sessions.svg')
  for (const piece of ['>4</text>', '↑</tspan> 300%']) assert.ok(sessions.includes(piece), piece)
  // 改动：+1.2K −700，比上一期的 500 行多了 280%；新增两根朝上、删除两根朝下
  const lines = await get('/card/alice/lines.svg')
  for (const piece of ['>1.2<tspan', '>K</tspan>', '>700</tspan>', '↑</tspan> 280%']) assert.ok(lines.includes(piece), piece)
  assert.equal(lines.match(/<path class="bar"/g)?.length, 4)
  const chars = await get('/card/alice/chars.svg?lang=zh-CN')
  for (const piece of ['>改动字符数<', '>48.0<tspan', '>28.0K</tspan>']) assert.ok(chars.includes(piece), piece)
  const heat = await get('/card/alice/heatmap.svg')
  assert.equal(heat.match(/<rect /g)?.length, 1 + 365 + 5)
  assert.ok(heat.includes('<title>2026-11-30  2.5M</title>'))
  // 深浅默认按排名：最多的那天最深、最少的最浅；按数值时最少的那天不落在最浅的一端。不认识的值当没写
  const colors = (svg: string) => [...svg.matchAll(/fill="(#[0-9a-f]{6})"><title>[^<]*  [^0]/g)].map(m => m[1]!)
  const [ranked, valued] = [colors(heat), colors(await get('/card/alice/heatmap.svg?scale=value'))]
  assert.ok(ranked.includes('#184f95') && ranked.includes('#cde2fb'))
  assert.ok(!valued.includes('#184f95') && valued.includes('#cde2fb'))
  assert.equal(await get('/card/alice/heatmap.svg?scale=log'), heat)
  // 除了年历，一行放得下两张：GitHub 仓库 README 的正文宽 838px
  for (const kind of cards.filter(k => k !== 'heatmap')) assert.ok(Number(/width="(\d+)"/.exec(await get(`/card/alice/${kind}.svg`))![1]) * 2 + 5 <= 838, kind)
  assert.equal((await svc.raw('/card/alice/pie.svg')).status, 404)
  // 不认识的主题、语言退回默认；没有这个用户也是一张图
  assert.ok((await get('/card/alice/summary.svg?theme=neon&lang=xx')).includes('>Tokens<'))
  assert.ok((await get('/card/nobody/summary.svg')).includes('>private<'))
})

test('别人给的字符串进不了 SVG 的结构', async () => {
  // 末尾那个码位（U+FFFE）在 XML 里不合法，留着的话整张图都解析不了
  const evil = `<script>alert(1)</script>"&${String.fromCharCode(0xFFFE)}`
  const { svc, b } = await seeded([{ hour: '2026-11-30T03:00:00Z', model: evil, input: 10 }])
  await publish(b, { totals: 'public', models: 'public' })
  const svg = (await svc.raw('/card/alice/models.svg')).text
  assert.ok(!svg.includes('<script') && svg.includes('&lt;script&gt;alert(1)&lt;/script&gt;&quot;&amp;<'))
  assert.ok(!svg.includes(String.fromCharCode(0xFFFE)))
  // 路径里的用户名不合法时不原样画进去
  const odd = (await svc.raw('/card/%3Cb%3E/summary.svg')).text
  assert.ok(!odd.includes('<b>') && odd.includes('@?'))
})

test('范围的边界', () => {
  const now = Date.UTC(2026, 11, 1, 0, 30)
  const iso = (s: number) => new Date(s * 1000).toISOString()
  const r = (key: string, tzMin = 0) => {
    const x = parseRange(key, tzMin * 60, now)!
    return [iso(x.from), iso(x.to), x.previous && iso(x.previous.from)]
  }
  // 最近 1 天就是今天；到当前这个小时结束为止
  assert.deepEqual(r('1d'), ['2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z', '2026-11-30T00:00:00.000Z'])
  // 东九区的今天从 UTC 前一天 15:00 开始
  assert.deepEqual(r('1d', 540), ['2026-11-30T15:00:00.000Z', '2026-12-01T01:00:00.000Z', '2026-11-29T15:00:00.000Z'])
  assert.deepEqual(r('2026-12'), ['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'])
  assert.deepEqual(r('2026-01'), ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z'])
  // ISO 周：2026-W01 从 2025-12-29 起，2026-W53 从 2026-12-28 起
  assert.deepEqual(r('2026-W01'), ['2025-12-29T00:00:00.000Z', '2026-01-05T00:00:00.000Z', '2025-12-22T00:00:00.000Z'])
  assert.deepEqual(r('2026-W53'), ['2026-12-28T00:00:00.000Z', '2027-01-04T00:00:00.000Z', '2026-12-21T00:00:00.000Z'])
  assert.deepEqual([parseRange(null, 0, now)!.key, parseRange('all', 0, now)!.previous], ['30d', null])
  // 一个范围只有一种写法；不存在的周、离谱的年份不收（2025 年只有 52 周）
  for (const bad of ['0030d', '030d', '2025-W53', '0001-01', '9999-12', '2026-W00']) assert.equal(parseRange(bad, 0, now), null, bad)
  // 带半小时的时区：印度的 23:45，下一个整点已经是明天了——"今天"到今天结束为止，不多算出一天
  const late = Date.UTC(2026, 11, 1, 18, 15)
  const india = parseRange('1d', 330 * 60, late)!
  assert.deepEqual([iso(india.from), iso(india.to)], ['2026-11-30T18:30:00.000Z', '2026-12-01T18:30:00.000Z'])
  // 粗的一档：只有固定的天数，时区当 UTC
  for (const fine of ['14d', '2026-11', '2026-W49']) assert.equal(parseRange(fine, 0, now, false), null, fine)
  assert.deepEqual([parseRange('7d', 540 * 60, now, false)!.tz, iso(parseRange('7d', 540 * 60, now, false)!.from)], [0, '2026-11-25T00:00:00.000Z'])
  assert.deepEqual([tzSeconds('540'), tzSeconds('-9999'), tzSeconds('9999'), tzSeconds('abc'), tzSeconds(null)], [32_400, -43_200, 50_400, 0, 0])
})

test('可见性的三级', () => {
  const v = parseVisibility('{"totals":"public","models":"link","activity":"nonsense","extra":"public"}')
  assert.deepEqual(v, { totals: 'public', models: 'link', providers: 'private', activity: 'private' })
  assert.deepEqual(parseVisibility('not json'), { totals: 'private', models: 'private', providers: 'private', activity: 'private' })
  assert.deepEqual([visibleFacets(v, 'anon'), visibleFacets(v, 'key'), visibleFacets(v, 'owner')], [['totals'], ['totals', 'models'], ['totals', 'models', 'providers', 'activity']])
  assert.equal(validVisibility({ totals: 'link' })?.totals, 'link')
  assert.deepEqual([keyMatches('abc', 'abc'), keyMatches('abc', 'abd'), keyMatches('abc', 'ab'), keyMatches(null, 'abc'), keyMatches('abc', null), keyMatches('', '')], [true, false, false, false, false, false])
})

/** DATA 的前两行（opus，310 万）算给 harl，codex 那行（50 万）算给 side，十月那行不属于任何项目 */
async function withProjects(side = 'side') {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const token = await svc.machineToken(b, SELF)
  const body = upload(DATA)
  const of = (r: { provider: string, hour: string }) => (r.hour.startsWith('2026-10') ? null : r.provider === 'codex' ? side : 'harl')
  const tagged = <T extends { provider: string, hour: string }>(rows: T[]) => rows.flatMap(r => (of(r) ? [{ ...r, project: of(r)! }] : []))
  const r = await svc.cli('POST', '/v1/ingest', { bearer: token, body: { ...body, schema: 2, project_usage: tagged(body.usage), project_activity: tagged(body.activity) } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return { svc, b }
}

test('按项目看：本人都看得到；别人看到什么由这个项目自己的级别定', async () => {
  const { svc, b } = await withProjects()
  const level = (projects: Record<string, string>) => b.call('PATCH', '/v1/me', { projects })

  // 本人：四个面都有，只是这个项目的数；名字不分大小写，回来的是存着的写法
  const own = (await summary(b, '?project=HARL')).body
  assert.deepEqual([own.project, own.facets.length, own.totals.total_tokens, own.totals.sessions, own.models.length], ['harl', 4, 3_100_000, 2, 1])
  assert.deepEqual([(await summary(b, '?project=side')).body.totals.total_tokens, (await summary(b)).body.totals.total_tokens], [500_000, 3_600_000])
  assert.deepEqual((await summary(b)).body.projects, ['harl', 'side'])

  // 别人：私有的项目和不存在的项目是同一个样子，一个面都没有，也不回项目名
  const [hidden, missing] = [(await summary(svc, '?project=harl')).body, (await summary(svc, '?project=nope')).body]
  assert.deepEqual([hidden.facets, hidden.project, hidden.projects], [[], null, []])
  assert.deepEqual(hidden, missing)
  assert.deepEqual((await summary(b, '?project=nope')).body.facets, [])

  // 公开一个项目：账号的合计还是私有的，这个项目的合计单独看得到
  assert.deepEqual((await level({ harl: 'public' })).body.projects, [{ name: 'harl', level: 'public' }, { name: 'side', level: 'private' }])
  const open = (await summary(svc, '?project=harl')).body
  assert.deepEqual([open.project, open.facets, open.totals.total_tokens, open.projects], ['harl', ['totals'], 3_100_000, ['harl']])
  assert.deepEqual([(await summary(svc)).body.facets, (await summary(svc, '?project=side')).body.facets], [[], []])
  // 看不到活动面，只能问粗的范围
  assert.equal((await summary(svc, '?project=harl&range=14d')).body.error, 'bad_range')
  // 本人以访客身份预览，看到的和别人一样
  assert.deepEqual((await summary(b, '?project=harl&as=public')).body.facets, ['totals'])

  // 其余的面：账号上公开了、项目也公开了才有。模型公开之后，公开的项目带上它的模型分布
  await publish(b, { totals: 'public', models: 'public' })
  assert.deepEqual((await summary(svc, '?project=harl')).body.facets, ['totals', 'models'])
  // 凭链接的项目要 key；账号上再开放也不会超过项目自己的级别
  await level({ harl: 'link' })
  const key = (await b.post('/v1/me/read-key')).body.read_key
  assert.deepEqual([(await summary(svc, '?project=harl')).body.facets, (await summary(svc, `?project=harl&key=${key}`)).body.facets], [[], ['totals', 'models']])
  assert.deepEqual([(await summary(svc)).body.projects, (await summary(svc, `?key=${key}`)).body.projects], [[], ['harl']])

  // 设置：不认识的级别、不存在的项目、同一个项目用不同的大小写写了两遍
  assert.deepEqual([(await level({ harl: 'everyone' })).body.error, (await level({ nope: 'public' })).status, (await level({ harl: 'public', HARL: 'private' })).body.error], ['bad_visibility', 404, 'bad_visibility'])
  // 两样一起改，有一样不合格就都不动
  const before = (await b.get('/v1/me')).body
  assert.equal((await b.call('PATCH', '/v1/me', { visibility: { totals: 'private' }, projects: { nope: 'public' } })).status, 404)
  assert.equal((await b.call('PATCH', '/v1/me', { visibility: { models: 'public' }, projects: { harl: 'public' } })).body.error, 'bad_visibility')
  const after = (await b.get('/v1/me')).body
  assert.deepEqual([after.visibility, after.projects], [before.visibility, before.projects])
})

test('project 参数只有一种读法：缓存键和取数对得上，不能拿它把别人公开的内容刷成 private', async () => {
  const { svc, b } = await withProjects('sidekick')
  await publish(b, { totals: 'public' })
  await b.call('PATCH', '/v1/me', { projects: { sidekick: 'public' } })
  // 单元测试里平时没有边缘缓存；这里放一个最简单的，键是地址
  const store = new Map<string, Response>()
  const holder = globalThis as { caches?: unknown }
  holder.caches = { default: { match: async (r: Request) => store.get(r.url)?.clone(), put: async (r: Request, res: Response) => void store.set(r.url, res) } }
  try {
    const tokens = async (q: string) => (await summary(svc, q)).body.totals?.total_tokens
    // 带一个空的 project 就是没带：先问它，再问不带的，两次都是整个账号的数
    assert.deepEqual([await tokens('?project='), await tokens('')], [3_600_000, 3_600_000])
    // 转成小写才变成字母的字符（开尔文符号 → k）不是合规的名字：它和 sidekick 不是同一个缓存键
    assert.deepEqual([await tokens('?project=side%E2%84%AAick'), await tokens('?project=sidekick'), await tokens('?project=SideKick')], [undefined, 500_000, 500_000])
    const badge = async (q: string) => JSON.parse((await svc.raw(`/badge/alice/tokens.json${q}`)).text).message
    assert.deepEqual([await badge('?project='), await badge(''), await badge('?project=a%20b'), await badge('?project=sidekick')], ['3.6M', '3.6M', 'private', '500K'])
    // 确实走了缓存：同一个项目大小写不同是同一份
    assert.equal([...store.keys()].filter(k => k.includes('/badge/')).length, 3)
  }
  finally {
    delete holder.caches
  }
})

test('按项目的徽章和卡片', async () => {
  const { svc, b } = await withProjects()
  await b.call('PATCH', '/v1/me', { projects: { harl: 'public' } })
  const badge = async (q: string) => JSON.parse((await svc.raw(`/badge/alice/${q}`)).text).message
  // 公开的项目有数；私有的、不存在的、整个账号的都是 private
  assert.deepEqual([await badge('tokens.json?project=harl'), await badge('hours.json?project=Harl'), await badge('sessions.json?project=harl')], ['3.1M', '2.0h', '2'])
  assert.deepEqual([await badge('tokens.json?project=side'), await badge('tokens.json?project=nope'), await badge('tokens.json'), await badge('model.json?project=harl')], ['private', 'private', 'private', 'private'])
  // 私有的项目和不存在的项目，徽章和卡片逐字节一样，响应头也一样
  const whole = async (path: string) => {
    const r = await svc.raw(path)
    return [r.status, r.text, r.headers.get('cache-control'), r.headers.get('content-type')]
  }
  for (const path of ['/badge/alice/tokens.json', '/card/alice/summary.svg', '/card/alice/trend.svg']) {
    assert.deepEqual(await whole(`${path}?project=side`), await whole(`${path}?project=nope`), path)
    assert.deepEqual(await whole(`${path}?project=side&range=14d&tz=540&key=wrong`), await whole(`${path}?project=nope&range=14d&tz=540&key=wrong`), path)
  }

  // .svg 把项目带进里层的地址
  const to = new URL((await svc.raw('/badge/alice/tokens.svg?project=harl&style=flat')).headers.get('location')!)
  assert.equal(to.searchParams.get('url'), 'https://harl.test/badge/alice/tokens.json?project=harl')

  // 卡片的右上角写着是哪个项目；看不到的项目不写名字
  const shown = (await svc.raw('/card/alice/summary.svg?project=HARL')).text
  for (const piece of ['>3.1M<', '@alice · harl · last 30 days']) assert.ok(shown.includes(piece), piece)
  const hidden = (await svc.raw('/card/alice/summary.svg?project=side')).text
  assert.ok(hidden.includes('>private<') && !hidden.includes('side'))
})
