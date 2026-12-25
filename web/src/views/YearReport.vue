<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { api } from '../api'
import AtomSpinner from '../components/AtomSpinner.vue'
import YearCalendar from '../components/year/YearCalendar.vue'
import YearClosing from '../components/year/YearClosing.vue'
import YearFacts from '../components/year/YearFacts.vue'
import YearHands from '../components/year/YearHands.vue'
import YearModels from '../components/year/YearModels.vue'
import YearOpening from '../components/year/YearOpening.vue'
import YearProjects from '../components/year/YearProjects.vue'
import YearRecords from '../components/year/YearRecords.vue'
import YearRhythm from '../components/year/YearRhythm.vue'
import YearScale from '../components/year/YearScale.vue'
import YearShare from '../components/year/YearShare.vue'
import { describe } from '../lib/errors'
import { ensurePricing, priceSummary } from '../lib/pricing'
import { bySession, loadSessions } from '../lib/sessions'
import { localDate } from '../lib/summaryModel'
import { usePageTitle } from '../lib/title'
import { buildYearReport, defaultYear, yearsOf } from '../lib/yearReport'
import type { YearReport } from '../lib/yearTypes'

const { t, d } = useI18n()
const route = useRoute()
const router = useRouter()

/** 一整年的汇总有十几 MB：算完报告就放掉，只留报告，也不做深层响应式 */
const report = shallowRef<YearReport | null>(null)
/** 有数据的年份，新的在前。第一次响应回来之前不知道 */
const years = shallowRef<number[] | null>(null)
const error = ref<string | null>(null)
const loading = ref(false)
const sharing = ref(false)

/** 还不知道有哪些年份时，先当今年和去年都有 */
const guess = [new Date().getFullYear(), new Date().getFullYear() - 1]

/** URL 里的年份；没写或写得不对是 null，按最近有数据的那年 */
const asked = computed(() => {
  const v = route.params.year
  return typeof v === 'string' && /^[1-9]\d{3}$/.test(v) ? Number(v) : null
})
/** 正在看（或正在加载）哪年 */
const year = computed(() => asked.value ?? defaultYear(years.value ?? guess, localDate(new Date())))

let ac = new AbortController()

async function load() {
  ac.abort()
  ac = new AbortController()
  const signal = ac.signal
  error.value = null
  loading.value = true
  try {
    const tz = -new Date().getTimezoneOffset()
    const fetchYear = (y: number) => api.summary({ tz, from: `${y}-01-01`, to: `${y}-12-31` }, signal)
    // 价格目录、会话列表和汇总一起拉，都要等。会话列表拉不到也能出报告，只是少「派出子 agent 最多」那一项
    const rest = Promise.all([ensurePricing(), loadSessions()])
    let y = year.value
    let raw = await fetchYear(y)
    if (signal.aborted) return
    const known = yearsOf(raw.available)
    // 猜错了（那年没有数据），或者 URL 里是没有数据的年份：换成最近的那年再拉
    if (known.length && !known.includes(y)) {
      y = defaultYear(known, localDate(new Date()))
      raw = await fetchYear(y)
    }
    await rest
    if (signal.aborted) return
    report.value = buildYearReport(priceSummary(raw), y, localDate(new Date()), bySession.value)
    years.value = known
    if (asked.value != null && asked.value !== y) void router.replace({ name: 'year' })
  } catch (e) {
    if (signal.aborted) return
    error.value = describe(e)
  } finally {
    if (!signal.aborted) loading.value = false
  }
}

// 手里已经是这一年的（上面自己改了 URL，或者没等加载完又切回来）就不重拉，只把正在进行的那次停掉
watch(
  year,
  (y) => {
    if (report.value?.year !== y) return void load()
    ac.abort()
    loading.value = false
    error.value = null
  },
  { immediate: true },
)
onUnmounted(() => ac.abort())

const title = computed(() => t('year.title', { year: year.value }))
usePageTitle(() => title.value)
const through = computed(() =>
  report.value?.ongoing ? t('year.through', { date: d(new Date(`${report.value.through}T00:00:00`), { month: 'long', day: 'numeric' }) }) : null,
)
/** 归档里什么都没有，和「这一年没有」分开说 */
const empty = computed(() => years.value?.length === 0)
const yearEmpty = computed(() => report.value != null && report.value.totals.turns === 0 && report.value.totals.tokens === 0)

/** 年轮上点一天：到概览里只看那天 */
const openDay = (date: string) => void router.push({ name: 'dashboard', query: { from: date, to: date } })
</script>

<template>
  <div class="mx-auto w-full max-w-1040px px-6 pb-20 max-sm:px-4">
    <header class="min-h-16 flex flex-wrap items-center gap-x-3 gap-y-2 py-4">
      <div class="min-w-0 flex flex-1 flex-wrap items-baseline gap-x-3 gap-y-1 max-md:pl-8">
        <h1 class="m-0 text-base font-medium num">{{ title }}</h1>
        <span v-if="through && !loading" class="text-xs ink-soft num">{{ through }}</span>
      </div>
      <AtomSpinner v-if="loading && report" class="h-4 w-4" />
      <nav v-if="years && years.length > 1" class="tabs__list" :aria-label="t('year.years')">
        <RouterLink
          v-for="y in years"
          :key="y"
          :to="{ name: 'year', params: { year: y } }"
          class="tabs__tab num"
          :aria-current="y === year ? 'page' : undefined"
          >{{ y }}</RouterLink
        >
      </nav>
    </header>

    <div v-if="error" role="alert" class="flex flex-col items-center gap-3 py-20 text-center text-sm">
      <span class="ink-danger">{{ t('common.loadFailed', { error }) }}</span>
      <button type="button" class="btn" @click="load()">{{ t('common.retry') }}</button>
    </div>

    <div v-else-if="!report" role="status" class="flex flex-col items-center gap-2 py-24 text-sm ink-soft">
      <AtomSpinner class="h-8 w-8" />
      {{ t('year.loading') }}
    </div>

    <i18n-t v-else-if="empty" keypath="dash.dashboard.empty" tag="div" class="py-24 text-center text-sm ink-soft" scope="global">
      <template #capture><code>harl capture</code></template>
    </i18n-t>

    <p v-else-if="yearEmpty" class="m-0 py-24 text-center text-sm ink-soft">{{ t('year.emptyYear', { year: report.year }) }}</p>

    <!-- 断点看这一栏的宽度（uno.config.ts 的 CONTAINER）。换年份时旧的先留着变淡，不闪空白 -->
    <div
      v-else
      class="@container transition-opacity motion-reduce:transition-none"
      :class="{ 'opacity-55 pointer-events-none': loading }"
      :aria-busy="loading"
    >
      <div class="flex flex-col gap-20 pt-6 @lg:gap-32">
        <YearOpening :report="report" @share="sharing = true" @day="openDay" />
        <YearScale :report="report" />
        <YearCalendar :report="report" />
        <YearRhythm :report="report" />
        <YearModels :report="report" />
        <YearHands :report="report" />
        <YearFacts :report="report" />
        <YearRecords :report="report" />
        <YearProjects :report="report" />
        <YearClosing :report="report" @share="sharing = true" />
      </div>
      <YearShare v-model:open="sharing" :report="report" />
    </div>
  </div>
</template>
