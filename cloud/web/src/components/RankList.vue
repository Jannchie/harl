<script setup lang="ts">
// 排行：名字、数值、占比，下面一条按最大值比例的细条。比的是量的大小，所以全部同一个颜色；
// 每一行的值都直接写着，所以不需要悬停提示。只列前几项，其余并成"其他"。
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

export interface RankItem {
  name: string
  value: number
  /** 右边写的值（已经格式化好） */
  text: string
  /** 名字后面的小注（比如"未定价"） */
  note?: string
}

const props = withDefaults(defineProps<{ items: RankItem[]; other: (value: number) => string; limit?: number }>(), { limit: 6 })
const { t } = useI18n()

const rows = computed(() => {
  const sorted = props.items.filter((i) => i.value > 0)
  const total = sorted.reduce((n, i) => n + i.value, 0)
  const top = sorted.slice(0, props.limit)
  const rest = sorted.slice(props.limit).reduce((n, i) => n + i.value, 0)
  const all = rest > 0 ? [...top, { name: t('stats.other'), value: rest, text: props.other(rest) }] : top
  const max = Math.max(...all.map((i) => i.value), 0)
  return all.map((i) => ({ ...i, share: total ? (i.value / total) * 100 : 0, width: max ? (i.value / max) * 100 : 0 }))
})
const pct = (n: number) => `${n < 10 ? n.toFixed(1) : Math.round(n)}%`
</script>

<template>
  <p v-if="!rows.length" class="rank-empty">{{ t('stats.empty') }}</p>
  <ol v-else class="rank">
    <li v-for="r in rows" :key="r.name" class="rank__row">
      <span class="rank__name">{{ r.name }}<span v-if="r.note" class="rank__note">{{ r.note }}</span></span>
      <span class="rank__value">{{ r.text }}</span>
      <span class="rank__share">{{ pct(r.share) }}</span>
      <span class="rank__track" aria-hidden="true"><span class="rank__bar" :style="{ width: `${Math.max(r.width, 0.75)}%` }" /></span>
    </li>
  </ol>
</template>

<style scoped>
.rank {
  display: grid;
  gap: 0.75rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.rank__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto 3rem;
  gap: 0.25rem 0.75rem;
  align-items: baseline;
  font-size: 0.8125rem;
}

.rank__name {
  overflow: hidden;
  color: var(--text);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rank__note {
  margin-left: 0.5rem;
  font-size: 0.75rem;
  color: var(--text-3);
}

.rank__value {
  font-variant-numeric: tabular-nums;
  color: var(--text);
}

.rank__share {
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  text-align: right;
}

.rank__track {
  grid-column: 1 / -1;
  height: 6px;
  border-radius: 3px;
  background: var(--groove);
}

.rank__bar {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--chart-1);
}

.rank-empty {
  margin: 0;
  font-size: 0.8125rem;
  color: var(--text-3);
}
</style>
