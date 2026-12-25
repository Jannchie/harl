<script setup lang="ts">
// 应用外壳：roku-ui 的 .shell。宽屏是一列侧栏加旁边的页面面板，中间能拖；窄屏侧栏是抽屉（RSidebar 管开关、焦点和 Esc）
import { RButton, RResizeHandle, RToastHost, useSidebar } from '@roku-ui/vue'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterView } from 'vue-router'
import AppSidebar from './components/AppSidebar.vue'

const { t } = useI18n()
const sidebar = useSidebar()
const sidebarWidth = ref(288)
</script>

<template>
  <!-- 窗口窄时侧栏最多占一半，免得拖宽过之后正文没地方；18rem 是给抽屉留的底 -->
  <div class="shell" :style="{ '--sidebar-w': `min(${sidebarWidth}px, max(50vw, 18rem))` }">
    <a
      href="#main"
      class="fixed left-2 top-2 z-60 rounded-lg px-3 py-1.5 text-sm page-ground shadow-lg kbd-ring -translate-y-20 focus:translate-y-0"
    >
      {{ t('common.app.skipToMain') }}
    </a>

    <AppSidebar />
    <RResizeHandle v-model="sidebarWidth" :label="t('common.app.sidebarWidth')" :min="240" :max="480" storage-key="harl:sidebar" />

    <main id="main" tabindex="-1" class="shell__panel focus-visible:outline-none" data-scroll-root>
      <!-- 按中心定位：触屏上按钮是 44px，鼠标下是 32px。各页的标题从 48px 开始，给它让位 -->
      <RButton class="shell__menu fixed left-6 top-6 z-30 -translate-x-1/2 -translate-y-1/2 page-ground" icon="i-jannchie-menu" :label="t('common.app.openSidebar')" @click="sidebar.show" />
      <RouterView />
    </main>
  </div>
  <RToastHost />
</template>
