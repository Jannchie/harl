<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { SessionRow } from '../../api'
import type { PricedDailyAgg as DailyAgg } from '../../lib/pricing'
import EChart from '../EChart.vue'
import type { EChartsOption } from '../../lib/echarts'
import { useElementWidth } from '../../lib/media'
import { tooltipBase, ttRow, ttTitle, useChartTheme } from '../../lib/chartTheme'
import { fmtBig, fmtInt, fmtMoney, fmtMoneyExact, fmtMs, monthNames as monthNamesOf, weekdayNames } from '../../lib/format'
import { addDays, chartSummary, type DateRange, localDate, monthEnd, monthStart } from '../../lib/summaryModel'
import { noUsage, totalTokens } from '../../lib/tokens'
import DashCard from './DashCard.vue'
import { heatScale, type HeatScale } from 'harl-ui/heat-scale'
import { usePref } from '../../lib/prefs'
import { RSegmented } from '@roku-ui/vue'

const props = defineProps<{
  daily: DailyAgg[]
  /** 选中的范围（本地日期，可单边） */
  range: DateRange
  /** 全部数据的本地日期边界 */
  bounds: { min: string | null; max: string | null }
  /** 范围内的会话：按首尾时间数每天的活跃会话 */
  sessions: Pick<SessionRow, 'first_ts' | 'last_ts'>[]
  /** 选中的那一天（仪表盘正只看这天）；没选是 null */
  selected?: string | null
}>()
/** 点了有数据的一天；父组件决定是选中还是取消 */
const emit = defineEmits<{ pick: [date: string] }>()
const theme = useChartTheme()
const { t } = useI18n()

// 格子要是正方形：ECharts 的 cellSize 'auto' 是宽高各自铺满，比例跟着容器走，所以自己按容器宽度算边长
const CAL_LEFT = 34
const CAL_RIGHT = 12
const CAL_TOP = 22
const CAL_BOTTOM = 4
const CELL_MAX = 24
/** 再小就看不出深浅了：放不下时横着滚，不再缩 */
const CELL_MIN = 12
const wrap = ref<HTMLDivElement | null>(null)
const wrapWidth = useElementWidth(wrap)

/**
 * 每天的活跃会话：首尾时间（本地日期）覆盖这一天就算，跨天的会话每天都记一次。
 * 后端的日桶没有会话数，这里按会话的首尾时间近似
 */
const sessionsByDate = computed(() => {
  const m = new Map<string, number>()
  for (const s of props.sessions) {
    if (!s.first_ts) continue
    const a = localDate(new Date(s.first_ts))
    const b = s.last_ts ? localDate(new Date(s.last_ts)) : a
    // 极端长的会话别把循环拖死：最多数 400 天
    for (let d = a, i = 0; d <= b && i < 400; d = addDays(d, 1), i++) m.set(d, (m.get(d) ?? 0) + 1)
  }
  return m
})

type Metric = 'cost' | 'wall_ms' | 'tokens' | 'sessions'
const metric = ref<Metric>('cost')
/** labelKey 为 null 的直接用 key 当名字（tokens 不翻译） */
const METRICS: { key: Metric; labelKey: string | null; pick: (d: DailyAgg) => number; fmt: (v: number) => string }[] = [
  { key: 'cost', labelKey: 'common.metric.cost', pick: (d) => d.cost_usd, fmt: fmtMoney },
  { key: 'wall_ms', labelKey: 'common.metric.wall', pick: (d) => d.wall_ms, fmt: fmtMs },
  { key: 'tokens', labelKey: null, pick: (d) => totalTokens(d.tokens), fmt: fmtBig },
  { key: 'sessions', labelKey: 'dashMore.calendar.sessions', pick: (d) => sessionsByDate.value.get(d.date) ?? 0, fmt: fmtInt },
]
const metricLabel = (m: (typeof METRICS)[number]) => (m.labelKey ? t(m.labelKey) : m.key)
const METRIC_OPTIONS = computed(() => METRICS.map((m) => ({ value: m.key, label: metricLabel(m) })))
const cur = computed(() => METRICS.find((m) => m.key === metric.value) ?? METRICS[0]!)

/** 深浅按什么算：排名还是数值 */
const scale = usePref<HeatScale>('calendarScale', 'quantile')
const SCALE_OPTIONS = computed(() => [
  { value: 'quantile' as const, label: t('dash.calendarHeat.quantile') },
  { value: 'value' as const, label: t('dash.calendarHeat.value') },
])

