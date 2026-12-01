// 徽章：shields.io 的 endpoint 格式（一个标签、一个值）。云服务只出这份 JSON，图由 shields.jannchie.com 画。
// 看不到的指标回灰色的 private，不回 404：README 里不该出现一张破图。

import type { Lang } from './card.ts'
import { compact, duration, usd } from './format.ts'
import type { Summary } from './summary.ts'
import type { Facet } from './visibility.ts'

export const METRICS = ['tokens', 'cost', 'sessions', 'hours', 'model'] as const
export type Metric = (typeof METRICS)[number]

/** 每个指标属于哪个面：那个面看不到，这个徽章就是 private */
export const METRIC_FACET: Record<Metric, Facet> = { tokens: 'totals', cost: 'totals', sessions: 'totals', hours: 'totals', model: 'models' }

/** 左边的标签，外加两个不是数字的值：看不到（private）、没有模型（none）。数字不分语言 */
const WORDS: Record<Lang, Record<Metric | 'private' | 'none', string>> = {
  'en': { tokens: 'Harness Tokens', cost: 'Harness Cost', sessions: 'Harness Sessions', hours: 'Harness Time', model: 'Top Model', private: 'private', none: 'none' },
  'zh-CN': { tokens: 'Harness Tokens', cost: 'Harness 费用', sessions: 'Harness 会话', hours: 'Harness 时长', model: '常用模型', private: '未公开', none: '无' },
  'ja': { tokens: 'Harness トークン', cost: 'Harness 費用', sessions: 'Harness セッション', hours: 'Harness 時間', model: 'トップモデル', private: '非公開', none: 'なし' },
}

/** 默认的配色：黑底的标签、白底的值。想要别的颜色，在图的地址上加 `color` / `labelColor` */
const INK = '161618'
const PAPER = 'f4f4f5'

export interface Badge {
  schemaVersion: 1
  label: string
  message: string
  color: string
  labelColor: string
  cacheSeconds: number
}

/** summary 是已经按访问者裁剪过的；null 表示没有这个用户 */
export function badge(metric: Metric, summary: Summary | null, lang: Lang = 'en'): Badge {
  const w = WORDS[lang]
  const base = { schemaVersion: 1 as const, label: w[metric], labelColor: INK, cacheSeconds: 300 }
  const hidden = { ...base, message: w.private, color: 'lightgrey' }
  if (!summary) return hidden
  if (metric === 'model') {
    if (!summary.models) return hidden
    return { ...base, message: summary.models[0]?.label ?? w.none, color: PAPER }
  }
  const t = summary.totals
  if (!t) return hidden
  const message = { tokens: compact(t.total_tokens), cost: usd(t.cost_usd), sessions: compact(t.sessions), hours: duration(t.wall_ms) }[metric]
  return { ...base, message, color: PAPER }
}
