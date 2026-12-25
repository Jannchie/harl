// 年度报告里趣味换算、性格、时段类型的说法。页面和分享图共用；数字按大小选单位，文案在 locales/*/yearText.ts。
// 读 locale，要在 computed / 模板里调用，切换语言才会跟着变
import { locale, t } from '../i18n'
import { fmtInt, fmtPct, fmtShare } from './format'
import type { Chronotype, FunFact, Persona } from './yearTypes'

/** 换算出来的数：小的留一位小数，大的取整。不用 fmtBig：「414 本」比「0.4k」好懂 */
function fmtAmount(n: number): string {
  return n < 10 ? n.toLocaleString(locale.value, { maximumFractionDigits: 1 }) : fmtInt(Math.round(n))
}

/** 带单位的数。复数按显示出来的数选：1.04 显示成 1，就该说 1 day */
function unit(key: string, n: number): string {
  const text = fmtAmount(n)
  return t(key, { n: text }, text === '1' ? 1 : 2)
}

/** value 是要放大的数（带单位），label 是接在它后面的说明 */
export function factText(f: FunFact): { value: string; label: string } {
  const label = (extra: Record<string, unknown> = {}) => t(`yearText.fact.${f.id}`, extra)
  switch (f.id) {
    case 'novels':
      return { value: unit('yearText.unit.copies', f.value), label: label() }
    case 'typing':
      // 超过两年还说几千天就没概念了
      return { value: f.value >= 730 ? unit('yearText.unit.years', f.value / 365.25) : unit('yearText.unit.days', f.value), label: label() }
    case 'workdays':
      return { value: unit('yearText.unit.days', f.value), label: label() }
    case 'parallel':
      return { value: unit('yearText.unit.agents', f.value), label: label() }
    case 'failures':
      return { value: unit('yearText.unit.times', f.value), label: label({ rate: fmtPct(f.extra ?? 0) }) }
    case 'reviewsBlocked':
      return { value: unit('yearText.unit.times', f.value), label: label({ total: fmtInt(f.extra ?? 0) }) }
    default:
      return { value: unit('yearText.unit.times', f.value), label: label() }
  }
}

/** name 是哪一种，line 用判定它的那个数说明为什么 */
export function personaText({ id, value }: Persona): { name: string; line: string } {
  const n =
    id === 'nightOwl' || id === 'weekendWarrior' || id === 'loyalist' || id === 'shellWizard'
      ? fmtShare(value)
      : fmtAmount(id === 'backseatDriver' ? value * 100 : value)
  return { name: t(`yearText.persona.${id}.name`), line: t(`yearText.persona.${id}.line`, { n }) }
}

export function chronotypeText(c: Chronotype): string {
  return t(`yearText.chronotype.${c}`)
}
