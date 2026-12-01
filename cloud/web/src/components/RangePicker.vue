<script setup lang="ts">
// 时间范围：几个预设，或者挑一个月。值就是接口的 range 参数（7d / all / 2026-11）。
// 月份只有看得到"活动"面的人能问（服务端的规则，见 cloud/src/read/range.ts）：`months` 为假时不给这个输入框
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { isMonth, PRESETS } from '../lib/summary'

const model = defineModel<string>({ required: true })
withDefaults(defineProps<{ months?: boolean }>(), { months: true })
const { t } = useI18n()

const labels: Record<(typeof PRESETS)[number], string> = { '7d': 'range.d7', '30d': 'range.d30', '90d': 'range.d90', '365d': 'range.d365', all: 'range.all' }
const month = computed({
  get: () => (isMonth(model.value) ? model.value : ''),
  // 清空月份回到默认的 30 天
  set: (v: string) => (model.value = v || '30d'),
})
</script>

<template>
  <div class="range">
    <div class="segmented" role="radiogroup" :aria-label="t('range.label')">
      <button
        v-for="p in PRESETS"
        :key="p"
        type="button"
        role="radio"
        class="segmented__option num"
        :class="{ 'is-active': model === p }"
        :aria-checked="model === p"
        @click="model = p"
      >
        {{ t(labels[p]) }}
      </button>
    </div>
    <input v-if="months" v-model="month" type="month" class="input range__month num" :class="{ 'is-set': month }" :aria-label="t('range.month')" />
  </div>
</template>

<style scoped>
.range {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.range__month {
  width: auto;
  min-height: 2rem;
  color: var(--text-2);
  color-scheme: dark;
}

/* 选了月份时它是当前的范围：和分段里选中的那个一个填充色 */
.range__month.is-set {
  background: var(--fill-active);
  color: var(--text);
}

.num {
  font-variant-numeric: tabular-nums;
}
</style>
