<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { api, type SummaryFilter } from '../api'
import { ensurePricing, modelLabel, priceSummary, type PricedSummary } from '../lib/pricing'
import { fmtDateTime, tn } from '../lib/format'
import { type DateRange, dayCount, isDateStr, isEmpty, isPreset, isRangeEmpty, localDate, presetLabel, presetRange, sameRange, spanOf, usageNote } from '../lib/summaryModel'
import { providerName } from '../lib/providers'
import { projectOfOption } from '../lib/project'
import { describe } from '../lib/errors'
import { loadSessions } from '../lib/sessions'
import RangePicker from '../components/dash/RangePicker.vue'
import KpiRow from '../components/dash/KpiRow.vue'
import CalendarHeat from '../components/dash/CalendarHeat.vue'
import DailyTrend from '../components/dash/DailyTrend.vue'
import CostShare from '../components/dash/CostShare.vue'
import TimeShare from '../components/dash/TimeShare.vue'
import WeekHourHeat from '../components/dash/WeekHourHeat.vue'
import CategoryBars from '../components/dash/CategoryBars.vue'
import ToolRank from '../components/dash/ToolRank.vue'
import ReviewCard from '../components/dash/ReviewCard.vue'
import TurnDurations from '../components/dash/TurnDurations.vue'
import CollabCard from '../components/dash/CollabCard.vue'
import ModelTable from '../components/dash/ModelTable.vue'
import EffortSkill from '../components/dash/EffortSkill.vue'
import ProjectTable from '../components/dash/ProjectTable.vue'
import SessionList from '../components/dash/SessionList.vue'
import CompositionCard from '../components/dash/CompositionCard.vue'
import SkillLoads from '../components/dash/SkillLoads.vue'
import ProgramRank from '../components/dash/ProgramRank.vue'
import { PICK_QUERY, type PickKind, type Picks } from '../lib/picks'
import { RMultiSelect, RSegmented, vTooltip } from '@roku-ui/vue'
import { filterLabels } from '../lib/filterLabels'
import DashCard from '../components/dash/DashCard.vue'
import AtomSpinner from '../components/AtomSpinner.vue'

const route = useRoute()
const router = useRouter()
const { t } = useI18n()

const summary = ref<PricedSummary | null>(null)
/**
 * 选了某一天（?day=）时，日历还要画整个基础范围：基础范围的汇总单独留一份。
 * key 是 selKey + 过滤，对不上就重新拉；没选日期时它就是 summary 本身
 */
const baseSummary = ref<{ key: string; s: PricedSummary } | null>(null)
const toolView = ref<'category' | 'tool'>('category')
const TOOL_VIEWS = computed(() => [
  { value: 'category' as const, label: t('dash.dashboard.byCategory') },
  { value: 'tool' as const, label: t('dash.dashboard.byTool') },
])
const error = ref<string | null>(null)
const loading = ref(false)
const elapsed = ref(0)
const loadedAt = ref<Date | null>(null)

/** 时间范围只认 URL query，刷新页面不丢：预设存名字（?range=month、?range=24h），自定义存本地日期（?from=&to=，两端都含）；都没有就是全部 */
const selKey = computed(() => {
  const q = route.query
  if (isPreset(q.range)) return q.range
  const from = isDateStr(q.from) ? q.from : ''
  const to = isDateStr(q.to) ? q.to : ''
  return from || to ? `${from}~${to}` : 'all'
})
/** 预设按这一刻落到日期上；每次加载都刷新，"最近 24 小时"才会往前走 */
const now = ref(new Date())
/** 日历上点选的一天（?day=）：整个仪表盘临时只看这天，基础范围（?range / ?from&to）留在 URL 里，取消后原样恢复 */
const day = computed(() => (isDateStr(route.query.day) ? route.query.day : null))
/** URL 里的基础范围（不算点选的那天） */
const baseRange = computed<DateRange>(() => {
  const k = selKey.value
  if (isPreset(k)) return presetRange(k, now.value)
  const [from, to] = k.split('~')
  return { from: from || null, to: to || null, since: null, preset: null }
})
/** 实际生效的范围：选了某天就是那一天 */
const range = computed<DateRange>(() => (day.value ? { from: day.value, to: day.value, since: null, preset: null } : baseRange.value))

