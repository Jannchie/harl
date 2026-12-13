<script setup lang="ts">
// 设置：每个面给谁看、只读 key、通行密钥、GitHub、已连接的应用（MCP）、界面语言和配色、退出和删号
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { schemeMode } from 'harl-ui/scheme'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import CopyField from '../components/CopyField.vue'
import RecoveryCode from '../components/RecoveryCode.vue'
import { LOCALES, locale, setLocale } from '../i18n'
import { addPasskey, deleteAccount, deletePasskey, githubEnabled, linkGithub, me, reauthWithGithub, resetReadKey, setGithubShown, setProjectLevel, setVisibility, signOut, unlinkGithub } from '../lib/account'
import type { AppInfo, Facet, Level, PasskeyInfo } from '../lib/api'
import { api, ApiError, errorText, FACETS, LEVELS } from '../lib/api'
import { dateOf } from '../lib/format'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()

const SCHEMES = ['system', 'light', 'dark'] as const

const busy = ref(false)
const error = ref('')
/** 出错的操作在哪一节：错误显示在那一节里，不在看不见的页面顶上 */
type Where = 'top' | 'passkeys' | 'github'
const errorAt = ref<Where>('top')
/** 只用 GitHub 的账号做敏感操作被要求先确认：错误旁边给一个去 GitHub 确认的按钮 */
const reauth = ref(false)
const github = ref(false)
/** 只用 GitHub 的账号加了第一把通行密钥：这时候给的恢复码 */
const recovery = ref<string | null>(null)

function failed(e: unknown, show: (text: string) => void) {
  reauth.value = e instanceof ApiError && e.code === 'reauth_required'
  show(errorText(e))
}

/** 页面上直接做的操作；出错显示在 `at` 那一节 */
async function run(step: () => Promise<unknown>, at: Where = 'top') {
  busy.value = true
  error.value = ''
  errorAt.value = at
  reauth.value = false
  try {
    await step()
  } catch (e) {
    failed(e, (text) => (error.value = text))
  } finally {
    busy.value = false
  }
}

const add = () => run(async () => {
  recovery.value = (await addPasskey()) ?? null
}, 'passkeys')

// 绑定、重新确认从 GitHub 回来：出错带在 ?error 上
onMounted(async () => {
  if (typeof route.query.error === 'string') {
    error.value = errorText(new ApiError(route.query.error))
    void router.replace({ query: {} })
  }
  github.value = await githubEnabled()
  apps.value = (await api<{ apps: AppInfo[] }>('GET', '/v1/me/apps').catch(() => ({ apps: [] }))).apps
})

// ---------- 已连接的应用（MCP 客户端） ----------
const apps = ref<AppInfo[]>([])
const mcpUrl = `${location.origin}/mcp`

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
type Pending = { kind: 'passkey'; item: PasskeyInfo } | { kind: 'account' } | { kind: 'key' } | { kind: 'github' } | { kind: 'app'; item: AppInfo }
const pending = ref<Pending | null>(null)
const confirmOpen = ref(false)
const confirmError = ref('')

const passkeyName = (p: PasskeyInfo) => p.label || t('settings.unnamedPasskey')

const confirmText = computed(() => {
  const p = pending.value
  if (p?.kind === 'passkey') return { title: t('settings.removePasskeyTitle', { name: passkeyName(p.item) }), body: t('settings.removePasskeyBody'), action: t('common.remove') }
  if (p?.kind === 'app') return { title: t('settings.revokeAppTitle', { name: p.item.name }), body: t('settings.revokeAppBody'), action: t('settings.revokeApp') }
  if (p?.kind === 'key') return { title: t('settings.resetKeyTitle'), body: t('settings.resetKeyBody'), action: t('settings.resetKey') }
  if (p?.kind === 'github') return { title: t('settings.unlinkGithubTitle', { login: me.value?.github?.login ?? '' }), body: t('settings.unlinkGithubBody'), action: t('settings.unlinkGithub') }
  return { title: t('settings.deleteAccount'), body: t('settings.deleteAccountBody'), action: t('settings.deleteAccount') }
})

