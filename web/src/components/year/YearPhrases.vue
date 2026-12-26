<script setup lang="ts">
import { computed, onUnmounted, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { api, type CommonPhrases, type Speaker } from '../../api'
import { fmtInt, tn } from '../../lib/format'

// 常用短句：AI 和用户各一栏，最常用的那句放大。都是对话原文，可能带出在做的项目，所以不进分享图
const props = defineProps<{ year: number }>()
const { t } = useI18n()

const TOP = 8
const SPEAKERS: Speaker[] = ['ai', 'user']
const data = shallowRef<CommonPhrases[]>([])

let ac = new AbortController()
watch(
  () => props.year,
  async (y) => {
    ac.abort()
    ac = new AbortController()
    const signal = ac.signal
    data.value = []
    const days = { tz: -new Date().getTimezoneOffset(), from: `${y}-01-01`, to: `${y}-12-31` }
    try {
      const both = await Promise.all(SPEAKERS.map((w) => api.commonPhrases(w, days, signal)))
      if (!signal.aborted) data.value = both
    } catch {
      // 报告的其余部分不靠它：拉不到就少这一节
    }
  },
  { immediate: true },
)
onUnmounted(() => ac.abort())

const lists = computed(() =>
  data.value.map((d, i) => ({ who: SPEAKERS[i]!, lead: d.phrases[0], rest: d.phrases.slice(1, TOP) })).filter((l) => l.lead),
)
const pending = computed(() => data.value[0]?.pending ?? 0)
const linkOf = (who: Speaker, q: string) => ({ name: 'phrases', query: { ...(who === 'user' && { who }), q } })
</script>

<template>
  <section v-if="lists.length">
    <h2 class="m-0 text-2xl font-medium leading-tight">{{ t('phrases.common') }}</h2>
    <p v-if="pending" class="m-0 mt-3 text-sm ink-warning num">{{ tn('phrases.indexing', pending) }}</p>
    <div class="mt-8 grid gap-x-12 gap-y-12 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
      <div v-for="l in lists" :key="l.who">
        <h3 class="m-0 text-base font-normal ink-muted">{{ t(`phrases.${l.who}`) }}</h3>
        <p class="m-0 mt-2 break-words text-4xl font-medium leading-tight @lg:text-5xl">
          <RouterLink :to="linkOf(l.who, l.lead!.text)" class="rounded-lg text-inherit no-underline hover:underline kbd-ring">{{ l.lead!.text }}</RouterLink>
        </p>
        <p class="m-0 mt-2 text-sm ink-muted num">{{ tn('year.phrases.messages', l.lead!.messages) }}</p>
        <ol v-if="l.rest.length" class="m-0 mt-5 list-none p-0" start="2">
          <li v-for="p in l.rest" :key="p.text" class="flex items-baseline justify-between gap-4 py-1.5 text-sm">
            <RouterLink :to="linkOf(l.who, p.text)" class="min-w-0 truncate rounded text-inherit no-underline hover:underline kbd-ring">{{ p.text }}</RouterLink>
            <span class="shrink-0 ink-muted num">{{ fmtInt(p.messages) }}</span>
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>
