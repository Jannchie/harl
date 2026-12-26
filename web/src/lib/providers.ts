// provider 与工具类别的展示：颜色、图标、中文名。
// provider 的颜色只在这里定一次（PROVIDER_TONE）：界面上的点用对应 token 的类，图表用同名的 ChartTheme 字段（summaryModel.providerColor）。
import type { Provider, ToolCategory } from '../api'

const PROVIDER_NAMES: Record<string, string> = {
  'claude-code': 'Claude Code',
  pfh: 'Preferred Harness',
  dsh: 'Deepseek Harness',
  codex: 'Codex',
  'copilot-chat': 'Copilot Chat',
  pi: 'Pi',
}

/** 界面上显示的全名；URL、筛选参数里仍用 id */
export function providerName(p: Provider): string {
  return PROVIDER_NAMES[p] ?? p
}

/** provider 的标识色，取 style.css 的 token：claude-code = --tool 琥珀，pfh = --accent 蓝，dsh = --user 紫，codex = --ok 绿，copilot-chat = --chart-5 粉，pi = --chart-2 铁锈，其余 --chart-other 灰 */
export type ProviderTone = 'tool' | 'accent' | 'user' | 'ok' | 'pink' | 'rust' | 'other'

const PROVIDER_TONE: Record<string, ProviderTone> = {
  'claude-code': 'tool',
  pfh: 'accent',
  dsh: 'user',
  codex: 'ok',
  'copilot-chat': 'pink',
  pi: 'rust',
}

export function providerTone(p: Provider | string): ProviderTone {
  return PROVIDER_TONE[p] ?? 'other'
}

// 类名写全，UnoCSS 才扫得到
const TONE_BG: Record<ProviderTone, string> = {
  tool: 'bg-[var(--tool)]',
  accent: 'bg-accent',
  user: 'bg-[var(--user)]',
  ok: 'bg-ok',
  pink: 'bg-[var(--chart-5)]',
  rust: 'bg-[var(--chart-2)]',
  other: 'bg-[var(--chart-other)]',
}

/** provider 的标识点（背景类） */
export function providerDot(p: Provider): string {
  return TONE_BG[providerTone(p)]
}

export const TOOL_ICON: Record<ToolCategory, string> = {
  shell: 'i-jannchie-terminal',
  read: 'i-jannchie-file',
  edit: 'i-jannchie-edit',
  search: 'i-jannchie-search',
  web: 'i-jannchie-globe',
  agent: 'i-jannchie-robot',
  user: 'i-jannchie-help',
  mcp: 'i-jannchie-plug',
  meta: 'i-jannchie-sliders',
  other: 'i-jannchie-tools',
}

/** 接着这个会话干的命令：先进它的工作目录（Claude Code 按目录找会话），再让 agent 续上。
 * 子 agent 续不了；不认识续接方式的 provider 给 null。`;` 在 PowerShell 和 POSIX shell 里都能连两条命令 */
export function resumeCommand(provider: string, session: string, cwd: string | null | undefined, sub: boolean): string | null {
  if (sub || session.startsWith('agent-')) return null
  const run = provider === 'claude-code' ? `claude --resume ${session}` : provider === 'codex' ? `codex resume ${session}` : null
  if (!run) return null
  // 单引号在两种 shell 里都是原样；路径里本身有单引号时宁可不带 cd
  return cwd && !cwd.includes("'") ? `cd '${cwd}'; ${run}` : run
}
