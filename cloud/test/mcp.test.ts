import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { Browser } from './kit.ts'
import { ORIGIN, Service } from './kit.ts'

const REDIRECT = 'https://claude.example/api/mcp/auth_callback'
const VERIFIER = 'v'.repeat(20) + '-verifier-of-at-least-43-characters'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const MACHINE = 'aaaa1111bbbb2222'

/** 一个原样的请求：OAuth 端点要表单编码，MCP 要看响应头 */
async function send(svc: Service, method: string, path: string, o: { form?: Record<string, string>, json?: unknown, bearer?: string, origin?: string, headers?: Record<string, string> } = {}) {
  const headers = new Headers(o.headers)
  let body: string | undefined
  if (o.form) {
    headers.set('content-type', 'application/x-www-form-urlencoded')
    body = new URLSearchParams(o.form).toString()
  }
  if (o.json !== undefined) {
    headers.set('content-type', 'application/json')
    headers.set('accept', 'application/json, text/event-stream')
    body = JSON.stringify(o.json)
  }
  if (o.bearer) headers.set('authorization', `Bearer ${o.bearer}`)
  if (o.origin) headers.set('origin', o.origin)
  const res = await svc.dispatch(ORIGIN + path, { method, headers, body })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
}

async function register(svc: Service, redirect_uris: string[] = [REDIRECT], extra: Record<string, unknown> = {}) {
  return send(svc, 'POST', '/oauth/register', { json: { client_name: 'Claude', redirect_uris, ...extra }, origin: 'https://claude.example' })
}

function authParams(clientId: string, extra: Record<string, string> = {}) {
  return { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 'st-1', resource: `${ORIGIN}/mcp`, ...extra }
}

/** 浏览器里允许，拿回跳转地址上的授权码 */
async function authorize(b: Browser, clientId: string, extra: Record<string, string> = {}, scope?: string[]) {
  const r = await b.post('/v1/oauth/approve', { params: authParams(clientId, extra), approve: true, ...(scope ? { scope } : {}) })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  const u = new URL(r.body.redirect)
  return { code: u.searchParams.get('code')!, url: u }
}

const exchange = (svc: Service, clientId: string, code: string, verifier = VERIFIER) =>
  send(svc, 'POST', '/oauth/token', { form: { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier }, origin: 'https://claude.example' })

/** 注册账号、注册客户端、授权、换令牌，一条龙 */
async function connected(svc: Service, scope?: string[]) {
  const b = svc.browser()
  await b.register('alice')
  const clientId = (await register(svc)).body.client_id as string
  const { code } = await authorize(b, clientId, {}, scope)
  const t = (await exchange(svc, clientId, code)).body
  return { b, clientId, access: t.access_token as string, refresh: t.refresh_token as string }
}

let rpcId = 0
async function rpc(svc: Service, token: string, method: string, params: unknown = {}) {
  return send(svc, 'POST', '/mcp', { json: { jsonrpc: '2.0', id: ++rpcId, method, params }, bearer: token })
}
async function call(svc: Service, token: string, name: string, args: unknown = {}) {
  return (await rpc(svc, token, 'tools/call', { name, arguments: args })).body.result
}

