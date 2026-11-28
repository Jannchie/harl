// 最小 mock：按 API 契约返回合成数据，监听 127.0.0.1:7461（和 `harl serve` 默认一样，vite 代理直接指过来）。
// 事件形状照着 crates/harl-core/src/normalize/{claude,pfh}.rs 的输出写；只保证 UI 能跑，不追求字段全。
//   pnpm mock      # 起 mock
//   pnpm dev       # 另一个终端起前端

import http from 'node:http'
import { readFileSync } from 'node:fs'

// 工具名 → 类别：直接读后端那张表（normalize/tools.rs），不在这里另抄一份
const TOOL_TABLE = new Map(
  [...readFileSync(new URL('../../crates/harl-core/src/normalize/tools.rs', import.meta.url), 'utf8').matchAll(/^\s*\("([a-z_]+)", (\w+)\),$/gm)].map(
    (m) => [m[1], m[2].toLowerCase()],
  ),
)
const categoryOf = (name) => (name.startsWith('mcp__') ? 'mcp' : (TOOL_TABLE.get(name.toLowerCase()) ?? 'other'))

const PORT = Number(process.env.PORT ?? 7461)
const HOST = '127.0.0.1'

const t0 = Date.parse('2026-09-19T01:02:03.000Z')
const at = (sec) => new Date(t0 + sec * 1000).toISOString()
const hex = (seed) => {
  let h = 0x811c9dc5
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0
  return (h.toString(16).padStart(8, '0') + h.toString(16).padStart(8, '0')).repeat(4)
}

// ---------- claude-code 主会话 ----------