function setRange(r: DateRange) {
  if (sameRange(r, range.value)) return
  const query = { ...route.query }
  delete query.range
  delete query.from
  delete query.to
  // 在选择器里换了范围，点选的那天就不算了
  delete query.day
  if (r.preset && r.preset !== 'all') query.range = r.preset
  else if (!r.preset) {
    if (r.from) query.from = r.from
    if (r.to) query.to = r.to
  }
  router.replace({ query })
}

/** 过滤也在 URL 里：?agent=claude-code,pfh&model=…&project=…（项目是路径，可能含逗号，所以每个一项） */
const csv = (v: unknown) => (typeof v === 'string' && v ? v.split(',').filter(Boolean) : [])
const list = (v: unknown) => (v == null ? [] : (Array.isArray(v) ? v : [v]).map((x) => (typeof x === 'string' ? x : '')))
const filter = computed<SummaryFilter>(() => ({
  providers: csv(route.query.agent),
  models: csv(route.query.model),
  projects: list(route.query.project),
}))
const filterKey = computed(() => JSON.stringify(filter.value))
const filtered = computed(() => filter.value.providers.length + filter.value.models.length + filter.value.projects.length > 0)

/** 日历点一天：选中 / 再点同一天取消 */
function pickDay(d: string) {
  const query = { ...route.query }
  if (day.value === d) delete query.day
  else query.day = d
  router.replace({ query })
}

/** 点选筛选（工具 / skill / 命令）：只筛会话列表，前端按 SessionRow 的同名表过滤 */
const picks = computed<Picks>(() => {
  const one = (k: PickKind) => {
    const v = route.query[PICK_QUERY[k]]
    return typeof v === 'string' && v ? v : null
  }
  return { tool: one('tool'), skill: one('skill'), program: one('program') }
})
function setPick(k: PickKind, v: string | null) {
  const query = { ...route.query }
  if (v == null) delete query[PICK_QUERY[k]]
  else query[PICK_QUERY[k]] = v
  router.replace({ query })
}
/** 排行里点一项：选中 / 再点同一项取消 */
const togglePick = (k: PickKind, v: string) => setPick(k, picks.value[k] === v ? null : v)

/** 点选筛选的药丸：日期、工具、skill、命令，各自可以去掉 */
const chips = computed(() => {
  const out: { key: string; label: string; clear: () => void }[] = []
  const d = day.value
  if (d) out.push({ key: 'day', label: t('dashMore.filter.day', { v: d }), clear: () => pickDay(d) })
  for (const k of ['tool', 'skill', 'program'] as const) {
    const v = picks.value[k]
    if (v) out.push({ key: k, label: t(`dashMore.filter.${k}`, { v }), clear: () => setPick(k, null) })
  }
  return out
})

function setFilter(key: 'agent' | 'model' | 'project', ids: string[]) {
  const query = { ...route.query }
  if (!ids.length) delete query[key]
  else query[key] = key === 'project' ? ids : ids.join(',')
  router.replace({ query })
}
const providerSel = computed({ get: () => filter.value.providers, set: (v: string[]) => setFilter('agent', v) })
const modelSel = computed({ get: () => filter.value.models, set: (v: string[]) => setFilter('model', v) })
const projectSel = computed({ get: () => filter.value.projects, set: (v: string[]) => setFilter('project', v) })
function clearFilter() {
  const query = { ...route.query }
  delete query.agent
  delete query.model
  delete query.project
  delete query.day
  for (const k of Object.values(PICK_QUERY)) delete query[k]
  router.replace({ query })
}

