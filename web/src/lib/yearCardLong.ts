// 分享图的长图：宽 1080，内容和页面差不多全，从上往下排，排完才知道多高。
// 每一块先算好自己的高度，再给一个「从 y 开始画」的函数；没有数据的块不排。
// 不放的：短句（对话原文）、工具和 skill（名字可能是自己起的）、项目。会话纪录只有日期。
import { t } from '../i18n'
import { fmtBig, fmtInt, fmtMonthDay, fmtMs, fmtShare, monthNames, pad, tn, weekdayNames } from './format'
import { cardModel, columns, drawGalaxy, drawLegend, drawMark, legendRow, legendRows, type Scene, type Stat, throughText } from './yearCardParts'
import type { Pen } from './yearCardPen'
import type { YearReport } from './yearTypes'
import { reignsOf } from './yearReport'
import { factText } from './yearText'

interface Block {
  h: number
  draw: (y: number) => void
}

const W = 1080
const M = 72
const CW = W - M * 2
/** 在手机上看时缩到三分之一多一点，最小的字比竖版大 */
const SMALL = 26
const BODY = 30
/** 分隔线两边 */
const SECTION = 64
const COL_GAP = 56

const present = (b: Block | null): b is Block => b !== null

function stack(gap: number, ...items: (Block | null)[]): Block {
  const all = items.filter(present)
  return {
    h: all.reduce((a, b) => a + b.h, 0) + gap * Math.max(0, all.length - 1),
    draw(y) {
      for (const b of all) {
        b.draw(y)
        y += b.h + gap
      }
    },
  }
}

const beside = (...items: Block[]): Block => ({ h: Math.max(...items.map((b) => b.h)), draw: (y) => items.forEach((b) => b.draw(y)) })

/** 一段字，折成几行 */
function para(p: Pen, s: string, size: number, o: { x?: number; w?: number; weight?: 400 | 500 | 600; color?: string; lines?: number } = {}): Block {
  const ls = p.wrap(s, o.w ?? CW, o.lines ?? 2, size, o.weight)
  const cap = p.cap(size, o.weight)
  const lh = Math.round(size * 1.35)
  return { h: cap + lh * (ls.length - 1), draw: (y) => p.lines(ls, o.x ?? M, y + cap, lh, { size, weight: o.weight, color: o.color }) }
}
const heading = (p: Pen, s: string) => para(p, s, 46, { weight: 500 })
const note = (p: Pen, s: string) => para(p, s, SMALL, { color: p.c.fg2 })

/** 大数配说明的格子，n 栏 */
function grid(p: Pen, stats: Stat[], n: number, size = 52): Block {
  const cols = columns(M, CW, n, 32)
  const rows: Block[] = []
  for (let i = 0; i < stats.length; i += n) {
    rows.push(
      beside(
        ...stats.slice(i, i + n).map((v, k) => {
          const c = cols[k]!
          const cap = p.cap(size, 500)
          const label = para(p, v.label, SMALL, { x: c.x, w: c.w, color: p.c.fg2 })
          return {
            h: cap + 20 + label.h,
            draw(y: number) {
              p.text(v.value, c.x, y + cap, c.w, { size, min: 30, weight: 500 })
              label.draw(y + cap + 20)
            },
          }
        }),
      ),
    )
  }
  return stack(44, ...rows)
}

interface Bar {
  n: number
  top: boolean
  label?: string
}

/** 一排柱子，标签在下面。最高的那根用正文色 */
function bars(p: Pen, items: Bar[], x: number, w: number, h: number, fill: number): Block {
  const max = Math.max(...items.map((i) => i.n))
  const pitch = w / items.length
  const bw = pitch * fill
  return {
    h: h + 42,
    draw(y) {
      items.forEach((b, i) => {
        const bh = b.n > 0 ? Math.max(4, (b.n / max) * h) : 2
        const bx = x + i * pitch
        p.rect(b.top ? p.c.fg : b.n > 0 ? p.c.idle : p.c.line, bx, y + h - bh, bw, bh)
        if (b.label) p.text(b.label, fill > 0.7 ? bx + bw / 2 : bx, y + h + 38, pitch * 4, { size: SMALL, color: p.c.fg2, align: fill > 0.7 ? 'center' : 'left' })
      })
    },
  }
}

