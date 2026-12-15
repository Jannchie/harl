// 只用工具类和图标：共用的组件类（.btn、.input、.panel……）和设计 token 在 roku-ui（@roku-ui/vue），
// 本地界面用的是同一份，所以这里没有 shortcut。
import { presetRoku } from '@roku-ui/vue/uno'
import { defineConfig, presetWind4 } from 'unocss'

export default defineConfig({
  content: {
    pipeline: {
      // 导航项的图标写在 .ts 里
      include: [/\.vue($|\?)/, /src[\/]lib[\/].*\.ts$/],
    },
  },
  presets: [presetRoku(), presetWind4()],
})
