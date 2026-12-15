<script setup lang="ts">
// 应用外壳：roku-ui 的 .shell。宽屏是侧栏加一块嵌进去的页面面板，中间能拖；窗口窄了侧栏收成图标栏；
// 手机上没有侧栏，底部是标签栏（.shell__bottom）。页面只有五个，所以不用抽屉。
// 三种情形：登录页和命令行授权是单独一页（bare），不带外壳；登录后是完整的外壳；
// 没登录的人看别人的主页时只有一条顶栏。
import { RResizeHandle, useMediaQuery } from '@roku-ui/vue'
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { me } from './lib/account'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

// 第一次导航（含"现在是谁登录着"）落定之前什么都不画，免得先闪一下登录页
const ready = ref(false)
router.isReady().then(() => (ready.value = true))

const items = computed(() => {
  const name = me.value?.user.username ?? ''
  return [
    { to: '/overview', label: t('nav.overview'), icon: 'i-jannchie-chart-column' },
    { to: `/u/${name}`, label: t('nav.profile'), icon: 'i-jannchie-id-card' },
    { to: '/embeds', label: t('nav.embeds'), icon: 'i-jannchie-award' },
    { to: '/machines', label: t('nav.machines'), icon: 'i-jannchie-laptop' },
  ]
})
const footer = computed(() => [{ to: '/settings', label: t('nav.settings'), icon: 'i-jannchie-settings' }])
const current = (to: string) => route.path === to

/** 窗口窄：侧栏只剩图标，宽度是定的，不能拖 */
const rail = useMediaQuery('(max-width: 1023.98px)')
const sidebarWidth = ref(232)
</script>

<template>
  <div v-if="!ready" class="boot">
    <span class="i-jannchie-loading-spinner" aria-hidden="true" />
  </div>

  <RouterView v-else-if="route.meta.bare" />

  <div v-else-if="me" class="shell" :style="{ '--sidebar-w': `${sidebarWidth}px` }">
    <aside class="shell__side" :class="{ 'shell__side--rail': rail }">
      <RouterLink to="/overview" class="brand" aria-label="harl">
        <span class="brand__mark"><span class="i-jannchie-layers" aria-hidden="true" /></span>
        <span class="brand__name">harl</span>
      </RouterLink>
      <nav class="sidebar-nav">
        <RouterLink v-for="item in items" :key="item.to" :to="item.to" class="nav-item" :class="{ 'is-active': current(item.to) }" :aria-current="current(item.to) ? 'page' : undefined" :aria-label="item.label" :title="item.label">
          <span class="nav-item__icon" :class="item.icon" aria-hidden="true" />
          <span class="nav-item__label">{{ item.label }}</span>
        </RouterLink>
      </nav>
      <nav class="sidebar-nav sidebar-nav--footer">
        <RouterLink v-for="item in footer" :key="item.to" :to="item.to" class="nav-item" :class="{ 'is-active': current(item.to) }" :aria-current="current(item.to) ? 'page' : undefined" :aria-label="item.label" :title="item.label">
          <span class="nav-item__icon" :class="item.icon" aria-hidden="true" />
          <span class="nav-item__label">{{ item.label }}</span>
        </RouterLink>
      </nav>
    </aside>
    <RResizeHandle v-show="!rail" v-model="sidebarWidth" :label="t('nav.sidebarWidth')" :min="180" :max="360" storage-key="harl:sidebar" />

    <main class="shell__panel main" data-scroll-root>
      <RouterView />
    </main>

    <nav class="shell__bottom tabbar">
      <RouterLink v-for="item in [...items, ...footer]" :key="item.to" :to="item.to" class="tab" :class="{ 'is-active': current(item.to) }" :aria-current="current(item.to) ? 'page' : undefined">
        <span class="tab__icon"><span :class="item.icon" aria-hidden="true" /></span>
        <span class="tab__label">{{ item.label }}</span>
      </RouterLink>
    </nav>
  </div>

  <!-- 没登录的人：只有一条顶栏 -->
  <div v-else class="guest">
    <header class="guest-bar">
      <RouterLink to="/" class="brand" aria-label="harl">
        <span class="brand__mark"><span class="i-jannchie-layers" aria-hidden="true" /></span>
        <span class="brand__name brand__name--always">harl</span>
      </RouterLink>
      <RouterLink :to="{ name: 'login', query: { next: route.fullPath } }" class="btn btn--sm">{{ t('nav.signIn') }}</RouterLink>
    </header>
    <main class="shell__panel main" data-scroll-root>
      <RouterView />
    </main>
  </div>
</template>

<style scoped>
.boot {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100dvh;
  font-size: 1.25rem;
  color: var(--text-3);
}