function claudeMain() {
  const session = 'a1b2c3d4-0000-4000-8000-000000000001'
  const evs = []
  const raw = []
  let seq = 0
  let sec = 0
  const push = (ev, rawLine) => {
    ev.provider = 'claude-code'
    ev.session = session
    ev.seq = seq
    ev.prov = { chunk: hex(`${session}:${seq}`) }
    ev.ext ??= {}
    evs.push(ev)
    raw.push(JSON.stringify(rawLine ?? { type: ev.ext.type ?? ev.kind, uuid: `u-${seq}`, timestamp: ev.ts, _mock: true }))
    seq++
  }
  const usage = (i, o, cr = 0, cw = 0) => ({ input: i, output: o, cache_read: cr, cache_write: cw, service_tier: 'standard' })

  // meta: 斜杠命令回显
  push({ ts: at(sec++), kind: 'meta', text: '<command-name>/clear</command-name>', ext: { type: 'user', uuid: 'u-cmd', isMeta: false } })
  // request_header attachments
  push({ ts: at(sec++), kind: 'request_header', ext: { type: 'attachment', attachment: { type: 'environment', cwd: 'E:/code/harl', platform: 'win32' } } })

  // turn 1
  const T1 = 'prompt-0001'
  push({ ts: at(sec++), kind: 'turn_started', role: 'user', turn: { id: T1, n: 1 }, text: '看一下 src/event.rs，告诉我 Event 有哪些字段。', ext: { type: 'user', promptId: T1, uuid: 'u-t1' } })
  push({ ts: at(sec++), kind: 'request_header', turn: { id: T1, n: 1 }, inferred: ['step'], ext: { type: 'attachment', attachment: { type: 'model', model: 'claude-opus-5' } } })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T1, n: 1 },
    step: { id: 'req_001', n: 1 },
    inferred: ['step'],
    reasoning: '用户要看字段列表。先读文件，不要猜。',
    text: '我先读一下这个文件。',
    tool: { call_id: 'toolu_01', name: 'Read', input: { file_path: 'E:\\code\\harl\\src\\event.rs' } },
    model: 'claude-opus-5',
    effort: 'high',
    usage: usage(1200, 85, 22000, 300),
    ext: { type: 'assistant', uuid: 'u-a1', message: { id: 'msg_01', stop_reason: 'tool_use' } },
  })
  push({
    ts: at(sec++),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T1, n: 1 },
    step: { id: 'req_001', n: 1 },
    inferred: ['step'],
    tool: { call_id: 'toolu_01', name: '', output: [{ type: 'text', text: '     1\t//! canonical 事件 v1\n     2\t\n     3\tpub struct Event {\n     4\t    pub provider: &\'static str,\n ...（省略 120 行）' }], status: 'completed' },
    ext: { type: 'user', promptId: T1, uuid: 'u-r1', toolUseResult: { type: 'text', file: { filePath: 'E:\\code\\harl\\src\\event.rs', numLines: 133 } } },
  })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T1, n: 1 },
    step: { id: 'req_002', n: 2 },
    inferred: ['step'],
    text: '`Event` 的字段：\n\n| 字段 | 类型 | 说明 |\n|---|---|---|\n| `provider` | `&str` | harness 名 |\n| `session` | `String` | 会话 id |\n| `seq` | `u32` | 行号 |\n| `kind` | `Kind` | 事件种类 |\n| `turn` / `step` | `Option<Scope>` | 分组身份 |\n| `tool` | `Option<Tool>` | 工具调用 / 结果 |\n\n没映射的字段留在 `ext`，`prov.chunk` 指回原始行。',
    model: 'claude-opus-5',
    effort: 'high',
    skill: 'simplify',
    usage: usage(1500, 220, 23000, 0),
    ext: { type: 'assistant', uuid: 'u-a2', message: { id: 'msg_02', stop_reason: 'end_turn' } },
  })
  push({ ts: at(sec++), kind: 'turn_completed', turn: { id: T1, n: 1 }, ext: { type: 'system', subtype: 'turn_duration', durationMs: 5200 } })

  // turn 2: Agent 调用 + 后台通知 + 失败的 Bash
  const T2 = 'prompt-0002'
  push({ ts: at(sec++), kind: 'turn_started', role: 'user', turn: { id: T2, n: 2 }, text: '起一个子 agent 去搜一下 normalize 目录里有几个 provider，然后跑 cargo test。', ext: { type: 'user', promptId: T2, uuid: 'u-t2' } })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T2, n: 2 },
    step: { id: 'req_003', n: 1 },
    inferred: ['step'],
    tool: { call_id: 'toolu_02', name: 'Agent', input: { description: '数 provider', prompt: '在 src/normalize 下找 `pub static PROVIDER`，报告数量和名字。', subagent_type: 'Explore', run_in_background: true } },
    model: 'claude-opus-5',
    usage: usage(900, 120, 24000, 0),
    ext: { type: 'assistant', uuid: 'u-a3', message: { id: 'msg_03' } },
  })
  push({
    ts: at(sec++),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T2, n: 2 },
    step: { id: 'req_003', n: 1 },
    inferred: ['step'],
    tool: { call_id: 'toolu_02', name: '', output: 'Agent started in background. Task id: task-77.', status: 'completed' },
    links: [{ rel: 'spawned', session: 'agent-abc123', call_id: 'toolu_02' }],
    ext: { type: 'user', promptId: T2, uuid: 'u-r2', toolUseResult: { agentId: 'abc123', status: 'async_launched' } },
  })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T2, n: 2 },
    step: { id: 'req_004', n: 2 },
    inferred: ['step'],
    text: '子 agent 在跑，我先跑测试。',
    tool: { call_id: 'toolu_03', name: 'Bash', input: { command: 'cargo test -q 2>&1 | tail -20', description: 'Run the test suite', timeout: 120000 } },
    model: 'claude-opus-5',
    usage: usage(950, 60, 24500, 0),
    ext: { type: 'assistant', uuid: 'u-a4', message: { id: 'msg_04' } },
  })
  push({
    ts: at((sec += 12)),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T2, n: 2 },
    step: { id: 'req_004', n: 2 },
    inferred: ['step'],
    tool: { call_id: 'toolu_03', name: '', output: 'error[E0432]: unresolved import `crate::event::Prov`\n  --> src/normalize/pfh.rs:14:5\n\nerror: could not compile `harl` (lib test) due to 1 previous error', status: 'failed' },
    ext: { type: 'user', promptId: T2, uuid: 'u-r3', toolUseResult: 'Exit code 101' },
  })
  push({
    ts: at(sec++),
    kind: 'message',
    turn: { id: T2, n: 2 },
    step: { id: 'req_004', n: 2 },
    inferred: ['step'],
    text: '<task-notification>\n<task-id>task-77</task-id>\n<tool-use-id>toolu_02</tool-use-id>\n<status>completed</status>\n<summary>Agent completed: 2 providers (claude-code, pfh)</summary>\n</task-notification>',
    links: [{ rel: 'notifies', call_id: 'toolu_02', task: 'task-77' }],
    ext: { type: 'user', promptId: T2, uuid: 'u-n1', origin: { kind: 'task-notification' } },
  })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'user',
    turn: { id: T2, n: 2 },
    step: { id: 'req_004', n: 2 },
    inferred: ['step'],
    text: '测试先别管，只要 provider 数量。',
    ext: { type: 'user', promptId: T2, uuid: 'u-q1', promptSource: 'queued' },
  })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T2, n: 2 },
    step: { id: 'req_005', n: 3 },
    inferred: ['step'],
    reasoning: 'cargo test 编译失败但用户说不管。子 agent 报告了 2 个 provider。',
    text: '两个 provider：`claude-code` 和 `pfh`。（`cargo test` 目前编译不过，`pfh.rs` 里 `Prov` 的 import 断了，按你说的先不管。）',
    model: 'claude-opus-5',
    usage: usage(1300, 90, 25000, 0),
    ext: { type: 'assistant', uuid: 'u-a5', message: { id: 'msg_05', stop_reason: 'end_turn' } },
  })
  push({ ts: at(sec++), kind: 'turn_completed', turn: { id: T2, n: 2 }, ext: { type: 'system', subtype: 'turn_duration', durationMs: 19000 } })

  // meta：system-reminder，不属于任何 turn
  push({ ts: at(sec++), kind: 'meta', text: '<system-reminder>The user opened the file src/store.rs in the IDE.</system-reminder>', ext: { type: 'user', uuid: 'u-m2', isMeta: true } })

  // turn 3：老日志风格，没有 promptId → turn 推断；还没结束
  const T3 = 'u-t3'
  push({ ts: at(sec++), kind: 'turn_started', role: 'user', turn: { id: T3, n: 3 }, inferred: ['turn'], text: '把 README 里"存储"那节翻译成英文。' + '\n'.repeat(2) + '要求：\n- 保留代码块\n- 术语 chunk / pack / tree 不翻', ext: { type: 'user', uuid: T3 } })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T3, n: 3 },
    step: { id: 'req_006', n: 1 },
    inferred: ['turn', 'step'],
    text: '## Storage\n\nData directory is `$HARL_DATA_DIR` or `~/.harl`:\n\n```\nmachine-id\nraw/manifest.jsonl\nraw/packs/*.pack\nindex.db\n```\n\n- A **chunk** is one line (including `\\n`), addressed by blake3.\n- A **pack** is a series of zstd frames …',
    model: 'claude-opus-5',
    usage: usage(2100, 640, 26000, 0),
    ext: { type: 'assistant', uuid: 'u-a6', message: { id: 'msg_06', stop_reason: 'end_turn' } },
  })

  return { session, parent: null, evs, raw }
}

// ---------- claude-code 子会话 ----------

