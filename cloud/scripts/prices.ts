// 刷新线上的价格表：数据里出现过的模型，从在线价格目录里取出它的价格，写进 D1 的 prices 表。
// Worker 折算费用时读这张表（src/read/pricing.ts）；它自己不拉在线目录。
//
// 在 CI 里跑（.github/workflows/cloud-prices.yml 每天一次，发布之后也跑一次），也可以手动：
//   pnpm --filter harl-cloud run prices            # 写线上的库，要 wrangler 登录着
//   pnpm --filter harl-cloud run prices --dry-run  # 只打印要执行的 SQL
// 在线目录里没有的模型（自己起的名字、内部部署的模型）不写：它们在页面上是"未定价"。
//
// 模型名是用户上传的字符串，这个脚本的日志在 CI 里是公开的，所以：
// - 日志里只有个数，不出现任何模型名（`--dry-run` 是在自己机器上看的，它才打印）；
// - 每个账号只取用量最大的 PER_USER 个名字，总共不超过 MAX_MODELS 个。目录认名字是模糊的
//   （`x1/gpt-4o`、`x2/gpt-4o` 都认成 GPT-4o），不封顶的话一个账号传几千个这样的名字就能把价格表灌大，
//   而 Worker 的每个实例都要把这张表整张读进内存。

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { PricingCatalog } from 'llm-pricing'

const DATABASE = 'harl'
const PER_USER = 100
const MAX_MODELS = 2000
const dryRun = process.argv.includes('--dry-run')
// wrangler 没把 bin 写进 exports，从 package.json 的位置找过去
const wranglerBin = path.join(path.dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin/wrangler.js')

function wrangler(...args: string[]): string {
  try {
    return execFileSync(process.execPath, [wranglerBin, 'd1', 'execute', DATABASE, '--remote', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 })
  }
  catch (e) {
    // 原样抛出去的话，Node 会把攒下的 stdout（里面是模型名）一起打出来
    const { status, code } = e as { status?: number | null, code?: string }
    throw new Error(`wrangler d1 execute 失败（${code ?? `退出码 ${status}`}）`)
  }
}

/** SQL 字符串字面量：模型名是用户上传的字符串 */
const quote = (s: string) => `'${s.replaceAll('\'', '\'\'')}'`

// 每个账号用量最大的 PER_USER 个模型；合起来按"多少个账号在用"排，取前 MAX_MODELS 个
const out = wrangler('--json', '--command', `
  SELECT model FROM (
    SELECT model, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY SUM(input + output + cache_read + cache_write) DESC) AS place
    FROM usage GROUP BY user_id, model
  ) WHERE place <= ${PER_USER}
  GROUP BY model ORDER BY COUNT(*) DESC LIMIT ${MAX_MODELS}`.replace(/\s+/g, ' ').trim())
const models = (JSON.parse(out.slice(out.indexOf('['))) as { results: { model: string }[] }[])[0]!.results.map(r => r.model)

const catalog = new PricingCatalog()
await catalog.ensureLoaded()
if (catalog.state().status !== 'ready') throw new Error('在线价格目录没拉下来，这次不动价格表')

const now = Date.now()
const statements: string[] = []
for (const model of models) {
  const schedule = catalog.getSchedule(model)
  if (!schedule) continue
  statements.push(
    `INSERT INTO prices (model, schedule, updated_at) VALUES (${quote(model)}, ${quote(JSON.stringify(schedule))}, ${now}) `
    + `ON CONFLICT (model) DO UPDATE SET schedule = excluded.schedule, updated_at = excluded.updated_at;`,
  )
}
console.log(`${models.length} 个模型，${statements.length} 个有价格，${models.length - statements.length} 个目录里没有`)

if (statements.length) {
  // 这一轮没写到的行是不再出现（或者被挤出名额）的模型，清掉：表的大小跟着上面的封顶走，不会只增不减
  statements.push(`DELETE FROM prices WHERE updated_at < ${now};`)
  if (dryRun) {
    console.log(statements.join('\n'))
  }
  else {
    const dir = mkdtempSync(path.join(tmpdir(), 'harl-prices-'))
    try {
      const file = path.join(dir, 'prices.sql')
      writeFileSync(file, statements.join('\n'))
      wrangler('--yes', '--file', file)
      console.log('价格表已更新')
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
