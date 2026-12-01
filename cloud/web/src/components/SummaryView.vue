<script setup lang="ts">
// 一份汇总画出来：合计的四个数、用量趋势、模型和 harness 的排行、一周的活跃时段。
// 概览页（本人看全部）和个人主页（按可见性裁剪过）用的是同一个：没有的面那一块就不画。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Summary } from '../lib/api'
import { compact, delta, duration, plain, usd } from '../lib/format'
import { series } from '../lib/summary'
import RankList from './RankList.vue'
import RhythmHeatmap from './RhythmHeatmap.vue'
import TrendChart from './TrendChart.vue'

const props = defineProps<{ summary: Summary }>()
const { t } = useI18n()

const metric = ref<'tokens' | 'cost'>('tokens')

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
</script>

<template>
  <div class="summary">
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

    <section v-if="trend" class="panel block">
      <div class="block__head">
        <h2 class="section-title">{{ trend.weekly ? t('stats.weekly') : t('stats.daily') }}</h2>
        <div class="segmented segmented--sm" role="radiogroup" :aria-label="t('stats.metric')">
          <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': metric === 'tokens' }" :aria-checked="metric === 'tokens'" @click="metric = 'tokens'">
            {{ t('stats.tokens') }}
          </button>
          <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': metric === 'cost' }" :aria-checked="metric === 'cost'" @click="metric = 'cost'">
            {{ t('stats.cost') }}
          </button>
        </div>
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