function claudeSub() {
  const session = 'agent-abc123'
  const parent = 'a1b2c3d4-0000-4000-8000-000000000001'
  const evs = []
  const raw = []
  let seq = 0
  let sec = 8
  const push = (ev) => {
    ev.provider = 'claude-code'
    ev.session = session
    ev.parent_session = parent
    ev.seq = seq
    ev.prov = { chunk: hex(`${session}:${seq}`) }
    ev.ext ??= {}
    evs.push(ev)
    raw.push(JSON.stringify({ type: ev.ext.type ?? ev.kind, timestamp: ev.ts, _mock: true }))
    seq++
  }
  const T = 'prompt-sub-1'
  push({ ts: at(sec++), kind: 'turn_started', role: 'user', turn: { id: T, n: 1 }, text: '在 src/normalize 下找 `pub static PROVIDER`，报告数量和名字。', ext: { type: 'user', promptId: T } })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'req_s1', n: 1 },
    inferred: ['step'],
    tool: { call_id: 'toolu_s1', name: 'Grep', input: { pattern: 'pub static PROVIDER', path: 'src/normalize', output_mode: 'content' } },
    model: 'claude-sonnet-5',
    usage: { input: 400, output: 40, cache_read: 8000 },
    ext: { type: 'assistant' },
  })
  push({
    ts: at(sec++),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T, n: 1 },
    step: { id: 'req_s1', n: 1 },
    inferred: ['step'],
    tool: { call_id: 'toolu_s1', name: '', output: [{ type: 'text', text: 'src/normalize/claude.rs:29:pub static PROVIDER: Provider = Provider {\nsrc/normalize/pfh.rs:19:pub static PROVIDER: Provider = Provider {' }], status: 'completed' },
    ext: { type: 'user', promptId: T },
  })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'req_s2', n: 2 },
    inferred: ['step'],
    text: '2 个 provider：`claude-code`（claude.rs）和 `pfh`（pfh.rs）。',
    model: 'claude-sonnet-5',
    usage: { input: 500, output: 30, cache_read: 8200 },
    ext: { type: 'assistant' },
  })
  push({ ts: at(sec++), kind: 'turn_completed', turn: { id: T, n: 1 }, ext: { type: 'system', subtype: 'turn_duration', durationMs: 3000 } })
  return { session, parent, evs, raw }
}

// ---------- pfh 会话：显式 turn / step ----------

function pfhMain() {
  const session = 'pfh-9f8e7d6c'
  const evs = []
  const raw = []
  let seq = 0
  let sec = 100
  const push = (ev) => {
    ev.provider = 'pfh'
    ev.session = session
    ev.seq = seq
    ev.prov = { chunk: hex(`${session}:${seq}`) }
    ev.ext ??= {}
    evs.push(ev)
    raw.push(JSON.stringify({ version: 1, sessionId: session, runId: 'run-1', type: ev.ext.type ?? ev.kind, timestamp: ev.ts, _mock: true }))
    seq++
  }
  const T = 'turn-1'
  push({ ts: at(sec++), kind: 'meta', ext: { type: 'session_started', workspace: '/home/me/proj' } })
  push({ ts: at(sec++), kind: 'turn_started', role: 'user', turn: { id: T, n: 1 }, text: 'Add a --json flag to the status command.', ext: { type: 'turn_started', message: { role: 'user' } } })
  push({ ts: at(sec++), kind: 'step_started', turn: { id: T, n: 1 }, step: { id: 'step-1', n: 1 }, ext: { type: 'step_started' } })
  push({ ts: at(sec++), kind: 'request_header', turn: { id: T, n: 1 }, step: { id: 'step-1', n: 1 }, ext: { type: 'request_header', modelId: 'gpt-5', toolNames: ['read_file', 'edit_file', 'shell'], systemSections: [{ id: 'base', content: 'You are pfh, a coding agent. Keep changes small and run the tests.' }] } })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'step-1', n: 1 },
    reasoning: 'Need to look at the CLI definition first.',
    text: "I'll look at how `status` is wired up.",
    ext: { type: 'message_committed', message: { role: 'assistant' } },
  })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'step-1', n: 1 },
    tool: { call_id: 'call_x1', name: 'read_file', input: { path: 'src/main.rs', start: 1, end: 80 } },
    ext: { type: 'tool_call_started' },
  })
  push({
    ts: at(sec++),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T, n: 1 },
    step: { id: 'step-1', n: 1 },
    tool: { call_id: 'call_x1', name: 'read_file', output: { content: 'use clap::Parser;\n\n#[derive(Parser)]\nenum Cmd { Status, Ls, Cat { what: String } }\n', truncated: false }, status: 'success' },
    ext: { type: 'tool_call_finished', durationMs: 12 },
  })
  push({ ts: at(sec++), kind: 'meta', role: 'tool', ext: { type: 'message_committed', message: { role: 'tool', toolCallId: 'call_x1' } } })
  push({ ts: at(sec++), kind: 'step_completed', turn: { id: T, n: 1 }, step: { id: 'step-1', n: 1 }, model: 'gpt-5', usage: { input: 3000, output: 150 }, ext: { type: 'step_completed', finishReason: 'tool-calls' } })
  push({ ts: at(sec++), kind: 'step_started', turn: { id: T, n: 1 }, step: { id: 'step-2', n: 2 }, ext: { type: 'step_started' } })
  push({
    ts: at(sec++),
    kind: 'tool_call',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'step-2', n: 2 },
    tool: { call_id: 'call_x2', name: 'edit_file', input: { path: 'src/main.rs', old: 'Status,', new: 'Status { #[arg(long)] json: bool },' } },
    ext: { type: 'tool_call_started' },
  })
  push({
    ts: at(sec++),
    kind: 'tool_result',
    role: 'tool',
    turn: { id: T, n: 1 },
    step: { id: 'step-2', n: 2 },
    tool: { call_id: 'call_x2', name: 'edit_file', output: { error: 'old string not found (2 matches)' }, status: 'error' },
    ext: { type: 'tool_call_finished', durationMs: 3 },
  })
  push({ ts: at(sec++), kind: 'step_completed', turn: { id: T, n: 1 }, step: { id: 'step-2', n: 2 }, model: 'gpt-5', usage: { input: 3400, output: 90 }, ext: { type: 'step_completed' } })
  push({ ts: at(sec++), kind: 'step_started', turn: { id: T, n: 1 }, step: { id: 'step-3', n: 3 }, ext: { type: 'step_started' } })
  push({
    ts: at(sec++),
    kind: 'message',
    role: 'assistant',
    turn: { id: T, n: 1 },
    step: { id: 'step-3', n: 3 },
    text: 'The edit target was ambiguous; I stopped here. `Status` appears twice in `src/main.rs` — which one is the subcommand enum?',
    ext: { type: 'message_committed', message: { role: 'assistant' } },
  })
  push({ ts: at(sec++), kind: 'step_completed', turn: { id: T, n: 1 }, step: { id: 'step-3', n: 3 }, model: 'gpt-5', usage: { input: 3600, output: 60 }, ext: { type: 'step_completed', finishReason: 'stop' } })
  push({ ts: at(sec++), kind: 'turn_completed', turn: { id: T, n: 1 }, model: 'gpt-5', usage: { input: 10000, output: 300, cache_read: 6000 }, ext: { type: 'turn_completed', steps: 3 } })
  return { session, parent: null, evs, raw }
}

