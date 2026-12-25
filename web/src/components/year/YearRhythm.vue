<script setup lang="ts">
import { vTooltip } from '@roku-ui/vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtInt, fmtShare, pad, tn, weekdayNames } from '../../lib/format'
import { chronotypeText } from '../../lib/yearText'
import type { YearReport } from '../../lib/yearTypes'

// 作息：一条 24 小时的横带。年轮已经是个圆了，这里不再画钟面
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

const r = computed(() => props.report.rhythm)
const clock = (h: number) => `${pad(h)}:00`
const total = computed(() => r.value.hours.reduce((a, b) => a + b, 0))

const hours = computed(() => {
  const max = Math.max(...r.value.hours)
  return r.value.hours.map((n, h) => ({ h, n, height: max > 0 ? (n / max) * 100 : 0, label: `${clock(h)} · ${tn('year.scale.turns', n)}` }))
})
const weekdays = computed(() => {
  const max = Math.max(...r.value.weekdays)
  const names = weekdayNames('short')
  return r.value.weekdays.map((n, i) => ({ i, n, name: names[i]!, width: max > 0 ? (n / max) * 100 : 0 }))
})
/** 总共没几天的年份，一周的分布只是巧合 */
const showWeek = computed(() => props.report.totals.activeDays >= 7)
const weekend = computed(() => (r.value.weekendShare > 0 ? t('year.rhythm.weekend', { pct: fmtShare(r.value.weekendShare) }) : t('year.rhythm.weekendNone')))
</script>

<template>
  <section v-if="total > 0">
    <h2 class="m-0 max-w-2xl text-balance text-3xl font-medium leading-tight num">{{ t('year.rhythm.peak', { hour: clock(r.peakHour), h: r.peakHour }) }}</h2>
    <p class="m-0 mt-3 max-w-xl text-pretty text-base leading-relaxed ink-muted num">
      {{ t('year.rhythm.type', { type: chronotypeText(r.chronotype) }) }}
      <!-- 不到 1% 会显示成 0%，不如不说 -->
      <template v-if="r.nightShare >= 0.01">{{ t('year.rhythm.night', { pct: fmtShare(r.nightShare) }) }}</template>
    </p>

    <div class="mt-10 grid gap-x-12 gap-y-10" :class="showWeek && '@lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'">
      <div>
        <ol class="m-0 h-36 flex list-none items-end gap-px p-0 @md:gap-0.5" :aria-label="t('year.rhythm.hours')">
          <!-- 整列都能悬停，矮的柱子也点得到 -->
          <li v-for="x in hours" :key="x.h" v-tooltip="x.label" class="h-full min-w-0 flex flex-1 items-end">
            <span class="sr-only">{{ x.label }}</span>
            <span
              class="w-full rounded-t-sm"
              :class="x.h === r.peakHour ? 'bg-[var(--text)]' : 'bg-[var(--chart-axis)]'"
              :style="{ height: `${x.height}%`, minHeight: x.n > 0 ? '2px' : '0' }"
              aria-hidden="true"
            />
          </li>
        </ol>
        <div class="mt-2 flex justify-between border-t border-line border-t-solid pt-2 text-xs ink-soft num" aria-hidden="true">
          <span v-for="h in [0, 6, 12, 18, 24]" :key="h">{{ h }}</span>
        </div>
      </div>

      <div v-if="showWeek">
        <h3 class="m-0 text-base font-medium">
          {{ t('year.rhythm.weekdays') }}
        </h3>
        <ol class="m-0 mt-3 flex flex-col list-none gap-1.5 p-0">
          <li v-for="w in weekdays" :key="w.i" class="grid grid-cols-[2.5rem_minmax(0,1fr)_auto] items-center gap-3 text-sm">
            <span class="ink-soft">{{ w.name }}</span>
            <span class="h-2" aria-hidden="true">
              <span
                class="block h-full rounded-sm"
                :class="w.i === r.peakWeekday ? 'bg-[var(--text)]' : 'bg-[var(--chart-axis)]'"
                :style="{ width: `${w.width}%` }"
              />
            </span>
            <span class="min-w-12 text-right num">{{ fmtInt(w.n) }}</span>
          </li>
        </ol>
        <p class="m-0 mt-3 text-sm ink-soft num">{{ weekend }}</p>
      </div>
    </div>
  </section>
</template>
