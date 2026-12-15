// 工具类这一层。设计 token 和共用的组件类（.input、.popover、.segmented……）在 roku-ui（@roku-ui/vue），和云端是同一份；
// 这里的 shortcut 是本地页面上反复出现的组合，颜色全部读那一套 token，不写死色值。
import { presetRoku } from '@roku-ui/vue/uno'
import { defineConfig, presetTypography, presetWind4 } from 'unocss'

/**
 * 仪表盘的断点（`@md:`、`@max-md:`）看正文这一栏的宽度，不看窗口：侧栏要占掉近 300px，
 * 窗口 768 宽时正文只剩四百多。容器是 Dashboard 里包着所有卡片的那层
 */
const CONTAINER = { sm: '36rem', md: '40rem', lg: '48rem', xl: '56rem' }

export default defineConfig({
  content: {
    pipeline: {
      // ts 模块里写的类名（工具图标表等）也要扫到
      include: [/\.(vue|[jt]sx|html)($|\?)/, /\/src\/.+\.[jt]s($|\?)/],
    },
  },
  variants: [
    // `@max-md:`：容器窄于 md。预设只有 `@md:`（不窄于），断点同 theme.container
    {
      name: '@max',
      match(matcher) {
        const m = /^@max-(sm|md|lg|xl):/.exec(matcher)
        if (!m) return
        return {
          matcher: matcher.slice(m[0].length),
          handle: (input, next) => next({ ...input, parent: `${input.parent ? `${input.parent} $$ ` : ''}@container (width < ${CONTAINER[m[1] as keyof typeof CONTAINER]})` }),
        }
      },
    },
  ],
  theme: {
    container: CONTAINER,
    // 字体栈只在 roku-ui 的 tokens.css 定义
    font: {
      sans: 'var(--font-sans)',
      mono: 'var(--font-mono)',
    },
    // 跟着 token 走，深浅色在那边一处定
    colors: {
      // 页面面板
      ground: 'var(--surface)',
      // 外壳的底色：侧栏
      rail: 'var(--bg)',
      elevated: 'var(--pop)',
      line: 'var(--line)',
      // 图形里的蓝（pfh 的标识色、链接）。界面本身的强调是中性的，见 --accent
      accent: 'var(--info)',
      danger: 'var(--danger)',
      warning: 'var(--warning)',
      ok: 'var(--success)',
      ink: {
        DEFAULT: 'var(--text)',
        strong: 'var(--text)',
        muted: 'var(--text-2)',
        soft: 'var(--text-3)',
        accent: 'var(--info)',
        danger: 'var(--danger)',
        warning: 'var(--warning)',
        success: 'var(--success)',
        selected: 'var(--text)',
      },
    },
  },
  shortcuts: {
    'max-w-chat': 'max-w-760px',
    'leading-chat': 'leading-[1.7]',
    'chat-text': 'text-sm',
    'chat-prose':
      'max-w-none prose prose-neutral prose-code:text-sm prose-h1:text-xl prose-h2:text-lg prose-h3:text-base prose-h3:font-semibold prose-h4:text-base [&>*]:mt-0 dark:prose-invert prose-code:after:content-none prose-code:before:content-none',
    'page-ground': 'bg-ground',
    // 叠一层：卡片、卡片里的小块。半透明（--tint 在 src/style.css，本地自己的那一层），所以套几层都分得开
    surface: 'bg-[var(--tint)]',
    'surface-hover': 'hover:bg-[var(--tint-hover)]',
    'surface-strong': 'bg-[var(--tint-strong)]',
    'ink-muted': 'text-ink-muted',
    'ink-strong': 'text-ink-strong',
    'ink-soft': 'text-ink-soft',
    'ink-danger': 'text-ink-danger',
    'ink-warning': 'text-ink-warning',
    'ink-accent': 'text-ink-accent',
    'ink-success': 'text-ink-success',
    // 状态色的淡底（错误条、失败标记、成功药丸）
    'danger-soft': 'bg-[var(--danger-soft)]',
    'ok-soft': 'bg-[var(--success-soft)]',
    // 焦点环本身是 tokens.css 里全局的 :focus-visible；这两个只管它离元素多远（滚动容器会裁掉画在盒子外面的环）。
    // 名字不能以 focus- 开头：UnoCSS 会把它读成 focus: 变体
    'kbd-ring': 'focus-visible:outline-offset-1',
    'kbd-ring-flush': 'focus-visible:-outline-offset-2',
    'transition-quick': 'transition-all duration-150',
    // 小块的按钮（筛选、计数）。几个互斥的选项用 roku-ui 的 RSegmented
    segment: 'flex items-center gap-1.5 rounded-md px-2.5 py-0.5 text-xs kbd-ring transition-quick',
    // 浮层（.popover）里的一行；浮层上控件的填充色自己会高两档
    'menu-item':
      'w-full flex items-center gap-2 rounded-md border-0 bg-transparent px-2 py-1.5 text-left text-[13px] text-ink-muted hover:bg-[var(--fill)] hover:text-ink kbd-ring',
    // 生效的筛选、选中的小块：和分段里选中的那个一个填充色
    'pill-selected': 'bg-[var(--fill-active)] text-ink',
    // 侧栏的一行（导航、会话）：当前所在的那行是一块填充，不用强调色（选中不是状态）
    'rail-item': 'flex items-center rounded-lg py-1.5 text-left kbd-ring transition-colors duration-150',
    'rail-item-idle': 'ink-muted hover:bg-[var(--fill)] hover:text-ink',
    // 侧栏列表末尾的「再显示 N 个」
    'rail-more': 'w-full rounded-lg border-0 bg-transparent py-1 pl-8 text-left text-xs ink-soft hover:bg-[var(--fill)] kbd-ring hover:text-ink',
    'row-selected': 'bg-[var(--fill-hover)] text-ink font-medium',
    // 展开的行把自己那一行钉在顶上；--pin-top 是上面已经钉着的东西（会话页的头）
    'row-pin': 'sticky top-[var(--pin-top,0px)] z-2 page-ground',
    'fold-chevron': 'h-3.5 w-3.5 shrink-0 ink-muted transition-transform duration-150',
    'meter-track': 'overflow-hidden rounded-full bg-[var(--groove)]',
    'meter-fill': 'block h-full rounded-full',
    // 会变的数字：正文字体 + 等宽数位（宽度稳定）。等宽字体只给代码、ID、路径、URL、键帽这类要逐字符对齐的东西（font-mono）
    num: 'tabular-nums',
    'row-action':
      'shrink-0 opacity-0 transition-quick group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100',
    'payload-block':
      'm-0 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--tint)] p-2.5 text-xs font-mono',
    'icon-button-base':
      'flex items-center justify-center rounded-md border-0 bg-transparent ink-soft hover:bg-[var(--fill-hover)] hover:text-ink kbd-ring transition-quick',
    'icon-button': 'h-8 w-8 icon-button-base',
    'icon-button-sm': 'h-7 w-7 icon-button-base',
    // 仪表盘的一块：和云端的 .panel 同一个形状（12px 圆角，比页面面板亮一档）
    card: 'rounded-xl surface p-4',
    'card-title': 'flex items-center gap-2 text-sm font-medium text-ink',
  },
  presets: [
    presetWind4({
      dark: {
        dark: '[data-scheme="dark"]',
        light: '[data-scheme="light"]',
      },
    }),
    presetRoku(),
    // preset 自带的灰（序号、图注、引文是 neutral-400/500）对比度不够，文字类的颜色指到 token。
    // token 自己会随深浅色切换，所以 invert 那一半填同一个值
    presetTypography({
      colorScheme: Object.fromEntries(
        Object.entries({
          body: '--text',
          headings: '--text',
          lead: '--text-2',
          links: '--info',
          bold: '--text',
          counters: '--text-3',
          quotes: '--text-2',
          captions: '--text-3',
          code: '--text',
          kbd: '--text',
        }).map(([k, v]) => [k, [`var(${v})`, `var(${v})`]]),
      ),
      cssExtend: {
        code: { fontFamily: 'inherit' },
      },
    }),
  ],
})
