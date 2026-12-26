<script setup lang="ts">
import { RSegmented } from '@roku-ui/vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import type { Phrases } from '../../api'
import { sessionTitle } from '../../lib/agents'
import { fmtAgo } from '../../lib/format'
import { modelLabel } from '../../lib/pricing'
import { findSession, sessionLink } from '../../lib/sessions'
import DashCard from '../dash/DashCard.vue'

const props = defineProps<{ data: Phrases }>()
const { t } = useI18n()

const picked = ref<string | null>(null)
/** 选中的那个被移除了就回到第一个 */
const phrase = computed({
  get: () => (picked.value != null && props.data.phrases.includes(picked.value) ? picked.value : props.data.phrases[0]!),
  set: (v: string) => (picked.value = v),
})
const options = computed(() => props.data.phrases.map((p) => ({ value: p, label: p })))
const places = computed(() => props.data.recent[props.data.phrases.indexOf(phrase.value)] ?? [])
const titleOf = (id: string) => {
  const s = findSession(id)
  return s ? (sessionTitle(s) ?? s.session) : null
}
</script>

<template>
  <DashCard icon="i-jannchie-chat" :title="t('phrases.recent')">
    <template v-if="options.length > 1" #controls>
      <div class="max-w-full overflow-x-auto">
        <RSegmented v-model="phrase" size="sm" :label="t('phrases.which')" :options="options" />
      </div>
    </template>
    <p v-if="!places.length" class="m-0 py-6 text-center text-sm ink-soft">{{ t('phrases.none') }}</p>
    <ul v-else class="m-0 list-none p-0 -mx-2">
      <li v-for="p in places" :key="`${p.id}:${p.seq}`">
        <RouterLink :to="{ ...sessionLink(p.id), query: { at: String(p.seq) } }" class="surface-hover flex flex-col gap-0.5 rounded-lg px-2 py-1.5 kbd-ring">
          <span class="text-sm font-normal ink-muted">{{ p.snippet[0] }}<mark>{{ p.snippet[1] }}</mark>{{ p.snippet[2] }}</span>
          <span class="flex gap-3 text-xs ink-soft">
            <span class="shrink-0 num">{{ fmtAgo(p.ts) }}</span>
            <span class="shrink-0">{{ modelLabel(p.model) }}</span>
            <span class="min-w-0 truncate">{{ titleOf(p.id) }}</span>
          </span>
        </RouterLink>
      </li>
    </ul>
  </DashCard>
</template>

<style scoped>
mark {
  border-radius: 2px;
  background: var(--fill-active);
  color: var(--text);
  font-weight: 500;
}
</style>
