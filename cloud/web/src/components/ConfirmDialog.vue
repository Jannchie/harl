<script setup lang="ts">
// 不可逆操作的确认：标题是动作和对象，正文是后果，按钮是具体的动词。用原生 <dialog>，Esc 和焦点圈都是浏览器给的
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
  <dialog
    ref="dialog"
    class="m-auto max-w-sm w-[calc(100%-2rem)] rounded-2xl bg-elevated p-5 text-ink shadow-xl ring-1 ring-black/10 backdrop:bg-black/40 dark:ring-white/10"
    @close="open = false"
  >
    <h2 class="text-base font-semibold">{{ props.title }}</h2>
    <p class="mt-2 text-sm ink-muted">{{ props.body }}</p>
    <p v-if="props.error" role="alert" class="mt-3 rounded-lg danger-soft px-3 py-2 text-sm ink-danger">{{ props.error }}</p>
    <div class="mt-5 flex justify-end gap-2">
      <button type="button" class="button-secondary" @click="open = false">{{ $t('account.cancel') }}</button>
      <button type="button" class="button-danger" :disabled="props.busy" @click="$emit('confirm')">{{ props.action }}</button>
    </div>
  </dialog>
</template>