const byDate = computed(() => new Map(props.daily.map((d) => [d.date, d])))

function onClick(p: { data?: unknown }) {
  const v = (p.data as { value?: [string, number] } | undefined)?.value
  if (v && byDate.value.has(v[0])) emit('pick', v[0])
}

const ariaLabel = computed(() => {
  const m = cur.value
  return chartSummary(
    t('dash.calendarHeat.ariaHead', { metric: metricLabel(m) }),
    props.daily.map((d) => ({ label: d.date, v: m.pick(d) })),
    'dash.common.activeDays',
    m.fmt,
  )
})

function daysBetween(a: string, b: string): number {
  return Math.round((new Date(`${b}T00:00:00`).getTime() - new Date(`${a}T00:00:00`).getTime()) / 86400e3)
}

/**
 * 日历跨度：选中范围 ≤ 1 年就按范围显示（补成整月）；
 * 全部 / 超过一年时显示最近 12 个月（到今天，起点对齐周一）
 */
const calRange = computed<[string, string]>(() => {
  const today = localDate(new Date())
  const from = props.range.from ?? props.bounds.min
  const to = props.range.to ?? props.bounds.max ?? today
  const isAll = !props.range.from && !props.range.to
  if (from && to && !isAll && daysBetween(from, to) <= 366) {
    return [monthStart(from), monthEnd(to)]
  }
  const end = new Date(`${today}T00:00:00`)
  const start = new Date(end)
  start.setDate(start.getDate() - 364)
  const dow = (start.getDay() + 6) % 7
  start.setDate(start.getDate() - dow)
  return [localDate(start), today]
})

const calWeeks = computed(() => Math.ceil(daysBetween(...calRange.value) / 7) + 1)
/** 正方形格子的边长：铺满可用宽度，但不超过 CELL_MAX；容器还没量到时先按最大值 */
const cell = computed(() => {
  const avail = wrapWidth.value - CAL_LEFT - CAL_RIGHT
  return avail > 0 ? Math.max(CELL_MIN, Math.min(CELL_MAX, Math.floor(avail / calWeeks.value))) : CELL_MAX
})
/** 格子之间的缝（画成描边，算在 cell 里）：格子小时跟着变窄，不然缝比格子还显眼 */
const gap = computed(() => (cell.value < 16 ? 2 : 3))
/** 整张图要多宽；比容器宽就横着滚 */
const chartWidth = computed(() => CAL_LEFT + CAL_RIGHT + cell.value * calWeeks.value)
// 滚动时停在最近的日子
watch(
  [wrapWidth, chartWidth],
  async () => {
    await nextTick()
    if (wrap.value) wrap.value.scrollLeft = wrap.value.scrollWidth
  },
  { immediate: true },
)

/** 月份、星期的短名跟着界面语言 */
const monthNames = computed(() => monthNamesOf('short'))
const dayNames = computed(() => {
  // ECharts 要周日开头
  const w = weekdayNames('compact')
  return [w[6]!, ...w.slice(0, 6)]
})

/** 浮层放在指针右下，窗口右边、下边放不下就翻到另一侧。给出的坐标相对于图的左上角 */
function tipPosition([x, y]: [number, number], _p: unknown, _el: unknown, _r: unknown, size: { contentSize: [number, number] }): [number, number] {
  const box = wrap.value?.firstElementChild?.getBoundingClientRect()
  if (!box) return [x, y]
  const place = (at: number, len: number, max: number) => Math.max(8, at + 16 + len > max - 8 ? at - 16 - len : at + 16)
  const [w, h] = size.contentSize
  return [place(box.left + x, w, window.innerWidth) - box.left, place(box.top + y, h, window.innerHeight) - box.top]
}

