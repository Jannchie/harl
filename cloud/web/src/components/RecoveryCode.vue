<script setup lang="ts">
// 恢复码只在注册、恢复之后显示这一次：服务端只存了哈希，过了这一页谁也看不到它
import CopyField from './CopyField.vue'

defineProps<{ code: string }>()
defineEmits<{ done: [] }>()
</script>

<template>
  <div class="grid gap-4">
    <CopyField :label="$t('recovery.title')" :value="code" />
    <p class="field__hint">{{ $t('recovery.note') }}</p>
    <button type="button" class="btn btn--primary btn--wide" @click="$emit('done')">{{ $t('recovery.done') }}</button>
  </div>
</template>
