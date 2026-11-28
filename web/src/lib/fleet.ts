// Portions derived from dsh-context (Apache-2.0, © 2025 bowenliang123), modified for harl. See THIRD_PARTY_NOTICES.md.
// Agent 网络（Fleet）的数据层：家族卡片、协作记录的缓存与加载、跨会话的合并与解析。
// 各 provider 的日志里能拿到什么协作记录见 fleetScan.ts。
import { markRaw, reactive } from 'vue'
import type { Event, SessionInfo } from '../api'
import { isRunning, sessionTitle } from './agents'
import { fleetCache } from './ctxView'
import { PARENT_ALIASES, scanCollab, type CollabDigest, type CollabRecord, type Delegation, type Settle, type TaskRev } from './fleetScan'
import type { FleetJob, FleetJobResult } from './fleetJob'

// ---- 家族卡片 ----

export interface FamilyCard {
  info: SessionInfo
  depth: number
  role: 'parent' | 'current' | 'child'
  /** 图上的上级（session id）；最顶上的父会话没有 */
  parent: string | null
}

/** 父会话链 + 当前 + 子孙（深度优先，同级按 mtime） */
export function familyCards(info: SessionInfo, bySession: Map<string, SessionInfo>): FamilyCard[] {
  const out: FamilyCard[] = []
  const parents: SessionInfo[] = []
  let p = info.parent_session
  const seen = new Set<string>([info.session])
  while (p && !seen.has(p)) {
    seen.add(p)
    const s = bySession.get(p)
    if (!s) break
    parents.unshift(s)
    p = s.parent_session
  }
  parents.forEach((s, i) => out.push({ info: s, depth: i, role: 'parent', parent: i ? parents[i - 1]!.session : null }))
  out.push({ info, depth: parents.length, role: 'current', parent: parents.at(-1)?.session ?? null })
  const kids = new Map<string, SessionInfo[]>()
  for (const s of bySession.values()) {
    if (!s.parent_session) continue
    const list = kids.get(s.parent_session)
    if (list) list.push(s)
    else kids.set(s.parent_session, [s])
  }
  const walk = (id: string, depth: number) => {
    for (const c of (kids.get(id) ?? []).sort((a, b) => a.mtime.localeCompare(b.mtime))) {
      if (seen.has(c.session)) continue
      seen.add(c.session)
      out.push({ info: c, depth, role: 'child', parent: id })
      walk(c.session, depth + 1)
    }
  }
  walk(info.session, parents.length + 1)
  return out
}

export const cardKey = (s: SessionInfo) => `${s.id}@${s.mtime}`

// ---- 缓存与加载 ----

export type CollabSlot = CollabDigest | 'loading' | 'error'
/** 各会话抽出的协作记录，跨组件实例留着；键同 fleetCache（id@mtime） */
export const collabCache = reactive(new Map<string, CollabSlot>())

const tick = () => new Promise<void>((r) => setTimeout(r, 0))

/**
 * worker 算好的卡片攒一会儿再一起写进缓存：一个家族上百个子会话，每回来一个就写一次，
 * Agent 网络卡就跟着重画上百次（每次一两百毫秒），主线程一直被占着
 */
