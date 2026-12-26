// 架构约束：模块之间谁可以依赖谁。`pnpm check` 和 CI 都跑它，违反就非零退出。
// 要加一条新的依赖，先改这里的表——这一步就是"这条依赖该不该有"的评审点（背景见 docs/adr/）。
// 只看非测试代码：Rust 文件里 `#[cfg(test)] mod tests` 之后的部分不算。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---- Rust ----
// 每个模块允许依赖的同 crate 模块；表里没有的模块、表里没列的依赖都算违反。
const RUST = [
  {
    dir: 'crates/harl-core/src',
    // raw 层（hash / pack / store）不知道事件和 provider；canonical 层可以用 raw 层
    allow: {
      lib: '*',
      hash: [],
      pack: ['hash'],
      store: ['hash', 'pack'],
      event: [],
      normalize: ['event', 'hash', 'store'],
      composition: ['event', 'normalize'],
      programs: [],
      churn: ['event', 'normalize'],
      places: ['event', 'normalize'],
      stats: ['event', 'churn', 'composition', 'places', 'programs'],
      // 导入的统计：没有事件，直接算出 stats
      import: ['churn', 'normalize', 'stats'],
      resume: ['hash', 'import', 'normalize', 'stats', 'store'],
      // 整个模块都是测试
      golden: ['hash', 'normalize', 'stats'],
    },
    forbid: {},
  },
  {
    dir: 'crates/harl/src',
    // main 只有 clap 定义和分发；别的模块不许回头用 main 里的东西（只能 `crate::<模块>::…`）
    allow: {
      main: '*',
      // harlw 是另一个二进制的根，只带 common
      harlw: ['common'],
      common: [],
      config: ['repo'],
      // 工作目录 → git 仓库：只读文件，不碰存储
      repo: [],
      term: [],
      testkit: [],
      i18n: ['common'],
      capture: ['term'],
      events: [],
      head: [],
      // 本地 JSON API 里不属于聚合的形状：存储总览、会话列表
      api: ['head', 'repo', 'search'],
      // 搜索：全文索引（search.db）、分词、打分、片段；候选会话和元数据由调用方给
      search: [],
      // MCP 的协议和工具，serve（HTTP）和 main（stdio）共用
      mcp: ['api', 'derived', 'events', 'pricing', 'repo', 'search', 'summary'],
      // 编进二进制的价目表和折算
      pricing: [],
      derived: ['head'],
      summary: ['derived'],
      cloud: ['derived'],
      sync: ['config', 'term'],
      service: ['common'],
      update: ['common', 'service', 'term'],
      serve: ['api', 'common', 'derived', 'events', 'mcp', 'repo', 'search', 'summary', 'update'],
      daemon: ['capture', 'cloud', 'config', 'derived', 'repo', 'search', 'serve', 'sync', 'term', 'update'],
    },
    // 别的 crate 里不许碰的路径：summary 和 cloud 是纯聚合，不碰存储
    forbid: {
      summary: ['harl_core::store', 'harl_core::resume'],
      cloud: ['harl_core::store', 'harl_core::resume'],
      term: ['harl_core'],
      common: ['harl_core'],
    },
  },
]

// ---- web ----
// web/src 下的层：从上到下，上层可以 import 下层，反过来不行
const WEB_DIR = 'web/src'
const WEB_FORBID = {
  locales: ['lib', 'components', 'views', 'app', 'api', 'i18n'],
  // api.ts 是契约和 fetch，不带界面文案：worker 里也要载入它
  api: ['lib', 'components', 'views', 'app', 'i18n'],
  i18n: ['lib', 'components', 'views', 'app', 'api'],
  lib: ['components', 'views', 'app'],
  components: ['views', 'app'],
  views: ['app'],
  app: [],
}

const problems = []
let checked = 0

function walk(dir, exts, out = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) walk(p, exts, out)
    else if (exts.some(e => name.endsWith(e))) out.push(p)
  }
  return out
}

const rel = p => path.relative(root, p).replaceAll('\\', '/')
const lineOf = (text, index) => text.slice(0, index).split('\n').length

/** 去掉注释和文件末尾的测试模块，保持行号不变 */
function rustCode(text) {
  const test = text.search(/^#\[cfg\(test\)\]\r?\n(pub(\(crate\))? )?mod tests\b/m)
  if (test >= 0) text = text.slice(0, test)
  return text.replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length))
}

