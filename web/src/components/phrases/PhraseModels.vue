<script setup lang="ts">
import { vTooltip } from '@roku-ui/vue'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Phrases } from '../../api'
import { fmtInt, tn } from '../../lib/format'
import { fmtRate, modelsOf, rateOf } from '../../lib/phrases'
import { modelLabel } from '../../lib/pricing'
import { useTopN } from '../../lib/sort'
import DashCard from '../dash/DashCard.vue'

const props = defineProps<{ data: Phrases }>()
const { t } = useI18n()

const rows = computed(() => modelsOf(props.data))
/** 几个说法加起来；单个说法的次数在格子的提示里 */
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0)
const { shown, showAll, more } = useTopN(rows, 10)
</script>

<template>
  <DashCard icon="i-jannchie-chip" :title="t('phrases.models')">
    <div class="-mx-1 overflow-x-auto px-1">
      <table class="w-full border-collapse whitespace-nowrap text-sm">
        <thead>
          <tr class="text-xs ink-soft">
            <th class="pb-1.5 text-left font-normal">{{ t('common.metric.model') }}</th>
            <th class="pb-1.5 pl-4 text-right font-normal">{{ t('phrases.messages') }}</th>
            <th class="pb-1.5 pl-4 text-right font-normal">{{ t('phrases.total') }}</th>
            <th v-for="p in data.phrases" :key="p" class="max-w-40 truncate pb-1.5 pl-4 text-right font-normal">{{ p }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in shown" :key="r.model" class="surface-hover">
            <td class="rounded-l-lg py-1.5 pl-1 pr-4">{{ modelLabel(r.model) }}</td>
            <td class="py-1.5 pl-4 text-right ink-soft num">{{ fmtInt(r.messages) }}</td>
            <td class="py-1.5 pl-4 text-right num" :class="sum(r.counts) === 0 && 'ink-soft'">{{ fmtInt(sum(r.counts)) }}</td>
            <td
              v-for="(n, i) in r.counts"
              :key="i"
              v-tooltip="tn('phrases.times', n)"
              class="py-1.5 pl-4 text-right num last:rounded-r-lg last:pr-1"
              :class="n === 0 && 'ink-soft'"
            >{{ fmtRate(rateOf(r, i)) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <button v-if="more" type="button" class="btn btn--ghost btn--sm mt-2" @click="showAll = !showAll">
      {{ showAll ? t('common.collapse') : t('common.sidebar.showMore', { n: fmtInt(rows.length - shown.length) }) }}
    </button>
  </DashCard>
</template>
