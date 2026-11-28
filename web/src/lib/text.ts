// 不依赖语言环境的文本小工具（format.ts 里的都跟着界面语言走）。纯函数，worker 里也用

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return `${s.slice(0, max - 1)}…`
}

export function prettyJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? ''
  } catch {
    return String(v)
  }
}
