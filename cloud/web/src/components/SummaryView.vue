<script setup lang="ts">
// 一份汇总画出来：合计的四个数、用量趋势、模型和 harness 的排行、一周的活跃时段。
// 概览页（本人看全部）和个人主页（按可见性裁剪过）用的是同一个：没有的面那一块就不画。
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RSegmented } from '@roku-ui/vue'
import { locale } from '../i18n'
import type { Summary } from '../lib/api'
import { compact, delta, duration, plain, usd } from '../lib/format'
import { series } from '../lib/summary'
import RankList from './RankList.vue'
import RhythmHeatmap from './RhythmHeatmap.vue'
import TrendChart from './TrendChart.vue'

const props = defineProps<{ summary: Summary }>()
const { t } = useI18n()

const metric = ref<'tokens' | 'cost'>('tokens')
const metrics = computed(() => [
  { value: 'tokens' as const, label: t('stats.tokens') },
  { value: 'cost' as const, label: t('stats.cost') },
])

interface Figure {
  key: string
  label: string
  value: string
  unit?: string
  /** 较上一期 */
  change: string | null
  note?: string
}

const figures = computed<Figure[]>(() => {
  const s = props.summary.totals
  if (!s) return []
  const prev = s.previous
  const time = duration(s.wall_ms)
  return [
    { key: 'tokens', label: t('stats.tokens'), value: compact(s.total_tokens), change: prev && delta(s.total_tokens, prev.total_tokens) },
    {
      key: 'cost',
      label: t('stats.cost'),
      value: usd(s.cost_usd),
      change: prev && delta(s.cost_usd, prev.cost_usd),
      // 有模型没有价格时，这个数是偏小的：说出来差多少
      note: s.unpriced_tokens > 0 ? t('stats.unpriced', { n: compact(s.unpriced_tokens) }) : undefined,
    },
    { key: 'sessions', label: t('stats.sessions'), value: plain(s.sessions), change: prev && delta(s.sessions, prev.sessions) },
    { key: 'time', label: t('stats.time'), value: time.value, unit: time.unit, change: prev && delta(s.wall_ms, prev.wall_ms) },
  ]
})

const trend = computed(() => (props.summary.activity ? series(props.summary) : null))
const models = computed(() =>
  props.summary.models?.map((m) => ({ name: m.label, value: m.total_tokens, text: compact(m.total_tokens), note: m.unpriced ? undefined : usd(m.cost_usd) })),
)
const providers = computed(() => props.summary.providers?.map((p) => ({ name: p.provider, value: p.total_tokens, text: compact(p.total_tokens), note: t('stats.sessionCount', { n: plain(p.sessions) }) })))

// ---- 趋势图的高度：这一页别的内容占完之后剩多少就给多少 ----
// 其余各块的高度跟着语言、数据变（一行说明折成两行就多十几像素），写死一个数总有哪种情况多出几像素要滚。
// 所以量出来：先把图放到最高，看整页比窗口多出多少，再从图上减掉。减到比最矮还矮就是这一屏本来放不下，
// 那就不压了，用图自己默认的高，让页面滚。
const root = ref<HTMLElement | null>(null)
const trendBlock = ref<HTMLElement | null>(null)
/** 图最高、最矮多少（rem） */
const TREND_MAX = 18
const TREND_MIN = 10
/** 页面在里面滚的那个元素（App.vue 里带 data-scroll-root 的面板） */
let scroller: HTMLElement | null = null

function fit() {
  const el = root.value
  if (!el || !scroller || !trendBlock.value) return
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
  const over = () => scroller!.scrollHeight - scroller!.clientHeight
  el.style.setProperty('--trend-h', `${TREND_MAX * rem}px`)
  let height = TREND_MAX * rem - over()
  if (height >= TREND_MIN * rem) {
    el.style.setProperty('--trend-h', `${height}px`)
    // 各块的高度有小数，凑整之后可能还差一像素
    if (over() > 0) el.style.setProperty('--trend-h', `${--height}px`)
  }
  if (height < TREND_MIN * rem) el.style.removeProperty('--trend-h')
}

