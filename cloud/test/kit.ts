// 测试夹具：一个内存里的服务，加上"浏览器"（带 Cookie 和 Origin）和"命令行"（不带）两种调用方式。

import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server'
import type { Env } from '../src/app.ts'
import { handle } from '../src/app.ts'
import { Authenticator } from './authenticator.ts'
import { memoryD1 } from './d1.ts'

export const ORIGIN = 'https://harl.test'

export interface Reply {
  status: number
  body: any
}

interface CallOptions {
  body?: unknown
  bearer?: string
  /** 浏览器发的 Origin；null 表示不带（命令行、脚本） */
  origin?: string | null
  /** 请求从哪个地址来（cf-connecting-ip） */
  ip?: string
}

/** 把请求送进服务：默认直接调 app.ts 的 handle；workerd 的冒烟测试换成 miniflare 的 dispatchFetch */
export type Dispatch = (url: string, init: { method: string, headers: Headers, body?: string }) => Promise<{ status: number, headers: { get: (k: string) => string | null, getSetCookie?: () => string[] }, json: () => Promise<unknown>, text: () => Promise<string> }>

export class Service {
  env: Env = { DB: memoryD1() }
  /** 测试里的"现在"，要过期就往前拨（只对默认的 dispatch 有效） */
  now = Date.UTC(2026, 11, 1)
  dispatch: Dispatch = (url, init) => handle(new Request(url, init), this.env, this.now)

  advance(ms: number) {
    this.now += ms
  }

  async call(method: string, path: string, cookie: string | null, o: CallOptions = {}): Promise<Reply & { cookie: string | null, cookies: string[] }> {
    const headers = new Headers()
    if (o.body !== undefined) headers.set('content-type', 'application/json')
    if (cookie) headers.set('cookie', cookie)
    if (o.bearer) headers.set('authorization', `Bearer ${o.bearer}`)
    if (o.origin) headers.set('origin', o.origin)
    if (o.ip) headers.set('cf-connecting-ip', o.ip)
    const res = await this.dispatch(ORIGIN + path, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) })
    const cookies = setCookies(res.headers)
    return { status: res.status, body: await res.json(), cookie: cookies[0] ?? null, cookies }
  }

  /** 一个 GET 的原样应答（徽章的跳转、卡片的 SVG 不是 JSON） */
  async raw(path: string, cookie: string | null = null) {
    const headers = new Headers()
    if (cookie) headers.set('cookie', cookie)
    const res = await this.dispatch(ORIGIN + path, { method: 'GET', headers })
    return { status: res.status, headers: res.headers, text: await res.text(), cookies: setCookies(res.headers) }
  }

  /** 不带 Cookie、不带 Origin：命令行 */
  cli(method: string, path: string, o: CallOptions = {}) {
    return this.call(method, path, null, o)
  }

  browser() {
    return new Browser(this)
  }

  /** 让一台机器登录到这个浏览器的账号下（设备授权走一遍），返回机器令牌 */
  async machineToken(b: Browser, machine: string): Promise<string> {
    const d = (await this.cli('POST', '/v1/device', { body: { machine_id: machine } })).body
    await b.post('/v1/device/approve', { user_code: d.user_code, approve: true })
    return (await this.cli('POST', '/v1/device/token', { body: { device_code: d.device_code } })).body.token
  }
}

/** 应答种下的 Cookie，每个一条 `name=value`（清掉的是 `name=`） */
function setCookies(headers: { get: (k: string) => string | null, getSetCookie?: () => string[] }): string[] {
  const all = headers.getSetCookie?.() ?? (headers.get('set-cookie') ? [headers.get('set-cookie')!] : [])
  return all.map(v => v.split(';')[0]!)
}

/** 一个浏览器：记着 Cookie，带着本站的 Origin，有自己的认证器 */
export class Browser {
  svc: Service
  jar = new Map<string, string>()
  passkeys = new Authenticator(ORIGIN)

  constructor(svc: Service) {
    this.svc = svc
  }

  /** 要带上的 Cookie 头；一个都没有是 null */
  get cookie(): string | null {
    return this.jar.size ? [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ') : null
  }

  /** 记下应答种的 Cookie；Max-Age=0 的是清掉 */
  keep(cookies: string[]) {
    for (const c of cookies) {
      const i = c.indexOf('=')
      const [k, v] = [c.slice(0, i), c.slice(i + 1)]
      if (v) this.jar.set(k, v)
      else this.jar.delete(k)
    }
  }

  async call(method: string, path: string, body?: unknown): Promise<Reply> {
    const r = await this.svc.call(method, path, this.cookie, { body, origin: ORIGIN })
    this.keep(r.cookies)
    return r
  }

  /** 顶层导航（地址栏、跳转）：GET，不带 Origin，不跟随跳转。返回状态和 location */
  async visit(url: string) {
    const r = await this.svc.raw(url.startsWith(ORIGIN) ? url.slice(ORIGIN.length) : url, this.cookie)
    this.keep(r.cookies)
    return { status: r.status, location: r.headers.get('location') }
  }

  get = (path: string) => this.call('GET', path)
  post = (path: string, body: unknown = {}) => this.call('POST', path, body)

  async register(username: string): Promise<Reply> {
    const o = await this.post('/v1/auth/passkey/register/options', { username })
    if (o.status !== 200) return o
    const response = await this.passkeys.create(o.body.options as PublicKeyCredentialCreationOptionsJSON)
    return this.post('/v1/auth/passkey/register/verify', { flowId: o.body.flowId, response, label: 'test' })
  }

  /** 一次通行密钥断言：登录，以及加、删通行密钥和删号前的确认都用它 */
  async assertion() {
    const o = await this.post('/v1/auth/passkey/login/options')
    const response = await this.passkeys.get(o.body.options as PublicKeyCredentialRequestOptionsJSON)
    return { flowId: o.body.flowId as string, response }
  }

  async login(): Promise<Reply> {
    return this.post('/v1/auth/passkey/login/verify', await this.assertion())
  }
}
