// 样例数据：造一个假的 home，里面是六家 provider 的会话文件，时间从"刚刚"铺到一个多月前。
// `pnpm dev:sample` 用它起一份和真实数据隔开的 harl serve——页面看到的每个字节都出自真正的后端，
// 所以不存在"样例后端和契约对不上"这回事（以前的 web/mock/server.mjs 就是那样漂移的）。
//
// 会话内容取自口径守护的样例（crates/harl-core/src/golden/*.jsonl，六家各一段），这里只挪时间、换标题和目录。
// 直接跑：node scripts/sample.mjs [输出目录]，默认 target/sample；每次重新生成（只清输出目录下自己的 home/ 和 data/）。
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync } from 'node:zlib'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const golden = name => readFileSync(path.join(root, 'crates/harl-core/src/golden', `${name}.jsonl`), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
/** 样例里的毫秒时间戳（dsh、Copilot Chat）都在 2026 年，比这个大的数字才当时间挪 */
const EPOCH_MS_MIN = 1.5e12

/** 模板里出现的时间：ISO 字符串和毫秒数 */
function timesIn(v, out = []) {
  if (typeof v === 'string' && ISO.test(v)) out.push(Date.parse(v))
  else if (typeof v === 'number' && v > EPOCH_MS_MIN) out.push(v)
  else if (v && typeof v === 'object') for (const x of Object.values(v)) timesIn(x, out)
  return out
}

/** 深拷贝一行：时间整体平移 shift 毫秒，字符串按 swaps 换（标题、工作目录、会话 id） */
function rewrite(v, shift, swaps) {
  if (typeof v === 'string') {
    if (ISO.test(v)) return new Date(Date.parse(v) + shift).toISOString()
    return swaps.reduce((s, [from, to]) => s.replaceAll(from, to), v)
  }
  if (typeof v === 'number') return v > EPOCH_MS_MIN ? v + shift : v
  if (Array.isArray(v)) return v.map(x => rewrite(x, shift, swaps))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rewrite(x, shift, swaps)]))
  return v
}

const uuid = n => `0199${String(n).padStart(4, '0')}-0000-7000-8000-000000000000`
const pad = n => String(n).padStart(2, '0')

/** 各家：模板里要换掉的提示语和目录，以及文件放哪（home 下的路径）。pfh 的日志就在 workspace 下面，目录从路径来；
 * Copilot Chat 的目录在旁边的 workspace.json 里 */
const PROVIDERS = {
  claude: { prompt: 'run the tests and fix what fails', cwd: 'E:\\proj', file: (s) => `.claude/projects/${s.slug}/${s.id}.jsonl` },
  codex: {
    prompt: 'look at the pod',
    cwd: 'E:\\proj',
    id: '019a0000-0000-7000-8000-000000000001',
    file: (s) => {
      const d = new Date(s.end)
      return `.codex/sessions/${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}/rollout-${d.toISOString().slice(0, 19).replaceAll(':', '-')}-${s.id}.jsonl`
    },
  },
  dsh: { prompt: 'hello there, please review', file: (s) => `.dsh/sessions/--${s.slug}--/${s.id}/session.v3.jsonl.zstd`, zstd: true },
  pfh: { prompt: 'read the config and summarise it', file: (s) => `work/${s.project}/.pfh/agent/protocol-events/${s.id}.jsonl` },
  copilot: { prompt: 'fix the failing parser test', cwd: '/p/src', file: (s) => `.config/Code/User/workspaceStorage/${s.slug}/chatSessions/${s.id}.jsonl` },
  pi: { prompt: 'rename the helper and run the tests', cwd: '/p/app', file: (s) => `.pi/agent/sessions/--${s.slug}--/${new Date(s.end).toISOString().replace(/[:.]/g, '-')}_${s.id}.jsonl` },
}

const PROJECTS = ['harl', 'blog', 'tools']
const TITLES = [
  'group the sidebar by time', 'fix the sync retry loop', 'draft the release post', 'profile the cold start', 'migrate images to the CDN',
  'write the backup script', 'design the pack format', 'clean up old cron jobs', 'review the storage layer', 'add a dark theme',
  'speed up the first capture', 'explain the manifest format', 'update the README', 'find the flaky test',
]
/** 每个会话最后活动离现在多久：前几个挤在今天和昨天，后面越来越稀 */
const AGO = [1 * MIN, 40 * MIN, 3 * HOUR, 9 * HOUR, 1 * DAY + 2 * HOUR, 1 * DAY + 7 * HOUR, 2 * DAY, 3 * DAY, 3 * DAY + 5 * HOUR, 4 * DAY, 5 * DAY,
  6 * DAY + 3 * HOUR, 8 * DAY, 9 * DAY, 11 * DAY, 13 * DAY, 16 * DAY, 18 * DAY, 21 * DAY, 24 * DAY, 27 * DAY, 30 * DAY, 34 * DAY, 38 * DAY]

export function generate(out = path.join(root, 'target/sample')) {
  const home = path.join(out, 'home')
  const data = path.join(out, 'data')
  // 只删自己造的两个子目录：输出目录可以是命令行给的任意目录，不能整个清掉
  for (const dir of [home, data]) rmSync(dir, { recursive: true, force: true })
  const templates = Object.fromEntries(Object.keys(PROVIDERS).map(name => [name, golden(name)]))
  const now = Date.now()
  const names = Object.keys(PROVIDERS)
  const write = (name, s, lines) => {
    const file = path.join(home, PROVIDERS[name].file(s))
    mkdirSync(path.dirname(file), { recursive: true })
    const text = lines.map(l => JSON.stringify(l)).join('\n') + '\n'
    writeFileSync(file, PROVIDERS[name].zstd ? zstdCompressSync(Buffer.from(text)) : text)
    utimesSync(file, s.end / 1000, s.end / 1000)
  }
  AGO.forEach((ago, i) => {
    // Claude Code 占一半，其余五家轮流
    const name = i % 2 === 0 ? 'claude' : names[1 + ((i >> 1) % (names.length - 1))]
    const project = PROJECTS[i % PROJECTS.length]
    const s = { id: uuid(i + 1), project, slug: `E--code-${project}`, end: now - ago }
    const p = PROVIDERS[name]
    const lines = templates[name]
    const swaps = [[p.prompt, TITLES[i % TITLES.length]]]
    if (p.cwd) swaps.push([p.cwd, `E:\\code\\${project}`])
    if (p.id) swaps.push([p.id, s.id])
    write(name, s, lines.map(l => rewrite(l, s.end - Math.max(...timesIn(lines)), swaps)))
    if (name === 'copilot') writeFileSync(path.join(home, path.dirname(path.dirname(p.file(s))), 'workspace.json'), JSON.stringify({ folder: `file:///e%3A/code/${project}` }))
    // 最新的那个 Claude Code 会话带两个子 agent（路径在父会话的 subagents/ 下面）
    if (i === 0) {
      for (const [k, title] of ['check the locale files', 'verify in the browser'].entries()) {
        const sub = { ...s, end: s.end - (k + 1) * MIN }
        const file = { ...sub, id: `${s.id}/subagents/agent-a${k + 1}` }
        write('claude', file, lines.slice(0, 4).map(l => rewrite(l, sub.end - Math.max(...timesIn(lines.slice(0, 4))), [[p.prompt, title], [p.cwd, `E:\\code\\${project}`]])))
      }
    }
  })
  return { out, home, data }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { home, data } = generate(process.argv[2] && path.resolve(process.argv[2]))
  console.log(`样例会话在 ${home}\n看它：cargo run -p harl -- --data-dir "${data}" serve --port 7463 --root "${home}"`)
}
