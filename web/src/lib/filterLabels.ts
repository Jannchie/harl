import { i18n } from '../i18n'

/** 超过这么多选项才给过滤框 */
const SEARCH_THRESHOLD = 8

/**
 * RMultiSelect 自己不画字：维度名（「Agent」「模型」）做占位和读屏名，
 * 搜索框、无结果、清除的文字都从这里来。选项少时不给搜索框
 */
export function filterLabels(label: string, count: number) {
  const t = i18n.global.t
  return {
    label,
    placeholder: label,
    searchLabel: count > SEARCH_THRESHOLD ? t('common.multiSelect.search', { label }) : undefined,
    emptyLabel: t('common.multiSelect.noMatch', { label }),
    clearLabel: t('common.multiSelect.clear'),
  }
}
