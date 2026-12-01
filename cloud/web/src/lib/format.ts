// 页面上的数字和日期怎么写，跟着界面语言走。会变的数字都配 tabular-nums（.num），这里只管文字。
import { computed } from 'vue'
import { locale, t } from '../i18n'

const compactFormat = computed(() => new Intl.NumberFormat(locale.value, { notation: 'compact', maximumFractionDigits: 1 }))
const plainFormat = computed(() => new Intl.NumberFormat(locale.value))
const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeZone: 'UTC' }))
const shortDateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric', timeZone: 'UTC' }))

/** 1234567 → 1.2M / 123万 */
export const compact = (n: number) => compactFormat.value.format(n)
export const plain = (n: number) => plainFormat.value.format(n)

/** 美元：小额两位小数，大额取整或缩写 */
export function usd(n: number): string {
  const digits = n < 100 ? 2 : 0
  const big = n >= 10_000
  return new Intl.NumberFormat(locale.value, {
    style: 'currency',
    currency: 'USD',
    notation: big ? 'compact' : 'standard',
    minimumFractionDigits: big ? 0 : digits,
    maximumFractionDigits: big ? 1 : digits,
  }).format(n)
}

/** 时长：数字和单位分开给，单位在界面上用小一号的字 */
export function duration(ms: number): { value: string; unit: string } {
  const minutes = ms / 60_000
  if (minutes < 60) return { value: plain(Math.round(minutes)), unit: t('stats.minutesUnit') }
  const hours = minutes / 60
  return { value: hours < 100 ? hours.toFixed(1) : plain(Math.round(hours)), unit: t('stats.hoursUnit') }
}

/** 时间戳（毫秒）→ 日期，按浏览器的时区 */
export const dateOf = (ms: number) => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }).format(ms)

/** `YYYY-MM-DD`（已经是本地日期）→ 给人看的写法。按 UTC 解析再按 UTC 格式化，不让时区再挪一次 */
export const localDate = (ymd: string) => dateFormat.value.format(Date.parse(`${ymd}T00:00:00Z`))
export const shortDate = (ymd: string) => shortDateFormat.value.format(Date.parse(`${ymd}T00:00:00Z`))

/** 较上一期的变化：+12% / −8%；上一期是 0 就没有可比的 */
export function delta(now: number, before: number): string | null {
  if (before <= 0) return null
  const change = (now - before) / before
  const pct = Math.abs(change) < 0.1 ? (Math.abs(change) * 100).toFixed(1) : String(Math.round(Math.abs(change) * 100))
  return `${change >= 0 ? '+' : '−'}${pct}%`
}
