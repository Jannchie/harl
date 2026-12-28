// 年度报告的数据形状。由 lib/yearReport.ts 从一整年的 PricedSummary 算出来，页面（views/YearReport.vue）
// 和分享图（lib/yearCard.ts）都只读它，不再碰 summary：两处的数字一定对得上。
// 这里只有数据，不带界面文案。会话标题、项目名和路径一概不放进来：整份报告都可能被截图发出去。
import type { Provider } from '../api'
import type { Locale } from '../i18n'

/** 一天：没有活动的日子也在，全是 0 */
export interface YearDay {
  /** 本地日期 YYYY-MM-DD */
  date: string
  turns: number
  tokens: number
  /** 模型时间 + 工具时间 */
  active_ms: number
  /** 这天 tokens 最多的 provider；没有活动是 null */
  provider: Provider | null
}

/** 一个会话，星图上的一颗星 */
export interface YearStar {
  /** 哪天开始的，本地日期 YYYY-MM-DD */
  date: string
  /** 开始的时刻在一年里的位置：从 12 点方向顺时针的弧度 */
  angle: number
  /** 几点开始的，0–24，带小数 */
  hour: number
  /** tokens 的平方根，最大的会话是 1 */
  size: number
  provider: Provider
}

export interface YearMonth {
  /** 1–12 */
  month: number
  tokens: number
  /** 这个月 tokens 最多的模型（原始 id，展示名用 pricing.ts 的 modelLabel） */
  topModel: string | null
}

export interface Ranked {
  /** 原始名字：模型 id、工具名、程序名、skill 名、provider、语言 */
  name: string
  /** 排名用的数：模型和 provider 是 tokens，语言是新增行数，其余是次数 */
  value: number
  /** 占全部的比例，0–1 */
  share: number
}

/** 一个会话的纪录；只说哪天开始的，要看是哪个会话就点进去 */
export interface SessionRecord {
  id: string
  /** 本地日期 YYYY-MM-DD */
  date: string
  value: number
  /** 只有导入的统计，没有会话页 */
  imported?: boolean
}

/** 趣味换算。值是换算后的数，怎么说由文案定；数据不够（会得出 0.0x 这种没意思的数）就不放进来 */
export interface FunFact {
  id: FunFactId
  value: number
}
export type FunFactId =
  | 'novels' // 输出 tokens 折成几部《战争与和平》
  | 'typing' // 输出按每分钟 40 词打字，不停歇要几天
  | 'workdays' // agent 干活时间折成几个 8 小时工作日
  | 'parallel' // agent 干活时间 ÷ 有活动的日子的 24 小时：平均同时有几个 agent 在跑（≥1 才有意思）
  | 'gitRuns' // 跑了几次 git
  | 'compactions' // 上下文塞满压缩了几次
  | 'interrupts' // 按了几次停
  | 'reviewsBlocked' // auto 模式拦下几次
  | 'searches' // 搜索类工具调用次数
  | 'edits' // 编辑类工具调用次数

export interface YearReport {
  year: number
  /** 这一年还没过完（今天就在这一年里） */
  ongoing: boolean
  /** 报告覆盖到哪天（含）：过完的年是 12-31，没过完是今天 */
  through: string
  totals: {
    sessions: number
    /** 其中由别的会话派出来的 */
    subagents: number
    turns: number
    toolCalls: number
    tokens: number
    outputTokens: number
    cost_usd: number
    /** 没有价格的模型的 tokens，费用里不含 */
    unpricedTokens: number
    /** 没留下用量的 provider，合计的 tokens 和费用里没有它们 */
    withoutUsage: string[]
    /** 价格目录没拉到，费用按内置快照算的 */
    stalePrices: boolean
    /** 模型时间 + 工具时间，不含等人回答的 */
    active_ms: number
    /** 没有时间记录、没算进 active_ms 的步占几成，0–1 */
    untimed: number
    activeDays: number
    projects: number
    models: number
    linesAdded: number
    linesRemoved: number
  }
  /** 1 月 1 日到 12 月 31 日，每天一项；没到的日子也在（全 0） */
  days: YearDay[]
  /** 这一年里开始的每个会话，含子 agent */
  stars: YearStar[]
  /** 恰好 12 项 */
  months: YearMonth[]
  streak: {
    /** 最长连续活跃；没有活动是 null */
    longest: { days: number; from: string; to: string } | null
    /** 最长的空档（夹在两个活跃日之间的）；没有是 null */
    longestBreak: { days: number; from: string; to: string } | null
  }
  busiestDay: YearDay | null
  /** 最忙那天的 tokens 比年初这一段加起来还多：从第一个活跃日起能抵到哪天。抵不了几天就是 null */
  busiestOutweighs: { from: string; to: string } | null
  rhythm: {
    /** 24 项，各小时开始的 turn 数 */
    hours: number[]
    /** 7 项，0 = 周一 */
    weekdays: number[]
    peakHour: number
    /** 最闲的那几个小时从几点结束 */
    quietUntil: number
    peakWeekday: number
  }
  /** 各榜按 value 从大到小，最多 5 项 */
  models: Ranked[]
  /** 没留下用量的排在最后，value 是 0：星图上有它们的颜色 */
  providers: Ranked[]
  tools: Ranked[]
  /** shell 程序：解析命令得来的，去掉了不像程序名的 */
  programs: Ranked[]
  skills: Ranked[]
  /** 按新增行数从大到小，最多 5 种；认不出语言的不上榜，但算在分母里 */
  languages: Ranked[]
  /** 每个模型第一次出现在这一年的哪天，按日期排；太多时只留用得最多的 8 个 */
  debuts: { model: string; date: string }[]
  records: {
    /** 干活时间最长的会话，value 是 ms */
    longest: SessionRecord | null
    /** tokens 最多的会话 */
    biggest: SessionRecord | null
    /** 派出子 agent 最多的会话，value 是个数 */
    mostAgents: SessionRecord | null
    /** 单轮干活时间最长，value 是 ms */
    longestTurn: SessionRecord | null
  }
  /** 从有意思到没意思排，最多 6 条 */
  facts: FunFact[]
}

/** 连着几个月 tokens 最多的都是同一个模型，并成一段；中间没有数据的月份 model 是 null */
export interface Reign {
  model: string | null
  /** 从几月到几月（含），1–12 */
  from: number
  to: number
}

/** 分享图的选项 */
export interface CardOptions {
  /** 长图宽 1080、高度随内容，竖版 1080×1440，横版 1200×630 适合链接预览 */
  format: 'long' | 'portrait' | 'landscape'
  scheme: 'dark' | 'light'
  /** 图里的语言，可以和界面不同 */
  locale: Locale
  showCost: boolean
}
