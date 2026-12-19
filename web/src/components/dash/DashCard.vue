<script setup lang="ts">
import { vTooltip } from '@roku-ui/vue'
import { useId } from 'vue'

defineProps<{
  /** 图标类，如 i-jannchie-calendar */
  icon: string
  title: string
  /** 口径说明，一行 */
  caption?: string
  /** 更长的口径说明，悬停在标题上看 */
  titleHint?: string
}>()

const titleId = useId()
</script>

<template>
  <!-- 一块 surface，不描边；区分靠标题字重和留白 -->
  <section class="card min-w-0 flex flex-col gap-3" :aria-labelledby="titleId">
    <header class="flex flex-wrap items-start gap-x-3 gap-y-2">
      <!-- 标题不折行：和右边的控件放不下一行时，控件整个换到下一行 -->
      <div class="min-w-min flex-1">
        <h2 :id="titleId" class="card-title m-0 whitespace-nowrap" v-tooltip="titleHint">
          <i class="h-4 w-4 shrink-0 ink-soft" :class="icon" aria-hidden="true" />
          {{ title }}
          <i v-if="titleHint" class="i-jannchie-info h-3.5 w-3.5 ink-soft opacity-70" aria-hidden="true" />
        </h2>
        <p v-if="titleHint" class="sr-only">{{ titleHint }}</p>
        <p v-if="caption" class="m-0 mt-0.5 pl-6 text-xs ink-soft">{{ caption }}</p>
      </div>
      <div v-if="$slots.controls" class="max-w-full shrink-0"><slot name="controls" /></div>
    </header>
    <div class="min-w-0 flex-1"><slot /></div>
    <footer v-if="$slots.footer" class="text-xs ink-soft"><slot name="footer" /></footer>
  </section>
</template>
