<script setup lang="ts">
// 设置：每个面给谁看、只读 key、通行密钥、界面语言、退出和删号
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import CopyField from '../components/CopyField.vue'
import { LOCALES, locale, setLocale } from '../i18n'
import { addPasskey, deleteAccount, deletePasskey, me, resetReadKey, setProjectLevel, setVisibility, signOut } from '../lib/account'
import type { Facet, Level, PasskeyInfo } from '../lib/api'
import { errorText, FACETS, LEVELS } from '../lib/api'
import { dateOf } from '../lib/format'

const { t } = useI18n()
const router = useRouter()

const busy = ref(false)
const error = ref('')

/** 页面上直接做的操作；出错显示在页面顶上 */
async function run(step: () => Promise<unknown>) {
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

/**
 * 合计是其余各面的前提（它们加起来就是合计，服务端不收比合计更开放的面）：
 * 抬高别的面时把合计带上去，压低合计时把别的面带下来
 */
function setLevel(facet: Facet, level: Level) {
  const next = { ...me.value!.visibility, [facet]: level }
  const rank = (l: Level) => LEVELS.indexOf(l)
  if (facet !== 'totals' && rank(next.totals) < rank(level)) next.totals = level
  for (const f of FACETS) if (rank(next[f]) > rank(next.totals)) next[f] = next.totals
  return run(() => setVisibility(next))
}
const usesLink = computed(() => FACETS.some((f) => me.value?.visibility[f] === 'link') || !!me.value?.projects.some((p) => p.level === 'link'))
const leave = () => run(async () => {
  await signOut()
  await router.replace('/login')
})

// ---------- 要确认的操作 ----------
type Pending = { kind: 'passkey'; item: PasskeyInfo } | { kind: 'account' } | { kind: 'key' }
const pending = ref<Pending | null>(null)
const confirmOpen = ref(false)
const confirmError = ref('')

const passkeyName = (p: PasskeyInfo) => p.label || t('settings.unnamedPasskey')

const confirmText = computed(() => {
  const p = pending.value
  if (p?.kind === 'passkey') return { title: t('settings.removePasskeyTitle', { name: passkeyName(p.item) }), body: t('settings.removePasskeyBody'), action: t('common.remove') }
  if (p?.kind === 'key') return { title: t('settings.resetKeyTitle'), body: t('settings.resetKeyBody'), action: t('settings.resetKey') }
  return { title: t('settings.deleteAccount'), body: t('settings.deleteAccountBody'), action: t('settings.deleteAccount') }
})

function ask(p: Pending) {
  pending.value = p
  confirmError.value = ''
  confirmOpen.value = true
}

async function confirmed() {
  const p = pending.value
  if (!p) return
  busy.value = true
  confirmError.value = ''
  try {
    if (p.kind === 'passkey') await deletePasskey(p.item.id)
    else if (p.kind === 'key') await resetReadKey()
    else {
      await deleteAccount()
      await router.replace('/login')
    }
    confirmOpen.value = false
  } catch (e) {
    confirmError.value = errorText(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="me" class="page page--narrow">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.settings') }}</h1>
      </div>
    </header>

    <div class="page-body">
      <p v-if="error" class="field__hint field__hint--danger mb-2" role="alert">{{ error }}</p>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">{{ t('settings.visibility') }}</h2>
        </div>
        <div v-for="f in FACETS" :key="f" class="form-row">
          <div class="form-row__text">
            <p class="form-row__label">{{ t(`facets.${f}`) }}</p>
            <p class="form-row__hint">{{ t(`facetHint.${f}`) }}</p>
          </div>
          <div class="form-row__control">
            <div class="segmented segmented--sm" role="radiogroup" :aria-label="t(`facets.${f}`)">
              <button
                v-for="l in LEVELS"
                :key="l"
                type="button"
                role="radio"
                class="segmented__option"
                :class="{ 'is-active': me.visibility[f] === l }"
                :aria-checked="me.visibility[f] === l"
                :disabled="busy"
                @click="setLevel(f, l)"
              >
                {{ t(`levels.${l}`) }}
              </button>
            </div>
          </div>
        </div>
        <p class="field__hint mt-1">{{ t('settings.totalsFirst') }}</p>
        <p class="field__hint">{{ t('settings.delay') }}</p>

        <!-- 项目：在本地点了名才会上传上来，每个单独一个级别 -->
        <h3 class="settings__sub">{{ t('settings.projects') }}</h3>
        <template v-if="me.projects.length">
          <div v-for="p in me.projects" :key="p.name" class="form-row">
            <div class="form-row__text">
              <p class="form-row__label">{{ p.name }}</p>
            </div>
            <div class="form-row__control">
              <div class="segmented segmented--sm" role="radiogroup" :aria-label="p.name">
                <button
                  v-for="l in LEVELS"
                  :key="l"
                  type="button"
                  role="radio"
                  class="segmented__option"
                  :class="{ 'is-active': p.level === l }"
                  :aria-checked="p.level === l"
                  :disabled="busy"
                  @click="run(() => setProjectLevel(p.name, l))"
                >
                  {{ t(`levels.${l}`) }}
                </button>
              </div>
            </div>
          </div>
          <p class="field__hint mt-1">{{ t('settings.projectsHint') }}</p>
        </template>
        <p v-else class="field__hint">
          {{ t('settings.noProjects') }}
          <code class="kbd">harl cloud project add &lt;name&gt;</code>
        </p>

        <!-- 只读 key 只有在某个面是"凭链接"时才有用 -->
        <div v-if="usesLink || me.read_key" class="mt-4 grid gap-2">
          <CopyField v-if="me.read_key" :label="t('settings.readKey')" :value="me.read_key" />
          <div v-else class="form-row">
            <div class="form-row__text">
              <p class="form-row__label">{{ t('settings.readKey') }}</p>
              <p class="form-row__hint">{{ t('settings.noKey') }}</p>
            </div>
            <button type="button" class="btn" :disabled="busy" @click="run(resetReadKey)">{{ t('settings.makeKey') }}</button>
          </div>
          <button v-if="me.read_key" type="button" class="btn btn--sm justify-self-start" @click="ask({ kind: 'key' })">
            <span class="i-jannchie-refresh" aria-hidden="true" />{{ t('settings.resetKey') }}
          </button>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">{{ t('settings.passkeys') }}</h2>
          <button type="button" class="btn btn--sm" :disabled="busy" @click="run(addPasskey)">
            <span class="i-jannchie-plus" aria-hidden="true" />{{ t('settings.addPasskey') }}
          </button>
        </div>
        <ul class="list">
          <li v-for="p in me.passkeys" :key="p.id" class="list-row">
            <span class="row-icon"><span class="i-jannchie-fingerprint" aria-hidden="true" /></span>
            <div class="list-row__main">
              <p class="list-row__title">{{ passkeyName(p) }}</p>
              <p class="list-row__sub">{{ p.last_used ? t('settings.lastUsed', { date: dateOf(p.last_used) }) : t('settings.created', { date: dateOf(p.created_at) }) }}</p>
            </div>
            <div class="list-row__actions">
              <button
                type="button"
                class="icon-btn"
                :disabled="me.passkeys.length === 1"
                :title="me.passkeys.length === 1 ? t('settings.lastPasskey') : t('common.remove')"
                :aria-label="`${t('common.remove')} ${passkeyName(p)}`"
                @click="ask({ kind: 'passkey', item: p })"
              >
                <span class="i-jannchie-trash" aria-hidden="true" />
              </button>
            </div>
          </li>
        </ul>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">{{ t('nav.language') }}</h2>
        </div>
        <div class="segmented" role="radiogroup" :aria-label="t('nav.language')">
          <button v-for="l in LOCALES" :key="l.id" type="button" role="radio" class="segmented__option" :lang="l.id" :class="{ 'is-active': l.id === locale }" :aria-checked="l.id === locale" @click="setLocale(l.id)">
            {{ l.label }}
          </button>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">{{ t('settings.account') }}</h2>
        </div>
        <div class="form-row">
          <div class="form-row__text">
            <p class="form-row__label">{{ '@' + me.user.username }}</p>
            <p class="form-row__hint">{{ t('settings.created', { date: dateOf(me.user.created_at) }) }}</p>
          </div>
          <div class="form-row__control">
            <button type="button" class="btn" :disabled="busy" @click="leave">
              <span class="i-jannchie-logout" aria-hidden="true" />{{ t('settings.signOut') }}
            </button>
            <button type="button" class="btn btn--danger" @click="ask({ kind: 'account' })">{{ t('settings.deleteAccount') }}</button>
          </div>
        </div>
      </section>
    </div>

    <ConfirmDialog v-model="confirmOpen" v-bind="confirmText" :busy="busy" :error="confirmError" @confirm="confirmed" />
  </div>
</template>

<style scoped>
/* 一节里的小标题：比节标题低一级 */
.settings__sub {
  margin: 1.5rem 0 0.25rem;
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-2);
}

.row-icon {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: var(--radius-md);
  background: var(--fill);
  font-size: 1.0625rem;
  color: var(--text-2);
}

/* 只有一两行的列表，操作一直露着 */
.list-row__actions {
  opacity: 1;
}

/* 窄屏上设置项的控件换到文字下面 */
@media (max-width: 479.98px) {
  .form-row {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
