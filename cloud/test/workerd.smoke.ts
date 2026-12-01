// 在真的 Workers 运行时（workerd）和真的 D1 上走一遍主流程：注册、登录、命令行登录、吊销。
// 别的测试用 node:sqlite 顶替 D1、在 Node 里跑；这里验证的是那两处替身和生产的差别——
// 通行密钥库在 workerd 上能不能用，以及 D1 对 BLOB、RETURNING、batch 的处理。
//
// 打包用 esbuild 的 API 并让它把结果交回内存（不让它自己写文件），再交给 miniflare；
// 两个都从 wrangler 的依赖里取，版本跟着 wrangler 走。跑法：pnpm --filter harl-cloud smoke

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Dispatch } from './kit.ts'
import { ORIGIN, Service } from './kit.ts'

const viaWrangler = createRequire(createRequire(import.meta.url).resolve('wrangler/package.json'))
const esbuild = viaWrangler('esbuild') as {
  build: (o: Record<string, unknown>) => Promise<{ outputFiles: { text: string }[] }>
}
const { Miniflare } = viaWrangler('miniflare') as {
  Miniflare: new (o: Record<string, unknown>) => {
    dispatchFetch: (url: string, init: Record<string, unknown>) => ReturnType<Dispatch>
    getD1Database: (name: string) => Promise<{ exec: (sql: string) => Promise<unknown> }>
    dispose: () => Promise<void>
  }
}

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
let mf: InstanceType<typeof Miniflare>
const svc = new Service()

