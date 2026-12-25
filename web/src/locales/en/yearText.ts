import type zh from '../zh-CN/yearText'

export default {
  /** 年轮下面的说明，和圈上没有变淡的线对应 */
  heavyDays: '{n} highlighted day: half of the year’s tokens | {n} highlighted days: half of the year’s tokens',
  unit: {
    copies: '{n} copy | {n} copies',
    days: '{n} day | {n} days',
    years: '{n} year | {n} years',
    agents: '{n} agent | {n} agents',
    times: '{n} time | {n} times',
  },
  fact: {
    novels: 'of War and Peace, by output word count',
    typing: 'to type the whole output by hand, at 40 words a minute',
    workdays: 'of agent work, counted as eight-hour days',
    parallel: 'running in parallel on an active day, on average',
    gitRuns: 'git was run',
    failures: 'a tool call failed, {rate} of all calls',
    compactions: 'the context was compacted',
    interrupts: 'a turn was interrupted by hand',
    reviewsBlocked: 'auto mode blocked an action, out of {total} reviews',
    searches: 'a search tool was called',
    edits: 'an edit tool was called',
  },
  chronotype: {
    earlyBird: 'Early bird',
    daytime: 'Daytime',
    evening: 'Evening',
    nightOwl: 'Night owl',
    aroundTheClock: 'Around the clock',
  },
} satisfies typeof zh
