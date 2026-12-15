import { scheme } from './lib/scheme'
import { createApp, watch } from 'vue'
import App from './App.vue'
import { i18n } from './i18n'
import { router } from './router'
// 顺序是 roku-ui 定的（见它的 docs/setup.md）：重置和组件类在层叠层 roku 里，层外的总是赢；
// token 在工具类之后，盖掉预设里同名的变量
import '@roku-ui/vue/reset.css'
import '@roku-ui/vue/components.css'
import './styles/bare.css'
import './styles/page.css'
import 'virtual:uno.css'
import '@roku-ui/vue/tokens.css'
import 'harl-ui/heat.css'

// 配色切换之后两个 meta 跟着走（首帧的值是 index.html 里的内联脚本设的）
watch(scheme, (s) => {
  document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')!.content = s
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = s === 'dark' ? '#161618' : '#f0f0f3'
})

createApp(App).use(i18n).use(router).mount('#app')
