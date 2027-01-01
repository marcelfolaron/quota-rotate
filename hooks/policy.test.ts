import { describe, expect, test } from 'claude-code/testing'

import type { AccountUsage, Snapshot } from '../types'
import {
  accountNameOf,
  bindingPercent,
  clampThreshold,
  effectivePercent,
  END_HELD_EXIT,
  END_SESSION_SCRIPT,
  endedTaskIds,
  endSessionArgv,
  formatReset,
  handoffLauncherPid,
  heldJobs,
  isKnownFull,
  isLimitMessage,
  isOutOfModel,
  isSdkSession,
  isStale,
  isUsableNext,
  jobKindOf,
  jobKindOfTask,
  leavesWork,
  limitedModelOf,
  limitTextOf,
  matchAccount,
  modelLimitUntil,
  namesOfLogin,
  NO_WORK,
  ownRelayPid,
  ownsHandoff,
  parseToolShells,
  pickNext,
  pipeClearAt,
  probeArgv,
  probeVerdict,
  rankCandidates,
  relaySignalArgv,
  sdkEndDelayMs,
  sdkLogPath,
  sdkNextPath,
  startedTaskId,
  takenOver,
  TOOL_SHELLS_SCRIPT,
  withoutTried,
} from './policy'

const NOW = Date.parse('2026-10-09T12:00:00Z')
const LATER = new Date(NOW + 3_600_000).toISOString()
const EARLIER = new Date(NOW - 60_000).toISOString()

function reading(account: string, windows: AccountUsage['windows']): AccountUsage {
  return { version: 1, account, configDir: `/x/${account}`, observedAt: EARLIER, windows }
}

const REGISTRY = {
  work: { configDir: '/x/work' },
  personal: { configDir: '/x/personal' },
  spare: { configDir: '/x/spare' },
  off: { configDir: '/x/off', enabled: false },
}

describe('windows', () => {
  test('a window whose reset has passed counts as empty', async () => {
    expect(effectivePercent({ percentUsed: 80, resetsAt: EARLIER }, NOW)).toBe(0)
    expect(effectivePercent({ percentUsed: 80, resetsAt: LATER }, NOW)).toBe(80)
    expect(effectivePercent({ percentUsed: 80 }, NOW)).toBe(80)
  })

  test('the binding percent is the fullest live window', async () => {
    const usage = reading('work', {
      five_hour: { percentUsed: 30, resetsAt: LATER },
      seven_day: { percentUsed: 91, resetsAt: LATER },
      seven_day_opus: { percentUsed: 99, resetsAt: EARLIER },
    })
    expect(bindingPercent(usage, NOW)).toBe(91)
    expect(bindingPercent(undefined, NOW)).toBe(0)
  })
})