/** 选项来自上一次汇总；过滤掉的也留着，可以再选回来 */
const providerOptions = computed(() =>
  (summary.value?.options.providers ?? filter.value.providers).map((p) => ({ value: p, label: providerName(p) })),
)
const modelOptions = computed(() => (summary.value?.options.models ?? filter.value.models).map((m) => ({ value: m, label: modelLabel(m) })))
/** 项目选项按侧栏的分组键合并（同一个仓库、大小写不同的同一目录都算一个）；重名时显示完整地址或路径 */
const projectOptions = computed(() => {
  const byKey = new Map<string, ReturnType<typeof projectOfOption>>()
  for (const v of summary.value?.options.projects ?? []) {
    const p = projectOfOption(v)
    if (!byKey.has(p.key)) byKey.set(p.key, p)
  }
  // 选中的项目键本身就是规范化的值，还没拿到选项时也能显示
  for (const k of filter.value.projects) if (!byKey.has(k)) byKey.set(k, projectOfOption(k))
  const ps = [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label))
  const seen = new Map<string, number>()
  for (const p of ps) seen.set(p.label, (seen.get(p.label) ?? 0) + 1)
  return ps.map((p) => ({ value: p.key, label: (seen.get(p.label) ?? 0) > 1 ? p.path : p.label }))
})

/**
 * 新的加载开始时取消旧的。被取消的那次收尾时（ensurePricing 可能晚回来）不能再动 loading / summary，
 * 否则会把新请求的转圈关掉；计时器也是每次一个，取消时就停
 */
let ac = new AbortController()

/** 基础范围的缓存键：URL 里的范围 + 过滤（不含 ?day） */
const baseKey = computed(() => `${selKey.value}|${filterKey.value}`)

/** force：手动刷新时连基础范围也重拉 */
async function load(force = false) {
  ac.abort()
  ac = new AbortController()
  const signal = ac.signal
  error.value = null
  loading.value = true
  elapsed.value = 0
  const t0 = Date.now()
  const timer = setInterval(() => (elapsed.value = Math.floor((Date.now() - t0) / 1000)), 500)
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
  try {
    // 东为正，与后端约定一致
    const tz = -new Date().getTimezoneOffset()
    now.value = new Date()
    const r = range.value
    const b = baseRange.value
    const key = baseKey.value
    const picked = day.value != null
    // 选了某天：日历仍要基础范围的日桶，手里没有（或过滤、范围变了）就一起拉
    const needBase = picked && (force || baseSummary.value?.key !== key)
    // 取消选日回到基础范围：手里那份先顶上（不用等），同时照常重拉一次
    if (!picked && !force && baseSummary.value?.key === key) summary.value = baseSummary.value.s
    // 滚动窗口同时带 from 和精确起点 since，后端取两者中更晚的
    const [raw, rawBase] = await Promise.all([
      api.summary({ tz, from: r.from, to: r.to, since: r.since, filter: filter.value }, signal),
      needBase ? api.summary({ tz, from: b.from, to: b.to, since: b.since, filter: filter.value }, signal) : Promise.resolve(null),
    ])
    if (signal.aborted) return
    // 先用手里的目录（首次是内置快照）出图，不等 4 MB 的 models.dev；拉到了再重算一次
    const apply = () => {
      summary.value = priceSummary(raw)
      if (!picked) baseSummary.value = { key, s: summary.value }
      else if (rawBase) baseSummary.value = { key, s: priceSummary(rawBase) }
    }
    apply()
    loadedAt.value = new Date()
    await ensurePricing()
    if (signal.aborted) return
    apply()
  } catch (e) {
    if (signal.aborted) return
    error.value = describe(e)
  } finally {
    clearInterval(timer)
    if (!signal.aborted) loading.value = false
  }
}

onMounted(() => {
  void load()
  // 会话列表（侧栏也在用）：卡片靠它判断进行中、把子 agent 归到会话家族
  void loadSessions()
})
watch([selKey, filterKey, day], () => load())
onUnmounted(() => ac.abort())

const empty = computed(() => summary.value != null && isEmpty(summary.value))
const rangeEmpty = computed(() => summary.value != null && !empty.value && isRangeEmpty(summary.value))

