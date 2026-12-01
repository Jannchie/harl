// 只用工具类和图标：共用的组件类（.btn、.input、.panel……）和设计 token 在 harl-ui（../../ui），
// 本地界面用的是同一份，所以这里没有 shortcut。
import { icons } from 'harl-ui/uno'
import { defineConfig, presetWind4 } from 'unocss'

export default defineConfig({
  content: {
    pipeline: {
      // 导航项的图标写在 .ts 里
      include: [/\.vue($|\?)/, /src[\/]lib[\/].*\.ts$/],
    },
  },
  presets: [icons(), presetWind4()],
})