test('没带令牌：401 指向受保护资源的元数据，元数据指向授权服务器', async () => {
  const svc = new Service()
  const r = await send(svc, 'POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } })
  assert.equal(r.status, 401)
  assert.match(r.headers.get('www-authenticate')!, /^Bearer resource_metadata="https:\/\/harl\.test\/\.well-known\/oauth-protected-resource\/mcp", scope="read write"$/)
  assert.equal(r.headers.get('access-control-allow-origin'), '*')
  // 带了不对的令牌多一个 error
  assert.match((await send(svc, 'POST', '/mcp', { json: {}, bearer: 'harl_at_nope' })).headers.get('www-authenticate')!, /error="invalid_token"/)

  const prm = (await send(svc, 'GET', '/.well-known/oauth-protected-resource/mcp')).body
  assert.deepEqual([prm.resource, prm.authorization_servers], [`${ORIGIN}/mcp`, [ORIGIN]])
  assert.deepEqual((await send(svc, 'GET', '/.well-known/oauth-protected-resource')).body, prm)
  const as = (await send(svc, 'GET', '/.well-known/oauth-authorization-server')).body
  assert.equal(as.issuer, ORIGIN)
  assert.equal(as.authorization_endpoint, `${ORIGIN}/authorize`)
  assert.deepEqual(as.code_challenge_methods_supported, ['S256'])
  assert.equal(as.registration_endpoint, `${ORIGIN}/oauth/register`)

  // 预检
  const pre = await svc.dispatch(`${ORIGIN}/oauth/token`, { method: 'OPTIONS', headers: new Headers({ origin: 'https://x.example' }) })
  assert.equal(pre.status, 204)
  assert.match(pre.headers.get('access-control-allow-headers')!, /mcp-protocol-version/)
})

test('动态注册：只收合格的回调地址', async () => {
  const svc = new Service()
  const ok = await register(svc, [REDIRECT, 'http://127.0.0.1:33418/callback', 'cursor://anysphere.cursor-mcp/oauth/callback'])
  assert.equal(ok.status, 201)
  assert.match(ok.body.client_id, /^harl_client_/)
  assert.equal(ok.body.token_endpoint_auth_method, 'none')
  for (const bad of [['http://evil.example/cb'], ['javascript:alert(1)'], ['https://a.example/cb#frag'], [], ['not a url']]) {
    assert.equal((await register(svc, bad)).body.error, 'invalid_redirect_uri', JSON.stringify(bad))
  }
  assert.equal((await register(svc, [REDIRECT], { grant_types: ['client_credentials'] })).body.error, 'invalid_client_metadata')
})

test('授权：确认页看得到客户端和回调主机，允许后授权码只能用 PKCE 换一次', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const clientId = (await register(svc)).body.client_id

  // 没登录看不了
  assert.equal((await svc.browser().post('/v1/oauth/request', { params: authParams(clientId) })).status, 401)
  const info = await b.post('/v1/oauth/request', { params: authParams(clientId) })
  assert.deepEqual(info.body, { client: { name: 'Claude', uri: '' }, redirect_host: 'claude.example', scope: ['read', 'write'], known: false })
  // 跨站的确认请求不收：确认页背后的接口照常要本站的 Origin
  assert.equal((await svc.call('POST', '/v1/oauth/approve', b.cookie, { origin: 'https://evil.example', body: { params: authParams(clientId), approve: true } })).status, 403)

  // 客户端、回调地址不对：不跳回去
  assert.deepEqual((await b.post('/v1/oauth/request', { params: authParams('harl_client_nope') })).body, { error: 'unknown_client' })
  assert.deepEqual((await b.post('/v1/oauth/request', { params: authParams(clientId, { redirect_uri: 'https://evil.example/cb' }) })).body, { error: 'bad_redirect' })
  // 别的错误跳回客户端
  const plain = await b.post('/v1/oauth/request', { params: authParams(clientId, { code_challenge_method: 'plain' }) })
  assert.equal(plain.body.error, 'invalid_request')
  assert.equal(new URL(plain.body.redirect).searchParams.get('state'), 'st-1')
  assert.equal((await b.post('/v1/oauth/request', { params: authParams(clientId, { resource: 'https://other.example/mcp' }) })).body.error, 'invalid_target')

  // 拒绝
  const denied = await b.post('/v1/oauth/approve', { params: authParams(clientId), approve: false })
  assert.equal(new URL(denied.body.redirect).searchParams.get('error'), 'access_denied')

  const { code, url } = await authorize(b, clientId)
  assert.equal(url.origin + url.pathname, REDIRECT)
  assert.deepEqual([url.searchParams.get('state'), url.searchParams.get('iss')], ['st-1', ORIGIN])
  assert.equal((await exchange(svc, clientId, code, 'w'.repeat(50))).body.error, 'invalid_grant')
  // 校验失败也已经用掉了
  assert.equal((await exchange(svc, clientId, code)).body.error, 'invalid_grant')

  const again = await authorize(b, clientId)
  const t = await exchange(svc, clientId, again.code)
  assert.equal(t.status, 200)
  assert.match(t.body.access_token, /^harl_at_/)
  assert.match(t.body.refresh_token, /^harl_rt_/)
  assert.deepEqual([t.body.token_type, t.body.expires_in, t.body.scope], ['Bearer', 3600, 'read write'])
  assert.equal((await exchange(svc, clientId, again.code)).body.error, 'invalid_grant')
  // 之前允许过
  assert.equal((await b.post('/v1/oauth/request', { params: authParams(clientId) })).body.known, true)

  // 过期
  const late = await authorize(b, clientId)
  svc.advance(5 * 60_000)
  assert.equal((await exchange(svc, clientId, late.code)).body.error, 'invalid_grant')
})

