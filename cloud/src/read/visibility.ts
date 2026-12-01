// 谁能看到什么。数据按"面"公开——一个面是一组一起公开才有意义的数字——每个面一个级别。
// 这是唯一判断可见性的地方：汇总（summary.ts）按这里给的面裁剪，主页、徽章、卡片都只拿裁剪过的结果。

/** totals：合计；models：按模型；providers：按 harness；activity：按天的趋势和星期 × 小时（看得出作息） */
export const FACETS = ['totals', 'models', 'providers', 'activity'] as const
export type Facet = (typeof FACETS)[number]

/** private：只有本人；link：带着只读 key 的人；public：所有人 */
export const LEVELS = ['private', 'link', 'public'] as const
export type Level = (typeof LEVELS)[number]

export type Visibility = Record<Facet, Level>

/** owner：登录的本人；key：带着对的只读 key；anon：其余所有人 */
export type Viewer = 'owner' | 'key' | 'anon'

/** 库里存的 JSON → 每个面的级别。没写的、写坏的都当私有 */
export function parseVisibility(json: string): Visibility {
  let stored: Record<string, unknown> = {}
  try {
    const v: unknown = JSON.parse(json)
    if (v && typeof v === 'object' && !Array.isArray(v)) stored = v as Record<string, unknown>
  }
  catch {
    // 当成什么都没写
  }
  const level = (v: unknown): Level => (LEVELS as readonly unknown[]).includes(v) ? (v as Level) : 'private'
  return Object.fromEntries(FACETS.map(f => [f, level(stored[f])])) as Visibility
}

/** 设置页交上来的可见性：只认已知的面和级别，别的一概不收；不合格返回 null */
export function validVisibility(v: unknown): Visibility | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const given = v as Record<string, unknown>
  if (Object.keys(given).some(k => !(FACETS as readonly string[]).includes(k))) return null
  if (Object.values(given).some(l => !(LEVELS as readonly unknown[]).includes(l))) return null
  return Object.fromEntries(FACETS.map(f => [f, (given[f] as Level | undefined) ?? 'private'])) as Visibility
}

/** 这个访问者看得到哪些面 */
export function visibleFacets(visibility: Visibility, viewer: Viewer): Facet[] {
  return FACETS.filter((f) => {
    const level = visibility[f]
    return viewer === 'owner' || level === 'public' || (level === 'link' && viewer === 'key')
  })
}

/** 带来的 key 对不对。没生成过 key 的账号，什么 key 都不对 */
export function keyMatches(stored: string | null, given: string | null): boolean {
  if (!stored || !given || stored.length !== given.length) return false
  // 逐字符比完再下结论，不因为在第几位不同而早退
  let diff = 0
  for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ given.charCodeAt(i)
  return diff === 0
}
