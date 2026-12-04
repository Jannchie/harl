import { createApp } from 'vue'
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

createApp(App).use(i18n).use(router).mount('#app')
