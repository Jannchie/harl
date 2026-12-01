<script setup lang="ts">
// 三个页面，按路径和登录状态二选一：没登录先登录；`/device` 是命令行授权确认，其余是账号设置。
// 注册或恢复之后先停在恢复码上，用户确认存好了再往下走。
import { onMounted, ref } from 'vue'
import { LOCALES, locale, setLocale } from './i18n'
import { load, me } from './lib/account'
import { errorText } from './lib/api'
import AccountView from './views/AccountView.vue'
import AuthView from './views/AuthView.vue'
import DeviceView from './views/DeviceView.vue'
import RecoveryCode from './components/RecoveryCode.vue'

const onDevice = location.pathname === '/device'
const recovery = ref<string | null>(null)
const error = ref('')

onMounted(async () => {
  try {
    await load()
  } catch (e) {
    error.value = errorText(e)
  }
})
</script>

<template>
  <div class="min-h-screen flex flex-col items-center gap-10 page-ground px-4 py-12 text-ink">
    <main class="w-full max-w-md flex flex-1 flex-col gap-6">
      <div class="text-lg font-semibold">harl</div>
      <p v-if="error" role="alert" class="rounded-lg danger-soft px-3 py-2 text-sm ink-danger">{{ error }}</p>
      <RecoveryCode v-else-if="recovery" :code="recovery" @done="recovery = null" />
      <AuthView v-else-if="me === null" @recovery="recovery = $event" />
      <template v-else-if="me">
        <DeviceView v-if="onDevice" />
        <AccountView v-else />
      </template>
    </main>
    <footer class="flex gap-1" role="group" :aria-label="$t('language')">
      <button
        v-for="l in LOCALES"
        :key="l.id"
        type="button"
        :lang="l.id"
        :aria-pressed="l.id === locale"
        class="rounded-md px-2 py-1 text-xs kbd-ring"
        :class="l.id === locale ? 'row-selected' : 'ink-soft surface-hover'"
        @click="setLocale(l.id)"
      >
        {{ l.label }}
      </button>
    </footer>
  </div>
</template>