// ---------- 会话表 ----------

const built = [claudeMain(), claudeSub(), pfhMain()]
for (const b of built) {
  for (const ev of b.evs) if (ev.tool?.name) ev.tool.category = categoryOf(ev.tool.name)
}

// slim 省略掉的 base64：键是 `<seq>:<序号>`，值是原文。第一个会话的第一条工具结果带一张图
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
{
  const ev = built[0].evs.find((e) => e.kind === 'tool_result' && Array.isArray(e.tool?.output))
  built[0].blobs = { [`${ev.seq}:0`]: PNG_1PX }
  ev.tool.output.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: `harl:elided:${ev.seq}:0:${PNG_1PX.length}` } })
}
const sources = {
  'a1b2c3d4-0000-4000-8000-000000000001': 'C:/Users/me/.claude/projects/E--code-harl/a1b2c3d4-0000-4000-8000-000000000001.jsonl',
  'agent-abc123': 'C:/Users/me/.claude/projects/E--code-harl/a1b2c3d4-0000-4000-8000-000000000001/subagents/agent-abc123.jsonl',
  'pfh-9f8e7d6c': '/home/me/.pfh/agent/protocol-events/pfh-9f8e7d6c.jsonl',
}

const sessions = built.map((b, i) => {
  const rawText = b.raw.join('\n') + '\n'
  return {
    info: {
      id: hex(`tree:${b.session}`),
      provider: b.evs[0].provider,
      machine: 'mock-machine',
      source: sources[b.session],
      session: b.session,
      parent_session: b.parent,
      kind: b.parent ? 'subagent' : 'main',
      label: null,
      run: null,
      run_title: null,
      size: Buffer.byteLength(rawText),
      lines: b.raw.length,
      mtime: at(200 + i * 60),
      captured_at: at(300 + i * 60),
    },
    events: b.evs,
    blobs: b.blobs ?? {},
    raw: rawText,
  }
})

// 再塞一堆只有列表项没有事件的会话，看看列表密度
for (let i = 0; i < 40; i++) {
  const s = `ffff0000-0000-4000-8000-${String(i).padStart(12, '0')}`
  sessions.push({
    info: {
      id: hex(`tree:${s}`),
      provider: i % 3 === 0 ? 'pfh' : 'claude-code',
      machine: i % 5 === 0 ? 'laptop' : 'mock-machine',
      source: i % 3 === 0 ? `/home/me/work/proj-${i}/.pfh/agent/protocol-events/${s}.jsonl` : `C:/Users/me/.claude/projects/E--code-proj-${i % 7}/${s}.jsonl`,
      session: s,
      parent_session: null,
      kind: 'main',
      label: null,
      run: null,
      run_title: null,
      size: 1000 + i * 73371,
      lines: 10 + i * 37,
      mtime: at(-i * 3600 * 5),
      captured_at: at(-i * 3600 * 4),
    },
    events: [],
    raw: '',
  })
}

// ---------- /api/version：总是假装有新版本，方便看侧栏的更新提示 ----------
let mockVersion = '0.0.1'
const versionInfo = () => ({
  current: mockVersion,
  latest: { version: '0.1.0', url: 'https://github.com/Jannchie/harl/releases', notes: 'mock release', published_at: null },
  update_available: mockVersion !== '0.1.0',
  can_update: true,
  reason: null,
})

const status = {
  data_dir: 'C:/Users/me/.harl',
  machine: 'mock-machine',
  machines: { 'mock-machine': 'MOCK-DESKTOP', laptop: 'mock-laptop' },
  sources: sessions.length,
  records: sessions.length + 12,
  logical_bytes: sessions.reduce((a, s) => a + s.info.size, 0),
  packs: 3,
  pack_bytes: Math.round(sessions.reduce((a, s) => a + s.info.size, 0) * 0.29),
  chunks: sessions.reduce((a, s) => a + s.info.lines, 0),
  index_bytes: 1_234_567,
}


// ---------- /api/summary：合成一个月的汇总 ----------
// 形状对着 src/api.ts 的 Summary；数字量级模仿真实归档（几百会话、几千美元、几十小时）但全是伪随机合成的。