for (const { dir, allow, forbid } of RUST) {
  const base = path.join(root, dir)
  for (const file of walk(base, ['.rs'])) {
    checked++
    // 模块名：顶层文件名，或所在的顶层目录（normalize/claude.rs 属于 normalize）
    const segs = path.relative(base, file).replaceAll('\\', '/').split('/')
    const mod = segs.length > 1 ? segs[0] : segs[0].replace(/\.rs$/, '')
    const allowed = allow[mod]
    if (allowed === undefined) {
      problems.push(`${rel(file)}: 模块 ${mod} 不在 scripts/check-arch.mjs 的表里`)
      continue
    }
    const code = rustCode(readFileSync(file, 'utf8'))
    if (allowed !== '*') {
      const seen = (name, index) => {
        if (name === mod || allowed.includes(name)) return
        const what = name in allow ? `不该依赖 ${name}` : `用了 crate 根上的 ${name}（只能经模块访问）`
        problems.push(`${rel(file)}:${lineOf(code, index)}: ${mod} ${what}`)
      }
      // 指向 crate 根的前缀：`crate::`；顶层模块里的 `super::`、子目录文件里的 `super::super::` 是同一个意思
      const rootPrefix = segs.length > 1 ? '(?:crate|super::super)' : '(?:crate|super)'
      for (const m of code.matchAll(new RegExp(`\\b${rootPrefix}::([a-z_][a-z0-9_]*)`, 'g'))) seen(m[1], m.index)
      // use crate::{a, b::{c, d}, e}：按括号深度切出最外层的每一项
      for (const m of code.matchAll(new RegExp(`\\b${rootPrefix}::\\{`, 'g'))) {
        let depth = 1
        let item = ''
        for (let i = m.index + m[0].length; i < code.length && depth > 0; i++) {
          const ch = code[i]
          if (ch === '{') depth++
          else if (ch === '}') depth--
          if (depth === 0 || (depth === 1 && ch === ',')) {
            const name = item.trim().split('::')[0].split(/[\s{]/)[0]
            if (name && name !== 'self') seen(name, m.index)
            item = ''
          } else item += ch
        }
      }
    }
    for (const bad of forbid[mod] ?? []) {
      const i = code.indexOf(bad)
      if (i >= 0) problems.push(`${rel(file)}:${lineOf(code, i)}: ${mod} 不该用 ${bad}`)
    }
  }
}

/** web/src 下一个文件属于哪一层 */
function webLayer(file) {
  const segs = path.relative(path.join(root, WEB_DIR), file).replaceAll('\\', '/').split('/')
  if (segs[0] === '..') return null
  if (segs.length > 1) return segs[0] in WEB_FORBID ? segs[0] : null
  const name = segs[0].replace(/\.(ts|vue)$/, '')
  return name === 'api' || name === 'i18n' ? name : 'app'
}

for (const file of walk(path.join(root, WEB_DIR), ['.ts', '.vue'])) {
  checked++
  const layer = webLayer(file)
  if (!layer) {
    problems.push(`${rel(file)}: web/src 下的这个目录不在 scripts/check-arch.mjs 的分层表（WEB_FORBID）里`)
    continue
  }
  // 数据推导放 lib/，components/ 下只有组件
  if (layer === 'components' && file.endsWith('.ts')) {
    problems.push(`${rel(file)}: components/ 下只放 .vue，纯 TS 模块放 lib/`)
  }
  const text = readFileSync(file, 'utf8')
  const specs = [
    ...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ]
  for (const m of specs) {
    if (!m[1].startsWith('.')) continue
    const target = webLayer(path.resolve(path.dirname(file), m[1]))
    if (target && target !== layer && WEB_FORBID[layer].includes(target)) {
      problems.push(`${rel(file)}:${lineOf(text, m.index)}: ${layer} 层不该 import ${target} 层（${m[1]}）`)
    }
  }
}

// worker 的入口能走到的模块（纯计算：折叠、汇总、扫协作记录、定价）不带界面框架和文案。
// 顺着静态的值 import 走一遍（`import type` 不算，打包时会被擦掉）
const WORKER_ENTRY = 'web/src/lib/fleet.worker.ts'
const WORKER_BANNED = ['vue', 'vue-i18n', 'vue-router', 'echarts']
{
  const seen = new Set()
  const todo = [[path.join(root, WORKER_ENTRY), [WORKER_ENTRY]]]
  while (todo.length) {
    const [file, trail] = todo.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const text = readFileSync(file, 'utf8')
    const imports = [
      ...text.matchAll(/^import\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm),
      ...text.matchAll(/^export\s+(?!type\b)[^'"]*?\sfrom\s+['"]([^'"]+)['"]/gm),
      ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ]
    for (const m of imports) {
      const spec = m[1]
      if (!spec.startsWith('.')) {
        const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]
        if (WORKER_BANNED.includes(pkg)) problems.push(`${rel(file)}:${lineOf(text, m.index)}: worker 里不该有 ${pkg}（${trail.join(' → ')}）`)
        continue
      }
      const target = [spec, `${spec}.ts`, `${spec}/index.ts`].map(s => path.resolve(path.dirname(file), s)).find(f => {
        try {
          return statSync(f).isFile()
        } catch {
          return false
        }
      })
      if (!target) continue
      const layer = webLayer(target)
      if (layer === 'i18n' || layer === 'locales' || target.endsWith('.vue')) {
        problems.push(`${rel(file)}:${lineOf(text, m.index)}: worker 里不该有界面文案或组件（${[...trail, rel(target)].join(' → ')}）`)
        continue
      }
      todo.push([target, [...trail, rel(target)]])
    }
  }
}

// 工具的名字：web 有两处要按名字认（嵌套在 run_code 里的调用没有后端给的类别）——文件活动的 FILE_TOOLS 和命令日志的 SHELL_TOOLS。
// 后端的类别表是权威：web 认的每个名字，后端都得归在对应的类别，否则仪表盘的类别分布和会话页对不上。
// 只查这一个方向；后端多出来的名字 web 按类别处理，不需要进这两张名单
{
  const rs = readFileSync(path.join(root, 'crates/harl-core/src/normalize/tools.rs'), 'utf8')
  const table = new Map()
  // 和 categorize 一样：重名时先出现的算数
  for (const m of rs.matchAll(/\("([a-z0-9_.]+)",\s*([A-Z][a-z]+)\)/g)) if (!table.has(m[1])) table.set(m[1], m[2])
  const expect = (file, what, names, want) => {
    const list = [...names.matchAll(/['"]([^'"]+)['"]/g)].map(m => m[1])
    if (!list.length) problems.push(`${file}: ${what} 里一个名字都没读出来（名单的写法变了？）`)
    for (const name of list) {
      const got = table.get(name)
      if (got !== want) problems.push(`${file}: ${name} 在 ${what} 里，后端 normalize/tools.rs 里是 ${got ?? '没有这个名字（归 other）'}，要对成 ${want}`)
    }
  }
  const FILE_OPS = 'web/src/lib/fileOps.ts'
  const WANT = { read: 'Read', write: 'Edit', search: 'Search' }
  const block = /const FILE_TOOLS[^=]*=\s*\{([\s\S]*?)\n\}/.exec(readFileSync(path.join(root, FILE_OPS), 'utf8'))
  const lists = [...(block?.[1] ?? '').matchAll(/^\s*(read|write|search):\s*\[([^\]]*)\]/gm)]
  if (lists.length !== 3) problems.push(`${FILE_OPS}: 找不到 FILE_TOOLS 的 read / write / search 三张名单`)
  for (const [, kind, names] of lists) expect(FILE_OPS, `FILE_TOOLS.${kind}`, names, WANT[kind])
  const COMMANDS = 'web/src/lib/commands.ts'
  const commands = readFileSync(path.join(root, COMMANDS), 'utf8')
  for (const set of ['SHELL_TOOLS', 'NOT_COMMANDS']) {
    const m = new RegExp(`const ${set} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(commands)
    if (!m) problems.push(`${COMMANDS}: 找不到 ${set}`)
    else expect(COMMANDS, set, m[1], 'Shell')
  }
}

// ---- cloud ----
// 云端的 Worker：SQL 只在 db.ts 里（别的模块只调 Db 的方法）；运行的代码不引测试、脚本和页面
{
  const dir = 'cloud/src'
  for (const file of walk(path.join(root, dir), ['.ts'])) {
    checked++
    const code = readFileSync(file, 'utf8').replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length))
    if (rel(file) !== `${dir}/db.ts`) {
      for (const m of code.matchAll(/\.prepare\(|\.batch\(/g)) problems.push(`${rel(file)}:${lineOf(code, m.index)}: SQL 只能写在 ${dir}/db.ts 里`)
    }
    for (const m of code.matchAll(/from\s+'((?:\.\.\/)+(?:test|scripts|web)\/[^']*)'/g)) {
      problems.push(`${rel(file)}:${lineOf(code, m.index)}: Worker 的代码不该引 ${m[1]}`)
    }
  }
}

// ---- ui ----
// 两套界面共用、又只有 harl 用的东西（通用的在 roku-ui）。它不认识用它的页面：不引 web/、cloud/ 下的东西，也不带文案和路由。
const UI_DIR = 'ui/src'
const UI_BANNED = ['vue-i18n', 'vue-router', 'echarts']
for (const file of walk(path.join(root, UI_DIR), ['.ts', '.vue'])) {
  checked++
  const text = readFileSync(file, 'utf8')
  const specs = [
    ...text.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g),
    ...text.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
    ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
  ]
  for (const m of specs) {
    const outside = m[1].startsWith('.') && path.relative(path.join(root, UI_DIR), path.resolve(path.dirname(file), m[1])).startsWith('..')
    if (outside || UI_BANNED.includes(m[1])) {
      problems.push(`${rel(file)}:${lineOf(text, m.index)}: ui 不该 import ${m[1]}（它不认识用它的页面，也不带文案和路由）`)
    }
  }
}

if (problems.length) {
  console.error(`架构约束：${problems.length} 处违反\n` + problems.map(p => '  ' + p).join('\n'))
  process.exit(1)
}
console.log(`架构约束：${checked} 个文件，没有违反`)
