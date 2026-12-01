<script setup lang="ts">
// 命令行授权的确认页：`harl cloud login` 打印的网址带着授权码，这里显示是哪台机器在请求，由登录的人允许或拒绝
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { me } from '../lib/account'
import type { Grant } from '../lib/api'
import { api, errorText } from '../lib/api'

const { t } = useI18n()
const route = useRoute()

const code = ref(typeof route.query.code === 'string' ? route.query.code : '')
const grant = ref<Grant | null>(null)
const decided = ref<'allowed' | 'denied' | null>(null)
const busy = ref(false)
const error = ref('')

async function run(step: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await step()
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

const lookup = () =>
  run(async () => {
    grant.value = await api<Grant>('GET', `/v1/device/grant?code=${encodeURIComponent(code.value)}`)
  })

const decide = (approve: boolean) =>
  run(async () => {
    await api('POST', '/v1/device/approve', { user_code: code.value, approve })
    decided.value = approve ? 'allowed' : 'denied'
  })

onMounted(() => {
  if (code.value) lookup()
})
</script>

<template>
  <div class="bare">
    <main class="panel bare__card">
      <span class="bare__brand">
        <span class="bare__mark"><span class="i-jannchie-terminal" aria-hidden="true" /></span>
        <span>{{ t('device.title') }}</span>
      </span>

      <p v-if="decided" class="page-title whitespace-normal" role="status">{{ t(`device.${decided}`) }}</p>

      <div v-else-if="grant" class="bare__form">
        <h1 class="page-title whitespace-normal">{{ t('device.ask', { machine: grant.machine.name, user: me?.user.username }) }}</h1>
        <code class="device-id">{{ grant.machine.id }}</code>
        <p v-if="grant.known" class="field__hint device-known">{{ t('device.known') }}</p>
        <p class="field__hint">{{ t('device.warn') }}</p>
        <div class="flex gap-2">
          <button type="button" class="btn btn--primary flex-1 bare__submit" :disabled="busy" @click="decide(true)">{{ t('device.allow') }}</button>
          <button type="button" class="btn flex-1 bare__submit" :disabled="busy" @click="decide(false)">{{ t('device.deny') }}</button>
        </div>
      </div>

      <form v-else class="bare__form" @submit.prevent="lookup">
        <label class="field">
          <span class="field__label">{{ t('device.code') }}</span>
          <input v-model.trim="code" class="input input--lg font-mono" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required />
        </label>
        <button type="submit" class="btn btn--primary btn--wide bare__submit" :disabled="busy">{{ t('device.next') }}</button>
      </form>

      <p v-if="error" class="field__hint field__hint--danger" role="alert">{{ error }}</p>
    </main>
  </div>
</template>

<style scoped>
.device-id {
  font-family: var(--font-mono);
  font-size: 0.75rem;
  color: var(--text-3);
  overflow-wrap: anywhere;
}

.device-known {
  color: var(--warning);
}
</style>
