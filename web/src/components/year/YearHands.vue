<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtInt } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 动手：跑得最多的那个命令行程序单独讲，其余是几张安静的清单
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

/** 没解析出命令行程序（没用过 shell）时，换成用得最多的工具 */
const lead = computed(() => {
  const program = props.report.programs[0]
  return program ? { key: 'year.hands.ran' as const, ...program } : props.report.tools[0] ? { key: 'year.hands.called' as const, ...props.report.tools[0] } : null
})
const perDay = computed(() => {
  const days = props.report.totals.activeDays
  return lead.value && days > 1 ? Math.round(lead.value.value / days) : 0
})
const lists = computed(() =>
  [
    { key: 'programs', title: t('year.hands.programs'), items: props.report.programs },
    { key: 'tools', title: t('year.hands.tools'), items: props.report.tools },
    { key: 'skills', title: t('year.hands.skills'), items: props.report.skills },
  ].filter((l) => l.items.length > 1),
)
</script>

<template>
  <section v-if="lead">
    <i18n-t :keypath="lead.key" :plural="lead.value" tag="h2" scope="global" class="m-0 break-words text-4xl font-medium leading-tight num @lg:text-6xl">
      <template #name><code class="bg-transparent p-0 text-[0.9em] font-mono">{{ lead.name }}</code></template>
      <template #n>{{ fmtInt(lead.value) }}</template>
    </i18n-t>
    <p v-if="perDay > 1" class="m-0 mt-4 text-base ink-muted num">{{ t('year.hands.perDay', { n: fmtInt(perDay) }) }}</p>

    <div v-if="lists.length" class="mt-10 grid gap-x-12 gap-y-10 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))]">
      <div v-for="l in lists" :key="l.key">
        <h3 class="m-0 text-base font-medium">{{ l.title }}</h3>
        <ol class="m-0 mt-3 list-none p-0">
          <li v-for="x in l.items" :key="x.name" class="flex items-baseline justify-between gap-4 py-1.5 text-sm">
            <code class="min-w-0 truncate bg-transparent p-0 font-mono">{{ x.name }}</code>
            <span class="shrink-0 ink-muted num">{{ fmtInt(x.value) }}</span>
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>
