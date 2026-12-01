// 界面语言：存过的优先，没有就按浏览器语言，都不匹配用英文。和本地 web 的 i18n.ts 是同一套做法，
// 只是词典不同；等主页要复用仪表盘组件、抽共用包的时候两边合成一份（docs/cloud.md「待定」）。
import { computed } from 'vue'
import { createI18n } from 'vue-i18n'
import en from './locales/en'
import ja from './locales/ja'
import zhCN from './locales/zh-CN'

export type Messages = typeof zhCN

export const LOCALES = [
  { id: 'en', label: 'English' },
  { id: 'zh-CN', label: '简体中文' },
  { id: 'ja', label: '日本語' },
] as const

export type Locale = (typeof LOCALES)[number]['id']

const KEY = 'harl:locale'

function detect(): Locale {
  try {
    const v = localStorage.getItem(KEY)
    const hit = LOCALES.find((l) => l.id === v)
    if (hit) return hit.id
  } catch {
    // 隐私模式等拿不到 storage，就按浏览器语言
  }
  for (const tag of navigator.languages ?? [navigator.language]) {
    const lower = tag.toLowerCase()
    if (lower.startsWith('zh')) return 'zh-CN'
    if (lower.startsWith('ja')) return 'ja'
    if (lower.startsWith('en')) return 'en'
  }
  return 'en'
}

export const i18n = createI18n<[Messages], Locale, false>({
  legacy: false,
  locale: detect(),
  fallbackLocale: 'en',
  messages: { en, 'zh-CN': zhCN, ja },
  warnHtmlMessage: false,
})

export const t = i18n.global.t
export const te = i18n.global.te

export const locale = computed<Locale>(() => i18n.global.locale.value)

export function setLocale(l: Locale) {
  i18n.global.locale.value = l
  document.documentElement.lang = l
  try {
    localStorage.setItem(KEY, l)
  } catch {
    // 同上
  }
}

document.documentElement.lang = locale.value
