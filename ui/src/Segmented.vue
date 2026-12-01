<script setup lang="ts" generic="T extends string">
// 分段选择：几个互斥的选项，一次只选一个（指标切换、视图切换、时间预设……）。样子是 components.css 的 .segmented。
// 语义按 WAI-ARIA APG 的 radio group：整组只占一个 Tab 停靠点（选中的那个，没选中就第一个），
// ←↑ / →↓ 在组内移动并直接选中，Home / End 到头尾。
import { computed, ref } from 'vue'

export interface SegOption<V extends string = string> {
  value: V
  label: string
  /** 图标类 */
  icon?: string
  /** 窄屏只留图标（label 仍给读屏） */
  compact?: boolean
  /** 任何宽度都只留图标（地方窄，比如侧栏）；label 给读屏和悬停提示 */
  iconOnly?: boolean
}

const props = defineProps<{
  options: readonly SegOption<T>[]
  /** 这组选的是什么，给读屏：「指标」「视图」 */
  label: string
  /** 放在标签旁、一行里的小号 */
  small?: boolean
  /** 占满一行，各项平分宽度 */
  wide?: boolean
  disabled?: boolean
}>()

/** null：一个都没选（时间范围是自定义的，不对应任何预设） */
const model = defineModel<T | null>({ required: true })

const buttons = ref<HTMLButtonElement[]>([])

/** 整组唯一的 Tab 停靠点：选中的那个，没选中就第一个 */
const tabStop = computed(() => Math.max(0, props.options.findIndex((o) => o.value === model.value)))

function pick(i: number) {
  const o = props.options[i]
  if (!o) return
  model.value = o.value
  buttons.value[i]?.focus()
}

function onKey(e: KeyboardEvent, i: number) {
  const n = props.options.length
  let next: number
  switch (e.key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      next = (i - 1 + n) % n
      break
    case 'ArrowRight':
    case 'ArrowDown':
      next = (i + 1) % n
      break
    case 'Home':
      next = 0
      break
    case 'End':
      next = n - 1
      break
    default:
      return
  }
  e.preventDefault()
  pick(next)
}
</script>

<template>
  <div role="radiogroup" :aria-label="label" class="segmented" :class="{ 'segmented--sm': small, 'segmented--wide': wide }">
    <button
      v-for="(o, i) in options"
      :key="o.value"
      ref="buttons"
      type="button"
      role="radio"
      class="segmented__option"
      :class="{ 'is-active': model === o.value, 'segmented__option--icon': o.iconOnly }"
      :aria-checked="model === o.value"
      :aria-label="o.compact || o.iconOnly ? o.label : undefined"
      :title="o.compact || o.iconOnly ? o.label : undefined"
      :tabindex="i === tabStop ? 0 : -1"
      :disabled="disabled"
      @click="pick(i)"
      @keydown="onKey($event, i)"
    >
      <span v-if="o.icon" class="segmented__icon" :class="o.icon" aria-hidden="true" />
      <span v-if="!o.iconOnly" :class="{ 'segmented__label--wide': o.compact }">{{ o.label }}</span>
    </button>
  </div>
</template>