const FLUSH_MS = 500
let pendingWrites: (() => void)[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
function writeSoon(write: () => void) {
  pendingWrites.push(write)
  flushTimer ??= setTimeout(() => {
    flushTimer = null
    const list = pendingWrites
    pendingWrites = []
    for (const w of list) w()
  }, FLUSH_MS)
}

/**
 * 拉家族里各会话的事件：没有卡片数字的折一遍写进 fleetCache，没有协作记录的扫一遍写进 collabCache。
 * 每次最多同时拉 4 个；error 的每次挂载重试一回（retried 由调用方按挂载持有）。
 * 当前会话的数字由 ContextView 折好，这里只补协作记录；给了 currentEvents 就不再拉。
 */
export async function loadFamily(
  cards: FamilyCard[],
  opts: {
    signal: AbortSignal
    retried: Set<string>
    currentEvents?: Event[] | null
    /** 别的会话交给它算（拉事件、折叠、扫协作记录都不在主线程，见 fleetJob.ts） */
    offload: (job: FleetJob, signal: AbortSignal) => Promise<FleetJobResult>
  },
): Promise<void> {
  const { signal, retried } = opts
  // 还是 loading 的是上一轮被取消的，重新排上
  const missing = (s: unknown) => s === undefined || s === 'loading'
  const queue: { card: FamilyCard; stats: boolean; collab: boolean }[] = []
  for (const c of cards) {
    const k = cardKey(c.info)
    const fs = c.role === 'current' ? null : fleetCache.get(k)
    const cs = collabCache.get(k)
    let stats = c.role !== 'current' && missing(fs)
    let collab = missing(cs)
    // 同一张卡的两个缓存共用一次重试机会
    if ((fs === 'error' || cs === 'error') && !retried.has(k)) {
      retried.add(k)
      stats ||= fs === 'error'
      collab ||= cs === 'error'
    }
    if (!stats && !collab) continue
    if (stats) fleetCache.set(k, 'loading')
    if (collab) collabCache.set(k, 'loading')
    queue.push({ card: c, stats, collab })
  }
  // 当前会话优先，事件在手就直接扫
  queue.sort((a, b) => (a.card.role === 'current' ? -1 : b.card.role === 'current' ? 1 : 0))
  const worker = async () => {
    while (queue.length && !signal.aborted) {
      const job = queue.shift()!
      const { info } = job.card
      const k = cardKey(info)
      try {
        const inHand = job.card.role === 'current' ? opts.currentEvents : null
        if (!inHand) {
          const r = await opts.offload({ id: info.id, session: info.session, provider: info.provider, stats: job.stats, collab: job.collab }, signal)
          if (signal.aborted) return
          writeSoon(() => {
            if (job.stats && r.stats) fleetCache.set(k, r.stats)
            if (job.collab && r.collab) collabCache.set(k, markRaw(r.collab))
          })
          continue
        }
        // 当前会话只缺协作记录（数字由页面自己折）。大会话扫起来要一会儿，先让出主线程
        await tick()
        if (signal.aborted) return
        collabCache.set(k, markRaw(scanCollab(info.session, info.provider, inHand)))
      } catch {
        if (signal.aborted) return
        if (job.stats) fleetCache.set(k, 'error')
        if (job.collab) collabCache.set(k, 'error')
      }
      await tick()
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
}

// ---- 合并：整个家族的视图 ----

export interface FleetAgent {
  id: string
  info: SessionInfo
  role: FamilyCard['role']
  depth: number
  parent: string | null
  /** 分支色槽：当前会话的每个直接子 agent 一个槽，子孙沿用；父会话和当前是 -1 */
  lineage: number
  name: string
  running: boolean
  mode: 'one-shot' | 'continuable' | null
  window: number | null
  firstTs: number | null
  lastTs: number | null
  /** 这张卡的协作记录读到没有 */
  slot: 'ok' | 'loading' | 'error'
}

export interface FleetRecord extends CollabRecord {
  fromId: string | null
  toId: string | null
  /** 时间轴上画在哪条泳道 */
  lane: string
  /** 关联的任务（合并键） */
  task?: string
  delegation?: FleetDelegation
}

export type DelegationStatus = 'running' | 'done' | 'failed' | 'stopped' | 'idle'

export interface FleetDelegation extends Delegation {
  fromId: string
  toId: string | null
  status: DelegationStatus
  settle: Settle | null
}

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted' | (string & {})

export interface FleetTask {
  key: string
  kind: 'team' | 'delegation'
  id: string
  subject: string
  description: string
  status: TaskStatus
  /** 归一后的筛选状态 */
  bucket: 'pending' | 'in_progress' | 'completed'
  owner: string | null
  ownerId: string | null
  /** 直接依赖 */
  blockedBy: string[]
  /** 依赖链（传递闭包，近的在前） */
  chain: string[]
  blocked: boolean
  writeScopes: string[]
  source: string
  seq: number
  ts: number
  revisions: { ts: number; seq: number; source: string; status?: string }[]
  report: string | null
  delegation?: FleetDelegation
}

export interface TaskMark {
  key: string
  task: string
  label: string
  ts: number
  lane: string
  status?: string
}

export interface FleetModel {
  agents: FleetAgent[]
  byId: Map<string, FleetAgent>
  records: FleetRecord[]
  delegations: FleetDelegation[]
  tasks: FleetTask[]
  marks: TaskMark[]
  range: [number, number] | null
  /** 还在读的卡片数 */
  pending: number
}

/** 解析端点：会话 id 的各种写法、成员名、Codex 路径 → 家族里的会话 id */
function resolver(agents: FleetAgent[], digests: CollabDigest[]) {
  const ids = new Set(agents.map((a) => a.id))
  const alias = new Map<string, string>()
  const put = (k: string | null | undefined, id: string) => {
    if (k && ids.has(id) && !alias.has(k)) alias.set(k, id)
  }
  for (const a of agents) {
    put(a.id, a.id)
    put(a.id.replace(/^(session-|agent-)/, ''), a.id)
  }
  const exact = (k: string): string | null => {
    if (ids.has(k)) return k
    for (const v of [`session-${k}`, `agent-${k}`, k.replace(/^(session-|agent-)/, '')]) if (ids.has(v)) return v
    return null
  }
  for (const d of digests) {
    for (const m of d.members) {
      const id = m.id ? exact(m.id) : null
      if (id) put(m.name, id)
      if (m.team) {
        const lead = exact(m.team)
        if (lead) put(`lead@${m.team}`, lead)
        if (lead) put('lead', lead)
      }
    }
    for (const [path, thread] of d.paths) {
      const id = exact(thread)
      if (id) put(path, id)
    }
    for (const dl of d.delegations) if (dl.name && dl.to) {
      const id = exact(dl.to)
      if (id) put(dl.name, id)
    }
  }
  // Codex 的根路径：家族里最顶上的 Codex 会话
  const rootCodex = agents.find((a) => a.info.provider === 'codex' && (!a.parent || !ids.has(a.parent)))
  if (rootCodex) put('/root', rootCodex.id)
  return (k: string | null | undefined): string | null => (k ? (exact(k) ?? alias.get(k) ?? null) : null)
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 80)

function lineageOf(cards: FamilyCard[]): Map<string, number> {
  const m = new Map<string, number>()
  const current = cards.find((c) => c.role === 'current')?.info.session
  let slot = 0
  for (const c of cards) {
    if (c.role !== 'child') m.set(c.info.session, -1)
    else if (c.parent === current) m.set(c.info.session, slot++)
    else m.set(c.info.session, m.get(c.parent ?? '') ?? -1)
  }
  return m
}

const bucketOf = (s: string): FleetTask['bucket'] => (s === 'in_progress' ? 'in_progress' : s === 'completed' || s === 'deleted' ? 'completed' : 'pending')

export function buildFleet(cards: FamilyCard[], slot: (c: FamilyCard) => CollabSlot | undefined, now = Date.now()): FleetModel {
  const lineage = lineageOf(cards)
  const digests = new Map<string, CollabDigest>()
  let pending = 0
  const agents: FleetAgent[] = cards.map((c) => {
    const s = slot(c)
    const d = typeof s === 'object' ? s : null
    if (d) digests.set(c.info.session, d)
    if (s === undefined || s === 'loading') pending++
    return {
      id: c.info.session,
      info: c.info,
      role: c.role,
      depth: c.depth,
      parent: c.parent,
      lineage: lineage.get(c.info.session) ?? -1,
      name: (c.role === 'child' ? (d?.label ?? sessionTitle(c.info)) : (sessionTitle(c.info) ?? d?.label)) ?? c.info.session,
      running: isRunning(c.info, now),
      mode: d?.mode ?? null,
      window: d?.window ?? null,
      firstTs: d?.firstTs ?? null,
      lastTs: d?.lastTs ?? null,
      slot: d ? 'ok' : s === 'error' ? 'error' : 'loading',
    }
  })
  const byId = new Map(agents.map((a) => [a.id, a]))
  const list = [...digests.values()]
  const resolve = resolver(agents, list)

  // 委派
  const delegations: FleetDelegation[] = []
  for (const d of list) {
    for (const dl of d.delegations) {
      const toId = resolve(dl.to) ?? resolve(dl.name)
      const child = toId ? digests.get(toId) : undefined
      const kid = toId ? byId.get(toId) : undefined
      delegations.push({
        ...dl,
        mode: dl.mode ?? child?.mode ?? null,
        fromId: d.session,
        toId,
        status: dl.outcome === 'failed' ? 'failed' : dl.outcome === 'stopped' ? 'stopped' : dl.outcome === 'done' ? 'done' : kid?.running ? 'running' : 'idle',
        settle: null,
        report: dl.report,
      })
    }
  }

  // 子 agent 的名字：委派时起的名字（dsh 成员名、Claude teammate 名、Codex 路径的最后一段），其次是委派说明
  const named = new Set<string>()
  for (const dl of delegations) {
    const a = dl.toId ? byId.get(dl.toId) : undefined
    if (!a || a.role !== 'child' || named.has(a.id)) continue
    named.add(a.id)
    a.name = dl.name?.split('/').pop() || dl.label || a.name
  }

  // 记录：解析端点；发送方的记录在接收方也有时去掉
  const raw: FleetRecord[] = []
  for (const d of list) {
    for (const r of d.records) {
      const fromId = resolve(r.from) ?? (r.fromName ? resolve(r.fromName) : null)
      if (r.weak && !fromId) continue
      let toId = resolve(r.to)
      if (!toId && r.sent && r.to && PARENT_ALIASES.has(r.to.toLowerCase())) {
        const p = byId.get(d.session)?.parent
        toId = p && byId.has(p) ? p : null
      }
      raw.push({ ...r, fromId, toId, lane: fromId ?? r.source })
    }
  }
  const received = new Set(raw.filter((r) => !r.sent).map((r) => `${r.fromId}>${r.toId}>${norm(r.text)}`))
  const records = raw.filter((r) => !r.sent || !r.toId || !received.has(`${r.fromId}>${r.toId}>${norm(r.text)}`))

  // 结算 / 回报回填到委派上
  for (const r of records) {
    if (r.kind !== 'report' || !r.fromId) continue
    const dl = [...delegations].reverse().find((x) => x.toId === r.fromId && x.ts <= r.ts + 1000)
    if (!dl) continue
    if (r.settle) dl.settle = r.settle
    if (r.settle === 'failed') dl.status = 'failed'
    else if (r.settle === 'stopped' || r.settle === 'outOfRoom' || r.settle === 'declined') dl.status = 'stopped'
    // 结算 / 最终回答算收尾；dsh 的中途汇报（subagent-report）不改状态
    else if (r.settle || r.sub === 'settled' || r.sub === 'final' || r.sub === 'notify') dl.status = 'done'
    if (r.text && (!dl.report || r.sub === 'settled' || r.sub === 'final')) dl.report = r.text
  }
  for (const dl of delegations) {
    if (!dl.report && dl.toId && dl.status !== 'running') dl.report = digests.get(dl.toId)?.lastReply ?? null
    records.push({
      key: `${dl.key}:r`,
      kind: 'delegation',
      sub: dl.tool,
      ts: dl.ts,
      from: dl.source,
      to: dl.to,
      source: dl.source,
      seq: dl.seq,
      text: dl.prompt ?? '',
      summary: dl.label ?? undefined,
      encrypted: dl.encrypted,
      fromId: dl.fromId,
      toId: dl.toId,
      lane: dl.fromId,
      delegation: dl,
    })
  }

  // 团队任务：按合并键收修订
  const groups = new Map<string, TaskRev[]>()
  for (const d of list) for (const t of d.tasks) {
    const g = groups.get(t.group)
    if (g) g.push(t)
    else groups.set(t.group, [t])
  }
  const tasks: FleetTask[] = []
  const blocksAdd = new Map<string, Set<string>>()
  for (const revs of groups.values()) for (const r of revs) for (const b of r.addBlocks ?? []) {
    const k = r.group.replace(/:[^:]*$/, `:${b}`)
    const s = blocksAdd.get(k) ?? new Set()
    s.add(r.id)
    blocksAdd.set(k, s)
  }
  for (const [key, revs] of groups) {
    revs.sort((a, b) => a.ts - b.ts || a.seq - b.seq)
    let subject = ''
    let description = ''
    let status: string = 'pending'
    let owner: string | null = null
    let blockedBy: string[] | null = null
    const extra = new Set<string>(blocksAdd.get(key) ?? [])
    let writeScopes: string[] = []
    for (const r of revs) {
      if (r.subject) subject = r.subject
      if (r.description != null) description = r.description
      if (r.status) status = r.status
      if (r.owner !== undefined) owner = r.owner
      if (r.blockedBy) blockedBy = r.blockedBy
      for (const b of r.addBlockedBy ?? []) extra.add(b)
      if (r.writeScopes) writeScopes = r.writeScopes
    }
    const first = revs[0]!
    const ownerId = resolve(owner)
    tasks.push({
      key,
      kind: 'team',
      id: first.id,
      subject: subject || first.id,
      description,
      status,
      bucket: bucketOf(status),
      owner,
      ownerId,
      blockedBy: [...new Set([...(blockedBy ?? []), ...extra])],
      chain: [],
      blocked: false,
      writeScopes,
      source: first.source,
      seq: first.seq,
      ts: first.ts,
      revisions: revs.map((r) => ({ ts: r.ts, seq: r.seq, source: r.source, status: r.status })),
      report: status === 'completed' && ownerId ? (digests.get(ownerId)?.lastReply ?? null) : null,
    })
  }
  // 依赖链与是否被挡
  const byTaskId = new Map<string, FleetTask>()
  for (const t of tasks) byTaskId.set(`${t.key.replace(/:[^:]*$/, '')}:${t.id}`, t)
  for (const t of tasks) {
    const scope = t.key.replace(/:[^:]*$/, '')
    const seen = new Set<string>()
    const q = [...t.blockedBy]
    for (let i = 0; i < q.length; i++) {
      const id = q[i]!
      if (seen.has(id) || id === t.id) continue
      seen.add(id)
      q.push(...(byTaskId.get(`${scope}:${id}`)?.blockedBy ?? []))
    }
    t.chain = [...seen]
    t.blocked = t.bucket !== 'completed' && t.blockedBy.some((id) => byTaskId.get(`${scope}:${id}`)?.bucket !== 'completed')
  }
  // 委派也作为工作项
  for (const dl of delegations) {
    const st = dl.status === 'running' ? 'in_progress' : dl.status === 'idle' ? 'pending' : 'completed'
    tasks.push({
      key: `del:${dl.key}`,
      kind: 'delegation',
      id: dl.name ?? dl.label ?? dl.tool,
      subject: dl.label ?? dl.name ?? dl.tool,
      description: dl.prompt ?? '',
      status: dl.status,
      bucket: st,
      owner: dl.to,
      ownerId: dl.toId,
      blockedBy: [],
      chain: [],
      blocked: false,
      writeScopes: [],
      source: dl.source,
      seq: dl.seq,
      ts: dl.ts,
      revisions: [],
      report: dl.report,
      delegation: dl,
    })
  }
  tasks.sort((a, b) => a.ts - b.ts)

  // 任务标记：每次修订一个，画在 owner（没有就记录者）的泳道上
  const marks: TaskMark[] = []
  for (const t of tasks) {
    if (t.kind !== 'team') continue
    const short = t.id.replace(/^task-/, '')
    for (const r of t.revisions) marks.push({ key: `${t.key}@${r.seq}:${r.source}`, task: t.key, label: short, ts: r.ts, lane: t.ownerId ?? r.source, status: r.status })
  }
  // 记录挂到任务上：正文里提到任务号（dsh 的 task-3、Claude 的 #3）
  const team = tasks.filter((t) => t.kind === 'team')
  if (team.length) {
    for (const r of records) {
      if (!r.text) continue
      const hit = team.find((t) => (/^task-/.test(t.id) ? r.text.includes(t.id) : new RegExp(`#${t.id}\\b`).test(r.text)))
      if (hit) r.task = hit.key
    }
  }
  for (const t of tasks) if (t.delegation) {
    for (const r of records) if (r.delegation === t.delegation) r.task = t.key
  }

  records.sort((a, b) => a.ts - b.ts || a.seq - b.seq)
  let lo = Infinity
  let hi = -Infinity
  for (const r of records) {
    if (r.ts < lo) lo = r.ts
    if (r.ts > hi) hi = r.ts
  }
  for (const a of agents) {
    if (a.firstTs != null && a.firstTs < lo) lo = a.firstTs
    if (a.lastTs != null && a.lastTs > hi) hi = a.lastTs
  }
  return {
    agents,
    byId,
    records,
    delegations,
    tasks,
    marks,
    range: Number.isFinite(lo) && Number.isFinite(hi) ? [lo, Math.max(hi, lo + 1)] : null,
    pending,
  }
}

/** 选中某个 agent 时，这条记录算不算它的 */
export function touches(r: FleetRecord, agent: string): boolean {
  return r.fromId === agent || r.toId === agent || (r.fromId == null && r.source === agent)
}

export function taskTouches(t: FleetTask, agent: string): boolean {
  return t.ownerId === agent || t.source === agent || t.delegation?.fromId === agent
}

/** 分支色：0..7 用分类色槽，超出和 -1（父 / 当前）用中性色 */
export function lineageColor(i: number, theme: { cat: string[]; other: string; accent: string }): string {
  if (i < 0) return theme.accent
  return theme.cat[i] ?? theme.other
}
