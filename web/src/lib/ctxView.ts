// Portions derived from dsh-context (Apache-2.0, © 2025 bowenliang123), modified for harl. See THIRD_PARTY_NOTICES.md.
// 上下文视图各卡片共用的界面层：类别配色与名字、偏好（localStorage）、卡片之间的跳转意图、卡片数字的缓存。
// 会话级汇总（token / 费用 / 时间）是纯计算，在 ctxSummary.ts
import { reactive, ref, watch, type Ref } from 'vue'
import { t } from '../i18n'
import type { ChartTheme } from './chartTheme'
import type { Cat, CtxEventKind, SpanKind } from './context'
import type { FleetSlot, TokCat } from './ctxSummary'
import type { OpKind } from './fileOps'

/**
 * 类别 → 分类色槽（0 起）。显式写死而不是按 ALL_CATS 的下标：面积大的几类（工具结果、工具定义、系统）
 * 用冷静的蓝 / 青 / 紫，占比小的（用户、注入、技能）用暖色点缀，回答用绿（思考是同一绿的浅一档）。
 * 第 8 槽红色不给任何类别：红只表示出错 / 压缩。堆叠里相邻的类别（按 ALL_CATS 顺序）在色盲模拟下都校验过，改表前重跑
 */
const CAT_SLOT: Record<Exclude<Cat, 'other'>, number> = {
  system: 6,
  tools: 2,
  user: 1,
  inject: 3,
  skill: 4,
  assistant: 5,
  tool: 0,
}

/** 类别固定配色：七类各占一个分类色槽，未记录用灰。所有页面（上下文视图、仪表盘、Agent 网络）都从这里取 */
export function catColor(c: Cat, theme: ChartTheme): string {
  if (c === 'other') return theme.other
  return theme.cat[CAT_SLOT[c]] ?? theme.other
}

export function catLabel(c: Cat): string {
  return t(`ctx.cat.${c}`)
}

/** 偏好记在 localStorage：读写都可能抛（隐私模式），抛了就只在内存里 */
export function usePref<T extends string | boolean>(key: string, initial: T): Ref<T> {
  const full = `harl:ctx:${key}`
  let v = initial
  try {
    const raw = localStorage.getItem(full)
    if (raw != null) v = JSON.parse(raw) as T
  } catch {
    // 用默认值
  }
  const r = ref(v) as Ref<T>
  watch(r, (x) => {
    try {
      localStorage.setItem(full, JSON.stringify(x))
    } catch {
      // 存不了就算了
    }
  })
  return r
}

/**
 * 卡片之间的跳转意图：概况卡里的计数、药丸点了发出来，ContextView 交给对应的卡。
 * - browser：上下文浏览器展开某一类（cat），可带过滤词（filter，按名字 / 摘要匹配）或要展开的节点（nodeId = CtxNode.key）
 * - files：文件活动按操作过滤（image = 图片文件）
 * - events：上下文事件按种类过滤
 * - commands：命令执行卡按程序名（program）或过滤条件（filter）
 * - fleet：Agent 网络
 */
export type CtxNav =
  | { kind: 'browser'; cat?: Cat; filter?: string; nodeId?: string }
  | { kind: 'files'; op?: OpKind | 'image' }
  | { kind: 'events'; eventKind?: CtxEventKind }
  | { kind: 'commands'; program?: string; filter?: string }
  | { kind: 'fleet' }

/** Token 统计的配色：沿用上下文类别色，思考是回答那个绿的浅一档（不用红：红留给出错 / 压缩） */
export function tokColor(c: TokCat, theme: ChartTheme): string {
  if (c === 'reasoning') return theme.cat6Soft || theme.other
  if (c === 'answer') return catColor('assistant', theme)
  if (c === 'toolCalls') return catColor('tool', theme)
  return catColor(c, theme)
}

/** 时间段的配色：首字等待是强调蓝的浅一档（不和工具的琥珀撞），思考和 Token 统计里同色 */
export function spanColor(k: SpanKind, theme: ChartTheme): string {
  switch (k) {
    case 'ttft':
      return theme.seq[2] ?? theme.other
    case 'reasoning':
      return theme.cat6Soft || theme.other
    case 'text':
    case 'model':
      return theme.accent
    case 'toolArgs':
      return theme.cat[1] ?? theme.other
    case 'tools':
      return theme.tool
    default:
      return theme.other
  }
}

/** 别的会话的卡片数字，跨组件实例留着（切视图不重拉）；键是 id@mtime，会话还在写就会重算 */
export const fleetCache = reactive(new Map<string, FleetSlot>())
