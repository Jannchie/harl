// 本地开发用的接口服务：Node 里跑同一份 Worker 代码（src/app.ts），D1 换成内存里的 SQLite，每次启动都是空库。
// 不经过 wrangler，所以不用登录 Cloudflare，也不用打包。页面由 vite 起（127.0.0.1:7464），接口代理到这里。
// 根目录 `pnpm dev:cloud` 两个一起起。
//
// 通行密钥在 http://localhost 上可以正常用。只想看登录后的页面时不必真的注册：
//   /__dev/login   建一个 demo 账号（带一台机器）并登录，跳到设置页
//   /__dev/grant   再造一个待确认的命令行授权，跳到确认页
// 这两个地址只在这个脚本里有，Worker 里没有。

import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import type { Env } from '../src/app.ts'
import { handle } from '../src/app.ts'
import { Db } from '../src/db.ts'
import { randomToken, sha256 } from '../src/http.ts'
import { memoryD1 } from '../test/d1.ts'

const PORT = 7465
// 页面的来源是 vite 的地址；和生产一样写死，不跟着代理转过来的 Host 走
const env: Env = { DB: memoryD1(), ORIGIN: 'http://localhost:7464' }
const db = new Db(env.DB)

/** 走一遍设备授权，给账号挂一台机器 */
async function addMachine(userId: number, id: string, now: number) {
  const device = await sha256(randomToken())
  await db.putGrant({ device_hash: device, user_code: `DEV-${id.slice(0, 4)}`, machine_id: id, machine_name: `machine-${id.slice(0, 6)}`, expires_at: now + 60_000 })
  await db.decideGrant(`DEV-${id.slice(0, 4)}`, userId, true, now)
  await db.redeemGrant(device, await sha256(randomToken()), now)
}

/** 给 demo 账号造两周的数据：第一台机器自己报的，另有一台没登录过、由它替报的 */
async function demoUsage(userId: number, now: number) {
  const [self, other] = ['3e56da01c77690e0f996400a6f16db0c', 'bb00cc11dd22ee33ff44aa5566778899']
  const usage = []
  const activity = []
  for (let i = 0; i < 14 * 24; i += 3) {
    const hour = Math.floor(now / 3_600_000) * 3600 - i * 3600
    for (const machine of i % 4 ? [self] : [self, other]) {
      usage.push({ machine, hour, provider: 'claude-code', model: 'claude-opus-5', steps: 12, input: 4_000, output: 9_000, cache_read: 900_000, cache_write: 60_000, cache_write_1h: 0, reasoning: 0, model_ms: 180_000 })
      activity.push({ machine, hour, provider: 'claude-code', sessions_started: i % 2, turns: 3, tool_calls: 20, tool_failures: 1, wall_ms: 600_000 })
    }
  }
  const buckets = activity.map(a => ({ machine: a.machine, hour: a.hour }))
  await db.putBuckets(userId, self, 16, [self, other], buckets, usage, activity, now)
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
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) if (v != null) headers.set(k, Array.isArray(v) ? v.join(', ') : v)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const r = await handle(new Request(url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }), env)
    res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()))
  }
  catch (e) {
    console.error(e)
    res.writeHead(500).end()
  }
}).listen(PORT, '127.0.0.1', () => console.log(`harl cloud api (dev, in-memory)  http://127.0.0.1:${PORT}`))
