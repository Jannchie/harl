// 两套界面共用的 UnoCSS 部件：图标集。各自的 uno.config.ts 里 `presets: [icons(), …]`。
import { presetIcons } from 'unocss'

interface IconSet {
  icons: Record<string, object>
}

// Jannchie Icons 在 24 的格子里留边较宽；裁掉一圈，同样的盒子里图形大约大 12%
function crop<T extends IconSet>(set: T): T {
  return { ...set, left: 1.25, top: 1.25, width: 21.5, height: 21.5 }
}

/** `i-jannchie-<名字>`：粗线（2px）那一套 */
export function icons() {
  return presetIcons({
    collections: {
      jannchie: () => import('@jannchie/iconify-json/bold.json').then((m) => crop(m.default)),
    },
    extraProperties: {
      display: 'inline-block',
      'vertical-align': 'middle',
    },
  })
}
