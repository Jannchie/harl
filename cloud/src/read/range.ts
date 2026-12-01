// 时间范围：`7d` / `30d` / `90d` / `365d`（含今天的最近 N 个本地日）、`all`、`2026-11`（一个月）、`2026-W48`（一个 ISO 周）。
// 服务端只有 UTC 小时桶，"一天"从哪开始由访问者的时区定：tz 是本地时间比 UTC 快多少分钟（东八区 480）。
//
// 范围有粗细两档。细的是任意的 N 天、月、周、任意的时区；粗的只有上面那几个固定的天数和 all，日界按 UTC。
// 看不到"活动"面的人只能问粗的：合计本身不说哪天用了多少，但要是范围的两头能随便挪，两次合计一减就是一天，
// 挪时区再一减就是一个小时——比活动面给的还细。
// 月和周也不在粗的一档里：它们的两头是日历上的整月整周，和"最近 N 天"的两头对不齐，一减也是一天
// （周六问 7d 和本周，差的就是上周日；每月 8 号问 7d 和本月，差的就是 1 号），周和月互相减也一样。

const DAY = 86_400
/** 粗的那一档认的天数 */
const COARSE_DAYS = [7, 30, 90, 365]

export interface Range {
  /** 规范化后的写法，原样回给客户端 */
  key: string
  /** [from, to)，unix 秒。all 的 from 是 0 */
  from: number
  to: number
  /** 同样长度的上一期；all 没有 */
  previous: { from: number, to: number } | null
  /** 本地时间比 UTC 快多少秒 */
  tz: number
}

/** 时区偏移（分钟）夹在 UTC-12 到 UTC+14 之间；不是数就当 UTC */
export function tzSeconds(minutes: string | null): number {
  const n = Number(minutes)
  return Number.isFinite(n) ? Math.max(-720, Math.min(840, Math.trunc(n))) * 60 : 0
}

/** 本地日的序号（自 1970-01-01 起的天数）→ 这一天开始的 unix 秒 */
const dayStart = (day: number, tz: number) => day * DAY - tz
const localDay = (secs: number, tz: number) => Math.floor((secs + tz) / DAY)

/** 本地日期 (年, 月 1–12, 日) 的日序号 */
function dayOf(year: number, month: number, date: number): number {
  return Math.floor(Date.UTC(year, month - 1, date) / 1000 / DAY)
}

/** 看不懂的写法返回 null。`fine` 为假时只收粗的那一档，时区一律当 UTC */
export function parseRange(raw: string | null, tzGiven: number, now: number, fine = true): Range | null {
  const key = raw ?? '30d'
  const tz = fine ? tzGiven : 0
  const nowSecs = Math.floor(now / 1000)
  const today = localDay(nowSecs, tz)
  // 到下一个整点为止：当前这个小时的桶也算进去。时区带半小时的，下一个整点可能已经是本地的明天，那就到今天结束为止
  const upTo = Math.min((Math.floor(nowSecs / 3600) + 1) * 3600, dayStart(today + 1, tz))

  if (key === 'all') return { key, from: 0, to: upTo, previous: null, tz }

  // 不收前导零：同一个范围只有一种写法
  const days = /^([1-9]\d{0,3})d$/.exec(key)
  if (days) {
    const n = Number(days[1])
    if (n > 3660 || (!fine && !COARSE_DAYS.includes(n))) return null
    const first = today - (n - 1)
    const from = dayStart(first, tz)
    return { key, from, to: upTo, previous: { from: from - n * DAY, to: from }, tz }
  }

  // 日历上的月和周只在细的一档里（见文件头）
  if (!fine) return null

  const month = /^(2[01]\d{2})-(\d{2})$/.exec(key)
  if (month) {
    const [y, m] = [Number(month[1]), Number(month[2])]
    if (m < 1 || m > 12) return null
    const [start, end, before] = [dayOf(y, m, 1), dayOf(y, m + 1, 1), dayOf(y, m - 1, 1)]
    return { key, from: dayStart(start, tz), to: dayStart(end, tz), previous: { from: dayStart(before, tz), to: dayStart(start, tz) }, tz }
  }

  const week = /^(2[01]\d{2})-W(\d{2})$/.exec(key)
  if (week) {
    const [y, w] = [Number(week[1]), Number(week[2])]
    if (w < 1 || w > 53) return null
    // ISO 周：第 1 周是含 1 月 4 日的那一周，周一开始。1970-01-01（日序号 0）是周四
    const jan4 = dayOf(y, 1, 4)
    const monday = jan4 - ((jan4 + 3) % 7) + (w - 1) * 7
    // 第 53 周不是每年都有：一周算哪一年看它的周四
    if (new Date((monday + 3) * DAY * 1000).getUTCFullYear() !== y) return null
    return { key, from: dayStart(monday, tz), to: dayStart(monday + 7, tz), previous: { from: dayStart(monday - 7, tz), to: dayStart(monday, tz) }, tz }
  }
  return null
}

/** 日序号 → `YYYY-MM-DD` */
export function dateOf(day: number): string {
  return new Date(day * DAY * 1000).toISOString().slice(0, 10)
}
