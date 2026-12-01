<script setup lang="ts">
// 项目筛选：空值是整个账号。列出来的只有这个访问者能单独打开的项目；
// 地址里写着一个不在列表里的名字时也把它列出来，不然看不出现在选的是什么
import SelectMenu from 'harl-ui/SelectMenu.vue'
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
const options = computed(() => {
  const listed = props.projects.map((p) => ({ value: p, label: p }))
  const unlisted = selected.value && !props.projects.includes(selected.value) ? [{ value: selected.value, label: selected.value }] : []
  return [{ value: '', label: t('projects.all') }, ...unlisted, ...listed]
})
</script>

<template>
  <SelectMenu v-model="selected" class="project-picker" icon="i-jannchie-folder" :options="options" :label="t('projects.label')" :set="!!selected" />
</template>

<style scoped>
.project-picker {
  max-width: 14rem;
}
</style>
