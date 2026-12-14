// 谁能看到什么。数据按"面"公开——一个面是一组一起公开才有意义的数字——每个面一个级别。
// 这是唯一判断可见性的地方：汇总（summary.ts）按这里给的面裁剪，主页、徽章、卡片都只拿裁剪过的结果。

/** totals：合计；models：按模型；providers：按 harness；activity：按天的趋势和星期 × 小时（看得出作息） */
export const FACETS = ['totals', 'models', 'providers', 'activity'] as const
export type Facet = (typeof FACETS)[number]

/** private：只有本人；link：带着只读 key 的人；public：所有人 */
export const LEVELS = ['private', 'link', 'public'] as const
export type Level = (typeof LEVELS)[number]

export type Visibility = Record<Facet, Level>

/**
 * 合计是其余各面的前提：按模型、按 harness、按天的数字加起来就是合计，公开了它们就等于公开了合计。
 * 所以别的面不能比合计更开放——设置交上来时这么验，库里读出来时也这么夹一遍
 */
const rank = (l: Level) => LEVELS.indexOf(l)
const consistent = (v: Visibility) => FACETS.every(f => rank(v[f]) <= rank(v.totals))

/** 几个级别里最严的那个 */
export function strictest(levels: Level[]): Level {
  return levels.reduce((a, b) => (rank(a) <= rank(b) ? a : b))
}

/** owner：登录的本人；key：带着对的只读 key；anon：其余所有人 */
export type Viewer = 'owner' | 'key' | 'anon'

/** 库里存的一个级别；不认识的当私有 */
export function parseLevel(v: unknown): Level {
  return (LEVELS as readonly unknown[]).includes(v) ? (v as Level) : 'private'
}

/** 这个级别的东西，这个访问者看不看得到 */
export function levelVisible(level: Level, viewer: Viewer): boolean {
  return viewer === 'owner' || level === 'public' || (level === 'link' && viewer === 'key')
}

/**
 * 只看一个项目时各个面的级别。项目自己有一个级别，它就是这个项目的"合计"的级别——和账号的合计无关：
 * 账号的合计私有，也可以单独公开一个项目。其余的面取账号上的设置和项目级别里更严的那个：
 * 没公开过模型分布的人，公开一个项目也只给出这个项目的合计
 */
export function projectVisibility(account: Visibility, level: Level): Visibility {
  return Object.fromEntries(FACETS.map(f => [f, f === 'totals' || rank(account[f]) > rank(level) ? level : account[f]])) as Visibility
}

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
  const level = parseLevel
  const totals = level(stored.totals)
  return Object.fromEntries(FACETS.map(f => [f, rank(level(stored[f])) > rank(totals) ? totals : level(stored[f])])) as Visibility
}

/** 设置页交上来的可见性：只认已知的面和级别，别的面不能比合计更开放；不合格返回 null */
export function validVisibility(v: unknown): Visibility | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const given = v as Record<string, unknown>
  if (Object.keys(given).some(k => !(FACETS as readonly string[]).includes(k))) return null
  if (Object.values(given).some(l => !(LEVELS as readonly unknown[]).includes(l))) return null
  const full = Object.fromEntries(FACETS.map(f => [f, (given[f] as Level | undefined) ?? 'private'])) as Visibility
  return consistent(full) ? full : null
}

/** 这个访问者看得到哪些面 */
export function visibleFacets(visibility: Visibility, viewer: Viewer): Facet[] {
  return FACETS.filter(f => levelVisible(visibility[f], viewer))
}

/** 带来的 key 对不对。没生成过 key 的账号，什么 key 都不对 */
export function keyMatches(stored: string | null, given: string | null): boolean {
  if (!stored || !given || stored.length !== given.length) return false
  // 逐字符比完再下结论，不因为在第几位不同而早退
  let diff = 0
  for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ given.charCodeAt(i)
  return diff === 0
}
