// 徽章：shields.io 的 endpoint 格式（一个标签、一个值）。云服务只出这份 JSON，图由 shields.jannchie.com 画。
// 看不到的指标回灰色的 private，不回 404：README 里不该出现一张破图。

import { compact, duration, usd } from './format.ts'
import type { Summary } from './summary.ts'
import type { Facet } from './visibility.ts'

export const METRICS = ['tokens', 'cost', 'sessions', 'hours', 'model'] as const
export type Metric = (typeof METRICS)[number]

/** 每个指标属于哪个面：那个面看不到，这个徽章就是 private */
export const METRIC_FACET: Record<Metric, Facet> = { tokens: 'totals', cost: 'totals', sessions: 'totals', hours: 'totals', model: 'models' }

const LABEL: Record<Metric, string> = { tokens: 'harl tokens', cost: 'harl spend', sessions: 'harl sessions', hours: 'agent hours', model: 'top model' }

export interface Badge {
  schemaVersion: 1
  label: string
  message: string
  color: string
  cacheSeconds: number
}

/** summary 是已经按访问者裁剪过的；null 表示没有这个用户 */
export function badge(metric: Metric, summary: Summary | null): Badge {
  const base = { schemaVersion: 1 as const, label: LABEL[metric], cacheSeconds: 300 }
  const hidden = { ...base, message: 'private', color: 'lightgrey' }
  if (!summary) return hidden
  if (metric === 'model') {
    if (!summary.models) return hidden
    return { ...base, message: summary.models[0]?.label ?? 'none', color: 'blue' }
  }
  const t = summary.totals
  if (!t) return hidden
  const message = { tokens: compact(t.total_tokens), cost: usd(t.cost_usd), sessions: compact(t.sessions), hours: duration(t.wall_ms) }[metric]
  return { ...base, message, color: 'blue' }
}
