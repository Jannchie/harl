// 刷新线上的价格表：数据里出现过的每个模型，从在线价格目录里取出它的价格，写进 D1 的 prices 表。
// Worker 折算费用时读这张表（src/read/pricing.ts）；它自己不拉在线目录。
//
// 在 CI 里跑（.github/workflows/cloud-prices.yml 每天一次，发布之后也跑一次），也可以手动：
//   pnpm --filter harl-cloud run prices            # 写线上的库，要 wrangler 登录着
//   pnpm --filter harl-cloud run prices --dry-run  # 只打印要执行的 SQL
// 在线目录里没有的模型（自己起的名字、内部部署的模型）不写：它们在页面上是"未定价"。

import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { PricingCatalog } from 'llm-pricing'

const DATABASE = 'harl'
const dryRun = process.argv.includes('--dry-run')
// wrangler 没把 bin 写进 exports，从 package.json 的位置找过去
const wranglerBin = path.join(path.dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin/wrangler.js')

function wrangler(...args: string[]): string {
  return execFileSync(process.execPath, [wranglerBin, 'd1', 'execute', DATABASE, '--remote', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
}

/** SQL 字符串字面量：模型名是用户上传的字符串 */
const quote = (s: string) => `'${s.replaceAll('\'', '\'\'')}'`

const out = wrangler('--json', '--command', 'SELECT DISTINCT model FROM usage')
const models = (JSON.parse(out.slice(out.indexOf('['))) as { results: { model: string }[] }[])[0]!.results.map(r => r.model)

const catalog = new PricingCatalog()
await catalog.ensureLoaded()
if (catalog.state().status !== 'ready') throw new Error('在线价格目录没拉下来，这次不动价格表')

const now = Date.now()
const priced: string[] = []
const statements: string[] = []
for (const model of models) {
  const schedule = catalog.getSchedule(model)
  if (!schedule) continue
  priced.push(model)
  statements.push(
    `INSERT INTO prices (model, schedule, updated_at) VALUES (${quote(model)}, ${quote(JSON.stringify(schedule))}, ${now}) `
    + `ON CONFLICT (model) DO UPDATE SET schedule = excluded.schedule, updated_at = excluded.updated_at;`,
  )
}
const unpriced = models.filter(m => !priced.includes(m))
console.log(`${models.length} 个模型，${priced.length} 个有价格${unpriced.length ? `；目录里没有的：${unpriced.join('、')}` : ''}`)

if (dryRun) {
  console.log(statements.join('\n'))
}
else if (statements.length) {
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
