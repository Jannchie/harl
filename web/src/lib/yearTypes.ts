// 年度报告的数据形状。由 lib/yearReport.ts 从一整年的 PricedSummary 算出来，页面（views/YearReport.vue）
// 和分享图（lib/yearCard.ts）都只读它，不再碰 summary：两处的数字一定对得上。
// 这里只有数据，不带界面文案。会话标题、项目名和路径一概不放进来：整份报告都可能被截图发出去。
import type { Provider } from '../api'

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
}

/** 时段类型：按各小时的 turn 数判 */
export type Chronotype = 'earlyBird' | 'daytime' | 'evening' | 'nightOwl' | 'aroundTheClock'

/** 性格：每人恰好一个，从数据里最突出的一点来 */
export type PersonaId =
  | 'commander' // 大量派子 agent
  | 'marathoner' // 单个会话特别长、压缩多
  | 'sprinter' // 会话多而短
  | 'nightOwl' // 深夜占比高
  | 'weekendWarrior' // 周末占比高
  | 'polyglot' // 用了很多模型 / harness
  | 'loyalist' // 几乎只用一个模型
  | 'backseatDriver' // 打断、插话多
  | 'shellWizard' // shell 调用占比高
  | 'streaker' // 连续天数长
  | 'steady' // 都不突出

/** value 是判成这一种的那个数，含义见 yearReport.ts 的 pickPersona；steady 没有 */
export interface Persona {
  id: PersonaId
  value: number
}

/** 趣味换算。值是换算后的数，怎么说由文案定；数据不够（会得出 0.0x 这种没意思的数）就不放进来 */
export interface FunFact {
  id: FunFactId
  value: number
  /** 文案里要用的第二个数，含义见各 id 的说明 */
  extra?: number
}
export type FunFactId =
  | 'novels' // 输出 tokens 折成几部《战争与和平》
  | 'typing' // 输出按每分钟 40 词打字，不停歇要几天
  | 'workdays' // agent 干活时间折成几个 8 小时工作日
  | 'parallel' // agent 干活时间 ÷ 有活动的日子的 24 小时：平均同时有几个 agent 在跑（≥1 才有意思）
  | 'gitRuns' // 跑了几次 git
  | 'failures' // 工具失败次数；extra 是失败率 0–1
  | 'compactions' // 上下文塞满压缩了几次
  | 'interrupts' // 按了几次停
  | 'reviewsBlocked' // auto 模式拦下几次；extra 是一共审查几次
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
    /** 价格目录没拉到，费用按内置快照算的 */
    stalePrices: boolean
    /** 模型时间 + 工具时间，不含等人回答的 */
    active_ms: number
    activeDays: number
    projects: number
    models: number
    linesAdded: number
    linesRemoved: number
  }
  /** 1 月 1 日到 12 月 31 日，每天一项；没到的日子也在（全 0） */
  days: YearDay[]
  /** 恰好 12 项 */
  months: YearMonth[]
  streak: {
    /** 最长连续活跃；没有活动是 null */
    longest: { days: number; from: string; to: string } | null
    /** 最长的空档（夹在两个活跃日之间的）；没有是 null */
    longestBreak: { days: number; from: string; to: string } | null
  }
  busiestDay: YearDay | null
  /** 最忙那天的 tokens 比年初这一段加起来还多：从第一个活跃日起能抵到哪天，days 是其中的活跃天数。抵不了几天就是 null */
  busiestOutweighs: { from: string; to: string; days: number } | null
  /** 用得最多的若干天，加起来刚够全年 tokens 的一半，按日期排。用量分散、说不上集中时是空的 */
  heavyDays: string[]
  rhythm: {
    /** 24 项，各小时开始的 turn 数 */
    hours: number[]
    /** 7 项，0 = 周一 */
    weekdays: number[]
    peakHour: number
    peakWeekday: number
    /** 0–5 点的 turn 占比 */
    nightShare: number
    weekendShare: number
    chronotype: Chronotype
  }
  /** 各榜按 value 从大到小，最多 5 项 */
  models: Ranked[]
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
  persona: Persona
}

/** 年轮：一年的每天是一圈上的一根线，长度是当天 tokens，颜色是当天主要的 provider。页面和分享图画的是同一个 */
export interface RingBar {
  date: string
  /** 从 12 点方向顺时针的弧度 */
  angle: number
  /** 0–1，0 是没有活动 */
  length: number
  provider: Provider | null
  /** 不在 heavyDays 里，画淡一点；没有 heavyDays 时都是 false */
  faint: boolean
}

/** 分享图的选项 */
export interface CardOptions {
  /** 竖版 1080×1440 适合手机和社交平台，横版 1200×630 适合链接预览 */
  format: 'portrait' | 'landscape'
  scheme: 'dark' | 'light'
  showCost: boolean
}
