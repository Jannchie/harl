// 日历热力图的深浅：一天的数值落在渐变的哪个位置（0 最浅，1 最深；没有数据的不画在渐变上）。
// 本地日历（web）和云端的日历卡片（cloud/src/read/card.ts）用同一份。两种都是连续的，不分档：用量的分布拖着很长的尾巴，分成几档时最忙的四分之一（十几小时到几百小时）会全是一个颜色。

/** quantile：按在所有日子里的排名；value：按数值大小 */
export const HEAT_SCALES = ['quantile', 'value'] as const
export type HeatScale = (typeof HEAT_SCALES)[number]

/** 给出全部数值，返回「某个数值 → 0–1」。只对大于 0 的数值有意义 */
export function heatScale(kind: HeatScale, values: number[]): (v: number) => number {
  const some = values.filter((v) => v > 0).sort((a, b) => a - b)
  const max = some.at(-1) ?? 0
  if (kind === 'value') {
    // 开平方：线性的话一个峰值会把别的日子都压到最浅的一头；不截断，峰值之间也分得出高低
    return (v) => (max > 0 ? Math.sqrt(v / max) : 0)
  }
  // 相同的数值同一个颜色：取第一次出现的名次
  const rank = new Map<number, number>()
  some.forEach((v, i) => {
    if (!rank.has(v)) rank.set(v, i)
  })
  // 只有一种数值时没有高低可比，给最深
  const last = rank.get(max) ?? 0
  return (v) => (last > 0 ? (rank.get(v) ?? 0) / last : 1)
}
