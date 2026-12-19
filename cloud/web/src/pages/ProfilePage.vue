<script setup lang="ts">
// 个人主页 `/u/<用户名>`：谁都能打开，看到的是这个账号对访问者可见的那些面，和能单独打开的项目。
// 本人打开自己的主页看到的也是访客看到的样子——自己的全部数据在概览页；这里是用来确认"别人看到什么"的。
import { vTooltip } from '@roku-ui/vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import ProjectPicker from '../components/ProjectPicker.vue'
import RangePicker from '../components/RangePicker.vue'
import SummaryView from '../components/SummaryView.vue'
import { me } from '../lib/account'
import { ApiError, errorText } from '../lib/api'
import { useFilters, useSummary } from '../lib/summary'

const { t } = useI18n()
const route = useRoute()

const username = computed(() => String(route.params.username).toLowerCase())
const { range, project } = useFilters()
const own = computed(() => me.value?.user.username === username.value)
// 本人也按访客的视角取数
const asPublic = computed(() => own.value)
const { data, error, loading } = useSummary(username, range, asPublic, project)
const notFound = computed(() => error.value instanceof ApiError && error.value.code === 'not_found')
const projects = computed(() => data.value?.projects ?? [])
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-header__title profile__title">
        <h1 class="page-title">{{ '@' + username }}</h1>
        <!-- 绑定的 GitHub 是登录时验证过的身份 -->
        <a v-if="data?.user.github" :href="`https://github.com/${data.user.github}`" class="chip profile__tag profile__github" target="_blank" rel="noopener me" v-tooltip="t('profile.githubVerified')">
          <span class="i-jannchie-github" aria-hidden="true" />{{ data.user.github }}
        </a>
        <span v-if="own" class="chip profile__tag">{{ t('profile.asVisitor') }}</span>
      </div>
      <div v-if="data?.facets.length || projects.length || project" class="page-header__actions">
        <ProjectPicker v-if="projects.length || project" v-model="project" :projects="projects" />
        <RangePicker v-if="data?.facets.length" v-model="range" :months="data.facets.includes('activity')" />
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
        <!-- 账号的合计没公开，但有能单独打开的项目 -->
        <div v-if="!project && projects.length" class="profile__projects">
          <button v-for="p in projects" :key="p" type="button" class="chip" @click="project = p">{{ p }}</button>
        </div>
        <RouterLink v-if="own" to="/settings" class="btn">{{ t('embeds.setVisibility') }}</RouterLink>
      </div>
      <SummaryView v-else-if="data" :summary="data" :class="{ 'opacity-60': loading }" />
      <div v-else class="empty-state">
        <span class="i-jannchie-loading-spinner" aria-hidden="true" />
      </div>
    </div>
  </div>
</template>

<style scoped>
/* 标题旁的标签：和标题居中对齐（基线对齐时带图标的那个会往下掉）；两个一样高，触屏上也不放大成按钮的尺寸 */
.profile__title {
  align-items: center;
  gap: 0.5rem;
}

.profile__tag {
  height: 1.5rem;
  padding: 0 0.625rem;
  font-size: 0.75rem;
}

.profile__github {
  gap: 0.3125rem;
}

.profile__github > [class^='i-'] {
  font-size: 0.875rem;
}

.profile__projects {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 0.5rem;
}
</style>
