// 页面和谁能进。`bare`：不带外壳单独一页（首页、登录、命令行授权）；`auth`：要登录，没登录先去登录再回来。
// `/` 是给第一次来的人看的首页，登录后的概览在 `/overview`。`/u/<用户名>` 谁都能看，看到什么由服务端按可见性定。
import { createRouter, createWebHistory } from 'vue-router'
import { ensureLoaded, me } from './lib/account'

declare module 'vue-router' {
  interface RouteMeta {
    bare?: boolean
    auth?: boolean
  }
}

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'landing', component: () => import('./pages/LandingPage.vue'), meta: { bare: true } },
    { path: '/overview', name: 'overview', component: () => import('./pages/OverviewPage.vue'), meta: { auth: true } },
    { path: '/u/:username', name: 'profile', component: () => import('./pages/ProfilePage.vue') },
    { path: '/embeds', name: 'embeds', component: () => import('./pages/EmbedsPage.vue'), meta: { auth: true } },
    { path: '/machines', name: 'machines', component: () => import('./pages/MachinesPage.vue'), meta: { auth: true } },
    { path: '/settings', name: 'settings', component: () => import('./pages/SettingsPage.vue'), meta: { auth: true } },
    { path: '/login', name: 'login', component: () => import('./pages/LoginPage.vue'), meta: { bare: true } },
    { path: '/device', name: 'device', component: () => import('./pages/DevicePage.vue'), meta: { bare: true, auth: true } },
    // MCP 客户端的 OAuth 授权确认页（服务端元数据里的 authorization_endpoint）
    { path: '/authorize', name: 'authorize', component: () => import('./pages/AuthorizePage.vue'), meta: { bare: true, auth: true } },
    { path: '/:rest(.*)*', redirect: '/' },
  ],
})

router.beforeEach(async (to) => {
  // 问不到服务端（断网）时照常进页面，由页面自己显示加载失败
  await ensureLoaded().catch(() => {})
  if (to.meta.auth && !me.value) return { name: 'login', query: { next: to.fullPath } }
  if (to.name === 'login' && me.value) return safeNext(to.query.next)
})

/** 登录后回到哪：只认站内的路径，别人塞进来的外站地址不跳；没说就进概览 */
export function safeNext(next: unknown): string {
  return typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '/overview'
}
