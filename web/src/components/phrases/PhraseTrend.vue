<script setup lang="ts">
import { RSegmented } from '@roku-ui/vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Phrases } from '../../api'
import { axisBase, tooltipBase, ttRow, ttTitle, useChartTheme } from '../../lib/chartTheme'
import type { EChartsOption } from '../../lib/echarts'
import { fmtBig, fmtInt, tn } from '../../lib/format'
import { fmtRate, periodsOf, rateOf, totalOf } from '../../lib/phrases'
import { chartSummary } from '../../lib/summaryModel'
import DashCard from '../dash/DashCard.vue'
import EChart from '../EChart.vue'

const props = defineProps<{ data: Phrases }>()
const { t } = useI18n()
const theme = useChartTheme()

const metric = ref<'count' | 'rate'>('count')
const gran = ref<'week' | 'month'>('month')
const METRICS = computed(() => (['count', 'rate'] as const).map((v) => ({ value: v, label: t(`phrases.${v}`) })))
const GRANS = computed(() => (['week', 'month'] as const).map((v) => ({ value: v, label: t(`phrases.${v}`) })))

const total = computed(() => totalOf(props.data))
const periods = computed(() => periodsOf(props.data, gran.value))
const color = (i: number) => theme.value.cat[i] ?? theme.value.other

const label = computed(() =>
  props.data.phrases
    .map((p, i) =>
      chartSummary(p, periods.value.map((x) => ({ label: x.key, v: x.counts[i] ?? 0 })), 'phrases.active', fmtInt),
    )
    .join(' '),
)

const option = computed<EChartsOption>(() => {
  const th = theme.value
  const ax = axisBase(th)
  const ps = periods.value
  const rate = metric.value === 'rate'
  return {
    tooltip: {
      ...tooltipBase(th),
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: th.axis } },
      formatter: (arg: unknown) => {
        const at = (arg as { dataIndex: number }[])[0]?.dataIndex
        const p = at == null ? undefined : ps[at]
        if (!p) return ''
        // 次数和频率都写：一个时段消息少时频率会很跳
        const rows = props.data.phrases.map((name, i) =>
          ttRow(color(i), name, `${tn('phrases.times', p.counts[i] ?? 0)} · ${t('phrases.per', { n: fmtRate(rateOf(p, i)) })}`),
        )
        return ttTitle(p.key) + rows.join('') + ttRow(null, t('phrases.messages'), fmtInt(p.messages), true)
      },
    },
    grid: { left: 4, right: 12, top: 8, bottom: 4, containLabel: true },
    xAxis: {
      type: 'category',
      data: ps.map((p) => p.key),
      boundaryGap: false,
      ...ax,
      splitLine: { show: false },
      axisLabel: { ...ax.axisLabel, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      ...ax,
      minInterval: rate ? undefined : 1,
      axisLabel: { ...ax.axisLabel, formatter: (v: number) => (rate ? fmtRate(v) : fmtBig(v)) },
    },
    series: props.data.phrases.map((name, i) => ({
      type: 'line',
      name,
      data: ps.map((p) => (rate ? rateOf(p, i) : (p.counts[i] ?? 0))),
      symbol: 'circle',
      symbolSize: 5,
      showSymbol: ps.length <= 24,
      lineStyle: { width: 2 },
      itemStyle: { color: color(i) },
    })),
  }
})
</script>

<template>
  <DashCard icon="i-jannchie-chart-line" :title="t('phrases.trend')">
    <template #controls>
      <div class="flex flex-wrap gap-2">
        <RSegmented v-model="gran" size="sm" :label="t('phrases.gran')" :options="GRANS" />
        <RSegmented v-model="metric" size="sm" :label="t('phrases.metric')" :options="METRICS" />
      </div>
    </template>
    <ul class="m-0 mb-3 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-sm">
      <li v-for="(p, i) in data.phrases" :key="p" class="flex items-center gap-1.5">
        <span class="h-2 w-2 shrink-0 rounded-full" :style="{ background: color(i) }" aria-hidden="true" />
        <span>{{ p }}</span>
        <span class="shrink-0 ink-soft num">{{ tn('phrases.times', total.counts[i] ?? 0) }}</span>
      </li>
    </ul>
    <EChart :option="option" :height="260" :label="label" />
  </DashCard>
</template>