function makeSummary(tzOffsetMin, from = null, to = null) {
  let seed = 0x9e3779b9
  const rnd = () => {
    seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) ^ (seed >>> 13)) >>> 0
    return seed / 0x100000000
  }
  const zeroTk = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0, reasoning: 0 })
  const addTk = (a, b) => {
    a.input += b.input
    a.output += b.output
    a.cache_read += b.cache_read
    a.cache_write += b.cache_write
    a.cache_write_1h += b.cache_write_1h
    a.reasoning += b.reasoning
  }
  // 名字是编的；cached 表示 Anthropic 形状的 token（有 cache 写），费用由前端 llm-pricing 算
  const MODELS = [
    { name: 'claude-opus-5', provider: 'claude-code', weight: 0.6, cached: true },
    { name: 'claude-sonnet-5', provider: 'claude-code', weight: 0.2, cached: true },
    { name: 'claude-fable-5-1', provider: 'claude-code', weight: 0.1, cached: true },
    { name: 'claude-haiku-4-5', provider: 'claude-code', weight: 0.02, cached: true },
    { name: 'deepseek-v4-flash', provider: 'pfh', weight: 0.06, cached: false },
    { name: 'gpt-5.6-luna', provider: 'pfh', weight: 0.02, cached: false },
  ]
  const TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'AskUserQuestion', 'Glob', 'Agent', 'WebFetch', 'WebSearch', 'PowerShell', 'ToolSearch', 'Skill', 'Monitor', 'TaskStop', 'Grep', 'bash', 'edit_file', 'read_file', 'mcp__browser__computer', 'mcp__browser__batch']
  const totals = { sessions: 0, turns: 0, steps: 0, tool_calls: 0, tool_failures: 0, tokens: zeroTk(), model_ms: 0, tool_ms: 0, wall_ms: 0, first_ts: null, last_ts: null, review: { reviews: 0, blocked: 0, unavailable: 0, by_reason: {} }, signals: { steers: 0, interrupts: 0, compactions: 0 }, hook_ms: 0 }
  const REASONS = ['Remote Shell Writes', 'Irreversible Local Destruction', 'Credential Access', '']
  // 全部数据的跨度，不受 from/to 影响
  let availFirst = null
  let availLast = null
  const by_provider = {}
  const by_model = {}
  const by_tool = {}
  const by_category = {}
  // 推理强度 / skill → 模型 → 聚合
  const by_effort = {}
  const by_skill = {}
  const EFFORTS = ['medium', 'medium', 'high', 'medium', 'max', 'xhigh', 'low']
  const SKILLS = ['commit-writing', 'frontend-design', 'simplify', 'dataviz', 'readme-writing']
  const addTag = (into, tag, model, a) => {
    const x = ((into[tag] ??= {})[model] ??= { steps: 0, tokens: zeroTk(), model_ms: 0 })
    x.steps += a.steps
    addTk(x.tokens, a.tokens)
    x.model_ms += a.model_ms
  }
  const dailyMap = new Map()
  // (dow, hour) → 稀疏格子，和真后端一样
  const hourly = new Map()
  const sessionsOut = []

  const end = new Date(t0)
  const start = new Date(t0 - 31 * 86400e3)
  const pad = (n) => String(n).padStart(2, '0')
  const localParts = (d) => {
    const l = new Date(d.getTime() + tzOffsetMin * 60e3)
    return { date: `${l.getUTCFullYear()}-${pad(l.getUTCMonth() + 1)}-${pad(l.getUTCDate())}`, dow: (l.getUTCDay() + 6) % 7, hour: l.getUTCHours() }
  }

  // 上下文组成 / skill 加载 / 命令程序 / 标题和消息：都按 i 确定性地给，不动 rnd() 的序列
  const CATS = ['system', 'tools', 'user', 'inject', 'skill', 'assistant', 'tool', 'other']
  const zeroMix = () => Object.fromEntries(CATS.map((c) => [c, 0]))
  const addMix = (a, b) => {
    for (const c of CATS) a[c] += b[c]
  }
  // 八类的占比按 i 抖一点；最后一类拿余数，合计正好等于 total
  const mixOf = (total, i) => {
    const w = [0.06, 0.08, 0.05 + (i % 4) * 0.01, 0.04, i % 3 === 0 ? 0.05 : 0, 0.22 + (i % 5) * 0.02, 0.45 - (i % 5) * 0.02, 0.03]
    const sum = w.reduce((a, x) => a + x, 0)
    const out = {}
    let left = total
    CATS.forEach((c, k) => {
      const v = k === CATS.length - 1 ? left : Math.floor((total * w[k]) / sum)
      out[c] = v
      left -= v
    })
    return out
  }
  const PROGRAMS = ['git', 'pnpm', 'cargo', 'rg', 'ls', 'node', 'python', 'grep', 'npm', 'curl', 'gh', 'cat']
  const SKILL_META = {
    'commit-writing': { source: 'user', path: 'C:/Users/me/.claude/skills/commit-writing' },
    'frontend-design': { source: 'plugin', path: 'C:/Users/me/.claude/plugins/cache/frontend/skills/frontend-design' },
    simplify: { source: 'bundled', path: 'bundled:simplify' },
    dataviz: { source: 'user', path: 'C:/Users/me/.claude/skills/dataviz/SKILL.md' },
    'readme-writing': { source: 'project', path: 'E:/code/proj-2/.claude/skills/readme-writing' },
  }
  const TITLES = ['修一下仪表盘的日历点选', 'Add pagination to the session list', '看看 summary.rs 为什么慢', 'Refactor the pricing module', '写 commit message', '把上下文组成接到会话卡片上', 'Investigate flaky test in store.rs', '升级 vite 到 7', 'Explain the fold algorithm', '加一个 skill 加载排行']
  const LAST_USER = ['好，再跑一遍 typecheck', 'looks good, ship it', '这里为什么要用 AbortController？', 'can you also update the mock?', '先别提交，等我看一下', 'try again with --release', '把颜色和上下文视图对齐', 'what does ctx_estimated mean here…']
  const useAdd = (into, name, n, failures, ts, extra) => {
    const u = (into[name] ??= { n: 0, failures: 0, sessions: 0, ...extra })
    u.n += n
    u.failures += failures
    u.sessions++
    if (!u.last_ts || ts > u.last_ts) u.last_ts = ts
  }
  const skills = {}
  const programs = {}
  const composition = zeroMix()
  // 子 agent 挂到最近的一个主会话下面，会话家族才对得上
  let lastMain = null

  const N = 180
  for (let i = 0; i < N; i++) {
    const isSub = rnd() < 0.6
    const m = MODELS[Math.min(MODELS.length - 1, Math.floor(rnd() ** 2 * MODELS.length))]
    const provider = m.provider
    // 工作日、白天更密
    let startTs
    for (;;) {
      startTs = new Date(start.getTime() + rnd() * (end - start))
      const { dow, hour } = localParts(startTs)
      const w = (dow < 5 ? 1 : 0.4) * (hour >= 9 && hour <= 23 ? 1 : 0.15)
      if (rnd() < w) break
    }
    const turns = isSub ? 1 : 1 + Math.floor(rnd() ** 2 * 12)
    const steps = turns * (3 + Math.floor(rnd() * 40))
    const tool_calls = Math.floor(steps * (0.8 + rnd() * 0.5))
    const failures = Math.floor(tool_calls * rnd() * 0.08)
    const tk = {
      input: Math.floor(steps * (m.cached ? 5 : 20000) * (0.5 + rnd())),
      output: Math.floor(steps * 800 * (0.3 + rnd())),
      cache_read: Math.floor(steps * (m.cached ? 220000 : 200000) * (0.5 + rnd())),
      cache_write: Math.floor(steps * (m.cached ? 4000 : 0) * (0.5 + rnd())),
    }
    // Claude Code 默认写 1 小时缓存；按 i 给，不动 rnd() 的序列
    tk.cache_write_1h = provider === 'claude-code' && i % 4 !== 0 ? Math.floor(tk.cache_write * 0.9) : 0
    tk.reasoning = provider === 'codex' ? Math.floor(tk.output * 0.4) : 0
    const model_ms = steps * (5000 + rnd() * 15000)
    const tool_ms = tool_calls * (200 + rnd() ** 3 * 60000)
    const wall_ms = (model_ms + tool_ms) * (1.02 + rnd() * 0.3)
    const endTs = new Date(startTs.getTime() + wall_ms)
    const sid = `${hex(`s${i}`).slice(0, 8)}-0000-4000-8000-${String(i).padStart(12, '0')}`
    if (!availFirst || startTs.toISOString() < availFirst) availFirst = startTs.toISOString()
    if (!availLast || endTs.toISOString() > availLast) availLast = endTs.toISOString()
    // 范围过滤：真后端按 turn 过滤，这里一个会话当一个 turn 桶，按开始日期算
    const { date, dow, hour } = localParts(startTs)
    // 不能 continue：rnd() 的调用序列要和不过滤时一致，available 才稳定
    const inRange = !((from && date < from) || (to && date > to))

    const parent = isSub ? lastMain : null
    if (!isSub) lastMain = sid
    const prompt = tk.input + tk.cache_read + tk.cache_write
    const peak_ctx = Math.floor((prompt / steps) * 1.6)
    const ctx = Math.floor(peak_ctx * (0.5 + (i % 5) / 10))
    const lastTs = endTs.toISOString()
    // 范围内这个会话的工具 / skill / 程序表，下面的工具循环里填
    const row = {
      id: hex(`tree:mock-summary-${i}`),
      provider,
      session: sid,
      source: provider === 'pfh' ? `/home/me/work/proj-${i % 5}/.pfh/agent/protocol-events/${sid}.jsonl` : `C:/Users/me/.claude/projects/E--code-proj-${i % 7}/${sid}.jsonl`,
      title: isSub ? `subagent: ${TITLES[(i + 3) % TITLES.length]}` : i % 11 === 5 ? null : TITLES[i % TITLES.length],
      cwd: provider === 'pfh' ? `/home/me/work/proj-${i % 5}` : `E:/code/proj-${i % 7}`,
      parent_session: parent,
      turns,
      steps,
      tool_calls,
      tool_failures: failures,
      tokens: tk,
      model_ms,
      tool_ms,
      wall_ms,
      first_ts: startTs.toISOString(),
      last_ts: lastTs,
      by_model: { [m.name]: { steps, tokens: tk, model_ms } },
      peak_ctx,
      compactions: turns > 8 ? 1 : 0,
      last_user: isSub ? null : LAST_USER[i % LAST_USER.length],
      ctx,
      ctx_parts: mixOf(ctx, i + 1),
      ctx_estimated: provider === 'pfh' && i % 4 === 0,
      composition: mixOf(prompt, i),
      tools: {},
      skills: {},
      programs: {},
    }
    if (inRange) sessionsOut.push(row)
    if (inRange && provider === 'claude-code' && i % 3 === 0) {
      const name = SKILLS[i % SKILLS.length]
      const n = 1 + (i % 4)
      row.skills[name] = n
      useAdd(skills, name, n, 0, lastTs, SKILL_META[name])
    }
    if (inRange) addMix(composition, row.composition)

    if (inRange) {
      totals.sessions++
      totals.turns += turns
      totals.steps += steps
      totals.tool_calls += tool_calls
      totals.tool_failures += failures
      addTk(totals.tokens, tk)
      totals.model_ms += model_ms
      totals.tool_ms += tool_ms
      totals.wall_ms += wall_ms
      // 协作节点同样按 i 确定性地给
      totals.signals.steers += i % 5 === 0 ? 1 + (i % 3) : 0
      totals.signals.interrupts += i % 7 === 0 ? 1 : 0
      totals.signals.compactions += turns > 8 ? 1 : 0
      if (provider === 'claude-code') totals.hook_ms += turns * 300
      // auto 模式审查只有 Claude Code 有；按 i 确定性地给，不动 rnd() 的序列
      if (provider === 'claude-code') {
        const blocked = i % 9 === 0 ? 1 + (i % 3) : 0
        totals.review.reviews += Math.floor(tool_calls * 0.6)
        totals.review.blocked += blocked
        totals.review.unavailable += i % 13 === 0 ? 1 : 0
        if (blocked) totals.review.by_reason[REASONS[i % REASONS.length]] = (totals.review.by_reason[REASONS[i % REASONS.length]] ?? 0) + blocked
      }
      // 推理强度 pfh 没有；skill 只有 Claude Code 的一部分会话，占它的一部分步
      if (provider !== 'pfh') addTag(by_effort, EFFORTS[i % EFFORTS.length], m.name, { steps, tokens: tk, model_ms })
      if (provider === 'claude-code' && i % 3 === 0) {
        const f = 0.2 + (i % 5) / 10
        const part = { input: Math.floor(tk.input * f), output: Math.floor(tk.output * f), cache_read: Math.floor(tk.cache_read * f), cache_write: Math.floor(tk.cache_write * f), cache_write_1h: Math.floor(tk.cache_write_1h * f), reasoning: Math.floor(tk.reasoning * f) }
        addTag(by_skill, SKILLS[i % SKILLS.length], m.name, { steps: Math.max(1, Math.floor(steps * f)), tokens: part, model_ms: model_ms * f })
      }
      if (!totals.first_ts || startTs.toISOString() < totals.first_ts) totals.first_ts = startTs.toISOString()
      if (!totals.last_ts || endTs.toISOString() > totals.last_ts) totals.last_ts = endTs.toISOString()

      const bp = (by_provider[provider] ??= { sessions: 0, turns: 0, tokens: zeroTk(), model_ms: 0, tool_ms: 0, wall_ms: 0, by_model: {} })
      bp.sessions++
      bp.turns += turns
      addTk(bp.tokens, tk)
      bp.model_ms += model_ms
      bp.tool_ms += tool_ms
      bp.wall_ms += wall_ms

      for (const table of [by_model, bp.by_model]) {
        const bm = (table[m.name] ??= { steps: 0, tokens: zeroTk(), model_ms: 0 })
        bm.steps += steps
        addTk(bm.tokens, tk)
        bm.model_ms += model_ms
      }
    }

    // 工具：按 Zipf 分给几种工具
    let leftCalls = tool_calls
    let leftMs = tool_ms
    let leftFail = failures
    const pool = provider === 'pfh' ? TOOLS.slice(15) : TOOLS.slice(0, 15)
    for (let k = 0; k < pool.length && leftCalls > 0; k++) {
      const share = k === pool.length - 1 ? 1 : 0.25 / (k + 1)
      const c = Math.min(leftCalls, Math.max(1, Math.round(tool_calls * share)))
      const ms = Math.min(leftMs, tool_ms * share * (0.5 + rnd()))
      const f = Math.min(leftFail, Math.round(failures * share * rnd() * 2))
      if (inRange) {
        const cat = categoryOf(pool[k])
        const bt = (by_tool[pool[k]] ??= { category: cat, calls: 0, failures: 0, ms: 0 })
        bt.calls += c
        bt.failures += f
        bt.ms += ms
        bt.sessions = (bt.sessions ?? 0) + 1
        if (!bt.last_ts || lastTs > bt.last_ts) bt.last_ts = lastTs
        const bc = (by_category[cat] ??= { category: cat, calls: 0, failures: 0, ms: 0 })
        bc.calls += c
        bc.failures += f
        bc.ms += ms
        row.tools[pool[k]] = c
        // shell 调用拆成程序：每次调用记一到三个程序（按 i、k 确定性地挑）
        if (cat === 'shell') {
          const kinds = 1 + ((i + k) % 3)
          for (let j = 0; j < kinds; j++) {
            const p = PROGRAMS[(i * 7 + j * 5) % PROGRAMS.length]
            if (row.programs[p]) continue
            const n = Math.max(1, Math.round(c / (j + 1.5)))
            const pf = Math.min(n, Math.round(f / (j + 1)))
            row.programs[p] = n
            useAdd(programs, p, n, pf, lastTs, {})
          }
        }
      }
      leftCalls -= c
      leftMs -= ms
      leftFail -= f
    }

    if (!inRange) continue
    const d = dailyMap.get(date) ?? { date, turns: 0, steps: 0, tool_calls: 0, tokens: zeroTk(), model_ms: 0, tool_ms: 0, wall_ms: 0, by_model: {}, by_provider: {}, by_effort: {}, tools: {}, skills: {}, programs: {}, composition: zeroMix() }
    d.turns += turns
    for (const [field, table] of [['tools', row.tools], ['skills', row.skills], ['programs', row.programs]]) {
      for (const [k, v] of Object.entries(table)) d[field][k] = (d[field][k] ?? 0) + v
    }
    addMix(d.composition, row.composition)
    if (provider !== 'pfh') d.by_effort[EFFORTS[i % EFFORTS.length]] = (d.by_effort[EFFORTS[i % EFFORTS.length]] ?? 0) + steps
    d.steps += steps
    d.tool_calls += tool_calls
    addTk(d.tokens, tk)
    d.model_ms += model_ms
    d.tool_ms += tool_ms
    d.wall_ms += wall_ms
    const dm = (d.by_model[m.name] ??= { steps: 0, tokens: zeroTk(), model_ms: 0 })
    dm.steps += steps
    addTk(dm.tokens, tk)
    dm.model_ms += model_ms
    const dp = ((d.by_provider[provider] ??= {})[m.name] ??= { steps: 0, tokens: zeroTk(), model_ms: 0 })
    dp.steps += steps
    addTk(dp.tokens, tk)
    dp.model_ms += model_ms
    dailyMap.set(date, d)
    const cell = hourly.get(`${dow},${hour}`) ?? { weekday: dow, hour, turns: 0, model_ms: 0, tool_ms: 0, wall_ms: 0, by_model: {} }
    cell.turns += turns
    cell.model_ms += model_ms
    cell.tool_ms += tool_ms
    cell.wall_ms += wall_ms
    addTk((cell.by_model[m.name] ??= zeroTk()), tk)
    hourly.set(`${dow},${hour}`, cell)
  }

  return {
    tz_offset_min: tzOffsetMin,
    range: { from, to, since: null },
    filter: { providers: [], models: [], projects: [] },
    // 真后端的选项不受范围影响；mock 粗略用当前范围里出现过的
    options: {
      providers: Object.keys(by_provider),
      models: Object.keys(by_model),
      projects: [...new Set(sessionsOut.map((s) => s.cwd ?? ''))],
    },
    available: [availFirst, availLast],
    totals,
    by_provider,
    by_model,
    by_tool,
    by_category,
    by_effort,
    by_skill,
    skills,
    programs,
    composition,
    daily: [...dailyMap.values()].sort((a, b) => (a.date < b.date ? -1 : 1)),
    hourly: [...hourly.values()],
    sessions: sessionsOut,
    turn_durations: turnDurations(sessionsOut),
  }
}

