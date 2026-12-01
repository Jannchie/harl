import { createApp } from 'vue'
import App from './App.vue'
import { i18n } from './i18n'
import { router } from './router'
// 共用的组件类在工具类之前、token 在之后：同一个元素上工具类赢，token 盖掉预设里同名的变量；
// 最后是本地自己的那一层（旧 token 名的别名、markdown 正文）
import 'harl-ui/components.css'
import 'virtual:uno.css'
import 'harl-ui/tokens.css'
import './style.css'

createApp(App).use(i18n).use(router).mount('#app')
