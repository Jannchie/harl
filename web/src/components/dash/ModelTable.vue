<script setup lang="ts">
import { vTooltip } from '@roku-ui/vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { modelLabel, type PricedModelAgg as ModelAgg } from '../../lib/pricing'
import { fmtBig, fmtInt, fmtMoneyExact, fmtMs, fmtPct } from '../../lib/format'
import { useChartTheme } from '../../lib/chartTheme'
import { modelOrder, modelPalette } from '../../lib/summaryModel'
import { avgMs, cacheHitRate, noUsage } from '../../lib/tokens'
import { useSort } from '../../lib/sort'
import DashCard from './DashCard.vue'
import SortTh from './SortTh.vue'

const props = defineProps<{ byModel: Record<string, ModelAgg>; totalCost: number }>()
const theme = useChartTheme()
const { t } = useI18n()

const pal = computed(() => modelPalette(props.byModel, theme.value))
const rows = computed(() =>
  modelOrder(props.byModel).map((name) => {
    const m = props.byModel[name]!
    return {
      name,
      m,
      unknown: noUsage(m),
      color: pal.value.slots.includes(name) ? pal.value.color(name) : null,
      hit: cacheHitRate(m.tokens),
      perStep: avgMs(m.model_ms, m.steps, m.untimed),
      share: props.totalCost > 0 && !noUsage(m) ? m.cost_usd / props.totalCost : null,
    }
  }),
)
const { sort, sorted } = useSort(
  rows,
  {
    name: (r) => modelLabel(r.name),
    steps: (r) => r.m.steps,
    input: (r) => (r.unknown ? null : r.m.tokens.input),
    output: (r) => (r.unknown ? null : r.m.tokens.output),
    cr: (r) => (r.unknown ? null : r.m.tokens.cache_read),
    cw: (r) => (r.unknown ? null : r.m.tokens.cache_write),
    hit: (r) => r.hit,
    cost: (r) => (r.m.unpriced || r.unknown ? null : r.m.cost_usd),
    perStep: (r) => r.perStep,
  },
  'cost',
)
const sum = computed(() => {
  const z = { steps: 0, input: 0, output: 0, cr: 0, cw: 0, cost: 0, ms: 0, untimed: 0 }
  for (const r of rows.value) {
    z.steps += r.m.steps
    z.input += r.m.tokens.input
    z.output += r.m.tokens.output
    z.cr += r.m.tokens.cache_read
    z.cw += r.m.tokens.cache_write
    z.cost += r.m.cost_usd
    z.ms += r.m.model_ms
    z.untimed += r.m.untimed ?? 0
  }
  return z
})
const allUnknown = computed(() => rows.value.every((r) => r.unknown))

// 数字格 / 合计行共用的几组类
const td = 'py-1.5 pl-4 text-right num'
const foot = 'border-t border-line py-2'
</script>

