<script setup lang="ts">
// 徽章与卡片的制作页：挑内容、范围和样式，看预览，抄走嵌入用的代码。
// 预览用的就是那个公开地址，不带登录状态——这里看到什么，别人就看到什么。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import CopyField from '../components/CopyField.vue'
import { locale } from '../i18n'
import { me, resetReadKey } from '../lib/account'
import type { Level } from '../lib/api'
import { errorText, LEVELS } from '../lib/api'
import type { BadgeStyle, CardKind, Metric } from '../lib/embed'
import { BADGE_STYLES, badgeUrl, CARD_FACET, CARD_RANGE, CARDS, cardUrl, html, markdown, METRIC_FACET, METRICS } from '../lib/embed'
import { PRESETS, TZ } from '../lib/summary'

const { t } = useI18n()

const kind = ref<'badge' | 'card'>('card')
// 空：整个账号
const project = ref('')
const metric = ref<Metric>('tokens')
const card = ref<CardKind>('summary')
// 空：用这种内容默认的范围
const range = ref('')
const style = ref<BadgeStyle>('flat')
const theme = ref<'dark' | 'light'>('dark')
const lang = ref<string>(locale.value)
const error = ref('')
// 没画出来的那个地址：徽章是别的服务画的，它够不着这里（本地开发）或者挂了的时候，给一句话而不是一个破图标
const failed = ref('')

const rangeLabels: Record<string, string> = { '7d': 'range.d7', '30d': 'range.d30', '90d': 'range.d90', '365d': 'range.d365', all: 'range.all' }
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
const effectiveRange = computed(() => range.value || (kind.value === 'card' ? CARD_RANGE[card.value] : '30d'))
const key = computed(() => (level.value === 'link' ? me.value!.read_key : null))

const url = computed(() => {
  const o = { username: me.value!.user.username, project: project.value || null, range: effectiveRange.value, key: key.value, style: style.value, theme: theme.value, lang: lang.value, tz: TZ }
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
          <div class="segmented segmented--wide" role="radiogroup" :aria-label="t('embeds.kind')">
            <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': kind === 'card' }" :aria-checked="kind === 'card'" @click="kind = 'card'">{{ t('embeds.card') }}</button>
            <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': kind === 'badge' }" :aria-checked="kind === 'badge'" @click="kind = 'badge'">{{ t('embeds.badge') }}</button>
          </div>
        </div>

        <label v-if="projects.length" class="field">
          <span class="field__label">{{ t('projects.label') }}</span>
          <select v-model="project" class="input">
            <option value="">{{ t('projects.all') }}</option>
            <option v-for="p in projects" :key="p.name" :value="p.name">{{ p.name }}</option>
          </select>
        </label>

        <label class="field">
          <span class="field__label">{{ t('embeds.content') }}</span>
          <select v-if="kind === 'badge'" v-model="metric" class="input">
            <option v-for="m in METRICS" :key="m" :value="m">{{ t(`embeds.metrics.${m}`) }}</option>
          </select>
          <select v-else v-model="card" class="input">
            <option v-for="c in CARDS" :key="c" :value="c">{{ t(`embeds.cards.${c}`) }}</option>
          </select>
        </label>

        <label class="field">
          <span class="field__label">{{ t('range.label') }}</span>
          <select v-model="range" class="input">
            <option v-for="p in PRESETS" :key="p" :value="p === (kind === 'card' ? CARD_RANGE[card] : '30d') ? '' : p">{{ t(rangeLabels[p]!) }}</option>
          </select>
        </label>

        <label v-if="kind === 'badge'" class="field">
          <span class="field__label">{{ t('embeds.style') }}</span>
          <select v-model="style" class="input">
            <option v-for="s in BADGE_STYLES" :key="s" :value="s">{{ s }}</option>
          </select>
        </label>
        <div v-else class="field">
          <span class="field__label">{{ t('embeds.theme') }}</span>
          <div class="segmented segmented--wide" role="radiogroup" :aria-label="t('embeds.theme')">
            <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': theme === 'dark' }" :aria-checked="theme === 'dark'" @click="theme = 'dark'">{{ t('embeds.dark') }}</button>
            <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': theme === 'light' }" :aria-checked="theme === 'light'" @click="theme = 'light'">{{ t('embeds.light') }}</button>
          </div>
        </div>
        <label class="field">
          <span class="field__label">{{ t('nav.language') }}</span>
          <select v-model="lang" class="input">
            <option value="en">English</option>
            <option value="zh-CN">简体中文</option>
            <option value="ja">日本語</option>
          </select>
        </label>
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

        <section class="panel embeds__preview" :class="{ 'is-light': kind === 'card' && theme === 'light' }" :aria-label="t('embeds.preview')">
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

/* 浅色的卡片放在浅底上看，和它将来待的地方接近 */
.embeds__preview.is-light {
  background: #f4f4f5;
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
