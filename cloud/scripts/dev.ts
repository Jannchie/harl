// 本地开发用的接口服务：Node 里跑同一份 Worker 代码（src/app.ts），D1 换成内存里的 SQLite，每次启动都是空库。
// 不经过 wrangler，所以不用登录 Cloudflare，也不用打包。页面由 vite 起（127.0.0.1:7464），接口代理到这里。
// 根目录 `pnpm dev:cloud` 两个一起起。
//
// 通行密钥在 http://localhost 上可以正常用。只想看登录后的页面时不必真的注册：
//   /__dev/login   建一个 demo 账号（带两台机器和四个月的数据）并登录，跳到概览页
//   /__dev/grant   再造一个待确认的命令行授权，跳到确认页
//   /__dev/authorize  注册一个假的 MCP 客户端，跳到它的授权确认页
// 这两个地址只在这个脚本里有，Worker 里没有。
//
// GitHub 登录接的是一个假的 GitHub：授权页换成 /__dev/github/authorize，直接同意，身份是 Dev-Octocat；
// 带 ?as=<login> 换一个身份（id 跟着登录名变）。

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import type { Env } from '../src/app.ts'
import { handle } from '../src/app.ts'
import { Db } from '../src/db.ts'
import { randomToken, sha256 } from '../src/http.ts'
import { memoryD1 } from '../test/d1.ts'

const PORT = 7465
// 页面的来源是 vite 的地址；和生产一样写死，不跟着代理转过来的 Host 走
const GITHUB_AUTHORIZE = 'https://github.com/login/oauth/authorize'
const fakeGithub = new Map<string, { id: number, login: string }>()

/** 假 GitHub 的接口：授权码换令牌、令牌查用户、吊销令牌 */
async function githubApi(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const url = String(input)
  if (url === 'https://github.com/login/oauth/access_token') {
    const code = new URLSearchParams(String(init.body)).get('code') ?? ''
    const who = fakeGithub.get(code)
    fakeGithub.delete(code)
    if (!who) return Response.json({ error: 'bad_verification_code' })
    fakeGithub.set(`token-${code}`, who)
    return Response.json({ access_token: `token-${code}` })
  }
  if (url === 'https://api.github.com/user') {
    const who = fakeGithub.get(new Headers(init.headers).get('authorization')?.slice(7) ?? '')
    return who ? Response.json(who) : Response.json({ message: 'Bad credentials' }, { status: 401 })
  }
  return new Response(null, { status: 204 })
}

const env: Env = { DB: memoryD1(), ORIGIN: 'http://localhost:7464', GITHUB_CLIENT_ID: 'dev', GITHUB_CLIENT_SECRET: 'dev', OUTBOUND: githubApi as typeof fetch }
const db = new Db(env.DB)

/** 走一遍设备授权，给账号挂一台机器 */
async function addMachine(userId: number, id: string, now: number) {
  const device = await sha256(randomToken())
  await db.putGrant({ device_hash: device, user_code: `DEV-${id.slice(0, 4)}`, machine_id: id, machine_name: `machine-${id.slice(0, 6)}`, expires_at: now + 60_000 })
  await db.decideGrant(`DEV-${id.slice(0, 4)}`, userId, true, now)
  await db.redeemGrant(device, await sha256(randomToken()), now)
}

/**
 * 给 demo 账号造四个月的数据：工作日白天多、周末少，三家 harness 各用各的模型，用量一路往上走。
 * 第一台机器自己报的，另有一台没登录过、由它替报的。数是按日期算出来的，每次启动都一样
 */