const HBAR = 46
/** 横着的条：名字、条、数 */
function hbars(p: Pen, items: { name: string; n: number; top: boolean }[], x: number, w: number): Block {
  const max = Math.max(...items.map((i) => i.n))
  const nw = Math.max(...items.map((i) => p.width(i.name, SMALL))) + 20
  const vw = Math.max(...items.map((i) => p.width(fmtInt(i.n), SMALL))) + 20
  return {
    h: HBAR * items.length - 20,
    draw(y) {
      items.forEach((b, i) => {
        const by = y + 20 + i * HBAR
        p.text(b.name, x, by, nw, { size: SMALL, color: p.c.fg2 })
        p.rect(b.top ? p.c.fg : p.c.idle, x + nw, by - 16, (b.n / max) * (w - nw - vw), 14)
        p.text(fmtInt(b.n), x + w, by, vw, { size: SMALL, align: 'right' })
      })
    },
  }
}

function header(s: Scene): Block {
  const { p, r } = s
  const YEAR = 200
  const cap = p.cap(YEAR, 600)
  return {
    h: cap,
    draw(y) {
      p.text(String(r.year), M, y + cap, CW, { size: YEAR, weight: 600 })
      if (r.ongoing) p.text(throughText(r), W - M, y + cap, CW / 2 - 40, { size: SMALL, color: p.c.fg2, align: 'right' })
    },
  }
}

function galaxy(s: Scene): Block {
  const rows = legendRows(s, CW, true)
  const legend = rows.length ? 40 + legendRow(s.small) * rows.length : 0
  return {
    h: CW + legend,
    draw(y) {
      drawGalaxy(s, M, y, CW, CW)
      if (legend) drawLegend(s, rows, M, y + CW + legend - 6, CW, 'center')
    },
  }
}

function numbers({ p, r, stats }: Scene): Block | null {
  const x = r.totals
  const more: [number, string, string][] = [
    [x.turns, fmtInt(x.turns), t('yearCard.stat.turns')],
    [x.subagents, fmtInt(x.subagents), t('yearCard.stat.subagents')],
    [x.outputTokens, fmtBig(x.outputTokens), t('yearCard.stat.output')],
  ]
  const all = [...stats, ...more.filter(([n]) => n > 0).map(([, value, label]) => ({ value, label }))]
  return all.length ? grid(p, all, 3) : null
}

function calendar({ p, r }: Scene): Block | null {
  const d = r.busiestDay
  const max = Math.max(...r.months.map((m) => m.tokens))
  if (!d || max <= 0) return null
  const names = monthNames('short')
  const body = t('year.calendar.busiestBody', { tokens: fmtBig(d.tokens), turns: tn('year.scale.turns', d.turns), time: fmtMs(d.active_ms) })
  return stack(
    52,
    stack(24, heading(p, t('year.calendar.busiest', { date: fmtMonthDay(d.date) })), note(p, body)),
    stack(
      28,
      para(p, t('year.calendar.months'), SMALL, { weight: 500 }),
      bars(p, r.months.map((m) => ({ n: m.tokens, top: m.tokens === max, label: names[m.month - 1] })), M, CW + 16, 220, 0.8),
    ),
  )
}

function rhythm({ p, r }: Scene): Block | null {
  const { hours, weekdays, peakHour, peakWeekday } = r.rhythm
  if (!hours.some((n) => n > 0)) return null
  // 总共没几天的年份，一周的分布只是巧合
  const week = r.totals.activeDays >= 7
  const lw = week ? 520 : CW
  const day = bars(p, hours.map((n, h) => ({ n, top: h === peakHour, label: h % 6 ? undefined : String(h) })), M, lw, 268, 0.68)
  const names = weekdayNames('short')
  const wx = M + lw + COL_GAP
  return stack(
    52,
    heading(p, t('year.rhythm.peak', { hour: `${pad(peakHour)}:00`, h: peakHour })),
    week ? beside(day, hbars(p, weekdays.map((n, i) => ({ name: names[i]!, n, top: i === peakWeekday })), wx, W - M - wx)) : day,
  )
}

