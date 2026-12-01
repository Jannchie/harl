// 构建完查一眼产物：样式里得有共用的组件类、设计 token 和图标。
// 少了哪一样构建都不会失败（漏引一个样式文件、UnoCSS 没读到配置），出来的页面却是没有样式的；这种事靠看构建日志发现不了。

import { readdirSync, readFileSync } from 'node:fs'

const assets = new URL('../web/dist/assets/', import.meta.url)
const css = readdirSync(assets).filter(f => f.endsWith('.css')).map(f => readFileSync(new URL(f, assets), 'utf8')).join(' ')
const missing = ['.btn--primary', '.panel', '.segmented', '--surface-2', '.i-jannchie-fingerprint'].filter(c => !css.includes(c))
if (missing.length) {
  console.error(`web/dist 的样式里没有 ${missing.join('、')}：src/main.ts 引的样式文件、web/uno.config.ts 都还在吗？`)
  process.exit(1)
}
console.log('web/dist：样式里有组件类、token 和图标')
