import type zh from '../zh-CN/yearText'

export default {
  /** 年轮下面的说明，和圈上没有变淡的线对应 */
  heavyDays: '強調した {n} 日で年間 tokens の半分',
  unit: {
    copies: '{n} 冊分',
    days: '{n} 日',
    years: '{n} 年',
    agents: '{n} 体',
    times: '{n} 回',
  },
  fact: {
    novels: '『戦争と平和』に換算した出力の語数',
    typing: '全出力を手で入力するのにかかる時間（毎分 40 語）',
    workdays: 'エージェントの作業量（1 日 8 時間換算）',
    parallel: '活動日の平均並行数',
    gitRuns: 'git コマンドの実行',
    failures: 'ツール呼び出しの失敗。全体の {rate}',
    compactions: 'コンテキストの圧縮',
    interrupts: '手動での中断',
    reviewsBlocked: 'auto モードによるブロック。審査は計 {total} 回',
    searches: '検索ツールの呼び出し',
    edits: '編集ツールの呼び出し',
  },
  chronotype: {
    earlyBird: '朝型',
    daytime: '日中型',
    evening: '夕方型',
    nightOwl: '夜型',
    aroundTheClock: '24 時間型',
  },
} satisfies typeof zh
