import type zh from '../zh-CN/yearText'

export default {
  unit: {
    copies: '{n} 冊分',
    days: '{n} 日',
    years: '{n} 年',
    agents: '{n} 体',
    times: '{n} 回',
  },
  fact: {
    novels: '『戦争と平和』の語数換算',
    typing: '全出力の手入力時間（毎分 40 語）',
    workdays: '作業量（1 日 8 時間）',
    parallel: '活動日の平均並行数',
    gitRuns: 'git コマンドの実行',
    compactions: 'コンテキストの圧縮',
    interrupts: '手動での中断',
    reviewsBlocked: 'auto モードでブロック',
    searches: '検索ツールの呼び出し',
    edits: '編集ツールの呼び出し',
  },
} satisfies typeof zh
