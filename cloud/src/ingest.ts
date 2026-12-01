// 接收上传：`POST /v1/ingest`，机器令牌。请求体见 docs/cloud.md「协议」，由客户端的 cloud::rollup 造出来。
//
// 语义是整桶覆盖：请求里出现的每个 (机器, 小时) 先清空再写入，所以重复推送、断线重推都是幂等的。
// 一台机器的数据可以由别的机器替它报（它们同步过它的会话），替报的可能是旧的——收不收只在这里判断：
// 用自己的令牌报过的机器只认它自己；没报过的谁报都收，但统计口径比已有数据旧的不收。

import type { Ctx } from './auth/session.ts'
import { at, limited, tokenIdentity } from './auth/session.ts'
import type { ActivityRow, UsageRow } from './db.ts'
import { fail, json } from './http.ts'

/** 请求体格式的版本，和客户端 cloud::SCHEMA 是同一个数 */
const SCHEMA = 1
/** 一次请求最多这么多个 (机器, 小时)、这么多行、这么大 */
const MAX_BUCKETS = 500
const MAX_ROWS = 5000
const MAX_BYTES = 1_000_000
/// 一个桶（一台机器的一个小时）里最多这么多行用量：真实的数据是"几家 provider × 几个模型"，到不了这个数
const MAX_ROWS_PER_BUCKET = 64
/// 一个账号下最多这么多台机器（含别的机器替报出来的）
const MAX_MACHINES = 200

const MACHINE = /^[\w-]{1,64}$/
const PROVIDER = /^[\w.-]{1,32}$/
/** harl 是 2025 年才有的；比这早的时间戳一定是坏数据 */
const EARLIEST = Date.UTC(2020, 0, 1)

class Bad extends Error {}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Bad()
}

/** 非负的安全整数 */
function count(v: unknown): number {
  check(typeof v === 'number' && Number.isSafeInteger(v) && v >= 0)
  return v
}

function rows(v: unknown): Record<string, unknown>[] {
  if (v === undefined) return []
  check(Array.isArray(v) && v.every(r => r && typeof r === 'object' && !Array.isArray(r)))
  return v as Record<string, unknown>[]
}

/** 桶的键：机器和小时。小时在线上是 ISO 时间，必须是整点，不能早得离谱，也不能在明天之后 */
function bucket(r: Record<string, unknown>, now: number) {
  check(typeof r.machine === 'string' && MACHINE.test(r.machine))
  check(typeof r.hour === 'string')
  const ms = Date.parse(r.hour)
  check(Number.isFinite(ms) && ms % 3_600_000 === 0 && ms >= EARLIEST && ms <= now + 86_400_000)
  return { machine: r.machine, hour: ms / 1000 }
}

function provider(v: unknown): string {
  check(typeof v === 'string' && PROVIDER.test(v))
  return v
}

/** 模型名各家写法不一，只要求不空、不太长、没有控制字符 */
function model(v: unknown): string {
  check(typeof v === 'string' && v.length >= 1 && v.length <= 128 && !/[\u0000-\u001F\u007F]/.test(v))
  return v
}

function parse(b: Record<string, unknown>, now: number) {
  const usage: UsageRow[] = rows(b.usage).map((r) => {
    const tokens = r.tokens
    check(tokens && typeof tokens === 'object')
    const t = tokens as Record<string, unknown>
    return {
      ...bucket(r, now),
      provider: provider(r.provider),
      model: model(r.model),
      steps: count(r.steps),
      input: count(t.input),
      output: count(t.output),
      cache_read: count(t.cache_read),
      cache_write: count(t.cache_write),
      cache_write_1h: count(t.cache_write_1h),
      reasoning: count(t.reasoning),
      model_ms: count(r.model_ms),
    }
  })
  const activity: ActivityRow[] = rows(b.activity).map(r => ({
    ...bucket(r, now),
    provider: provider(r.provider),
    sessions_started: count(r.sessions_started),
    turns: count(r.turns),
    tool_calls: count(r.tool_calls),
    tool_failures: count(r.tool_failures),
    wall_ms: count(r.wall_ms),
  }))
  // 现在什么都没有了的小时：只清空，不写入
  const empty = rows(b.empty).map(r => bucket(r, now))
  check(usage.length + activity.length <= MAX_ROWS)
  const perBucket = new Map<string, number>()
  for (const r of usage) perBucket.set(`${r.machine}|${r.hour}`, (perBucket.get(`${r.machine}|${r.hour}`) ?? 0) + 1)
  check([...perBucket.values()].every(n => n <= MAX_ROWS_PER_BUCKET))
  // 同一个主键出现两次：不是 rollup 造得出来的东西，写进去也会撞主键
  const keys = [...usage.map(r => `u|${r.machine}|${r.hour}|${r.provider}|${r.model}`), ...activity.map(r => `a|${r.machine}|${r.hour}|${r.provider}`)]
  check(new Set(keys).size === keys.length)
  return { statsV: count(b.stats_v), usage, activity, empty }
}

export async function ingestRoutes(c: Ctx): Promise<Response | null> {
  if (!at(c, 'POST', '/v1/ingest')) return null
  const t = await tokenIdentity(c)
  if (!t) return fail('unauthorized', 401)
  const slow = await limited(c, `ingest:${t.hash}`, 30)
  if (slow) return slow

  const text = await c.req.text()
  if (text.length > MAX_BYTES) return fail('too_large', 413)
  let b: Record<string, unknown>
  let parsed: ReturnType<typeof parse>
  try {
    b = JSON.parse(text) as Record<string, unknown>
    check(b && typeof b === 'object' && !Array.isArray(b))
    // 版本不认识就明说，客户端据此提示升级，而不是当成数据坏了
    if (b.schema !== SCHEMA) return fail('bad_schema')
    parsed = parse(b, c.now)
  }
  catch (e) {
    if (e instanceof Bad || e instanceof SyntaxError) return fail('bad_payload')
    throw e
  }

  const { statsV, usage, activity, empty } = parsed
  const all = new Map<string, { machine: string, hour: number }>()
  for (const r of [...usage, ...activity, ...empty]) all.set(`${r.machine}|${r.hour}`, { machine: r.machine, hour: r.hour })
  if (all.size > MAX_BUCKETS) return fail('too_many_hours', 413)

  // 每台机器收不收
  const states = new Map((await c.db.machineStates(t.user_id)).map(m => [m.id, m]))
  const dropped: { machine: string, reason: 'self_reported' | 'older_stats' }[] = []
  const accepted = new Set<string>()
  for (const machine of new Set([...all.values()].map(k => k.machine))) {
    const s = states.get(machine)
    if (machine === t.machine_id) accepted.add(machine)
    else if (s?.self_reported) dropped.push({ machine, reason: 'self_reported' })
    else if (s && statsV < s.stats_v) dropped.push({ machine, reason: 'older_stats' })
    else accepted.add(machine)
  }
  if (new Set([...states.keys(), ...accepted]).size > MAX_MACHINES) return fail('too_many_machines', 413)
  const keep = <T extends { machine: string }>(list: T[]) => list.filter(r => accepted.has(r.machine))
  const buckets = keep([...all.values()])
  if (buckets.length) await c.db.putBuckets(t.user_id, t.machine_id, statsV, [...accepted], buckets, keep(usage), keep(activity), c.now)
  // dropped 的机器客户端不用再推：那些数据由它自己（或口径更新的机器）负责
  return json({ hours: buckets.length, dropped })
}