// 只看窗口和别的几块：图所在的那块是这里自己改高的，看它就成了自己触发自己
const resized = new ResizeObserver(fit)
function observe() {
  resized.disconnect()
  if (!root.value || !scroller) return
  resized.observe(scroller)
  for (const child of root.value.children) if (child !== trendBlock.value) resized.observe(child)
}

onMounted(() => {
  scroller = root.value?.closest<HTMLElement>('[data-scroll-root]') ?? null
  observe()
  fit()
  void document.fonts.ready.then(fit)
})
// 换了数据，有哪几块可能跟着变；换了语言，页头也可能变高
watch(
  [() => props.summary, locale],
  () => {
    observe()
    fit()
  },
  { flush: 'post' },
)
onBeforeUnmount(() => resized.disconnect())
</script>

<template>
  <div ref="root" class="summary">
    <dl v-if="figures.length" class="figures">
      <div v-for="f in figures" :key="f.key" class="panel figure">
        <dt class="figure__label">{{ f.label }}</dt>
        <dd class="figure__value">
          {{ f.value }}<span v-if="f.unit" class="figure__unit">{{ f.unit }}</span>
        </dd>
        <dd v-if="f.change" class="figure__note">{{ t('stats.vsPrevious', { delta: f.change }) }}</dd>
        <dd v-if="f.note" class="figure__note">{{ f.note }}</dd>
      </div>
    </dl>

    <section v-if="trend" ref="trendBlock" class="panel block">
      <div class="block__head">
        <h2 class="section-title">{{ trend.weekly ? t('stats.weekly') : t('stats.daily') }}</h2>
        <RSegmented v-model="metric" size="sm" :options="metrics" :label="t('stats.metric')" />
      </div>
      <TrendChart :points="trend.points" :weekly="trend.weekly" :metric="metric" />
    </section>

    <div v-if="models || providers" class="columns">
      <section v-if="models" class="panel block">
        <div class="block__head">
          <h2 class="section-title">{{ t('stats.models') }}</h2>
        </div>
        <RankList :items="models" :other="compact" />
      </section>
      <section v-if="providers" class="panel block">
        <div class="block__head">
          <h2 class="section-title">{{ t('stats.providers') }}</h2>
        </div>
        <RankList :items="providers" :other="compact" />
      </section>
    </div>

    <section v-if="summary.activity" class="panel block">
      <div class="block__head">
        <h2 class="section-title">{{ t('stats.rhythm') }}</h2>
      </div>
      <RhythmHeatmap :cells="summary.activity.heatmap" />
    </section>
  </div>
</template>

<style scoped>
/* 各块按面板的宽度自己排：侧栏占掉一部分宽度，所以看容器不看窗口 */
.summary {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  container-type: inline-size;
}

.figures {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.5rem;
  margin: 0;
}

@container (min-width: 40rem) {
  .figures {
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 0.75rem;
  }
}

/* 合计：小标签在上，数字在下，一个一张卡 */
.figure {
  display: grid;
  align-content: start;
  gap: 0.25rem;
  min-width: 0;
  padding: 0.75rem 0.875rem 0.875rem;
}

.figure__label {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--text-3);
}

.figure__value {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 0.3125rem;
  margin: 0;
  font-size: 1.375rem;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  letter-spacing: -0.015em;
  color: var(--text);
}

.figure__unit {
  font-size: 0.8125rem;
  font-weight: 400;
  letter-spacing: 0;
  color: var(--text-3);
}

.figure__note {
  margin: 0;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
  color: var(--text-3);
}

.block {
  display: grid;
  /* 并排的两块等高时，矮的那块多出来的高度留在底下：不然各行被拉开，标题就比旁边那块低 */
  align-content: start;
  gap: 0.875rem;
  min-width: 0;
  padding: 0.875rem 1rem 1rem;
}

.block__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.25rem 1rem;
  min-height: 1.5rem;
}

.columns {
  display: grid;
  gap: 0.75rem;
}

/* 并排：两块各占一半；只有一块可见时它占满，不在旁边留半行空白 */
@container (min-width: 44rem) {
  .columns {
    grid-auto-flow: column;
    grid-auto-columns: minmax(0, 1fr);
  }
}
</style>
