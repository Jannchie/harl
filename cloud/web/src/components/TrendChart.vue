<script setup lang="ts">
// 用量随时间的柱状图：一天一根（点太多时一周一根）。一个系列，所以没有图例，标题说画的是什么。
// 规格照 dataviz：柱宽封顶 24px，朝数据的一端 4px 圆角、贴基线的一端是直的；网格线和轴是退到后面的细线；
// 悬停给出这一根的日期和值，命中区是整条柱带而不只是柱子本身；另有一张只给读屏的表。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { compact, localDate, shortDate, usd } from '../lib/format'
import type { Point } from '../lib/summary'
import { niceMax } from '../lib/summary'

const props = defineProps<{ points: Point[]; weekly: boolean; metric: 'tokens' | 'cost' }>()
const { t } = useI18n()

const value = (p: Point) => (props.metric === 'cost' ? p.cost : p.tokens)
const format = (n: number) => (props.metric === 'cost' ? usd(n) : compact(n))
const top = computed(() => niceMax(Math.max(...props.points.map(value), 0)))
const ticks = computed(() => [1, 0.5, 0].map((f) => ({ at: f, label: format(top.value * f) })))
const hasData = computed(() => props.points.some((p) => value(p) > 0))

const hover = ref<number | null>(null)
const label = (p: Point) => (props.weekly ? t('stats.weekOf', { date: localDate(p.date) }) : localDate(p.date))
</script>

<template>
  <p v-if="!hasData" class="chart-empty">{{ t('stats.empty') }}</p>
  <div v-else class="trend">
    <div class="trend__plot" @pointerleave="hover = null">
      <div v-for="tick in ticks" :key="tick.at" class="trend__grid" :style="{ bottom: `${tick.at * 100}%` }">
        <span class="trend__tick">{{ tick.label }}</span>
      </div>
      <div class="trend__bars">
        <div v-for="(p, i) in points" :key="p.date" class="trend__band" :class="{ 'is-hover': hover === i }" @pointerenter="hover = i">
          <div v-if="value(p) > 0" class="trend__bar" :style="{ height: `${Math.max(1.5, (value(p) / top) * 100)}%` }" />
        </div>
      </div>
      <div v-if="hover != null && points[hover]" class="trend__tip" :style="{ left: `${((hover + 0.5) / points.length) * 100}%` }" role="status">
        <span class="trend__tip-date">{{ label(points[hover]!) }}</span>
        <span class="trend__tip-value">{{ format(value(points[hover]!)) }}</span>
      </div>
    </div>
    <div class="trend__axis" aria-hidden="true">
      <span>{{ shortDate(points[0]!.date) }}</span>
      <span>{{ shortDate(points[points.length - 1]!.date) }}</span>
    </div>
    <!-- 表格不认 height 和 overflow：把 sr-only 直接加在 table 上，它还是占着整张表的高，页面底下会多出一截能滚的空白 -->
    <div class="sr-only">
      <table>
        <caption>
          {{ weekly ? t('stats.weekly') : t('stats.daily') }}
        </caption>
        <thead>
          <tr>
            <th>{{ t('stats.date') }}</th>
            <th>{{ metric === 'cost' ? t('stats.cost') : t('stats.tokens') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in points" :key="p.date">
            <td>{{ label(p) }}</td>
            <td>{{ format(value(p)) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.trend {
  display: grid;
  gap: 0.375rem;
}

.trend__plot {
  position: relative;
  height: 11rem;
  /* 左边给纵轴的数字留位置 */
  margin-left: 2.75rem;
}

.trend__grid {
  position: absolute;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--line-2);
}

.trend__tick {
  position: absolute;
  right: calc(100% + 0.5rem);
  transform: translateY(-50%);
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  white-space: nowrap;
}

.trend__bars {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-end;
}

/* 一根柱子占的那一条：悬停的命中区是整条，比柱子本身大 */
.trend__band {
  display: flex;
  flex: 1;
  align-items: flex-end;
  justify-content: center;
  min-width: 0;
  height: 100%;
  /* 相邻的柱子之间至少留 2px 的底色 */
  padding: 0 1px;
}

.trend__bar {
  width: 100%;
  max-width: 24px;
  border-radius: 4px 4px 0 0;
  background: var(--chart-1);
  transition: opacity var(--duration-fast) var(--ease);
}

.trend__plot:hover .trend__band:not(.is-hover) .trend__bar {
  opacity: 0.45;
}

.trend__tip {
  position: absolute;
  bottom: calc(100% + 0.25rem);
  z-index: 5;
  display: grid;
  gap: 0.0625rem;
  padding: 0.3125rem 0.5rem;
  border: 1px solid var(--line-2);
  border-radius: var(--radius-sm);
  background: var(--pop);
  font-size: 0.75rem;
  white-space: nowrap;
  pointer-events: none;
  transform: translateX(-50%);
}

.trend__tip-date {
  color: var(--text-2);
}

.trend__tip-value {
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

.trend__axis {
  display: flex;
  justify-content: space-between;
  margin-left: 2.75rem;
  font-size: 0.6875rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

.chart-empty {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}
</style>
