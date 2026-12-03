<script setup lang="ts">
// 不可逆操作的确认：标题是动作和对象，正文是后果，按钮是具体的动词。
// 用原生 <dialog>：Esc、焦点圈、背后的页面不可点都是浏览器给的
import { ref, watch } from 'vue'

const props = defineProps<{
  title: string
  body: string
  /** 确认按钮上的动词 */
  action: string
  busy?: boolean
  error?: string
}>()
defineEmits<{ confirm: [] }>()

const open = defineModel<boolean>({ required: true })
const dialog = ref<HTMLDialogElement | null>(null)

watch(open, (v) => {
  if (v) dialog.value?.showModal()
  else dialog.value?.close()
})
</script>

<template>
  <dialog ref="dialog" class="dialog confirm" @close="open = false">
    <div class="dialog__header">
      <h2 class="dialog__title">{{ props.title }}</h2>
    </div>
    <div class="dialog__body">
      <p class="dialog__text">{{ props.body }}</p>
      <p v-if="props.error" class="field__hint field__hint--danger mt-3" role="alert">{{ props.error }}</p>
      <!-- 出错时的补救操作（比如先去 GitHub 确认身份） -->
      <div v-if="$slots.default" class="mt-3"><slot /></div>
    </div>
    <div class="dialog__footer">
      <button type="button" class="btn btn--ghost" @click="open = false">{{ $t('common.cancel') }}</button>
      <button type="button" class="btn btn--danger" :disabled="props.busy" @click="$emit('confirm')">{{ props.action }}</button>
    </div>
  </dialog>
</template>

<style scoped>
/* <dialog> 自己居中、自己有背板；.dialog 给它面和边 */
.confirm {
  margin: auto;
  padding: 0;
  color: var(--text);
}

.confirm:not([open]) {
  display: none;
}

.confirm::backdrop {
  background: var(--scrim);
}
</style>
