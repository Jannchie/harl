<script setup lang="ts" generic="T extends string">
// 下拉选择：按钮上写着当前的值，点开是一张浮层列表，选中的那项打勾。代替原生 <select>——
// 原生的弹出层是系统画的，颜色、圆角、行高都不归页面管，在深色界面里很突兀。
// 键盘照 ARIA 的 combobox：焦点一直在按钮上，上下键移动高亮项，回车 / 空格选中，Esc 关闭，敲字母跳到以它开头的项。
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from 'vue'

export interface SelectOption<V extends string = string> {
  value: V
  label: string
  /** 标签后面的小注 */
  note?: string
}

const props = withDefaults(
  defineProps<{
    options: SelectOption<T>[]
    /** 读屏念的名字 */
    label: string
    /** 当前的值是一个生效的筛选：按钮用选中的填充色 */
    set?: boolean
    /** 浮层对齐按钮的哪一边 */
    align?: 'start' | 'end'
    /** 占满一行（表单里的字段） */
    block?: boolean
    /** 值前面的图标 */
    icon?: string
    /** 小号：放在窄的地方（侧栏、卡片的标题行） */
    small?: boolean
  }>(),
  { align: 'start' },
)
const model = defineModel<T>({ required: true })

const id = useId()
const root = ref<HTMLElement>()
const list = ref<HTMLElement>()
const open = ref(false)
/** 下面放不下时向上开 */
const up = ref(false)
/** 朝一边开会伸出窗口时换到另一边 */
const flip = ref(false)
const active = ref(0)

const current = computed(() => props.options.find((o) => o.value === model.value))
const optionId = (i: number) => `${id}-${i}`

function reveal() {
  void nextTick(() => list.value?.children[active.value]?.scrollIntoView({ block: 'nearest' }))
}

function show() {
  if (open.value) return
  active.value = Math.max(0, props.options.findIndex((o) => o.value === model.value))
  up.value = false
  flip.value = false
  open.value = true
  void nextTick(() => {
    const box = root.value?.getBoundingClientRect()
    const menu = list.value?.getBoundingClientRect()
    if (box && menu) {
      up.value = box.bottom + menu.height + 12 > window.innerHeight && box.top > menu.height + 12
      flip.value = menu.left < 4 || menu.right > window.innerWidth - 4
    }
    reveal()
  })
}

function hide() {
  open.value = false
}

function choose(o: SelectOption<T>) {
  model.value = o.value
  hide()
}

function move(to: number) {
  const n = props.options.length
  if (!n) return
  active.value = (to + n) % n
  reveal()
}

function onKey(e: KeyboardEvent) {
  if (!open.value) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      show()
    }
    return
  }
  switch (e.key) {
    case 'ArrowDown':
      e.preventDefault()
      move(active.value + 1)
      break
    case 'ArrowUp':
      e.preventDefault()
      move(active.value - 1)
      break
    case 'Home':
      e.preventDefault()
      move(0)
      break
    case 'End':
      e.preventDefault()
      move(props.options.length - 1)
      break
    case 'Enter':
    case ' ': {
      // 按钮自己的点击会把浮层又关又开：这里接管
      e.preventDefault()
      const o = props.options[active.value]
      if (o) choose(o)
      break
    }
    case 'Escape':
      e.preventDefault()
      e.stopPropagation()
      hide()
      break
    case 'Tab':
      hide()
      break
    default:
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ch = e.key.toLowerCase()
        const n = props.options.length
        for (let step = 1; step <= n; step++) {
          const i = (active.value + step) % n
          if (props.options[i]!.label.toLowerCase().startsWith(ch)) {
            move(i)
            break
          }
        }
      }
  }
}

function outside(e: PointerEvent) {
  if (!root.value?.contains(e.target as Node)) hide()
}
watch(open, (on) => {
  if (on) document.addEventListener('pointerdown', outside, true)
  else document.removeEventListener('pointerdown', outside, true)
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', outside, true))
</script>

<template>
  <div ref="root" class="select" :class="{ 'select--block': block }" @focusout="(e) => root?.contains(e.relatedTarget as Node) || hide()">
    <button
      type="button"
      class="select-trigger"
      :class="{ 'is-set': set, 'select-trigger--field': block, 'select-trigger--sm': small }"
      role="combobox"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-controls="id"
      :aria-label="label"
      :aria-activedescendant="open ? optionId(active) : undefined"
      @click="open ? hide() : show()"
      @keydown="onKey"
    >
      <span v-if="icon" class="select-trigger__icon" :class="icon" aria-hidden="true" />
      <span class="select-trigger__value">{{ current?.label ?? model }}</span>
      <span class="i-jannchie-chevron-down select-trigger__chevron" aria-hidden="true" />
    </button>
    <Transition name="menu">
      <!-- mousedown.prevent：点选项时焦点留在按钮上，键盘接着能用 -->
      <ul v-if="open" :id="id" ref="list" class="popover menu select__menu" :class="[`select__menu--${flip ? (align === 'start' ? 'end' : 'start') : align}`, { 'select__menu--up': up }]" role="listbox" :aria-label="label" @mousedown.prevent>
        <li
          v-for="(o, i) in options"
          :id="optionId(i)"
          :key="o.value"
          role="option"
          class="menu__item"
          :class="{ 'is-active': i === active }"
          :aria-selected="o.value === model"
          @pointermove="active = i"
          @click="choose(o)"
        >
          <span class="menu__label">{{ o.label }}</span>
          <span v-if="o.note" class="menu__note">{{ o.note }}</span>
          <span v-if="o.value === model" class="i-jannchie-check menu__check" aria-hidden="true" />
        </li>
      </ul>
    </Transition>
  </div>
</template>

<style scoped>
/* 只管摆在哪：按钮和列表的样子是 components.css 的 .select-trigger / .menu */
.select {
  position: relative;
  display: inline-flex;
  min-width: 0;
  max-width: 100%;
}

.select--block {
  display: flex;
}

.select__menu {
  position: absolute;
  top: calc(100% + 0.25rem);
  z-index: 40;
  min-width: max(100%, 9rem);
  max-width: min(20rem, 90vw);
}

.select__menu--start {
  left: 0;
}

.select__menu--end {
  right: 0;
}

.select__menu--up {
  top: auto;
  bottom: calc(100% + 0.25rem);
}
</style>
