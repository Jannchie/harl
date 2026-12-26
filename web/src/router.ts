import { nextTick } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'
import SessionHome from './views/SessionHome.vue'
import SessionView from './views/SessionView.vue'
import { installTitle } from './lib/title'

export const router = createRouter({
  // 后端对非 /api 路径回退到 index.html
  history: createWebHistory(),
  routes: [
    // 仪表盘带 ECharts，单独切一个 chunk，看会话不用先下它
    { path: '/', name: 'dashboard', component: () => import('./views/Dashboard.vue'), meta: { title: 'common.nav.dashboard' } },
    { path: '/sessions', name: 'sessions', component: SessionHome, meta: { title: 'common.nav.archive' } },
    // 不带年份就是最近有数据的那年；年份不对的页面里自己改回来
    { path: '/year/:year?', name: 'year', component: () => import('./views/YearReport.vue'), meta: { title: 'common.nav.year' } },
    { path: '/phrases', name: 'phrases', component: () => import('./views/Phrases.vue'), meta: { title: 'common.nav.phrases' } },
    // 会话页加载完会话头后用会话标题覆盖（usePageTitle）
    { path: '/s/:id', name: 'session', component: SessionView, props: true, meta: { title: 'common.metric.session' } },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

// meta.title 是消息 key
installTitle(router)

// 滚动的是 <main>，不是 window，vue-router 的 scrollBehavior 管不到，自己来：
// 换页回到顶部，带 hash 的滚到那个锚点
router.afterEach((to, from) => {
  if (to.path === from.path && to.hash === from.hash) return
  // 不等下一帧：会话页读得快时已经滚到 ?at= 那条了，再回顶部就把它冲掉
  void nextTick(() => {
    const root = document.querySelector<HTMLElement>('[data-scroll-root]')
    const el = to.hash ? document.getElementById(decodeURIComponent(to.hash.slice(1))) : null
    if (el) el.scrollIntoView({ block: 'start' })
    else if (to.path !== from.path) root?.scrollTo({ top: 0 })
  })
})
