<script setup lang="ts">
// 不可逆操作的确认：标题是动作和对象，正文是后果，按钮是具体的动词。
// 不用 roku-ui 的 useConfirm：请求失败时要留在对话框里显示错误和补救操作
import { RButton, RDialog } from '@roku-ui/vue'

defineProps<{
  title: string
  body: string
  /** 确认按钮上的动词 */
  action: string
  busy?: boolean
  error?: string
}>()
defineEmits<{ confirm: [] }>()

const open = defineModel<boolean>({ required: true })
</script>

<template>
  <RDialog v-model:open="open" :title="title" role="alertdialog">
    <p class="dialog__text">{{ body }}</p>
    <p v-if="error" class="field__hint field__hint--danger mt-3" role="alert">{{ error }}</p>
    <!-- 出错时的补救操作（比如先去 GitHub 确认身份） -->
    <div v-if="$slots.default" class="mt-3"><slot /></div>
    <template #footer>
      <RButton variant="ghost" data-autofocus @click="open = false">{{ $t('common.cancel') }}</RButton>
      <RButton variant="danger" :disabled="busy" @click="$emit('confirm')">{{ action }}</RButton>
    </template>
  </RDialog>
</template>
