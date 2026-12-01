<script setup lang="ts">
// 恢复码只在注册、恢复之后显示这一次：服务端只存了哈希，过了这一页谁也看不到它
import { ref } from 'vue'

const props = defineProps<{ code: string }>()
defineEmits<{ done: [] }>()

const copied = ref(false)

async function copy() {
  await navigator.clipboard.writeText(props.code)
  copied.value = true
}
</script>

<template>
  <section class="card flex flex-col gap-4" aria-labelledby="recovery-title">
    <h1 id="recovery-title" class="card-title">{{ $t('recovery.title') }}</h1>
    <div class="flex items-center gap-2">
      <code class="min-w-0 flex-1 select-all break-all rounded-lg surface-strong px-3 py-2 text-base font-mono">{{ code }}</code>
      <button type="button" class="button-secondary" @click="copy">
        <i :class="copied ? 'i-jannchie-check' : 'i-jannchie-copy'" class="h-3.5 w-3.5" aria-hidden="true" />
        <span aria-live="polite">{{ copied ? $t('recovery.copied') : $t('recovery.copy') }}</span>
      </button>
    </div>
    <p class="text-sm ink-muted">{{ $t('recovery.note') }}</p>
    <button type="button" class="button-primary self-start" @click="$emit('done')">{{ $t('recovery.done') }}</button>
  </section>
</template>
