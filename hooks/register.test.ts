// The mod against a mocked host: an in-memory file system, a scripted `claude`, a
// clock the test moves. Covers what the policy tests cannot: the handoff file, the
// wait for an idle session, the signal that ends it, the pane and /quota-setup.
import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import type { AccountUsage, Handoff, Work } from '../types'
import { END_HELD_EXIT, END_SESSION_SCRIPT, NO_WORK, OWN_PID_SCRIPT, PARENT_PID_SCRIPT, SHIM_MARKER, TOOL_SHELLS_SCRIPT } from './policy'

const NOW = Date.parse('2026-10-09T12:00:00Z')
const HOME = '/home/u'
const BASE = `${HOME}/.claude-accounts`
const HANDOFF = `${BASE}/handoff.1.json`
const LATER = new Date(NOW + 3_600_000).toISOString()
const FRESH = new Date(NOW - 60_000).toISOString()

function reading(account: string, percentUsed: number, observedAt = FRESH): AccountUsage {
  return {
    version: 1,
    account,
    configDir: `${BASE}/${account}`,
    observedAt,
    windows: { five_hour: { percentUsed, resetsAt: LATER }, seven_day: { percentUsed: 10, resetsAt: LATER } },
  }
}

const REGISTRY = {
  version: 1,
  accounts: {
    work: { configDir: `${BASE}/work`, email: 'me@example.com', orgId: 'org-work', enabled: true },
    personal: { configDir: `${BASE}/personal`, email: 'me@example.com', orgId: 'org-me', enabled: true },
  },
}

type Host = {
  files: Map<string, string>
  runs: string[][]
  toasts: string[]
  logs: string[]
  statuses: (string | undefined)[]
  commands: string[]
  opened: string[]
  agents: { id: string; status: string }[]
  /** When set, every probe the mod runs is killed by the host (a timeout), as a hung child is. */
  probesFail: boolean
  /** The accounts the mod probed, in order. */
  probed: string[]
  /** What PARENT_PID_SCRIPT prints: the PID of the process that started claude. '1' is the launcher of HANDOFF. */
  parentPid: string
  /** What OWN_PID_SCRIPT prints: claude's own PID. */
  ownPid: string
  /** When set, `$.agent.list()` fails. */
  agentsFail: boolean
  /** When set, `$.agent.list()` answers once it resolves. */
  agentsGate?: Promise<void>
  /** When set, PARENT_PID_SCRIPT exits 1, as with no `ps`. */
  parentPidFails: boolean
  /** What `$.session.info()` says the session does; undefined: it does not say. */
  status: 'busy' | 'waiting' | 'idle' | undefined
  /** While set, a write of the session's work fails. */
  writeFails: boolean
  /** What the host keeps of the session's work: seeded, it is what an earlier copy of the mod left there. */
  kept?: Work
  /** What a tool call answers, by tool call id; `{}` for a call not named here. */
  toolResults: Record<string, unknown>
  /** Tool calls that are refused, by id. */
  toolDenied: Set<string>
  /** The calls the host's record held while each tool ran, in order. */
  callsDuring: string[][]
  /** What TOOL_SHELLS_SCRIPT prints: the session's tool shells as the process list shows them. */
  shells: string
  /** What the script that ends the session finds instead, when the list changed since the mod asked. */
  shellsAtEnd?: string
  /** True once the script that ends the session sent its signal. */
  ended: boolean
  /** While set, the write of an SDK session's note waits for it. */
  noteGate?: Promise<void>
  /** When set, that write fails. */
  noteFails?: boolean
  /** The prompts the mod submitted. */
  prompts: string[]
  /** The signals the mod sent to the relay, in order. */
  relaySignals: () => string[]
  /** The lines the mod added to the session's decision log. */
  decisions: () => { what: string; [key: string]: unknown }[]
  /** True once the mod ran the script that sends SIGTERM to the session, and the script sent it. */
  isEnded: () => boolean
  handoff: () => Handoff | undefined
}

