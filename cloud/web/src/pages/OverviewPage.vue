<script setup lang="ts">
// 概览：本人看自己的全部数据。范围和项目写在地址里，刷新、分享都还是这一份
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import ProjectPicker from '../components/ProjectPicker.vue'
import RangePicker from '../components/RangePicker.vue'
import SummaryView from '../components/SummaryView.vue'
import { me } from '../lib/account'
import { errorText } from '../lib/api'
import { useFilters, useSummary } from '../lib/summary'

const { t } = useI18n()
const { range, project } = useFilters()
const username = computed(() => me.value?.user.username ?? '')
const projects = computed(() => me.value?.projects.map((p) => p.name) ?? [])
const { data, error, loading } = useSummary(username, range, undefined, project)
const empty = computed(() => (me.value?.uploaded.hours ?? 0) === 0)
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.overview') }}</h1>
      </div>
      <div v-if="!empty" class="page-header__actions">
        <ProjectPicker v-if="projects.length || project" v-model="project" :projects="projects" />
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
      <!-- 地址里写了一个没有的项目 -->
      <div v-else-if="data && !data.facets.length" class="empty-state">
        <span class="empty-icon"><span class="i-jannchie-folder" aria-hidden="true" /></span>
        <p class="empty-title">{{ t('projects.notFound') }}</p>
      </div>
      <SummaryView v-else-if="data" :summary="data" :class="{ 'opacity-60': loading }" />
      <div v-else class="empty-state">
        <span class="i-jannchie-loading-spinner" aria-hidden="true" />
      </div>
    </div>
  </div>
</template>
