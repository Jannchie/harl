// 当前登录的账号，和所有改账号的操作。页面只调这里的函数，不直接碰 WebAuthn。
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from '@simplewebauthn/browser'
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { ref } from 'vue'
import type { Level, Me, SignedIn, Visibility } from './api'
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

/** 先用现有的通行密钥确认是本人，再创建新的：系统会弹两次 */
export async function addPasskey() {
  const o = await api<RegOptions>('POST', '/v1/me/passkeys/options', await assertion())
  await finishRegistration(o, '/v1/me/passkeys/verify')
}

export async function signOut() {
  await api('POST', '/v1/auth/logout', {})
  me.value = null
}

export async function deletePasskey(id: string) {
  me.value = await api<Me>('DELETE', `/v1/me/passkeys/${id}`, await assertion())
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

export async function deleteAccount() {
  await api('DELETE', '/v1/me', await assertion())
  me.value = null
}
