<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { fmtBig, fmtInt, fmtMonthDay, fmtMs, fmtShare, monthNames, tn } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 日历上的故事：十二根月柱，下面是同一根时间轴，标出最忙的一天、最长的连续和最长的空档，位置和月柱对得上
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

const dayLink = (date: string) => ({ name: 'dashboard', query: { from: date, to: date } })

const months = computed(() => {
  const max = Math.max(...props.report.months.map((m) => m.tokens))
  const short = monthNames('short')
  return props.report.months.map((m) => ({
    ...m,
    name: short[m.month - 1]!,
    height: max > 0 ? m.tokens / max : 0,
    top: max > 0 && m.tokens === max,
  }))
})
/** 只有一个月有活动时，「哪个月最多」没什么可说 */
const topMonth = computed(() => {
  const top = months.value.find((m) => m.top)
  if (!top || months.value.filter((m) => m.tokens > 0).length < 2) return null
  return t('year.calendar.topMonth', {
    month: monthNames('long')[top.month - 1]!,
    pct: fmtShare(top.tokens / props.report.totals.tokens),
  })
})

const outweighs = computed(() => {
  const o = props.report.busiestOutweighs
  return o && tn('year.calendar.outweighs', o.days, { from: fmtMonthDay(o.from), to: fmtMonthDay(o.to) })
})

/** 日期在轴上的位置。月柱是十二等分，所以按「第几个月 + 月内的比例」算，不按一年的第几天，不然和柱子错开 */
function at(date: string, end = false): number {
  const [y, m, day] = date.split('-').map(Number) as [number, number, number]
  const len = new Date(y, m, 0).getDate()
  return ((m - 1 + (day - (end ? 0 : 1)) / len) / 12) * 100
}
const spans = computed(() => {
  const { longest, longestBreak } = props.report.streak
  const out = []
  for (const [key, s] of [['streak', longest], ['break', longestBreak]] as const) {
    if (!s || s.days < 2) continue
    const left = at(s.from)
    out.push({
      key,
      left,
      width: at(s.to, true) - left,
      text: tn(`year.calendar.${key}`, s.days),
      range: t('year.calendar.span', { from: fmtMonthDay(s.from), to: fmtMonthDay(s.to) }),
    })
  }
  return out
})
</script>

<template>
  <section v-if="report.busiestDay">
    <i18n-t keypath="year.calendar.busiest" tag="h2" scope="global" class="m-0 text-balance text-3xl font-medium leading-tight">
      <template #date>
        <RouterLink
          :to="dayLink(report.busiestDay.date)"
          :aria-label="t('year.calendar.openDay', { date: fmtMonthDay(report.busiestDay.date) })"
          class="rounded text-inherit underline decoration-1 decoration-[var(--line-3)] underline-offset-6 kbd-ring hover:decoration-[var(--text)]"
          >{{ fmtMonthDay(report.busiestDay.date) }}</RouterLink
        >
      </template>
    </i18n-t>
    <p class="m-0 mt-3 max-w-xl text-pretty text-base leading-relaxed ink-muted num">
      {{
        t('year.calendar.busiestBody', {
          tokens: fmtBig(report.busiestDay.tokens),
          turns: tn('year.scale.turns', report.busiestDay.turns),
          time: fmtMs(report.busiestDay.active_ms),
        })
      }}
      {{ outweighs }}
      {{ topMonth }}
    </p>

    <ol v-if="report.totals.tokens > 0" class="m-0 mt-10 grid grid-cols-12 list-none gap-x-1 p-0 @md:gap-x-2" :aria-label="t('year.calendar.months')">
      <li v-for="m in months" :key="m.month" class="min-w-0 flex flex-col text-center">
        <span class="sr-only">{{ m.name }}: {{ fmtInt(m.tokens) }} tokens</span>
        <span class="h-40 flex flex-col justify-end gap-1.5 @lg:h-52" aria-hidden="true">
          <!-- 窄屏十二个数挤不下，只留最高的那个 -->
          <span v-if="m.tokens > 0" class="self-center whitespace-nowrap text-xs num" :class="m.top ? 'ink-strong' : 'ink-soft @max-lg:hidden'">{{ fmtBig(m.tokens) }}</span>
          <span
            class="w-full rounded-sm"
            :class="m.top ? 'bg-[var(--text)]' : 'bg-[var(--chart-axis)]'"
            :style="{ height: `${m.height * 80}%`, minHeight: m.tokens > 0 ? '2px' : '0' }"
          />
        </span>
        <span class="mt-2 text-xs ink-soft num" aria-hidden="true"><span class="@lg:hidden">{{ m.month }}</span><span class="@max-lg:hidden">{{ m.name }}</span></span>
      </li>
    </ol>

    <ul v-if="spans.length" class="m-0 mt-6 flex flex-col list-none gap-5 p-0">
      <li v-for="s in spans" :key="s.key">
        <span class="relative block h-1.5 rounded-full bg-[var(--fill)]" aria-hidden="true">
          <span
            class="absolute inset-y-0 rounded-full"
            :class="s.key === 'streak' ? 'bg-[var(--text)]' : 'bg-[var(--chart-axis)]'"
            :style="{ left: `${s.left}%`, width: `${s.width}%`, minWidth: '4px' }"
          />
        </span>
        <span class="mt-2 flex flex-wrap items-baseline gap-x-3 num">
          <span class="text-base font-medium">{{ s.text }}</span>
          <span class="text-sm ink-soft">{{ s.range }}</span>
        </span>
      </li>
    </ul>
  </section>
</template>
