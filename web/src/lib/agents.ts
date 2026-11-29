// 子 agent 会话的归拢：每个会话挂到它的根会话下面（父链拉平），在根下面按类别 / 编排分组。
// 侧栏用它把几百个子 agent 收进根会话一行；类别、label、run 都来自 /api/sessions（见 docs/architecture.md）。
// 不依赖 Vue / i18n：fleet.ts 在 worker 里也用这里的函数。
import type { SessionInfo } from '../api'

/** 两分钟内还在写的算进行中 */
export const RUNNING_MS = 120_000

export function isRunning(s: SessionInfo, now = Date.now()): boolean {
  return now - Date.parse(s.mtime) < RUNNING_MS
}

/** 会话的显示名：agent 的短名字优先（workflow 的 label、Codex 的 agent 路径），其次是后端清理过的第一句提示；
 * 都没有就 null，调用方再退回会话 id。界面上统一走这里 */
export function sessionTitle(s: { title?: string | null; label?: string | null }): string | null {
  return s.label || s.title || null
}

/** 一个会话的父链。根会话、会话家族都从这里来，别处不要自己再走一遍 parent_session */
export interface Ancestry {
  /** 列表里有的祖先，从最顶上到直接父；自己就是根时是空的 */
  chain: SessionInfo[]
  /** 家族键：父链最顶上那个会话的 id。父会话不在列表里（没采集到、被删了）时就是那个缺失的父，
   * 所以同一个缺失的父下面的孤儿兄弟仍是一家——合计用它；要显示根会话用 rootOf（只能是列表里有的） */
  familyKey: string
}

/** 沿 parent_session 往上走到头。成环（不该有）时停在回到已走过的会话之前 */
export function ancestryOf(s: Pick<SessionInfo, 'session' | 'parent_session'>, bySession: Map<string, SessionInfo>): Ancestry {
  const chain: SessionInfo[] = []
  const seen = new Set([s.session])
  let familyKey = s.session
  for (let p = s.parent_session; p && !seen.has(p); ) {
    seen.add(p)
    familyKey = p
    const up = bySession.get(p)
    if (!up) break
    chain.unshift(up)
    p = up.parent_session
  }
  return { chain, familyKey }
}

/** 根会话：父链上列表里最顶上的那个；父会话不在列表里的子 agent 自己当根（总得有一行能显示） */
export function rootOf(s: SessionInfo, bySession: Map<string, SessionInfo>): SessionInfo {
  return ancestryOf(s, bySession).chain[0] ?? s
}

/** 会话列表拆成根会话和各自的全部后代（父链拉平，不论隔几层），都按 mtime 从新到旧。
 * 同一个会话的几份副本（多机器、Claude Desktop 的 ssh 镜像）只留 bySession 选中的那份 */
export function forest(
  sessions: readonly SessionInfo[],
  bySession: Map<string, SessionInfo>,
): { list: SessionInfo[]; top: SessionInfo[]; kids: Map<string, SessionInfo[]> } {
  const list = sessions.filter((s) => bySession.get(s.session) === s).sort(newestFirst)
  const top: SessionInfo[] = []
  const kids = new Map<string, SessionInfo[]>()
  for (const s of list) {
    const root = rootOf(s, bySession)
    if (root === s) top.push(s)
    else {
      const k = kids.get(root.id)
      if (k) k.push(s)
      else kids.set(root.id, [s])
    }
  }
  return { list, top, kids }
}

/** 一次 workflow 运行的子 agent */
export interface AgentGroup {
  /** 在根会话下唯一：`run:<run>` 是一次 workflow 运行，`workflow` 是认不出运行的 workflow agent */
  key: string
  /** 组名（转述的用户请求）；没有就 null，由界面给个通用名字 */
  title: string | null
  /** mtime 从新到旧，不会是空的 */
  items: SessionInfo[]
}

/** mtime 从新到旧 */
export const newestFirst = (a: SessionInfo, b: SessionInfo) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : 0)

/** 一个根会话的后代分组：不属于任何编排的子 agent（plain），和每次 workflow 运行一组（runs，按最近活动排） */
export function groupAgents(kids: SessionInfo[]): { plain: SessionInfo[]; runs: AgentGroup[] } {
  const plain: SessionInfo[] = []
  const byKey = new Map<string, AgentGroup>()
  for (const s of kids) {
    if (s.kind !== 'workflow') {
      plain.push(s)
      continue
    }
    const key = s.run ? `run:${s.run}` : 'workflow'
    let g = byKey.get(key)
    if (!g) byKey.set(key, (g = { key, title: null, items: [] }))
    g.items.push(s)
    g.title ??= s.run_title ?? null
  }
  const runs = [...byKey.values()]
  for (const g of runs) g.items.sort(newestFirst)
  runs.sort((a, b) => newestFirst(a.items[0]!, b.items[0]!))
  return { plain: plain.sort(newestFirst), runs }
}
