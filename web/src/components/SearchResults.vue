<script setup lang="ts">
// 侧栏的搜索结果：按相关程度排的一列会话，每个带命中处的片段；点进去停在命中的那一条
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import type { SearchHit, SessionInfo } from '../api'
import { sessionTitle } from '../lib/agents'
import { fmtAgo, fmtDateTime, fmtInt, tn } from '../lib/format'
import { projectOf } from '../lib/project'
import { providerDot, providerName } from '../lib/providers'
import { useSearch } from '../lib/search'
import { bySession } from '../lib/sessions'
import AtomSpinner from './AtomSpinner.vue'

const props = defineProps<{ query: string; providers: string[]; activeId: string | null }>()
const { t } = useI18n()

const PAGE = 30
const limit = ref(PAGE)
watch(
  () => [props.query, props.providers],
  () => (limit.value = PAGE),
)
const { result, error, loading } = useSearch(() => ({ q: props.query, providers: props.providers, limit: limit.value }))

/** 会话列表是之前拉的，可能还没有刚冒出来的会话：没有就略过 */
const rows = computed(() =>
  (result.value?.hits ?? []).flatMap((hit) => {
    const s = bySession.value.get(hit.session)
    return s ? [{ hit, s }] : []
  }),
)
const more = computed(() => (result.value ? result.value.total - result.value.hits.length : 0))

const to = (hit: SearchHit, s: SessionInfo) => ({
  name: 'session',
  params: { id: s.id },
  query: hit.seq == null ? {} : { at: String(hit.seq) },
})
const tip = (s: SessionInfo) =>
  `${sessionTitle(s) ?? s.session}\n${projectOf(s).path ?? ''}\n${providerName(s.provider)} · ${fmtDateTime(s.mtime)}`
</script>

<template>
  <div class="flex flex-col gap-px" :aria-busy="loading">
    <p v-if="error" class="px-2 py-4 text-xs ink-danger">{{ t('common.sidebar.searchFailed', { error }) }}</p>
    <p v-else-if="!result" class="flex items-center gap-2 px-2 py-4 text-xs ink-soft">
      <AtomSpinner class="h-3.5 w-3.5" /> {{ t('common.sidebar.searching') }}
    </p>
    <template v-else>
      <p class="m-0 px-2 pb-1 text-xs ink-soft num" role="status">
        {{ result.total ? tn('common.sidebar.matched', result.total) : t('common.sidebar.noMatch') }}
      </p>
      <p v-if="result.pending" class="m-0 px-2 pb-1 text-xs ink-warning num">{{ tn('common.sidebar.indexing', result.pending) }}</p>
      <RouterLink
        v-for="{ hit, s } in rows"
        :key="hit.id"
        :to="to(hit, s)"
        class="flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-left kbd-ring transition-colors duration-150"
        :class="s.id === activeId ? 'row-selected' : 'rail-item-idle'"
        :title="tip(s)"
      >
        <span class="flex items-center gap-2 text-[13px]">
          <i v-if="s.parent_session" class="i-jannchie-robot h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden="true" />
          <span v-else class="h-1.5 w-1.5 shrink-0 rounded-full" :class="providerDot(s.provider)" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate ink-strong">{{ sessionTitle(s) ?? s.session }}</span>
          <span class="shrink-0 text-xs ink-soft num">{{ fmtAgo(s.mtime) }}</span>
        </span>
        <span class="truncate text-xs ink-soft">{{ projectOf(s).label }}</span>
        <!-- 命中在标题里时片段就是标题，不重复 -->
        <span v-if="hit.field !== 'title' && hit.snippet.length" class="snippet text-xs font-normal ink-soft">
          <template v-for="(part, i) in hit.snippet" :key="i"><mark v-if="i % 2">{{ part }}</mark><template v-else>{{ part }}</template></template>
        </span>
      </RouterLink>
      <button v-if="more > 0" type="button" class="rail-more" :disabled="loading" @click="limit += PAGE">
        {{ t('common.sidebar.showMore', { n: fmtInt(Math.min(more, PAGE)) }) }}
      </button>
    </template>
  </div>
</template>

<style scoped>
.snippet {
  display: -webkit-box;
  overflow: hidden;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
}
.snippet mark {
  border-radius: 2px;
  background: var(--fill-active);
  color: var(--text);
}
</style>
