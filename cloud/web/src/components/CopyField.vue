<script setup lang="ts">
// 一段要抄走的文字（地址、Markdown、key）和它的复制按钮
import { ref } from 'vue'

const props = defineProps<{ label: string; value: string }>()

const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined

async function copy() {
  await navigator.clipboard.writeText(props.value)
  copied.value = true
  clearTimeout(timer)
  timer = setTimeout(() => (copied.value = false), 1600)
}
</script>

<template>
  <div class="field">
    <span class="field__label">{{ label }}</span>
    <div class="copy">
      <code class="copy__value">{{ value }}</code>
      <button type="button" class="btn btn--sm" @click="copy">
        <span :class="copied ? 'i-jannchie-check' : 'i-jannchie-copy'" aria-hidden="true" />
        <span aria-live="polite">{{ copied ? $t('common.copied') : $t('common.copy') }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.copy {
  display: flex;
  align-items: flex-start;
  gap: 0.5rem;
}

.copy__value {
  flex: 1;
  min-width: 0;
  padding: 0.375rem 0.625rem;
  border-radius: var(--radius-md);
  background: var(--fill);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  line-height: 1.5;
  color: var(--text-2);
  overflow-wrap: anywhere;
  user-select: all;
}
</style>
