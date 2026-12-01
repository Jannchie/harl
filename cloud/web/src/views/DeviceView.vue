<script setup lang="ts">
// 命令行授权的确认页：`harl cloud login` 打印的网址带着授权码，这里显示是哪台机器在请求，由登录的人允许或拒绝
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { me } from '../lib/account'
import type { Grant } from '../lib/api'
import { api, errorText } from '../lib/api'

const { t } = useI18n()

const code = ref(new URLSearchParams(location.search).get('code') ?? '')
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
  <section class="card flex flex-col gap-4" aria-labelledby="device-title">
    <h1 id="device-title" class="card-title">
      <i class="i-jannchie-terminal h-4 w-4" aria-hidden="true" />{{ t('device.title') }}
    </h1>

    <p v-if="decided" role="status" class="text-sm">{{ t(`device.${decided}`) }}</p>

    <template v-else-if="grant">
      <p class="text-base">{{ t('device.ask', { machine: grant.machine.name, user: me?.user.username }) }}</p>
      <code class="break-all text-xs font-mono ink-soft">{{ grant.machine.id }}</code>
      <p v-if="grant.known" class="text-sm ink-warning">{{ t('device.known') }}</p>
      <p class="text-sm ink-muted">{{ t('device.warn') }}</p>
      <div class="flex gap-2">
        <button type="button" class="button-primary" :disabled="busy" @click="decide(true)">{{ t('device.allow') }}</button>
        <button type="button" class="button-secondary" :disabled="busy" @click="decide(false)">{{ t('device.deny') }}</button>
      </div>
    </template>

    <form v-else class="flex flex-col gap-3" @submit.prevent="lookup">
      <label class="flex flex-col gap-1 text-sm">
        {{ t('device.code') }}
        <input v-model.trim="code" class="field font-mono" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required />
      </label>
      <button type="submit" class="button-primary self-start" :disabled="busy">{{ t('device.next') }}</button>
    </form>

    <p v-if="error" role="alert" class="rounded-lg danger-soft px-3 py-2 text-sm ink-danger">{{ error }}</p>
  </section>
</template>