/** Everything beneath the mod, answered from memory. `files` is keyed by absolute path. */
function host(on: On, env: Record<string, string>, files: Record<string, string> = {}): Host {
  const state: Host = {
    files: new Map(Object.entries(files)),
    runs: [],
    toasts: [],
    logs: [],
    statuses: [],
    commands: [],
    opened: [],
    agents: [],
    probesFail: false,
    probed: [],
    parentPid: '1',
    parentPidFails: false,
    ownPid: '77',
    agentsFail: false,
    status: 'idle',
    writeFails: false,
    toolResults: {},
    toolDenied: new Set(),
    callsDuring: [],
    shells: '',
    ended: false,
    prompts: [],
    relaySignals: () => state.runs.filter(argv => argv[0] === 'kill').map(argv => `${argv[1]} ${argv[2]}`),
    decisions: () =>
      state.runs.filter(argv => argv[0] === 'sh' && String(argv[4] ?? '').includes('/sdk-log/')).map(argv => JSON.parse(argv[5]!) as { what: string }),
    isEnded: () => state.ended,
    handoff: () => {
      const text = state.files.get(HANDOFF)
      return text === undefined ? undefined : (JSON.parse(text) as Handoff)
    },
  }
  mock.env(on, { HOME, PATH: '/usr/bin', ...env })
  // The engine's own answers to the lifecycle events the mod passes on with `next(e)`.
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.Stop', () => ({}) as never)
  on('classic.SubagentStop', () => ({}) as never)
  on('classic.StopFailure', () => ({}) as never)
  // A `$` call is answered with `{ value }`, as the engine's own bottom would.
  on('fs.exists', (_, e) => ({ value: state.files.has(e.path) || [...state.files.keys()].some(k => k.startsWith(`${e.path}/`)) }))
  on('fs.read', (_, e) => {
    const text = state.files.get(e.path)
    if (text === undefined) throw new Error(`ENOENT: ${e.path}`)
    return { value: text }
  })
  on('fs.write', async (_, e) => {
    if (e.path.includes('/sdk-next/')) {
      await state.noteGate
      if (state.noteFails) throw new Error(`EACCES: ${e.path}`)
    }
    state.files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.list', (_, e) => ({
    value: [...state.files.keys()]
      .filter(k => k.startsWith(`${e.path}/`) && !k.slice(e.path.length + 1).includes('/'))
      .map(k => ({ name: k.slice(e.path.length + 1), kind: 'file' as const, size: 1, mtimeMs: NOW, isLink: false })),
  }))
  on('process.run', (_, e) => {
    const argv = [...e.argv]
    state.runs.push(argv)
    const ok = { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    if (argv[0] === 'mv') {
      state.files.set(argv[3]!, state.files.get(argv[2]!) ?? '')
      state.files.delete(argv[2]!)
      return { value: ok }
    }
    if (argv[0] === 'rm') {
      state.files.delete(argv[2]!)
      return { value: ok }
    }
    if (argv[0] === 'sh' && argv[2] === PARENT_PID_SCRIPT) {
      if (state.parentPidFails) return { value: { ...ok, exitCode: 1, stderr: 'sh: ps: command not found' } }
      return { value: { ...ok, stdout: `${state.parentPid.padStart(6)}\n` } }
    }
    if (argv[0] === 'sh' && argv[2] === OWN_PID_SCRIPT) return { value: { ...ok, stdout: `${state.ownPid}\n` } }
    if (argv[0] === 'sh' && argv[2] === TOOL_SHELLS_SCRIPT) return { value: { ...ok, stdout: state.shells } }
    if (argv[0] === 'sh' && argv[2] === END_SESSION_SCRIPT) {
      // As the script: a command, or a list it cannot read, holds the end back; a watch does when all hold.
      const hold = argv[4] ?? 'none'
      const lines = (state.shellsAtEnd ?? state.shells).split('\n')
      const held = hold === 'none' ? 0 : lines.filter(line => / (command|unreadable)$/.test(line) || (hold === 'all' && / watch$/.test(line))).length
      if (held > 0) return { value: { ...ok, exitCode: END_HELD_EXIT, stdout: `held ${held}\n` } }
      state.ended = true
      return { value: ok }
    }
    if (argv[1] === 'auth') return { value: { ...ok, stdout: JSON.stringify({ loggedIn: true, email: 'me@example.com', orgId: 'org-work' }) } }
    if (argv[0] === 'env') {
      const account = argv.find(a => a.startsWith('QUOTA_ROTATE_ACCOUNT='))?.slice('QUOTA_ROTATE_ACCOUNT='.length) ?? '?'
      state.probed.push(account)
      if (state.probesFail) throw new Error('$.process.run(env) aborted: still running after 60000ms')
      // The probed account's own mod instance writes its reading.
      state.files.set(`${BASE}/usage/${account}.json`, JSON.stringify({ ...reading(account, 10), observedAt: new Date(NOW).toISOString() }))
      return { value: { ...ok, stdout: 'ok' } }
    }
    return { value: ok }
  })
  on('session.model', () => ({ value: 'claude-fable-5-2' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.info', () => ({ value: state.status === undefined ? {} : { state: { status: state.status } } }) as never)
  on('session.state', (_, e) => ({ status: e.status }))
  on('tool.call', (_, e) => {
    const id = (e as { tool_use_id?: string }).tool_use_id ?? ''
    state.callsDuring.push([...(state.kept?.calls ?? [])])
    if (state.toolDenied.has(id)) return { deny: 'refused' } as never
    return { result: state.toolResults[id] ?? {}, text: '' } as never
  })
  on('session.cwd', () => ({ value: '/work' }))
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 50, resetsAt: LATER }] },
  }))
  on('command.register', (_, e) => {
    state.commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('command.list', () => ({ value: [] }))
  on('agent.list', async () => {
    await state.agentsGate
    if (state.agentsFail) throw new Error('no agent list')
    return { value: state.agents as never }
  })
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('state.get', (_, e, next) => (e.key === 'work' && state.kept !== undefined ? { value: { value: state.kept, version: 1 } } : next(e)) as never)
  on('state.set', (_, e, next) => {
    if (e.key !== 'work') return next(e)
    if (state.writeFails) throw new Error('state not written')
    state.kept = e.value as Work
    return { value: { isSet: true, version: 1 } } as never
  })
  on('classic.PostToolUseFailure', () => ({}) as never)
  on('classic.PostToolUse', () => ({}) as never)
  on('prompt.submit', (_, e) => {
    if (e.origin?.kind === 'plugin') state.prompts.push(e.text)
    return { text: e.text } as never
  })
  on('ui.toast', (_, e) => {
    state.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    state.statuses.push(e.text)
    return { value: undefined }
  })
  on('ui.log', (_, e) => {
    state.logs.push(e.text)
    return { value: undefined }
  })
  on('ui.open', (_, e) => {
    state.opened.push(e.id)
    return { value: { isPlaced: true as const } }
  })
  return state
}

const LAUNCHER_ENV = {
  QUOTA_ROTATE_ACCOUNT: 'work',
  QUOTA_ROTATE_HANDOFF: HANDOFF,
  CLAUDE_CONFIG_DIR: `${BASE}/work`,
}

function files(personalPercent = 10): Record<string, string> {
  return {
    [`${BASE}/accounts.json`]: JSON.stringify(REGISTRY),
    [`${BASE}/usage/personal.json`]: JSON.stringify(reading('personal', personalPercent)),
  }
}

const START = { cwd: '/work', surface: 'terminal' as const, isInteractive: true }

function measure(percentUsed: number) {
  return {
    context: { window: 200_000 },
    rateLimits: [{ kind: 'five_hour', percentUsed, resetsAt: LATER }, { kind: 'seven_day', percentUsed: 10, resetsAt: LATER }],
    changed: ['rateLimits' as const],
  }
}

function turnDone(turnId: string) {
  return { answer: 'done', durationMs: 10, isAborted: false, turnId, reason: 'answer' as const }
}

describe('session start', () => {
  test('records this account, registers the commands, opens the pane and records the plugin folder', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    const mine = JSON.parse(h.files.get(`${BASE}/usage/work.json`) ?? '{}') as AccountUsage
    expect(mine.account).toBe('work')
    expect(mine.windows.five_hour?.percentUsed).toBe(50)
    expect(h.commands.sort()).toEqual(['quota', 'quota-probe', 'quota-setup', 'quota-switch'])
    expect(h.opened).toEqual(['quota'])
    expect(h.files.get(`${BASE}/plugin-root`)?.trim().length).toBeGreaterThan(0)
    expect(h.logs.some(line => line.includes('account work') && line.includes('under claude-rotate'))).toBe(true)
  })

  test('a probe run records and stops: no commands, no pane', async ($, on) => {
    const h = host(on, { ...LAUNCHER_ENV, QUOTA_ROTATE_PROBE: '1' }, files())
    mock.clock(on, { now: NOW })
    await $.session.start({ ...START, isInteractive: false })
    expect(h.files.has(`${BASE}/usage/work.json`)).toBe(true)
    expect(h.commands).toEqual([])
    expect(h.opened).toEqual([])
  })

  test('a handoff file left behind is removed at start', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, { ...files(), [HANDOFF]: '{"stale":true}' })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    expect(h.files.has(HANDOFF)).toBe(false)
  })
})

