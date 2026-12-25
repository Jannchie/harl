export default {
  /** 年轮下面的说明，和圈上没有变淡的线对应 */
  heavyDays: '突出显示的 {n} 天占全年 tokens 的一半',
  unit: {
    copies: '{n} 部',
    days: '{n} 天',
    years: '{n} 年',
    agents: '{n} 个 agent',
    times: '{n} 次',
  },
  fact: {
    novels: '《战争与和平》，按输出的词数折算',
    typing: '手动输入全部输出所需的时间，按每分钟 40 个英文词计',
    workdays: 'agent 工作量，按每天 8 小时折算',
    parallel: '活跃日的平均并行数',
    gitRuns: '执行 git 命令',
    failures: '工具调用失败，占全部调用的 {rate}',
    compactions: '上下文压缩',
    interrupts: '手动中断',
    reviewsBlocked: '被 auto 模式拦截，共审查 {total} 次',
    searches: '调用搜索工具',
    edits: '调用编辑工具',
  },
  chronotype: {
    earlyBird: '早起型',
    daytime: '白天型',
    evening: '傍晚型',
    nightOwl: '夜猫型',
    aroundTheClock: '全天候',
  },
}
