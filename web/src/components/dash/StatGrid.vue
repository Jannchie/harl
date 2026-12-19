<script setup lang="ts">
import { vTooltip } from '@roku-ui/vue'
export interface Stat {
  key: string
  label: string
  value: string
  sub?: string
  /** 悬停说明口径 */
  title?: string
}

defineProps<{ stats: Stat[] }>()
</script>

<template>
  <!-- 卡片里的一排大数字，地方窄就竖排。会话页也用它，所以自己就是容器 -->
  <div class="@container">
    <div class="grid grid-cols-[repeat(var(--cols),minmax(0,1fr))] gap-3 @max-sm:grid-cols-1" :style="{ '--cols': stats.length }">
      <div v-for="s in stats" :key="s.key" class="flex flex-col gap-0.5" v-tooltip="s.title">
        <div class="text-xs ink-soft">{{ s.label }}</div>
        <div class="text-xl font-medium leading-tight num">{{ s.value }}</div>
        <div v-if="s.sub" class="text-xs ink-muted num">{{ s.sub }}</div>
      </div>
    </div>
  </div>
</template>
