<script setup lang="ts">
// 项目筛选：空值是整个账号。列出来的只有这个访问者能单独打开的项目；
// 地址里写着一个不在列表里的名字时也把它列出来，不然下拉框里看不出现在选的是什么
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ projects: string[] }>()
const model = defineModel<string>({ required: true })
const { t } = useI18n()

// 项目名不分大小写：地址里写的是 HARL，选中的还是列表里的 harl
const selected = computed({
  get: () => props.projects.find((p) => p.toLowerCase() === model.value.toLowerCase()) ?? model.value,
  set: (v: string) => (model.value = v),
})
const unlisted = computed(() => (selected.value && !props.projects.includes(selected.value) ? selected.value : ''))
</script>

<template>
  <select v-model="selected" class="input project-picker" :class="{ 'is-set': selected }" :aria-label="t('projects.label')">
    <option value="">{{ t('projects.all') }}</option>
    <option v-if="unlisted" :value="unlisted">{{ unlisted }}</option>
    <option v-for="p in projects" :key="p" :value="p">{{ p }}</option>
  </select>
</template>

<style scoped>
.project-picker {
  width: auto;
  max-width: 14rem;
  min-height: 2rem;
  color: var(--text-2);
}

/* 选了项目时它是当前的筛选：和分段里选中的那个一个填充色 */
.project-picker.is-set {
  background: var(--fill-active);
  color: var(--text);
}
</style>
