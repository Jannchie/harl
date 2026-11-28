// Portions derived from dsh-context (Apache-2.0, © 2025 bowenliang123), modified for harl. See THIRD_PARTY_NOTICES.md.
// Agent 网络（Fleet）：从单个会话的日志里抽出协作记录（scanCollab）。纯计算，主线程和 worker（fleetJob.ts）都用；
// 家族卡片、缓存与加载、跨会话的合并在 fleet.ts。
//
// 各 provider 能拿到什么（都来自归档的日志，没有运行时接口）：
// - Claude Code：Agent / Task 工具调用 = 委派（tool_result 上的 links: spawned 指向子会话 agent-<id>，
//   toolUseResult 带 status / content）；后台 agent 的完成通知（links: notifies）= 回报；
//   父会话 SendMessage 送来的消息（links: delivered_from）和 SendMessage 调用 = 消息；
//   TaskCreate / TaskUpdate = 团队任务（状态、owner、blockedBy；没有写入范围）。
// - Codex：spawn_agent 调用 + event_msg 里的 SubAgentActivity（started / completed，带线程 id 和 agent 路径）= 委派；
//   response_item 的 agent_message（author / recipient 是 agent 路径，FINAL_ANSWER 当回报）= 消息。
//   没有团队任务；正文可能是加密的，那就只有元数据。
// - dsh：subagent/catalog、team/member = 委派（模式 one-shot / continuable）；子会话的 subagent/descriptor = 自己的模式；
//   user/message 的 source.kind（agent-message / team-message / coordinator / subagent-settled / subagent-report）= 消息和回报；
//   team/task = 团队任务（含 blockedBy、writeScopes、ownerId）；request/context 报上下文窗口。
// - pfh 等：只有父子关系（卡片和数字），没有协作记录。
import { toolFailed, type Event, type Provider } from '../api'

export type RecordKind = 'message' | 'report' | 'delegation'
/** dsh 的结算通知按 summary 的结尾认出来（与 dsh-context 相同的规则）；Claude Code 的通知按 <status> 映射 */
export type Settle = 'finished' | 'finishedFinal' | 'stopped' | 'outOfRoom' | 'declined' | 'failed'
export type DelegationMode = 'one-shot' | 'continuable' | 'external' | 'unknown'

/** 端点：日志里怎么写的就怎么记（会话 id、名字、Codex 的 agent 路径），合并时再解析成家族里的会话 */
export interface CollabRecord {
  key: string
  kind: RecordKind
  /** 细分：relay / mailbox / coordinator / send / settled / report / notify / final */
  sub: string
  ts: number
  from: string | null
  fromName?: string
  to: string | null
  /** 记在哪个会话的日志里 */
  source: string
  seq: number
  text: string
  /** 结算通知的原句 */
  summary?: string
  settle?: Settle | null
  /** dsh 结算里附带的结构化结果 */
  structured?: string
  /** 正文是加密的（Codex），只剩元数据 */
  encrypted?: boolean
  /** 发送方的记录（SendMessage 调用）；接收方也有记录时去掉 */
  sent?: boolean
  /** 只凭 task-id 猜的发送方（Claude Code 的完成通知）；合并时解析不到家族里的会话就丢掉 */
  weak?: boolean
}

export interface Delegation {
  key: string
  source: string
  seq: number
  ts: number
  /** 子会话（日志里写的 id / 路径），还不知道就 null */
  to: string | null
  /** Claude Code 的 teammate 名、Codex 的 task_name */
  name: string | null
  label: string | null
  prompt: string | null
  tool: string
  callId: string | null
  mode: DelegationMode | null
  background: boolean
  /** 日志里看到的结果：done / failed / stopped；没看到就 null */
  outcome: 'done' | 'failed' | 'stopped' | null
  report: string | null
  encrypted?: boolean
}

