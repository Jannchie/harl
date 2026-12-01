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

/** demo 账号（没有就建），返回一个新会话的令牌 */
async function demoSession() {
  const now = Date.now()
  let user = await db.userByName('demo')
  if (!user) {
    const id = (await db.createUser({ username: 'demo', webauthn_id: 'de'.repeat(16), recovery_hash: await sha256('DEMO') }, now))!
    // 公钥是假的：这把通行密钥只用来让列表里有东西，登不了
    await db.addPasskey({ id: 'demo-passkey-1', user_id: id, public_key: new Uint8Array(77), counter: 0, transports: ['internal'], label: 'Windows · Chrome' }, now)
    await db.addPasskey({ id: 'demo-passkey-2', user_id: id, public_key: new Uint8Array(77), counter: 0, transports: ['hybrid'], label: 'iOS · Safari' }, now)
    await addMachine(id, '3e56da01c77690e0f996400a6f16db0c', now)
    await addMachine(id, 'a91b04f2c8d34e6f8a7b5c2d1e0f9a8b', now)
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
