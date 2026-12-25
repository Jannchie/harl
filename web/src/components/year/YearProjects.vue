<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { fmtShare, tn } from '../../lib/format'
import type { YearReport } from '../../lib/yearTypes'

// 项目：一整条按 tokens 切开，切口就是比例；skill 只列名字和次数
const props = defineProps<{ report: YearReport }>()
const { t } = useI18n()

const top = computed(() => props.report.projects[0])
/** 认不出项目的部分几乎没有，才能说全在这一个里 */
const single = computed(() => props.report.totals.projects <= 1 && props.report.noProjectShare < 0.005)
/** 深浅跟着名次走，最大的那块最深 */
const TONES = [100, 72, 52, 38, 28]
const parts = computed(() =>
  props.report.projects.map((p, i) => ({
    ...p,
    pct: fmtShare(p.share),
    color: `color-mix(in srgb, var(--text) ${TONES[i] ?? 28}%, var(--surface))`,
  })),
)
/** 条上空着的那截：前五之外的项目，和认不出项目的会话 */
const rest = computed(() => {
  const { projects, totals, noProjectShare } = props.report
  const others = 1 - noProjectShare - projects.reduce((a, p) => a + p.share, 0)
  const n = totals.projects - projects.length
  return [
    { text: tn('year.projects.rest', n), share: n > 0 ? others : 0 },
    { text: t('year.projects.unknown'), share: noProjectShare },
  ]
    .filter((x) => x.share >= 0.005)
    .map((x) => ({ text: x.text, pct: fmtShare(x.share) }))
})
</script>

<template>
  <section v-if="top || report.skills.length">
    <template v-if="top">
      <h2 class="m-0 max-w-2xl break-words text-balance text-3xl font-medium leading-tight">
        {{ t(single ? 'year.projects.only' : 'year.projects.top', { project: top.name }) }}
      </h2>
      <template v-if="!single">
        <!-- 比例按全年算，前五之外的留成空槽 -->
        <div class="mt-8 h-12 flex gap-0.5 overflow-hidden rounded-lg bg-[var(--groove)]" aria-hidden="true">
          <span v-for="(p, i) in parts" :key="i" class="h-full shrink-0" :style="{ width: `calc(${p.share * 100}% - 2px)`, minWidth: '2px', background: p.color }" />
        </div>
        <ol class="m-0 mt-5 flex flex-wrap list-none gap-x-8 gap-y-3 p-0" :aria-label="t('year.projects.list')">
          <!-- 同名的两个目录是两个项目，名字当不了 key -->
          <li v-for="(p, i) in parts" :key="i" class="max-w-full min-w-0 flex items-baseline gap-2 text-sm">
            <span class="h-2.5 w-2.5 shrink-0 rounded-sm" :style="{ background: p.color }" aria-hidden="true" />
            <span class="min-w-0 truncate">{{ p.name }}</span>
            <span class="shrink-0 ink-soft num">{{ p.pct }}</span>
          </li>
          <li v-for="x in rest" :key="x.text" class="flex items-baseline gap-2 text-sm">
            <span class="h-2.5 w-2.5 shrink-0 rounded-sm bg-[var(--groove)]" aria-hidden="true" />
            <span class="ink-muted">{{ x.text }}</span>
            <span class="ink-soft num">{{ x.pct }}</span>
          </li>
        </ol>
      </template>
    </template>

    <div v-if="report.skills.length" :class="top && 'mt-12'">
      <component :is="top ? 'h3' : 'h2'" class="m-0 text-base font-medium">{{ t('year.projects.skills') }}</component>
      <ol class="m-0 mt-3 flex flex-wrap list-none gap-x-8 gap-y-2 p-0">
        <li v-for="s in report.skills" :key="s.name" class="max-w-full min-w-0 flex items-baseline gap-2 text-sm">
          <span class="min-w-0 truncate">{{ s.name }}</span>
          <span class="shrink-0 ink-soft num">{{ tn('year.projects.times', s.value) }}</span>
        </li>
      </ol>
    </div>
  </section>
</template>
