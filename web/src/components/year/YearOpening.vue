<script setup lang="ts">
import { RButton } from '@roku-ui/vue'
import { useI18n } from 'vue-i18n'
import { fmtShare } from '../../lib/format'
import { providerDot, providerName } from '../../lib/providers'
import type { YearReport } from '../../lib/yearTypes'
import YearGalaxy from './YearGalaxy.vue'

// 开场：这一年的星图。页面上唯一张扬的东西，别的都让着它
defineProps<{ report: YearReport }>()
const emit = defineEmits<{ share: []; day: [date: string] }>()

const { t } = useI18n()
</script>

<template>
  <section class="mx-auto max-w-150 w-full">
    <YearGalaxy :report="report" @select="(d: string) => emit('day', d)" />
    <!-- 线的颜色是那天用得最多的 harness -->
    <ul v-if="report.providers.length" class="m-0 mt-4 flex flex-wrap list-none justify-center gap-x-5 gap-y-1.5 p-0 text-sm">
      <li v-for="p in report.providers" :key="p.name" class="flex items-center gap-2">
        <span class="h-2.5 w-2.5 rounded-sm" :class="providerDot(p.name)" aria-hidden="true" />
        <span class="ink-muted">{{ providerName(p.name) }}</span>
        <span v-if="report.providers.length > 1 && p.value" class="ink-soft num">{{ fmtShare(p.share) }}</span>
      </li>
    </ul>
    <div class="mt-6 text-center">
      <RButton variant="primary" icon="i-jannchie-image" @click="emit('share')">{{ t('year.share') }}</RButton>
    </div>
  </section>
</template>
