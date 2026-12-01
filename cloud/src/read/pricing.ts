// 等价费用：把 (模型, tokens, 哪一天) 按各家一方 API 价折成美元。不是账单。
// 和本地 web 用的是同一个库（llm-pricing），所以两边的口径一致。
//
// 价格从哪来：库内置一份快照，再加上数据库里的 prices 表盖在上面。那张表是 scripts/prices.ts 从在线目录
// 取出来的、数据里出现过的模型的价格（CI 每天跑）。Worker 自己不去拉在线目录：它有几 MB，
// 每个实例下载、解析一遍太贵；只靠快照又认不出快照之后才出的模型。
// 两处都没有的模型算"未定价"，费用记 0，tokens 另外报出来。

import type { PriceSchedule } from 'llm-pricing'
import { PricingCatalog } from 'llm-pricing'
import type { Db } from '../db.ts'

export interface Tokens {
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_write_1h: number
  reasoning: number
}

/** 总 tokens：新输入 + 缓存读写 + 输出。reasoning 是 output 的一部分，不另加 */
export function totalTokens(t: Tokens): number {
  return t.input + t.cache_read + t.cache_write + t.output
}

export interface Prices {
  /**
   * 一组 tokens 在 [from, to)（unix 秒）这段时间里的等价费用；unpriced：没有这个模型的价格。
   * harl 的 tokens 是 Anthropic 的形状：input 是新输入，缓存读写在旁边
   */
  price: (model: string, t: Tokens, from: number, to: number) => { cost: number, unpriced: boolean }
  /** 模型给人看的名字（如 Claude Opus 4.5）；没有价格的用原 id */
  label: (model: string) => string
}

function build(overrides: Record<string, PriceSchedule>): Prices {
  // sources: []：完全离线，只用快照和 overrides。存进库再读出来的价格表里"自古以来"的起点成了 0，库会提示一句，不用听
  const catalog = new PricingCatalog({ sources: [], overrides, onWarn: () => {} })
  return {
    price: (model, t, from, to) => {
      const e = catalog.estimate({
        model,
        inputTokens: t.input,
        inputIncludesCache: false,
        cachedInputTokens: 0,
        cacheReadInputTokens: t.cache_read,
        cacheCreationInputTokens: t.cache_write,
        // 1 小时 TTL 的缓存写按 2× 输入价，其余按目录里的（5 分钟）缓存写价
        cacheCreation1hInputTokens: t.cache_write_1h,
        outputTokens: t.output,
        window: [new Date(from * 1000), new Date(to * 1000)],
      })
      // 一个 token 都没有的（<synthetic>、unknown 这类占位模型）费用确实是 0，不算未定价
      return { cost: e.cost, unpriced: e.pricing == null && totalTokens(t) > 0 }
    },
    label: model => catalog.getSchedule(model)?.displayName ?? model,
  }
}

/** 价格表读一次在这个 Worker 实例里用这么久 */
const TTL_MS = 5 * 60_000
const loaded = new WeakMap<object, { prices: Prices, at: number }>()

/** 这个数据库现在的价格。同一个实例里几分钟内重复用同一份 */
export async function pricesOf(db: Db, now: number): Promise<Prices> {
  const hit = loaded.get(db.identity)
  if (hit && now - hit.at < TTL_MS && now >= hit.at) return hit.prices
  const overrides: Record<string, PriceSchedule> = {}
  for (const row of await db.prices()) {
    try {
      overrides[row.model.toLowerCase()] = JSON.parse(row.schedule) as PriceSchedule
    }
    catch {
      // 一行写坏了不该让全部费用都算不出来：这个模型退回快照
    }
  }
  const prices = build(overrides)
  loaded.set(db.identity, { prices, at: now })
  return prices
}