describe('handing off', () => {
  test('at the threshold, idle: writes the handoff and ends the session after the toast', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(96))
    expect(h.handoff()).toEqual(expect.objectContaining({ from: 'work', to: 'personal', sessionId: 'sess-1', cwd: '/work', reason: 'threshold' }))
    expect(h.isEnded()).toBe(false)
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
    expect(h.toasts.some(t => t.includes('switching to personal'))).toBe(true)
  })

  test('below the threshold nothing happens', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(80))
    await clock.advance(5_000)
    expect(h.handoff()).toBeUndefined()
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toContain('work at 80%')
  })

  test('waits for the running turn, then goes', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.turn.start({ text: 'build it', turnId: 't1' })
    await $.session.measure(measure(97))
    expect(h.handoff()?.to).toBe('personal')
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(h.toasts.some(t => t.includes('once this turn ends'))).toBe(true)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
  })

  test('a threshold switch waits for running agents and background tasks; a rate limit does not', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    h.agents = [{ id: 'a1', status: 'running' }]
    await $.session.measure(measure(96))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toContain('once the running agent ends')
    h.agents = []
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'watch CI' }] } as never)
    await $.classic.SubagentStop({ stop_hook_active: false, agent_id: 'a1', agent_type: 'x', agent_transcript_path: '' } as never)
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toContain('once the background task ends')
    // The hard limit arrives while still waiting: the wait is over.
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    expect(h.handoff()?.reason).toBe('rate_limit')
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
  })

  test('a rate limit forces the switch below the threshold', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(40))
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    expect(h.handoff()).toEqual(expect.objectContaining({ to: 'personal', reason: 'rate_limit' }))
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
  })

  test('a model limit is noted on this account and stays noted; other limits note nothing', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    mock.clock(on, { now: NOW })
    const mine = () => JSON.parse(h.files.get(`${BASE}/usage/work.json`) ?? '{}') as AccountUsage
    await $.session.start(START)
    await $.session.measure(measure(40))
    await $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: "You've hit your weekly limit · resets 1pm" } as never)
    expect(mine().exhaustedModels).toBeUndefined()
    await $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: "You've hit your Fable limit · resets Jan 2 at 1pm" } as never)
    expect(h.handoff()?.to).toBe('personal')
    expect(mine().exhaustedModels).toEqual({ fable: LATER })
    expect(mine().windows.five_hour?.percentUsed).toBe(40)
    await $.session.measure(measure(41))
    expect(mine().exhaustedModels).toEqual({ fable: LATER })
    expect(mine().windows.five_hour?.percentUsed).toBe(41)
  })

  test('two accounts out of the same model do not hand a session back and forth', async ($, on) => {
    const personal = { ...reading('personal', 10), exhaustedModels: { fable: LATER } }
    const h = host(on, LAUNCHER_ENV, { ...files(), [`${BASE}/usage/personal.json`]: JSON.stringify(personal) })
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(40))
    await $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: "You've hit your Fable limit · resets Jan 2 at 1pm" } as never)
    await clock.advance(5_000)
    expect(h.handoff()).toBeUndefined()
    expect(h.isEnded()).toBe(false)
    expect(h.toasts.some(t => t.includes('no other account has headroom'))).toBe(true)
  })

  test('without the launcher it asks for /login instead', async ($, on) => {
    const { QUOTA_ROTATE_HANDOFF: _, ...env } = LAUNCHER_ENV
    const h = host(on, env, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(99))
    await clock.advance(5_000)
    expect(h.handoff()).toBeUndefined()
    expect(h.isEnded()).toBe(false)
    expect(h.toasts.some(t => t.includes('/login') && t.includes('personal'))).toBe(true)
  })

  test('with no account that has headroom it says so and stays', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files(90))
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(99))
    await clock.advance(5_000)
    expect(h.handoff()).toBeUndefined()
    expect(h.isEnded()).toBe(false)
    expect(h.toasts.some(t => t.includes('no other account has headroom'))).toBe(true)
  })

  test('/quota-switch names the account and hands off at once', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    const result = await $.command.run({ command: 'quota-switch', args: 'personal', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    expect(result.text).toBe('Switching to personal.')
    expect(h.handoff()?.reason).toBe('manual')
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
  })

  test('loaded again in the middle of a turn, it still waits for that turn', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    h.kept = { ...NO_WORK, turnId: 't1', hasFinishedTurn: true }
    h.status = 'busy'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(97))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
  })

  test('loaded again after a turn whose end was lost, it does not wait for that turn for ever', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    h.kept = { ...NO_WORK, turnId: 't1', hasFinishedTurn: true }
    h.status = 'busy'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(97))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    h.status = 'idle'
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('a record that cannot be written once does not keep the turn alive', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    h.writeFails = true
    await $.turn.complete(turnDone('t1')).catch(() => undefined)
    h.writeFails = false
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('a terminal session keeps no record of its jobs', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { run_in_background: true }, tool_response: { backgroundTaskId: 'b7' }, tool_use_id: 'toolu_b' } as never)
    expect(h.kept).toBeUndefined()
  })

  test('if the process survives the signal, the switch is handed back to the person', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(96))
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
    await clock.advance(10_000)
    expect(h.toasts.at(-1)).toContain('type /exit to switch to personal')
    // and a later measurement tries again
    await $.session.measure(measure(97))
    await clock.advance(750)
    expect(h.runs.filter(argv => argv[2] === END_SESSION_SCRIPT).length).toBe(2)
  })

  test('the file names the ending session, also when another claude wrote its own id there meanwhile', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.turn.start({ text: 'build it', turnId: 't1' })
    await $.session.measure(measure(96))
    expect(h.handoff()?.sessionId).toBe('sess-1')
    // A `claude -p` this session ran, with a copy of the mod from before 0.4.3, takes the file over.
    h.files.set(HANDOFF, JSON.stringify({ ...h.handoff(), sessionId: 'child-run', cwd: '/scratch' }))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
    expect(h.handoff()).toEqual(expect.objectContaining({ sessionId: 'sess-1', cwd: '/work', to: 'personal', reason: 'threshold' }))
  })
})

describe('a claude that a session runs from its shell', () => {
  const PARENTS_FILE = JSON.stringify({ version: 1, from: 'work', to: 'personal', sessionId: 'the-session', cwd: '/work', reason: 'threshold', at: 'then' })

  test('inherits the handoff path but neither removes nor writes the file, and never ends itself for a switch', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, { ...files(), [HANDOFF]: PARENTS_FILE })
    h.parentPid = '4242'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start({ ...START, isInteractive: false })
    expect(h.files.get(HANDOFF)).toBe(PARENTS_FILE)
    await $.session.measure(measure(99))
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    await clock.advance(5_000)
    expect(h.files.get(HANDOFF)).toBe(PARENTS_FILE)
    expect(h.isEnded()).toBe(false)
    expect(h.logs.some(line => line.includes('not started by claude-rotate (parent 4242): switches are manual'))).toBe(true)
    // It still records the account's reading: that is shared, not the launcher's.
    expect(h.files.has(`${BASE}/usage/work.json`)).toBe(true)
  })

  test('when the parent cannot be read, the file is left alone as well', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, { ...files(), [HANDOFF]: PARENTS_FILE })
    h.parentPidFails = true
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(99))
    await clock.advance(5_000)
    expect(h.files.get(HANDOFF)).toBe(PARENTS_FILE)
    expect(h.isEnded()).toBe(false)
    expect(h.logs.some(line => line.includes('launcher not checked (sh: ps: command not found)'))).toBe(true)
  })
})

describe('a run that prints its answer and ends', () => {
  test('never hands off, though the launcher started it: its prompt would run twice', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start({ ...START, isInteractive: false })
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(99))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(5_000)
    expect(h.files.has(HANDOFF)).toBe(false)
    expect(h.isEnded()).toBe(false)
    expect(h.files.has(`${BASE}/usage/work.json`)).toBe(true)
  })
})

