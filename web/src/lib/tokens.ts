// token 数的算术：prompt / 合计 / 累加 / 缓存命中率。纯函数，仪表盘、上下文视图、定价和 worker 都用
import type { Summary, Tokens } from '../api'

/** 模型实际读到的输入：新输入 + 缓存读 + 缓存写 */
export function promptTokens(tk: Tokens): number {
  return tk.input + tk.cache_read + tk.cache_write
}

/** 输入（含缓存读写）+ 输出 */
export function totalTokens(tk: Tokens): number {
  return promptTokens(tk) + tk.output
}

/**
 * 请求过模型，却一个 token 都没有：来源没留下用量记录（Copilot Chat），不是没用。
 * 这样的用量和费用是未知，显示成「–」，不显示 0
 */
export function noUsage(x: { steps: number; tokens: Tokens }): boolean {
  return x.steps > 0 && totalTokens(x.tokens) === 0
}

/** 有记录、却没留下用量的 provider：合计的费用和 tokens 里没有它们 */
export function withoutUsage(byProvider: Summary['by_provider']): string[] {
  return Object.entries(byProvider)
    .filter(([, a]) => totalTokens(a.tokens) === 0 && Object.values(a.by_model).some(noUsage))
    .map(([p]) => p)
}

/** 平均耗时：只算知道用了多久的那些（后端的 untimed 是不知道的个数），一个都不知道就是 null */
export function avgMs(ms: number, n: number, untimed = 0): number | null {
  return n > untimed ? ms / (n - untimed) : null
}

/** 几步里有几步不知道用了多久，0–1 */
export function untimedShare(byModel: Record<string, { steps: number; untimed?: number }>): number {
  const all = Object.values(byModel)
  const steps = all.reduce((n, m) => n + m.steps, 0)
  return steps > 0 ? all.reduce((n, m) => n + (m.untimed ?? 0), 0) / steps : 0
}

export function zeroTokens(): Tokens {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0 }
}

export function addTokens(a: Tokens, b: Tokens) {
  a.input += b.input
  a.output += b.output
  a.cache_read += b.cache_read
  a.cache_write += b.cache_write
  a.cache_write_1h += b.cache_write_1h
  a.reasoning += b.reasoning
}

export function cacheHitRate(tk: Tokens): number | null {
  const denom = promptTokens(tk)
  return denom > 0 ? tk.cache_read / denom : null
}