// 和后端同一套分桶；mock 里一个会话的每个 turn 取平均时长
const TURN_EDGES_MS = [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 1800e3, 3600e3]
function turnDurations(rows) {
  const turns = rows.flatMap((r) => Array.from({ length: r.turns }, () => ({ r, ms: Math.round(r.wall_ms / r.turns) })))
  const ms = turns.map((t) => t.ms).sort((a, b) => a - b)
  const counts = Array(TURN_EDGES_MS.length + 1).fill(0)
  for (const v of ms) counts[TURN_EDGES_MS.filter((e) => e <= v).length]++
  const pct = (p) => ms[Math.max(1, Math.ceil(p * ms.length)) - 1] ?? 0
  const slowest = [...turns].sort((a, b) => b.ms - a.ms).slice(0, 10).map(({ r, ms }) => ({
    session_id: r.id, provider: r.provider, title: r.title, turn: `${r.session}-1`, ts: r.first_ts, wall_ms: ms, active_ms: Math.round((r.model_ms + r.tool_ms) / r.turns),
    steps: Math.round(r.steps / r.turns), tool_calls: Math.round(r.tool_calls / r.turns), by_model: r.by_model,
  }))
  return { edges_ms: TURN_EDGES_MS, counts, p50_ms: pct(0.5), p90_ms: pct(0.9), max_ms: ms[ms.length - 1] ?? 0, slowest }
}

