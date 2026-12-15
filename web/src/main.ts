import { createApp } from 'vue'
import App from './App.vue'
import { i18n } from './i18n'
import { router } from './router'
// 顺序是 roku-ui 定的（见它的 docs/setup.md）：重置和组件类在层叠层 roku 里，工具类在层外，总是赢；
// token 在工具类之后，盖掉预设里同名的变量。最后是本地自己的那一层（旧 token 名的别名、markdown 正文）
import '@roku-ui/vue/reset.css'
import '@roku-ui/vue/components.css'
import 'virtual:uno.css'
import '@roku-ui/vue/tokens.css'
import 'harl-ui/heat.css'
import './style.css'

createApp(App).use(i18n).use(router).mount('#app')
