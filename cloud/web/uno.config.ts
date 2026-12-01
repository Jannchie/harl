// 只用工具类和图标：共用的组件类（.btn、.input、.panel……）是 src/styles/components.css 里的普通 CSS，
// 设计 token 在 src/style.css。做法和 audoria 相同，所以这里没有 shortcut。
import { defineConfig, presetIcons, presetWind4 } from 'unocss'

interface IconSet {
  icons: Record<string, object>
}

// Jannchie Icons 在 24 的格子里留边较宽；裁掉一圈，同样的盒子里图形大约大 12%
function crop<T extends IconSet>(set: T): T {
  return { ...set, left: 1.25, top: 1.25, width: 21.5, height: 21.5 }
}

export default defineConfig({
  content: {
    pipeline: {
      // 导航项的图标写在 .ts 里
      include: [/\.vue($|\?)/, /src[\/]lib[\/].*\.ts$/],
    },
  },
  presets: [
    presetIcons({
      collections: {
        // 粗线（2px）那一套
        jannchie: () => import('@jannchie/iconify-json/bold.json').then(m => crop(m.default)),
      },
      extraProperties: {
        'display': 'inline-block',
        'vertical-align': 'middle',
      },
    }),
    presetWind4(),
  ],
})
