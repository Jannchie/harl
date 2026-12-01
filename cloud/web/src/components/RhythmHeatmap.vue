<script setup lang="ts">
// 一周里各个小时的活跃程度：7 行（周一到周日）× 24 列。量的大小用同一个色相由暗到亮 4 档，没有数据是底槽色；
// 分档按四分位而不是线性，免得一个峰值把别的格子都压成最暗。悬停给出这一格的星期、钟点和轮数。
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
/** 0 没有数据，1–4 由暗到亮 */
const level = (v: number) => (v <= 0 ? 0 : cuts.value.filter((c) => v > c).length + 1)

const hover = ref<{ weekday: number; hour: number } | null>(null)
const hour = (h: number) => `${String(h).padStart(2, '0')}:00`
</script>

<template>
  <p v-if="!cells.length" class="chart-empty">{{ t('stats.empty') }}</p>
  <div v-else class="heat" @pointerleave="hover = null">
    <div class="heat__grid" role="img" :aria-label="t('stats.rhythm')">
      <template v-for="(row, wd) in grid" :key="wd">
        <span class="heat__day">{{ weekdays[wd] }}</span>
        <span
          v-for="(v, h) in row"
          :key="h"
          class="heat__cell"
          :class="[`l${level(v)}`, { 'is-hover': hover?.weekday === wd && hover.hour === h }]"
          @pointerenter="hover = { weekday: wd, hour: h }"
        />
      </template>
      <span />
      <span v-for="h in 24" :key="h" class="heat__hour">{{ (h - 1) % 6 === 0 ? h - 1 : '' }}</span>
    </div>
    <div class="heat__foot">
      <span class="heat__readout" role="status">
        <template v-if="hover">{{ weekdays[hover.weekday] }} {{ hour(hover.hour) }} · {{ t('stats.turns', { n: plain(grid[hover.weekday]![hover.hour]!) }) }}</template>
      </span>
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
  gap: 0.5rem;
  min-width: 0;
}

.heat__grid {
  display: grid;
  grid-template-columns: auto repeat(24, minmax(0, 1fr));
  gap: 2px;
  align-items: center;
}

.heat__day {
  padding-right: 0.5rem;
  font-size: 0.6875rem;
  color: var(--text-3);
  white-space: nowrap;
}

.heat__hour {
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

.heat__cell {
  aspect-ratio: 1;
  max-height: 1.125rem;
  border-radius: 2px;
  background: var(--groove);
}

.heat__cell.l1 {
  background: var(--seq-1);
}
.heat__cell.l2 {
  background: var(--seq-2);
}
.heat__cell.l3 {
  background: var(--seq-3);
}
.heat__cell.l4 {
  background: var(--seq-4);
}

.heat__cell.is-hover {
  outline: 2px solid var(--text);
  outline-offset: 1px;
}

.heat__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  min-height: 1.25rem;
  font-size: 0.75rem;
  color: var(--text-3);
}

.heat__readout {
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.heat__legend {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 2px;
}

.heat__cell--key {
  width: 0.625rem;
  height: 0.625rem;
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
