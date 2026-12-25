<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtShare, monthNames, tn } from '../../lib/format'
import { modelLabel } from '../../lib/pricing'
import type { YearReport } from '../../lib/yearTypes'

// 模型：左边是排名，右边是一张十二行的月历，连着几个月同一个主力就并成一块，新模型写在它第一次出现的那块里
const props = defineProps<{ report: YearReport }>()
const { t, d } = useI18n()

const top = computed(() => props.report.models[0])
const single = computed(() => props.report.totals.models <= 1)
const more = computed(() => props.report.totals.models - props.report.models.length)

interface Reign {
  model: string | null
  months: string[]
  from: number
  debuts: { model: string; text: string }[]
}
const reigns = computed(() => {
  const names = monthNames('short')
  const out: Reign[] = []
  // 首尾没有数据的月份不画：年中才开始用、今年还没过完，都不该拖一截空白
  const used = props.report.months.filter((m) => m.topModel != null).map((m) => m.month)
  if (!used.length) return []
  for (const m of props.report.months) {
    if (m.month < used[0]! || m.month > used[used.length - 1]!) continue
    const last = out[out.length - 1]
    if (last && last.model === m.topModel) last.months.push(names[m.month - 1]!)
    else out.push({ model: m.topModel, months: [names[m.month - 1]!], from: m.month, debuts: [] })
  }
  // 这一年第一个活跃日就在用的，多半是去年接着用的，算不上新来
  const first = props.report.days.find((x) => x.turns > 0)?.date
  for (const x of props.report.debuts) {
    if (x.date === first) continue
    const month = Number(x.date.slice(5, 7))
    const r = out.find((o) => month >= o.from && month < o.from + o.months.length)
    r?.debuts.push({
      model: x.model,
      text: t('year.models.debut', { model: modelLabel(x.model), date: d(new Date(`${x.date}T00:00:00`), { month: 'long', day: 'numeric' }) }),
    })
  }
  return out
})
/** 只有一个模型、或者只有一个月，月历说不出新东西 */
const showReigns = computed(() => !single.value && reigns.value.reduce((n, r) => n + r.months.length, 0) > 1)
</script>

<template>
  <section v-if="top">
    <h2 class="m-0 max-w-2xl text-balance text-3xl font-medium leading-tight num">
      {{ single ? t('year.models.only', { model: modelLabel(top.name) }) : t('year.models.top', { model: modelLabel(top.name), pct: fmtShare(top.share) }) }}
    </h2>

    <div v-if="!single" class="mt-10 grid gap-x-16 gap-y-12" :class="showReigns && '@lg:grid-cols-2'">
      <div>
        <h3 class="m-0 text-base font-medium">{{ t('year.models.ranking') }}</h3>
        <ol class="m-0 mt-4 flex flex-col list-none gap-4 p-0">
          <li v-for="(m, i) in report.models" :key="m.name">
            <span class="flex items-baseline justify-between gap-4">
              <span class="min-w-0 truncate" :class="i === 0 ? 'text-lg font-medium' : 'text-sm ink-muted'">{{ modelLabel(m.name) }}</span>
              <span class="shrink-0 num" :class="i === 0 ? 'text-lg font-medium' : 'text-sm'">{{ fmtShare(m.share) }}</span>
            </span>
            <span class="mt-1.5 block h-1.5 meter-track" aria-hidden="true">
              <span class="meter-fill" :class="i === 0 ? 'bg-[var(--text)]' : 'bg-[var(--text-3)]'" :style="{ width: `${m.share * 100}%` }" />
            </span>
          </li>
        </ol>
        <p v-if="more > 0" class="m-0 mt-4 text-sm ink-soft">{{ tn('year.models.more', more) }}</p>
      </div>

      <div v-if="showReigns">
        <h3 class="m-0 text-base font-medium">{{ t('year.models.monthly') }}</h3>
        <ol class="m-0 mt-4 flex flex-col list-none gap-1 p-0">
          <li v-for="r in reigns" :key="r.from" class="grid grid-cols-[3rem_minmax(0,1fr)] gap-3">
            <!-- 月份各占一行，右边的块自然就和它们一样高 -->
            <span class="flex flex-col text-xs ink-soft">
              <span v-for="m in r.months" :key="m" class="min-h-9 flex flex-1 items-start pt-2.5">{{ m }}</span>
            </span>
            <span class="rounded-lg px-3 py-2" :class="r.model && 'surface'">
              <span v-if="r.model" class="block text-sm font-medium">{{ modelLabel(r.model) }}</span>
              <span v-for="x in r.debuts" :key="x.model" class="mt-0.5 block text-pretty text-xs ink-muted">{{ x.text }}</span>
            </span>
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>
