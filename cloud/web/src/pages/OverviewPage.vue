<script setup lang="ts">
// 概览：本人看自己的全部数据。范围写在地址里，刷新、分享都还是这个范围
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import RangePicker from '../components/RangePicker.vue'
import SummaryView from '../components/SummaryView.vue'
import { me } from '../lib/account'
import { errorText } from '../lib/api'
import { useSummary } from '../lib/summary'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

const range = computed({
  get: () => (typeof route.query.range === 'string' ? route.query.range : '30d'),
  set: (r: string) => void router.replace({ query: r === '30d' ? {} : { range: r } }),
})
const username = computed(() => me.value?.user.username ?? '')
const { data, error, loading } = useSummary(username, range)
const empty = computed(() => (me.value?.uploaded.hours ?? 0) === 0)
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.overview') }}</h1>
      </div>
      <div v-if="!empty" class="page-header__actions">
        <RangePicker v-model="range" />
      </div>
    </header>

    <div class="page-body">
      <div v-if="empty" class="empty-state">
        <span class="empty-icon"><span class="i-jannchie-chart-column" aria-hidden="true" /></span>
        <p class="empty-title">{{ t('overview.noData') }}</p>
        <p class="empty-text"><code class="kbd">harl cloud login</code></p>
      </div>
      <div v-else-if="error" class="empty-state">
        <span class="empty-icon empty-icon--danger"><span class="i-jannchie-alert-circle" aria-hidden="true" /></span>
        <p class="empty-title">{{ errorText(error) }}</p>
      </div>
      <SummaryView v-else-if="data" :summary="data" :class="{ 'opacity-60': loading }" />
      <div v-else class="empty-state">
        <span class="i-jannchie-loading-spinner" aria-hidden="true" />
      </div>
    </div>
  </div>
</template>
