// 设计语言和本地的 web 是同一份：token、shortcut、图标集都从那边来。
// 这里只加本地 web 用不到的两种按钮：页面上唯一的主操作，和确认框里不可逆的那个。
import { mergeConfigs } from 'unocss'
import base from '../../web/uno.config'

export default mergeConfigs([
  base,
  {
    shortcuts: {
      // 主操作是反色的墨色块，不用强调色：颜色只留给状态
      'button-primary':
        'flex items-center gap-2 rounded-lg bg-[var(--fg)] px-3 py-1.5 text-sm text-[var(--bg)] font-medium kbd-ring transition-quick hover:opacity-90 disabled:opacity-50',
      'button-danger':
        'flex items-center gap-2 rounded-lg bg-danger px-3 py-1.5 text-sm text-[var(--bg)] font-medium kbd-ring transition-quick hover:opacity-90 disabled:opacity-50',
    },
  },
])