function ask(p: Pending) {
  pending.value = p
  confirmError.value = ''
  reauth.value = false
  confirmOpen.value = true
}

/** 通行密钥和 GitHub 至少留一种：只剩一把通行密钥又没绑 GitHub 时不能删 */
const lastPasskey = computed(() => me.value?.passkeys.length === 1 && !me.value.github)

async function confirmed() {
  const p = pending.value
  if (!p) return
  busy.value = true
  confirmError.value = ''
  try {
    if (p.kind === 'passkey') await deletePasskey(p.item.id)
    else if (p.kind === 'key') await resetReadKey()
    else if (p.kind === 'github') await unlinkGithub()
    else if (p.kind === 'app') apps.value = (await api<{ apps: AppInfo[] }>('DELETE', `/v1/me/apps/${p.item.id}`)).apps
    else {
      await deleteAccount()
      await router.replace('/login')
    }
    confirmOpen.value = false
  } catch (e) {
    failed(e, (text) => (confirmError.value = text))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="me" class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.settings') }}</h1>
      </div>
    </header>

    <div class="page-body settings">
      <div v-if="error && errorAt === 'top'" class="settings__error mb-2" role="alert">
        <p class="field__hint field__hint--danger">{{ error }}</p>
        <button v-if="reauth" type="button" class="btn btn--sm" @click="reauthWithGithub">
          <span class="i-jannchie-github" aria-hidden="true" />{{ t('settings.reauthGithub') }}
        </button>
      </div>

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
          <button type="button" class="btn btn--sm" :disabled="busy" @click="add">
            <span class="i-jannchie-plus" aria-hidden="true" />{{ t('settings.addPasskey') }}
          </button>
        </div>
        <div v-if="error && errorAt === 'passkeys'" class="settings__error mb-3" role="alert">
          <p class="field__hint field__hint--danger">{{ error }}</p>
          <button v-if="reauth" type="button" class="btn btn--sm" @click="reauthWithGithub">
            <span class="i-jannchie-github" aria-hidden="true" />{{ t('settings.reauthGithub') }}
          </button>
        </div>
        <RecoveryCode v-if="recovery" :code="recovery" class="mb-4" @done="recovery = null" />
        <p v-if="!me.passkeys.length" class="field__hint">{{ t('settings.noPasskeys') }}</p>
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
                :disabled="lastPasskey"
                :title="lastPasskey ? t('settings.lastPasskey') : t('common.remove')"
                :aria-label="`${t('common.remove')} ${passkeyName(p)}`"
                @click="ask({ kind: 'passkey', item: p })"
              >
                <span class="i-jannchie-trash" aria-hidden="true" />
              </button>
            </div>
          </li>
        </ul>
      </section>

      <section v-if="github || me.github" class="section">
        <div class="section-head">
          <h2 class="section-title">GitHub</h2>
        </div>
        <div v-if="error && errorAt === 'github'" class="settings__error mb-3" role="alert">
          <p class="field__hint field__hint--danger">{{ error }}</p>
          <button v-if="reauth" type="button" class="btn btn--sm" @click="reauthWithGithub">
            <span class="i-jannchie-github" aria-hidden="true" />{{ t('settings.reauthGithub') }}
          </button>
        </div>
        <div class="form-row">
          <div class="form-row__text">
            <p class="form-row__label settings__github">
              <span class="i-jannchie-github" aria-hidden="true" />{{ me.github?.login ?? t('settings.githubNone') }}
            </p>
          </div>
          <div class="form-row__control">
            <button v-if="!me.github" type="button" class="btn" :disabled="busy" @click="run(linkGithub, 'github')">{{ t('settings.linkGithub') }}</button>
            <button
              v-else
              type="button"
              class="btn"
              :disabled="busy || !me.passkeys.length"
              :title="me.passkeys.length ? undefined : t('settings.githubOnly')"
              @click="ask({ kind: 'github' })"
            >
              {{ t('settings.unlinkGithub') }}
            </button>
          </div>
        </div>
        <div v-if="me.github" class="form-row">
          <div class="form-row__text">
            <p class="form-row__label">{{ t('settings.githubShown') }}</p>
          </div>
          <div class="form-row__control">
            <div class="segmented segmented--sm" role="radiogroup" :aria-label="t('settings.githubShown')">
              <button
                v-for="v in [true, false]"
                :key="String(v)"
                type="button"
                role="radio"
                class="segmented__option"
                :class="{ 'is-active': me.github.shown === v }"
                :aria-checked="me.github.shown === v"
                :disabled="busy"
                @click="run(() => setGithubShown(v), 'github')"
              >
                {{ v ? t('settings.show') : t('settings.hide') }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">{{ t('settings.apps') }}</h2>
        </div>
        <CopyField :label="t('settings.mcpUrl')" :value="mcpUrl" class="mb-3" />
        <p v-if="!apps.length" class="field__hint">{{ t('settings.noApps') }}</p>
        <ul class="list">
          <li v-for="a in apps" :key="a.id" class="list-row">
            <span class="row-icon"><span class="i-jannchie-plug" aria-hidden="true" /></span>
            <div class="list-row__main">
              <p class="list-row__title">{{ a.name }}</p>
              <p class="list-row__sub">
                {{ a.redirect_host }} · {{ a.scope.includes('write') ? t('settings.scopeWrite') : t('settings.scopeRead') }} ·
                {{ t('settings.lastUsed', { date: dateOf(a.last_used) }) }}
              </p>
            </div>
            <div class="list-row__actions">
              <button type="button" class="icon-btn" :title="t('settings.revokeApp')" :aria-label="`${t('settings.revokeApp')} ${a.name}`" @click="ask({ kind: 'app', item: a })">
                <span class="i-jannchie-plug-off" aria-hidden="true" />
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
          <h2 class="section-title">{{ t('scheme.label') }}</h2>
        </div>
        <div class="segmented" role="radiogroup" :aria-label="t('scheme.label')">
          <button v-for="m in SCHEMES" :key="m" type="button" role="radio" class="segmented__option" :class="{ 'is-active': m === schemeMode }" :aria-checked="m === schemeMode" @click="schemeMode = m">
            {{ t(`scheme.${m}`) }}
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

    <ConfirmDialog v-model="confirmOpen" v-bind="confirmText" :busy="busy" :error="confirmError" @confirm="confirmed">
      <button v-if="reauth && confirmError" type="button" class="btn btn--sm justify-self-start" @click="reauthWithGithub">
        <span class="i-jannchie-github" aria-hidden="true" />{{ t('settings.reauthGithub') }}
      </button>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
/* 放得下时一节分成两栏：节标题在左、内容在右（1 : 2），整页占满内容列；放不下时是一条阅读宽度的单栏 */
.settings {
  container-type: inline-size;
}

.section {
  max-width: var(--page-narrow);
}

@container (min-width: 56rem) {
  .section {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
    column-gap: 2rem;
    max-width: none;
  }

  .section > * {
    grid-column: 2;
  }

  /* 标题占左栏，跨过这一节所有的行：它比右边第一行高的时候（带着按钮）不把那一行撑开 */
  .section > .section-head {
    grid-row: 1 / span 24;
    grid-column: 1;
    flex-direction: column;
    align-items: flex-start;
    justify-content: flex-start;
    gap: 0.5rem;
    min-height: 0;
    margin-bottom: 0;
    /* 右边第一行（设置项、列表的一行）的字上面都有 0.5rem 左右的内边距 */
    padding-top: 0.5rem;
  }

  /* 第一行是设置项或一组选项时按基线对：它们有高有矮，字的位置不一样 */
  .section > .section-head,
  .section > .section-head + :is(.form-row, .segmented) {
    align-self: baseline;
  }

  /* 一组选项不跟着栏宽拉长 */
  .section > .segmented {
    justify-self: start;
  }
}

.settings__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.75rem;
}

/* 字按基线、图标居中：这一行的基线取字的，左栏的标题才对得上它 */
.settings__github {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
}

.settings__github > [class^='i-'] {
  align-self: center;
}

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
