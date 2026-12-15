<script setup lang="ts">
// 一段要抄走的文字（地址、Markdown、key）和它的复制按钮
import { RButton, useCopy } from '@roku-ui/vue'

defineProps<{ label: string; value: string }>()

const { copied, copy } = useCopy()
</script>

<template>
  <div class="field">
    <span class="field__label">{{ label }}</span>
    <div class="copy">
      <code class="copy__value">{{ value }}</code>
      <!-- 不用 RButton 的 copy：它只换图标，这里文字也要变成「已复制」，读屏也念 -->
      <RButton size="sm" :icon="copied ? 'i-jannchie-check' : 'i-jannchie-copy'" @click="copy(value)">
        <span aria-live="polite">{{ copied ? $t('common.copied') : $t('common.copy') }}</span>
      </RButton>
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
