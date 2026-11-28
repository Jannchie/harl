// 把抓到的错误变成给人看的一句话。界面上显示错误都走这里
import { ApiError } from '../api'
import { t } from '../i18n'

export function describe(e: unknown): string {
  // 没拿到响应：浏览器给的原因（Failed to fetch……）前面说清是连不上后端
  if (e instanceof ApiError && e.status === 0) return t('common.api.network', { message: e.message })
  return e instanceof Error ? e.message : String(e)
}
