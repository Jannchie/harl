<script setup lang="ts">
// 个人主页 `/u/<用户名>`：谁都能打开，看到的是这个账号对访问者可见的那些面。
// 本人打开自己的主页看到的也是访客看到的样子——自己的全部数据在概览页；这里是用来确认"别人看到什么"的。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import RangePicker from '../components/RangePicker.vue'
import SummaryView from '../components/SummaryView.vue'
import { me } from '../lib/account'
import { ApiError, errorText } from '../lib/api'
import { useSummary } from '../lib/summary'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

const username = computed(() => String(route.params.username).toLowerCase())
const range = computed({
  get: () => (typeof route.query.range === 'string' ? route.query.range : '30d'),
  set: (r: string) => void router.replace({ query: r === '30d' ? {} : { range: r } }),
})
const own = computed(() => me.value?.user.username === username.value)
// 本人也按访客的视角取数
const asPublic = computed(() => own.value)
const { data, error, loading } = useSummary(username, range, asPublic)
const notFound = computed(() => error.value instanceof ApiError && error.value.code === 'not_found')
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ '@' + username }}</h1>
        <span v-if="own" class="chip chip--sm">{{ t('profile.asVisitor') }}</span>
      </div>
      <div v-if="data?.facets.length" class="page-header__actions">
        <RangePicker v-model="range" :months="data.facets.includes('activity')" />
      </div>
    </header>

    <div class="page-body">
      <div v-if="notFound" class="empty-state">
        <span class="empty-icon"><span class="i-jannchie-user" aria-hidden="true" /></span>
        <p class="empty-title">{{ t('profile.notFound') }}</p>
      </div>
      <div v-else-if="error" class="empty-state">
        <span class="empty-icon empty-icon--danger"><span class="i-jannchie-alert-circle" aria-hidden="true" /></span>
        <p class="empty-title">{{ errorText(error) }}</p>
      </div>
      <div v-else-if="data && !data.facets.length" class="empty-state">
        <span class="empty-icon"><span class="i-jannchie-lock" aria-hidden="true" /></span>
        <p class="empty-title">{{ t('profile.nothing') }}</p>
        <RouterLink v-if="own" to="/settings" class="btn">{{ t('embeds.setVisibility') }}</RouterLink>
      </div>
      <SummaryView v-else-if="data" :summary="data" :class="{ 'opacity-60': loading }" />
      <div v-else class="empty-state">
        <span class="i-jannchie-loading-spinner" aria-hidden="true" />
      </div>
    </div>
  </div>
</template>
