import type zh from '../zh-CN/yearText'

export default {
  unit: {
    copies: '{n} copy | {n} copies',
    days: '{n} day | {n} days',
    years: '{n} year | {n} years',
    agents: '{n} agent | {n} agents',
    times: '{n} time | {n} times',
  },
  fact: {
    novels: 'of War and Peace',
    typing: 'to type the output at 40 words a minute',
    workdays: 'of agent work, 8 h each',
    parallel: 'at once on an active day',
    gitRuns: 'git was run',
    compactions: 'context compacted',
    interrupts: 'interrupted by hand',
    reviewsBlocked: 'blocked by auto mode',
    searches: 'a search tool was called',
    edits: 'an edit tool was called',
  },
} satisfies typeof zh
