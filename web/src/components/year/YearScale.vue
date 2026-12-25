<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtBig, fmtInt, fmtList, fmtMoney, fmtMs, tn } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 规模：一个大数打头，后面几个一行一个，字号递减。数字后面接着的就是解释它的那句话，不另设标签
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

const rows = computed(() => {
  const x = props.report.totals
  const out: { key: string; value: string; text: string; notes?: string[] }[] = []
  if (x.sessions > 0) {
    out.push({
      key: 'sessions',
      value: fmtInt(x.sessions),
      text: x.subagents > 0 ? tn('year.scale.sessionsSub', x.sessions, { sub: fmtInt(x.subagents) }) : tn('year.scale.sessions', x.sessions),
    })
  }
  if (x.active_ms > 0) out.push({ key: 'active', value: fmtMs(x.active_ms), text: t('year.scale.active') })
  // 没有价格的、价格是旧的都要说：不然费用看着像是准的
  const notes = [
    x.unpricedTokens > 0 && t('year.scale.unpriced', { tokens: fmtBig(x.unpricedTokens) }),
    x.stalePrices && t('dash.kpi.priceSnapshot'),
  ].filter((n) => n !== false)
  if (x.cost_usd > 0) {
    out.push({
      key: 'cost',
      value: fmtMoney(x.cost_usd),
      text: t('year.scale.cost'),
      notes,
    })
  }
  return out
})

/** 不值得单独占一行的几个数 */
const rest = computed(() => {
  const x = props.report.totals
  return fmtList(
    (['turns', 'toolCalls', 'activeDays', 'projects'] as const).filter((k) => x[k] > 0).map((k) => tn(`year.scale.${k}`, x[k])),
  )
})
</script>

<template>
  <section>
    <h2 v-if="report.totals.tokens > 0" class="m-0 font-normal">
      <span class="block text-7xl font-medium leading-none tracking-tight num @lg:text-8xl">{{ fmtBig(report.totals.tokens) }}</span>
      <span class="mt-4 block max-w-xl text-pretty text-lg leading-relaxed ink-muted">
        {{ t('year.scale.tokens', { output: fmtBig(report.totals.outputTokens) }) }}
      </span>
    </h2>
    <ul class="m-0 mt-12 flex flex-col list-none gap-6 p-0">
      <li v-for="r in rows" :key="r.key" class="grid items-baseline gap-x-6 gap-y-1 @md:grid-cols-[13rem_minmax(0,1fr)]">
        <span class="whitespace-nowrap text-3xl font-medium leading-tight num">{{ r.value }}</span>
        <span class="text-pretty text-base ink-muted">
          {{ r.text }}
          <span v-for="n in r.notes" :key="n" class="block text-sm ink-soft">{{ n }}</span>
        </span>
      </li>
    </ul>
    <p v-if="rest" class="m-0 mt-8 text-sm ink-soft num">{{ rest }}</p>
  </section>
</template>