const RANK = 78
function models({ p, r }: Scene): Block | null {
  const top = r.models[0]
  if (!top) return null
  if (r.totals.models <= 1) return heading(p, t('year.models.only', { model: cardModel(top.name) }))
  const reigns = reignsOf(r.months).filter((x) => x.model != null)
  // 只有一个月，月历说不出新东西
  const monthly = reigns.length > 1 || reigns.some((x) => x.to > x.from)
  const [left, right] = monthly ? columns(M, CW, 2, COL_GAP) : columns(M, CW, 1, 0)
  const rank: Block = {
    h: RANK * r.models.length - 30,
    draw(y) {
      r.models.forEach((m, i) => {
        const by = y + i * RANK
        const pw = p.text(fmtShare(m.share), left!.x + left!.w, by + 24, 160, { size: BODY, align: 'right' })
        p.text(cardModel(m.name), left!.x, by + 24, left!.w - pw - 16, { size: BODY, min: SMALL })
        p.rect(p.c.line, left!.x, by + 38, left!.w, 8)
        p.rect(i ? p.c.idle : p.c.fg, left!.x, by + 38, Math.max(4, left!.w * m.share), 8)
      })
    },
  }
  const title = (s: string, c: { x: number; w: number }) => para(p, s, SMALL, { ...c, weight: 500 })
  const lists = [stack(32, title(t('year.models.ranking'), left!), rank)]
  if (right) {
    const names = monthNames('short')
    const span = (a: number, b: number) => (a === b ? names[a - 1]! : `${names[a - 1]!}–${names[b - 1]!}`)
    const rows = reigns.map((x) => ({ when: span(x.from, x.to), model: cardModel(x.model!) }))
    const ww = Math.max(...rows.map((x) => p.width(x.when, SMALL))) + 24
    const pitch = Math.min(RANK, Math.max(48, (rank.h - 24) / Math.max(1, rows.length - 1)))
    lists.push(
      stack(32, title(t('year.models.monthly'), right), {
        h: pitch * (rows.length - 1) + 24,
        draw: (y) =>
          rows.forEach((x, i) => {
            p.text(x.when, right.x, y + 24 + i * pitch, ww, { size: SMALL, color: p.c.fg2 })
            p.text(x.model, right.x + ww, y + 24 + i * pitch, right.w - ww, { size: BODY, min: SMALL })
          }),
      }),
    )
  }
  return stack(52, heading(p, t('year.models.top', { model: cardModel(top.name), pct: fmtShare(top.share) })), beside(...lists))
}

/** 深浅跟着名次走，最大的那块最深 */
const LANG_ALPHA = [1, 0.72, 0.52, 0.38, 0.28]
function languages({ p, r }: Scene): Block | null {
  const ls = r.languages
  if (!ls.length) return null
  const swatch = (i: number, x: number, y: number, w: number, h: number) => {
    p.g.globalAlpha = LANG_ALPHA[i] ?? 0.28
    p.rect(p.c.fg, x, y, w, h)
    p.g.globalAlpha = 1
  }
  const strip: Block = {
    h: 56,
    draw(y) {
      p.rect(p.c.line, M, y, CW, 56)
      let x = M
      ls.forEach((l, i) => {
        const w = Math.max(3, CW * l.share)
        p.rect(p.c.bg, x, y, w, 56)
        swatch(i, x, y, w - 3, 56)
        x += w
      })
    },
  }
  const list: Block = {
    h: 52 * ls.length - 28,
    draw(y) {
      ls.forEach((l, i) => {
        const by = y + 24 + i * 52
        swatch(i, M, by - 20, 20, 20)
        p.text(l.name, M + 36, by, CW / 2, { size: BODY })
        p.text(t('year.languages.lines', { n: fmtBig(l.value) }), W - M - 130, by, 300, { size: BODY, align: 'right' })
        p.text(fmtShare(l.share), W - M, by, 110, { size: BODY, align: 'right', color: p.c.fg2 })
      })
    },
  }
  const title = heading(p, t('year.languages.title', { added: fmtBig(r.totals.linesAdded), removed: fmtBig(r.totals.linesRemoved) }))
  return stack(48, title, strip, list)
}

