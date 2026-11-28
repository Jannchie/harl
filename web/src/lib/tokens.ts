// token 数的算术：prompt / 合计 / 累加 / 缓存命中率。纯函数，仪表盘、上下文视图、定价和 worker 都用
import type { Tokens } from '../api'

/** 模型实际读到的输入：新输入 + 缓存读 + 缓存写 */
export function promptTokens(tk: Tokens): number {
  return tk.input + tk.cache_read + tk.cache_write
}

/** 输入（含缓存读写）+ 输出 */
export function totalTokens(tk: Tokens): number {
  return promptTokens(tk) + tk.output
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