async function demoUsage(userId: number, now: number) {
  const [self, other] = ['3e56da01c77690e0f996400a6f16db0c', 'bb00cc11dd22ee33ff44aa5566778899']
  const mix = [
    { provider: 'claude-code', model: 'claude-opus-5', share: 0.55 },
    { provider: 'claude-code', model: 'claude-haiku-4-5-20251001', share: 0.05 },
    { provider: 'codex', model: 'gpt-5.5', share: 0.28 },
    { provider: 'dsh', model: 'deepseek-v4-pro', share: 0.1 },
    { provider: 'pfh', model: 'in-house-model', share: 0.02 },
  ]
  const usage = []
  const activity = []
  // 按项目的行：一个小时整个算给一个项目，约两成的小时不属于任何点了名的项目
  const projectUsage = []
  const projectActivity = []
  const thisHour = Math.floor(now / 3_600_000) * 3600
  for (let i = 0; i < 120 * 24; i++) {
    const hour = thisHour - i * 3600
    const date = new Date(hour * 1000)
    // 东九区的钟点和星期
    const local = (date.getUTCHours() + 9) % 24
    const weekday = new Date((hour + 9 * 3600) * 1000).getUTCDay()
    const working = local >= 9 && local <= 22 && (weekday !== 0 && weekday !== 6 ? true : local >= 14 && local <= 18)
    // 伪随机：同一个小时每次都是同一个数
    const noise = ((hour / 3600) * 2_654_435_761) % 1000 / 1000
    if (!working || noise < 0.35) continue
    const growth = 1 + (120 * 24 - i) / (120 * 24)
    const load = Math.round((0.4 + noise) * growth * 2_400_000)
    const machine = noise > 0.9 ? other : self
    const which = noise * 13 % 1
    const project = which < 0.45 ? 'harl' : which < 0.7 ? 'audoria' : which < 0.8 ? 'client-app' : null
    const providers = new Set<string>()
    for (const m of mix) {
      if (noise * 7 % 1 > m.share * 3 && m.share < 0.2) continue
      providers.add(m.provider)
      const n = Math.round(load * m.share)
      const row = { machine, hour, provider: m.provider, model: m.model, steps: 8, input: Math.round(n * 0.01), output: Math.round(n * 0.03), cache_read: Math.round(n * 0.9), cache_write: Math.round(n * 0.06), cache_write_1h: 0, reasoning: 0, model_ms: 180_000 }
      usage.push(row)
      if (project) projectUsage.push({ ...row, project })
    }
    for (const provider of providers) {
      const row = { machine, hour, provider, sessions_started: noise > 0.7 ? 1 : 0, turns: 1 + Math.round(noise * 5), tool_calls: 20, tool_failures: 1, wall_ms: Math.round(1_200_000 + noise * 1_800_000), lines_added: Math.round(noise * 160), lines_removed: Math.round(noise * noise * 70), chars_added: Math.round(noise * 160 * 42), chars_removed: Math.round(noise * noise * 70 * 38) }
      activity.push(row)
      if (project) projectActivity.push({ ...row, project })
    }
  }
  // 一次整桶覆盖最多 500 个桶
  const keys = [...new Set(activity.map(a => `${a.machine}|${a.hour}`))]
  for (let i = 0; i < keys.length; i += 400) {
    const batch = new Set(keys.slice(i, i + 400))
    const inBatch = <T extends { machine: string, hour: number }>(rows: T[]) => rows.filter(r => batch.has(`${r.machine}|${r.hour}`))
    const buckets = [...batch].map((k) => {
      const [machine, hour] = k.split('|')
      return { machine: machine!, hour: Number(hour) }
    })
    await db.putBuckets(userId, self, 17, [self, other], buckets, inBatch(usage), inBatch(activity), { usage: inBatch(projectUsage), activity: inBatch(projectActivity) }, now)
  }
  // 合计和活动公开，模型凭链接，harness 私有：三种级别在页面上都看得到
  await db.setVisibility(userId, JSON.stringify({ totals: 'public', activity: 'public', models: 'link' }))
  // 项目也是三种级别各一个
  await db.setProjectLevel(userId, 'harl', 'public')
  await db.setProjectLevel(userId, 'audoria', 'link')
}