<template>
  <DashCard icon="i-jannchie-chip" :title="t('common.metric.model')">
    <div v-if="rows.length === 0" class="py-8 text-center text-sm ink-soft">{{ t('cards.modelTable.empty') }}</div>
    <div v-else class="-mx-1 overflow-x-auto px-1">
      <table class="w-full border-collapse whitespace-nowrap text-sm">
        <thead>
          <tr class="text-xs ink-soft">
            <SortTh :sort="sort" k="name" align="left">{{ t('common.metric.model') }}</SortTh>
            <SortTh :sort="sort" k="steps" class="pl-4">steps</SortTh>
            <SortTh :sort="sort" k="input" class="pl-4">{{ t('common.metric.input') }}</SortTh>
            <SortTh :sort="sort" k="output" class="pl-4">{{ t('common.metric.output') }}</SortTh>
            <SortTh :sort="sort" k="cr" class="pl-4">{{ t('common.metric.cacheRead') }}</SortTh>
            <SortTh :sort="sort" k="cw" class="pl-4">{{ t('common.metric.cacheWrite') }}</SortTh>
            <SortTh :sort="sort" k="hit" class="pl-4" title="cache_read ÷ (input + cache_read + cache_write)">{{ t('cards.modelTable.hitRate') }}</SortTh>
            <SortTh :sort="sort" k="cost" class="pl-4">{{ t('common.metric.cost') }}</SortTh>
            <th class="pb-1.5 pl-4 text-right font-normal">{{ t('cards.common.share') }}</th>
            <SortTh :sort="sort" k="perStep" class="pl-4" title="model_ms ÷ steps">{{ t('cards.common.perStepMs') }}</SortTh>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in sorted" :key="r.name" class="surface-hover">
            <td class="rounded-l-lg py-1.5 pl-1 pr-4">
              <span
                class="mr-2 inline-block h-2 w-2 rounded-full align-middle"
                :class="r.color ? '' : 'ring-1 ring-inset ring-[var(--chart-other)]'"
                :style="r.color ? { background: r.color } : undefined"
              ></span>
              <span v-tooltip="r.name">{{ modelLabel(r.name) }}</span>
              <span
                v-if="r.m.unpriced"
                class="ml-2 rounded-full danger-soft px-1.5 py-0.5 text-xs ink-danger"
                v-tooltip="t('cards.modelTable.unpricedHint')"
                >{{ t('cards.common.unpriced') }}</span
              >
            </td>
            <td :class="td">{{ fmtInt(r.m.steps) }}</td>
            <template v-if="r.unknown">
              <td v-for="k in 6" :key="k" :class="[td, 'ink-soft']" v-tooltip="t('common.noUsage')">–</td>
              <td :class="td" />
            </template>
            <template v-else>
            <td :class="td" v-tooltip="fmtInt(r.m.tokens.input)">{{ fmtBig(r.m.tokens.input) }}</td>
            <td
              :class="td"
              v-tooltip="`${fmtInt(r.m.tokens.output)}${r.m.tokens.reasoning ? `
${t('cards.modelTable.reasoningPart', { n: fmtInt(r.m.tokens.reasoning), pct: fmtPct(r.m.tokens.reasoning / r.m.tokens.output) })}` : ''}`"
            >{{ fmtBig(r.m.tokens.output) }}</td>
            <td :class="td" v-tooltip="fmtInt(r.m.tokens.cache_read)">{{ fmtBig(r.m.tokens.cache_read) }}</td>
            <td
              :class="td"
              v-tooltip="`${fmtInt(r.m.tokens.cache_write)}${r.m.tokens.cache_write_1h ? `
${t('cards.modelTable.cacheWrite1hPart', { n: fmtInt(r.m.tokens.cache_write_1h) })}` : ''}`"
            >{{ fmtBig(r.m.tokens.cache_write) }}</td>
            <td :class="td">{{ fmtPct(r.hit) }}</td>
            <td :class="[td, r.m.unpriced ? 'ink-soft' : 'font-medium']">
              {{ r.m.unpriced ? '—' : fmtMoneyExact(r.m.cost_usd) }}
            </td>
            <td :class="[td, 'ink-soft']">{{ r.m.unpriced ? '' : fmtPct(r.share, 1) }}</td>
            </template>
            <td :class="[td, 'rounded-r-lg pr-1']">{{ fmtMs(r.perStep) }}</td>
          </tr>
        </tbody>
        <tfoot>
          <tr class="font-medium">
            <td :class="foot" class="pl-1">{{ t('common.metric.total') }}</td>
            <td :class="[td, foot]">{{ fmtInt(sum.steps) }}</td>
            <td v-for="(n, i) in [sum.input, sum.output, sum.cr, sum.cw]" :key="i" :class="[td, foot]">{{ fmtBig(allUnknown ? null : n) }}</td>
            <td :class="[td, foot]">
              {{ fmtPct(sum.input + sum.cr + sum.cw > 0 ? sum.cr / (sum.input + sum.cr + sum.cw) : null) }}
            </td>
            <td :class="[td, foot]">{{ fmtMoneyExact(allUnknown ? null : sum.cost) }}</td>
            <td :class="[td, foot]"></td>
            <td :class="[td, foot, 'pr-1']">{{ fmtMs(avgMs(sum.ms, sum.steps, sum.untimed)) }}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  </DashCard>
</template>
