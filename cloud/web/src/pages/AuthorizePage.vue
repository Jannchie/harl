<script setup lang="ts">
// MCP 客户端的授权确认页（OAuth 的 authorization_endpoint）：地址上是客户端带来的授权参数，原样交给服务端检查。
// 显示是哪个应用、令牌会交给哪个主机、要哪些权限；用户允许后跳回客户端的回调地址。
// 名字是客户端自报的，谁都能自称 Claude，所以回调主机和名字一起显示
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { me } from '../lib/account'
import type { OAuthRequest, Scope } from '../lib/api'
import { api, ApiError, errorText } from '../lib/api'

const { t } = useI18n()
const route = useRoute()

/** 地址上的授权参数，只取字符串的那些 */
const params = computed(() => Object.fromEntries(Object.entries(route.query).filter((e): e is [string, string] => typeof e[1] === 'string')))
const request = ref<OAuthRequest | null>(null)
/** 用户勾着的权限；read 必选，write 可以去掉 */
const allowWrite = ref(true)
const leaving = ref(false)
const busy = ref(false)
const error = ref('')

const scope = computed<Scope[]>(() => (request.value?.scope ?? []).filter((s) => s === 'read' || allowWrite.value))

function leave(url: string) {
  leaving.value = true
  location.assign(url)
}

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

onMounted(() =>
  run(async () => {
    // 参数有错、但能安全跳回客户端时，服务端回 { error, redirect }：照规范把错误交回给客户端
    const r = await api<OAuthRequest | { error: string; redirect?: string }>('POST', '/v1/oauth/request', { params: params.value })
    if ('error' in r) {
      if (r.redirect) return leave(r.redirect)
      throw new ApiError(r.error)
    }
    request.value = r
  }),
)

const decide = (approve: boolean) =>
  run(async () => {
    const r = await api<{ redirect: string }>('POST', '/v1/oauth/approve', { params: params.value, approve, scope: scope.value })
    leave(r.redirect)
  })
</script>

<template>
  <div class="bare">
    <main class="panel bare__card">
      <span class="bare__brand">
        <span class="bare__mark"><span class="i-jannchie-plug" aria-hidden="true" /></span>
        <span>{{ t('oauth.title') }}</span>
      </span>

      <p v-if="leaving" class="page-title whitespace-normal" role="status">{{ t('oauth.redirecting') }}</p>

      <div v-else-if="request" class="bare__form">
        <h1 class="page-title whitespace-normal">{{ t('oauth.ask', { client: request.client.name, user: me?.user.username }) }}</h1>
        <p class="field__hint">{{ t('oauth.host', { host: request.redirect_host }) }}</p>
        <ul class="oauth-scopes">
          <li v-if="request.scope.includes('read')">
            <label class="oauth-scope">
              <input type="checkbox" checked disabled />
              <span>{{ t('oauth.read') }}</span>
            </label>
          </li>
          <li v-if="request.scope.includes('write')">
            <label class="oauth-scope">
              <input v-model="allowWrite" type="checkbox" />
              <span>{{ t('oauth.write') }}</span>
            </label>
          </li>
        </ul>
        <p v-if="request.known" class="field__hint">{{ t('oauth.known') }}</p>
        <div class="flex gap-2">
          <button type="button" class="btn btn--primary flex-1 bare__submit" :disabled="busy" @click="decide(true)">{{ t('oauth.allow') }}</button>
          <button type="button" class="btn flex-1 bare__submit" :disabled="busy" @click="decide(false)">{{ t('oauth.deny') }}</button>
        </div>
      </div>

      <p v-if="error" class="field__hint field__hint--danger" role="alert">{{ error }}</p>
    </main>
  </div>
</template>

<style scoped>
.oauth-scopes {
  display: grid;
  gap: 0.5rem;
}

.oauth-scope {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  font-size: 0.875rem;
  color: var(--text-2);
}
</style>