const summaryCache = new Map()
function summaryFor(tz, from, to) {
  const key = `${tz}|${from ?? ''}|${to ?? ''}`
  if (!summaryCache.has(key)) summaryCache.set(key, makeSummary(tz, from, to))
  return summaryCache.get(key)
}

// 汇总里的会话也放进 /api/sessions：会话卡片靠列表项判断进行中、把子 agent 归到会话家族。
// 最新的一个主会话的 mtime 设成启动时刻，两分钟内能看到「进行中」
{
  const rows = makeSummary(0).sessions
  const newest = rows.filter((r) => !r.parent_session).reduce((a, r) => (!a || r.last_ts > a.last_ts ? r : a), null)
  for (const r of rows) {
    sessions.push({
      info: {
        id: r.id,
        provider: r.provider,
        machine: 'mock-machine',
        source: r.source,
        session: r.session,
        parent_session: r.parent_session,
        size: r.steps * 4000,
        lines: r.steps * 3,
        mtime: r === newest ? new Date().toISOString() : r.last_ts,
        captured_at: r.last_ts,
        title: r.title,
        cwd: r.cwd,
        kind: r.parent_session ? 'subagent' : 'main',
        label: null,
        run: null,
        run_title: null,
      },
      events: [],
      raw: '',
    })
  }
}