describe('the accounts tried, in a terminal', () => {
  const NOTE = `${BASE}/sdk-next/sess-1.json`
  const SPEND = "You've hit your org's monthly spend limit · run /usage-credits to raise it"
  const FABLE = "You've hit your org's monthly spend limit · manage it in admin settings on the web · your Fable limit resets Jan 6 at 3am. /model to switch models."
  /** What the mod before this one left: the limits of `tried` cut the work, and the session goes on as `work`. */
  const note = (change: Partial<Handoff> = {}): Record<string, string> => ({
    ...files(),
    [NOTE]: JSON.stringify({ version: 1, from: 'personal', to: 'work', sessionId: 'sess-1', cwd: '/work', reason: 'rate_limit', at: FRESH, tried: ['personal'], ...change }),
  })
  const limit = ($: Parameters<TestBody>[0], text = SPEND) => $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: text } as never)
  /** A prompt as it comes from a terminal: the one that the launcher passes along looks the same. */
  const prompt = ($: Parameters<TestBody>[0], text: string) => $.prompt.submit({ text, origin: { kind: 'composer' } } as never)
  const row = (model: string, text: string, agentId?: string) =>
    ({ door: 'response', origin: { kind: 'model', model }, uuid: 'u1', message: { type: 'assistant', content: [{ type: 'text', text }] }, ...(agentId === undefined ? {} : { agentId }) }) as never

  test('a hard limit notes for the next process which account it cut; a switch at the threshold does not', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.measure(measure(96))
    expect(h.handoff()?.reason).toBe('threshold')
    expect(h.files.has(NOTE)).toBe(false)
    await limit($)
    await clock.advance(750)
    expect(h.isEnded()).toBe(true)
    expect(h.handoff()).toEqual(expect.objectContaining({ to: 'personal', reason: 'rate_limit' }))
    expect(JSON.parse(h.files.get(NOTE)!)).toEqual(expect.objectContaining({ to: 'personal', sessionId: 'sess-1', tried: ['work'] }))
  })

  test('the work is not sent back to an account whose limit cut it, whatever its reading says', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    expect(h.files.has(NOTE)).toBe(false)
    expect(h.kept?.isLauncherPromptDue).toBe(true)
    await $.prompt.submit({ text: 'a task ended', origin: { kind: 'task-notification' } } as never)
    await prompt($, 'Continue.')
    await limit($)
    await clock.advance(5_000)
    expect(h.handoff()).toBeUndefined()
    expect(h.isEnded()).toBe(false)
    expect(h.toasts.at(-1)).toContain('no other account has headroom')
    expect(h.toasts.at(-1)).not.toContain('%')
  })

  test('a reload of the mod keeps what was tried', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await $.session.start(START)
    await limit($)
    expect(h.handoff()).toBeUndefined()
  })

  test('so does one before the launcher\'s prompt came, and a message of another session does not stand in for that prompt', async ($, on) => {
    // The host's record as the copy of the mod before the reload left it, which took the note.
    const h = host(on, LAUNCHER_ENV, files())
    h.kept = { ...NO_WORK, continued: FRESH, tried: ['personal'], isLauncherPromptDue: true }
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.prompt.submit({ text: 'from another session', origin: { kind: 'peer' } } as never)
    await prompt($, 'Continue.')
    await limit($)
    expect(h.handoff()).toBeUndefined()
  })

  test('a switch that a person asks for instead takes the note back', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note({ to: 'personal', tried: ['work'] }))
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    expect(h.files.has(NOTE)).toBe(true)
    await $.command.run({ command: 'quota-switch', args: 'personal' } as never)
    expect(h.handoff()).toEqual(expect.objectContaining({ to: 'personal', reason: 'manual' }))
    expect(h.files.has(NOTE)).toBe(false)
  })

  test('a third account is told of both', async ($, on) => {
    const spare = { ...REGISTRY, accounts: { ...REGISTRY.accounts, spare: { configDir: `${BASE}/spare`, email: 'spare@example.com', orgId: 'org-s', enabled: true } } }
    const h = host(on, LAUNCHER_ENV, { ...note(), [`${BASE}/accounts.json`]: JSON.stringify(spare), [`${BASE}/usage/spare.json`]: JSON.stringify(reading('spare', 60)) })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await limit($)
    expect(h.handoff()?.to).toBe('spare')
    expect((JSON.parse(h.files.get(NOTE)!) as Handoff).tried).toEqual(['personal', 'work'])
  })

  test('once a person writes again, every account counts again', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await prompt($, 'try again')
    await limit($)
    expect(h.handoff()?.to).toBe('personal')
  })

  test('once the model answered, every account counts again: the turn may have worked for hours', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await $.turn.start({ text: 'Continue.', turnId: 't1' })
    await $.session.append(row('claude-fable-5-2', 'Going on.'))
    await limit($)
    expect(h.handoff()?.to).toBe('personal')
  })

  test('the answer of an agent, or a line that Claude Code itself wrote, is no answer of the model', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await $.session.append(row('claude-haiku-5-5', 'Found it.', 'a1'))
    await $.session.append(row('<synthetic>', 'No response requested.'))
    await limit($)
    expect(h.handoff()).toBeUndefined()
  })

  for (const [what, change] of [
    ['for another account', { to: 'personal', tried: ['personal'] }],
    ['for another session', { sessionId: 'sess-2' }],
    ['more than an hour old', { at: new Date(NOW - 3_700_000).toISOString() }],
    ['of a switch at the threshold', { reason: 'threshold' as const }],
  ] as const) {
    test(`a note ${what} says nothing about this process`, async ($, on) => {
      const h = host(on, LAUNCHER_ENV, note(change as Partial<Handoff>))
      mock.clock(on, { now: NOW })
      await $.session.start(START)
      await prompt($, 'Continue.')
      await limit($)
      expect(h.handoff()?.to).toBe('personal')
    })
  }

  test('a claude below the session leaves the note alone', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    h.parentPid = '99'
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    expect(h.files.has(NOTE)).toBe(true)
  })

  test('a spend limit that names the model notes the model, and tells the person how to go on', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await prompt($, 'Continue.')
    await limit($, FABLE)
    expect((JSON.parse(h.files.get(`${BASE}/usage/work.json`)!) as AccountUsage).exhaustedModels).toBeDefined()
    expect(h.handoff()).toBeUndefined()
    expect(h.toasts.at(-1)).toContain('Fable')
    expect(h.toasts.at(-1)).toContain('/model')
    expect(h.statuses.at(-1)).toContain('/model')
  })

  test('the name the session was launched under is tried too, when its login belongs to another entry', async ($, on) => {
    // `second` still names the login it had when it was registered; the live login is that of `work`.
    const accounts = { work: REGISTRY.accounts.work, second: { configDir: `${BASE}/second`, email: 'before@example.com', orgId: 'org-b', enabled: true } }
    const h = host(on, { ...LAUNCHER_ENV, QUOTA_ROTATE_ACCOUNT: 'second' }, {
      [`${BASE}/accounts.json`]: JSON.stringify({ version: 1, accounts }),
      [`${BASE}/usage/second.json`]: JSON.stringify(reading('second', 10)),
    })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await limit($)
    expect(h.handoff()).toBeUndefined()
  })

  test('the account whose login that name had before is another one, and still a candidate', async ($, on) => {
    const before = { email: 'before@example.com', orgId: 'org-b', enabled: true }
    const accounts = { work: REGISTRY.accounts.work, second: { configDir: `${BASE}/second`, ...before }, real: { configDir: `${BASE}/real`, ...before } }
    const h = host(on, { ...LAUNCHER_ENV, QUOTA_ROTATE_ACCOUNT: 'second' }, {
      [`${BASE}/accounts.json`]: JSON.stringify({ version: 1, accounts }),
      [`${BASE}/usage/real.json`]: JSON.stringify(reading('real', 10)),
    })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await limit($)
    expect(h.handoff()?.to).toBe('real')
    expect((JSON.parse(h.files.get(NOTE)!) as Handoff).tried).toEqual(['second', 'work'])
  })

  test('both names of a login that met its limit are tried', async ($, on) => {
    const accounts = { ...REGISTRY.accounts, twin: { ...REGISTRY.accounts.work, configDir: `${BASE}/twin` } }
    const h = host(on, LAUNCHER_ENV, { ...files(), [`${BASE}/accounts.json`]: JSON.stringify({ version: 1, accounts }) })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await limit($)
    expect(h.handoff()?.to).toBe('personal')
    expect((JSON.parse(h.files.get(NOTE)!) as Handoff).tried).toEqual(['work', 'twin'])
  })

  test('a note that cannot be written costs the memory, not the switch', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    h.noteFails = true
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await limit($)
    await clock.advance(750)
    expect(h.handoff()?.to).toBe('personal')
    expect(h.isEnded()).toBe(true)
  })

  test('a record that cannot be kept costs the memory, not the start or the next limit', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, note())
    h.writeFails = true
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    await $.session.append(row('claude-fable-5-2', 'Going on.'))
    await limit($)
    expect(h.handoff()?.to).toBe('personal')
  })
})

