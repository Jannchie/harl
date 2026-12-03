<script setup lang="ts">
// 登录、注册，或者凭恢复码绑一把新的通行密钥。在外壳之外：窗口中间偏上的一张卡。
// 注册或恢复之后先停在恢复码上，用户确认存好了再进去。
// 用 GitHub 登录的新用户从 GitHub 回来时带着 ?github=signup，在这里挑用户名；GitHub 那边出的错带在 ?error 上。
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import RecoveryCode from '../components/RecoveryCode.vue'
import { LOCALES, locale, setLocale } from '../i18n'
import { githubEnabled, githubPending, githubSignIn, githubSignUp, passkeysSupported, recover, register, signIn } from '../lib/account'
import { ApiError, errorText } from '../lib/api'
import { safeNext } from '../router'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

const mode = ref<'signIn' | 'register'>('signIn')
const recovering = ref(false)
const username = ref('')
const code = ref('')
const busy = ref(false)
const error = ref('')
const recovery = ref<string | null>(null)

const enter = () => router.replace(safeNext(route.query.next))
const next = () => safeNext(route.query.next)

const github = ref(false)
/** 从 GitHub 回来、等着挑用户名：GitHub 的登录名 */
const signup = ref<string | null>(null)

onMounted(async () => {
  if (typeof route.query.error === 'string') error.value = errorText(new ApiError(route.query.error))
  if (route.query.github === 'signup') {
    try {
      const p = await githubPending()
      signup.value = p.login
      username.value = p.suggested
    } catch (e) {
      error.value = errorText(e)
    }
  }
  // 地址栏里的一次性参数用完就去掉，刷新不再显示
  if (route.query.error || route.query.github) void router.replace({ query: { next: route.query.next } })
  github.value = await githubEnabled()
})

/** 跑一步；带回恢复码就先显示它，否则直接进去 */
async function run(step: () => Promise<string | void>) {
  busy.value = true
  error.value = ''
  try {
    const shown = await step()
    if (shown) recovery.value = shown
    else await enter()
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
  <div class="bare">
    <main class="panel bare__card">
      <span class="bare__brand">
        <span class="bare__mark"><span class="i-jannchie-layers" aria-hidden="true" /></span>
        <span>harl</span>
      </span>

      <RecoveryCode v-if="recovery" :code="recovery" @done="enter" />

      <form v-else-if="signup" class="bare__form" @submit.prevent="run(() => githubSignUp(username))">
        <p class="bare__github"><span class="i-jannchie-github" aria-hidden="true" />{{ signup }}</p>
        <label class="field">
          <span class="field__label">{{ t('auth.username') }}</span>
          <input v-model.trim="username" class="input input--lg" autocomplete="username" autocapitalize="none" spellcheck="false" pattern="[a-z0-9_]{3,20}" minlength="3" maxlength="20" aria-describedby="username-rule" required />
          <span id="username-rule" class="field__hint">{{ t('auth.usernameRule') }}</span>
        </label>
        <button type="submit" class="btn btn--primary btn--wide bare__submit" :disabled="busy">{{ t('auth.createAccount') }}</button>
      </form>

      <p v-else-if="!passkeysSupported" class="field__hint field__hint--danger" role="alert">{{ t('auth.unsupported') }}</p>

      <form v-else-if="recovering" class="bare__form" @submit.prevent="run(() => recover(username, code))">
        <label class="field">
          <span class="field__label">{{ t('auth.username') }}</span>
          <input v-model.trim="username" class="input input--lg" autocomplete="username" autocapitalize="none" spellcheck="false" required />
        </label>
        <label class="field">
          <span class="field__label">{{ t('auth.recoveryCode') }}</span>
          <input v-model.trim="code" class="input input--lg font-mono" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" required />
        </label>
        <button type="submit" class="btn btn--primary btn--wide bare__submit" :disabled="busy">
          <span class="i-jannchie-fingerprint" aria-hidden="true" />{{ t('auth.bindPasskey') }}
        </button>
        <button type="button" class="text-link justify-self-start" @click="switchTo(() => (recovering = false))">
          <span class="i-jannchie-arrow-left" aria-hidden="true" />{{ t('auth.back') }}
        </button>
      </form>

      <div v-else class="bare__form">
        <div class="segmented segmented--wide" role="radiogroup" :aria-label="t('auth.mode')">
          <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': mode === 'signIn' }" :aria-checked="mode === 'signIn'" @click="switchTo(() => (mode = 'signIn'))">
            {{ t('auth.signIn') }}
          </button>
          <button type="button" role="radio" class="segmented__option" :class="{ 'is-active': mode === 'register' }" :aria-checked="mode === 'register'" @click="switchTo(() => (mode = 'register'))">
            {{ t('auth.register') }}
          </button>
        </div>

        <template v-if="mode === 'signIn'">
          <button type="button" class="btn btn--primary btn--wide bare__submit" :disabled="busy" @click="run(signIn)">
            <span class="i-jannchie-fingerprint" aria-hidden="true" />{{ t('auth.passkeySignIn') }}
          </button>
          <button type="button" class="text-link justify-self-start" @click="switchTo(() => (recovering = true))">{{ t('auth.useRecovery') }}</button>
        </template>

        <form v-else class="bare__form" @submit.prevent="run(() => register(username))">
          <label class="field">
            <span class="field__label">{{ t('auth.username') }}</span>
            <input v-model.trim="username" class="input input--lg" autocomplete="username" autocapitalize="none" spellcheck="false" pattern="[a-z0-9_]{3,20}" minlength="3" maxlength="20" aria-describedby="username-rule" required />
            <span id="username-rule" class="field__hint">{{ t('auth.usernameRule') }}</span>
          </label>
          <button type="submit" class="btn btn--primary btn--wide bare__submit" :disabled="busy">
            <span class="i-jannchie-fingerprint" aria-hidden="true" />{{ t('auth.createPasskey') }}
          </button>
        </form>
      </div>

      <button v-if="github && !recovery && !recovering && !signup" type="button" class="btn btn--wide" :disabled="busy" @click="githubSignIn(next())">
        <span class="i-jannchie-github" aria-hidden="true" />{{ t('auth.github') }}
      </button>

      <p v-if="error" class="field__hint field__hint--danger" role="alert">{{ error }}</p>
    </main>

    <div class="bare__langs" role="group" :aria-label="t('nav.language')">
      <button v-for="l in LOCALES" :key="l.id" type="button" class="text-link" :lang="l.id" :aria-pressed="l.id === locale" :class="{ 'is-on': l.id === locale }" @click="setLocale(l.id)">
        {{ l.label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.bare__github {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-weight: 500;
}
</style>
