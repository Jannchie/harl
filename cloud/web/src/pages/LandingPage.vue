<script setup lang="ts">
// 首页：给第一次来的人看 harl 是什么、怎么装。登录着的人右上角是进概览的按钮。
// 右边的三张卡片就是公开的卡片地址，和别人嵌在 README 里的是同一张图。
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RSelect, vTooltip } from '@roku-ui/vue'
import { cycleScheme, scheme, schemeMode } from '../lib/scheme'
import { LOCALES, locale, setLocale } from '../i18n'
import type { Locale } from '../i18n'
import { me } from '../lib/account'

const { t } = useI18n()

const REPO = 'https://github.com/Jannchie/harl'
/** 示例卡片用谁的：维护者自己的账号，合计和活动面是公开的 */
const SAMPLE_USER = 'jannchie'

const INSTALL = {
  windows: 'irm https://github.com/Jannchie/harl/releases/latest/download/install.ps1 | iex',
  unix: 'curl -fsSL https://github.com/Jannchie/harl/releases/latest/download/install.sh | sh',
} as const
type Os = keyof typeof INSTALL

const os = ref<Os>(/Windows/i.test(navigator.userAgent) ? 'windows' : 'unix')
const osOptions = computed(() => [
  { value: 'windows' as const, label: 'Windows' },
  { value: 'unix' as const, label: 'macOS · Linux' },
])

const copied = ref('')
let timer: ReturnType<typeof setTimeout> | undefined
async function copy(text: string) {
  await navigator.clipboard.writeText(text)
  copied.value = text
  clearTimeout(timer)
  timer = setTimeout(() => (copied.value = ''), 1600)
}

const langOptions = LOCALES.map((l) => ({ value: l.id, label: l.label }))
const lang = computed<Locale>({ get: () => locale.value, set: setLocale })

// 没登录的人到不了设置页，配色在这里换：系统 → 浅 → 深
const schemeIcon = computed(() => (schemeMode.value === 'light' ? 'i-jannchie-sun' : schemeMode.value === 'dark' ? 'i-jannchie-moon' : 'i-jannchie-monitor'))
const schemeLabel = computed(() => `${t('scheme.label')} · ${t(`scheme.${schemeMode.value}`)}`)

// 卡片里的字跟着页面的语言走，深浅跟着页面的配色走
const cardLang = computed(() => (locale.value === 'en' ? '' : `&lang=${locale.value}`))
const cardTheme = computed(() => (scheme.value === 'light' ? '&theme=light' : ''))
const cards = computed(() => (['tokens', 'cost', 'time'] as const).map((k) => ({ kind: k, src: `/card/${SAMPLE_USER}/${k}.svg?range=30d${cardTheme.value}${cardLang.value}` })))

const features = computed(() => [
  { icon: 'i-jannchie-archive', title: t('landing.archiveTitle'), body: t('landing.archiveBody') },
  { icon: 'i-jannchie-chart-column', title: t('landing.dashboardTitle'), body: t('landing.dashboardBody') },
  { icon: 'i-jannchie-award', title: t('landing.shareTitle'), body: t('landing.shareBody') },
])

const steps = computed(() => [
  { title: t('landing.step1'), code: INSTALL[os.value] },
  { title: t('landing.step2'), code: 'harl service install', note: t('landing.step2Note') },
  { title: t('landing.step3'), code: 'harl cloud login\nharl cloud project add', note: t('landing.step3Note') },
])
</script>