/** 团队任务的一次修订；字段缺省表示这次没改 */
export interface TaskRev {
  /** 同一个任务的合并键 */
  group: string
  id: string
  source: string
  seq: number
  ts: number
  subject?: string
  description?: string
  status?: string
  owner?: string | null
  blockedBy?: string[]
  addBlockedBy?: string[]
  addBlocks?: string[]
  writeScopes?: string[]
}

export interface TeamMember {
  id: string | null
  name: string
  description?: string
  phase?: string
  team?: string
}

export interface CollabDigest {
  session: string
  provider: Provider
  window: number | null
  /** dsh 子会话自己的模式 */
  mode: 'one-shot' | 'continuable' | null
  label: string | null
  firstTs: number | null
  lastTs: number | null
  records: CollabRecord[]
  delegations: Delegation[]
  tasks: TaskRev[]
  members: TeamMember[]
  /** Codex：agent 路径 → 线程 id */
  paths: [string, string][]
  /** 最后一条带正文的回复 */
  lastReply: string | null
}

const MAX_TEXT = 24_000

const obj = (v: unknown): Record<string, unknown> | null =>
  v != null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [])
const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s)

/** tool 输出 / 消息体：字符串、part 数组、{text} / {content} 都拍成文本 */
export function textOf(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(textOf).filter(Boolean).join('\n')
  const o = obj(v)
  if (o) {
    if (typeof o.text === 'string') return o.text
    if (o.content != null) return textOf(o.content)
    try {
      return JSON.stringify(o)
    } catch {
      return ''
    }
  }
  return String(v)
}

function xmlTag(s: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(s)
  return m ? m[1]!.trim() : null
}

export function settleOf(summary: string): Settle | null {
  const t = summary.trim()
  if (t.endsWith('finished and will do no further work unless you send it more.')) return 'finished'
  if (t.endsWith('finished. It cannot receive follow-up messages.')) return 'finishedFinal'
  if (t.endsWith('was stopped before it finished.')) return 'stopped'
  if (t.endsWith('ran out of room before it finished.')) return 'outOfRoom'
  if (t.endsWith('declined the task.')) return 'declined'
  if (t.endsWith('failed before it finished.')) return 'failed'
  return null
}

/** dsh 结算通知：summary 之后是收尾消息，`Structured result: ` 之后是结构化结果 */
function splitSettled(summary: string, text: string): { report: string; structured?: string } {
  let rest = text.startsWith(summary) ? text.slice(summary.length).trim() : text.trim()
  let structured: string | undefined
  const i = rest.indexOf('Structured result: ')
  if (i >= 0) {
    structured = rest.slice(i + 19).trim() || undefined
    rest = rest.slice(0, i).trim()
  }
  if (rest === 'It left no closing message.' || rest.startsWith('It sent you a message just before finishing')) rest = ''
  else if (rest.startsWith('Its closing message:')) rest = rest.slice(20).trim()
  return { report: rest, structured }
}

const DSH_TEAM_RE = /^Team message \S+ from ([^:\n]{1,64}):\s*/
const DSH_AGENT_RE = /^(?:Agent \S+ sent a message: |Team message from ([^:\n]{1,64}):\s*)/
const DSH_REPORT_RE = /^Background subagent (\S+) reported:\s*/
const ENCRYPTED_RE = /^gAAAA[\w-]{20,}={0,2}$/
const CLAUDE_DELEGATE = new Set(['Agent', 'Task', 'Workflow'])
const COORDINATOR_RE = /^The coordinator sent a message[^\n]*:\n/
/** SendMessage 里指"上级"的写法：解析成发送方的父会话 */
export const PARENT_ALIASES = new Set(['main', 'parent', 'lead', 'coordinator', 'leader'])
const CODEX_DELEGATE = new Set(['spawn_agent'])
const DSH_DELEGATE = new Set(['subagent', 'spawn_teammate', 'run_subagent', 'spawn_agent'])
const SEND_TOOLS = new Set(['SendMessage', 'send_message', 'send_input'])

function msOf(ts: string | undefined): number | null {
  if (!ts) return null
  const n = Date.parse(ts)
  return Number.isFinite(n) ? n : null
}

