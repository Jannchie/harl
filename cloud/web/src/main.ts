import { scheme } from 'harl-ui/scheme'
import { createApp, watch } from 'vue'
import App from './App.vue'
import { i18n } from './i18n'
import { router } from './router'
import '@unocss/reset/tailwind.css'
// 共用的组件类在工具类之前、token 在之后：同一个元素上工具类赢，token 盖掉预设里同名的变量
import 'harl-ui/components.css'
import './styles/bare.css'
import './styles/page.css'
import 'virtual:uno.css'
import 'harl-ui/tokens.css'

// 配色切换之后两个 meta 跟着走（首帧的值是 index.html 里的内联脚本设的）
watch(scheme, (s) => {
  document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')!.content = s
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = s === 'dark' ? '#161618' : '#f0f0f3'
})

createApp(App).use(i18n).use(router).mount('#app')
