<script setup lang="ts">
import { RButton } from '@roku-ui/vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { tn } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

const props = defineProps<{ report: YearReport }>()
const emit = defineEmits<{ share: [] }>()
const { t } = useI18n()

/** 今天之后还有几天；days 里没到的日子也在，数一下就行 */
const left = computed(() => (props.report.ongoing ? props.report.days.filter((x) => x.date > props.report.through).length : 0))
</script>

<template>
  <section class="flex flex-col items-center gap-6 py-8 text-center">
    <h2 class="m-0 text-balance text-3xl font-medium leading-tight num">
      {{ left > 0 ? tn('year.closing.left', left, { year: report.year }) : t('year.closing.done', { year: report.year }) }}
    </h2>
    <RButton icon="i-jannchie-image" @click="emit('share')">{{ t('year.share') }}</RButton>
  </section>
</template>
