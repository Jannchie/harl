// 配色：跟随系统 / 浅 / 深。全站一份状态，首帧由 index.html 里的内联脚本设好（同一个 key）
import { useScheme } from '@roku-ui/vue'

export const { mode: schemeMode, scheme, cycle: cycleScheme } = useScheme({ storageKey: 'harl:scheme' })
