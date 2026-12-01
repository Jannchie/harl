// 构建完查一眼产物：样式里得有设计系统的 shortcut 和图标。
// UnoCSS 读不到配置时不会让构建失败，只会少生成这些规则，页面就成了没有样式的；这种事靠看构建日志发现不了。

import { readdirSync, readFileSync } from 'node:fs'

const assets = new URL('../web/dist/assets/', import.meta.url)
const css = readdirSync(assets).filter(f => f.endsWith('.css')).map(f => readFileSync(new URL(f, assets), 'utf8')).join(' ')
const missing = ['.button-primary', '.card', '.field', '.i-jannchie-fingerprint'].filter(c => !css.includes(c))
if (missing.length) {
  console.error(`web/dist 的样式里没有 ${missing.join('、')}：UnoCSS 没读到 web/uno.config.ts？`)
  process.exit(1)
}
console.log('web/dist：样式里有设计系统的 shortcut 和图标')
