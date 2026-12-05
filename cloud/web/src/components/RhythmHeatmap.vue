<script setup lang="ts">
// 一周里各个小时的活跃程度：7 行（周一到周日）× 24 列。量的大小用同一个色相 4 档，没有数据是底槽色；
// 分档按四分位而不是线性，免得一个峰值把别的格子都压成最暗。格子铺满整行；悬停的那一格上方浮出星期、钟点和轮数，
// 左下角常驻写着最忙的是哪一格。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { HeatCell } from '../lib/api'
import { plain } from '../lib/format'

const props = defineProps<{ cells: HeatCell[] }>()
const { t, tm } = useI18n()

const weekdays = computed(() => tm('stats.weekdays') as unknown as string[])
const grid = computed(() => {
  const g = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0))
  for (const c of props.cells) g[c.weekday]![c.hour] = c.turns
  return g
})
const cuts = computed(() => {
  const values = props.cells.map((c) => c.turns).filter((v) => v > 0).sort((a, b) => a - b)
  const at = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))] ?? 0
  return [at(0.25), at(0.5), at(0.75)]
})
/** 0 没有数据，1–4 由弱到强 */
const level = (v: number) => (v <= 0 ? 0 : cuts.value.filter((c) => v > c).length + 1)

const hour = (h: number) => `${String(h).padStart(2, '0')}:00`
const when = (weekday: number, h: number) => `${weekdays.value[weekday]} ${hour(h)}`
const peak = computed(() => props.cells.reduce<HeatCell | null>((best, c) => (c.turns > (best?.turns ?? 0) ? c : best), null))

const plot = ref<HTMLElement>()
/** 悬停的格子，和它在图里的位置（浮层按这个摆） */
const hover = ref<{ weekday: number; hour: number; x: number; y: number; shift: number } | null>(null)
function enter(e: PointerEvent, weekday: number, h: number) {
  const el = e.currentTarget as HTMLElement
  const x = el.offsetLeft + el.offsetWidth / 2
  // 横向按同一个比例往回挪：到了两头浮层也不伸出图外
  hover.value = { weekday, hour: h, x, y: el.offsetTop, shift: (x / (plot.value?.offsetWidth || 1)) * 100 }
}
</script>

<template>
  <p v-if="!cells.length" class="chart-empty">{{ t('stats.empty') }}</p>
  <div v-else class="heat">
    <div ref="plot" class="heat__grid" role="img" :aria-label="t('stats.rhythm')" @pointerleave="hover = null">
      <template v-for="(row, wd) in grid" :key="wd">
        <span class="heat__day">{{ weekdays[wd] }}</span>
        <span
          v-for="(v, h) in row"
          :key="h"
          class="heat__cell"
          :class="[`l${level(v)}`, { 'is-hover': hover?.weekday === wd && hover.hour === h }]"
          @pointerenter="enter($event, wd, h)"
        />
      </template>
      <span />
      <span v-for="h in 24" :key="h" class="heat__hour">{{ (h - 1) % 3 === 0 ? String(h - 1).padStart(2, '0') : '' }}</span>
      <div v-if="hover" class="popover heat__tip" :style="{ left: `${hover.x}px`, top: `${hover.y}px`, transform: `translate(-${hover.shift}%, calc(-100% - 0.375rem))` }" role="status">
        <span class="heat__tip-when">{{ when(hover.weekday, hover.hour) }}</span>
        <span class="heat__tip-value">{{ t('stats.turns', { n: plain(grid[hover.weekday]![hover.hour]!) }) }}</span>
      </div>
    </div>
    <div class="heat__foot">
      <span v-if="peak" class="heat__peak">{{ t('stats.peak', { when: when(peak.weekday, peak.hour), turns: t('stats.turns', { n: plain(peak.turns) }) }) }}</span>
      <span class="heat__legend" aria-hidden="true">
        {{ t('stats.less') }}
        <span v-for="l in 5" :key="l" class="heat__cell heat__cell--key" :class="`l${l - 1}`" />
        {{ t('stats.more') }}
      </span>
    </div>
    <!-- 表格不认 height 和 overflow：把 sr-only 直接加在 table 上，它还是占着整张表的高，页面底下会多出一截能滚的空白 -->
    <div class="sr-only">
      <table>
        <caption>
          {{ t('stats.rhythm') }}
        </caption>
        <thead>
          <tr>
            <th>{{ t('stats.weekday') }}</th>
            <th>{{ t('stats.hour') }}</th>
            <th>{{ t('stats.turns', { n: '' }) }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="c in cells" :key="`${c.weekday}-${c.hour}`">
            <td>{{ weekdays[c.weekday] }}</td>
            <td>{{ hour(c.hour) }}</td>
            <td>{{ c.turns }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.heat {
  display: grid;
  gap: 0.625rem;
  min-width: 0;
}

.heat__grid {
  position: relative;
  display: grid;
  grid-template-columns: auto repeat(24, minmax(0, 1fr));
  gap: 3px;
  align-items: center;
}

.heat__day {
  padding-right: 0.5rem;
  font-size: 0.6875rem;
  color: var(--text-3);
  white-space: nowrap;
}

.heat__hour {
  padding-top: 0.125rem;
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

/* 格子铺满这一列的宽度：整张图是一条连着的色带，不是一排散开的小方块 */
.heat__cell {
  /* 窗口够高时格子高一点；59rem 大致是这一页其余内容的高度（趋势图的高度由 SummaryView 按剩下的定） */
  height: clamp(1.125rem, (100dvh - 59rem) / 10, 1.5rem);
  border-radius: 3px;
  background: var(--groove);
}

.heat__cell.l1 {
  background: var(--seq-2);
}
.heat__cell.l2 {
  background: var(--seq-3);
}
.heat__cell.l3 {
  background: var(--seq-4);
}
.heat__cell.l4 {
  background: var(--seq-6);
}

.heat__cell.is-hover {
  outline: 2px solid var(--text);
  outline-offset: 1px;
}

.heat__tip {
  position: absolute;
  z-index: 5;
  display: flex;
  gap: 0.625rem;
  padding: 0.3125rem 0.5rem;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
}

.heat__tip-when {
  color: var(--text-2);
}

.heat__tip-value {
  font-weight: 500;
  color: var(--text);
}

.heat__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 1rem;
  font-size: 0.75rem;
  color: var(--text-3);
}

.heat__peak {
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.heat__legend {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 3px;
  margin-left: auto;
}

.heat__cell--key {
  width: 0.75rem;
  height: 0.75rem;
}

.heat__legend > .heat__cell--key:first-of-type {
  margin-left: 0.375rem;
}

.heat__legend > .heat__cell--key:last-of-type {
  margin-right: 0.375rem;
}

.chart-empty {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}
</style>
