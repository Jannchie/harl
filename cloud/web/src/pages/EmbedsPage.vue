<script setup lang="ts">
// 徽章与卡片的制作页：挑内容、范围和样式，看预览，抄走嵌入用的代码。
// 预览用的就是那个公开地址，不带登录状态——这里看到什么，别人就看到什么。
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RSegmented, RSelect } from '@roku-ui/vue'
import type { HeatScale } from 'harl-ui/heat-scale'
import { scheme } from '../lib/scheme'
import CopyField from '../components/CopyField.vue'
import { locale } from '../i18n'
import { me, resetReadKey } from '../lib/account'
import type { Level } from '../lib/api'
import { errorText, LEVELS } from '../lib/api'
import type { BadgeStyle, CardKind, Chart, Metric, Mode } from '../lib/embed'
import { BADGE_STYLES, badgeUrl, CARD_FACET, CARD_RANGE, CARDS, CHART_DEFAULT, cardUrl, HAS_MODE, html, markdown, METRIC_FACET, METRICS } from '../lib/embed'
import { PRESETS, TZ } from '../lib/summary'

const { t } = useI18n()

const kind = ref<'badge' | 'card'>('card')
// 空：整个账号
const project = ref('')
const metric = ref<Metric>('tokens')
const card = ref<CardKind>('tokens')
// 空：用这种内容默认的范围
const range = ref('')
const style = ref<BadgeStyle>('flat')
// 一开始跟着界面现在的配色，之后以这里选的为准
const theme = ref<'dark' | 'light'>(scheme.value)
// 换一种卡片时回到它默认的图
const chart = ref<Chart>('line')
watch(card, (c) => (chart.value = CHART_DEFAULT[c] ?? 'line'), { immediate: true })
const mode = ref<Mode>('daily')
const scale = ref<HeatScale>('quantile')
const lang = ref<string>(locale.value)
const error = ref('')
// 没画出来的那个地址：徽章是别的服务画的，它够不着这里（本地开发）或者挂了的时候，给一句话而不是一个破图标
const failed = ref('')

const rangeLabels: Record<string, string> = { '7d': 'range.d7', '30d': 'range.d30', '90d': 'range.d90', '365d': 'range.d365', all: 'range.all' }
const defaultRange = computed(() => (kind.value === 'card' ? CARD_RANGE[card.value] : '30d'))
const kindOptions = computed(() => [
  { value: 'card' as const, label: t('embeds.card') },
  { value: 'badge' as const, label: t('embeds.badge') },
])
const themeOptions = computed(() => [
  { value: 'dark' as const, label: t('embeds.dark') },
  { value: 'light' as const, label: t('embeds.light') },
])
const chartOptions = computed(() => [
  { value: 'line' as const, label: t('embeds.line') },
  { value: 'bar' as const, label: t('embeds.bar') },
])
const modeOptions = computed(() => [
  { value: 'daily' as const, label: t('embeds.daily') },
  { value: 'cumulative' as const, label: t('embeds.cumulative') },
])
const scaleOptions = computed(() => [
  { value: 'quantile' as const, label: t('embeds.quantile') },
  { value: 'value' as const, label: t('embeds.value') },
])
const projectOptions = computed(() => [{ value: '', label: t('projects.all') }, ...projects.value.map((p) => ({ value: p.name, label: p.name }))])
const metricOptions = computed(() => METRICS.map((m) => ({ value: m, label: t(`embeds.metrics.${m}`) })))
const cardOptions = computed(() => CARDS.map((c) => ({ value: c, label: t(`embeds.cards.${c}`) })))
// 这种内容默认的那个范围记成空值：地址里不写它
const rangeOptions = computed(() => PRESETS.map((p) => ({ value: p === defaultRange.value ? '' : p, label: t(rangeLabels[p]!) })))
const styleOptions = BADGE_STYLES.map((s) => ({ value: s, label: s }))
const langOptions = [
  { value: 'en', label: 'English' },
  { value: 'zh-CN', label: '简体中文' },
  { value: 'ja', label: '日本語' },
]
const facet = computed(() => (kind.value === 'badge' ? METRIC_FACET[metric.value] : CARD_FACET[card.value]))
const projects = computed(() => me.value?.projects ?? [])
// 只看一个项目时，合计用这个项目自己的级别；别的面取账号上的设置和项目级别里更严的那个（和服务端同一条规则）
const projectLevel = computed<Level | null>(() => (project.value ? (projects.value.find((p) => p.name === project.value)?.level ?? 'private') : null))
const byProject = computed(() => {
  const [own, account] = [projectLevel.value, me.value!.visibility[facet.value]]
  return own !== null && (facet.value === 'totals' || LEVELS.indexOf(account) > LEVELS.indexOf(own))
})
const level = computed<Level>(() => (byProject.value ? projectLevel.value! : me.value!.visibility[facet.value]))
// 提示里说的是谁的级别：项目的，还是账号上那个面的
const subject = computed(() => (byProject.value ? project.value : t(`facets.${facet.value}`)))
const effectiveRange = computed(() => range.value || defaultRange.value)
const key = computed(() => (level.value === 'link' ? me.value!.read_key : null))

const url = computed(() => {
  const o = { username: me.value!.user.username, project: project.value || null, range: effectiveRange.value, key: key.value, style: style.value, theme: theme.value, chart: chart.value, mode: mode.value, scale: scale.value, lang: lang.value, tz: TZ }
  return kind.value === 'badge' ? badgeUrl(metric.value, o) : cardUrl(card.value, o)
})
// 替代文字跟着图里的语言走，不跟着页面的语言
const alt = computed(() => (kind.value === 'badge' ? t(`embeds.badgeLabels.${metric.value}`, {}, { locale: lang.value }) : `harl ${card.value}`))
const link = computed(() => `${location.origin}/u/${me.value!.user.username}${project.value ? `?project=${project.value}` : ''}`)

