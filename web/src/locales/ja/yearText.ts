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
  persona: {
    commander: { name: '司令官', line: '1 セッションあたり平均 {n} 体のサブエージェントを起動。' },
    marathoner: { name: '長距離ランナー', line: '長さが上位 1 割のセッションで、エージェントは {n} 時間以上作業。' },
    sprinter: { name: '短距離ランナー', line: '活動日あたり平均 {n} セッション。大半は数分で終了。' },
    nightOwl: { name: '夜型', line: '{n} のターンが 0 時から 5 時の間に開始。' },
    weekendWarrior: { name: '週末派', line: '{n} のターンが週末に開始。' },
    polyglot: { name: '多刀流', line: '年間 {n} 種類のモデルを使用。特定のモデルへの偏りはなし。' },
    loyalist: { name: '一途', line: 'tokens の {n} が同じモデル。' },
    backseatDriver: { name: '助手席の監督', line: '100 ターンあたり {n} 回、途中で指示や中断。' },
    shellWizard: { name: 'コマンドライン派', line: 'ツール呼び出しの {n} がシェル。' },
    streaker: { name: '皆勤賞', line: '最長 {n} 日連続で使用。' },
    steady: { name: 'バランス型', line: '突出した使い方の傾向はなし。' },
  },
  chronotype: {
    earlyBird: '朝型',
    daytime: '日中型',
    evening: '夕方型',
    nightOwl: '夜型',
    aroundTheClock: '24 時間型',
  },
} satisfies typeof zh
