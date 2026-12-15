import { onMounted, onUnmounted, ref, type Ref } from 'vue'

/** 元素内容区的宽度，跟着变化更新；还没量到时是 0 */
export function useElementWidth(el: Ref<HTMLElement | null>): Ref<number> {
  const width = ref(0)
  let ro: ResizeObserver | null = null
  onMounted(() => {
    if (!el.value) return
    width.value = el.value.clientWidth
    ro = new ResizeObserver(([e]) => (width.value = e?.contentRect.width ?? 0))
    ro.observe(el.value)
  })
  onUnmounted(() => ro?.disconnect())
  return width
}