<template>
  <div class="landing">
    <header class="landing__bar">
      <RouterLink to="/" class="landing__brand" aria-label="harl">
        <span class="landing__mark"><span class="i-jannchie-layers" aria-hidden="true" /></span>
        <span>harl</span>
      </RouterLink>
      <div class="landing__actions">
        <RSelect v-model="lang" size="sm" :options="langOptions" :label="t('nav.language')" />
        <button type="button" class="icon-btn" :aria-label="schemeLabel" v-tooltip="schemeLabel" @click="cycleScheme">
          <span :class="schemeIcon" aria-hidden="true" />
        </button>
        <a :href="REPO" class="icon-btn" target="_blank" rel="noopener" aria-label="GitHub" v-tooltip="'GitHub'">
          <span class="i-jannchie-github" aria-hidden="true" />
        </a>
        <RouterLink v-if="me" to="/overview" class="btn btn--sm btn--primary">{{ t('nav.overview') }}</RouterLink>
        <RouterLink v-else :to="{ name: 'login' }" class="btn btn--sm">{{ t('nav.signIn') }}</RouterLink>
      </div>
    </header>

    <main class="landing__main">
      <section class="hero">
        <div class="hero__text">
          <h1 class="hero__title">{{ t('landing.title') }}</h1>
          <p class="hero__lead">{{ t('landing.lead') }}</p>

          <div class="install">
            <div class="segmented" role="radiogroup" :aria-label="t('landing.platform')">
              <button v-for="o in osOptions" :key="o.value" type="button" role="radio" class="segmented__option" :class="{ 'is-active': os === o.value }" :aria-checked="os === o.value" @click="os = o.value">
                {{ o.label }}
              </button>
            </div>
            <div class="cmd">
              <code class="cmd__text">{{ INSTALL[os] }}</code>
              <button type="button" class="icon-btn" :aria-label="t('common.copy')" v-tooltip="t('common.copy')" @click="copy(INSTALL[os])">
                <span :class="copied === INSTALL[os] ? 'i-jannchie-check' : 'i-jannchie-copy'" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div class="hero__links">
            <a :href="REPO" class="btn" target="_blank" rel="noopener"><span class="i-jannchie-github" aria-hidden="true" />GitHub</a>
            <RouterLink :to="me ? '/embeds' : { name: 'login', query: { next: '/embeds' } }" class="text-link">
              {{ t('landing.makeCards') }}<span class="i-jannchie-arrow-right" aria-hidden="true" />
            </RouterLink>
          </div>
        </div>

        <figure class="hero__cards">
          <img v-for="c in cards" :key="c.src" :src="c.src" :alt="`harl ${c.kind}`" width="500" height="124" />
        </figure>
      </section>

      <section class="features">
        <article v-for="f in features" :key="f.title" class="feature">
          <span class="feature__icon" :class="f.icon" aria-hidden="true" />
          <h2 class="feature__title">{{ f.title }}</h2>
          <p class="feature__body">{{ f.body }}</p>
        </article>
      </section>

      <section class="start" :aria-label="t('landing.start')">
        <h2 class="section-title">{{ t('landing.start') }}</h2>
        <ol class="start__list">
          <li v-for="(s, i) in steps" :key="s.title" class="start__step">
            <span class="start__n">{{ i + 1 }}</span>
            <div class="start__body">
              <h3 class="start__title">{{ s.title }}</h3>
              <div class="cmd">
                <code class="cmd__text">{{ s.code }}</code>
                <button type="button" class="icon-btn" :aria-label="t('common.copy')" v-tooltip="t('common.copy')" @click="copy(s.code)">
                  <span :class="copied === s.code ? 'i-jannchie-check' : 'i-jannchie-copy'" aria-hidden="true" />
                </button>
              </div>
              <p v-if="s.note" class="start__note">{{ s.note }}</p>
            </div>
          </li>
        </ol>
      </section>
    </main>

    <footer class="landing__foot">
      <span>MIT</span>
      <a :href="REPO" target="_blank" rel="noopener">GitHub</a>
      <a :href="`${REPO}/releases`" target="_blank" rel="noopener">{{ t('landing.releases') }}</a>
    </footer>
  </div>
</template>

<style scoped>
/* 顶栏、正文、页脚叠成一列；窗口比内容高时页脚贴着窗口底，不悬在半空 */
.landing {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  background: var(--surface);
  color: var(--text);
  /* 和登录后的页面同一条内容列（见 styles/page.css） */
  --landing-max: calc(var(--page-max) + var(--page-pad) * 2);
}

.landing__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  width: 100%;
  max-width: var(--landing-max);
  margin: 0 auto;
  padding: calc(1rem + env(safe-area-inset-top, 0px)) var(--page-pad) 1rem;
}

.landing__brand {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  font-weight: 500;
  color: var(--text);
  text-decoration: none;
}

.landing__mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: var(--radius-md);
  background: var(--accent);
  color: var(--accent-contrast);
  font-size: 1.125rem;
}

