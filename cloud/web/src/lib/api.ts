// 接口的契约类型和 fetch。服务端的错误体是 `{ error: <代码> }`，这里抛成 ApiError，文案在词典的 errors.* 里。
// 类型和 cloud/src 里的应答形状一一对应（那边是权威）。
import { t, te } from '../i18n'

export const FACETS = ['totals', 'models', 'providers', 'activity'] as const
export type Facet = (typeof FACETS)[number]
export const LEVELS = ['private', 'link', 'public'] as const
export type Level = (typeof LEVELS)[number]
export type Visibility = Record<Facet, Level>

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
  tokens: number
}

export interface Me {
  /** has_recovery：只用 GitHub 注册、还没加过通行密钥的账号没有恢复码 */
  user: { username: string; created_at: number; has_recovery: boolean }
  visibility: Visibility
  /** "凭链接"用的只读 key；没生成过是 null */
  read_key: string | null
  /** 绑定的 GitHub；shown：公开主页上显示 */
  github: { login: string; shown: boolean } | null
  /** 上传过的项目，每个一个级别 */
  projects: { name: string; level: Level }[]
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

/** MCP 客户端的授权请求，确认页显示用。scope 是它要的范围 */
export type Scope = 'read' | 'write'
export interface OAuthRequest {
  /** 客户端自报的名字和主页 */
  client: { name: string; uri: string }
  /** 令牌会交给谁：回调地址的主机 */
  redirect_host: string
  scope: Scope[]
  /** 这个账号之前允许过它 */
  known: boolean
}

/** 授权过的应用（MCP 客户端） */
export interface AppInfo {
  id: number
  name: string
  uri: string
  redirect_host: string
  scope: Scope[]
  created_at: number
  last_used: number
}

export interface Totals {
  total_tokens: number
  /** 等价费用（美元），不是账单 */
  cost_usd: number
  /** 价格目录里没有的模型的 tokens：没算进 cost_usd */
  unpriced_tokens: number
  sessions: number
  turns: number
  wall_ms: number
  active_days: number
  previous: { total_tokens: number; cost_usd: number; sessions: number; wall_ms: number } | null
}

export interface ModelRow {
  model: string
  label: string
  total_tokens: number
  cost_usd: number
  unpriced: boolean
}

export interface ProviderRow {
  provider: string
  total_tokens: number
  cost_usd: number
  sessions: number
}

export interface DayRow {
  /** 本地日期 YYYY-MM-DD */
  date: string
  total_tokens: number
  cost_usd: number
  sessions: number
  turns: number
}

export interface HeatCell {
  /** 0 = 周一 */
  weekday: number
  hour: number
  turns: number
}

/** 一个账号在一段时间里的汇总，已经按访问者看得到的面裁剪过：没有的面就是 undefined */
export interface Summary {
  /** github：绑定且公开显示的 GitHub 登录名 */
  user: { username: string; github: string | null }
  /** 看的人就是本人 */
  own: boolean
  /** from / to 是 unix 秒；tz 是本地时间比 UTC 快多少分钟 */
  range: { key: string; from: number; to: number; tz: number }
  facets: Facet[]
  /** 只算了这一个项目；null 是整个账号（或者这个项目对访问者不可见） */
  project: string | null
  /** 访问者能单独打开的项目 */
  projects: string[]
  totals?: Totals
  models?: ModelRow[]
  providers?: ProviderRow[]
  activity?: { daily: DayRow[]; heatmap: HeatCell[] }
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
      // 不用浏览器的缓存：公开的汇总能缓存五分钟，登录前后问的是同一个地址，用了缓存就会把访客的那份当成自己的
      cache: 'no-store',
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