describe('picking the next account', () => {
  test('ranks the emptiest first and leaves out the current and disabled accounts', async () => {
    const snapshot: Snapshot = {
      work: reading('work', { five_hour: { percentUsed: 97, resetsAt: LATER } }),
      personal: reading('personal', { five_hour: { percentUsed: 40, resetsAt: LATER } }),
      spare: reading('spare', { five_hour: { percentUsed: 10, resetsAt: LATER } }),
      off: reading('off', { five_hour: { percentUsed: 0, resetsAt: LATER } }),
    }
    const ranked = rankCandidates(snapshot, REGISTRY, 'work', NOW)
    expect(ranked.map(c => c.account)).toEqual(['spare', 'personal'])
    expect(pickNext(snapshot, REGISTRY, 'work', NOW, 95)).toBe('spare')
  })

  test('an account that is out of the session\'s model is no candidate until that limit resets', async () => {
    const spent = (until: string) => ({ ...reading('spare', { five_hour: { percentUsed: 1, resetsAt: LATER } }), exhaustedModels: { fable: until } })
    const personal = reading('personal', { five_hour: { percentUsed: 40, resetsAt: LATER } })
    const next = (spare: AccountUsage, model?: string) => pickNext({ personal, spare }, REGISTRY, 'work', NOW, 95, model)
    expect(next(spent(LATER), 'claude-fable-5-2')).toBe('personal')
    expect(next(spent(LATER), 'claude-opus-5-6')).toBe('spare')
    expect(next(spent(EARLIER), 'claude-fable-5-2')).toBe('spare')
    expect(next(spent(LATER))).toBe('spare')
    expect(isOutOfModel(undefined, 'claude-fable-5-2', NOW)).toBe(false)
  })

  test('the limit message names a model family, or none for the account\'s own windows', async () => {
    expect(limitedModelOf("You've hit your Fable limit · resets Jan 2, 2027 at 1pm (America/New_York)")).toBe('fable')
    for (const text of ["You've hit your 5-hour limit · resets 3pm", "You've hit your weekly limit · resets 3pm", "You've hit your org's monthly spend limit", '', undefined])
      expect(limitedModelOf(text)).toBeUndefined()
  })

  // Every wording seen in 900 sessions of several plans (Claude Code up to 2.1.358), reset times as written.
  test('a spend limit that names the model whose allowance ended is a limit of that model', async () => {
    const at = 'Jan 6 at 3am (America/New_York)'
    for (const text of [
      `You've hit your Fable limit · resets ${at}`,
      `You've hit your Fable limit · resets ${at}. /model to switch models.`,
      `You've hit your Fable limit · resets ${at}. Switch to another model, or manage usage credits at https://example.com to continue.`,
      `You've hit your org's monthly spend limit · manage it in admin settings on the web · your Fable limit resets ${at}. /model to switch models.`,
      `You've hit your org's monthly spend limit · run /usage-credits to raise it, or visit https://example.com · your Fable limit resets ${at}. Switch to another model to continue.`,
      `You've hit your org's monthly spend limit · run /usage-credits to ask your admin for a higher limit · your Fable limit resets ${at}. Switch to another model to continue.`,
      `You've hit your monthly spend limit · raise it at clau.de/usage-credits · your Fable limit resets ${at}. Switch to another model to continue.`,
      `You've hit your monthly spend limit · your Fable limit resets ${at}. /model to switch models.`,
    ])
      expect(limitedModelOf(text)).toBe('fable')
    for (const whose of ["org's monthly spend", 'monthly spend', 'individual spend'])
      for (const how of ['', ' · run /usage-credits to ask your admin for a higher limit', ' · run /usage-credits to raise it, or visit https://example.com', ' · manage it in admin settings on the web', ' · raise it at clau.de/usage-credits'])
        for (const window of ['', ` · your weekly limit resets ${at}`, ' · your 5-hour limit resets 3pm (America/New_York)'])
          expect(limitedModelOf(`You've hit your ${whose} limit${how}${window}`)).toBeUndefined()
  })

  test('a model limit lasts until the weekly window resets, or five hours when that is not known', async () => {
    expect(modelLimitUntil(reading('work', { seven_day: { percentUsed: 70, resetsAt: LATER } }), NOW)).toBe(LATER)
    const fallback = new Date(NOW + 5 * 3_600_000).toISOString()
    expect(modelLimitUntil(reading('work', { seven_day: { percentUsed: 70, resetsAt: EARLIER } }), NOW)).toBe(fallback)
    expect(modelLimitUntil(undefined, NOW)).toBe(fallback)
  })

  test('with a registry, a reading from an unregistered config dir is never a candidate', async () => {
    const snapshot: Snapshot = {
      default: reading('default', { five_hour: { percentUsed: 0, resetsAt: LATER } }),
      personal: reading('personal', { five_hour: { percentUsed: 40, resetsAt: LATER } }),
    }
    const ranked = rankCandidates(snapshot, { personal: REGISTRY.personal }, 'work', NOW)
    expect(ranked.map(c => c.account)).toEqual(['personal'])
    // No registry at all: readings are all there is.
    expect(rankCandidates(snapshot, {}, 'work', NOW).map(c => c.account)).toEqual(['default', 'personal'])
  })

  test('an account with no reading is a candidate, behind a known-empty one', async () => {
    const snapshot: Snapshot = {
      spare: reading('spare', { five_hour: { percentUsed: 0, resetsAt: LATER } }),
    }
    const ranked = rankCandidates(snapshot, REGISTRY, 'work', NOW)
    expect(ranked[0]).toEqual({ account: 'spare', percent: 0, isKnown: true })
    expect(ranked[1]).toEqual({ account: 'personal', percent: 0, isKnown: false })
  })

  test('refuses a target without enough headroom below the threshold', async () => {
    const snapshot: Snapshot = {
      personal: reading('personal', { five_hour: { percentUsed: 80, resetsAt: LATER } }),
      spare: reading('spare', { five_hour: { percentUsed: 90, resetsAt: LATER } }),
    }
    expect(pickNext(snapshot, { personal: REGISTRY.personal, spare: REGISTRY.spare }, 'work', NOW, 95)).toBeUndefined()
    expect(pickNext(snapshot, { personal: REGISTRY.personal, spare: REGISTRY.spare }, 'work', NOW, 100)).toBe('personal')
  })

  test('a passed reset makes a full account the best candidate again', async () => {
    const snapshot: Snapshot = {
      personal: reading('personal', { five_hour: { percentUsed: 100, resetsAt: EARLIER } }),
      spare: reading('spare', { five_hour: { percentUsed: 50, resetsAt: LATER } }),
    }
    expect(pickNext(snapshot, REGISTRY, 'work', NOW, 95)).toBe('personal')
  })
})

