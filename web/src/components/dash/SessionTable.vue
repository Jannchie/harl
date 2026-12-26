<script setup lang="ts">
// 会话表：范围内的会话按费用 / 时长 / turns 等排，点一行打开会话。子 agent 是单独的会话，单独成行。
// 卡片外壳、搜索和筛选在 SessionList；这里只管表本身（列头排序、前 15 行可展开）
import { vTooltip } from '@roku-ui/vue'
import { toRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { fmtAgo, fmtBig, fmtInt, fmtMoneyExact, fmtMs, tn } from '../../lib/format'
import { providerDot, providerName } from '../../lib/providers'
import { useSort, useTopN } from '../../lib/sort'
import type { ListRow } from '../../lib/sessionRows'
import SortTh from './SortTh.vue'
import { sessionLink } from '../../lib/sessions'

const props = defineProps<{ rows: ListRow[] }>()
const router = useRouter()
const { t } = useI18n()

const rows = toRef(props, 'rows')

const { sort, sorted } = useSort(
  rows,
  {
    title: (r) => r.title ?? '',
    cost: (r) => r.cost,
    turns: (r) => r.s.turns,
    tokens: (r) => r.tokens,
    tools: (r) => r.s.tool_calls,
    wall: (r) => r.s.wall_ms,
    ctx: (r) => r.s.peak_ctx,
    last: (r) => (r.s.last_ts ? Date.parse(r.s.last_ts) : null),
  },
  'cost',
)
const { shown, showAll, more } = useTopN(sorted, 15)

function open(id: string) {
  router.push(sessionLink(id))
}

/** 行里的链接：普通点击走路由；带修饰键（新标签 / 新窗口）交给浏览器。上千行时比 RouterLink 轻 */
function onLink(e: MouseEvent, id: string) {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return
  e.preventDefault()
  open(id)
}

const td = 'py-1.5 pl-4 text-right num'
</script>

<template>
  <div>
    <div v-if="rows.length === 0" class="py-8 text-center text-sm ink-soft">{{ t('cards.common.noSessions') }}</div>
    <div v-else class="-mx-1 overflow-x-auto px-1">
      <table class="w-full table-fixed border-collapse text-sm">
        <thead>
          <tr class="whitespace-nowrap text-xs ink-soft">
            <SortTh :sort="sort" k="title" align="left">{{ t('common.metric.sessions') }}</SortTh>
            <SortTh :sort="sort" k="cost" class="w-24 pl-4">{{ t('common.metric.cost') }}</SortTh>
            <SortTh :sort="sort" k="turns" class="w-18 pl-4">turns</SortTh>
            <SortTh :sort="sort" k="tokens" class="w-20 pl-4 @max-md:hidden">tokens</SortTh>
            <SortTh :sort="sort" k="tools" class="w-22 pl-4 @max-lg:hidden">{{ t('common.metric.toolCalls') }}</SortTh>
            <SortTh :sort="sort" k="wall" class="w-22 pl-4">{{ t('common.metric.wall') }}</SortTh>
            <SortTh :sort="sort" k="ctx" class="w-22 pl-4 @max-xl:hidden" :title="t('cards.sessionTable.peakCtxHint')">{{ t('cards.sessionTable.peakCtx') }}</SortTh>
            <SortTh :sort="sort" k="last" class="w-22 pl-4 @max-sm:hidden">{{ t('cards.common.last') }}</SortTh>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in shown" :key="r.s.id" :class="{ 'cursor-pointer surface-hover': !r.s.imported }" @click="r.s.imported || open(r.s.id)">
            <td class="rounded-l-lg py-1.5 pl-1 pr-2">
              <div class="min-w-0 flex items-center gap-2">
                <span class="h-2 w-2 shrink-0 rounded-full" :class="providerDot(r.s.provider)" v-tooltip="providerName(r.s.provider)"></span>
                <span class="sr-only">{{ providerName(r.s.provider) }}</span>
                <i v-if="r.s.parent_session" class="i-jannchie-tree-view h-3.5 w-3.5 shrink-0 ink-soft" v-tooltip="t('dash.category.agent')" role="img" :aria-label="t('dash.category.agent')" />
                <span v-if="r.s.imported" class="min-w-0 truncate ink-soft">{{ t('cards.common.imported') }}</span>
                <!-- 整行可点是给鼠标的；键盘和读屏走这个链接（也能中键 / 新标签打开） -->
                <a
                  v-else
                  :href="router.resolve(sessionLink(r.s.id)).href"
                  class="min-w-0 truncate rounded kbd-ring"
                  :class="r.title ? 'ink-strong' : 'ink-soft'"
                  v-tooltip="r.s.title ?? r.title ?? undefined"
                  @click.stop="onLink($event, r.s.id)"
                >
                  {{ r.title ?? t('cards.common.untitled') }}
                </a>
                <span class="shrink-0 text-xs ink-soft @max-md:hidden" v-tooltip="r.project.path">{{ r.project.label }}</span>
              </div>
            </td>
            <td :class="[td, 'font-medium']">{{ fmtMoneyExact(r.cost) }}</td>
            <td :class="td">{{ fmtInt(r.s.turns) }}</td>
            <td :class="[td, '@max-md:hidden']" v-tooltip="fmtInt(r.tokens)">{{ fmtBig(r.tokens) }}</td>
            <td :class="[td, '@max-lg:hidden']">{{ fmtInt(r.s.tool_calls) }}</td>
            <td :class="td">{{ fmtMs(r.s.imported ? null : r.s.wall_ms) }}</td>
            <td
              :class="[td, '@max-xl:hidden']"
              v-tooltip="`${fmtInt(r.s.peak_ctx)} tokens${r.s.compactions ? `
${tn('cards.sessionTable.compactions', r.s.compactions)}` : ''}`"
            >
              {{ fmtBig(r.s.imported ? null : r.s.peak_ctx) }}<span v-if="r.s.compactions" class="ml-1 ink-soft" :aria-label="t('cards.sessionTable.compacted')">↻{{ r.s.compactions }}</span>
            </td>
            <td :class="[td, 'rounded-r-lg pr-1 ink-soft @max-sm:hidden']">{{ fmtAgo(r.s.last_ts) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="more" class="mt-3 text-xs ink-soft">
      <button type="button" class="rounded border-0 bg-transparent p-0 text-xs ink-soft kbd-ring hover:underline" @click="showAll = !showAll">
        {{ showAll ? t('common.collapse') : tn('cards.sessionTable.showAll', rows.length) }}
      </button>
    </div>
  </div>
</template>