/** 命令行程序里可能有公司内部的工具名：图片是要发出去的，只放大家都有的 */
const PUBLIC_PROGRAM = new Set(
  (
    'git gh rg grep sed awk cat ls find head tail sort wc jq curl wget ssh scp rsync tar make cmake cargo rustc go gcc clang node npm npx pnpm yarn bun deno ' +
    'python python3 py pip uv uvx pytest ruff mypy docker kubectl helm terraform aws gcloud psql sqlite3 redis-cli ffmpeg vite vitest tsc eslint wrangler ' +
    'java mvn gradle dotnet swift xcodebuild ruby bundle php composer perl powershell pwsh tmux systemctl journalctl ps kill mkdir cp mv rm chmod touch diff tee xargs tr cut'
  ).split(' '),
)
const publicPrograms = (r: YearReport) => r.programs.filter((x) => PUBLIC_PROGRAM.has(x.name))

function programs({ p, r }: Scene): Block | null {
  const list = publicPrograms(r)
  const lead = list[0]
  if (!lead) return null
  return stack(
    52,
    heading(p, t('year.hands.ran', { name: lead.name, n: fmtInt(lead.value) }, lead.value)),
    list.length > 1 ? grid(p, list.slice(1).map((x) => ({ value: fmtInt(x.value), label: x.name })), 4, 42) : null,
  )
}

function facts({ p, r }: Scene): Block | null {
  // 打字那条要带上折算的前提，说明长，只在页面上放
  // git 上了命令行程序的榜就不再说一遍
  const git = publicPrograms(r).some((x) => x.name === 'git')
  const list = r.facts.filter((f) => f.id !== 'typing' && !(git && f.id === 'gitRuns')).map(factText)
  return list.length ? stack(52, heading(p, t('year.facts')), grid(p, list, list.length === 4 ? 2 : 3, 48)) : null
}

function records({ p, r }: Scene): Block | null {
  const show = { longest: fmtMs, longestTurn: fmtMs, biggest: fmtBig, mostAgents: (v: number) => tn('year.records.agents', v) }
  const rows = (Object.keys(show) as (keyof typeof show)[]).flatMap((k) => {
    const x = r.records[k]
    return x ? [{ label: t(`year.records.${k}`), day: fmtMonthDay(x.date), value: show[k](x.value) }] : []
  })
  if (!rows.length) return null
  const PITCH = 104
  return stack(52, heading(p, t('year.records.title')), {
    h: PITCH * (rows.length - 1) + 64,
    draw: (y) =>
      rows.forEach((x, i) => {
        const by = y + i * PITCH
        p.text(x.label, M, by + 24, CW / 2, { size: BODY })
        p.text(x.day, M, by + 62, CW / 2, { size: SMALL, color: p.c.fg2 })
        p.text(x.value, W - M, by + 46, CW / 2, { size: 46, min: 30, weight: 500, align: 'right' })
      }),
  })
}

export function layoutLong(base: Scene): { w: number; h: number; draw: () => void } {
  const s: Scene = { ...base, small: SMALL }
  const { p } = s
  const footer: Block = { h: 30, draw: (y) => drawMark(s, M, y + 28, W - M) }
  const sections = [stack(48, header(s), galaxy(s)), numbers(s), calendar(s), rhythm(s), models(s), languages(s), programs(s), facts(s), records(s), footer].filter(present)
  const h = Math.ceil(sections.reduce((a, b) => a + b.h, 0) + SECTION * 2 * (sections.length - 1) + M * 2)
  return {
    w: W,
    h,
    draw() {
      let y = M
      sections.forEach((b, i) => {
        if (i) {
          p.rule(M, y + SECTION - 1, CW)
          y += SECTION * 2
        }
        b.draw(y)
        y += b.h
      })
    },
  }
}
