<script setup lang="ts">
// 上下文事件：注入、压缩、修剪、换模型、换模式。种类 chip 带整场计数，也是过滤开关。
// 注入的形式（指令、目录更新、状态快照、通知……）按 dsh-context 的口径翻译，通知带上它的摘要；压缩带「T1 S3→4」的跨度。
import { vTooltip } from '@roku-ui/vue'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { CtxEvent, CtxEventKind, CtxFold, StepPos } from '../../lib/context'
import { fmtBig, fmtInt } from '../../lib/format'
import DashCard from '../dash/DashCard.vue'
import TimeStamp from '../TimeStamp.vue'

const props = defineProps<{
  fold: CtxFold
  /** 外面要求按某种事件过滤（概况卡的事件计数）；nonce 让同一种能再套一次 */
  eventKind?: { kind: CtxEventKind; nonce: number } | null
}>()
const emit = defineEmits<{ pick: [e: CtxEvent] }>()
const { t, te } = useI18n()

const KINDS: CtxEventKind[] = ['inject', 'compaction', 'prune', 'model', 'mode']
const ICON: Record<CtxEventKind, string> = {
  inject: 'i-jannchie-plus-circle',
  compaction: 'i-jannchie-scissors',
  prune: 'i-jannchie-minus-circle',
  model: 'i-jannchie-arrows-left-right',
  mode: 'i-jannchie-flag',
}

const picked = ref<CtxEventKind | null>(null)
const limit = ref(60)

watch(
  () => props.eventKind?.nonce,
  () => {
    if (!props.eventKind) return
    picked.value = props.eventKind.kind
    limit.value = 60
  },
  { immediate: true },
)

/** 注入形式：认得的翻译（dsh 的 instructions / catalog / snapshot / notice / relay / recall / context，和 skill），别的原样 */
function formLabel(form: string): string {
  const key = `ctx.events.forms.${form}`
  return te(key) ? t(key) : form
}

const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null)

/** dsh 通知注入的摘要（source.summary） */
function noticeSummary(e: CtxEvent): string | null {
  if (e.form !== 'notice') return null
  const data = obj(obj(e.node?.ev.ext)?.data)
  const src = obj(data?.source) ?? obj(obj(data?.message)?.source)
  const s = src?.summary
  return typeof s === 'string' && s.trim() ? s.trim() : null
}

/** 压缩 / 修剪的跨度：同一轮写「T1 S3→4」，跨轮写「T1 S5→T2 S1」 */
function spanText(e: CtxEvent): string | null {
  const sp = e.span
  if (!sp || (!sp.from && !sp.to)) return null
  const pos = (p: StepPos) => (p.turn != null ? `T${p.turn} S${p.step}` : `S${p.idx + 1}`)
  if (sp.from && sp.to) {
    if (sp.from.turn === sp.to.turn && sp.from.turn != null) return `T${sp.from.turn} S${sp.from.step}→${sp.to.step}`
    return `${pos(sp.from)}→${pos(sp.to)}`
  }
  return sp.from ? `${pos(sp.from)}→` : `→${pos(sp.to!)}`
}
function spanTitle(e: CtxEvent): string {
  const sp = e.span
  const n = (p: StepPos | null | undefined) => (p ? String(p.idx + 1) : '—')
  return t('ctx.events.spanTitle', { a: n(sp?.from), b: n(sp?.to) })
}

const counts = computed(() => {
  const out = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<CtxEventKind, number>
  for (const e of props.fold.events) out[e.kind]++
  return out
})
/** 最新的在上 */
const list = computed(() => props.fold.events.filter((e) => !picked.value || e.kind === picked.value).reverse())
</script>

<template>
  <DashCard icon="i-jannchie-history" :title="t('ctx.events.title')">
    <div class="flex flex-col gap-2">
      <div class="flex flex-wrap gap-1">
        <button
          v-for="k in KINDS.filter((x) => counts[x])"
          :key="k"
          type="button"
          class="segment border-0"
          :class="picked === k ? 'pill-selected' : 'surface ink-muted'"
          :aria-pressed="picked === k"
          @click="picked = picked === k ? null : k"
        >
          <i class="h-3.5 w-3.5" :class="ICON[k]" aria-hidden="true" />{{ t(`ctx.events.kinds.${k}`) }} <span class="num">{{ fmtInt(counts[k]) }}</span>
        </button>
      </div>
      <p v-if="!list.length" class="m-0 py-6 text-center text-xs ink-soft">{{ t('ctx.events.none') }}</p>
      <ul class="m-0 flex max-h-[32rem] flex-col gap-px overflow-y-auto p-0">
        <li v-for="e in list.slice(0, limit)" :key="`${e.kind}:${e.seq}`" class="list-none">
          <button
            type="button"
            class="w-full flex items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1 text-left text-xs surface-hover kbd-ring"
            @click="emit('pick', e)"
          >
            <i
              class="h-3.5 w-3.5 shrink-0"
              :class="[ICON[e.kind], e.kind === 'compaction' || e.kind === 'prune' ? 'ink-danger' : 'ink-soft']"
              aria-hidden="true"
            />
            <span class="min-w-0 flex-1 truncate" v-tooltip="noticeSummary(e) ?? undefined">
              <span class="ink-strong">{{ e.kind === 'inject' && e.name === e.form ? formLabel(e.name) : e.name }}</span>
              <span v-if="e.form && e.form !== e.name" class="ml-1.5 ink-soft">{{ e.kind === 'inject' ? formLabel(e.form) : e.form }}</span>
              <span v-if="noticeSummary(e)" class="ml-1.5 ink-muted">{{ noticeSummary(e) }}</span>
            </span>
            <span v-if="spanText(e)" class="shrink-0 ink-soft num" v-tooltip="spanTitle(e)">{{ spanText(e) }}</span>
            <span v-if="e.count" class="shrink-0 ink-soft num">{{ t('ctx.events.removed', { n: fmtInt(e.count) }) }}</span>
            <span v-if="e.preTokens" class="shrink-0 ink-soft num">{{ t('ctx.events.before', { n: fmtBig(e.preTokens) }) }}</span>
            <span v-if="e.tokens" class="w-14 shrink-0 text-right num" :class="e.kind === 'inject' ? '' : 'ink-success'">
              {{ e.kind === 'inject' ? `+${fmtBig(e.tokens)}` : `−${fmtBig(e.tokens)}` }}
            </span>
            <span class="w-10 shrink-0 text-right num ink-soft" v-tooltip="t('ctx.events.at', { n: e.step + 1 })">#{{ e.step + 1 }}</span>
            <TimeStamp v-if="e.ts" :ts="e.ts" class="w-16 shrink-0 text-right ink-soft" />
          </button>
        </li>
      </ul>
      <button
        v-if="list.length > limit"
        type="button"
        class="self-start rounded-md border-0 px-2 py-1 text-xs surface surface-hover kbd-ring"
        @click="limit += 100"
      >
        {{ t('ctx.events.more', { n: fmtInt(Math.min(100, list.length - limit)) }) }}
      </button>
    </div>
  </DashCard>
</template>