/** demo 账号（没有就建），返回一个新会话的令牌 */
async function demoSession() {
  const now = Date.now()
  let user = await db.userByName('demo')
  if (!user) {
    // 公钥是假的：这两把通行密钥只用来让列表里有东西，登不了
    const fake = (id: string, transport: string, label: string) => ({ id, public_key: new Uint8Array(77), counter: 0, transports: [transport], label })
    const id = (await db.register(
      { username: 'demo', webauthn_id: 'de'.repeat(16), recovery_hash: await sha256('DEMO') },
      fake('demo-passkey-1', 'internal', 'Windows · Chrome'),
      now,
    ))!
    await db.addPasskey(id, fake('demo-passkey-2', 'hybrid', 'iOS · Safari'), now)
    await addMachine(id, '3e56da01c77690e0f996400a6f16db0c', now)
    await addMachine(id, 'a91b04f2c8d34e6f8a7b5c2d1e0f9a8b', now)
    await demoUsage(id, now)
    user = (await db.userById(id))!
  }
  const token = randomToken()
  await db.putSession(await sha256(token), user.id, now + 86_400_000)
  return token
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`)
  try {
    if (url.pathname === '/__dev/login') {
      res.writeHead(302, { 'set-cookie': `harl=${await demoSession()}; Path=/; HttpOnly; SameSite=Lax`, 'location': url.searchParams.get('to') ?? '/' }).end()
      return
    }
    if (url.pathname === '/__dev/grant') {
      const r = await handle(new Request(new URL('/v1/device', url), { method: 'POST', body: JSON.stringify({ machine_id: 'f00dfeed12345678' }) }), env)
      const { user_code } = (await r.json()) as { user_code: string }
      res.writeHead(302, { location: `/__dev/login?to=${encodeURIComponent(`/device?code=${user_code}`)}` }).end()
      return
    }
    if (url.pathname === '/__dev/authorize') {
      const r = await handle(new Request(new URL('/oauth/register', url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) }), env)
      const { client_id } = (await r.json()) as { client_id: string }
      const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 'dev', scope: 'read write' })
      res.writeHead(302, { location: `/__dev/login?to=${encodeURIComponent(`/authorize?${q}`)}` }).end()
      return
    }
    if (url.pathname === '/__dev/github/authorize') {
      const login = url.searchParams.get('as') ?? 'Dev-Octocat'
      const id = [...login.toLowerCase()].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 1e9, 7)
      const code = randomToken(8)
      fakeGithub.set(code, { id, login })
      const back = new URL(url.searchParams.get('redirect_uri')!)
      back.searchParams.set('code', code)
      back.searchParams.set('state', url.searchParams.get('state') ?? '')
      res.writeHead(302, { location: back.pathname + back.search }).end()
      return
    }
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const r = await handle(new Request(url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env)
    // 去 GitHub 授权页的地址换成假的那个（跳转和绑定接口的应答里都有）
    const fake = (v: string) => v.replaceAll(GITHUB_AUTHORIZE, `${env.ORIGIN}/__dev/github/authorize`)
    const out: Record<string, string | string[]> = Object.fromEntries([...r.headers].filter(([k]) => k !== 'set-cookie').map(([k, v]) => [k, k === 'location' ? fake(v) : v]))
    const cookies = r.headers.getSetCookie()
    if (cookies.length) out['set-cookie'] = cookies
    const text = (r.headers.get('content-type') ?? '').includes('json') ? fake(await r.text()) : null
    if (text != null) delete out['content-length']
    res.writeHead(r.status, out).end(text ?? Buffer.from(await r.arrayBuffer()))
  }
  catch (e) {
    console.error(e)
    res.writeHead(500).end()
  }
}).listen(PORT, '127.0.0.1', () => console.log(`harl cloud api (dev, in-memory)  http://127.0.0.1:${PORT}`))
