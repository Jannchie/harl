// 会话列表：侧栏和会话页共用一份，首次用到时拉；刚冒出来的会话不在里面，
// 所以用的地方发现列表里没有当前这个时会强制再拉一次（见 SessionView）。
import { computed, shallowRef } from 'vue'
import { api, type SessionInfo, type Status } from '../api'
import { describe } from './errors'

/** 一份远端数据的状态。重新加载、加载失败时 prev 留着上一次成功的数据，界面不必清空 */
export type Resource<T> =
  | { kind: 'idle' }
  | { kind: 'loading'; prev?: T }
  | { kind: 'ready'; data: T; at: number }
  | { kind: 'failed'; error: string; prev?: T }

function dataOf<T>(r: Resource<T>): T | null {
  if (r.kind === 'ready') return r.data
  if (r.kind === 'loading' || r.kind === 'failed') return r.prev ?? null
  return null
}

const sessionsRes = shallowRef<Resource<SessionInfo[]>>({ kind: 'idle' })
const statusRes = shallowRef<Resource<Status>>({ kind: 'idle' })

/** 只读：要改走 loadSessions */
export const sessionsState = computed(() => sessionsRes.value)
export const sessions = computed(() => dataOf(sessionsRes.value))
export const sessionsError = computed(() => (sessionsRes.value.kind === 'failed' ? sessionsRes.value.error : null))
export const status = computed(() => dataOf(statusRes.value))
export const statusError = computed(() => (statusRes.value.kind === 'failed' ? statusRes.value.error : null))
export const loading = computed(() => sessionsRes.value.kind === 'loading' || statusRes.value.kind === 'loading')

/** machine id → 主机名；还没加载到 status、或是没登记过的机器，就用 id 本身 */
export function machineName(id: string): string {
  return status.value?.machines?.[id] ?? id
}

function settle<T>(res: PromiseSettledResult<T>, prev: T | undefined): Resource<T> {
  return res.status === 'fulfilled'
    ? { kind: 'ready', data: res.value, at: Date.now() }
    : { kind: 'failed', error: describe(res.reason), prev }
}

let inflight: Promise<void> | null = null

export function loadSessions(force = false): Promise<void> {
  if (inflight) return inflight
  if (!force && sessionsRes.value.kind === 'ready' && statusRes.value.kind === 'ready') return Promise.resolve()
  const prevSessions = dataOf(sessionsRes.value) ?? undefined
  const prevStatus = dataOf(statusRes.value) ?? undefined
  sessionsRes.value = { kind: 'loading', prev: prevSessions }
  statusRes.value = { kind: 'loading', prev: prevStatus }
  inflight = (async () => {
    const [s, st] = await Promise.allSettled([api.sessions(), api.status()])
    // 先清再发布：看到新列表里没有要找的会话，马上强制重拉的，不能拿到这次已经做完的
    inflight = null
    sessionsRes.value = settle(s, prevSessions)
    statusRes.value = settle(st, prevStatus)
  })()
  return inflight
}

/** 同名的两条谁新：mtime（写得更远的那份），再比大小、captured */
const fresher = (a: SessionInfo, b: SessionInfo) =>
  a.mtime !== b.mtime ? a.mtime > b.mtime : a.size !== b.size ? a.size > b.size : a.captured_at > b.captured_at

/** session id（文件名那个）→ 列表项。同名多条（多机器 / 多路径，比如 Claude Desktop 的 ssh 镜像和原文件）
 * 是同一个会话，取写得最新的那份；侧栏也只显示这一份 */
export const bySession = computed(() => {
  const m = new Map<string, SessionInfo>()
  for (const s of sessions.value ?? []) {
    const had = m.get(s.session)
    if (!had || fresher(s, had)) m.set(s.session, s)
  }
  return m
})

const byId = computed(() => new Map((sessions.value ?? []).map((s) => [s.id, s])))

/** 会话页的路由参数（会话 id 或快照哈希）→ 列表项 */
export const findSession = (id: string) => bySession.value.get(id) ?? byId.value.get(id) ?? null

/** 快照哈希 → 会话页链接。快照哈希每次 capture 都会换，所以链接里用会话 id，收藏和分享的不会过期；
 * 同名里不是最新的那几份只能用哈希指到 */
export function sessionLink(id: string): { name: 'session'; params: { id: string } } {
  const session = byId.value.get(id)?.session
  return { name: 'session', params: { id: session && bySession.value.get(session)?.id === id ? session : id } }
}

/** 是快照哈希，不是会话 id */
export const isSnapshotId = (id: string) => /^[0-9a-f]{64}$/.test(id)
