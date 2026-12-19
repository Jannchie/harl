<script setup lang="ts">
import { computed, inject, nextTick, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import type { Item, Turn } from '../lib/group'
import { clusterItems, turnAnchorOf } from '../lib/group'
import { fmtDuration, tn } from '../lib/format'
import { FOCUS_SEQ } from '../lib/search'
import { vTooltip } from '@roku-ui/vue'
import ItemView from './ItemView.vue'
import StepsCluster from './StepsCluster.vue'
import TimeStamp from './TimeStamp.vue'
import UsageChip from './UsageChip.vue'
import UserBubble from './UserBubble.vue'

const props = defineProps<{ turn: Turn }>()
const { t } = useI18n()
const route = useRoute()

/** 「在上下文视图里看」：切到上下文视图，选中这一轮的最后一次请求（ContextView 认 ctxTurn） */
const contextLink = computed(() => ({ query: { ...route.query, view: 'context', ctxTurn: props.turn.id }, hash: '' }))

const duration = computed(() => fmtDuration(props.turn.started?.ts ?? props.turn.firstTs, props.turn.completed?.ts ?? props.turn.lastTs))
const collapsed = ref(false)

/** step 只是分组用的，对话里不单独画：按顺序摊平成一列，连续的工具调用 / 思考再收成折叠组 */
const items = computed<Item[]>(() => props.turn.children.flatMap((c) => (c.type === 'step' ? c.step.items : [c.item])))
const clusters = computed(() => clusterItems(items.value))

/** 展开着的折叠组；默认全折 */
const openSteps = ref(new Set<string>())

/** 从搜索结果跳过来要看的那一条：在折叠组里就把组展开；它前面放一个 #at 给会话页滚过去 */
const focusSeq = inject(FOCUS_SEQ, ref(null))
const isFocus = (it: Item) => focusSeq.value != null && (it.ev.seq === focusSeq.value || it.result?.seq === focusSeq.value)
watch(
  // 没有要看的就不去算 clusters：折起来的轮次不用它
  () => (focusSeq.value == null ? null : clusters.value.find((c) => c.type === 'steps' && c.items.some(isFocus))),
  (c) => {
    if (c?.type !== 'steps') return
    collapsed.value = false
    openSteps.value = new Set(openSteps.value).add(c.key)
  },
  { immediate: true },
)

/** 收起时组头如果正钉在顶上（内容已经滚过去了），收完滚回组头，不然视口停在后面不相干的地方 */
async function toggleSteps(key: string) {
  const next = new Set(openSteps.value)
  const closing = next.has(key)
  const el = document.getElementById(`${props.turn.key}-${key}`)
  const pinned = closing && el != null && el.getBoundingClientRect().top <= 60
  if (closing) next.delete(key)
  else next.add(key)
  openSteps.value = next
  if (pinned) {
    await nextTick()
    el?.scrollIntoView({ block: 'start' })
  }
}
</script>

<template>
  <section :id="turnAnchorOf(turn.key)" class="scroll-mt-[var(--pin-top,0px)]">
    <!-- 轮次的分隔线：这一轮的时间、耗时、用量，点一下折起整轮；最右边跳到上下文视图 -->
    <div class="group/turn flex items-center gap-1">
      <button
        type="button"
        class="group min-w-0 flex-1 flex items-center gap-2 rounded-md py-3 text-left text-xs ink-soft kbd-ring"
        :aria-expanded="!collapsed"
        @click="collapsed = !collapsed"
      >
        <i class="h-3 w-3 shrink-0 opacity-60 group-hover:opacity-100" :class="collapsed ? 'i-jannchie-chevron-right' : 'i-jannchie-chevron-down'" />
        <span class="num ink-muted">#{{ turn.n ?? '?' }}</span>
        <TimeStamp :ts="turn.started?.ts ?? turn.firstTs" mode="full" />
        <span v-if="duration" class="num">{{ duration }}</span>
        <span class="num">{{ tn('common.metric.stepsN', turn.stepCount) }} · {{ tn('common.metric.toolCallsN', turn.toolCount) }}</span>
        <span v-if="turn.efforts.length" class="num" v-tooltip="t('common.metric.effort')">{{ turn.efforts.join(' → ') }}</span>
        <span v-for="sk in turn.skills" :key="sk" class="inline-flex items-center gap-1" v-tooltip="t('session.turnBlock.skillTitle', { skill: sk })">
          <i class="i-jannchie-wand h-3 w-3" aria-hidden="true" />{{ sk }}
        </span>
        <span v-if="turn.inferred" v-tooltip="t('session.turnBlock.inferredTitle')">{{ t('session.common.inferred') }}</span>
        <span v-if="!turn.completed" class="ink-warning" v-tooltip="t('session.turnBlock.unfinishedTitle')">{{ t('session.turnBlock.unfinished') }}</span>
        <span class="h-px min-w-4 flex-1 bg-line" />
        <UsageChip v-if="turn.usage" :usage="turn.usage" />
        <UsageChip v-else-if="turn.usageSum" :usage="turn.usageSum" summed />
      </button>
      <RouterLink
        :to="contextLink"
        class="icon-btn icon-btn--sm opacity-60 group-hover/turn:opacity-100 focus-visible:opacity-100"
        v-tooltip="t('session.turnBlock.openContext')"
        :aria-label="t('session.turnBlock.openContext')"
      >
        <i class="i-jannchie-layers h-3.5 w-3.5" aria-hidden="true" />
      </RouterLink>
    </div>

    <div v-if="!collapsed" class="flex flex-col gap-1 pb-2">
      <UserBubble v-if="turn.userText != null" :text="turn.userText" class="mb-2" />
      <template v-for="c in clusters" :key="c.type === 'steps' ? c.key : c.item.ev.seq">
        <template v-if="c.type === 'item'">
          <div v-if="isFocus(c.item)" id="at" class="hit-mark" />
          <ItemView :item="c.item" />
        </template>
        <div v-else class="flex flex-col gap-1">
          <!-- 展开时组头钉在顶上；组里展开的行钉在它下面一行（28px 是一行的高度） -->
          <div
            :id="`${turn.key}-${c.key}`"
            class="scroll-mt-[var(--pin-top,0px)]"
            :class="openSteps.has(c.key) ? 'row-pin' : undefined"
          >
            <StepsCluster :items="c.items" :expanded="openSteps.has(c.key)" @toggle="toggleSteps(c.key)" />
          </div>
          <div v-if="openSteps.has(c.key)" class="steps-body flex flex-col gap-1 border-l border-line pl-2 ml-2">
            <template v-for="it in c.items" :key="it.ev.seq">
              <div v-if="isFocus(it)" id="at" class="hit-mark" />
              <ItemView :item="it" />
            </template>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* 跳过来的那一条闪一下，眼睛找得到 */
.hit-mark {
  scroll-margin-top: calc(var(--pin-base, 0px) + 60px);
}
.hit-mark + :deep(*) {
  border-radius: 8px;
  animation: hit 2.5s ease-out;
}
@keyframes hit {
  from {
    background: var(--fill-active);
  }
}
.steps-body {
  --pin-top: calc(var(--pin-base, 0px) + 28px);
}
</style>