describe('identity and formatting', () => {
  test('derives the account name from the config directory', async () => {
    const home = '/Users/me'
    expect(accountNameOf({ account: 'work', configDir: '/anything', home })).toBe('work')
    expect(accountNameOf({ configDir: '/Users/me/.claude', home })).toBe('default')
    expect(accountNameOf({ configDir: '/Users/me/.claude-accounts/personal/', home })).toBe('personal')
    expect(accountNameOf({ configDir: '/srv/tenant-a', home })).toBe('tenant-a')
    expect(accountNameOf({ home })).toBe('default')
  })

  test('matches a login to its account by email and organization', async () => {
    const accounts = {
      team: { configDir: '/x/team', email: 'me@x.io', orgId: 'org-team' },
      personal: { configDir: '/x/personal', email: 'me@x.io', orgId: 'org-me' },
      other: { configDir: '/x/other', email: 'other@x.io' },
    }
    expect(matchAccount(accounts, { email: 'me@x.io', orgId: 'org-me' })).toBe('personal')
    expect(matchAccount(accounts, { email: 'me@x.io', orgId: 'org-team' })).toBe('team')
    // Same email, two orgs, org unknown: ambiguous, so no match rather than a wrong one.
    expect(matchAccount(accounts, { email: 'me@x.io' })).toBeUndefined()
    // One entry without an org on record matches by email alone.
    expect(matchAccount(accounts, { email: 'other@x.io', orgId: 'whatever' })).toBe('other')
    expect(matchAccount(accounts, { email: 'nobody@x.io' })).toBeUndefined()
  })

  test('a reading is stale when missing or older than the limit', async () => {
    const fresh = reading('a', { five_hour: { percentUsed: 1 } })
    expect(isStale(undefined, NOW, 1000)).toBe(true)
    expect(isStale({ ...fresh, windows: {} }, NOW, 1000)).toBe(true)
    expect(isStale(fresh, NOW, 120_000)).toBe(false)
    expect(isStale(fresh, NOW, 30_000)).toBe(true)
  })

  test('a probe is a process of its own: launcher and session variables unset, the config dir only for a non-default account', async () => {
    const forWork = probeArgv('work', '/x/work', { pluginRoot: '/plug', claudeBin: '/bin/claude' })
    expect(forWork[0]).toBe('env')
    for (const name of ['CLAUDE_CONFIG_DIR', 'QUOTA_ROTATE_HANDOFF', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_BRIDGE_SESSION_ID', 'CLAUDECODE']) {
      expect(forWork[forWork.indexOf(name) - 1]).toBe('-u')
    }
    expect(forWork).toContain('CLAUDE_CONFIG_DIR=/x/work')
    expect(forWork).toContain('QUOTA_ROTATE_PROBE=1')
    expect(forWork).toContain('CLAUDE_CODE_PLUGIN_DIRS=/plug')
    expect(forWork.indexOf('/bin/claude')).toBeGreaterThan(forWork.indexOf('CLAUDE_CODE_PLUGIN_DIRS=/plug'))
    const forDefault = probeArgv('default', undefined)
    expect(forDefault.some(a => a.startsWith('CLAUDE_CONFIG_DIR='))).toBe(false)
    expect(forDefault.some(a => a.startsWith('CLAUDE_CODE_PLUGIN_DIRS='))).toBe(false)
    expect(forDefault.indexOf('-p')).toBeGreaterThan(forDefault.indexOf('claude'))
  })

  test('a probe runs nothing but the one turn: no MCP server, no tool, no transcript, no wait at a limit', async () => {
    const argv = probeArgv('work', '/x/work')
    const tail = argv.slice(argv.indexOf('claude'))
    expect(tail).toContain('--strict-mcp-config')
    expect(tail[tail.indexOf('--mcp-config') + 1]).toBe('{"mcpServers":{}}')
    expect(tail[tail.indexOf('--tools') + 1]).toBe('')
    expect(tail).toContain('--no-session-persistence')
    expect(tail[tail.indexOf('--settings') + 1]).toBe('{"autoContinueAtUsageLimit":false}')
    expect(tail[tail.indexOf('--model') + 1]).toBe('haiku')
  })

  test('an account at 100 with its reset ahead is known full', async () => {
    expect(isKnownFull(reading('a', { seven_day: { percentUsed: 100, resetsAt: LATER }, five_hour: { percentUsed: 0 } }), NOW)).toBe(true)
    expect(isKnownFull(reading('a', { seven_day: { percentUsed: 100, resetsAt: EARLIER } }), NOW)).toBe(false)
    expect(isKnownFull(reading('a', { seven_day: { percentUsed: 99, resetsAt: LATER } }), NOW)).toBe(false)
    expect(isKnownFull(reading('a', { seven_day: { percentUsed: 100 } }), NOW)).toBe(false)
    expect(isKnownFull(undefined, NOW)).toBe(false)
  })

  test('whether to probe: fresh, full and recently failed accounts wait; a running probe is never doubled', async () => {
    const old = { ...reading('a', { five_hour: { percentUsed: 10, resetsAt: LATER } }), observedAt: new Date(NOW - 7 * 3_600_000).toISOString() }
    const full = { ...old, windows: { seven_day: { percentUsed: 100, resetsAt: LATER } } }
    const fresh = reading('a', { five_hour: { percentUsed: 10, resetsAt: LATER } })
    const sixHours = 6 * 3_600_000
    expect(probeVerdict(undefined, undefined, NOW, sixHours)).toBe('due')
    expect(probeVerdict(old, undefined, NOW, sixHours)).toBe('due')
    expect(probeVerdict(fresh, undefined, NOW, sixHours)).toBe('fresh')
    expect(probeVerdict(full, undefined, NOW, sixHours)).toBe('full')
    expect(probeVerdict(old, { failedAt: new Date(NOW - 10 * 60_000).toISOString() }, NOW, sixHours)).toBe('failed-recently')
    expect(probeVerdict(old, { failedAt: new Date(NOW - 31 * 60_000).toISOString() }, NOW, sixHours)).toBe('due')
    expect(probeVerdict(old, { startedAt: new Date(NOW - 60_000).toISOString() }, NOW, sixHours)).toBe('in-flight')
    expect(probeVerdict(old, { startedAt: new Date(NOW - 4 * 60_000).toISOString() }, NOW, sixHours)).toBe('due')
    // Asked for by a person: only a running probe stands in the way.
    expect(probeVerdict(fresh, undefined, NOW, sixHours, true)).toBe('due')
    expect(probeVerdict(full, { failedAt: EARLIER }, NOW, sixHours, true)).toBe('due')
    expect(probeVerdict(old, { startedAt: new Date(NOW - 60_000).toISOString() }, NOW, sixHours, true)).toBe('in-flight')
  })

  test('clamps the threshold and formats resets', async () => {
    expect(clampThreshold(undefined)).toBe(95)
    expect(clampThreshold(120)).toBe(100)
    expect(clampThreshold(10)).toBe(50)
    expect(clampThreshold('90')).toBe(90)
    expect(formatReset(LATER, NOW)).toBe('in 1h 00m')
    expect(formatReset(EARLIER, NOW)).toBe('now')
    expect(formatReset(undefined, NOW)).toBe('')
  })
})

describe('whose handoff file', () => {
  const FILE = '/home/u/.claude-accounts/handoff.54373.json'

  test('the launcher PID is the number in the file name', () => {
    expect(handoffLauncherPid(FILE)).toBe(54373)
    expect(handoffLauncherPid('handoff.7.json')).toBe(7)
    expect(handoffLauncherPid('/x/handoff.json')).toBeUndefined()
    expect(handoffLauncherPid('/x/handoff.12.json.bak')).toBeUndefined()
    expect(handoffLauncherPid('/x/handoff.5/other.json')).toBeUndefined()
    expect(handoffLauncherPid('/x/myhandoff.12.json')).toBeUndefined()
  })

  test("the file is this claude's only when that launcher is its parent", () => {
    expect(ownsHandoff(FILE, '54373\n')).toBe(true)
    expect(ownsHandoff(FILE, ' 54373 ')).toBe(true)
    expect(ownsHandoff(FILE, '4242\n')).toBe(false)
    expect(ownsHandoff(FILE, '543730\n')).toBe(false)
    expect(ownsHandoff(FILE, '')).toBe(false)
    expect(ownsHandoff(FILE, '54373 4242')).toBe(false)
    expect(ownsHandoff('/x/handoff.json', '1')).toBe(false)
  })
})

describe('an SDK session', () => {
  test('is the claude whose PID the launcher passed', () => {
    expect(isSdkSession('77', '77\n')).toBe(true)
    expect(isSdkSession('77', '777\n')).toBe(false)
    expect(isSdkSession('', '')).toBe(false)
  })

  test('goes on under the noted account while the note is recent and the account usable', () => {
    const next = { version: 1 as const, from: 'personal', to: 'work', sessionId: 's1', cwd: '/w', reason: 'rate_limit' as const, at: EARLIER }
    const snap: Snapshot = { work: reading('work', { five_hour: { percentUsed: 30, resetsAt: LATER } }) }
    expect(isUsableNext(next, 's1', REGISTRY, snap, NOW, 95)).toBe(true)
    expect(isUsableNext(next, 's2', REGISTRY, snap, NOW, 95)).toBe(false)
    expect(isUsableNext(next, 's1', REGISTRY, snap, NOW + 3_600_000, 95)).toBe(false)
    expect(isUsableNext({ ...next, to: 'gone' }, 's1', REGISTRY, snap, NOW, 95)).toBe(false)
    expect(isUsableNext(next, 's1', { work: { configDir: '/x/work', enabled: false } }, snap, NOW, 95)).toBe(false)
    expect(isUsableNext(next, 's1', REGISTRY, { work: reading('work', { five_hour: { percentUsed: 96, resetsAt: LATER } }) }, NOW, 95)).toBe(false)
  })

  test('its note is a file only for a plain id', () => {
    expect(sdkNextPath('/b', 'ab-12')).toBe('/b/sdk-next/ab-12.json')
    expect(sdkNextPath('/b', '../x')).toBeUndefined()
    expect(sdkNextPath('/b', '')).toBeUndefined()
  })

  test('counts the background tasks tool calls leave running, and their ends', () => {
    expect(startedTaskId('Bash', {}, { backgroundTaskId: 'b1' })).toBe('b1')
    expect(startedTaskId('Bash', { run_in_background: true }, 'text')).toBe('')
    expect(startedTaskId('Monitor', {}, {})).toBe('')
    expect(startedTaskId('ScheduleWakeup', { delaySeconds: 60 }, {})).toBe('')
    expect(startedTaskId('Agent', { run_in_background: true }, {})).toBeUndefined()
    expect(startedTaskId('Bash', { command: 'ls' }, { stdout: '' })).toBeUndefined()
    expect(endedTaskIds('<task-id>b1</task-id><status>completed</status>')).toEqual(['b1'])
    expect(endedTaskIds('<task-id>b1</task-id><tool-use-id>toolu_1</tool-use-id><status>completed</status>')).toEqual(['b1', 'toolu_1'])
    expect(endedTaskIds('<task-id>b1</task-id><status>running</status>')).toEqual([])
  })

  test('knows by its name and input that a call will leave work behind', () => {
    expect(leavesWork('Bash', { command: 'make', run_in_background: true })).toBe(true)
    expect(leavesWork('Monitor', { command: 'watch' })).toBe(true)
    expect(leavesWork('ScheduleWakeup', { delaySeconds: 60 })).toBe(true)
    expect(leavesWork('Bash', { command: 'ls' })).toBe(false)
    expect(leavesWork('Bash', undefined)).toBe(false)
    expect(leavesWork('Agent', { run_in_background: true })).toBe(false)
  })

  test('a copy that takes the record over counts calls in flight as started', () => {
    const started = [{ id: 'm1', toolUseId: 'toolu_m' }]
    expect(takenOver({ ...NO_WORK, turnId: 't1', started, calls: ['toolu_b'] })).toEqual({
      ...NO_WORK, turnId: 't1', started: [...started, { id: '', toolUseId: 'toolu_b' }], calls: [],
    })
    expect(takenOver(NO_WORK)).toEqual(NO_WORK)
  })
})

describe('the wait for a slow host before an SDK session ends', () => {
  test('it grows with output on its way, and output long read costs nothing', () => {
    expect(sdkEndDelayMs(0, NOW, 750)).toBe(750)
    const clearAt = pipeClearAt(0, NOW, 1_200_000)
    expect(clearAt).toBe(NOW + 36_000)
    expect(sdkEndDelayMs(clearAt, NOW, 750)).toBe(36_750)
    expect(sdkEndDelayMs(clearAt, NOW + 60_000, 750)).toBe(750)
    // More output adds to what the host still reads.
    expect(pipeClearAt(clearAt, NOW + 1_000, 100_000)).toBe(NOW + 39_000)
  })
})

describe('what holds an SDK session back', () => {
  test('the process list is counted by kind, and one that cannot be read is no empty list', () => {
    expect(parseToolShells('')).toEqual({ commands: 0, watches: 0 })
    expect(parseToolShells('4711 command\n 4712 watch\n4713 command\n')).toEqual({ commands: 2, watches: 1 })
    expect(parseToolShells('0 unreadable\n')).toBeUndefined()
    expect(parseToolShells('4711 command\nps: illegal option\n')).toBeUndefined()
  })

  test('the script that ends the session carries the hold, and no line of either script holds the mark it looks for', () => {
    expect(endSessionArgv()).toEqual(['sh', '-c', END_SESSION_SCRIPT, 'sh', 'none'])
    expect(endSessionArgv('all').at(-1)).toBe('all')
    expect(END_SESSION_SCRIPT).toContain(`exit ${END_HELD_EXIT}`)
    // A shell that runs the script would count itself as a tool shell.
    expect(END_SESSION_SCRIPT.includes('shell-snapshots/snapshot-')).toBe(false)
    expect(TOOL_SHELLS_SCRIPT.includes('shell-snapshots/snapshot-')).toBe(false)
    // The signal is the last line: every check stands before it.
    expect(END_SESSION_SCRIPT.trimEnd().split('\n').at(-1)).toBe('kill -TERM "$PPID"')
  })

  test('a tool call names its task and its kind', () => {
    expect(startedTaskId('Bash', { run_in_background: true }, { backgroundTaskId: 'b7' })).toBe('b7')
    expect(startedTaskId('Bash', {}, { backgroundTaskId: 'b8' })).toBe('b8')
    expect(startedTaskId('Monitor', {}, { taskId: 'm1', timeoutMs: 1 })).toBe('m1')
    expect(startedTaskId('Monitor', {}, {})).toBe('')
    expect(startedTaskId('Bash', {}, { stdout: '' })).toBeUndefined()
    expect(startedTaskId('Read', {}, { taskId: 'x' })).toBeUndefined()
    expect([jobKindOf('Bash'), jobKindOf('Monitor'), jobKindOf('ScheduleWakeup'), jobKindOf('CronCreate'), jobKindOf('Workflow')]).toEqual(['command', 'watch', 'wakeup', 'wakeup', 'other'])
    expect([jobKindOfTask('shell'), jobKindOfTask('monitor'), jobKindOfTask('workflow'), jobKindOfTask('subagent')]).toEqual(['command', 'watch', 'other', 'other'])
  })

  test('every recorded job holds; where the process list is the judge, it answers for commands and watches', () => {
    const work = {
      ...NO_WORK,
      started: [
        { id: 'b7', toolUseId: 'a', kind: 'command' as const },
        { id: 'm1', toolUseId: 'b', kind: 'watch' as const },
        { id: '', toolUseId: 'c', kind: 'wakeup' as const },
        { id: '', toolUseId: 'd' },
      ],
      background: [
        { id: 'w1', type: 'workflow', status: 'running', description: '' },
        { id: 'm2', type: 'monitor', status: 'running', description: '' },
        { id: 'b9', type: 'shell', status: 'completed', description: '' },
      ],
    }
    expect(heldJobs(work, false)).toBe(6)
    // A job of no known kind (an older record, a call a new copy took over) always holds.
    expect(heldJobs(work, true)).toBe(3)
    expect(heldJobs(NO_WORK, false)).toBe(0)
  })

  test('the limit message is known by its words, and as a row by the model that never spoke it', () => {
    expect(isLimitMessage("You've hit your 5-hour limit · resets 3pm (America/New_York)")).toBe(true)
    expect(isLimitMessage("You've hit your org's monthly spend limit · run /usage-credits to raise it")).toBe(true)
    expect(isLimitMessage("You've hit your Fable limit · resets Jan 2 at 1pm")).toBe(true)
    expect(isLimitMessage('The rate limit of the API is 50 requests a minute.')).toBe(false)
    expect(isLimitMessage(undefined)).toBe(false)
    const row = (model: string, door = 'response') => ({
      door,
      origin: { kind: 'model', model },
      message: { content: [{ type: 'text', text: "You've hit your weekly limit · resets 1pm" }] },
    })
    expect(limitTextOf(row('<synthetic>'))).toBe("You've hit your weekly limit · resets 1pm")
    expect(limitTextOf(row('claude-fable-5-2'))).toBeUndefined()
    expect(limitTextOf(row('<synthetic>', 'notice'))).toBeUndefined()
    expect(limitTextOf({ door: 'response', origin: { kind: 'model', model: '<synthetic>' }, message: { content: [{ type: 'text', text: 'API Error: 500' }] } })).toBeUndefined()
    expect(limitTextOf({ door: 'prompt', origin: null, message: null })).toBeUndefined()
  })

  test('the decision log sits beside the notes, under a plain session id alone', () => {
    expect(sdkLogPath('/b', 'abc-123')).toBe('/b/sdk-log/abc-123.jsonl')
    expect(sdkLogPath('/b', '../x')).toBeUndefined()
  })
})

describe('the relay between an SDK host and this claude', () => {
  test('counts only when it started this very claude', () => {
    expect(ownRelayPid('55', '   55\n')).toBe(55)
    expect(ownRelayPid('55', '99\n')).toBeUndefined()
    expect(ownRelayPid('', '\n')).toBeUndefined()
    expect(ownRelayPid(undefined, '55')).toBeUndefined()
    expect(relaySignalArgv(55, 'hold')).toEqual(['kill', '-USR1', '55'])
    expect(relaySignalArgv(55, 'release')).toEqual(['kill', '-USR2', '55'])
  })

  test('an account that was tried is no candidate, and stays in the registry', () => {
    const registry = { a: { configDir: '/a' }, b: { configDir: '/b' } }
    expect(withoutTried(registry, ['a'])).toEqual({ a: { configDir: '/a', enabled: false }, b: { configDir: '/b' } })
    expect(pickNext({}, withoutTried(registry, ['a', 'b']), 'c', 0, 95)).toBeUndefined()
  })
})

describe('one login under two names', () => {
  const login = (orgId: string) => ({ email: 'me@example.com', orgId })
  const registry = {
    primary: { configDir: '/x/primary', ...login('org-1') },
    twin: { configDir: '/x/twin', ...login('org-1') },
    other: { configDir: '/x/other', ...login('org-2') },
  }

  test('the session\'s own login under another name is no candidate; the same email in another organization is', async () => {
    expect(rankCandidates({}, registry, 'twin', NOW).map(c => c.account)).toEqual(['other'])
    expect(rankCandidates({}, registry, 'other', NOW).map(c => c.account)).toEqual(['primary', 'twin'])
  })

  test('a tried account takes its second name along, and not the same email in another organization', async () => {
    expect(namesOfLogin(registry, 'twin')).toEqual(['twin', 'primary'])
    expect(namesOfLogin(registry, 'other')).toEqual(['other'])
    expect(namesOfLogin(registry, 'gone')).toEqual(['gone'])
  })

  test('the newest reading of the login counts under both names', async () => {
    const old = { ...reading('primary', { seven_day: { percentUsed: 10, resetsAt: LATER } }), observedAt: new Date(NOW - 4 * 86_400_000).toISOString() }
    const full = { ...reading('twin', { seven_day: { percentUsed: 100, resetsAt: LATER } }), exhaustedModels: { fable: LATER } }
    expect(pickNext({ primary: old, twin: full }, registry, 'other', NOW, 95)).toBeUndefined()
    expect(rankCandidates({ primary: old, twin: full }, registry, 'other', NOW, 'claude-fable-5-2')).toEqual([])
  })

  test('entries without a known login are never taken for one account', async () => {
    const unknown = { a: { configDir: '/a' }, b: { configDir: '/b' }, c: { configDir: '/c', email: 'me@example.com' }, d: { configDir: '/d', ...login('org-1') } }
    expect(rankCandidates({}, unknown, 'a', NOW).map(c => c.account)).toEqual(['b', 'c', 'd'])
    expect(rankCandidates({}, unknown, 'c', NOW).map(c => c.account)).toEqual(['a', 'b', 'd'])
    // One email can hold several organizations: without one on either side nobody knows.
    expect(namesOfLogin({ c: unknown.c, e: { configDir: '/e', email: 'me@example.com' } }, 'c')).toEqual(['c'])
  })
})