const option = computed<EChartsOption>(() => {
  const th = theme.value
  const m = cur.value
  // 只和显示出来的日子比：「全部」时更早的日子不在图上
  const [from, to] = calRange.value
  const days = props.daily.filter((d) => d.date >= from && d.date <= to)
  const at = heatScale(scale.value, days.map(m.pick))
  // 0 是没有数据；有数据的从 1 起，落在 --heat-1…4 那段渐变上
  const shade = (v: number) => (v > 0 ? 1 + at(v) * (th.heat.length - 1) : 0)
  const data = days.map((d) => [d.date, shade(m.pick(d))] as [string, number])
  const sel = props.selected ?? null
  // 0（那天没有用量记录，或者确实是 0）不经过渐变，直接用空格子的颜色：--surface 是 oklch，visualMap 认不出，会画成黑的
  const blank = { visualMap: false, itemStyle: { color: th.empty } }
  // 选中的那天描一圈前景色；其余天在选了某天时变淡，一眼看出现在只看哪天
  const items = data.map((v) => {
    const base = v[1] > 0 ? undefined : blank
    const mark = sel == null ? {} : v[0] === sel ? { borderColor: th.fg, borderWidth: 2 } : { opacity: 0.45 }
    return { value: v, ...base, itemStyle: { ...base?.itemStyle, ...mark } }
  })
  return {
    tooltip: {
      ...tooltipBase(th),
      // 图在横着滚的盒子里，浮层放在里面会被裁掉
      appendTo: 'body',
      confine: false,
      position: tipPosition,
      formatter: (p: unknown) => {
        const [date] = (p as { value: [string, number] }).value
        const d = byDate.value.get(date)
        if (!d) return ttTitle(date)
        return (
          ttTitle(date) +
          ttRow(null, metricLabel(m), m.fmt(m.pick(d))) +
          (m.key === 'sessions' ? '' : ttRow(null, t('dashMore.calendar.activeSessions'), fmtInt(sessionsByDate.value.get(date) ?? 0), true)) +
          `<hr style="border:0;border-top:1px solid ${th.line};margin:4px 0">` +
          ttRow(null, 'turns / steps', `${fmtInt(d.turns)} / ${fmtInt(d.steps)}`, true) +
          ttRow(null, t('common.metric.toolCalls'), fmtInt(d.tool_calls), true) +
          ttRow(null, t('common.metric.cost'), fmtMoneyExact(noUsage(d) ? null : d.cost_usd), true) +
          (noUsage(d)
            ? ttRow(null, 'tokens', '–', true)
            : ttRow(null, 'tokens in / out', `${fmtBig(d.tokens.input)} / ${fmtBig(d.tokens.output)}`, true) +
              ttRow(null, t('common.metric.cacheRead'), fmtBig(d.tokens.cache_read), true)) +
          ttRow(null, t('dash.calendarHeat.modelToolWall'), `${fmtMs(d.model_ms)} / ${fmtMs(d.tool_ms)} / ${fmtMs(d.wall_ms)}`, true)
        )
      },
    },
    // 值是 shade 算出来的位置。不显示图例：深浅本身就够看，具体数值看 tooltip
    visualMap: { type: 'continuous', min: 0, max: th.heat.length, show: false, inRange: { color: [th.empty, ...th.heat] } },
    calendar: {
      top: CAL_TOP,
      left: CAL_LEFT,
      bottom: CAL_BOTTOM,
      cellSize: [cell.value, cell.value],
      range: calRange.value,
      itemStyle: { color: th.empty, borderColor: th.surface, borderWidth: gap.value, borderRadius: gap.value },
      splitLine: { show: false },
      yearLabel: { show: false },
      monthLabel: { color: th.fg2, fontSize: 10, fontFamily: th.fontFamily, nameMap: monthNames.value, margin: 6 },
      dayLabel: {
        color: th.fg2,
        fontSize: 10,
        fontFamily: th.fontFamily,
        firstDay: 1,
        nameMap: dayNames.value,
        margin: 6,
      },
    },
    series: [
      {
        type: 'heatmap',
        coordinateSystem: 'calendar',
        data: items,
        cursor: 'pointer',
        itemStyle: { borderColor: th.surface, borderWidth: gap.value, borderRadius: gap.value },
        emphasis: { itemStyle: { borderColor: th.fg2, borderWidth: 1 } },
      },
    ],
  }
})
</script>

<template>
  <DashCard
    icon="i-jannchie-calendar"
    :title="t('dash.common.calendar')"
    :caption="selected ? t('dashMore.calendar.picked', { day: selected }) : undefined"
    :title-hint="metric === 'sessions' ? t('dashMore.calendar.sessionsHint') : undefined"
  >
    <template #controls>
      <div class="flex flex-wrap gap-2">
        <RSegmented size="sm" v-model="scale" :label="t('dash.calendarHeat.scale')" :options="SCALE_OPTIONS" />
        <RSegmented size="sm" v-model="metric" :label="t('dash.calendarHeat.metric')" :options="METRIC_OPTIONS" />
      </div>
    </template>
    <div ref="wrap" class="overflow-x-auto"><EChart :style="{ minWidth: `${chartWidth}px` }" :option="option" :height="CAL_TOP + CAL_BOTTOM + cell * 7" :label="ariaLabel" @click="onClick" /></div>
  </DashCard>
</template>