async function makeKey() {
  error.value = ''
  try {
    await resetReadKey()
  } catch (e) {
    error.value = errorText(e)
  }
}
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.embeds') }}</h1>
      </div>
    </header>

    <div class="page-body embeds">
      <section class="panel embeds__form">
        <div class="field">
          <span class="field__label">{{ t('embeds.kind') }}</span>
          <RSegmented v-model="kind" wide :options="kindOptions" :label="t('embeds.kind')" />
        </div>

        <div v-if="projects.length" class="field">
          <span class="field__label">{{ t('projects.label') }}</span>
          <RSelect v-model="project" wide :options="projectOptions" :label="t('projects.label')" />
        </div>

        <div class="field">
          <span class="field__label">{{ t('embeds.content') }}</span>
          <RSelect v-if="kind === 'badge'" v-model="metric" wide :options="metricOptions" :label="t('embeds.content')" />
          <RSelect v-else v-model="card" wide :options="cardOptions" :label="t('embeds.content')" />
        </div>

        <div class="field">
          <span class="field__label">{{ t('range.label') }}</span>
          <RSelect v-model="range" wide :options="rangeOptions" :label="t('range.label')" />
        </div>

        <div v-if="kind === 'badge'" class="field">
          <span class="field__label">{{ t('embeds.style') }}</span>
          <RSelect v-model="style" wide :options="styleOptions" :label="t('embeds.style')" />
        </div>
        <div v-else class="field">
          <span class="field__label">{{ t('embeds.theme') }}</span>
          <RSegmented v-model="theme" wide :options="themeOptions" :label="t('embeds.theme')" />
        </div>
        <div v-if="kind === 'card' && CHART_DEFAULT[card]" class="field">
          <span class="field__label">{{ t('embeds.chart') }}</span>
          <RSegmented v-model="chart" wide :options="chartOptions" :label="t('embeds.chart')" />
        </div>
        <div v-if="kind === 'card' && HAS_MODE.includes(card)" class="field">
          <span class="field__label">{{ t('embeds.values') }}</span>
          <RSegmented v-model="mode" wide :options="modeOptions" :label="t('embeds.values')" />
        </div>
        <div v-if="kind === 'card' && card === 'heatmap'" class="field">
          <span class="field__label">{{ t('embeds.scale') }}</span>
          <RSegmented v-model="scale" wide :options="scaleOptions" :label="t('embeds.scale')" />
        </div>
        <div class="field">
          <span class="field__label">{{ t('nav.language') }}</span>
          <RSelect v-model="lang" wide :options="langOptions" :label="t('nav.language')" />
        </div>
      </section>

      <div class="embeds__out">
        <!-- 这个面的可见性决定别人看到什么：私有的给出去就是一张 private -->
        <p v-if="level !== 'public'" class="embeds__note" role="status">
          <span :class="level === 'private' ? 'i-jannchie-lock' : 'i-jannchie-link'" aria-hidden="true" />
          <span class="flex-1">
            {{ t(level === 'private' ? 'embeds.isPrivate' : key ? 'embeds.isLink' : 'embeds.noKey', { facet: subject }) }}
          </span>
          <RouterLink v-if="level === 'private'" to="/settings" class="btn btn--sm">{{ t('embeds.setVisibility') }}</RouterLink>
          <button v-else-if="!key" type="button" class="btn btn--sm" @click="makeKey">{{ t('embeds.makeKey') }}</button>
        </p>
        <p v-if="error" class="field__hint field__hint--danger" role="alert">{{ error }}</p>

        <section class="panel embeds__preview" :class="kind === 'card' && failed !== url && `is-${theme}`" :aria-label="t('embeds.preview')">
          <p v-if="failed === url" class="embeds__failed">{{ t('common.loadFailed') }}</p>
          <img v-else :key="url" :src="url" :alt="alt" @error="failed = url" />
        </section>

        <CopyField :label="t('embeds.markdown')" :value="markdown(url, alt, link)" />
        <CopyField :label="t('embeds.html')" :value="html(url, alt, link)" />
        <CopyField :label="t('embeds.url')" :value="url" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.embeds {
  display: grid;
  gap: 1rem;
  align-items: start;
}

@media (min-width: 1024px) {
  .embeds {
    grid-template-columns: 17rem minmax(0, 1fr);
  }
}

.embeds__form {
  display: grid;
  gap: 0.875rem;
  padding: 1rem;
}

.embeds__out {
  display: grid;
  gap: 0.875rem;
  min-width: 0;
}

.embeds__note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 0.625rem;
  margin: 0;
  padding: 0.5rem 0.75rem;
  border-radius: var(--radius-md);
  background: var(--fill);
  font-size: 0.8125rem;
  color: var(--text-2);
}

.embeds__note > [class^='i-'] {
  flex-shrink: 0;
  font-size: 1rem;
  color: var(--text-3);
}

/* 预览：图按原尺寸放在一块面板中间；放不下就等比缩小——README 里的图在窄屏上也是这么被缩的 */
.embeds__preview {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 9rem;
  padding: 1.5rem 1rem;
}

/* 卡片放在和它同一种深浅的底上看，和它将来待的地方接近：这块底色跟着卡片的主题，不跟着界面的配色 */
.embeds__preview.is-light {
  background: #f4f4f5;
}

.embeds__preview.is-dark {
  background: #26262a;
}

.embeds__preview > img {
  max-width: 100%;
  height: auto;
}

.embeds__failed {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}
</style>
