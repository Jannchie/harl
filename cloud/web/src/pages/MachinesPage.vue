<script setup lang="ts">
// 机器：登录过的和别的机器替报出来的。能改名、能删（删了它的数据也没了）
import { vTooltip } from '@roku-ui/vue'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import { deleteMachine, me, renameMachine } from '../lib/account'
import type { MachineInfo } from '../lib/api'
import { errorText } from '../lib/api'
import { dateOf, plain } from '../lib/format'

const { t } = useI18n()

const busy = ref(false)
const error = ref('')

const renaming = ref<string | null>(null)
const newName = ref('')

function startRename(m: MachineInfo) {
  error.value = ''
  renaming.value = m.id
  newName.value = m.name
}

async function saveName(id: string) {
  busy.value = true
  error.value = ''
  try {
    await renameMachine(id, newName.value)
    renaming.value = null
  } catch (e) {
    error.value = errorText(e)
  } finally {
    busy.value = false
  }
}

const removing = ref<MachineInfo | null>(null)
const confirmOpen = ref(false)
const confirmError = ref('')

function ask(m: MachineInfo) {
  removing.value = m
  confirmError.value = ''
  confirmOpen.value = true
}

async function remove() {
  if (!removing.value) return
  busy.value = true
  confirmError.value = ''
  try {
    await deleteMachine(removing.value.id)
    confirmOpen.value = false
  } catch (e) {
    confirmError.value = errorText(e)
  } finally {
    busy.value = false
  }
}

/** 一台机器现在的状态，一句话 */
function status(m: MachineInfo): string {
  const state = m.connected
    ? m.last_seen
      ? t('machines.lastSeen', { date: dateOf(m.last_seen) })
      : t('machines.created', { date: dateOf(m.created_at) })
    : m.hours && !m.self_reported
      ? t('machines.reportedByOthers')
      : t('machines.revoked')
  return m.hours ? `${state} · ${t('machines.hours', { n: plain(m.hours) })}` : state
}
</script>

<template>
  <div v-if="me" class="page">
    <header class="page-header">
      <div class="page-header__title">
        <h1 class="page-title">{{ t('nav.machines') }}</h1>
        <span v-if="me.machines.length" class="page-header__meta">{{ me.machines.length }}</span>
      </div>
    </header>

    <div class="page-body machines">
      <p v-if="error" class="field__hint field__hint--danger mb-2" role="alert">{{ error }}</p>

      <div v-if="!me.machines.length" class="empty-state">
        <span class="empty-icon"><span class="i-jannchie-laptop" aria-hidden="true" /></span>
        <p class="empty-title">{{ t('machines.none') }}</p>
        <p class="empty-text"><code class="kbd">harl cloud login</code></p>
      </div>

      <ul v-else class="list">
        <li v-for="m in me.machines" :key="m.id" class="list-row">
          <form v-if="renaming === m.id" class="rename" @submit.prevent="saveName(m.id)">
            <input v-model.trim="newName" class="input" maxlength="40" required :aria-label="t('machines.name')" />
            <button type="submit" class="btn btn--primary" :disabled="busy">{{ t('common.save') }}</button>
            <button type="button" class="btn btn--ghost" @click="renaming = null">{{ t('common.cancel') }}</button>
          </form>
          <template v-else>
            <span class="machine-icon"><span class="i-jannchie-laptop" aria-hidden="true" /></span>
            <div class="list-row__main">
              <p class="list-row__title">{{ m.name }}</p>
              <p class="list-row__sub">{{ status(m) }}</p>
            </div>
            <div class="list-row__actions">
              <button type="button" class="icon-btn" v-tooltip="t('machines.rename')" :aria-label="`${t('machines.rename')} ${m.name}`" @click="startRename(m)">
                <span class="i-jannchie-edit" aria-hidden="true" />
              </button>
              <button type="button" class="icon-btn" v-tooltip="t('common.remove')" :aria-label="`${t('common.remove')} ${m.name}`" @click="ask(m)">
                <span class="i-jannchie-trash" aria-hidden="true" />
              </button>
            </div>
          </template>
        </li>
      </ul>
    </div>

    <ConfirmDialog
      v-model="confirmOpen"
      :title="t('machines.removeTitle', { name: removing?.name ?? '' })"
      :body="t('machines.removeBody')"
      :action="t('common.remove')"
      :busy="busy"
      :error="confirmError"
      @confirm="remove"
    />
  </div>
</template>

<style scoped>
.rename {
  display: flex;
  flex: 1;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.machine-icon {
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

/* 只有两三行的列表，操作一直露着：藏起来反而要人去找 */
.list-row__actions {
  opacity: 1;
}

/* 放得下两列时一台机器一张卡，排成一排：一行拉满内容列的话，名字在最左、操作在最右，中间全是空的 */
.machines {
  container-type: inline-size;
}

@container (min-width: 44rem) {
  .list {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(24rem, 1fr));
    gap: 0.75rem;
    margin: 0;
  }

  /* 卡片里状态那一句放不下就折行，不截断 */
  .list-row__sub {
    white-space: normal;
  }

  /* 和 .panel 一样是抬起来的面：上面的填充色跟着高一档 */
  .list-row,
  .list-row:hover {
    padding: 0.75rem 0.5rem 0.75rem 0.875rem;
    border-radius: var(--radius-lg);
    background: var(--surface-2);
    --fill: var(--raised-fill);
    --fill-hover: var(--raised-fill-hover);
    --fill-active: var(--raised-fill-active);
  }
}
</style>
