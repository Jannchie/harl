<script setup lang="ts">
// 登录后的设置页：机器（改名、删除）、通行密钥（添加、删除）、删除账号
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { locale } from '../i18n'
import { addPasskey, deleteAccount, deleteMachine, deletePasskey, me, renameMachine, signOut } from '../lib/account'
import type { MachineInfo, PasskeyInfo } from '../lib/api'
import { errorText } from '../lib/api'

const { t } = useI18n()

const busy = ref(false)
const error = ref('')

/** 页面上直接做的操作；出错显示在页面顶上 */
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

const dateFormat = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }))
const date = (ms: number) => dateFormat.value.format(ms)
const compact = computed(() => new Intl.NumberFormat(locale.value, { notation: 'compact', maximumFractionDigits: 1 }))
const plain = computed(() => new Intl.NumberFormat(locale.value))

// ---------- 机器改名 ----------
const renaming = ref<string | null>(null)
const newName = ref('')

function startRename(m: MachineInfo) {
  renaming.value = m.id
  newName.value = m.name
}

const saveName = (id: string) =>
  run(async () => {
    await renameMachine(id, newName.value)
    renaming.value = null
  })

// ---------- 要确认的删除 ----------
type Pending = { kind: 'machine'; item: MachineInfo } | { kind: 'passkey'; item: PasskeyInfo } | { kind: 'account' }
const pending = ref<Pending | null>(null)
const confirmOpen = ref(false)
const confirmError = ref('')

const passkeyName = (p: PasskeyInfo) => p.label || t('account.unnamedPasskey')