.landing__actions {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.landing__main {
  display: grid;
  flex: 1 0 auto;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 4.5rem;
  width: 100%;
  max-width: var(--landing-max);
  margin: 0 auto;
  padding: 2.5rem var(--page-pad) 4rem;
}

/* ---- 首屏：左边是一句话和安装命令，右边是三张真的卡片 ---- */
.hero {
  display: grid;
  /* 不写的话列宽按内容算，一行不折的命令会把整页撑宽 */
  grid-template-columns: minmax(0, 1fr);
  gap: 2.5rem;
  align-items: center;
}

@media (min-width: 1024px) {
  .hero {
    grid-template-columns: minmax(0, 1fr) minmax(0, 31.25rem);
    gap: 3.5rem;
  }
}

.hero__text {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 1.5rem;
  justify-items: start;
}

.hero__title {
  margin: 0;
  font-size: clamp(2rem, 5vw, 3.25rem);
  font-weight: 500;
  line-height: 1.1;
  letter-spacing: -0.02em;
  text-wrap: balance;
  /* 中日文的标题在词典里用换行分好了两行；日文再按词组折行。词组比一行还宽（窄屏上的长片假名）时才在词中间断开 */
  white-space: pre-line;
  word-break: auto-phrase;
  overflow-wrap: anywhere;
}

.hero__lead {
  margin: 0;
  max-width: 36rem;
  font-size: 1.0625rem;
  line-height: 1.6;
  color: var(--text-2);
  text-wrap: pretty;
}

.install {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.625rem;
  width: 100%;
  max-width: 38rem;
}

.install .segmented {
  justify-self: start;
}

.cmd {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.5rem 0.5rem 0.5rem 0.875rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--bg);
}

.cmd__text {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: 0.8125rem;
  line-height: 1.6;
  color: var(--text);
  /* 命令不折行，放不下就横着滚 */
  white-space: pre;
  overflow-x: auto;
  scrollbar-width: thin;
}

.hero__links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 1.25rem;
}

.hero__cards {
  display: grid;
  gap: 0.75rem;
  margin: 0;
}

.hero__cards img {
  display: block;
  width: 100%;
  height: auto;
}

/* ---- 三件事 ---- */
.features {
  display: grid;
  gap: 1rem;
}

@media (min-width: 768px) {
  .features {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.feature {
  display: grid;
  align-content: start;
  gap: 0.5rem;
  padding: 1.25rem;
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--bg);
}

.feature__icon {
  font-size: 1.25rem;
  color: var(--text-2);
}

.feature__title {
  margin: 0.25rem 0 0;
  font-size: 1rem;
  font-weight: 500;
}

.feature__body {
  margin: 0;
  font-size: 0.875rem;
  line-height: 1.6;
  color: var(--text-2);
}

/* ---- 上手的三步 ---- */
.section-title {
  margin: 0 0 1.25rem;
  font-size: 1.375rem;
  font-weight: 500;
}

.start__list {
  display: grid;
  gap: 1.25rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.start__step {
  display: grid;
  grid-template-columns: 2rem minmax(0, 1fr);
  gap: 1rem;
  max-width: 44rem;
}

.start__n {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 2rem;
  height: 2rem;
  border-radius: var(--radius-full);
  background: var(--fill);
  font-size: 0.875rem;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.start__body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0.5rem;
}

.start__title {
  margin: 0;
  padding-top: 0.3rem;
  font-size: 0.9375rem;
  font-weight: 500;
}

.start__note {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}

/* 宽屏：标题在左、三步在右，和上面三张卡同一组栏线（标题对第一张，三步占后两张）；
   不然三步是一条窄栏贴在左边，右边半页是空的 */
@media (min-width: 1024px) {
  .start {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 1rem;
  }

  .start__list {
    grid-column: 2 / -1;
  }

  .start__step {
    max-width: none;
  }
}

.landing__foot {
  display: flex;
  gap: 1.25rem;
  width: 100%;
  max-width: var(--landing-max);
  margin: 0 auto;
  padding: 1.5rem var(--page-pad) calc(2rem + env(safe-area-inset-bottom, 0px));
  border-top: 1px solid var(--line);
  font-size: 0.8125rem;
  color: var(--text-3);
}

.landing__foot a {
  color: inherit;
  text-decoration: none;
}

.landing__foot a:hover {
  color: var(--text);
}
</style>
