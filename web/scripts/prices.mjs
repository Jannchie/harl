// 生成 Rust 端用的价目表（crates/harl/src/prices.json）：`harl mcp` 的费用按它折算。
// 价格、历史价、模型名归一都来自 llm-pricing，和页面同一个库；这里只把结果摊平成"哪个模型从什么时候起是什么价"。
// 分时价（DeepSeek 的峰谷价）按一周的平均算：MCP 只有按天的用量，页面按天折算时也是混价。
//
//   pnpm --filter harl-web run prices     # 发版构建时也跑一次（release.yml），平时提交进仓库的是兜底
import { writeFileSync } from 'node:fs'
import { PricingCatalog } from 'llm-pricing'

const WEEK = 7 * 86_400_000
const M = 1_000_000

const catalog = new PricingCatalog()
await catalog.ensureLoaded()
if (catalog.state().status !== 'ready') throw new Error('在线价格目录没拉下来，不动价目表')

/** 一段时间里每百万 token 的价：[输入, 缓存写, 缓存读, 输出] */
function rates(model, from, to) {
  const at = (t) => catalog.estimate({ model, inputIncludesCache: false, inputTokens: 0, outputTokens: 0, window: [from, to], ...t }).cost
  return [at({ inputTokens: M }), at({ cacheCreationInputTokens: M }), at({ cacheReadInputTokens: M }), at({ outputTokens: M })].map((n) => Number(n.toPrecision(8)))
}

/** 和 crates/harl/src/pricing.rs 的 `forms` 同一种写法：去掉厂商前缀，点写成横线 */
const key = (id) => id.slice(id.lastIndexOf('/') + 1).toLowerCase().replaceAll('.', '-')

function periodsOf(id) {
  const periods = catalog.getSchedule(id)?.periods ?? []
  const out = []
  for (const [i, p] of periods.entries()) {
    // 第一段自古以来都是这个价，起点写成 0；取样的那一周放在它结束之前（还没结束就是现在之前）
    const from = i === 0 ? 0 : p.from
    const next = periods[i + 1]?.from ?? Infinity
    const start = i === 0 ? Math.min(next, Date.now()) - WEEK : from
    const r = rates(id, start, Math.min(next, start + WEEK))
    if (out.length && out.at(-1).slice(1).every((x, k) => x === r[k])) continue
    out.push([from, ...r])
  }
  return out
}

const ids = new Set([...Object.keys(catalog.fallback), ...Object.keys(catalog.overrides), ...catalog.remote.keys()])
for (const id of [...ids]) if (catalog.getSchedule(`${id}-fast`)?.displayName?.endsWith('Fast')) ids.add(`${id}-fast`)
// 同一个键有几家报价时用厂商自己的（tier 最小的）
const tier = (id) => catalog.getSchedule(id)?.tier ?? 1
const byKey = new Map()
for (const id of [...ids].sort((a, b) => tier(a) - tier(b) || (a < b ? -1 : 1))) if (!byKey.has(key(id))) byKey.set(key(id), id)

const all = new Map([...byKey].map(([k, id]) => [k, periodsOf(id)]))
const models = {}
for (const k of [...all.keys()].sort()) {
  const p = all.get(k)
  if (!p.some((x) => x.slice(1).some(Boolean))) continue
  // 带日期的写法和不带的同价就不单列，Rust 那边会去掉日期再找一次
  const plain = k.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '')
  if (plain !== k && JSON.stringify(all.get(plain)) === JSON.stringify(p)) continue
  models[k] = p
}
const synced = new Date().toISOString().slice(0, 10)
const body = Object.entries(models).map(([id, p]) => `${JSON.stringify(id)}:${JSON.stringify(p)}`).join(',\n')
writeFileSync(new URL('../../crates/harl/src/prices.json', import.meta.url), `{"synced":"${synced}","models":{\n${body}\n}}\n`)
console.log(`${Object.keys(models).length} 个模型，${synced}`)
