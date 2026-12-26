<script setup lang="ts">
import { RSegmented, RTagField } from '@roku-ui/vue'
import { computed, onUnmounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { api, type CommonPhrase, type Phrases, type Speaker } from '../api'
import AtomSpinner from '../components/AtomSpinner.vue'
import DashCard from '../components/dash/DashCard.vue'
import PhraseModels from '../components/phrases/PhraseModels.vue'
import PhraseRecent from '../components/phrases/PhraseRecent.vue'
import PhraseTrend from '../components/phrases/PhraseTrend.vue'
import { describe } from '../lib/errors'
import { fmtInt, tn } from '../lib/format'
import { MAX_PHRASES } from '../lib/phrases'
import { ensurePricing } from '../lib/pricing'
import { loadSessions } from '../lib/sessions'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

/** 数谁说的：AI，?who=user 是用户自己 */
const who = computed<Speaker>({
  get: () => (route.query.who === 'user' ? 'user' : 'ai'),
  set: (v) => go(v, phrases.value),
})
const WHO = computed(() => (['ai', 'user'] as const).map((v) => ({ value: v, label: t(`phrases.${v}`) })))
/** 要统计的词在 URL 里（?q=甲&q=乙），能收藏、能后退 */
const phrases = computed<string[]>({
  get: () => {
    const q = route.query.q
    const list = (Array.isArray(q) ? q : [q]).flatMap((v) => (v?.trim() ? [v.trim()] : []))
    return [...new Set(list)].slice(0, MAX_PHRASES)
  },
  set: (v) => go(who.value, v),
})
function go(w: Speaker, q: string[]) {
  void router.push({ name: 'phrases', query: { ...(w === 'user' && { who: w }), ...(q.length && { q }) } })
}

const data = shallowRef<Phrases | null>(null)
const error = ref<string | null>(null)
const loading = ref(false)
const common = shallowRef<CommonPhrase[] | null>(null)
const commonError = ref<string | null>(null)

let ac = new AbortController()
async function load() {
  ac.abort()
  error.value = null
  loading.value = false
  if (!phrases.value.length) {
    data.value = null
    return
  }
  ac = new AbortController()
  const signal = ac.signal
  loading.value = true
  try {
    const r = await api.phrases(who.value, phrases.value, -new Date().getTimezoneOffset(), signal)
    if (!signal.aborted) data.value = r
  } catch (e) {
    if (!signal.aborted) error.value = describe(e)
  } finally {
    if (!signal.aborted) loading.value = false
  }
}
async function loadCommon(w: Speaker) {
  common.value = null
  commonError.value = null
  try {
    const list = await api.commonPhrases(w)
    if (w === who.value) common.value = list.phrases
  } catch (e) {
    if (w === who.value) commonError.value = describe(e)
  }
}

// 离开这一页时路由先变，别拿别的页面的参数去查
watch(
  () => (route.name === 'phrases' ? [who.value, ...phrases.value].join('\n') : null),
  (q) => q != null && void load(),
  { immediate: true },
)
watch(
  () => (route.name === 'phrases' ? who.value : null),
  (w) => w && void loadCommon(w),
  { immediate: true },
)
// 会话标题和模型的正式名字；拉不到只是少显示一点
void loadSessions()
void ensurePricing()
onUnmounted(() => ac.abort())

const full = computed(() => phrases.value.length >= MAX_PHRASES)
function toggle(p: string) {
  phrases.value = phrases.value.includes(p) ? phrases.value.filter((x) => x !== p) : [...phrases.value, p]
}
</script>

<template>
  <div class="mx-auto w-full max-w-1040px px-6 pb-20 max-sm:px-4">
    <header class="min-h-16 flex items-center gap-3 py-4">
      <h1 class="m-0 flex-1 text-base font-medium max-md:pl-8">{{ t('common.nav.phrases') }}</h1>
      <AtomSpinner v-if="loading && data" class="h-4 w-4" />
      <RSegmented v-model="who" size="sm" :label="t('phrases.who')" :options="WHO" />
    </header>

    <RTagField v-model="phrases" size="lg" :label="t('phrases.field')" :remove-label="t('phrases.remove')" :placeholder="t('phrases.ph')" :max="MAX_PHRASES" />

    <div class="@container mt-4 flex flex-col gap-4">
      <div v-if="error" role="alert" class="flex flex-col items-center gap-3 py-12 text-center text-sm">
        <span class="ink-danger">{{ t('common.loadFailed', { error }) }}</span>
        <button type="button" class="btn" @click="load()">{{ t('common.retry') }}</button>
      </div>
      <div v-else-if="loading && !data" role="status" class="flex flex-col items-center gap-2 py-16 text-sm ink-soft">
        <AtomSpinner class="h-8 w-8" />
        {{ t('phrases.loading') }}
      </div>
      <template v-else-if="data">
        <p v-if="data.pending" class="m-0 text-sm ink-warning num">{{ tn('phrases.indexing', data.pending) }}</p>
        <PhraseTrend :data="data" />
        <PhraseModels :data="data" />
        <PhraseRecent :data="data" />
      </template>

      <DashCard icon="i-jannchie-quote" :title="t('phrases.common')">
        <p v-if="commonError" class="m-0 text-sm ink-danger">{{ t('common.loadFailed', { error: commonError }) }}</p>
        <p v-else-if="!common" role="status" class="m-0 flex items-center gap-2 text-sm ink-soft"><AtomSpinner class="h-4 w-4" />{{ t('phrases.loading') }}</p>
        <p v-else-if="!common.length" class="m-0 text-sm ink-soft">{{ t('phrases.commonEmpty') }}</p>
        <ul v-else class="m-0 flex flex-wrap list-none gap-2 p-0">
          <li v-for="c in common" :key="c.text">
            <button type="button" class="btn btn--sm" :aria-pressed="phrases.includes(c.text)" :disabled="full && !phrases.includes(c.text)" @click="toggle(c.text)">
              {{ c.text }}<span class="ink-soft num">{{ fmtInt(c.messages) }}</span>
            </button>
          </li>
        </ul>
      </DashCard>
    </div>
  </div>
</template>
