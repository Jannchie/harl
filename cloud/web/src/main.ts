import { createApp } from 'vue'
import App from './App.vue'
import { i18n } from './i18n'
import 'virtual:uno.css'
// token 和基础样式与本地的 web 共用一份
import '../../../web/src/style.css'

createApp(App).use(i18n).mount('#app')