test('本机回环的回调地址：端口每次可以不一样', async () => {
  const svc = new Service()
  const b = svc.browser()
  await b.register('alice')
  const clientId = (await register(svc, ['http://127.0.0.1:1234/callback'])).body.client_id
  const r = await b.post('/v1/oauth/approve', { params: { ...authParams(clientId), redirect_uri: 'http://127.0.0.1:50999/callback' }, approve: true })
  assert.match(r.body.redirect, /^http:\/\/127\.0\.0\.1:50999\/callback\?code=/)
  assert.equal((await b.post('/v1/oauth/request', { params: { ...authParams(clientId), redirect_uri: 'http://127.0.0.1:50999/other' } })).body.error, 'bad_redirect')
})

test('MCP：握手、工具列表、读账号和汇总', async () => {
  const svc = new Service()
  const { b, access } = await connected(svc)
  const machineToken = await svc.machineToken(b, MACHINE)
  const sample = JSON.parse(readFileSync(new URL('../contract/upload.sample.json', import.meta.url), 'utf8').replaceAll('sample-machine', MACHINE))
  assert.equal((await svc.cli('POST', '/v1/ingest', { bearer: machineToken, body: sample })).status, 200)

  const init = await rpc(svc, access, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(init.status, 200)
  assert.equal(init.body.result.protocolVersion, '2025-06-18')
  assert.deepEqual(init.body.result.capabilities, { tools: { listChanged: false } })
  assert.equal((await rpc(svc, access, 'initialize', { protocolVersion: '1999-01-01' })).body.result.protocolVersion, '2025-11-25')
  // 通知：202，没有正文
  const note = await send(svc, 'POST', '/mcp', { json: { jsonrpc: '2.0', method: 'notifications/initialized' }, bearer: access })
  assert.deepEqual([note.status, note.body], [202, null])
  assert.equal((await send(svc, 'GET', '/mcp', { bearer: access })).status, 405)
  assert.equal((await rpc(svc, access, 'resources/list')).body.error.code, -32601)

  const tools = (await rpc(svc, access, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name)
  assert.deepEqual(tools, ['get_account', 'get_summary', 'get_embed', 'list_apps', 'set_visibility', 'reset_read_key', 'rename_machine', 'delete_machine', 'revoke_app'])

  const account = await call(svc, access, 'get_account')
  assert.equal(account.structuredContent.user.username, 'alice')
  assert.equal(account.structuredContent.profile_url, `${ORIGIN}/u/alice`)
  assert.deepEqual(JSON.parse(account.content[0].text), account.structuredContent)
  assert.deepEqual(account.structuredContent.machines.map((m: { id: string }) => m.id), [MACHINE])

  const summary = (await call(svc, access, 'get_summary', { range: 'all' })).structuredContent
  assert.equal(summary.viewer, 'owner')
  assert.deepEqual(summary.facets, ['totals', 'models', 'providers', 'activity'])
  assert.equal(summary.totals.sessions, 2)
  // 和网页上本人看到的是同一份
  const web = (await b.get('/v1/users/alice/summary?range=all')).body
  assert.deepEqual(summary.totals, web.totals)

  // 以访客身份看：全是私有的，什么都没有
  assert.deepEqual((await call(svc, access, 'get_summary', { range: 'all', as_public: true })).structuredContent.facets, [])
  assert.equal((await call(svc, access, 'get_summary', { range: 'nope' })).isError, true)
  assert.equal((await call(svc, access, 'get_summary', { username: 'nobody' })).isError, true)
  assert.equal((await rpc(svc, access, 'tools/call', { name: 'nope' })).body.error.code, -32602)
})

test('MCP：改可见性、只读 key、嵌入地址、机器', async () => {
  const svc = new Service()
  const { b, access } = await connected(svc)
  await svc.machineToken(b, MACHINE)

  const badge = (await call(svc, access, 'get_embed', { kind: 'badge', name: 'tokens', range: '7d' })).structuredContent
  assert.equal(badge.visible_to, 'private')
  assert.equal(badge.url, `${ORIGIN}/badge/alice/tokens.svg?range=7d`)
  assert.equal(badge.markdown, `[![harl tokens](${ORIGIN}/badge/alice/tokens.svg?range=7d)](${ORIGIN}/u/alice)`)
  assert.equal(badge.notes.length, 1)

  // 合并进现有的设置；别的面不能比合计更开放
  assert.equal((await call(svc, access, 'set_visibility', { facets: { models: 'public' } })).isError, true)
  const v = (await call(svc, access, 'set_visibility', { facets: { totals: 'public', activity: 'link' } })).structuredContent
  assert.deepEqual(v.visibility, { totals: 'public', models: 'private', providers: 'private', activity: 'link' })
  assert.deepEqual((await b.get('/v1/me')).body.visibility, v.visibility)
  assert.equal((await call(svc, access, 'set_visibility', { projects: { nope: 'public' } })).isError, true)

  // 凭链接的卡片：还没有 key 时提示先生成
  const noKey = (await call(svc, access, 'get_embed', { kind: 'card', name: 'trend' })).structuredContent
  assert.equal(noKey.visible_to, 'link')
  assert.match(noKey.notes[0], /reset_read_key/)
  const key = (await call(svc, access, 'reset_read_key')).structuredContent.read_key
  const card = (await call(svc, access, 'get_embed', { kind: 'card', name: 'trend', theme: 'light' })).structuredContent
  assert.equal(card.url, `${ORIGIN}/card/alice/trend.svg?theme=light&key=${key}`)
  assert.deepEqual(card.notes, [])
  assert.equal((await call(svc, access, 'get_embed', { kind: 'badge', name: 'heatmap' })).isError, true)

  assert.equal((await call(svc, access, 'rename_machine', { machine_id: MACHINE, name: '  laptop ' })).structuredContent.name, 'laptop')
  assert.equal((await call(svc, access, 'rename_machine', { machine_id: 'nope', name: 'x' })).isError, true)
  assert.equal((await call(svc, access, 'delete_machine', { machine_id: MACHINE })).isError, undefined)
  assert.deepEqual((await b.get('/v1/me')).body.machines, [])
})

test('只给了 read 的令牌：看不到也调不了改东西的工具', async () => {
  const svc = new Service()
  const { access } = await connected(svc, ['read'])
  const tools = (await rpc(svc, access, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name)
  assert.deepEqual(tools, ['get_account', 'get_summary', 'get_embed', 'list_apps'])
  const r = await call(svc, access, 'reset_read_key')
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /write scope/)
})

test('刷新令牌：每次换新的，旧的再来就吊销整个授权', async () => {
  const svc = new Service()
  const { clientId, access, refresh } = await connected(svc)
  const refreshWith = (token: string, client = clientId) => send(svc, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: token, client_id: client } })

  assert.equal((await refreshWith(refresh, 'harl_client_other')).body.error, 'invalid_grant')
  const r1 = await refreshWith(refresh)
  assert.equal(r1.status, 200)
  assert.notEqual(r1.body.refresh_token, refresh)
  // 旧的访问令牌到期前照样能用
  assert.equal((await rpc(svc, access, 'ping')).status, 200)
  assert.equal((await rpc(svc, r1.body.access_token, 'ping')).status, 200)

  // 范围只能缩小
  const r2 = await send(svc, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: clientId, scope: 'read' } })
  assert.equal(r2.body.scope, 'read')

  // 用过的刷新令牌又来了：整个授权作废，所有令牌都失效
  assert.equal((await refreshWith(refresh)).body.error, 'invalid_grant')
  assert.equal((await rpc(svc, r2.body.access_token, 'ping')).status, 401)
  assert.equal((await refreshWith(r2.body.refresh_token)).body.error, 'invalid_grant')
})