/* 滚动条的位置一直留着：内容列是居中的，不留的话要滚的页和不用滚的页标题会差出半条滚动条 */
.main {
  overflow-x: hidden;
  scrollbar-gutter: stable;
}

/* ---- 没登录：顶栏在上，面板在下 ---- */
.guest {
  display: flex;
  flex-direction: column;
  height: 100dvh;
  padding-top: env(safe-area-inset-top, 0px);
  overflow: hidden;
  /* 手机上页面顶到状态栏，上面那一条和页面同色 */
  background: var(--surface);
}

.guest-bar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.5rem var(--page-pad);
}

@media (min-width: 768px) {
  .guest {
    background: var(--bg);
  }

  .guest > .main {
    margin: 0 0.5rem 0.5rem;
  }

  /* 顶栏和面板里的内容列同一条左右边（见 styles/page.css）：品牌对着页面标题，登录对着右上角的操作。
     盒子先做得和面板一样宽（同样的外边距、边线、滚动条的位置），再分成「留白 · 半列 · 半列 · 留白」四栏 */
  .guest-bar {
    display: grid;
    grid-template-columns:
      minmax(var(--page-pad), 1fr) minmax(0, calc(var(--page-max) / 2)) minmax(0, calc(var(--page-max) / 2))
      minmax(var(--page-pad), 1fr);
    gap: 0;
    margin: 0 0.5rem;
    padding-inline: 0;
    border-inline: 1px solid transparent;
    overflow: hidden;
    scrollbar-gutter: stable;
  }

  .guest-bar > .brand {
    grid-column: 2;
    justify-self: start;
    padding: 0;
  }

  .guest-bar > .btn {
    grid-column: 3;
    justify-self: end;
  }
}

/* ---- 侧栏 ---- */
.shell__side {
  gap: 0.75rem;
}

/* 图标栏里每一行也铺满整列 */
.shell__side--rail {
  align-items: stretch;
}

.brand {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  gap: 0.625rem;
  height: 2.5rem;
  border-radius: var(--radius-md);
  font-size: 0.9375rem;
  font-weight: 500;
  color: var(--text);
  text-decoration: none;
}

.brand__mark {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: var(--radius-md);
  background: var(--fill-hover);
  font-size: 1rem;
}

.brand__name {
  display: none;
}

.brand__name--always {
  display: block;
}

.sidebar-nav {
  display: flex;
  flex-shrink: 0;
  flex-direction: column;
  gap: 1px;
}

.sidebar-nav--footer {
  margin-top: auto;
}

/* 侧栏的一行。当前的那一行是一块填充 */
.nav-item {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.625rem;
  height: 2.25rem;
  border-radius: var(--radius-md);
  font-size: 0.875rem;
  font-weight: 500;
  color: var(--text-2);
  text-decoration: none;
  white-space: nowrap;
  transition:
    background-color var(--duration-fast) var(--ease),
    color var(--duration-fast) var(--ease);
}

.nav-item:hover {
  background: var(--fill-hover);
  color: var(--text);
}

.nav-item.is-active {
  background: var(--fill-active);
  color: var(--text);
}

.nav-item:focus-visible {
  outline-offset: -2px;
}

.nav-item__icon {
  flex-shrink: 0;
  font-size: 1.125rem;
}

.nav-item__label {
  display: none;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (min-width: 1024px) {
  .brand {
    justify-content: flex-start;
    padding: 0 0.375rem;
  }

  .brand__name {
    display: block;
  }

  .nav-item {
    justify-content: flex-start;
    height: 2rem;
    padding: 0 0.625rem;
  }

  .nav-item__icon {
    font-size: 1rem;
  }

  .nav-item__label {
    display: block;
  }
}

/* ---- 标签栏：只在手机上 ---- */
.tabbar {
  display: flex;
  height: calc(3.5rem + env(safe-area-inset-bottom, 0px));
  padding-inline: 0.5rem;
  border-top: 0;
  border-radius: 14px 14px 0 0;
  background: var(--pop);
}

@media (min-width: 768px) {
  .tabbar {
    display: none;
  }
}

.tab {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.125rem;
  min-width: 0;
  color: var(--text-3);
  text-decoration: none;
  transition: color var(--duration-fast) var(--ease);
}

/* 当前的标签：图标坐在一块填充的胶囊上 */
.tab__icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 3.25rem;
  height: 1.75rem;
  border-radius: var(--radius-full);
  font-size: 1.25rem;
  transition: background-color var(--duration-base) var(--ease);
}

.tab__label {
  max-width: 100%;
  overflow: hidden;
  font-size: 0.6875rem;
  font-weight: 500;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tab.is-active {
  color: var(--text);
}

.tab.is-active .tab__icon {
  background: var(--fill-active);
}

.tab:focus-visible {
  outline-offset: -4px;
}
</style>
