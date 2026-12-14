// 当前登录的账号，和所有改账号的操作。页面只调这里的函数，不直接碰 WebAuthn 和 GitHub 的跳转。
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { ref } from 'vue'
import type { AppInfo, Level, Me, SignedIn, Visibility } from './api'
import { ApiError, api } from './api'

/** null：没登录；undefined：还没问过服务端 */
export const me = ref<Me | null | undefined>(undefined)

export const passkeysSupported = browserSupportsWebAuthn()

interface RegOptions {
  flowId: string
  options: PublicKeyCredentialCreationOptionsJSON
}
interface AuthOptions {
  flowId: string
  options: PublicKeyCredentialRequestOptionsJSON
}

// 这台设备用过的通行密钥：登录时指定它们，系统直接用本机验证，不弹"插入安全密钥"
const KNOWN = 'harl:passkeys'

function known(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KNOWN) ?? '[]')
    return Array.isArray(v) ? v.map(String) : []
  } catch {
    return []
  }
}

function remember(id: string) {
  try {
    localStorage.setItem(KNOWN, JSON.stringify([id, ...known().filter((k) => k !== id)].slice(0, 10)))
  } catch {
    // 拿不到 storage 就每次让系统自己挑
  }
}

/** 新通行密钥的名字：这台设备的系统和浏览器，方便在列表里认出来 */
function deviceLabel() {
  const ua = navigator.userAgent
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : ''
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ''
  return [os, browser].filter(Boolean).join(' · ')
}

function signedIn(r: SignedIn) {
  remember(r.credId)
  const { credId: _, recovery, ...rest } = r
  me.value = rest
  return recovery ?? null
}

let loading: Promise<void> | null = null

/** 问一次服务端现在是谁；路由守卫每次导航都调，只有第一次真的发请求 */
export function ensureLoaded(): Promise<void> {
  loading ??= (async () => {
    try {
      me.value = await api<Me>('GET', '/v1/me')
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== 'unauthorized') {
        loading = null
        throw e
      }
      me.value = null
    }
  })()
  return loading
}

/** 一次通行密钥断言：登录，以及加、删通行密钥和删号前的确认都用它 */
async function assertion() {
  const o = await api<AuthOptions>('POST', '/v1/auth/passkey/login/options', { credIds: known() })
  return { flowId: o.flowId, response: await startAuthentication({ optionsJSON: o.options }) }
}

/**
 * 敏感操作前的确认：有通行密钥就当场断言一次；只用 GitHub 的账号什么都不带，靠刚做过的 GitHub 确认
 * （没做过服务端回 reauth_required，页面再调 reauthWithGithub）
 */
async function proof() {
  return me.value?.passkeys.length ? assertion() : {}
}

export async function signIn() {
  signedIn(await api<SignedIn>('POST', '/v1/auth/passkey/login/verify', await assertion()))
}

/** 创建通行密钥并完成 verify 这一步；返回恢复码（注册、恢复才有） */
async function finishRegistration(o: RegOptions, verifyPath: string) {
  const response = await startRegistration({ optionsJSON: o.options })
  return signedIn(await api<SignedIn>('POST', verifyPath, { flowId: o.flowId, response, label: deviceLabel() }))
}

export async function register(username: string) {
  const o = await api<RegOptions>('POST', '/v1/auth/passkey/register/options', { username })
  return (await finishRegistration(o, '/v1/auth/passkey/register/verify'))!
}

export async function recover(username: string, code: string) {
  const o = await api<RegOptions>('POST', '/v1/auth/recover/options', { username, code })
  return (await finishRegistration(o, '/v1/auth/recover/verify'))!
}

/** 先确认是本人，再创建新的；只用 GitHub 的账号加第一把时返回恢复码 */
export async function addPasskey() {
  const o = await api<RegOptions>('POST', '/v1/me/passkeys/options', await proof())
  return finishRegistration(o, '/v1/me/passkeys/verify')
}

// ---------- GitHub ----------

/** 服务端配没配 GitHub 登录 */
export async function githubEnabled() {
  try {
    return (await api<{ github: boolean }>('GET', '/v1/auth/config')).github
  } catch {
    return false
  }
}

const go = (path: string, next: string) => location.assign(`${path}&next=${encodeURIComponent(next)}`)

/** 去 GitHub 登录（没有账号的回来挑用户名） */
export function githubSignIn(next: string) {
  go('/v1/auth/github/start?purpose=login', next)
}

/** 去 GitHub 重新确认身份，回到当前页面；5 分钟内可以做一次敏感操作 */
export function reauthWithGithub() {
  go('/v1/auth/github/start?purpose=reauth', location.pathname)
}

/** 认过 GitHub、等着挑用户名的那一步 */
export function githubPending() {
  return api<{ login: string; suggested: string }>('GET', '/v1/auth/github/signup')
}

export async function githubSignUp(username: string) {
  me.value = await api<Me>('POST', '/v1/auth/github/signup', { username })
}

export async function linkGithub() {
  const r = await api<{ url: string }>('POST', '/v1/me/github/link', { ...(await proof()), next: location.pathname })
  location.assign(r.url)
}

export async function unlinkGithub() {
  me.value = await api<Me>('DELETE', '/v1/me/github', await proof())
}

export async function setGithubShown(shown: boolean) {
  me.value = await api<Me>('PATCH', '/v1/me', { github_shown: shown })
}

export async function signOut() {
  await api('POST', '/v1/auth/logout', {})
  me.value = null
}

export async function deletePasskey(id: string) {
  me.value = await api<Me>('DELETE', `/v1/me/passkeys/${id}`, await proof())
}

export async function renameMachine(id: string, name: string) {
  me.value = await api<Me>('PATCH', `/v1/me/machines/${id}`, { name })
}

export async function deleteMachine(id: string) {
  me.value = await api<Me>('DELETE', `/v1/me/machines/${id}`)
}

export async function setVisibility(visibility: Visibility) {
  me.value = await api<Me>('PATCH', '/v1/me', { visibility })
}

export async function setProjectLevel(name: string, level: Level) {
  me.value = await api<Me>('PATCH', '/v1/me', { projects: { [name]: level } })
}

/** 生成或重置只读 key：带着旧 key 的链接全部失效 */
export async function resetReadKey() {
  me.value = await api<Me>('POST', '/v1/me/read-key', {})
}

/** 授权过的应用（MCP 客户端） */
export async function listApps() {
  return (await api<{ apps: AppInfo[] }>('GET', '/v1/me/apps')).apps
}

/** 断开一个应用，回剩下的 */
export async function revokeApp(id: number) {
  return (await api<{ apps: AppInfo[] }>('DELETE', `/v1/me/apps/${id}`)).apps
}

export async function deleteAccount() {
  await api('DELETE', '/v1/me', await proof())
  me.value = null
}