/** available 转成本地日期，给选择器定边界 */
const bounds = computed(() => {
  const a = summary.value?.available
  return {
    min: a?.[0] ? localDate(new Date(a[0])) : null,
    max: a?.[1] ? localDate(new Date(a[1])) : null,
  }
})
/** 范围跨几天（单边时另一边用 available 补），和趋势图取的是同一段 */
/** 日历画的是基础范围：选了某天时用留着的那份，还没到就先用当前的 */
const calSummary = computed(() => (day.value && baseSummary.value?.key === baseKey.value ? baseSummary.value.s : summary.value))

const spanDays = computed(() => {
  const span = summary.value && spanOf(range.value, bounds.value, summary.value.daily)
  return span ? dayCount(...span) : 0
})
const isAll = computed(() => !range.value.from && !range.value.to)
const rangeName = computed(() => (range.value.preset ? presetLabel(range.value.preset) : null))
/** 顶栏显示的跨度：有范围显示范围（单边时另一边用 available 补），全部时显示 available */
const spanLabel = computed(() => {
  const s = summary.value
  const b = bounds.value
  if (isAll.value) return b.min && b.max ? `${b.min} → ${b.max}` : null
  const since = range.value.since
  const from = since ? fmtDateTime(since).slice(0, 16) : (range.value.from ?? b.min ?? '…')
  const to = since ? t('dash.dashboard.now') : (range.value.to ?? b.max ?? '…')
  const days = s?.daily.length ?? 0
  return `${from} → ${to}${s ? ` · ${tn('dash.common.activeDays', days)}` : ''}`
})
const tzLabel = computed(() => {
  const m = summary.value?.tz_offset_min ?? -new Date().getTimezoneOffset()
  const sign = m >= 0 ? '+' : '−'
  const a = Math.abs(m)
  return `UTC${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`
})
</script>