describe('under an SDK host', () => {
  const NEXT = `${BASE}/sdk-next/sess-1.json`
  const SDK_ENV = { QUOTA_ROTATE_ACCOUNT: 'work', QUOTA_ROTATE_SDK_PID: '77', CLAUDE_CONFIG_DIR: `${BASE}/work` }
  const SDK_START = { ...START, isInteractive: false }
  /** The limit as Claude Code writes it into the conversation. */
  const LIMIT_ROW = {
    door: 'response',
    origin: { kind: 'model', model: '<synthetic>' },
    uuid: 'u1',
    message: { type: 'assistant', content: [{ type: 'text', text: "You've hit your org's monthly spend limit · run /usage-credits to raise it" }] },
  } as never
  const noted = (h: Host) => (h.files.has(NEXT) ? (JSON.parse(h.files.get(NEXT)!) as Handoff) : undefined)

  test('at the threshold it notes the next account and ends once the turn is over and quiet', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    expect(h.logs.some(line => line.includes('for an SDK host'))).toBe(true)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(700)
    expect(h.isEnded()).toBe(false)
    await clock.advance(100)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', sessionId: 'sess-1', reason: 'threshold' }))
    expect(h.handoff()).toBeUndefined()
    expect(h.logs.some(line => line.includes('the next turn resumes the session as personal'))).toBe(true)
  })

  test('it never ends before its first turn', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.session.measure(measure(99))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
  })

  test('a turn that begins during the wait starts the wait again', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'one', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(600)
    await $.turn.start({ text: 'two', turnId: 't2' })
    await clock.advance(100)
    await $.turn.complete(turnDone('t2'))
    await clock.advance(700)
    expect(h.isEnded()).toBe(false)
    await clock.advance(100)
    expect(h.isEnded()).toBe(true)
  })

  test('a long answer gets longer to reach the host', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.turn.complete({ ...turnDone('t1'), answer: 'x'.repeat(500_000) })
    await clock.advance(15_000)
    expect(h.isEnded()).toBe(false)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('at the threshold agents are waited for, and an agent list that fails counts as busy', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.agents = [{ id: 'a1', status: 'running' }]
    await $.session.measure(measure(97))
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    h.agents = []
    h.agentsFail = true
    await $.classic.SubagentStop({ stop_hook_active: false, agent_id: 'a1', agent_type: 'x', agent_transcript_path: '' } as never)
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    h.agentsFail = false
    await $.classic.SubagentStop({ stop_hook_active: false, agent_id: 'a1', agent_type: 'x', agent_transcript_path: '' } as never)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)?.reason).toBe('threshold')
  })

  test('at the threshold a task is waited for until its notification', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command: 'make', run_in_background: true }, tool_response: { backgroundTaskId: 'b7' }, tool_use_id: 'x' } as never)
    await $.session.measure(measure(97))
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit({ text: '<task-notification><task-id>b7</task-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } as never)
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.turn.complete({ ...turnDone('t2'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a turn that begins while the last check runs is not cut off', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'one', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    let open = () => {}
    h.agentsGate = new Promise<void>(resolve => { open = resolve })
    const passing = clock.advance(800)
    await $.turn.start({ text: 'two', turnId: 't2' })
    open()
    await passing
    await clock.advance(50)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('at the threshold a watch started without a task id is waited for, and released by its tool call id', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.classic.PostToolUse({ tool_name: 'Monitor', tool_input: {}, tool_response: {}, tool_use_id: 'toolu_9' } as never)
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(60_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit({ text: '<task-id>m1</task-id><tool-use-id>toolu_9</tool-use-id><status>completed</status>', origin: { kind: 'task-notification' } } as never)
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  // 2026-12-30: at one real limit three sessions waited for a command that waited for CI, or for two agents
  // that had died on the same limit without a word, and answered nobody until they were ended by hand.
  for (const [what, answerLimit] of [['StopFailure', false], ['the row alone', true]] as const) {
    test(`at a hard limit only the session's own turn is waited for, not what runs beside it: heard by ${what}`, async ($, on) => {
      const h = host(on, SDK_ENV, files())
      const clock = mock.clock(on, { now: NOW })
      await $.session.start(SDK_START)
      await $.turn.start({ text: 'go', turnId: 't1' })
      h.toolResults.toolu_m = { taskId: 'm1', timeoutMs: 3_600_000, persistent: false }
      h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
      await $.tool.call({ tool: 'Monitor', command: 'gh pr checks --watch', tool_use_id: 'toolu_m' } as never)
      await $.tool.call({ tool: 'ScheduleWakeup', delaySeconds: 1200, tool_use_id: 'toolu_w' } as never)
      await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
      expect(h.kept?.started).toEqual([
        { id: 'm1', toolUseId: 'toolu_m', kind: 'watch' },
        { id: '', toolUseId: 'toolu_w', kind: 'wakeup' },
        { id: 'b7', toolUseId: 'toolu_b', kind: 'command' },
      ])
      h.shells = h.shellsAtEnd = '4711 command\n4712 watch\n'
      // An agent whose turn's end is never raised; Claude Code says busy as long as it runs.
      h.agents = [{ id: 'a1', status: 'running' }]
      h.status = 'busy'
      await $.turn.start({ text: 'part', turnId: 'a1-t1', agentId: 'a1' } as never)
      if (answerLimit) await $.session.append(LIMIT_ROW)
      else await $.classic.StopFailure({ error: 'rate_limit' } as never)
      await clock.advance(5_000)
      expect(h.isEnded()).toBe(false)
      expect(h.statuses.at(-1)).toBe('switching to personal once this turn ends')
      await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
      // Another agent's turn begins meanwhile: it changes nothing.
      await $.turn.start({ text: 'part', turnId: 'a2-t1', agentId: 'a2' } as never)
      await clock.advance(800)
      expect(h.isEnded()).toBe(true)
      expect(noted(h)?.reason).toBe('rate_limit')
      expect(h.decisions().find(line => line.what === 'ends')).toEqual(expect.objectContaining({ reason: 'rate_limit', hold: 'none' }))
    })
  }

  test('a switch that waits at the threshold for a command goes at once when the hard limit comes', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shells = h.shellsAtEnd = '4711 command\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.start({ text: 'more', turnId: 't2' })
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t2'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)?.reason).toBe('rate_limit')
  })

  test('at a hard limit a turn that this copy did not hear begin is not cut off', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    // Busy, and no agent runs: it is a turn.
    h.status = 'busy'
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    h.status = 'idle'
    await $.session.state({ status: 'idle' } as never)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('at a hard limit a session that stays busy with nothing in it is ended at the second check', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    h.status = 'busy'
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(h.decisions().at(-1)).toEqual(expect.objectContaining({ what: 'held back' }))
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('output that the host has long read holds nothing up', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolResults.toolu_r = { text: 'x'.repeat(1_200_000) }
    await $.tool.call({ tool: 'Read', file_path: '/a', tool_use_id: 'toolu_r' } as never)
    await clock.advance(60_000)
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  // An account on which Claude Code raises no classic event (seen on one of a Team plan, 2026-12-29: three
  // sessions ended 0.8 s after a hard limit with a command or a watch running). The mod hears the tool
  // call itself, and the limit as a row of the conversation. These tests raise no PostToolUse, Stop or
  // StopFailure; the test engine raises PreToolUse with a tool call, which names the call and no task.
  test('with no classic event, a command started by a tool call holds a switch at the threshold back until it ends', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit({ text: '<task-notification><task-id>b7</task-id><tool-use-id>toolu_b</tool-use-id><status>completed</status></task-notification>', origin: { kind: 'task-notification' } } as never)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(h.decisions().map(line => line.what)).toEqual(expect.arrayContaining(['switch decided', 'waits', 'free to end', 'ends']))
    expect(h.decisions().find(line => line.what === 'ends')).toEqual(expect.objectContaining({ to: 'personal', reason: 'threshold', hold: 'all' }))
  })

  test('the signal is sent once: a check that arrives after it, while the process closes, starts no second end', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(100))
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    // Claude Code still raises events while it closes (seen: the refresh timer, a session state, a notification).
    await $.session.state({ status: 'idle' } as never)
    await $.prompt.submit({ text: '<task-notification><task-id>m1</task-id><status>stopped</status></task-notification>', origin: { kind: 'task-notification' } } as never)
    await clock.advance(5_000)
    expect(h.runs.filter(argv => argv[2] === END_SESSION_SCRIPT).length).toBe(1)
    expect(h.decisions().filter(line => line.what === 'ends').length).toBe(1)
  })

  // Under the relay (scripts/relay.mjs), which starts claude again after a hard limit.
  const RELAY_ENV = { ...SDK_ENV, QUOTA_ROTATE_RELAY_PID: '55' }
  const CONTINUE_ENV = { ...RELAY_ENV, QUOTA_ROTATE_CONTINUE: 'n1', QUOTA_ROTATE_CONTINUE_PROMPT: 'Go on.', QUOTA_ROTATE_TRIED: 'personal' }

  test('the relay holds the lines of its host before the checks, and the note names the account that was tried', async ($, on) => {
    const h = host(on, RELAY_ENV, files())
    h.parentPid = '55'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(h.relaySignals()).toEqual(['-USR1 55'])
    const at = (test: (argv: string[]) => boolean) => h.runs.findLastIndex(test)
    expect(at(argv => argv[0] === 'kill')).toBeLessThan(at(argv => argv[2] === END_SESSION_SCRIPT))
    expect((noted(h) as Handoff).tried).toEqual(['work'])
    // It did not end after all: the host is heard again.
    await clock.advance(10_000)
    expect(h.relaySignals()).toEqual(['-USR1 55', '-USR2 55'])
  })

  test('at the threshold the relay holds the lines of its host before the last look at what runs', async ($, on) => {
    const h = host(on, RELAY_ENV, files())
    h.parentPid = '55'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    const at = (test: (argv: string[]) => boolean) => h.runs.findLastIndex(test)
    expect(at(argv => argv[0] === 'kill')).toBeLessThan(at(argv => argv[2] === TOOL_SHELLS_SCRIPT))
  })

  for (const order of ['the row first', 'the reading first']) {
    test(`a limit and a full reading that come at one moment are a hard limit: ${order}`, async ($, on) => {
      const h = host(on, RELAY_ENV, files())
      h.parentPid = '55'
      const clock = mock.clock(on, { now: NOW })
      await $.session.start(SDK_START)
      await $.turn.start({ text: 'go', turnId: 't1' })
      let open = () => {}
      h.noteGate = new Promise(resolve => (open = resolve))
      const both = [() => $.session.append(LIMIT_ROW) as Promise<unknown>, () => $.session.measure(measure(100)) as Promise<unknown>]
      if (order === 'the reading first') both.reverse()
      const first = both[0]!()
      await clock.advance(1)
      const second = both[1]!()
      await clock.advance(1)
      open()
      await Promise.all([first, second])
      await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
      await clock.advance(800)
      expect(h.isEnded()).toBe(true)
      expect(noted(h)?.reason).toBe('rate_limit')
    })
  }

  test('an end that is held back lets the lines of the host through again', async ($, on) => {
    const h = host(on, RELAY_ENV, files())
    h.parentPid = '55'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shellsAtEnd = '4711 command\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(false)
    expect(h.relaySignals()).toEqual(['-USR1 55', '-USR2 55'])
  })

  test('after a switch at a hard limit the mod asks the model to go on, once for that switch', async ($, on) => {
    const h = host(on, CONTINUE_ENV, files())
    h.parentPid = '55'
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    expect(h.prompts).toEqual(['Go on.'])
    // The mod loaded again in the same claude reads the same environment.
    await $.session.start(SDK_START)
    expect(h.prompts).toEqual(['Go on.'])
  })

  test('without a switch, or below the session that was switched, nothing is asked', async ($, on) => {
    const h = host(on, { ...CONTINUE_ENV, QUOTA_ROTATE_CONTINUE: '' }, files())
    h.parentPid = '55'
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    expect(h.prompts).toEqual([])
  })

  test('a claude below the session inherits the variables and asks nothing', async ($, on) => {
    const h = host(on, CONTINUE_ENV, files())
    h.parentPid = '99'
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    expect(h.prompts).toEqual([])
  })

  test('the work is not sent back to an account whose limit cut it, until a turn ends well or a person writes', async ($, on) => {
    const h = host(on, CONTINUE_ENV, files())
    h.parentPid = '55'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    const limited = async (turnId: string) => {
      await $.turn.start({ text: 'go', turnId })
      await $.session.append(LIMIT_ROW)
      await $.turn.complete({ ...turnDone(turnId), answer: '', reason: 'error' as const })
      await clock.advance(800)
    }
    // The other account shows 10% and is out all the same: its limit cut this work.
    await limited('t1')
    expect(h.isEnded()).toBe(false)
    expect(noted(h)).toBeUndefined()
    await $.prompt.submit({ text: 'try again', origin: { kind: 'unclassified' } } as never)
    await limited('t2')
    expect(h.isEnded()).toBe(true)
    expect(noted(h)?.to).toBe('personal')
  })

  test('once the model answered after a switch, every account counts again, in the same turn too', async ($, on) => {
    const h = host(on, CONTINUE_ENV, files())
    h.parentPid = '55'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'Go on.', turnId: 't1' })
    await $.session.append({ ...(LIMIT_ROW as object), uuid: 'u0', origin: { kind: 'model', model: 'claude-fable-5-2' } } as never)
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', tried: ['work'] }))
  })

  test('a limit that leaves the windows under the threshold is heard from its row alone; an answer that quotes it is not', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(40))
    await $.session.append({ ...(LIMIT_ROW as object), origin: { kind: 'model', model: 'claude-fable-5-2' } } as never)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(5_000)
    expect(noted(h)).toBeUndefined()
    await $.turn.start({ text: 'again', turnId: 't2' })
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t2'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', reason: 'rate_limit' }))
  })

  test('a command the record does not know holds the end back: the process list is asked', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shells = '4711 command\n4712 watch\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toBe('switching to personal once the background command ends')
    h.shells = '4712 watch\n'
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(false)
    // Nothing runs any more. The next check is the minute's.
    h.shells = ''
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('a command that starts after the last check is seen by the script that sends the signal, and the switch stays', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shellsAtEnd = '4711 command\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(h.runs.some(argv => argv[2] === END_SESSION_SCRIPT && argv[4] === 'all')).toBe(true)
    expect(h.decisions().some(line => line.what === 'end held back')).toBe(true)
    expect(h.toasts.some(text => text.includes('could not end'))).toBe(false)
    h.shellsAtEnd = ''
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('at the threshold a process list that cannot be read holds the end back', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shells = '0 unreadable\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toBe('switching to personal once a command check ends')
  })

  test('at the threshold a watch that the process list shows is waited for', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.shells = '4712 watch\n'
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toBe('switching to personal once the watch ends')
    h.shells = ''
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
    expect(h.runs.some(argv => argv[2] === END_SESSION_SCRIPT && argv[4] === 'all')).toBe(true)
  })

  test('once the process list showed a tool shell, it answers for a command whose end was never heard', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
    h.shells = '4711 command\n'
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    expect(h.kept?.seesShells).toBe(true)
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    // The command ended and no notification came: the record still names it, the process list does not.
    h.shells = ''
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
  })

  test('a task the model stopped holds nothing back', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    await $.tool.call({ tool: 'TaskStop', task_id: 'b7', tool_use_id: 'toolu_s' } as never)
    expect(h.kept?.started).toEqual([])
    await $.session.append(LIMIT_ROW)
    await $.turn.complete({ ...turnDone('t1'), answer: '', reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a terminal session is ended as before: its script looks for no tool shell', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    h.shells = '4711 command\n'
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    // Its own turn is waited for at a hard limit too.
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(h.runs.some(argv => argv[2] === END_SESSION_SCRIPT && argv[4] === 'none')).toBe(true)
    expect(h.decisions()).toEqual([])
  })

  test('a long tool result counts for the wait as well', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolResults.x = 'x'.repeat(500_000)
    await $.tool.call({ tool: 'Read', file_path: '/a', tool_use_id: 'x' } as never)
    // Where Claude Code raises the classic event too, the same result is counted once.
    await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: 'x'.repeat(500_000), tool_use_id: 'x' } as never)
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(15_000)
    expect(h.isEnded()).toBe(false)
    await clock.advance(1_000)
    expect(h.isEnded()).toBe(true)
  })

  test('a session with a scheduled wakeup stays: nothing else would fire it', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [{ id: 'c1' }] } as never)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.start({ text: 'stop it', turnId: 't2' })
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [] } as never)
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a session the host closes meanwhile is not signalled', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await $.turn.complete(turnDone('t1'))
    await $.session.end({ reason: 'other', sessionId: 'sess-1', resume: { id: 'sess-1' } } as never)
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
  })

  // A plugin reload, or a hooks worker that Claude Code replaced: the mod is loaded anew within the same
  // claude, with an empty memory of its own and `session.start` once more (2026-12-28: a session with a
  // watch and a shell running was ended 0.8 s after its hard limit).
  const WATCH = { id: 'm1', toolUseId: 'toolu_m' }
  const SHELL = { id: 'b7', toolUseId: 'toolu_b' }
  const ended = (task: { id: string; toolUseId: string }) =>
    ({ text: `<task-id>${task.id}</task-id><tool-use-id>${task.toolUseId}</tool-use-id><status>completed</status>`, origin: { kind: 'task-notification' } }) as never
  const inTurn: Work = { ...NO_WORK, turnId: 't1', hasFinishedTurn: true, started: [WATCH, SHELL] }

  test('what runs is kept by the host at every step', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    expect(h.kept?.turnId).toBe('t1')
    await $.classic.PostToolUse({ tool_name: 'Monitor', tool_input: {}, tool_response: { taskId: 'm1' }, tool_use_id: 'toolu_m' } as never)
    expect(h.kept?.started).toEqual([{ ...WATCH, kind: 'watch' }])
    h.toolResults.toolu_b = { backgroundTaskId: 'b7' }
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    await $.tool.call({ tool: 'Bash', command: 'ls', tool_use_id: 'toolu_ls' } as never)
    // While the command's call ran, the record held it as a call; a plain call is never held.
    expect(h.callsDuring).toEqual([['toolu_b'], []])
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [{ ...WATCH, kind: 'watch' }, { ...SHELL, kind: 'command' }] }))
    await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { run_in_background: true }, tool_response: { backgroundTaskId: 'b7' }, tool_use_id: 'toolu_b' } as never)
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [{ ...WATCH, kind: 'watch' }, { ...SHELL, kind: 'command' }] }))
    h.toolResults.toolu_x = { backgroundTaskId: 'b8' }
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_x' } as never)
    const running = { id: 'm1', type: 'monitor', status: 'running', description: 'watch' }
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [running], session_crons: [] } as never)
    await $.turn.complete(turnDone('t1'))
    expect(h.kept).toEqual(expect.objectContaining({ turnId: '', hasFinishedTurn: true, started: [], calls: [], background: [running] }))
  })

  test('loaded again in the middle of a turn, a switch at the threshold waits for both jobs, one by one, then hands over', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = inTurn
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.session.measure(measure(97))
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit(ended(SHELL))
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.turn.complete({ ...turnDone('t2'), reason: 'error' as const })
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit(ended(WATCH))
    await $.turn.start({ text: 'n', turnId: 't3' })
    await $.turn.complete({ ...turnDone('t3'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', reason: 'threshold' }))
  })

  test('loaded again, events that come before session.start is done count and are not wiped by it', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [] }
    const clock = mock.clock(on, { now: NOW })
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [{ id: 'm1', type: 'monitor', status: 'running', description: 'watch' }], session_crons: [] } as never)
    await $.turn.complete(turnDone('t1'))
    await $.session.start(SDK_START)
    await $.session.measure(measure(97))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    expect(h.statuses.at(-1)).toBe('switching to personal once the background task ends')
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.classic.Stop({ stop_hook_active: false, background_tasks: [], session_crons: [] } as never)
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('loaded again while a job was being started, the call that failed after all holds nothing up', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [], calls: ['toolu_b'] }
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.classic.PostToolUseFailure({ tool_name: 'Bash', tool_input: { run_in_background: true }, tool_use_id: 'toolu_b', error: 'no' } as never)
    expect(h.kept?.calls).toEqual([])
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('loaded again while a job was being started, the job counts though its result was never heard', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [], calls: ['toolu_b'] }
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.session.measure(measure(97))
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    // Still there for a copy after this one.
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [{ id: '', toolUseId: 'toolu_b' }] }))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit(ended(SHELL))
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.turn.complete({ ...turnDone('t2'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('loaded again while it waits, the switch is still carried out once the last job is over', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, turnId: '', started: [SHELL], next: { to: 'personal', reason: 'threshold' } }
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(false)
    await $.prompt.submit(ended(SHELL))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', reason: 'threshold' }))
  })

  test('loaded again after a hard limit, with a job still running, the switch is carried out at its first check', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, turnId: '', started: [SHELL], next: { to: 'personal', reason: 'rate_limit' } }
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await clock.advance(61_000)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', reason: 'rate_limit' }))
  })

  test('a turn taken over whose end was lost is over once the next one begins', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [] }
    h.status = undefined
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.session.measure(measure(97))
    await $.turn.start({ text: 'n', turnId: 't2' })
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('the turn that the last end notice begins is not cut off', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, turnId: '', started: [SHELL], next: { to: 'personal', reason: 'threshold' } }
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.prompt.submit(ended(SHELL))
    await clock.advance(500)
    await $.turn.start({ text: 'n', turnId: 't2' })
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete(turnDone('t2'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a turn that this copy never heard of is not cut off', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, turnId: '', started: [SHELL], next: { to: 'personal', reason: 'threshold' } }
    h.status = 'busy'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.prompt.submit(ended(SHELL))
    // Between two of the minute's checks, so that the change of state alone can bring the end.
    await clock.advance(100_000)
    expect(h.isEnded()).toBe(false)
    h.status = 'idle'
    await $.session.state({ status: 'idle' })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a Claude Code that does not say what the session does: the turns that were heard count', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.status = undefined
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(97))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
  })

  test('a limit that comes before session.start is done is decided once it is', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [] }
    const clock = mock.clock(on, { now: NOW })
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    expect(h.toasts).toEqual([])
    await $.session.start(SDK_START)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    expect(noted(h)).toEqual(expect.objectContaining({ to: 'personal', reason: 'rate_limit' }))
  })

  test('a model limit that comes before session.start is done is still noted on this account', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, started: [] }
    const clock = mock.clock(on, { now: NOW })
    await $.classic.StopFailure({ error: 'rate_limit', last_assistant_message: "You've hit your Fable limit · resets Jan 2 at 1pm" } as never)
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await $.session.start(SDK_START)
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    const mine = JSON.parse(h.files.get(`${BASE}/usage/work.json`) ?? '{}') as AccountUsage
    expect(Object.keys(mine.exhaustedModels ?? {})).toEqual(['fable'])
  })

  test('the pending switch is kept by the host, and forgotten there when it is given up', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.classic.StopFailure({ error: 'rate_limit' } as never)
    expect(h.kept?.next).toEqual({ to: 'personal', reason: 'rate_limit' })
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    await clock.advance(800)
    expect(h.isEnded()).toBe(true)
    await clock.advance(10_000)
    expect(h.kept?.next).toBeNull()
  })

  test('a job taken over from a call and then ended does not come back with the next copy', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.kept = { ...inTurn, turnId: '', started: [], calls: ['toolu_b'] }
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.prompt.submit(ended(SHELL))
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [] }))
  })

  test('a call that was refused leaves nothing behind once its turn is over', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    h.toolDenied.add('toolu_b')
    await $.tool.call({ tool: 'Bash', command: 'make', run_in_background: true, tool_use_id: 'toolu_b' } as never)
    expect(h.callsDuring).toEqual([['toolu_b']])
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [] }))
    await $.turn.complete({ ...turnDone('t1'), reason: 'error' as const })
    expect(h.kept).toEqual(expect.objectContaining({ calls: [], started: [] }))
  })

  test('a Stop without a task list leaves the known jobs as they are', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { run_in_background: true }, tool_response: { backgroundTaskId: 'b7' }, tool_use_id: 'toolu_b' } as never)
    await $.session.measure(measure(97))
    await $.classic.Stop({ stop_hook_active: false } as never)
    await $.turn.complete(turnDone('t1'))
    await clock.advance(120_000)
    expect(h.isEnded()).toBe(false)
  })

  test('a claude below the session inherits the variable and is left alone', async ($, on) => {
    const h = host(on, SDK_ENV, files())
    h.ownPid = '4242'
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(SDK_START)
    await $.turn.start({ text: 'go', turnId: 't1' })
    await $.session.measure(measure(99))
    await $.turn.complete(turnDone('t1'))
    await clock.advance(5_000)
    expect(h.isEnded()).toBe(false)
    expect(noted(h)).toBeUndefined()
  })
})

