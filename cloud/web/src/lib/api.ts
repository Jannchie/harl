// 接口的契约类型和 fetch。服务端的错误体是 `{ error: <代码> }`，这里抛成 ApiError，文案在词典的 errors.* 里。
import { t, te } from '../i18n'

export interface PasskeyInfo {
  id: string
  label: string
  created_at: number
  last_used: number
}

export interface MachineInfo {
  id: string
  name: string
  created_at: number
  last_seen: number
  /** 还有没吊销的令牌 */
  connected: boolean
  /** 用自己的令牌上报过；false 而又有数据，就是别的机器替它报的 */
  self_reported: boolean
  /** 有数据的小时数 */
  hours: number
}

/** 账号名下已经上传的数据的概况。小时是 unix 秒 */
export interface Uploaded {
  hours: number
  first_hour: number | null
  last_hour: number | null
  sessions: number
  turns: number
  /** 输入（含缓存读写）+ 输出 */
  tokens: number
}

export interface Me {
  user: { username: string; created_at: number }
  passkeys: PasskeyInfo[]
  machines: MachineInfo[]
  uploaded: Uploaded
}

/** 注册、登录、恢复之后的应答：Me 加上刚用的那把通行密钥；注册和恢复还带一次性的恢复码 */
export type SignedIn = Me & { credId: string; recovery?: string }

export interface Grant {
  machine: { id: string; name: string }
  known: boolean
  expires_in: number
}

export class ApiError extends Error {
  code: string

  constructor(code: string) {
    super(code)
    this.code = code
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('network')
  }
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError((data as { error?: string } | null)?.error ?? `http_${res.status}`)
  return data as T
}

/** 给人看的错误文案。用户在系统的通行密钥弹窗里点了取消是 NotAllowedError */
export function errorText(e: unknown): string {
  const code = e instanceof ApiError ? e.code : (e as { name?: string } | null)?.name === 'NotAllowedError' ? 'passkey_cancelled' : 'passkey_failed'
  return te(`errors.${code}`) ? t(`errors.${code}`) : t('errors.unknown', { code })
}
