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
  persona: {
    commander: { name: 'The Commander', line: '{n} subagents per session on average.' },
    marathoner: { name: 'The Marathoner', line: 'In the longest tenth of sessions, agents worked for at least {n} hours.' },
    sprinter: { name: 'The Sprinter', line: '{n} sessions per active day on average, most of them over in minutes.' },
    nightOwl: { name: 'The Night Owl', line: '{n} of turns start between midnight and 5 am.' },
    weekendWarrior: { name: 'The Weekender', line: '{n} of turns start on a weekend.' },
    polyglot: { name: 'The Polyglot', line: '{n} models used this year, with no single favorite.' },
    loyalist: { name: 'The Loyalist', line: '{n} of tokens went to one model.' },
    backseatDriver: { name: 'The Backseat Driver', line: '{n} messages or interruptions mid-turn per 100 turns.' },
    shellWizard: { name: 'The Shell User', line: '{n} of tool calls are shell commands.' },
    streaker: { name: 'The Streak Keeper', line: 'Longest streak: {n} days in a row.' },
    steady: { name: 'The All-Rounder', line: 'No single habit stands out.' },
  },
  chronotype: {
    earlyBird: 'Early bird',
    daytime: 'Daytime',
    evening: 'Evening',
    nightOwl: 'Night owl',
    aroundTheClock: 'Around the clock',
  },
} satisfies typeof zh