describe('probes', () => {
  const STALE = new Date(NOW - 7 * 3_600_000).toISOString()
  const spare = { configDir: `${BASE}/spare`, email: 'me@example.com', orgId: 'org-spare', enabled: true }
  const full = { configDir: `${BASE}/full`, email: 'me@example.com', orgId: 'org-full', enabled: true }

  function probeFiles(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...files(),
      [`${BASE}/accounts.json`]: JSON.stringify({ version: 1, accounts: { ...REGISTRY.accounts, spare, full } }),
      [`${BASE}/usage/full.json`]: JSON.stringify({ ...reading('full', 100, STALE), windows: { seven_day: { percentUsed: 100, resetsAt: LATER } } }),
      ...extra,
    }
  }

  test('shortly after start, an account with no reading is probed and a full one is left alone', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, probeFiles())
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await clock.advance(3_000)
    expect(h.probed).toEqual(['spare'])
    expect(h.files.has(`${BASE}/usage/spare.probe.json`)).toBe(false)
    const argv = h.runs.find(r => r[0] === 'env')!
    expect(argv).toContain('--strict-mcp-config')
    expect(argv.some(a => a.startsWith('CLAUDE_CODE_PLUGIN_DIRS='))).toBe(true)
    // The reading the probe produced is in the pane's data from then on.
    await clock.advance(60_000)
    expect(h.probed).toEqual(['spare'])
  })

  test('a failed probe is said once and backed off for thirty minutes, for every session', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, probeFiles())
    h.probesFail = true
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await clock.advance(3_000)
    expect(h.probed).toEqual(['spare'])
    const mark = JSON.parse(h.files.get(`${BASE}/usage/spare.probe.json`) ?? '{}') as { failedAt?: string }
    expect(mark.failedAt).toBe(new Date(NOW + 3_000).toISOString())
    expect(h.logs.filter(l => l.includes('probe of spare failed')).length).toBe(1)
    await clock.advance(10 * 60_000)
    expect(h.probed).toEqual(['spare'])
    await clock.advance(21 * 60_000)
    expect(h.probed).toEqual(['spare', 'spare'])
    expect(h.logs.filter(l => l.includes('probe of spare failed')).length).toBe(1)
  })

  test('a probe another session started is not doubled; /quota-probe overrides a backoff but not that', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, probeFiles({ [`${BASE}/usage/spare.probe.json`]: JSON.stringify({ startedAt: new Date(NOW - 30_000).toISOString() }) }))
    const clock = mock.clock(on, { now: NOW })
    await $.session.start(START)
    await clock.advance(3_000)
    expect(h.probed).toEqual([])
    const run = { command: 'quota-probe', args: 'spare', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never
    expect((await $.command.run(run)).text).toBe('Could not probe spare.')
    h.files.set(`${BASE}/usage/spare.probe.json`, JSON.stringify({ failedAt: new Date(NOW).toISOString() }))
    expect((await $.command.run(run)).text).toBe('Probed spare.')
    expect(h.probed).toEqual(['spare'])
  })
})

