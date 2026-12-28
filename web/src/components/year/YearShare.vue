<script setup lang="ts">
// 分享年度报告：选版式、配色和要不要露出费用，预览就是最后导出的那张图。
import { RButton, RDialog, RSegmented, RSwitch, useToast } from '@roku-ui/vue'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { LOCALES, locale } from '../../i18n'
import { fmtBig } from '../../lib/format'
import { scheme } from '../../lib/scheme'
import { drawYearCard, yearCardBlob } from '../../lib/yearCard'
import type { CardOptions, YearReport } from '../../lib/yearTypes'

const props = defineProps<{ report: YearReport }>()
const open = defineModel<boolean>('open', { required: true })
const { t } = useI18n()
const toast = useToast()

const options = reactive<CardOptions>({ format: 'long', scheme: scheme.value, locale: locale.value, showCost: true })
const canvas = ref<HTMLCanvasElement | null>(null)
const failed = ref(false)
const busy = ref<'download' | 'copy' | null>(null)

const formats = computed(() => [
  { value: 'long' as const, label: t('yearCard.dialog.long') },
  { value: 'portrait' as const, label: t('yearCard.dialog.portrait') },
  { value: 'landscape' as const, label: t('yearCard.dialog.landscape') },
])
const schemes = computed(() => [
  { value: 'dark' as const, label: t('yearCard.dialog.dark') },
  { value: 'light' as const, label: t('yearCard.dialog.light') },
])

/** 画完才知道长图有多高 */
const size = ref({ w: 0, h: 0 })
const previewLabel = computed(() => {
  const r = props.report
  const summary = `${fmtBig(r.totals.tokens)} ${t('yearCard.tokens')}`
  return t('yearCard.dialog.preview', { year: r.year, size: `${size.value.w} × ${size.value.h}`, summary })
})

const long = computed(() => options.format === 'long')
/** 长图的预览下面还有没有：有就把底边淡出去，不然看着像图被截断了 */
const below = ref(false)
const box = ref<HTMLElement | null>(null)
function measure() {
  const el = box.value
  below.value = !!el && el.scrollHeight - el.scrollTop - el.clientHeight > 8
}

const languages = LOCALES.map((l) => ({ value: l.id, label: l.label }))

// 每次打开都从页面的配色和语言开始
watch(open, (on) => {
  if (!on) return
  options.scheme = scheme.value
  options.locale = locale.value
})

let run = 0
async function preview() {
  const mine = ++run
  await nextTick()
  if (!open.value || !canvas.value || mine !== run) return
  try {
    await drawYearCard(canvas.value, props.report, { ...options })
    if (mine !== run) return
    size.value = { w: canvas.value.width, h: canvas.value.height }
    failed.value = false
    await nextTick()
    measure()
  } catch (e) {
    console.error(e)
    if (mine === run) failed.value = true
  }
}
watch([open, () => props.report, () => ({ ...options })], preview, { immediate: true })

const fail = (message: string) => toast.show({ message, tone: 'danger', icon: 'i-jannchie-alert-circle', key: 'year-share' })
const done = (message: string) => toast.show({ message, tone: 'success', icon: 'i-jannchie-check', key: 'year-share' })

async function download() {
  if (busy.value) return
  busy.value = 'download'
  try {
    const name = options.format === 'landscape' ? `harl-${props.report.year}-landscape.png` : `harl-${props.report.year}.png`
    const url = URL.createObjectURL(await yearCardBlob(props.report, { ...options }))
    const a = document.createElement('a')
    a.href = url
    a.download = name
    a.click()
    // 立刻撤销的话，有的浏览器还没开始读
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    done(t('yearCard.dialog.downloaded'))
  } catch (e) {
    console.error(e)
    fail(t('yearCard.dialog.downloadFailed'))
  } finally {
    busy.value = null
  }
}

// 局域网里用 http 打开时没有剪贴板接口，按钮就不出现
const canCopy = typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard?.write === 'function'