before(async () => {
  const built = await esbuild.build({
    entryPoints: [here('../src/index.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2023',
    conditions: ['workerd', 'worker', 'browser'],
    write: false,
    logLevel: 'silent',
  })
  mf = new Miniflare({
    workers: [{
      config: {
        name: 'harl-cloud',
        compatibilityDate: '2026-11-01',
        manifest: { mainModule: 'index.js', modulesRoot: '/', modules: { 'index.js': { type: 'esm', contents: built.outputFiles[0]!.text } } },
        env: { DB: { type: 'd1', id: 'smoke' }, ORIGIN: { type: 'text', value: ORIGIN } },
      },
    }],
  })
  const db = await mf.getD1Database('DB')
  for (const f of readdirSync(here('../migrations')).sort()) {
    // D1 的 exec 一行一条语句：去掉注释，把每条语句压成一行
    const sql = readFileSync(here(`../migrations/${f}`), 'utf8').replace(/--.*$/gm, '')
    for (const stmt of sql.split(';').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean)) await db.exec(stmt)
  }
  svc.dispatch = (url, init) => mf.dispatchFetch(url, { ...init, headers: Object.fromEntries(init.headers) })
})

after(() => mf?.dispose())

test('workerd：注册、登录、加第二把通行密钥', async () => {
  const b = svc.browser()
  const r = await b.register('alice')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.match(r.body.recovery, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/)
  await b.post('/v1/auth/logout')
  assert.equal((await b.get('/v1/me')).status, 401)
  // 公钥从 D1 的 BLOB 列读回来还能验签
  const again = await b.login()
  assert.equal(again.status, 200, JSON.stringify(again.body))
  // 计数器写回去了：第二次登录也过
  await b.post('/v1/auth/logout')
  assert.equal((await b.login()).status, 200)
  const o = await b.post('/v1/me/passkeys/options', await b.assertion())
  assert.equal(o.body.options.excludeCredentials.length, 1)
})

test('workerd：恢复码绑新的通行密钥', async () => {
  const { recovery } = (await svc.browser().register('bob')).body
  const b = svc.browser()
  const o = await b.post('/v1/auth/recover/options', { username: 'bob', code: recovery })
  assert.equal(o.status, 200, JSON.stringify(o.body))
  const r = await b.post('/v1/auth/recover/verify', { flowId: o.body.flowId, response: await b.passkeys.create(o.body.options) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.passkeys.length, 2)
})

test('workerd：上传样例请求体，整桶覆盖，替报的规则', async () => {
  const b = svc.browser()
  await b.register('dave')
  const token = await svc.machineToken(b, 'aaaa1111bbbb2222')
  const sample = JSON.parse(readFileSync(here('../contract/upload.sample.json'), 'utf8').replaceAll('sample-machine', 'aaaa1111bbbb2222'))
  const post = (body: unknown) => svc.cli('POST', '/v1/ingest', { bearer: token, body })
  const first = await post(sample)
  assert.deepEqual([first.status, first.body], [200, { hours: 2, dropped: [] }], JSON.stringify(first.body))
  // 再推一遍还是这些数；替一台没登录过的机器报也收
  sample.usage.push({ ...sample.usage[0], machine: 'cccc3333dddd4444' })
  sample.activity.push({ ...sample.activity[0], machine: 'cccc3333dddd4444' })
  assert.deepEqual((await post(sample)).body, { hours: 3, dropped: [] })
  const me = (await b.get('/v1/me')).body
  assert.deepEqual(me.uploaded, { hours: 3, first_hour: Date.UTC(2026, 8, 19) / 1000, last_hour: Date.UTC(2026, 8, 20) / 1000, sessions: 3, turns: 3, tokens: 705 })
  assert.deepEqual(me.machines.map((m: { name: string, hours: number, self_reported: boolean }) => [m.name, m.hours, m.self_reported]), [
    ['machine-aaaa11', 2, true],
    ['machine-cccc33', 1, false],
  ])
  // 清空一个小时
  assert.equal((await post({ schema: 1, stats_v: 16, empty: [{ machine: 'aaaa1111bbbb2222', hour: '2026-09-20T00:00:00Z' }] })).body.hours, 1)
  assert.equal((await b.get('/v1/me')).body.uploaded.hours, 2)
})

test('workerd：公开一个面之后，汇总、徽章、卡片都读得到', async () => {
  const b = svc.browser()
  await b.register('erin')
  const token = await svc.machineToken(b, 'aaaa1111bbbb2222')
  const sample = JSON.parse(readFileSync(here('../contract/upload.sample.json'), 'utf8').replaceAll('sample-machine', 'aaaa1111bbbb2222'))
  // 样例里的模型叫 m，价格目录里没有；换成快照认得的，费用才不是 0
  for (const u of [...sample.usage, ...sample.project_usage]) u.model = 'claude-opus-5'
  assert.equal((await svc.cli('POST', '/v1/ingest', { bearer: token, body: sample })).status, 200)

  const own = (await b.get('/v1/users/erin/summary?range=all')).body
  assert.deepEqual([own.own, own.facets.length, own.totals.total_tokens, own.models[0].label], [true, 4, 403, 'Claude Opus 5'], JSON.stringify(own))
  assert.ok(own.totals.cost_usd > 0)
  assert.deepEqual(own.activity.daily.map((d: { date: string }) => d.date), ['2026-09-19', '2026-09-20'])

  // 样例里 9 月 19 日那个小时算在项目 harl 名下：按项目的两张表在真的 D1 里也写得进、读得出，名字不分大小写
  const mine = (await b.get('/v1/users/erin/summary?range=all&project=HARL')).body
  assert.deepEqual([mine.project, mine.totals.total_tokens, mine.totals.sessions, own.projects], ['harl', 302, 1, ['harl']], JSON.stringify(mine))
  assert.deepEqual((await b.get('/v1/me')).body.projects, [{ name: 'harl', level: 'private' }])
  const said = async (q: string) => JSON.parse((await svc.raw(`/badge/erin/tokens.json${q}`)).text).message
  assert.equal(await said('?range=7d&project=harl'), 'private')
  assert.equal((await b.call('PATCH', '/v1/me', { projects: { Harl: 'public' } })).status, 200)
  // 账号的合计还是私有的，公开的项目单独看得到；看不到活动面，月份这种细的范围不给
  assert.deepEqual([await said('?range=all&project=harl'), await said('?range=all&project=HARL'), await said('?range=2026-09&project=harl')], ['302', '302', 'private'])
  // 空的 project 就是没带，和不带是同一份缓存、同一个答案；写得不合规的名字是另一份，毒不到前面那两个
  assert.deepEqual([await said('?range=90d&project='), await said('?range=90d'), await said('?range=all&project=a%20b'), await said('?range=all&project=harl')], ['private', 'private', 'private', '302'])

  const badge = async () => JSON.parse((await svc.raw('/badge/erin/tokens.json?range=all')).text)
  assert.equal((await badge()).message, 'private')
  assert.equal((await b.call('PATCH', '/v1/me', { visibility: { totals: 'public', activity: 'public' } })).status, 200)
  // 同一份应答五分钟内走边缘缓存，问别的范围才看得到新的可见性。
  // 缓存键是规范化过的：多带一个没用的参数、把默认的时区写出来，都还是原来那一份
  const fresh = JSON.parse((await svc.raw('/badge/erin/tokens.json?range=2026-09')).text)
  assert.deepEqual([fresh.label, fresh.message, fresh.color, fresh.labelColor], ['Harness Tokens', '403', 'f4f4f5', '161618'])
  assert.equal((await badge()).message, 'private')
  assert.equal(JSON.parse((await svc.raw('/badge/ERIN/tokens.json?range=all&tz=0&x=1')).text).message, 'private')

  const card = await svc.raw('/card/erin/heatmap.svg?range=all')
  assert.deepEqual([card.status, card.headers.get('content-type')], [200, 'image/svg+xml; charset=utf-8'])
  assert.ok(card.text.includes('<title>2026-09-19  302</title>'), card.text.slice(0, 300))
  assert.equal((await svc.cli('GET', '/v1/users/erin/summary?range=all')).body.facets.join(), 'totals,activity')

  // 每分钟 60 次的额度数在真的 D1 里。这里的钟是真的，跨过整分钟会重新数一次，所以 125 次里最多放行 120 次
  const statuses: number[] = []
  for (let i = 1; i <= 125; i++) statuses.push((await svc.raw(`/badge/erin/tokens.json?range=${i}d`)).status)
  const passed = statuses.filter(x => x === 200).length
  assert.ok(passed >= 1 && passed <= 120 && statuses.every(x => x === 200 || x === 429), `${passed} of ${statuses.length} passed`)
})

test('workerd：命令行登录、令牌、吊销、删号', async () => {
  const b = svc.browser()
  await b.register('carol')
  const d = (await svc.cli('POST', '/v1/device', { body: { machine_id: 'abc123def456' } })).body
  const poll = () => svc.cli('POST', '/v1/device/token', { body: { device_code: d.device_code } })
  assert.equal((await poll()).body.error, 'authorization_pending')
  assert.equal((await b.get(`/v1/device/grant?code=${d.user_code}`)).body.machine.name, 'machine-abc123')
  assert.equal((await b.post('/v1/device/approve', { user_code: d.user_code, approve: true })).status, 200)
  const t = await poll()
  assert.equal(t.status, 200, JSON.stringify(t.body))
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: t.body.token })).body.user.username, 'carol')
  assert.deepEqual((await b.get('/v1/me')).body.machines.map((m: { connected: boolean }) => m.connected), [true])
  assert.equal((await svc.cli('POST', '/v1/auth/revoke', { bearer: t.body.token })).status, 200)
  assert.equal((await svc.cli('GET', '/v1/me', { bearer: t.body.token })).status, 401)
  assert.equal((await b.call('DELETE', '/v1/me', await b.assertion())).status, 200)
  assert.equal((await b.login()).status, 401)
})
