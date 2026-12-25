<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { factText } from '../../lib/yearText'
import type { YearReport } from '../../lib/yearTypes'

// 趣味换算：排成片尾字幕那样，数字靠右、说明靠左，中间一条看不见的线
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()
/** git 就是跑得最多的程序时，前一节（YearHands）已经拿它当标题了，不重复 */
const facts = computed(() =>
  props.report.facts.filter((f) => f.id !== 'gitRuns' || props.report.programs[0]?.name !== 'git').map((f) => ({ id: f.id, ...factText(f) })),
)
</script>

<template>
  <section v-if="facts.length">
    <h2 class="m-0 text-2xl font-medium leading-tight @md:text-center">{{ t('year.facts') }}</h2>
    <ul class="m-0 mt-10 flex flex-col list-none gap-7 p-0">
      <li v-for="f in facts" :key="f.id" class="grid items-baseline gap-x-6 gap-y-1 @md:grid-cols-2">
        <span class="text-3xl font-medium leading-tight num @md:text-right">{{ f.value }}</span>
        <span class="max-w-sm text-pretty text-base ink-muted">{{ f.label }}</span>
      </li>
    </ul>
  </section>
</template>