async function copy() {
  if (busy.value) return
  busy.value = 'copy'
  try {
    // 传 Promise 而不是等画完：Safari 要求 write 就在点击的那一刻调用
    const blob = yearCardBlob(props.report, { ...options })
    // write 若先失败，画图的错误就没人接了
    blob.catch(() => undefined)
    let item: ClipboardItem
    try {
      item = new ClipboardItem({ 'image/png': blob })
    } catch {
      // 旧浏览器的 ClipboardItem 只收 Blob
      item = new ClipboardItem({ 'image/png': await blob })
    }
    await navigator.clipboard.write([item])
    done(t('yearCard.dialog.copied'))
  } catch (e) {
    console.error(e)
    fail(t('yearCard.dialog.copyFailed'))
  } finally {
    busy.value = null
  }
}
</script>

<template>
  <RDialog v-model:open="open" size="xl" :title="t('yearCard.dialog.title', { year: report.year })" :close-label="t('yearCard.dialog.close')">
    <div class="flex flex-col gap-6 md:flex-row">
      <!-- 宽屏上高度固定：换版式时对话框不跳，按钮留在鼠标下面 -->
      <div
        ref="box"
        class="min-w-0 flex flex-1 justify-center md:h-[min(62dvh,40rem)]"
        :class="long ? ['items-start overflow-y-auto rounded-lg max-md:max-h-[50dvh] md:mx-auto md:max-w-104 kbd-ring', { 'long-fade': below }] : 'items-center'"
        :tabindex="long ? 0 : undefined"
        @scroll.passive="measure"
      >
        <p v-if="failed" class="m-0 text-sm ink-danger" role="alert">{{ t('yearCard.dialog.drawFailed') }}</p>
        <!-- 高度跟着窗口收：底下的按钮要一直看得见。长图收进去就看不清了，放大些滚动着看 -->
        <canvas
          v-show="!failed"
          ref="canvas"
          role="img"
          :aria-label="previewLabel"
          class="block h-auto border border-line rounded-lg"
          :class="long ? 'w-full' : 'max-h-[min(62dvh,40rem)] max-w-full w-auto'"
        />
      </div>
      <div class="flex shrink-0 flex-col gap-4 md:w-64">
        <div class="flex flex-col gap-1.5">
          <span class="text-xs ink-muted" aria-hidden="true">{{ t('yearCard.dialog.format') }}</span>
          <RSegmented v-model="options.format" wide :options="formats" :label="t('yearCard.dialog.format')" />
        </div>
        <div class="flex flex-col gap-1.5">
          <span class="text-xs ink-muted" aria-hidden="true">{{ t('yearCard.dialog.scheme') }}</span>
          <RSegmented v-model="options.scheme" wide :options="schemes" :label="t('yearCard.dialog.scheme')" />
        </div>
        <div class="flex flex-col gap-1.5">
          <span class="text-xs ink-muted" aria-hidden="true">{{ t('yearCard.dialog.language') }}</span>
          <RSegmented v-model="options.locale" wide :options="languages" :label="t('yearCard.dialog.language')" />
        </div>
        <div v-if="report.totals.cost_usd > 0" class="form-row">
          <div class="form-row__text">
            <p class="form-row__label">{{ t('yearCard.dialog.cost') }}</p>
          </div>
          <RSwitch v-model="options.showCost" :label="t('yearCard.dialog.cost')" />
        </div>
      </div>
    </div>
    <template #footer>
      <RButton v-if="canCopy" icon="i-jannchie-copy" :loading="busy === 'copy'" :disabled="failed" @click="copy">{{ t('yearCard.dialog.copy') }}</RButton>
      <RButton variant="primary" icon="i-jannchie-download" :loading="busy === 'download'" :disabled="failed" @click="download">{{ t('yearCard.dialog.download') }}</RButton>
    </template>
  </RDialog>
</template>

<style scoped>
.long-fade {
  mask-image: linear-gradient(to bottom, #000 calc(100% - 7rem), transparent);
}
</style>
