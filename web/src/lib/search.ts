// 会话搜索：后端在元数据和对话内容里模糊地找（/api/search），这里管防抖、取消和出错时留着上一次的结果
import { onUnmounted, ref, shallowRef, watch, type InjectionKey, type Ref } from 'vue'
import { api, type SearchParams, type SearchResult } from '../api'
import { describe } from './errors'

/** 停手这么久才去搜 */
const DEBOUNCE_MS = 150

/** 搜索结果点进会话时带的事件（?at=<seq>）：会话页展开并滚到它，TurnBlock 认它 */
export const FOCUS_SEQ: InjectionKey<Readonly<Ref<number | null>>> = Symbol('focus-seq')

/** `params` 给 null 就不搜、清空结果 */
export function useSearch(params: () => SearchParams | null) {
  const result = shallowRef<SearchResult | null>(null)
  const error = ref<string | null>(null)
  const loading = ref(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  let ac: AbortController | null = null

  const stop = () => {
    clearTimeout(timer)
    ac?.abort()
  }

  async function run(p: SearchParams) {
    ac = new AbortController()
    const signal = ac.signal
    try {
      const r = await api.search(p, signal)
      if (signal.aborted) return
      result.value = r
      error.value = null
    } catch (e) {
      if (signal.aborted) return
      error.value = describe(e)
    }
    loading.value = false
  }

  // 按值比：参数对象每次都是新的
  watch(
    () => JSON.stringify(params()),
    () => {
      stop()
      const p = params()
      loading.value = p !== null
      if (p) timer = setTimeout(() => void run(p), DEBOUNCE_MS)
      else {
        result.value = null
        error.value = null
      }
    },
    { immediate: true },
  )
  onUnmounted(stop)
  return { result, error, loading }
}
