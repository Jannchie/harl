<script setup lang="ts">
// 没登录时的页面：用通行密钥登录、注册，或者凭恢复码绑一把新的
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Segmented from '../../../../web/src/components/Segmented.vue'
import { passkeysSupported, recover, register, signIn } from '../lib/account'
import { errorText } from '../lib/api'

const emit = defineEmits<{ recovery: [code: string] }>()
const { t } = useI18n()

const mode = ref<'signIn' | 'register' | null>('signIn')
const recovering = ref(false)
const username = ref('')
const code = ref('')
const busy = ref(false)
const error = ref('')

/** 跑一步；返回的恢复码交给上层去显示 */
async function run(step: () => Promise<string | void>) {
  busy.value = true
  error.value = ''
  try {
    const recovery = await step()
    if (recovery) emit('recovery', recovery)
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

function switchTo(next: () => void) {
  error.value = ''
  next()
}
</script>

<template>
  <section class="card flex flex-col gap-4">
    <p v-if="!passkeysSupported" role="alert" class="text-sm ink-danger">{{ t('auth.unsupported') }}</p>

    <template v-else-if="recovering">
      <form class="flex flex-col gap-3" @submit.prevent="run(() => recover(username, code))">
        <label class="flex flex-col gap-1 text-sm">
          {{ t('auth.username') }}
          <input v-model.trim="username" class="field" autocomplete="username" autocapitalize="none" spellcheck="false" required />
        </label>
        <label class="flex flex-col gap-1 text-sm">
          {{ t('auth.recoveryCode') }}
          <input v-model.trim="code" class="field font-mono" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" required />
        </label>
        <div class="flex gap-2">
          <button type="submit" class="button-primary" :disabled="busy">
            <i class="i-jannchie-fingerprint h-4 w-4" aria-hidden="true" />{{ t('auth.bindPasskey') }}
          </button>
          <button type="button" class="button-secondary" @click="switchTo(() => (recovering = false))">{{ t('auth.back') }}</button>
        </div>
      </form>
    </template>

    <template v-else>
      <Segmented v-model="mode" :label="t('auth.mode')" :options="[{ value: 'signIn', label: t('auth.signIn') }, { value: 'register', label: t('auth.register') }]" class="self-start" @update:model-value="error = ''" />

      <div v-if="mode === 'signIn'" class="flex flex-col items-start gap-3">
        <button type="button" class="button-primary" :disabled="busy" @click="run(signIn)">
          <i class="i-jannchie-fingerprint h-4 w-4" aria-hidden="true" />{{ t('auth.passkeySignIn') }}
        </button>
        <button type="button" class="text-sm ink-accent underline-offset-2 kbd-ring hover:underline" @click="switchTo(() => (recovering = true))">
          {{ t('auth.useRecovery') }}
        </button>
      </div>

      <form v-else class="flex flex-col gap-3" @submit.prevent="run(() => register(username))">
        <label class="flex flex-col gap-1 text-sm">
          {{ t('auth.username') }}
          <input
            v-model.trim="username"
            class="field"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            pattern="[a-z0-9_]{3,20}"
            minlength="3"
            maxlength="20"
            aria-describedby="username-rule"
            required
          />
          <span id="username-rule" class="text-xs ink-soft">{{ t('auth.usernameRule') }}</span>
        </label>
        <button type="submit" class="button-primary self-start" :disabled="busy">
          <i class="i-jannchie-fingerprint h-4 w-4" aria-hidden="true" />{{ t('auth.createPasskey') }}
        </button>
      </form>
    </template>

    <p v-if="error" role="alert" class="rounded-lg danger-soft px-3 py-2 text-sm ink-danger">{{ error }}</p>
  </section>
</template>
