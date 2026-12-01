// Cloudflare Worker 的入口。逻辑都在 app.ts。

import type { Env } from './app.ts'
import { handle, sweep } from './app.ts'

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
  scheduled: (_event: unknown, env: Env) => sweep(env),
}
