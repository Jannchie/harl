<script setup lang="ts">
// 时间范围：几个预设，或者挑一个月。值就是接口的 range 参数（7d / all / 2026-11）。
// 月份只有看得到"活动"面的人能问（服务端的规则，见 cloud/src/read/range.ts）：`months` 为假时不给这个按钮。
// 月份是自己画的浮层（一年十二格，上面换年），不用原生的 <input type="month">：那个控件的文字、弹出层都是系统画的。
import Segmented from 'harl-ui/Segmented.vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { locale } from '../i18n'
import { isMonth, PRESETS } from '../lib/summary'

type Preset = (typeof PRESETS)[number]

const model = defineModel<string>({ required: true })
withDefaults(defineProps<{ months?: boolean }>(), { months: true })
const { t } = useI18n()

const labels: Record<Preset, string> = { '7d': 'range.d7', '30d': 'range.d30', '90d': 'range.d90', '365d': 'range.d365', all: 'range.all' }
const presets = computed(() => PRESETS.map((p) => ({ value: p, label: t(labels[p]) })))
/** 选的是月份时，预设里一个都没选中 */
const preset = computed<Preset | null>({
  get: () => ((PRESETS as readonly string[]).includes(model.value) ? (model.value as Preset) : null),
  set: (v) => {
    if (v) model.value = v
  },
})

// ---------- 月份 ----------
/** 往回能翻到哪一年 */
const YEARS_BACK = 5
const today = new Date()
const [thisYear, thisMonth] = [today.getFullYear(), today.getMonth() + 1]

const picked = computed(() => (isMonth(model.value) ? { year: Number(model.value.slice(0, 4)), month: Number(model.value.slice(5)) } : null))
const names = computed(() => {
  const f = new Intl.DateTimeFormat(locale.value, { month: 'short', timeZone: 'UTC' })
  return Array.from({ length: 12 }, (_, i) => f.format(Date.UTC(2024, i, 1)))
})
const caption = computed(() => {
  const p = picked.value
  if (!p) return t('range.month')
  return new Intl.DateTimeFormat(locale.value, { year: 'numeric', month: 'short', timeZone: 'UTC' }).format(Date.UTC(p.year, p.month - 1, 1))
})

const root = ref<HTMLElement>()
const trigger = ref<HTMLButtonElement>()
const grid = ref<HTMLElement>()
const open = ref(false)
/** 按钮靠左（窄屏上它换到了下一行）时浮层朝右开，不然会伸出窗口 */
const start = ref(false)
const year = ref(thisYear)

const future = (m: number) => year.value > thisYear || (year.value === thisYear && m > thisMonth)
const isPicked = (m: number) => picked.value?.year === year.value && picked.value.month === m
const isNow = (m: number) => year.value === thisYear && m === thisMonth

function show() {
  year.value = picked.value?.year ?? thisYear
  // 浮层宽 15rem，和按钮右对齐；左边不够就改成左对齐
  start.value = (trigger.value?.getBoundingClientRect().right ?? Infinity) < 15 * 16 + 8
  open.value = true
  // 焦点落到选中的月份上（没选就是这个月）
  void nextTick(() => grid.value?.querySelector<HTMLElement>('.is-picked, .is-now')?.focus())
}

function hide(refocus = false) {
  open.value = false
  if (refocus) trigger.value?.focus()
}

function pick(m: number) {
  const key = `${year.value}-${String(m).padStart(2, '0')}`
  // 再点一次选中的月份：回到默认的 30 天
  model.value = model.value === key ? '30d' : key
  hide(true)
}

/** 方向键在十二格里走：一行四个 */
function onGridKey(e: KeyboardEvent) {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -4, ArrowDown: 4 }[e.key]
  if (!step) return
  const cells = [...(grid.value?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
  const next = cells[cells.indexOf(document.activeElement as HTMLButtonElement) + step]
  if (next && !next.disabled) {
    e.preventDefault()
    next.focus()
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
  <div class="range">
    <Segmented v-model="preset" class="num" :options="presets" :label="t('range.label')" />
    <div v-if="months" ref="root" class="month" @keydown.esc.stop="open && hide(true)">
      <button ref="trigger" type="button" class="select-trigger num" :class="{ 'is-set': picked }" aria-haspopup="dialog" :aria-expanded="open" @click="open ? hide() : show()">
        <span class="i-jannchie-calendar select-trigger__icon" aria-hidden="true" />
        <span class="select-trigger__value">{{ caption }}</span>
        <span class="i-jannchie-chevron-down select-trigger__chevron" aria-hidden="true" />
      </button>
      <Transition name="menu">
        <div v-if="open" class="popover month__pop" :class="{ 'month__pop--start': start }" role="dialog" :aria-label="t('range.month')">
          <div class="month__head">
            <button type="button" class="icon-btn icon-btn--sm" :disabled="year <= thisYear - YEARS_BACK" :aria-label="String(year - 1)" @click="year--">
              <span class="i-jannchie-chevron-left" aria-hidden="true" />
            </button>
            <span class="month__year num" aria-live="polite">{{ year }}</span>
            <button type="button" class="icon-btn icon-btn--sm" :disabled="year >= thisYear" :aria-label="String(year + 1)" @click="year++">
              <span class="i-jannchie-chevron-right" aria-hidden="true" />
            </button>
          </div>
          <div ref="grid" class="month__grid" @keydown="onGridKey">
            <button
              v-for="m in 12"
              :key="m"
              type="button"
              class="month__cell"
              :class="{ 'is-picked': isPicked(m), 'is-now': isNow(m) }"
              :aria-pressed="isPicked(m)"
              :disabled="future(m)"
              @click="pick(m)"
            >
              {{ names[m - 1] }}
            </button>
          </div>
        </div>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
.range {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.month {
  position: relative;
}

.month__pop {
  position: absolute;
  top: calc(100% + 0.25rem);
  right: 0;
  z-index: 40;
  display: grid;
  gap: 0.375rem;
  width: 15rem;
  max-width: calc(100vw - 1rem);
  padding: 0.5rem;
}

.month__pop--start {
  right: auto;
  left: 0;
}

.month__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.month__year {
  font-size: 0.8125rem;
  font-weight: 500;
  color: var(--text);
}

.month__grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 2px;
}

.month__cell {
  height: 2rem;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  font-family: inherit;
  font-size: 0.8125rem;
  letter-spacing: inherit;
  color: var(--text-2);
  cursor: pointer;
  transition:
    background-color var(--duration-fast) var(--ease),
    color var(--duration-fast) var(--ease);
}

.month__cell:hover:enabled {
  background: var(--fill);
  color: var(--text);
}

/* 这个月：字是正文色，不另画框 */
.month__cell.is-now {
  font-weight: 500;
  color: var(--text);
}

/* 选中的月份：强调色的实心块 */
.month__cell.is-picked,
.month__cell.is-picked:hover {
  background: var(--accent);
  font-weight: 500;
  color: var(--accent-contrast);
}

.month__cell:disabled {
  color: var(--text-disabled);
  cursor: not-allowed;
}

.num {
  font-variant-numeric: tabular-nums;
}
</style>
