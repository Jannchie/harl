// 通行密钥（WebAuthn）的四步：注册选项 / 校验注册、登录选项 / 校验登录。挑战存在 flows 表里，取一次就作废。
// 通行密钥是唯一的登录凭据，所以要求用户验证（指纹、面容、PIN）：光是拿到设备不够。

import type { AuthenticationResponseJSON, AuthenticatorTransport, RegistrationResponseJSON, WebAuthnCredential } from '@simplewebauthn/server'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import type { Flow, FlowKind } from '../db.ts'
import { hexToBytes, json, randomToken } from '../http.ts'
import type { Ctx } from './session.ts'

const FLOW_MS = 5 * 60_000

function rpID(c: Ctx) {
  return new URL(c.origin).hostname
}

function transportsOf(json: string): AuthenticatorTransport[] {
  return JSON.parse(json) as AuthenticatorTransport[]
}

async function newFlow(c: Ctx, f: Pick<Flow, 'kind' | 'challenge'> & Partial<Flow>) {
  const id = randomToken(16)
  await c.db.putFlow({ username: null, webauthn_id: null, user_id: null, ...f, id, expires_at: c.now + FLOW_MS })
  return id
}

/** 创建通行密钥的选项，并登记这次流程。exclude 是这个账号已有的凭证：同一个认证器不重复登记 */
export async function registrationOptions(
  c: Ctx,
  flow: { kind: FlowKind, username?: string, user_id?: number },
  user: { name: string, webauthnId: string },
  exclude: { id: string, transports: string }[] = [],
): Promise<Response> {
  const options = await generateRegistrationOptions({
    rpName: 'harl',
    rpID: rpID(c),
    userName: user.name,
    userID: hexToBytes(user.webauthnId),
    attestationType: 'none',
    excludeCredentials: exclude.map(e => ({ id: e.id, transports: transportsOf(e.transports) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    // 优先存在本机（Windows Hello、面容、指纹），别一上来就让人插 USB 安全密钥
    preferredAuthenticatorType: 'localDevice',
  })
  const flowId = await newFlow(c, {
    kind: flow.kind,
    challenge: options.challenge,
    username: flow.username ?? null,
    webauthn_id: flow.kind === 'register' ? user.webauthnId : null,
    user_id: flow.user_id ?? null,
  })
  return json({ flowId, options })
}

/** 校验创建通行密钥的结果，通过返回凭证 */
export async function verifyRegistration(c: Ctx, flow: Flow, response: unknown): Promise<WebAuthnCredential | null> {
  try {
    const v = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: flow.challenge,
      expectedOrigin: c.origin,
      expectedRPID: rpID(c),
    })
    return v.verified ? v.registrationInfo.credential : null
  }
  catch {
    return null
  }
}

/** 登录的选项。credIds 是这台设备记得的凭证：指定它们，系统直接用本机验证，不弹"插入安全密钥" */
export async function loginOptions(c: Ctx, credIds: unknown): Promise<Response> {
  const ids = Array.isArray(credIds) ? credIds.slice(0, 10).map(String) : []
  const known = (await Promise.all(ids.map(id => c.db.passkey(id)))).filter(p => p != null)
  const options = await generateAuthenticationOptions({
    rpID: rpID(c),
    userVerification: 'required',
    allowCredentials: known.map(p => ({ id: p.id, transports: transportsOf(p.transports) })),
  })
  return json({ flowId: await newFlow(c, { kind: 'login', challenge: options.challenge }), options })
}

/** 校验一次通行密钥断言，成功返回账号和用的是哪一把。登录、删号确认都用它 */
export async function verifyLogin(c: Ctx, flowId: unknown, response: unknown): Promise<{ userId: number, credId: string } | null> {
  const flow = await c.db.takeFlow(String(flowId ?? ''), 'login', c.now)
  const resp = response as AuthenticationResponseJSON | null
  if (!flow || typeof resp?.id !== 'string') return null
  const row = await c.db.passkey(resp.id)
  if (!row) return null
  try {
    const v = await verifyAuthenticationResponse({
      response: resp,
      expectedChallenge: flow.challenge,
      expectedOrigin: c.origin,
      expectedRPID: rpID(c),
      credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: transportsOf(row.transports) },
    })
    if (!v.verified) return null
    await c.db.touchPasskey(row.id, v.authenticationInfo.newCounter, c.now)
    return { userId: row.user_id, credId: row.id }
  }
  catch {
    return null
  }
}
