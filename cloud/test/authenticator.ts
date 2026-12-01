// 软件认证器：按 WebAuthn 的格式造注册和登录的应答（ES256、attestation none），让测试走服务端真的校验。
// 只实现服务端会检查的部分：clientDataJSON、authenticatorData、COSE 公钥、签名和计数器。

import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers'

type Bytes = Uint8Array<ArrayBuffer>

const b64 = (b: Uint8Array) => isoBase64URL.fromBuffer(b as Bytes)
const utf8 = (s: string) => new TextEncoder().encode(s)

function concat(...parts: (Uint8Array | number[])[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

async function sha256(b: Uint8Array): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', b as Bytes))
}

/** WebCrypto 的签名是 r‖s，WebAuthn 要 DER */
function der(raw: Uint8Array): Bytes {
  const int = (b: Uint8Array) => {
    let i = 0
    while (i < b.length - 1 && b[i] === 0) i++
    const v = b[i]! & 0x80 ? concat([0], b.slice(i)) : b.slice(i)
    return concat([0x02, v.length], v)
  }
  const [r, s] = [int(raw.slice(0, 32)), int(raw.slice(32))]
  return concat([0x30, r.length + s.length], r, s)
}

interface Cred {
  keys: CryptoKeyPair
  counter: number
  userHandle: string
}

export class Authenticator {
  origin: string
  creds = new Map<string, Cred>()

  constructor(origin: string) {
    this.origin = origin
  }

  private clientData(type: string, challenge: string) {
    return utf8(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }))
  }

  /** credId：凭证 id 是认证器自己定的；指定一个已有的，就是一个想冒用别人凭证 id 的认证器 */
  async create(options: PublicKeyCredentialCreationOptionsJSON, credId: Uint8Array = crypto.getRandomValues(new Uint8Array(16))): Promise<RegistrationResponseJSON> {
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey)
    const id = b64(credId)
    this.creds.set(id, { keys, counter: 0, userHandle: options.user.id })
    // COSE：kty EC2、alg ES256、crv P-256、x、y
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, isoBase64URL.toBuffer(jwk.x!)], [-3, isoBase64URL.toBuffer(jwk.y!)]]),
    )
    // rpIdHash | flags（UP、UV、带凭证数据）| 计数器 | aaguid | 凭证 id 长度 | 凭证 id | 公钥
    const authData = concat(await sha256(utf8(options.rp.id!)), [0x45], [0, 0, 0, 0], new Uint8Array(16), [0, credId.length], credId, cose)
    const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, never>>([['fmt', 'none'], ['attStmt', new Map<string, never>()], ['authData', authData]]))
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: { clientDataJSON: b64(this.clientData('webauthn.create', options.challenge)), attestationObject: b64(attestation), transports: ['internal'] },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    }
  }

  /** 用哪一把：不指定就用第一把 */
  async get(options: PublicKeyCredentialRequestOptionsJSON, id = [...this.creds.keys()][0]!): Promise<AuthenticationResponseJSON> {
    const cred = this.creds.get(id)!
    cred.counter++
    const n = cred.counter
    const authData = concat(await sha256(utf8(options.rpId!)), [0x05], [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
    const clientData = this.clientData('webauthn.get', options.challenge)
    const signed = concat(authData, await sha256(clientData))
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, cred.keys.privateKey, signed))
    return {
      id,
      rawId: id,
      type: 'public-key',
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(der(sig)), userHandle: cred.userHandle },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    }
  }
}
