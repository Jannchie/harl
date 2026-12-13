// 响应、Cookie、随机令牌和哈希的小工具。不知道业务。

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

/** 错误体统一是 `{ error: <代码> }`；给人看的文案在前端和命令行各自的词典里 */
export function fail(error: string, status = 400): Response {
  return json({ error }, status)
}

/**
 * 限流认的"一个来源"。IPv4 是一个地址；IPv6 是一个 /64——一户宽带拿到的就是一整个 /64，
 * 按单个地址算的话换一个地址就是一个新的额度
 */
export function sourceOf(ip: string | null): string {
  if (!ip) return 'local'
  // IPv4，或者写成 ::ffff:1.2.3.4 的 IPv4
  if (!ip.includes(':') || ip.includes('.')) return ip
  const [head = '', tail = ''] = ip.toLowerCase().split('::')
  const [h, t] = [head ? head.split(':') : [], tail ? tail.split(':') : []]
  const groups = ip.includes('::') ? [...h, ...Array.from({ length: Math.max(0, 8 - h.length - t.length) }, () => '0'), ...t] : h
  return `${groups.slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

export function base64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** 随机令牌：默认 32 字节，base64url */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)))
}

export function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** 从字母表里均匀地取 n 个字符（拒绝采样，不偏向前面的字符） */
export function randomFrom(alphabet: string, n: number): string {
  const limit = 256 - (256 % alphabet.length)
  let out = ''
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      if (b < limit && out.length < n) out += alphabet[b % alphabet.length]
    }
  }
  return out
}

/** 高熵随机串（令牌、恢复码）的指纹：服务端只存它 */
export async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** PKCE 的 S256：verifier 的 sha256，base64url（RFC 7636 §4.2） */
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
}

export function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function readCookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return null
}

/** `Authorization: Bearer …` 里的令牌 */
export function bearer(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')
  return m ? m[1]! : null
}

/** JSON 请求体；不是对象就当空的 */
export async function body(req: Request): Promise<Record<string, unknown>> {
  const v: unknown = await req.json().catch(() => null)
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