const confirmText = computed(() => {
  const p = pending.value
  if (p?.kind === 'machine') return { title: t('account.removeMachineTitle', { name: p.item.name }), body: t('account.removeMachineBody'), action: t('account.remove') }
  if (p?.kind === 'passkey') return { title: t('account.removePasskeyTitle', { name: passkeyName(p.item) }), body: t('account.removePasskeyBody'), action: t('account.remove') }
  return { title: t('account.deleteAccount'), body: t('account.deleteAccountBody'), action: t('account.deleteAccount') }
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
    if (p.kind === 'machine') await deleteMachine(p.item.id)
    else if (p.kind === 'passkey') await deletePasskey(p.item.id)
    else await deleteAccount()
    confirmOpen.value = false
  } catch (e) {
    confirmError.value = errorText(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div v-if="me" class="flex flex-col gap-4">
    <header class="flex items-center gap-2">
      <i class="i-jannchie-user-circle h-4 w-4 ink-muted" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate text-base font-medium">{{ me.user.username }}</span>
      <button type="button" class="button-secondary" :disabled="busy" @click="run(signOut)">
        <i class="i-jannchie-logout h-3.5 w-3.5" aria-hidden="true" />{{ t('account.signOut') }}
      </button>
    </header>

    <p v-if="error" role="alert" class="rounded-lg danger-soft px-3 py-2 text-sm ink-danger">{{ error }}</p>

    <section class="card flex flex-col gap-3" aria-labelledby="usage-title">
      <h2 id="usage-title" class="card-title"><i class="i-jannchie-chart-box h-4 w-4" aria-hidden="true" />{{ t('account.usage') }}</h2>
      <p v-if="!me.uploaded.hours" class="text-sm ink-muted">
        {{ t('account.noUsage') }} <code class="ml-1 rounded surface-strong px-1.5 py-0.5 text-xs font-mono">harl cloud upload</code>
      </p>
      <template v-else>
        <dl class="grid grid-cols-3 gap-3">
          <div>
            <dt class="text-xs ink-soft">{{ t('account.tokens') }}</dt>
            <dd class="text-lg font-medium num" :title="plain.format(me.uploaded.tokens)">{{ compact.format(me.uploaded.tokens) }}</dd>
          </div>
          <div>
            <dt class="text-xs ink-soft">{{ t('account.sessions') }}</dt>
            <dd class="text-lg font-medium num">{{ plain.format(me.uploaded.sessions) }}</dd>
          </div>
          <div>
            <dt class="text-xs ink-soft">{{ t('account.turns') }}</dt>
            <dd class="text-lg font-medium num">{{ plain.format(me.uploaded.turns) }}</dd>
          </div>
        </dl>
        <p v-if="me.uploaded.first_hour != null && me.uploaded.last_hour != null" class="text-xs ink-soft">
          {{ t('account.range', { from: date(me.uploaded.first_hour * 1000), to: date(me.uploaded.last_hour * 1000) }) }}
        </p>
      </template>
    </section>

    <section class="card flex flex-col gap-3" aria-labelledby="machines-title">
      <h2 id="machines-title" class="card-title"><i class="i-jannchie-laptop h-4 w-4" aria-hidden="true" />{{ t('account.machines') }}</h2>
      <p v-if="!me.machines.length" class="text-sm ink-muted">
        {{ t('account.noMachines') }} <code class="ml-1 rounded surface-strong px-1.5 py-0.5 text-xs font-mono">harl cloud login</code>
      </p>
      <ul v-else class="flex flex-col gap-2">
        <li v-for="m in me.machines" :key="m.id" class="flex items-center gap-2">
          <form v-if="renaming === m.id" class="min-w-0 flex flex-1 items-center gap-2" @submit.prevent="saveName(m.id)">
            <input v-model.trim="newName" class="field" maxlength="40" required :aria-label="t('account.machineName')" />
            <button type="submit" class="button-secondary shrink-0" :disabled="busy">{{ t('account.save') }}</button>
            <button type="button" class="button-secondary shrink-0" @click="renaming = null">{{ t('account.cancel') }}</button>
          </form>
          <template v-else>
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm font-medium">{{ m.name }}</div>
              <div class="truncate text-xs ink-soft">
                <template v-if="m.connected && m.last_seen">{{ t('account.lastSeen', { date: date(m.last_seen) }) }}</template>
                <template v-else-if="m.connected">{{ t('account.created', { date: date(m.created_at) }) }}</template>
                <template v-else-if="m.hours && !m.self_reported">{{ t('account.reportedByOthers') }}</template>
                <template v-else>{{ t('account.revoked') }}</template>
                <template v-if="m.hours"> · {{ t('account.machineHours', { n: plain.format(m.hours) }) }}</template>
              </div>
            </div>
            <button type="button" class="icon-button" :title="t('account.rename')" :aria-label="`${t('account.rename')} ${m.name}`" @click="startRename(m)">
              <i class="i-jannchie-edit h-3.5 w-3.5" aria-hidden="true" />
            </button>
            <button type="button" class="icon-button" :title="t('account.remove')" :aria-label="`${t('account.remove')} ${m.name}`" @click="ask({ kind: 'machine', item: m })">
              <i class="i-jannchie-trash h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </template>
        </li>
      </ul>
    </section>

    <section class="card flex flex-col gap-3" aria-labelledby="passkeys-title">
      <h2 id="passkeys-title" class="card-title"><i class="i-jannchie-fingerprint h-4 w-4" aria-hidden="true" />{{ t('account.passkeys') }}</h2>
      <ul class="flex flex-col gap-2">
        <li v-for="p in me.passkeys" :key="p.id" class="flex items-center gap-2">
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm font-medium">{{ passkeyName(p) }}</div>
            <div class="truncate text-xs ink-soft">
              {{ p.last_used ? t('account.lastUsed', { date: date(p.last_used) }) : t('account.created', { date: date(p.created_at) }) }}
            </div>
          </div>
          <button
            type="button"
            class="icon-button disabled:opacity-40"
            :disabled="me.passkeys.length === 1"
            :title="me.passkeys.length === 1 ? t('account.lastPasskey') : t('account.remove')"
            :aria-label="`${t('account.remove')} ${passkeyName(p)}`"
            @click="ask({ kind: 'passkey', item: p })"
          >
            <i class="i-jannchie-trash h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </li>
      </ul>
      <button type="button" class="button-secondary self-start" :disabled="busy" @click="run(addPasskey)">
        <i class="i-jannchie-plus h-3.5 w-3.5" aria-hidden="true" />{{ t('account.addPasskey') }}
      </button>
    </section>

    <button type="button" class="self-start text-sm ink-danger underline-offset-2 kbd-ring hover:underline" @click="ask({ kind: 'account' })">
      {{ t('account.deleteAccount') }}
    </button>

    <ConfirmDialog v-model="confirmOpen" v-bind="confirmText" :busy="busy" :error="confirmError" @confirm="confirmed" />
  </div>
</template>