/** 扫一遍会话的事件，抽出协作相关的东西。只读字段，不改事件 */
export function scanCollab(session: string, provider: Provider, events: Event[]): CollabDigest {
  const d: CollabDigest = {
    session,
    provider,
    window: null,
    mode: null,
    label: null,
    firstTs: null,
    lastTs: null,
    records: [],
    delegations: [],
    tasks: [],
    members: [],
    paths: [],
    lastReply: null,
  }
  const byCall = new Map<string, Delegation>()
  /** 还没对上 catalog 的 dsh 委派调用 */
  const dshCalls: Delegation[] = []
  /** Claude TaskCreate：等结果里的任务号 */
  const pendingCreate = new Map<string, TaskRev>()
  let n = 0
  let lastTs = 0
  const push = (r: Omit<CollabRecord, 'key' | 'source'>) => d.records.push({ ...r, key: `${session}:${r.seq}:${n++}`, source: session })

  for (const ev of events) {
    const ts = msOf(ev.ts)
    if (ts != null) {
      lastTs = ts
      if (d.firstTs == null || ts < d.firstTs) d.firstTs = ts
      if (d.lastTs == null || ts > d.lastTs) d.lastTs = ts
    }
    const at = ts ?? lastTs
    const tool = ev.tool
    const input = obj(tool?.input)

    if (ev.kind === 'message' && ev.role === 'assistant' && ev.text?.trim()) d.lastReply = clip(ev.text)

    // ---- 通用：发消息的工具调用（发送方的记录）----
    if (ev.kind === 'tool_call' && tool && SEND_TOOLS.has(tool.name) && input) {
      const to = str(input.to) ?? str(input.recipient) ?? str(input.target) ?? str(input.id)
      const body = textOf(input.message ?? input.content ?? input.text ?? input.items)
      const enc = ENCRYPTED_RE.test(body)
      push({
        kind: 'message',
        sub: 'send',
        ts: at,
        from: session,
        to,
        seq: ev.seq,
        text: enc ? '' : clip(body),
        summary: str(input.summary) ?? undefined,
        encrypted: enc || undefined,
        sent: true,
      })
      continue
    }

    if (provider === 'claude-code') {
      if (ev.kind === 'tool_call' && tool) {
        if (CLAUDE_DELEGATE.has(tool.name) && input && (input.prompt != null || input.description != null || tool.name === 'Workflow')) {
          const dl: Delegation = {
            key: `${session}:${ev.seq}:d`,
            source: session,
            seq: ev.seq,
            ts: at,
            to: null,
            name: str(input.name),
            label: str(input.description) ?? str(input.subagent_type) ?? str(input.name),
            prompt: str(input.prompt),
            tool: tool.name,
            callId: tool.call_id || null,
            mode: null,
            background: input.run_in_background === true || str(input.team_name) != null,
            outcome: null,
            report: null,
          }
          d.delegations.push(dl)
          if (dl.callId) byCall.set(dl.callId, dl)
          if (dl.name) d.members.push({ id: null, name: dl.name, description: dl.label ?? undefined, team: str(input.team_name) ?? undefined })
        } else if (tool.name === 'TaskCreate' && input) {
          const rev: TaskRev = {
            group: '',
            id: '',
            source: session,
            seq: ev.seq,
            ts: at,
            subject: str(input.subject) ?? undefined,
            description: str(input.description) ?? undefined,
            status: 'pending',
          }
          if (tool.call_id) pendingCreate.set(tool.call_id, rev)
        } else if (tool.name === 'TaskUpdate' && input) {
          const id = str(input.taskId) ?? str(input.task_id) ?? (typeof input.taskId === 'number' ? String(input.taskId) : null)
          if (id) {
            d.tasks.push({
              group: `cc:${id}`,
              id,
              source: session,
              seq: ev.seq,
              ts: at,
              subject: str(input.subject) ?? undefined,
              description: str(input.description) ?? undefined,
              status: str(input.status) ?? undefined,
              owner: str(input.owner) ?? undefined,
              addBlockedBy: strs(input.addBlockedBy),
              addBlocks: strs(input.addBlocks),
            })
          }
        }
      }
      if (ev.kind === 'tool_result' && tool) {
        const dl = byCall.get(tool.call_id)
        const tur = obj(ev.ext?.toolUseResult)
        if (dl) {
          const spawned = ev.links?.find((l) => l.rel === 'spawned')
          if (spawned?.session) dl.to = spawned.session
          else if (str(tur?.agentId)) dl.to = `agent-${str(tur!.agentId)!.replace(/^agent-/, '')}`
          const status = str(tur?.status)
          // Workflow 的说明在结果里；它起的 agent 不逐个连边
          if (dl.tool === 'Workflow' && str(tur?.summary)) dl.label = str(tur!.summary)
          if (toolFailed(tool.status)) dl.outcome = 'failed'
          else if (status === 'async_launched' || status === 'teammate_spawned') dl.background = true
          else {
            dl.outcome = 'done'
            const body = textOf(tur?.content ?? tool.output).trim()
            if (body) dl.report = clip(body)
          }
          const m = dl.name ? d.members.find((x) => x.name === dl.name && x.id == null) : undefined
          if (m && dl.to) m.id = dl.to
        }
        const rev = pendingCreate.get(tool.call_id)
        if (rev) {
          pendingCreate.delete(tool.call_id)
          const task = obj(tur?.task)
          const id =
            str(task?.id) ?? (typeof task?.id === 'number' ? String(task.id) : null) ?? /#(\w+)/.exec(textOf(tool.output))?.[1] ?? null
          if (id && !toolFailed(tool.status)) d.tasks.push({ ...rev, id, group: `cc:${id}` })
        }
      }
      for (const l of ev.links ?? []) {
        if (l.rel === 'delivered_from') {
          const text = (ev.text ?? '').replace(COORDINATOR_RE, '')
          push({ kind: 'message', sub: 'coordinator', ts: at, from: l.session ?? null, to: session, seq: ev.seq, text: clip(text) })
        } else if (l.rel === 'notifies') {
          // 指回 Agent / Workflow 调用的通知算协作；否则 task-id 对得上家族里的 agent-<id> 才算（合并时判断），
          // 后台 shell 任务的通知两样都对不上，不算
          const dl = l.call_id ? byCall.get(l.call_id) : undefined
          const t = ev.text ?? ''
          const taskId = l.task ?? xmlTag(t, 'task-id')
          if (!dl && !taskId) continue
          const status = xmlTag(t, 'status')
          const settle: Settle | null =
            status === 'completed' ? 'finished' : status === 'failed' ? 'failed' : status === 'killed' || status === 'stopped' ? 'stopped' : null
          const result = xmlTag(t, 'result') ?? ''
          if (dl) {
            dl.outcome = settle === 'failed' ? 'failed' : settle === 'stopped' ? 'stopped' : 'done'
            if (result) dl.report = clip(result)
          }
          push({
            kind: 'report',
            sub: 'notify',
            ts: at,
            from: dl?.to ?? (dl ? null : `agent-${taskId}`),
            // Workflow 没有单个子会话，拿它的说明当发送方的名字
            fromName: dl && !dl.to ? (dl.label ?? undefined) : undefined,
            to: session,
            seq: ev.seq,
            text: clip(result),
            summary: xmlTag(t, 'summary') ?? undefined,
            settle,
            weak: !dl || undefined,
          })
        }
      }
      continue
    }

    if (provider === 'codex') {
      const p = obj(ev.ext?.payload)
      if (ev.kind === 'tool_call' && tool && CODEX_DELEGATE.has(tool.name)) {
        const msg = str(input?.message) ?? str(input?.prompt) ?? textOf(input?.items)
        const enc = msg != null && ENCRYPTED_RE.test(msg)
        const dl: Delegation = {
          key: `${session}:${ev.seq}:d`,
          source: session,
          seq: ev.seq,
          ts: at,
          to: null,
          name: str(input?.task_name),
          label: str(input?.task_name) ?? str(input?.agent_type),
          prompt: enc ? null : msg || null,
          tool: tool.name,
          callId: tool.call_id || null,
          mode: null,
          background: true,
          outcome: null,
          report: null,
          encrypted: enc || undefined,
        }
        d.delegations.push(dl)
        if (dl.callId) byCall.set(dl.callId, dl)
      } else if (ev.kind === 'tool_result' && tool && byCall.has(tool.call_id)) {
        const dl = byCall.get(tool.call_id)!
        if (toolFailed(tool.status)) dl.outcome = 'failed'
        try {
          const o = obj(JSON.parse(textOf(tool.output)))
          if (str(o?.task_name)) dl.name = str(o!.task_name)
        } catch {
          // 不是 JSON
        }
      }
      const item = obj(p?.item)
      if (p?.type === 'item_completed' && item?.type === 'SubAgentActivity') {
        const thread = str(item.agent_thread_id)
        const path = str(item.agent_path)
        if (thread && path) d.paths.push([path, thread])
        const dl = byCall.get(str(item.id) ?? '') ?? (thread ? d.delegations.find((x) => x.to === thread) : undefined)
        if (item.kind === 'started' && dl) {
          dl.to = thread
          if (path) dl.name = path
        } else if (item.kind === 'completed') {
          const target = dl ?? d.delegations.find((x) => x.name === path)
          if (target) target.outcome = target.outcome ?? 'done'
        }
      }
      if (p?.type === 'agent_message') {
        const raw = ev.text ?? ''
        const type = /^Message Type: (\S+)/m.exec(raw)?.[1] ?? null
        const at2 = raw.indexOf('Payload:\n')
        const body = (at2 >= 0 ? raw.slice(at2 + 9) : raw).trim()
        const enc = !body && Array.isArray(p.content)
        push({
          kind: type === 'FINAL_ANSWER' ? 'report' : 'message',
          sub: type === 'FINAL_ANSWER' ? 'final' : 'relay',
          ts: at,
          from: str(p.author),
          to: str(p.recipient) ?? session,
          seq: ev.seq,
          text: clip(body),
          encrypted: enc || undefined,
        })
      }
      continue
    }

    if (provider === 'dsh') {
      const ty = str(ev.ext?.type)
      const data = obj(ev.ext?.data)
      if (ev.kind === 'tool_call' && tool && DSH_DELEGATE.has(tool.name)) {
        const dl: Delegation = {
          key: `${session}:${ev.seq}:d`,
          source: session,
          seq: ev.seq,
          ts: at,
          to: null,
          name: str(input?.name),
          label: str(input?.description) ?? str(input?.name),
          prompt: str(input?.prompt),
          tool: tool.name,
          callId: tool.call_id || null,
          mode: null,
          background: true,
          outcome: null,
          report: null,
        }
        dshCalls.push(dl)
        continue
      }
      // 委派调用失败了（子会话没建起来）
      if (ev.kind === 'tool_result' && tool && toolFailed(tool.status)) {
        const c = dshCalls.find((x) => x.callId === tool.call_id)
        if (c) c.outcome = 'failed'
      }
      if (!ty || !data) continue
      if (ty === 'request/context' && typeof data.contextWindow === 'number') d.window = data.contextWindow
      else if (ty === 'subagent/descriptor') {
        if (data.mode === 'one-shot' || data.mode === 'continuable') d.mode = data.mode
        d.label = str(data.label)
      } else if (ty === 'subagent/catalog' || ty === 'team/member') {
        const member = obj(data.member)
        const childId = ty === 'subagent/catalog' ? str(data.childId) : str(member?.id)
        if (!childId || childId === data.teamId) continue
        if (member && str(member.name)) {
          const old = d.members.find((m) => m.id === childId)
          const m: TeamMember = {
            id: childId,
            name: str(member.name)!,
            description: str(member.description) ?? undefined,
            phase: str(member.phase) ?? undefined,
            team: str(data.teamId) ?? undefined,
          }
          if (old) Object.assign(old, m)
          else d.members.push(m)
        }
        let dl = d.delegations.find((x) => x.to === childId)
        if (!dl) {
          const label = str(data.label) ?? str(member?.description)
          const name = str(member?.name)
          // 对上发起这次委派的工具调用，好拿到 prompt
          const i = dshCalls.findIndex((c) => (name && c.name === name) || (label && c.label === label))
          const call = i >= 0 ? dshCalls.splice(i, 1)[0] : undefined
          const created = typeof data.childCreatedAt === 'number' ? data.childCreatedAt : at
          dl = {
            key: `${session}:${ev.seq}:d`,
            source: session,
            seq: call?.seq ?? ev.seq,
            ts: call?.ts ?? created,
            to: childId,
            name: name ?? call?.name ?? null,
            label: label ?? call?.label ?? null,
            prompt: call?.prompt ?? null,
            tool: call?.tool ?? ty,
            callId: call?.callId ?? null,
            mode: null,
            background: true,
            outcome: null,
            report: null,
          }
          d.delegations.push(dl)
        }
        const mode = ty === 'subagent/catalog' ? data.mode : 'continuable'
        if (mode === 'one-shot' || mode === 'continuable' || mode === 'external' || mode === 'unknown') {
          if (ty === 'subagent/catalog' || !dl.mode) dl.mode = mode
        }
      } else if (ty === 'team/task') {
        const task = obj(data.task)
        const id = str(task?.id)
        if (task && id) {
          d.tasks.push({
            group: `dsh:${str(data.teamId) ?? session}:${id}`,
            id,
            source: session,
            seq: ev.seq,
            ts: at,
            subject: str(task.subject) ?? undefined,
            description: typeof task.description === 'string' ? task.description : undefined,
            status: str(task.status) ?? undefined,
            owner: str(task.ownerId),
            blockedBy: strs(task.blockedBy),
            writeScopes: strs(task.writeScopes),
          })
        }
      } else if (ty === 'user/message') {
        const src = obj(data.source)
        const kind = str(src?.kind)
        const text = ev.text ?? ''
        if (kind === 'agent-message' || kind === 'team-message' || kind === 'coordinator') {
          const re = kind === 'team-message' ? DSH_TEAM_RE : DSH_AGENT_RE
          const m = re.exec(text)
          const body = text.replace(re, '')
          push({
            kind: 'message',
            sub: kind === 'team-message' ? 'mailbox' : kind === 'coordinator' ? 'coordinator' : 'relay',
            ts: at,
            from: str(src?.senderSessionId) ?? str(src?.senderId),
            fromName: str(src?.senderName) ?? m?.[1] ?? undefined,
            to: session,
            seq: ev.seq,
            text: clip(body),
          })
        } else if (kind === 'subagent-settled') {
          const summary = str(src?.summary)?.trim() ?? ''
          const { report, structured } = splitSettled(summary, text)
          push({
            kind: 'report',
            sub: 'settled',
            ts: at,
            from: str(src?.senderSessionId),
            to: session,
            seq: ev.seq,
            text: clip(report),
            summary: summary || undefined,
            settle: summary ? settleOf(summary) : null,
            structured: structured ? clip(structured) : undefined,
          })
        } else if (kind === 'subagent-report') {
          const m = DSH_REPORT_RE.exec(text)
          push({
            kind: 'report',
            sub: 'report',
            ts: at,
            from: str(src?.senderSessionId) ?? m?.[1] ?? null,
            to: session,
            seq: ev.seq,
            text: clip(text.replace(DSH_REPORT_RE, '')),
          })
        }
      }
    }
  }
  // 没对上 catalog 的 dsh 委派调用（子会话还没建、或日志被截断）也留着
  for (const c of dshCalls) d.delegations.push(c)
  return d
}