// 第一个主会话下面再挂两次 workflow 运行和一个 fork，看侧栏的分组。
// 第二次运行最新的那个 agent 还在写，根会话一行会显示「进行中」
{
  const root = 'a1b2c3d4-0000-4000-8000-000000000001'
  const dir = `C:/Users/me/.claude/projects/E--code-harl/${root}/subagents`
  /** 挂在 root 下面的一个 claude-code 子 agent；只有列表项，没有事件 */
  const mockAgent = ({ session, source, ts, mtime = at(ts), ...rest }) => ({
    info: {
      id: hex(`tree:${session}`),
      provider: 'claude-code',
      machine: 'mock-machine',
      source,
      session,
      parent_session: root,
      label: null,
      run: null,
      run_title: null,
      cwd: 'E:/code/harl',
      mtime,
      captured_at: at(ts),
      ...rest,
    },
    events: [],
    raw: '',
  })
  const runs = [
    { run: 'wf_mock-0001', title: '仔细研究一下实现，看看有没有别的大问题', labels: ['review:server', 'review:web', 'review:docs', 'verify:server', 'verify:web'] },
    { run: 'wf_mock-0002', title: 'fix the sidebar grouping and add tests', labels: Array.from({ length: 12 }, (_, i) => `fix:part-${i + 1}`) },
  ]
  runs.forEach((r, ri) => {
    const base = -3600 * (ri ? 0 : 6)
    r.labels.forEach((label, i) => {
      const s = `agent-wf${ri}${String(i).padStart(14, '0')}`
      const live = ri === 1 && i === r.labels.length - 1
      sessions.push(
        mockAgent({
          session: s,
          source: `${dir}/workflows/${r.run}/${s}.jsonl`,
          kind: 'workflow',
          label,
          run: `req:${hex(r.title).slice(0, 12)}`,
          run_title: r.title,
          title: `${label.split(':')[1]} 部分：按 findings.md 的编号逐条处理`,
          size: 20000 + i * 1000,
          lines: 40 + i,
          ts: base - i * 60,
          ...(live && { mtime: new Date().toISOString() }),
        }),
      )
    })
  })
  sessions.push(
    mockAgent({
      session: 'agent-fork0001',
      source: `${dir}/agent-fork0001.jsonl`,
      kind: 'fork',
      title: 'Evaluate remaining features',
      size: 9000,
      lines: 30,
      ts: -7200,
    }),
  )
}

const byId = new Map(sessions.map((s) => [s.info.id, s]))

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'access-control-allow-origin': '*' })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, `http://${HOST}:${PORT}`)
    const p = url.pathname
    console.log(req.method, p)
    if (p === '/api/version') return send(res, 200, versionInfo())
    if (p === '/api/update' && req.method === 'POST') {
      // 假装下载两秒、再"重启"：之后 current 变成新版本
      setTimeout(() => (mockVersion = '0.1.0'), 2000)
      return send(res, 200, { version: '0.1.0' })
    }
    if (p === '/api/status') return send(res, 200, status)
    if (p === '/api/sessions') return send(res, 200, sessions.map((s) => s.info))
    if (p === '/api/summary') {
      const tz = Number(url.searchParams.get('tz') ?? 0)
      if (!Number.isFinite(tz)) return send(res, 400, { error: 'bad tz' })
      const dateRe = /^\d{4}-\d{2}-\d{2}$/
      let from = url.searchParams.get('from')
      const to = url.searchParams.get('to')
      if ((from && !dateRe.test(from)) || (to && !dateRe.test(to))) return send(res, 400, { error: 'bad from/to' })
      // mock 只按天切：滚动窗口的起点粗略换成它那天的本地日期
      const since = url.searchParams.get('since')
      if (since) {
        const t = Date.parse(since)
        if (Number.isNaN(t)) return send(res, 400, { error: 'bad since' })
        const d = new Date(t + tz * 60e3).toISOString().slice(0, 10)
        if (!from || d > from) from = d
      }
      // 真后端首次要算几秒，这里也拖一下，方便看加载态
      const delay = summaryCache.size ? 0 : 1500
      return setTimeout(() => send(res, 200, summaryFor(Math.round(tz), from || null, to || null)), delay)
    }
    const blob = p.match(/^\/api\/sessions\/([^/]+)\/blobs\/(\d+)\/(\d+)$/)
    if (blob) {
      const text = byId.get(decodeURIComponent(blob[1]))?.blobs?.[`${blob[2]}:${blob[3]}`]
      return text ? send(res, 200, text, 'text/plain; charset=utf-8') : send(res, 404, 'no such blob', 'text/plain; charset=utf-8')
    }
    const m = p.match(/^\/api\/sessions\/([^/]+)\/(events|raw)$/)
    if (m) {
      const s = byId.get(decodeURIComponent(m[1]))
      if (!s) return send(res, 404, { error: 'no such session' })
      if (m[2] === 'events') return send(res, 200, s.events)
      return send(res, 200, s.raw, 'text/plain; charset=utf-8')
    }
    send(res, 404, { error: 'not found' })
  })
  .listen(PORT, HOST, () => console.log(`mock api on http://${HOST}:${PORT}`))
