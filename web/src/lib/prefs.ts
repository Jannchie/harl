// 界面偏好（排序方式、视图切换、分组方式……）：记在 localStorage，各处都用这里的 usePref。
import { ref, watch, type Ref } from 'vue'

/** 键前缀。最早只有上下文视图用，所以叫 ctx；改了它已存的偏好就都丢了，别动 */
const PREFIX = 'harl:ctx:'

/** 偏好记在 localStorage：读写都可能抛（隐私模式），抛了就只在内存里 */
export function usePref<T extends string | boolean>(key: string, initial: T): Ref<T> {
  const full = PREFIX + key
  let v = initial
  try {
    const raw = localStorage.getItem(full)
    if (raw != null) v = JSON.parse(raw) as T
  } catch {
    // 用默认值
  }
  const r = ref(v) as Ref<T>
  watch(r, (x) => {
    try {
      localStorage.setItem(full, JSON.stringify(x))
    } catch {
      // 存不了就算了
    }
  })
  return r
}
