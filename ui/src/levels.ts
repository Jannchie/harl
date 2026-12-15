/**
 * 热力图的分档：0 没有数据，1–4 由弱到强，对应 --groove 和 --heat-1…4。
 * 有数据的按四分位落到 4 档，不用线性：一个峰值会把别的格子都压成最浅的一档。
 * cloud 的日历卡（cloud/src/read/card.ts）在 worker 里画，自己算，规则相同
 */
export function heatLevels(values: number[]): (v: number) => number {
  const some = values.filter((v) => v > 0).sort((a, b) => a - b)
  const at = (q: number) => some[Math.min(some.length - 1, Math.floor(q * some.length))] ?? 0
  const cuts = [at(0.25), at(0.5), at(0.75)]
  return (v) => (v <= 0 ? 0 : cuts.filter((c) => v > c).length + 1)
}
