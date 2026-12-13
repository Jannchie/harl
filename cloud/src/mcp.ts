// MCP 服务器：`POST /mcp`，Streamable HTTP 传输的无状态用法——每个请求是一条 JSON-RPC 消息，直接回 JSON，
// 不开 SSE 流、不发会话 id。凭据是 auth/oauth.ts 发的访问令牌；没带或不对回 401，
// `WWW-Authenticate` 指向受保护资源的元数据，客户端顺着它走完授权（见 oauth.ts 开头）。
//
// 工具做的事和网页一样，走的是同一批函数：汇总是 read/routes.ts 的 publicSummary，改可见性是 account.ts 的
// updateSettings。令牌只有 read / write 两个范围；没有 write 的令牌看不到改东西的工具。

import { me, machineName, updateSettings } from './auth/account.ts'
import type { Scope } from './auth/oauth.ts'
import { appsOf, resourceMetadataOf, SCOPES } from './auth/oauth.ts'
import type { Ctx } from './auth/session.ts'
import type { OAuthIdentity } from './db.ts'
import { bearer, json, randomToken, sha256 } from './http.ts'
import { METRIC_FACET, METRICS } from './read/badge.ts'
import type { Metric } from './read/badge.ts'
import { CARD_FACETS, CARDS, LANGS, THEMES } from './read/card.ts'
import type { CardKind } from './read/card.ts'
import { tzSeconds } from './read/range.ts'
import { BUSY, publicSummary } from './read/routes.ts'
import type { Facet, Level, Viewer } from './read/visibility.ts'
import { FACETS, LEVELS, levelVisible, parseLevel, parseVisibility, projectVisibility, validVisibility } from './read/visibility.ts'

/** 认得的协议版本，新的在前；客户端要的不在里面就回最新的，由它决定还连不连 */
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const SERVER_INFO = { name: 'harl-cloud', title: 'harl cloud', version: '1.0.0' }

const INSTRUCTIONS = `harl cloud keeps hourly totals of the user's AI coding agent usage (Claude Code, Codex and others), uploaded by the local harl client: tokens, equivalent API cost (not a bill), sessions, turns, tool calls, wall time, and lines/characters changed by edit tools. It never holds prompts, code or file paths.
Figures are grouped in facets — totals, models, providers, activity — and each facet, and each named project, is private, link (visible with the read key) or public. No facet may be more open than totals.
Start with get_account to see the username, machines, projects and visibility; use get_summary for numbers over a range; use get_embed to produce badge or card markdown for a README.`

// ---------- JSON-RPC ----------

type Id = string | number
interface RpcRequest { jsonrpc: '2.0', id?: Id, method?: string, params?: Record<string, unknown> }

const rpcResult = (id: Id, result: unknown) => json({ jsonrpc: '2.0', id, result })
const rpcError = (id: Id | null, code: number, message: string, status = 200) => json({ jsonrpc: '2.0', id, error: { code, message } }, status)

/** 工具执行中给调用方看的错误：变成 `isError` 的结果，模型能读到原因 */
class ToolError extends Error {}

// ---------- 工具 ----------

interface Tool {
  name: string
  title: string
  description: string
  scope: Scope
  inputSchema: Record<string, unknown>
  annotations: { readOnlyHint: boolean, destructiveHint?: boolean, idempotentHint?: boolean, openWorldHint: false }
  run: (c: Ctx, who: OAuthIdentity, args: Record<string, unknown>) => Promise<unknown>
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })
const str = (description: string, extra: Record<string, unknown> = {}) => ({ type: 'string', description, ...extra })
const levelSchema = { type: 'string', enum: LEVELS }

const RANGE_DOC = 'Time range: 7d, 30d, 90d, 365d (the last N local days including today), all, a month like 2026-11, or an ISO week like 2026-W48. Default 30d.'

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') throw new ToolError(`${key} must be a string`)
  return v
}

/** 一个嵌入（徽章或卡片）实际对谁可见：它要的几个面里最严的那个级别 */
function embedLevel(levels: Record<Facet, Level>, facets: Facet[]): Level {
  return facets.map(f => levels[f]).reduce((a, b) => (LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b))
}

