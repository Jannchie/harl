<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { fmtBig, fmtMonthDay, fmtMs, tn } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 单场纪录：每行点进那个会话。会话标题和项目不写在这里，截图会带出去
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

const FORMATS = {
  longest: (v: number) => fmtMs(v),
  longestTurn: (v: number) => fmtMs(v),
  biggest: (v: number) => fmtBig(v),
  mostAgents: (v: number) => tn('year.records.agents', v),
}
const rows = computed(() =>
  (['longest', 'longestTurn', 'biggest', 'mostAgents'] as const).flatMap((key) => {
    const s = props.report.records[key]
    return s ? [{ key, s, label: t(`year.records.${key}`), value: FORMATS[key](s.value), day: fmtMonthDay(s.date) }] : []
  }),
)
</script>

<template>
  <section v-if="rows.length">
    <h2 class="m-0 text-3xl font-medium leading-tight">{{ t('year.records.title') }}</h2>
    <!-- 行自己有内边距，往外挪一截，字才和标题对齐 -->
    <ul class="m-0 mt-6 list-none p-0 -mx-3">
      <li v-for="r in rows" :key="r.key">
        <component
          :is="r.s.imported ? 'div' : RouterLink"
          v-bind="r.s.imported ? {} : { to: { name: 'session', params: { id: r.s.id } } }"
          class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 rounded-lg px-3 py-3 text-inherit no-underline"
          :class="{ 'surface-hover kbd-ring-flush': !r.s.imported }"
        >
          <span class="min-w-0">
            <span class="block text-sm ink-soft">{{ r.label }}</span>
            <span class="mt-0.5 block text-base num">{{ r.day }}</span>
          </span>
          <span class="whitespace-nowrap text-2xl font-medium num">{{ r.value }}</span>
        </component>
      </li>
    </ul>
  </section>
</template>
