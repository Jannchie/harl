<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtBig, fmtShare } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 语言：一整条按新增行数切开，切口就是比例
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

/** 深浅跟着名次走，最大的那块最深 */
const TONES = [100, 72, 52, 38, 28]
const parts = computed(() =>
  props.report.languages.map((l, i) => ({
    ...l,
    lines: t('year.languages.lines', { n: fmtBig(l.value) }),
    color: `color-mix(in srgb, var(--text) ${TONES[i] ?? 28}%, var(--surface))`,
  })),
)
/** 条上空着的那截：前五之外的，和认不出语言的 */
const rest = computed(() => 1 - props.report.languages.reduce((a, l) => a + l.share, 0))
</script>

<template>
  <section v-if="parts.length">
    <h2 class="m-0 text-balance text-3xl font-medium leading-tight num">
      {{ t('year.languages.title', { added: fmtBig(report.totals.linesAdded), removed: fmtBig(report.totals.linesRemoved) }) }}
    </h2>
    <p class="m-0 mt-3 text-sm ink-soft">{{ t('year.languages.note') }}</p>
    <div class="mt-8 h-12 flex gap-0.5 overflow-hidden rounded-lg bg-[var(--groove)]" aria-hidden="true">
      <span v-for="l in parts" :key="l.name" class="h-full shrink-0" :style="{ width: `calc(${l.share * 100}% - 2px)`, minWidth: '2px', background: l.color }" />
    </div>
    <ol class="m-0 mt-5 flex flex-wrap list-none gap-x-8 gap-y-3 p-0" :aria-label="t('year.languages.list')">
      <li v-for="l in parts" :key="l.name" class="flex items-baseline gap-2 text-sm">
        <span class="h-2.5 w-2.5 shrink-0 rounded-sm" :style="{ background: l.color }" aria-hidden="true" />
        <span>{{ l.name }}</span>
        <span class="ink-muted num">{{ l.lines }}</span>
        <span class="ink-soft num">{{ fmtShare(l.share) }}</span>
      </li>
      <li v-if="rest >= 0.005" class="flex items-baseline gap-2 text-sm">
        <span class="h-2.5 w-2.5 shrink-0 rounded-sm bg-[var(--groove)]" aria-hidden="true" />
        <span class="ink-muted">{{ t('year.languages.rest') }}</span>
        <span class="ink-soft num">{{ fmtShare(rest) }}</span>
      </li>
    </ol>
  </section>
</template>