const TOOLS: Tool[] = [
  {
    name: 'get_account',
    title: 'Account',
    description: 'The signed-in harl cloud account: username, visibility of each facet, named projects and their visibility, the read key for link-visible embeds, linked GitHub, machines (with hours of data and whether they still hold an upload token), passkey labels, and an overview of the uploaded data. Times are unix milliseconds except uploaded.first_hour / last_hour (unix seconds).',
    scope: 'read',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, who) => {
      const m = await me(c, who.user_id)
      if (!m) throw new ToolError('account not found')
      return { ...m, profile_url: `${c.origin}/u/${m.user.username}` }
    },
  },
  {
    name: 'get_summary',
    title: 'Usage summary',
    description: 'Usage totals over a time range: tokens, equivalent API cost in USD, sessions, turns, tool calls, wall time, lines and characters changed, the previous period for comparison, per-model and per-harness breakdowns, per-day rows and a weekday x hour heatmap. Own account sees everything; another user\'s summary only has the facets that user made public. Pass project to count one named project only.',
    scope: 'read',
    inputSchema: obj({
      range: str(RANGE_DOC),
      tz: { type: 'integer', description: 'Local UTC offset in minutes that decides where a day starts, e.g. 480 for UTC+8, -300 for UTC-5. Default 0.' },
      project: str('A named project (see get_account projects). Omit for the whole account.'),
      username: str('Another user to read; omit for yourself.'),
      as_public: { type: 'boolean', description: 'Own account only: show what anonymous visitors see.' },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      const asked = optString(args, 'username')?.toLowerCase()
      const own = !asked || asked === who.username
      const user = own ? await c.db.userById(who.user_id) : await c.db.userByName(asked)
      if (!user) throw new ToolError('no such user')
      const viewer: Viewer = own && args.as_public !== true ? 'owner' : 'anon'
      const projects = await c.db.projectsOf(user.id)
      const tz = typeof args.tz === 'number' ? tzSeconds(String(args.tz)) : 0
      const s = await publicSummary(c, user, viewer, optString(args, 'range') ?? '30d', { own, projects, project: optString(args, 'project') ?? null, tz })
      if (s === BUSY) throw new ToolError('rate limited: too many summaries for this account in the last minute, try again shortly')
      if (!s) throw new ToolError('bad range (visitors who cannot see the activity facet may only ask 7d, 30d, 90d, 365d or all)')
      return {
        user: { username: user.username },
        viewer,
        projects: projects.filter(p => levelVisible(parseLevel(p.level), viewer)).map(p => p.name),
        ...s,
      }
    },
  },
  {
    name: 'get_embed',
    title: 'Badge or card',
    description: `Markdown and HTML for a badge or SVG card of the signed-in account, ready to paste into a README, plus who can see it. Badges: ${METRICS.join(', ')}. Cards: ${CARDS.join(', ')}. A link-visible embed carries the read key; a private one renders as "private" until its facet is made public or link.`,
    scope: 'read',
    inputSchema: obj({
      kind: { type: 'string', enum: ['badge', 'card'] },
      name: str('Badge metric or card kind.', { enum: [...new Set([...METRICS, ...CARDS])] }),
      project: str('A named project; omit for the whole account.'),
      range: str(RANGE_DOC.replace(' Default 30d.', ' Default 30d (365d for heatmap; trend ignores it).')),
      theme: { type: 'string', enum: THEMES, description: 'Card theme. Default dark.' },
      lang: { type: 'string', enum: LANGS, description: 'Language of the labels. Default en.' },
      style: str('Badge style passed to shields: flat, flat-square, plastic, for-the-badge, social.'),
    }, ['kind', 'name']),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      const kind = args.kind
      const name = String(args.name ?? '')
      if (kind === 'badge' ? !(METRICS as readonly string[]).includes(name) : kind === 'card' ? !(CARDS as readonly string[]).includes(name) : true) throw new ToolError('unknown kind or name')
      const user = await c.db.userById(who.user_id)
      if (!user) throw new ToolError('account not found')
      const account = parseVisibility(user.visibility)
      const projectName = optString(args, 'project')
      let levels = account
      let project: string | null = null
      if (projectName) {
        const p = (await c.db.projectsOf(user.id)).find(x => x.name.toLowerCase() === projectName.toLowerCase())
        if (!p) throw new ToolError('no such project')
        levels = projectVisibility(account, parseLevel(p.level))
        project = p.name
      }
      const facets = kind === 'badge' ? [METRIC_FACET[name as Metric]] : CARD_FACETS[name as CardKind]
      const level = embedLevel(levels, facets)
      const u = new URL(`/${kind}/${user.username}/${name}.svg`, c.origin)
      if (project) u.searchParams.set('project', project)
      const range = optString(args, 'range')
      if (range) u.searchParams.set('range', range)
      if (kind === 'card' && args.theme) u.searchParams.set('theme', String(args.theme))
      if (args.lang) u.searchParams.set('lang', String(args.lang))
      if (kind === 'badge' && args.style) u.searchParams.set('style', String(args.style))
      const notes: string[] = []
      if (level === 'link') {
        if (user.read_key) u.searchParams.set('key', user.read_key)
        else notes.push('This embed is link-visible but the account has no read key yet: call reset_read_key, then ask again.')
      }
      if (level === 'private') notes.push(`The ${facets.join(' / ')} facet is private${project ? ' for this project' : ''}: the image shows "private" until set_visibility makes it link or public.`)
      const href = new URL(`/u/${user.username}`, c.origin)
      if (project) href.searchParams.set('project', project)
      const alt = `harl ${name}`
      return {
        url: u.toString(),
        markdown: `[![${alt}](${u})](${href})`,
        html: `<a href="${href}"><img src="${u}" alt="${alt}"></a>`,
        visible_to: level,
        notes,
      }
    },
  },
  {
    name: 'list_apps',
    title: 'Connected apps',
    description: 'Apps (MCP clients) the user has authorized to use harl cloud, with the redirect host their tokens go to, granted scopes and when each was last used (unix ms).',
    scope: 'read',
    inputSchema: obj({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (c, who) => ({ apps: (await appsOf(c, who.user_id)).map(a => ({ ...a, current: a.id === who.grant_id })) }),
  },
  {
    name: 'set_visibility',
    title: 'Set visibility',
    description: 'Change who can see what. facets: levels for totals / models / providers / activity, merged into the current settings (no facet may be more open than totals). projects: project name -> level, only the named ones change; a project\'s level is the level of its totals, its other facets never exceed the account\'s. github_shown: show the linked GitHub on the public profile. Public pages and embeds are cached for up to 5 minutes.',
    scope: 'write',
    inputSchema: obj({
      facets: obj(Object.fromEntries(FACETS.map(f => [f, levelSchema]))),
      projects: { type: 'object', additionalProperties: levelSchema },
      github_shown: { type: 'boolean' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      const b: Record<string, unknown> = {}
      if (args.facets !== undefined) {
        if (!args.facets || typeof args.facets !== 'object') throw new ToolError('facets must be an object')
        const user = await c.db.userById(who.user_id)
        if (!user) throw new ToolError('account not found')
        const merged = { ...parseVisibility(user.visibility), ...(args.facets as Record<string, unknown>) }
        if (!validVisibility(merged)) throw new ToolError('invalid facets: levels are private, link or public, and no facet may be more open than totals')
        b.visibility = merged
      }
      if (args.projects !== undefined) b.projects = args.projects
      if (args.github_shown !== undefined) b.github_shown = args.github_shown
      const err = await updateSettings(c, who.user_id, b)
      if (err === 'not_found') throw new ToolError('no such project (see get_account projects)')
      if (err) throw new ToolError('invalid settings: give facets, projects or github_shown with levels private, link or public')
      const m = (await me(c, who.user_id))!
      return { visibility: m.visibility, projects: m.projects, github_shown: m.github?.shown ?? null }
    },
  },
  {
    name: 'reset_read_key',
    title: 'Reset read key',
    description: 'Create the read key, or replace it: every link that carries the old key (link-visible badges, cards and profile links) stops working.',
    scope: 'write',
    inputSchema: obj({}),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: async (c, who) => {
      const key = randomToken(18)
      await c.db.setReadKey(who.user_id, key)
      return { read_key: key }
    },
  },
  {
    name: 'rename_machine',
    title: 'Rename machine',
    description: 'Rename one of the account\'s machines (up to 40 characters).',
    scope: 'write',
    inputSchema: obj({ machine_id: str('Machine id from get_account machines.'), name: str('New name.') }, ['machine_id', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      const name = machineName(args.name)
      if (!name) throw new ToolError('name is empty')
      if (!(await c.db.renameMachine(who.user_id, String(args.machine_id ?? ''), name))) throw new ToolError('no such machine')
      return { ok: true, machine_id: args.machine_id, name }
    },
  },
  {
    name: 'delete_machine',
    title: 'Delete machine',
    description: 'Delete a machine: all statistics it uploaded are removed and its upload token is revoked. Cannot be undone; the machine can sign in again with harl cloud login and re-upload what it still has locally.',
    scope: 'write',
    inputSchema: obj({ machine_id: str('Machine id from get_account machines.') }, ['machine_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      const id = String(args.machine_id ?? '')
      if (!(await c.db.hasMachine(who.user_id, id))) throw new ToolError('no such machine')
      await c.db.deleteMachine(who.user_id, id)
      return { ok: true, deleted: id }
    },
  },
  {
    name: 'revoke_app',
    title: 'Revoke app',
    description: 'Revoke an authorized app (see list_apps): its tokens stop working at once. Revoking the current app disconnects this session.',
    scope: 'write',
    inputSchema: obj({ app_id: { type: 'integer', description: 'App id from list_apps.' } }, ['app_id']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    run: async (c, who, args) => {
      if (!(await c.db.revokeOAuthGrant(Number(args.app_id), who.user_id))) throw new ToolError('no such app')
      return { ok: true, revoked: args.app_id }
    },
  },
]

const scopesOf = (who: OAuthIdentity) => who.scope.split(' ') as Scope[]
const toolsFor = (who: OAuthIdentity) => TOOLS.filter(t => scopesOf(who).includes(t.scope))

// ---------- 传输 ----------

/** 没带令牌或令牌不对：401，告诉客户端去哪拿 */
function unauthorized(c: Ctx, invalid: boolean) {
  const params = [`resource_metadata="${resourceMetadataOf(c)}"`, `scope="${SCOPES.join(' ')}"`]
  if (invalid) params.unshift('error="invalid_token"')
  return json({ error: invalid ? 'invalid_token' : 'unauthorized' }, 401, { 'www-authenticate': `Bearer ${params.join(', ')}` })
}

async function identify(c: Ctx): Promise<OAuthIdentity | null> {
  const token = bearer(c.req)
  if (!token) return null
  const who = await c.db.oauthIdentity(await sha256(token), c.now)
  if (who) await c.db.touchOAuthGrant(who.grant_id, c.now)
  return who
}

async function dispatch(c: Ctx, who: OAuthIdentity, msg: RpcRequest & { id: Id, method: string }): Promise<Response> {
  const p = msg.params ?? {}
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : ''
      return rpcResult(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return rpcResult(msg.id, {})
    case 'tools/list':
      return rpcResult(msg.id, { tools: toolsFor(who).map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) })
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === p.name)
      if (!tool) return rpcError(msg.id, -32602, `unknown tool: ${String(p.name)}`)
      const args = p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? (p.arguments as Record<string, unknown>) : {}
      if (!scopesOf(who).includes(tool.scope)) {
        return rpcResult(msg.id, { content: [{ type: 'text', text: `This app was authorized without the ${tool.scope} scope. Reconnect harl cloud and allow changes to use ${tool.name}.` }], isError: true })
      }
      try {
        const out = await tool.run(c, who, args)
        return rpcResult(msg.id, { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out })
      }
      catch (e) {
        if (e instanceof ToolError) return rpcResult(msg.id, { content: [{ type: 'text', text: e.message }], isError: true })
        throw e
      }
    }
    default:
      return rpcError(msg.id, -32601, `method not found: ${msg.method}`)
  }
}

export async function mcpRoutes(c: Ctx): Promise<Response | null> {
  if (c.url.pathname !== '/mcp') return null
  const who = await identify(c)
  if (!who) return unauthorized(c, !!bearer(c.req))
  // 无状态：没有给服务器推消息用的 SSE 流，也没有会话可以结束
  if (c.req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })

  let msg: unknown
  try {
    msg = await c.req.json()
  }
  catch {
    return rpcError(null, -32700, 'parse error', 400)
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || (msg as RpcRequest).jsonrpc !== '2.0') return rpcError(null, -32600, 'invalid request', 400)
  const m = msg as RpcRequest
  // 通知（没有 id）和客户端发来的应答（没有 method）：收下，没有要回的
  if (m.id === undefined || m.id === null || typeof m.method !== 'string') return new Response(null, { status: 202 })
  return dispatch(c, who, m as RpcRequest & { id: Id, method: string })
}