describe('setup and pane', () => {
  test('/quota-setup writes the shims, keeps a foreign file, and points at the PATH line', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, { ...files(), [`${HOME}/.local/bin/cr`]: '#!/bin/sh\necho mine\n' })
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    const result = await $.command.run({ command: 'quota-setup', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    expect(h.files.get(`${HOME}/.local/bin/claude-rotate`)).toContain(SHIM_MARKER)
    expect(h.files.get(`${HOME}/.local/bin/claude-rotate`)).toContain('scripts/claude-rotate')
    expect(h.files.get(`${HOME}/.local/bin/quota-accounts`)).toContain('scripts/quota-accounts')
    expect(h.files.get(`${HOME}/.local/bin/cr`)).toBe('#!/bin/sh\necho mine\n')
    expect(h.runs.some(argv => argv[0] === 'chmod' && argv[2] === `${HOME}/.local/bin/claude-rotate`)).toBe(true)
    expect(result.text).toContain('Left /home/u/.local/bin/cr alone')
    expect(result.text).toContain('export PATH="/home/u/.local/bin:$PATH"')
    expect(result.text).toContain('Accounts registered: work, personal')
  })

  test('the pane lists every account and offers the next one', async ($, on) => {
    const h = host(on, LAUNCHER_ENV, files())
    mock.clock(on, { now: NOW })
    await $.session.start(START)
    for (const surface of ['terminal', 'desktop'] as const) {
      const pane = await $.ui.mount({
        plugin: 'quota-rotate',
        surface,
        component: 'Pane',
        requestId: 'quota',
        props: { title: 'Quota', isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { top: 0 }, view: { rows: 20 } } as never,
      })
      const texts = (await pane.findAll({ type: 'Text' })).map(t => t.text)
      expect(texts.some(t => t.includes('work'))).toBe(true)
      expect(texts.some(t => t.includes('personal'))).toBe(true)
      expect(texts.some(t => t.includes('next: personal (10%)'))).toBe(true)
      expect((await pane.find({ type: 'Button', key: 'switch' }))?.props.label).toBe('Switch to personal')
      await pane.unmount()
    }
    expect(h.isEnded()).toBe(false)
  })
})
