// 敏感操作（加删通行密钥、绑定和解绑 GitHub、删号）前的当场确认。会话 Cookie 不等于全部权限：
// 只拿到 Cookie 的人做不了这些事，也就变不成长期的接管。
//
// 两种确认，任一种都行：
// - 请求体里带一次通行密钥断言（`flowId` + `response`），断言的是这个账号的通行密钥
// - 这个会话刚用 GitHub 重新确认过（auth/github.ts 的 reauth），一次确认只换一次操作

import { fail } from '../http.ts'
import { verifyLogin } from './passkey.ts'
import type { Ctx } from './session.ts'

/** 确认通过返回 null；断言不对是 `passkey_failed`，什么都没带（或 GitHub 的确认过期了）是 `reauth_required` */
export async function reverify(c: Ctx, s: { userId: number, hash: string }, b: Record<string, unknown>): Promise<Response | null> {
  if (b.flowId !== undefined) return (await verifyLogin(c, b.flowId, b.response))?.userId === s.userId ? null : fail('passkey_failed', 401)
  return (await c.db.takeFresh(s.hash, c.now)) ? null : fail('reauth_required', 401)
}
