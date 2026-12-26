// AI 用词的计数：后端给的是「天 × 模型」的格子，这里折成曲线要的时段和各模型的频率
import type { Phrases } from '../api'
import { bucketOf, dateRange } from './summaryModel'

/** 和后端 prose.rs 的 MAX_PHRASES 一致，也是分类色的个数 */
export const MAX_PHRASES = 8

export interface Tally {
  messages: number
  counts: number[]
}

/** 每千条消息里出现几次；没有消息就没有频率 */
export const rateOf = (t: Tally, i: number): number | null => (t.messages > 0 ? ((t.counts[i] ?? 0) / t.messages) * 1000 : null)

const add = (into: Tally, from: Tally) => {
  into.messages += from.messages
  from.counts.forEach((n, i) => (into.counts[i] = (into.counts[i] ?? 0) + n))
}

const empty = (p: Phrases): Tally => ({ messages: 0, counts: p.phrases.map(() => 0) })

export function totalOf(p: Phrases): Tally {
  const out = empty(p)
  for (const c of p.cells) add(out, c)
  return out
}

export interface Period extends Tally {
  /** 周是那周的周一，月是 YYYY-MM */
  key: string
}

/** 从第一次说话到最后一次，中间没说话的时段也占位 */
export function periodsOf(p: Phrases, gran: 'week' | 'month'): Period[] {
  const first = p.cells[0]?.date
  const last = p.cells[p.cells.length - 1]?.date
  if (!first || !last) return []
  const out = new Map<string, Period>()
  for (const d of dateRange(first, last)) {
    const key = bucketOf(d, gran)
    if (!out.has(key)) out.set(key, { key, ...empty(p) })
  }
  for (const c of p.cells) add(out.get(bucketOf(c.date, gran))!, c)
  return [...out.values()]
}

export interface ModelRow extends Tally {
  model: string
}

/** 说得最多的模型在前 */
export function modelsOf(p: Phrases): ModelRow[] {
  const out = new Map<string, ModelRow>()
  for (const c of p.cells) {
    let row = out.get(c.model)
    if (!row) out.set(c.model, (row = { model: c.model, ...empty(p) }))
    add(row, c)
  }
  return [...out.values()].sort((a, b) => b.messages - a.messages)
}

/** 频率：小的留小数，免得都写成 0 */
export function fmtRate(v: number | null): string {
  if (v == null) return '–'
  if (v > 0 && v < 0.05) return '<0.1'
  return v < 10 ? String(+v.toFixed(1)) : String(Math.round(v))
}
