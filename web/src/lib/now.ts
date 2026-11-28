// 会往前走的「此刻」：「进行中」「几分钟前」这类按时间算的东西靠它隔一会儿重算一次
import { onUnmounted, ref, type Ref } from 'vue'

/** 这个时刻所在的本地日历日的零点 */
export function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 离今天多远，按本地日历日分的四档；顺序就是从近到远 */
export const RECENCY = ['today', 'yesterday', 'week', 'earlier'] as const
export type Recency = (typeof RECENCY)[number]

/** `ms` 落在哪一档：今天、昨天、一周内（前 2–6 天）、更早。`today` 是今天的零点（startOfDay）；
 * 比今天还晚的（机器之间时钟有偏差）算今天。按日历日数而不是 24 小时的倍数，夏令时换档那天也不会错位 */
export function recencyOf(ms: number, today: number): Recency {
  const days = Math.round((today - startOfDay(ms)) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  return days < 7 ? 'week' : 'earlier'
}

/** 每 intervalMs 毫秒换一次的 Date.now()；组件卸载时停掉 */
export function useNow(intervalMs: number): Readonly<Ref<number>> {
  const now = ref(Date.now())
  const timer = setInterval(() => (now.value = Date.now()), intervalMs)
  onUnmounted(() => clearInterval(timer))
  return now
}