<template>
  <div class="mx-auto w-full max-w-1200px px-6 pb-16 max-sm:px-4">
    <header class="sticky top-0 z-10 page-ground flex flex-wrap items-center gap-x-3 gap-y-2 py-4">
      <!-- 手机上标题和按钮一行，日期跨度另起一行 -->
      <div class="min-w-0 flex flex-1 flex-wrap items-baseline gap-x-3 gap-y-1 max-sm:contents">
        <h1 class="m-0 whitespace-nowrap text-base font-medium max-sm:flex-1 max-md:pl-8">{{ t('common.nav.dashboard') }}</h1>
        <span v-if="spanLabel" class="text-xs ink-soft num max-sm:order-1">{{ rangeName ? `${rangeName} · ` : '' }}{{ spanLabel }}</span>
        <span class="text-xs ink-soft num max-sm:order-1" v-tooltip="t('dash.dashboard.tzTitle')">{{ tzLabel }}</span>
      </div>
      <RangePicker :model-value="range" :min="bounds.min" :max="bounds.max" :disabled="empty" @update:model-value="setRange" />
      <button
        type="button"
        class="icon-btn"
        :disabled="loading"
        v-tooltip="
          loading
            ? t('dash.dashboard.computing')
            : loadedAt
              ? t('dash.dashboard.refreshAt', { time: fmtDateTime(loadedAt.toISOString()) })
              : t('dash.dashboard.refresh')
        "
        :aria-label="loading ? t('dash.dashboard.computingAria') : t('dash.dashboard.refresh')"
        @click="load(true)"
      >
        <AtomSpinner v-if="loading" class="h-4 w-4" />
        <i v-else class="i-jannchie-refresh h-4 w-4" />
      </button>
      <div class="order-2 w-full flex flex-wrap items-center gap-2">
        <RMultiSelect v-model="providerSel" size="sm" v-bind="filterLabels('Agent', providerOptions.length)" :options="providerOptions" :disabled="!summary" />
        <RMultiSelect v-model="modelSel" size="sm" v-bind="filterLabels(t('common.metric.model'), modelOptions.length)" :options="modelOptions" :disabled="!summary" />
        <RMultiSelect v-model="projectSel" size="sm" v-bind="filterLabels(t('common.metric.project'), projectOptions.length)" :options="projectOptions" :disabled="!summary" />
        <!-- 点选出来的筛选：日期管整个仪表盘，工具 / skill / 命令只筛会话列表；几个同时选是 AND -->
        <span
          v-for="c in chips"
          :key="c.key"
          class="flex items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 text-xs pill-selected"
          v-tooltip="c.key === 'day' ? undefined : t('dashMore.filter.sessionsOnly')"
        >
          <span class="max-w-60 truncate">{{ c.label }}</span>
          <button
            type="button"
            class="h-5 w-5 flex items-center justify-center rounded-full border-0 bg-transparent p-0 text-inherit kbd-ring hover:bg-black/8 dark:hover:bg-white/10"
            v-tooltip="t('dashMore.filter.clear')"
            :aria-label="`${t('dashMore.filter.clear')}: ${c.label}`"
            @click="c.clear()"
          >
            <i class="i-jannchie-x h-3 w-3" />
          </button>
        </span>
        <button v-if="filtered || chips.length" type="button" class="rounded-full px-2.5 py-1 text-xs ink-soft surface-hover kbd-ring" @click="clearFilter">
          {{ t('dash.dashboard.clearFilter') }}
        </button>
        <span v-if="filter.models.length" class="text-xs ink-soft">{{ t('dash.dashboard.modelFilterNote') }}</span>
      </div>
    </header>

    <div v-if="error && !summary" role="alert" class="flex flex-col items-center gap-3 py-20 text-center text-sm">
      <span class="ink-danger">{{ t('common.loadFailed', { error }) }}</span>
      <i18n-t keypath="dash.dashboard.checkServe" tag="span" class="text-xs ink-soft" scope="global">
        <template #serve><code>harl serve</code></template>
        <template #api><code>/api/summary</code></template>
      </i18n-t>
      <button type="button" class="btn" @click="load()">{{ t('common.retry') }}</button>
    </div>
    <!-- 刷新失败但手里还有上一次的数据：留着，只在上面提示 -->
    <div v-else-if="error" role="alert" class="mb-3 flex items-center gap-2 rounded-xl danger-soft px-3 py-2 text-sm ink-danger">
      <i class="i-jannchie-alert-triangle h-4 w-4 shrink-0" />
      <span class="min-w-0 flex-1">{{
        t('dash.dashboard.refreshFailed', { error, time: loadedAt ? fmtDateTime(loadedAt.toISOString()) : t('dash.dashboard.lastTime') })
      }}</span>
      <button type="button" class="shrink-0 rounded-md border-0 bg-transparent px-2 py-0.5 text-xs surface-hover" @click="load()">
        {{ t('common.retry') }}
      </button>
    </div>

    <div v-if="!error && !summary" role="status" class="flex flex-col items-center gap-2 py-24 text-sm ink-soft">
      <AtomSpinner class="h-8 w-8" />
      <span
        >{{ t('dash.dashboard.loadingAll') }}<span v-if="elapsed > 0" class="num">{{ t('dash.dashboard.elapsed', { s: elapsed }) }}</span></span
      >
    </div>

    <i18n-t v-else-if="empty" keypath="dash.dashboard.empty" tag="div" class="py-24 text-center text-sm ink-soft" scope="global">
      <template #capture><code>harl capture</code></template>
    </i18n-t>

    <div v-else-if="rangeEmpty" class="flex flex-col items-center gap-2 py-24 text-sm ink-soft transition-opacity" :class="{ 'opacity-55': loading }">
      <template v-if="filtered">
        <span>{{ isAll ? t('dash.dashboard.noTurnsFilter') : t('dash.dashboard.noTurnsFilterRange') }}</span>
        <button type="button" class="btn mt-2" @click="clearFilter">{{ t('dash.dashboard.clearFilter') }}</button>
      </template>
      <template v-else>
        <i18n-t keypath="dash.dashboard.noTurnsRange" tag="span" scope="global">
          <template #range><span class="num">{{ range.from ?? '…' }} → {{ range.to ?? '…' }}</span></template>
        </i18n-t>
        <i18n-t keypath="dash.dashboard.dataSpan" tag="span" class="text-xs" scope="global">
          <template #span><span class="num">{{ bounds.min }} → {{ bounds.max }}</span></template>
        </i18n-t>
        <button type="button" class="btn mt-2" @click="setRange(presetRange('all'))">
          {{ t('dash.dashboard.viewAll') }}
        </button>
      </template>
    </div>

    <!-- 卡片里的断点看这一栏的宽度（uno.config.ts 的 CONTAINER） -->
    <div v-else-if="summary" class="@container flex flex-col gap-3 transition-opacity" :class="{ 'opacity-55 pointer-events-none': loading }">
      <KpiRow :totals="summary.totals" :user-wait-ms="summary.by_category.user?.ms" :pricing="summary.pricing" :usage-note="usageNote(summary.by_provider)" :tools-untimed="summary.totals.tool_calls > 0 && Object.values(summary.by_category).every((c) => c.calls <= (c.untimed ?? 0))" />

      <CalendarHeat
        :daily="(calSummary ?? summary).daily"
        :sessions="(calSummary ?? summary).sessions"
        :range="baseRange"
        :bounds="bounds"
        :selected="day"
        @pick="pickDay"
      />
      <DailyTrend :daily="summary.daily" :hourly="summary.hourly" :by-model="summary.by_model" :range="range" :bounds="bounds" />

      <!-- 高度不一的卡片不并排：每块占满一行，宽度交给卡片内部分列 -->
      <CompositionCard v-if="summary.composition" :mix="summary.composition" />
      <CostShare :by-provider="summary.by_provider" :by-model="summary.by_model" :total-cost="summary.totals.cost_usd" />
      <TimeShare :totals="summary.totals" :by-model="summary.by_model" :by-category="summary.by_category" :by-tool="summary.by_tool" />
      <!-- 不满一周时每个星期几最多一天，这张图就只是换了排法的分时图 -->
      <WeekHourHeat v-if="spanDays >= 7" :hourly="summary.hourly" />
      <TurnDurations :d="summary.turn_durations" />
      <CollabCard
        v-if="summary.totals.signals.steers + summary.totals.signals.interrupts + summary.totals.signals.compactions"
        :signals="summary.totals.signals"
        :turns="summary.totals.turns"
      />

      <!-- 类别和单个工具是同一件事的两种粒度，放一块里切换 -->
      <DashCard
        icon="i-jannchie-toolbox"
        :title="t('common.metric.tools')"
        :title-hint="toolView === 'category' ? t('dash.dashboard.toolsHint') : undefined"
        :caption="
          toolView === 'tool'
            ? tn('dash.dashboard.toolCount', Object.keys(summary.by_tool).length)
            : undefined
        "
      >
        <template #controls>
          <RSegmented size="sm" v-model="toolView" :label="t('dash.dashboard.toolView')" :options="TOOL_VIEWS" />
        </template>
        <CategoryBars v-if="toolView === 'category'" :by-category="summary.by_category" />
        <ToolRank v-else :by-tool="summary.by_tool" :selected="picks.tool" @pick="(n) => togglePick('tool', n)" />
      </DashCard>
      <SkillLoads v-if="Object.keys(summary.skills ?? {}).length" :skills="summary.skills" :selected="picks.skill" @pick="(n) => togglePick('skill', n)" />
      <ProgramRank
        v-if="Object.keys(summary.programs ?? {}).length"
        :programs="summary.programs"
        :selected="picks.program"
        @pick="(n) => togglePick('program', n)"
      />

      <ReviewCard v-if="summary.totals.review.reviews" :review="summary.totals.review" :tool-calls="summary.totals.tool_calls" />

      <ModelTable :by-model="summary.by_model" :total-cost="summary.totals.cost_usd" />
      <EffortSkill
        v-if="Object.keys(summary.by_effort).length || Object.keys(summary.by_skill).length"
        :by-effort="summary.by_effort"
        :by-skill="summary.by_skill"
        :total-steps="summary.totals.steps"
        :total-cost="summary.totals.cost_usd"
        :daily="summary.daily"
        :range="range"
        :bounds="bounds"
      />
      <ProjectTable :sessions="summary.sessions" @pick="(k) => setFilter('project', [k])" />
      <SessionList :sessions="summary.sessions" :picks="picks" />
    </div>
  </div>
</template>