test('访问令牌过期、设置页吊销、吊销端点、删号', async () => {
  const svc = new Service()
  const { b, clientId, access, refresh } = await connected(svc)
  svc.advance(3600_000)
  assert.equal((await rpc(svc, access, 'ping')).status, 401)
  const t = (await send(svc, 'POST', '/oauth/token', { form: { grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId } })).body

  const apps = (await b.get('/v1/me/apps')).body.apps
  assert.equal(apps.length, 1)
  assert.deepEqual([apps[0].name, apps[0].redirect_host, apps[0].scope], ['Claude', 'claude.example', ['read', 'write']])
  assert.equal((await call(svc, t.access_token, 'list_apps')).structuredContent.apps[0].current, true)
  assert.equal((await b.call('DELETE', `/v1/me/apps/${apps[0].id}`)).body.apps.length, 0)
  assert.equal((await rpc(svc, t.access_token, 'ping')).status, 401)
  assert.equal((await b.call('DELETE', `/v1/me/apps/${apps[0].id}`)).status, 404)

  // 吊销端点：刷新令牌连同整个授权
  const { code } = await authorize(b, clientId)
  const t2 = (await exchange(svc, clientId, code)).body
  assert.equal((await send(svc, 'POST', '/oauth/revoke', { form: { token: t2.refresh_token, client_id: clientId } })).status, 200)
  assert.equal((await rpc(svc, t2.access_token, 'ping')).status, 401)

  // 删号：令牌一起没了
  const { code: c3 } = await authorize(b, clientId)
  const t3 = (await exchange(svc, clientId, c3)).body
  assert.equal((await b.call('DELETE', '/v1/me', await b.assertion())).status, 200)
  assert.equal((await rpc(svc, t3.access_token, 'ping')).status, 401)
})
