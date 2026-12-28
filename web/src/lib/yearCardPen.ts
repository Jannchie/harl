// 分享图的画笔和配色。所有文字都经过 Pen：先量宽，放不下先缩字号，再截断。
import { locale } from '../i18n'
import type { ProviderTone } from './providers'
import type { CardOptions } from './yearTypes'

export interface CardColors {
  bg: string
  fg: string
  fg2: string
  line: string
  /** 次要的柱子 */
  idle: string
  tone: Record<ProviderTone, string>
}

/** 图片的配色可以和页面不同，读不了 CSS 变量，所以把两套 token 的值抄在这里：
 * 底色 --surface、文字 --text / --text-2、线 --line-2；harness 的颜色对应 providers.ts 的 ProviderTone */
export const CARD_COLORS: Record<CardOptions['scheme'], CardColors> = {
  dark: {
    bg: '#1d1d20',
    fg: '#ededf0',
    fg2: '#a1a1aa',
    line: '#38383f',
    idle: '#5a5a63',
    tone: { tool: '#e0a93b', accent: '#6aa6f8', user: '#9288d0', ok: '#4cc38a', pink: '#cf6f96', rust: '#ae4e22', other: '#6b6b70' },
  },
  light: {
    bg: '#ffffff',
    fg: '#18181b',
    fg2: '#4b4b54',
    line: '#d0d0d6',
    idle: '#a9a9b2',
    tone: { tool: '#b06a08', accent: '#1d4ed8', user: '#6f63b8', ok: '#15803d', pink: '#d9709a', rust: '#c45920', other: '#8f8f94' },
  },
}

interface TextStyle {
  size: number
  weight?: 400 | 500 | 600
  color?: string
  /** 放不下时最小缩到多少；不给就不缩，直接截断 */
  min?: number
  align?: 'left' | 'center' | 'right'
}

// 中文里不该出现在行首 / 行尾的标点
const NO_START = /^[\s，。、；：？！）」』】》〉”’%,.;:?!)\]}…ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ]/
const NO_END = /[（「『【《〈“‘([{$]$/

/** 切成可以断行的小段：英文按词，中日文按词典里的词，标点跟着前后的字走，「的」「了」不放在行首 */
function pieces(s: string): string[] {
  const raw =
    'Segmenter' in Intl
      ? Array.from(new Intl.Segmenter(locale.value, { granularity: 'word' }).segment(s), (x) => x.segment)
      : (s.match(/\s+|[\u3000-\u9fff\uff00-\uffef]|[^\s\u3000-\u9fff\uff00-\uffef]+/g) ?? [])
  const out: string[] = []
  for (const p of raw) {
    const prev = out[out.length - 1]
    // 拉丁字母之间没有空格就不断（gpt-5.1、github.com/x）
    const glued = prev !== undefined && /[!-~]$/.test(prev) && /^[!-~]/.test(p)
    if (prev !== undefined && (glued || NO_START.test(p) || p === '的' || p === '了' || NO_END.test(prev))) out[out.length - 1] = prev + p
    else out.push(p)
  }
  return out
}

export class Pen {
  constructor(
    readonly g: CanvasRenderingContext2D,
    readonly c: CardColors,
    readonly family: string,
  ) {
    this.reset()
  }

  /** 画布改尺寸后状态会清空，要重设 */
  reset() {
    this.g.textBaseline = 'alphabetic'
  }

  font(size: number, weight: number = 400): string {
    return `${weight} ${size}px ${this.family}`
  }

  width(s: string, size: number, weight?: number): number {
    this.g.font = this.font(size, weight)
    return this.g.measureText(s).width
  }

  /** 数字和大写字母的高度：排版按它对齐，不按行框 */
  cap(size: number, weight?: number): number {
    this.g.font = this.font(size, weight)
    return this.g.measureText('0').actualBoundingBoxAscent || size * 0.72
  }

  ellipsize(s: string, max: number, size: number, weight?: number): string {
    if (this.width(s, size, weight) <= max) return s
    const chars = Array.from(s)
    let lo = 0
    let hi = chars.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.width(`${chars.slice(0, mid).join('').trimEnd()}…`, size, weight) <= max) lo = mid
      else hi = mid - 1
    }
    return `${chars.slice(0, lo).join('').trimEnd()}…`
  }

  /** 能放下整句的字号，最小到 min */
  fit(s: string, max: number, st: TextStyle): number {
    let size = st.size
    const min = st.min ?? st.size
    while (size > min && this.width(s, size, st.weight) > max) size--
    return size
  }

  /** 画一行，y 是基线。返回实际画出来的宽度 */
  text(s: string, x: number, y: number, max: number, st: TextStyle): number {
    const size = this.fit(s, max, st)
    const shown = this.ellipsize(s, max, size, st.weight)
    this.g.font = this.font(size, st.weight)
    this.g.fillStyle = st.color ?? this.c.fg
    this.g.textAlign = st.align ?? 'left'
    this.g.fillText(shown, x, y)
    return this.g.measureText(shown).width
  }

  /** 折行，并把各行收得差不多长：不留只有一两个词的尾行 */
  wrap(s: string, max: number, lines: number, size: number, weight?: number): string[] {
    const natural = this.breakLines(s, max, lines, size, weight)
    if (natural.length < 2 || natural[natural.length - 1]!.endsWith('…')) return natural
    let best = natural
    for (let w = max - size; w > max * 0.55; w -= size / 2) {
      const next = this.breakLines(s, w, lines + 1, size, weight)
      if (next.length > natural.length) break
      best = next
    }
    return best
  }

  private breakLines(s: string, max: number, lines: number, size: number, weight?: number): string[] {
    const out: string[] = []
    let cur = ''
    for (const p of pieces(s.trim())) {
      if (cur && this.width((cur + p).trimEnd(), size, weight) > max) {
        out.push(cur.trimEnd())
        cur = p.trimStart()
      } else {
        cur += p
      }
      // 一个词就比整行宽：按字拆
      while (this.width(cur.trimEnd(), size, weight) > max) {
        const chars = Array.from(cur)
        let n = chars.length - 1
        while (n > 1 && this.width(chars.slice(0, n).join(''), size, weight) > max) n--
        if (n < 1 || chars.length < 2) break
        out.push(chars.slice(0, n).join(''))
        cur = chars.slice(n).join('')
      }
    }
    if (cur.trim()) out.push(cur.trimEnd())
    if (out.length <= lines) return out
    const kept = out.slice(0, lines)
    kept[lines - 1] = this.ellipsize(`${kept[lines - 1]}${out.slice(lines).join('')}`, max, size, weight)
    return kept
  }

  /** 画折好的几行，y 是第一行的基线 */
  lines(ls: string[], x: number, y: number, lh: number, st: TextStyle) {
    this.g.font = this.font(st.size, st.weight)
    this.g.fillStyle = st.color ?? this.c.fg
    this.g.textAlign = 'left'
    ls.forEach((l, i) => this.g.fillText(l, x, y + i * lh))
  }

  rule(x: number, y: number, w: number) {
    this.g.fillStyle = this.c.line
    this.g.fillRect(x, Math.round(y), w, 2)
  }

  rect(color: string, x: number, y: number, w: number, h: number) {
    this.g.fillStyle = color
    this.g.fillRect(x, y, w, h)
  }
}
