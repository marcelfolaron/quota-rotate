// quota-rotate: one reading per account on disk, a pane over all of them, and a
// handoff to the launcher when this account runs out.
//
// Identity: QUOTA_ROTATE_ACCOUNT (set by scripts/claude-rotate), else derived
// from CLAUDE_CONFIG_DIR, then corrected by `claude auth status` when the
// registry knows the account's email.
//
// Handoff: the mod writes the handoff file, waits until the session is idle (no
// turn, no running agent or background task), then ends the process with SIGTERM.
// `/exit` through the command API cannot do this: with a background task running
// it opens a confirmation nobody answers. The launcher sees the exit, reads the
// file and relaunches under the next account with `--resume`.
//
// Under a program that drives claude over stream-json (the Agent SDK) nothing relaunches
// here: claude ends itself once nothing at all runs in it, and the host's next turn starts
// a new claude through the launcher, with the host's own resume, MCP and permission setup.
import { atom, read, update } from 'claude-code'
import type { AgentStatus, EngineInterface, Register, SessionRateLimit, SessionState } from 'claude-code'

import type { AccountUsage, Handoff, Registry, RegistryAccount, Snapshot, Work } from '../types'
import type { ProbeMark } from './policy'
import {
  accountNameOf,
  bar,
  BASE_DIR_NAME,
  bindingPercent,
  clampThreshold,
  colorOf,
  END_HELD_EXIT,
  endedTaskIds,
  endSessionArgv,
  formatAge,
  formatReset,
  hasReading,
  heldJobs,
  isInstalled,
  isModelAnswer,
  isNoteOfLaunch,
  isSdkSession,
  isStale,
  jobKindOf,
  leavesWork,
  limitedModelOf,
  limitTextOf,
  matchAccount,
  modelLimitUntil,
  namesOfLogin,
  NO_WORK,
  ownPidArgv,
  ownRelayPid,
  ownsHandoff,
  parentPidArgv,
  parseToolShells,
  pickNext,
  PROBE_AFTER_MS,
  PROBE_RETRY_MS,
  PROBE_TIMEOUT_MS,
  probeArgv,
  probeVerdict,
  rankCandidates,
  relaySignalArgv,
  pipeClearAt,
  sdkEndDelayMs,
  sdkLogPath,
  sdkNextPath,
  SHIM_MARKER,
  SHIMS,
  shimScript,
  startedTaskId,
  stayText,
  takenOver,
  toolShellsArgv,
  windowLabel,
  withoutTried,
} from './policy'
import type { EndHold, ToolShells } from './policy'

const PANE = 'quota'
const REFRESH_MS = 60_000
const NAG_MS = 10 * 60_000
/** Between the toast and the signal, so the toast is seen and the turn's bookkeeping is done. */
const EXIT_DELAY_MS = 750
/** A process still alive this long after SIGTERM did not take it: the switch is given back to the person. */
const EXIT_GRACE_MS = 10_000
/** Before a handoff, a target's reading older than this is refreshed first. */
const PROBE_BEFORE_SWITCH_MS = 3_600_000
const BUSY_AGENT: ReadonlySet<AgentStatus> = new Set<AgentStatus>(['pending', 'running', 'waiting'])

const snapshot = atom({ plugin: 'quota-rotate', key: 'snapshot' } as const, {})
const registry = atom({ plugin: 'quota-rotate', key: 'registry' } as const, {})
const keptWork = atom({ plugin: 'quota-rotate', key: 'work' } as const, NO_WORK)

type Identity = {
  me: string
  /** The name the launcher started it under; `me` is another one when the login belongs to another entry. */
  launchedAs: string
  configDir: string
  home: string
  baseDir: string
  handoffPath: string | undefined
  /** An SDK host started this claude through the launcher, and starts the next one too. */
  isSdk: boolean
  /** The relay between that host and this claude, which starts the next claude after a hard limit. */
  relayPid: number | undefined
  switchAt: number
  claudeBin: string
  /** A headless probe run: record only, never probe, switch or draw. */
  isProbe: boolean
  isInteractive: boolean
  isInstalled: boolean
}

type Pending = {
  to: string
  reason: Handoff['reason']
  /** Said once: what the switch waits for. */
  isAnnounced: boolean
}

let identity: Identity = {
  me: 'default',
  launchedAs: 'default',
  configDir: '',
  home: '',
  baseDir: '',
  handoffPath: undefined,
  isSdk: false,
  relayPid: undefined,
  switchAt: 95,
  claudeBin: 'claude',
  isProbe: false,
  isInteractive: false,
  isInstalled: false,
}
let isIdentified = false
/** How this process stands to the launcher, for the start line: under it, not started by it, or no launcher. */
let launcherNote = 'no launcher: switches are manual'
/** Set from the moment a handoff is written until the process ends or the switch is given up. */
let isSwitching = false
let pending: Pending | undefined
let lastNagAt = 0
const probing = new Set<string>()
/** Accounts whose last probe from this session failed: the failure is said once, not on every retry. */
const probeFailed = new Set<string>()
/** Turns in flight, by id. */
const turns = new Set<string>()
/** What runs in this session; changed through changeWork alone, which keeps the host's copy in step. */
let work: Work = NO_WORK
/** Whether `work` was read from the host's copy yet. */
let isWorkLoaded = false
/** The turn that `work` named when this copy took it over: its end can have been lost with the old copy. */
let takenTurn = ''
/** Whether `session.start` told this copy who it is. After a reload other events can come before that. */
let isStarted = false
/** A usage limit that came before that; decided once it did. */
let missedLimit: { message: string | undefined } | undefined
/** When the host can have read what this session put out: an SDK session does not end before it. */
let outputReadAt = 0
/** Counts turns begun, agents' too: an SDK session's end, scheduled at one count, is off once another turn began. */
let turnCount = 0
/** The same without the agents' turns: what counts at a hard limit. */
let ownTurnCount = 0
/** The reason and turn count an SDK session's end is scheduled for, so it is scheduled, and signalled, once. */
let endingAt: string | undefined
/** The own turn count at which Claude Code's word alone held an end at a hard limit back: it does so once. */
let heldByStatusAt: number | undefined
/** The end of this process is being carried out, or its signal was sent: no second one starts. */
let isEnding = false
/** A check asked for the switch while an end was being carried out; it is asked again when that end sent no signal. */
let isAskedAgain = false
/** The limit last decided, as its turn count and message: two signals can report one limit. */
let limitHeard: string | undefined
/** Whether Claude Code raised a classic event in this process: some accounts get none. For the log. */
let heardClassic = false
/** What the session was last found busy with, so the log has a line when that changes, not at every check. */
let loggedBusy: string | undefined

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T
  } catch {
    return undefined
  }
}

function usageDir(): string {
  return `${identity.baseDir}/usage`
}

async function readIfExists($: EngineInterface, path: string): Promise<string | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  try {
    return String(await $.fs.read(path))
  } catch {
    return undefined
  }
}

async function loadRegistry($: EngineInterface): Promise<void> {
  const parsed = parseJson<Registry>((await readIfExists($, `${identity.baseDir}/accounts.json`)) ?? '')
  await update($, registry, () => parsed?.accounts ?? {})
}

/** Re-reads every account's last reading; a half-written file is skipped until the next pass. */
async function refreshSnapshot($: EngineInterface): Promise<Snapshot> {
  const next: Snapshot = {}
  if (await $.fs.exists(usageDir())) {
    for (const entry of await $.fs.list(usageDir())) {
      if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
      const parsed = parseJson<AccountUsage>((await readIfExists($, `${usageDir()}/${entry.name}`)) ?? '')
      if (parsed?.version === 1 && typeof parsed.account === 'string' && parsed.windows) next[parsed.account] = parsed
    }
  }
  await update($, snapshot, () => next)
  return next
}

/** Writes this account's reading: temp file then rename, so a reader never sees a torn file. */
async function record(
  $: EngineInterface,
  limits: readonly SessionRateLimit[],
  limited: Record<string, string> = {},
): Promise<void> {
  const windows: AccountUsage['windows'] = {}
  for (const limit of limits) {
    windows[limit.kind] = limit.resetsAt === undefined
      ? { percentUsed: limit.percentUsed }
      : { percentUsed: limit.percentUsed, resetsAt: limit.resetsAt }
  }
  // Another session of this account can have noted a model limit since: the file has it, this one's memory may not.
  const nowMs = await $.clock.now()
  const known = parseJson<AccountUsage>((await readIfExists($, `${usageDir()}/${identity.me}.json`)) ?? '')?.exhaustedModels
  const exhausted = Object.entries({ ...known, ...limited }).filter(([, until]) => Date.parse(until) > nowMs)
  const reading: AccountUsage = {
    version: 1,
    account: identity.me,
    configDir: identity.configDir,
    observedAt: new Date(nowMs).toISOString(),
    windows,
    ...(exhausted.length > 0 ? { exhaustedModels: Object.fromEntries(exhausted) } : {}),
    sessionId: await $.session.id(),
  }
  const final = `${usageDir()}/${identity.me}.json`
  const temp = `${final}.${Math.random().toString(36).slice(2, 8)}.tmp`
  await $.fs.write(temp, JSON.stringify(reading, null, 2) + '\n')
  const moved = await $.process.run(['mv', '-f', temp, final], { timeoutMs: 5_000 })
  if (moved.exitCode !== 0) $.ui.log(`could not write ${final}: ${moved.stderr.trim()}`)
  await update($, snapshot, current => ({ ...current, [identity.me]: reading }))
}

/** Where this plugin lives right now, for the shims `/quota-setup` writes; refreshed every start, since an update moves it. */
async function writePluginRoot($: EngineInterface): Promise<void> {
  const path = `${identity.baseDir}/plugin-root`
  const current = (await readIfExists($, path))?.trim()
  if (current !== $.plugin.root) await $.fs.write(path, `${$.plugin.root}\n`)
}

/** Matches the live login's email against the registry, so a manual /login is attributed correctly. */
async function identify($: EngineInterface): Promise<void> {
  try {
    const ran = await $.process.run([identity.claudeBin, 'auth', 'status', '--json'], { timeoutMs: 20_000 })
    if (ran.exitCode !== 0) {
      $.ui.log(`auth status exited ${ran.exitCode}: ${(ran.stderr || ran.stdout).trim().slice(0, 160)}`)
      return
    }
    const status = parseJson<{ email?: string; orgId?: string }>(ran.stdout)
    if (!status?.email) {
      $.ui.log(`auth status gave no email: ${ran.stdout.trim().slice(0, 160)}`)
      return
    }
    const accounts = await read($, registry)
    const match = matchAccount(accounts, status)
    if (match === undefined) {
      $.ui.log(`login ${status.email} (org ${status.orgId ?? '?'}) matches no registered account; tracking as ${identity.me}`)
      return
    }
    isIdentified = true
    if (match !== identity.me) {
      $.ui.log(`login is ${match} (${status.email}); tracking that account`)
      identity = { ...identity, me: match }
    }
  } catch (error) {
    $.ui.log(`could not run claude auth status: ${String(error).slice(0, 200)}`)
  }
}

function configDirOf(account: string, accounts: Record<string, RegistryAccount>): string | undefined {
  const dir = accounts[account]?.configDir
  if (dir === undefined || dir === `${identity.home}/.claude`) return undefined
  return dir
}

function probeMarkPath(account: string): string {
  return `${usageDir()}/${account}.probe.json`
}

async function readProbeMark($: EngineInterface, account: string): Promise<ProbeMark | undefined> {
  return parseJson<ProbeMark>((await readIfExists($, probeMarkPath(account))) ?? '')
}

/**
 * Runs one headless turn under `account`; that account's mod writes its reading, then we re-read.
 * The mark file tells other sessions a probe is running, and after a failure keeps every session
 * off that account for a while. `isForced` (a person asked) ignores everything but a running probe.
 */
async function probe($: EngineInterface, account: string, isForced = false): Promise<boolean> {
  if (identity.isProbe || probing.has(account) || account === identity.me) return false
  const accounts = await read($, registry)
  if (!(account in accounts)) return false
  const nowMs = await $.clock.now()
  const verdict = probeVerdict((await read($, snapshot))[account], await readProbeMark($, account), nowMs, PROBE_AFTER_MS, isForced)
  if (verdict !== 'due') return false
  probing.add(account)
  $.ui.status(`probing ${account}…`)
  await $.fs.write(probeMarkPath(account), JSON.stringify({ startedAt: new Date(nowMs).toISOString() }) + '\n')
  let failure: string | undefined
  try {
    const ran = await $.process.run(
      probeArgv(account, configDirOf(account, accounts), {
        claudeBin: identity.claudeBin,
        ...(identity.isInstalled ? {} : { pluginRoot: $.plugin.root }),
      }),
      { cwd: identity.home, timeoutMs: PROBE_TIMEOUT_MS },
    )
    if (ran.exitCode !== 0) failure = `exited ${ran.exitCode}: ${(ran.stderr || ran.stdout).trim().slice(0, 200)}`
  } catch (error) {
    failure = String(error).slice(0, 200)
  } finally {
    probing.delete(account)
    $.ui.status(undefined)
  }
  if (failure === undefined) {
    probeFailed.delete(account)
    await $.process.run(['rm', '-f', probeMarkPath(account)], { timeoutMs: 5_000 })
    await refreshSnapshot($)
    return true
  }
  await $.fs.write(probeMarkPath(account), JSON.stringify({ failedAt: new Date(await $.clock.now()).toISOString() }) + '\n')
  if (!probeFailed.has(account)) {
    probeFailed.add(account)
    $.ui.log(`probe of ${account} failed (${failure}); next try in ${Math.round(PROBE_RETRY_MS / 60_000)} min`)
  }
  return false
}

/** Probes every other registered account whose reading is due a refresh, one at a time. */
async function probeStale($: EngineInterface, maxAgeMs: number, isForced = false): Promise<void> {
  if (identity.isProbe || !identity.isInteractive) return
  const nowMs = await $.clock.now()
  const snap = await read($, snapshot)
  const accounts = await read($, registry)
  for (const account of Object.keys(accounts)) {
    if (account === identity.me || accounts[account]?.enabled === false) continue
    if (isForced || isStale(snap[account], nowMs, maxAgeMs)) await probe($, account, isForced)
  }
}

function myPercent(snap: Snapshot, nowMs: number): number {
  return bindingPercent(snap[identity.me], nowMs)
}

/**
 * The handoff path this process may use. Every `claude` started under a session inherits the
 * launcher's QUOTA_ROTATE_HANDOFF, a `claude -p` a session runs from its Bash tool included. Such a
 * run must neither write nor remove the file, or the launcher resumes that run instead of the session
 * (2026-12-05). A session moved to the background runs under Claude Code's background host, not
 * under the launcher, which still waits on its own claude. So the path counts only when the launcher
 * it names started this claude. When that cannot be read, the session runs without the handoff:
 * switches are manual.
 */
async function ownHandoffPath($: EngineInterface, offered: string | undefined): Promise<{ path: string | undefined; note: string }> {
  if (offered === undefined || offered === '') return { path: undefined, note: 'no launcher: switches are manual' }
  try {
    const ran = await $.process.run(parentPidArgv(), { timeoutMs: 5_000 })
    if (ran.exitCode !== 0) {
      return { path: undefined, note: `launcher not checked (${(ran.stderr || ran.stdout).trim().slice(0, 120)}): switches are manual` }
    }
    if (ownsHandoff(offered, ran.stdout)) return { path: offered, note: 'under claude-rotate' }
    return { path: undefined, note: `not started by claude-rotate (parent ${ran.stdout.trim()}): switches are manual` }
  } catch (error) {
    return { path: undefined, note: `launcher not checked (${String(error).slice(0, 120)}): switches are manual` }
  }
}

/** True when an SDK host started this very claude through the launcher; a claude below it only inherits the variable. */
async function isOwnSdkSession($: EngineInterface, offered: string | undefined): Promise<boolean> {
  if (offered === undefined || offered === '') return false
  try {
    const ran = await $.process.run(ownPidArgv(), { timeoutMs: 5_000 })
    return ran.exitCode === 0 && isSdkSession(offered, ran.stdout)
  } catch {
    return false
  }
}

async function writeHandoff($: EngineInterface, to: string, reason: Handoff['reason']): Promise<boolean> {
  const notePath = sdkNextPath(identity.baseDir, await $.session.id())
  const path = identity.isSdk ? notePath : identity.handoffPath
  if (path === undefined) return false
  const handoff: Handoff = {
    version: 1,
    from: identity.me,
    to,
    sessionId: await $.session.id(),
    cwd: await $.session.cwd(),
    reason,
    at: new Date(await $.clock.now()).toISOString(),
  }
  // `launchedAs` by its name alone: when it is not `me`, its entry holds a login that it had before.
  if (reason === 'rate_limit') handoff.tried = [...new Set([...(work.tried ?? []), identity.launchedAs, ...namesOfLogin(await read($, registry), identity.me)])]
  const text = JSON.stringify(handoff, null, 2) + '\n'
  // In a terminal the launcher reads the handoff and removes it. The mod of the next process learns from
  // the note what was tried, also under a launcher that an older version of this plugin started.
  // A switch that no limit asked for takes the note of an earlier one back.
  if (!identity.isSdk && notePath !== undefined) {
    const noting = reason === 'rate_limit' ? $.fs.write(notePath, text) : $.process.run(['rm', '-f', notePath], { timeoutMs: 5_000 })
    await noting.catch(error => $.ui.log(`could not note the accounts tried: ${String(error).slice(0, 200)}`))
  }
  await $.fs.write(path, text)
  return true
}

/** In a terminal, after a switch at a hard limit: takes over which accounts were tried, from the note of the process before. */
async function takeTried($: EngineInterface): Promise<void> {
  if (identity.isSdk || identity.handoffPath === undefined) return
  const sessionId = await $.session.id()
  const path = sdkNextPath(identity.baseDir, sessionId)
  const note = path === undefined ? undefined : parseJson<Handoff>((await readIfExists($, path)) ?? '')
  if (path === undefined || note === undefined || !isNoteOfLaunch(note, sessionId, identity.launchedAs, await $.clock.now())) return
  await $.process.run(['rm', '-f', path], { timeoutMs: 5_000 })
  // A note that could not be removed is not taken a second time, after a reload of the mod.
  if (work.continued === note.at) return
  await changeWork($, current => ({ ...current, continued: note.at, tried: note.tried ?? [], isLauncherPromptDue: true }))
}

/** Every account counts again for the work of this session. */
async function forgetTried($: EngineInterface): Promise<void> {
  if ((work.tried ?? []).length === 0) return
  await changeWork($, current => ({ ...current, tried: [], isLauncherPromptDue: false })).catch(error => $.ui.log(`could not clear the accounts tried: ${String(error).slice(0, 200)}`))
}

/**
 * A prompt came. That of a person, or of the host, means that somebody decided to go on, so every account
 * counts again. The launcher's own prompt, which comes first in a terminal, looks like a person's there.
 */
async function hearPrompt($: EngineInterface, origin: string): Promise<void> {
  if (origin === 'plugin' || origin === 'task-notification') return
  await loadWork($)
  if (work.isLauncherPromptDue !== true) await forgetTried($)
  else if (origin === 'composer') await changeWork($, current => ({ ...current, isLauncherPromptDue: false }))
}

/** The relay that started this very claude; a claude below it only inherits the variable. */
async function findRelay($: EngineInterface, offered: string | undefined): Promise<number | undefined> {
  if (offered === undefined || offered === '') return undefined
  try {
    const ran = await $.process.run(parentPidArgv(), { timeoutMs: 5_000 })
    return ran.exitCode === 0 ? ownRelayPid(offered, ran.stdout) : undefined
  } catch {
    return undefined
  }
}

/** Tells the relay to keep the host's lines back, or to pass them on again. Without a relay there is nothing to tell. */
async function signalRelay($: EngineInterface, what: 'hold' | 'release'): Promise<void> {
  if (identity.relayPid === undefined) return
  try {
    await $.process.run(relaySignalArgv(identity.relayPid, what), { timeoutMs: 5_000 })
  } catch {
    // Not held, a prompt of this second can end with the process, as without a relay. Not released, the relay does it itself.
  }
}

/** After a switch at a hard limit: asks the model to go on with the turn that the limit cut. Once for each switch. */
async function continueWork($: EngineInterface): Promise<void> {
  const token = await $.env.get('QUOTA_ROTATE_CONTINUE')
  const text = await $.env.get('QUOTA_ROTATE_CONTINUE_PROMPT')
  if (identity.relayPid === undefined || !token || !text || work.continued === token) return
  const tried = ((await $.env.get('QUOTA_ROTATE_TRIED')) ?? '').split(',').filter(name => name !== '')
  await changeWork($, current => ({ ...current, continued: token, tried }))
  await logDecision($, 'goes on', { tried })
  // Not awaited: it waits until the session is idle, and the session starts once this hook returned.
  $.prompt.submit({ text }).catch(error => $.ui.log(`could not go on after the switch: ${String(error).slice(0, 200)}`))
}

/** A handoff file nobody consumed (a reload, a refused exit) would relaunch the session on its next ordinary exit. */
async function dropHandoff($: EngineInterface): Promise<void> {
  if (identity.handoffPath === undefined || !(await $.fs.exists(identity.handoffPath))) return
  await $.process.run(['rm', '-f', identity.handoffPath], { timeoutMs: 5_000 })
}

/**
 * Takes over what an earlier copy of this mod recorded in the same claude; nothing on a first load.
 * `session.start` is too late for it: after a reload the other events do not wait for that one.
 */
async function loadWork($: EngineInterface): Promise<void> {
  if (isWorkLoaded) return
  const kept = await read($, keptWork)
  if (isWorkLoaded) return
  isWorkLoaded = true
  work = takenOver(kept)
  takenTurn = work.turnId
  if (takenTurn !== '') turns.add(takenTurn)
  // For the next copy as well: a turn's end clears the calls in the host's record.
  if (kept.calls.length > 0) await update($, keptWork, takenOver)
}

/**
 * What Claude Code says the session does: it knows the turns whose events went to a copy that is gone.
 * Undefined where it does not say; an answer that cannot be read counts as busy.
 */
async function sessionStatus($: EngineInterface): Promise<SessionState['status'] | undefined> {
  try {
    return (await $.session.info()).state?.status
  } catch {
    return 'busy'
  }
}

/** Whether jobs are tracked: an SDK session's end ends them, and before `session.start` this can be one. */
function tracksJobs(): boolean {
  return identity.isSdk || !isStarted
}

/**
 * Applies one change to the record and to the host's copy, which a reload of this mod starts from. The
 * host gets the change, not the record: an old copy's last hooks can still write beside the new one's.
 */
async function changeWork($: EngineInterface, change: (current: Work) => Work): Promise<void> {
  await loadWork($)
  work = change(work)
  await update($, keptWork, change)
}

/** True while the switch that waits is one at a hard limit: the account answers nothing more. */
function isAtLimit(): boolean {
  return pending?.reason === 'rate_limit'
}

/** The turns begun so far, to see whether one began meanwhile: at a hard limit the session's own alone. */
function turnsBegun(isHard: boolean): number {
  return isHard ? ownTurnCount : turnCount
}

/** What the session is in the middle of, or undefined when it is idle. */
async function busyWith($: EngineInterface, isForced: boolean): Promise<string | undefined> {
  try {
    await loadWork($)
    if (turns.has(takenTurn) && (await sessionStatus($)) === 'idle') turns.delete(takenTurn)
  } catch {
    return 'a task check'
  }
  // At a hard limit the session's own turn alone: an agent's fails on the same limit, and the end of one
  // that died on it may never be raised (2026-12-30: a session waited for two of them until it was ended by hand).
  if (isAtLimit() ? turns.has(work.turnId) : turns.size > 0) return 'this turn'
  if (identity.isSdk) return sdkBusyWith($)
  // A forced switch (rate limit, or asked for) waits for the turn alone: agents on this account are blocked too.
  if (isForced) return undefined
  let agents = 0
  try {
    agents = (await $.agent.list()).filter(agent => BUSY_AGENT.has(agent.status)).length
  } catch {
    agents = 0
  }
  if (agents > 0) return agents === 1 ? 'the running agent' : `${agents} running agents`
  const tasks = work.background.filter(task => task.status === 'running' || task.status === 'pending').length
  if (tasks > 0) return tasks === 1 ? 'the background task' : `${tasks} background tasks`
  return undefined
}

/** This session's tool shells as the process list shows them; undefined when it cannot be read. */
async function toolShells($: EngineInterface): Promise<ToolShells | undefined> {
  try {
    const ran = await $.process.run(toolShellsArgv(), { timeoutMs: 5_000 })
    return ran.exitCode === 0 ? parseToolShells(ran.stdout) : undefined
  } catch {
    return undefined
  }
}

/** Counts output on its way to the host: an SDK session does not end before the host can have read it. */
async function noteOutput($: EngineInterface, length: number): Promise<void> {
  outputReadAt = pipeClearAt(outputReadAt, await $.clock.now(), length)
}

/** Adds one line to the SDK session's decision log. A log that cannot be written never stops a switch. */
async function logDecision($: EngineInterface, what: string, detail: Record<string, unknown> = {}): Promise<void> {
  if (!identity.isSdk || identity.baseDir === '') return
  try {
    const path = sdkLogPath(identity.baseDir, await $.session.id())
    if (path === undefined) return
    const line = JSON.stringify({
      at: new Date(await $.clock.now()).toISOString(),
      what,
      account: identity.me,
      ...detail,
      started: work.started.length,
      background: work.background.length,
      wakeups: work.wakeups,
      seesShells: work.seesShells === true,
      heardClassic,
    })
    await $.process.run(['sh', '-c', 'mkdir -p "$(dirname "$1")" && printf \'%s\\n\' "$2" >> "$1"', 'sh', path, line], { timeoutMs: 5_000 })
  } catch {
    // Nothing to do: the switch goes on without its log line.
  }
}

/**
 * As busyWith, for an SDK session, where ending the process ends everything in it and the host cannot
 * bring it back: at the threshold every agent, command, watch and wakeup is waited for, and what cannot
 * be read counts as running. At a hard limit nothing of it is: the session answers nobody until it is
 * switched, a command that waits for CI runs for an hour or two, and the resumed session is told what
 * stopped and starts again what it needs. The process list is asked last: it costs a process.
 */
async function sdkBusyWith($: EngineInterface): Promise<string | undefined> {
  if (!work.hasFinishedTurn) return 'the first turn'
  if (isAtLimit()) return undefined
  try {
    const agents = (await $.agent.list()).filter(agent => BUSY_AGENT.has(agent.status)).length
    if (agents > 0) return agents === 1 ? 'the running agent' : `${agents} running agents`
  } catch {
    return 'an agent check'
  }
  const tasks = heldJobs(work, work.seesShells === true)
  if (tasks > 0) return tasks === 1 ? 'the background task' : `${tasks} background tasks`
  if (work.wakeups > 0) return 'the scheduled work'
  const shells = await toolShells($)
  if (shells === undefined) return 'a command check'
  if (shells.commands > 0) return shells.commands === 1 ? 'the background command' : `${shells.commands} background commands`
  if (shells.watches > 0) return shells.watches === 1 ? 'the watch' : `${shells.watches} watches`
  return undefined
}

/**
 * Whether Claude Code itself says that the session is not free. At a hard limit a busy one is free all
 * the same while an agent runs: it says busy for an agent as well as for a turn.
 */
async function isHeldByStatus($: EngineInterface, isHard: boolean): Promise<boolean> {
  const status = await sessionStatus($)
  if (status === undefined || status === 'idle') return false
  if (!isHard) return true
  try {
    if ((await $.agent.list()).some(agent => BUSY_AGENT.has(agent.status))) return false
  } catch {
    return false
  }
  // It can be a turn that this copy has not heard of yet. Its start is heard before the next check; a
  // session that stays busy without one would answer nobody.
  if (heldByStatusAt === ownTurnCount) return false
  heldByStatusAt = ownTurnCount
  await logDecision($, 'held back', { by: 'the session status' })
  return true
}

function giveUpSwitch($: EngineInterface, text: string): void {
  isSwitching = false
  pending = undefined
  if (identity.isSdk) changeWork($, current => ({ ...current, next: null })).catch(error => $.ui.log(`could not clear the switch: ${String(error).slice(0, 200)}`))
  $.ui.status(undefined)
  $.ui.toast(text, { timeoutMs: 15_000 })
}

/**
 * Ends this process with SIGTERM; the launcher takes over. Still alive after the grace period, the
 * switch is handed back. One at a time: the checks before the signal take a second, a check that
 * arrives meanwhile would schedule a second end, and its signal would reach a process that is closing.
 */
async function endSession($: EngineInterface, to: string): Promise<void> {
  if (isEnding) return
  isEnding = true
  isAskedAgain = false
  let isSent = false
  try {
    isSent = await sendEnd($, to)
  } finally {
    if (!isSent) isEnding = false
  }
  if (!isSent) {
    // The checks that arrived meanwhile were turned away: one of them may have been the last event.
    await signalRelay($, 'release')
    if (isAskedAgain && pending !== undefined) await attemptSwitch($)
    return
  }
  $.clock.after(EXIT_GRACE_MS, () => {
    isEnding = false
    void signalRelay($, 'release')
    if (isSwitching) giveUpSwitch($, identity.isSdk ? `this process did not end: the session stays on ${identity.me}` : `the session did not end; type /exit to switch to ${to}`)
  })
}

/** endSession's work: true when the signal was sent. */
async function sendEnd($: EngineInterface, to: string): Promise<boolean> {
  const isHard = isAtLimit()
  const endingTurn = turnsBegun(isHard)
  try {
    // The file names the session that ends. A claude with an older copy of this mod, run from a
    // session's shell, can have written its own id there since switchTo did.
    if (identity.isSdk) {
      endingAt = undefined
      // The host can have closed the session, or sent the next prompt, since the switch was scheduled.
      if (pending === undefined) return false
      const checkedAt = turnsBegun(isHard)
      // First of all: a prompt that is passed on before this begins a turn, which the checks below see.
      await signalRelay($, 'hold')
      await writeHandoff($, to, pending.reason)
      if ((await busyWith($, false)) !== undefined) return false
      // Asked here alone: when a turn's end is raised, Claude Code can still say busy.
      if (await isHeldByStatus($, isHard)) return false
      // The checks took time themselves: the script that sends the signal looks at the tool shells once more.
      if (pending === undefined || turnsBegun(isHard) !== checkedAt) return false
    } else if (pending !== undefined) await writeHandoff($, to, pending.reason)
    // The script looks for tool shells itself, in the shell that sends the signal: see END_SESSION_SCRIPT.
    const hold: EndHold = !identity.isSdk || isHard ? 'none' : 'all'
    // Logged before the signal: after it, this process may not live to write a line.
    await logDecision($, 'ends', { to, reason: pending?.reason, hold })
    if (identity.isSdk && (pending === undefined || turnsBegun(isHard) !== endingTurn)) return false
    const ran = await $.process.run(endSessionArgv(hold), { timeoutMs: 10_000 })
    if (identity.isSdk && ran.exitCode === END_HELD_EXIT) {
      // A command runs that the record did not hold: the switch stays pending, and the next check tries again.
      await logDecision($, 'end held back', { to, by: ran.stdout.trim().slice(0, 40) })
      $.ui.status(`switching to ${to} once the background command ends`)
      return false
    }
    if (ran.exitCode === 0 && identity.isSdk) {
      const goesOn = identity.relayPid !== undefined && pending?.reason === 'rate_limit'
      $.ui.log(`${identity.me} is out of quota: this process ends, and ${goesOn ? 'the session goes on' : 'the next turn resumes the session'} as ${to}`)
    }
    if (ran.exitCode !== 0) {
      $.ui.log(`could not end the session: ${(ran.stderr || ran.stdout).trim().slice(0, 200)}`)
      giveUpSwitch($, identity.isSdk ? `could not end this process: the session stays on ${identity.me}` : `type /exit to switch to ${to}`)
      return false
    }
  } catch (error) {
    $.ui.log(`could not end the session: ${String(error).slice(0, 200)}`)
    giveUpSwitch($, identity.isSdk ? `could not end this process: the session stays on ${identity.me}` : `type /exit to switch to ${to}`)
    return false
  }
  return true
}

/** Carries a pending switch out once the session is idle; called at every point that may have made it so. */
async function attemptSwitch($: EngineInterface): Promise<void> {
  if (pending === undefined) return
  const isForced = pending.reason !== 'threshold'
  const busy = await busyWith($, isForced)
  if (busy !== loggedBusy) {
    loggedBusy = busy
    await logDecision($, busy === undefined ? 'free to end' : 'waits', { to: pending?.to, reason: pending?.reason, ...(busy === undefined ? {} : { for: busy }) })
    // The log line took time: the switch can have been given up meanwhile.
    if (pending === undefined) return
  }
  if (busy !== undefined) {
    $.ui.status(`switching to ${pending.to} once ${busy} ends`)
    if (!pending.isAnnounced) {
      pending.isAnnounced = true
      $.ui.toast(`${identity.me} is out of quota: switching to ${pending.to} once ${busy} ends`, { timeoutMs: 10_000 })
    }
    return
  }
  const { to } = pending
  if (isEnding) {
    isAskedAgain = true
    return
  }
  if (identity.isSdk) {
    const isHard = isAtLimit()
    const scheduledAt = turnsBegun(isHard)
    // The two counts are not one: a schedule made at the threshold says nothing about one at a hard limit.
    const schedule = `${isHard ? 'limit' : 'threshold'}:${scheduledAt}`
    if (endingAt === schedule) return
    endingAt = schedule
    $.clock.after(sdkEndDelayMs(outputReadAt, await $.clock.now(), EXIT_DELAY_MS), () => {
      // A turn began meanwhile: its own end schedules the next try, a full delay after its result.
      if (turnsBegun(isHard) === scheduledAt) void endSession($, to)
    })
    return
  }
  $.ui.status(`switching to ${to}…`)
  $.ui.toast(`switching to ${to}: this session resumes there`, { timeoutMs: 8_000 })
  $.clock.after(EXIT_DELAY_MS, () => {
    void endSession($, to)
  })
}

/** Hands the session to `to`: the launcher relaunches under that account and resumes this session id. */
async function switchTo($: EngineInterface, to: string, reason: Handoff['reason']): Promise<void> {
  if (isSwitching) {
    // A switch already waiting is upgraded by a forced one: it no longer waits for agents or tasks.
    if (pending !== undefined && reason !== 'threshold' && pending.reason === 'threshold') {
      pending = { ...pending, reason }
      loggedBusy = undefined
      await writeHandoff($, pending.to, reason)
      await keepSwitch($)
      await logDecision($, 'switch decided', { to: pending.to, reason })
      await attemptSwitch($)
    }
    return
  }
  // Set before anything is awaited: a limit and a full reading come at one moment, and the reading,
  // decided second, would else make a hard limit a switch at the threshold.
  isSwitching = true
  pending = { to, reason, isAnnounced: false }
  if (!(await writeHandoff($, to, reason))) {
    isSwitching = false
    pending = undefined
    $.ui.toast(`not running under claude-rotate; run /login and pick ${to} yourself`, { timeoutMs: 12_000 })
    return
  }
  loggedBusy = undefined
  await keepSwitch($)
  await logDecision($, 'switch decided', { to, reason })
  await attemptSwitch($)
}

/** Records the pending switch of an SDK session: at a hard limit nothing would decide it a second time after a reload. */
async function keepSwitch($: EngineInterface): Promise<void> {
  if (!identity.isSdk || pending === undefined) return
  const next = { to: pending.to, reason: pending.reason }
  await changeWork($, current => ({ ...current, next }))
}

/** The session's model, or undefined where it cannot be read: then every account is a candidate. */
async function sessionModel($: EngineInterface): Promise<string | undefined> {
  try {
    return await $.session.model()
  } catch {
    return undefined
  }
}

/** Notes on this account's reading that it is out of the model the limit message names, so no session is sent back to it. */
async function noteModelLimit($: EngineInterface, message: string | undefined): Promise<void> {
  const family = limitedModelOf(message)
  if (family === undefined) return
  const mine = (await read($, snapshot))[identity.me]
  const limits = Object.entries(mine?.windows ?? {}).map(([kind, window]) => ({ kind, ...window }))
  await record($, limits, { [family]: modelLimitUntil(mine, await $.clock.now()) })
}

/**
 * A usage limit ended a turn; `message` is what Claude Code said. Two signals report it, and an account
 * can get either or both: `StopFailure`, and the message as a row of the conversation. One limit is
 * decided once.
 */
async function hearLimit($: EngineInterface, message: string | undefined, heardBy: string): Promise<void> {
  if (!isStarted) {
    missedLimit = { message }
    return
  }
  // Decided twice, a limit changes nothing the second time: this saves the work and the log line.
  const heard = `${turnCount}:${message ?? ''}`
  if (limitHeard === heard) return
  limitHeard = heard
  await logDecision($, 'limit heard', { by: heardBy })
  await meetLimit($, message)
}

/** A turn failed on a usage limit: `message` is what Claude Code said about it. */
async function meetLimit($: EngineInterface, message: string | undefined): Promise<void> {
  await refreshSnapshot($)
  await noteModelLimit($, message)
  await maybeSwitch($, 'rate_limit', true, { message })
}

/** `limit`: the message of the hard limit that asks for the switch. */
async function maybeSwitch($: EngineInterface, reason: Handoff['reason'], isForced: boolean, limit?: { message: string | undefined }): Promise<void> {
  if (identity.isProbe) return
  let nowMs = await $.clock.now()
  let snap = await read($, snapshot)
  const mine = myPercent(snap, nowMs)
  if (isSwitching) {
    if (isForced) await switchTo($, pending?.to ?? '', reason)
    return
  }
  if (!isForced && mine < identity.switchAt) {
    $.ui.status(mine >= 70 ? `${identity.me} at ${mine}% (switches at ${identity.switchAt}%)` : undefined)
    return
  }
  const accounts = withoutTried(await read($, registry), [...(work.tried ?? []), identity.launchedAs])
  const model = await sessionModel($)
  let to = pickNext(snap, accounts, identity.me, nowMs, identity.switchAt, model)
  // A target chosen on a stale or missing reading is checked first: a probe is 5 s, a wrong handoff is a loop.
  if (to !== undefined && isStale(snap[to], nowMs, PROBE_BEFORE_SWITCH_MS)) {
    await probe($, to)
    nowMs = await $.clock.now()
    snap = await read($, snapshot)
    to = pickNext(snap, accounts, identity.me, nowMs, identity.switchAt, model)
  }
  if (to === undefined) {
    const { toast, status } = stayText(identity.me, mine, limit)
    if (nowMs - lastNagAt > NAG_MS) {
      lastNagAt = nowMs
      $.ui.toast(toast, { timeoutMs: 10_000 })
    }
    $.ui.status(status)
    return
  }
  await switchTo($, to, reason)
}

/** Puts `cr`, `claude-rotate` and `quota-accounts` on the PATH as shims that find the plugin's current folder. */
async function setup($: EngineInterface): Promise<string> {
  await writePluginRoot($)
  const binDir = (await $.env.get('QUOTA_ROTATE_BIN_DIR')) ?? `${identity.home}/.local/bin`
  const written: string[] = []
  const kept: string[] = []
  for (const shim of SHIMS) {
    const path = `${binDir}/${shim.name}`
    const existing = await readIfExists($, path)
    if (existing !== undefined && !existing.includes(SHIM_MARKER)) {
      kept.push(path)
      continue
    }
    await $.fs.write(path, shimScript(shim.target))
    const chmod = await $.process.run(['chmod', '+x', path], { timeoutMs: 5_000 })
    if (chmod.exitCode !== 0) $.ui.log(`chmod +x ${path} failed: ${chmod.stderr.trim()}`)
    written.push(shim.name)
  }
  const onPath = ((await $.env.get('PATH')) ?? '').split(':').includes(binDir)
  const accounts = Object.keys(await read($, registry))
  const lines = [
    written.length > 0 ? `Installed ${written.join(', ')} in ${binDir}.` : `Nothing written to ${binDir}.`,
    ...kept.map(path => `Left ${path} alone: it is not a quota-rotate shim.`),
    ...(onPath ? [] : [`${binDir} is not on your PATH. Add this line to your shell profile, then open a new terminal:`, `  export PATH="${binDir}:$PATH"`]),
    '',
    ...(accounts.length === 0
      ? [
          'Next, from a terminal, register each account you own (each opens a browser login once):',
          '  quota-accounts add default      # the login in ~/.claude',
          '  quota-accounts add work         # any name you like',
          'Then start Claude Code with `cr` instead of `claude`.',
        ]
      : [`Accounts registered: ${accounts.join(', ')}. Start Claude Code with \`cr\` instead of \`claude\`.`]),
  ]
  return lines.join('\n')
}

export const register: Register = (on, options) => {
  identity = { ...identity, switchAt: clampThreshold(options.switch_at) }
  isSwitching = false
  pending = undefined
  turns.clear()
  work = NO_WORK
  isWorkLoaded = false
  takenTurn = ''
  isStarted = false
  missedLimit = undefined
  outputReadAt = 0
  turnCount = 0
  ownTurnCount = 0
  endingAt = undefined
  heldByStatusAt = undefined
  isEnding = false
  isAskedAgain = false
  limitHeard = undefined
  heardClassic = false
  loggedBusy = undefined

  on('session.start', async ($, e, next) => {
    const home = (await $.env.get('HOME')) ?? ''
    const configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${home}/.claude`
    const isProbe = (await $.env.get('QUOTA_ROTATE_PROBE')) === '1'
    const isSdk = !isProbe && (await isOwnSdkSession($, await $.env.get('QUOTA_ROTATE_SDK_PID')))
    const launcher = isProbe
      ? { path: undefined, note: 'probe run' }
      : isSdk
        ? { path: undefined, note: 'under claude-rotate for an SDK host' }
        : await ownHandoffPath($, await $.env.get('QUOTA_ROTATE_HANDOFF'))
    if (launcher.path !== undefined && !e.isInteractive) {
      // It answers its prompt and ends by itself (its output is no terminal, or -p). A handoff
      // would make the launcher run it a second time.
      launcher.path = undefined
      launcher.note = 'a single run under claude-rotate: it does not switch'
    }
    launcherNote = launcher.note
    const launchedAs = accountNameOf({ account: await $.env.get('QUOTA_ROTATE_ACCOUNT'), configDir, home })
    identity = {
      ...identity,
      configDir,
      home,
      baseDir: `${home}/${BASE_DIR_NAME}`,
      handoffPath: launcher.path,
      isSdk,
      relayPid: isSdk ? await findRelay($, await $.env.get('QUOTA_ROTATE_RELAY_PID')) : undefined,
      me: launchedAs,
      launchedAs,
      claudeBin: (await $.env.get('CLAUDE_BIN')) ?? 'claude',
      isProbe,
      isInteractive: e.isInteractive,
      isInstalled: isInstalled(await readIfExists($, `${configDir}/plugins/installed_plugins.json`)),
    }
    await loadWork($)
    if (isSdk && work.next !== null && pending === undefined) {
      isSwitching = true
      pending = { ...work.next, isAnnounced: true }
    }
    if (!isProbe) await takeTried($).catch(error => $.ui.log(`could not read the accounts tried: ${String(error).slice(0, 200)}`))
    await loadRegistry($)
    await refreshSnapshot($)
    await identify($)
    const live = await $.session.usage()
    if (live.rateLimits.length > 0) await record($, live.rateLimits)
    isStarted = true
    if (identity.isProbe) return next(e)

    await writePluginRoot($)
    await dropHandoff($)

    $.clock.every(REFRESH_MS, () => {
      void (async () => {
        await loadRegistry($)
        await refreshSnapshot($)
        // The registry can appear or grow after this session started (quota-accounts add).
        if (!isIdentified && Object.keys(await read($, registry)).length > 0) await identify($)
        await attemptSwitch($)
        await probeStale($, PROBE_AFTER_MS)
      })()
    })
    // Readings the other accounts lack: fetched shortly after start, off the start path.
    $.clock.after(3_000, () => {
      void probeStale($, PROBE_AFTER_MS)
    })

    try {
      await $.command.register({ name: 'quota', description: 'Usage across all Claude accounts', immediate: true })
      await $.command.register({
        name: 'quota-switch',
        description: 'Move this session to another account (the emptiest when none is named)',
        argumentHint: '[account]',
      })
      await $.command.register({
        name: 'quota-probe',
        description: 'Refresh the other accounts\' readings with a one-line headless run each',
        argumentHint: '[account]',
      })
      await $.command.register({
        name: 'quota-setup',
        description: 'Put the cr launcher and quota-accounts on your PATH',
      })
    } catch (error) {
      $.ui.log(`command not registered: ${String(error)}`)
    }
    const accounts = Object.keys(await read($, registry))
    $.ui.log(
      [
        `account ${identity.me}`,
        `switch at ${identity.switchAt}%`,
        launcherNote,
        identity.isInstalled ? 'installed' : `loaded from ${$.plugin.root}`,
        ...(accounts.length === 0 ? ['no accounts registered: run /quota-setup'] : []),
      ].join(' · '),
    )
    if (e.isInteractive) void $.ui.open({ id: PANE, title: 'Quota' })
    if (missedLimit !== undefined) {
      const { message } = missedLimit
      missedLimit = undefined
      await meetLimit($, message)
    }
    if (identity.isSdk) await continueWork($)
    return next(e)
  })

  on('command.run', { command: 'quota' }, async $ => {
    await refreshSnapshot($)
    await $.ui.open({ id: PANE, title: 'Quota', closeOnEscape: true })
    return {}
  })

  on('command.run', { command: 'quota-switch' }, async ($, e) => {
    if (isSwitching && pending !== undefined) {
      const busy = await busyWith($, pending.reason !== 'threshold')
      return { text: busy ? `Already switching to ${pending.to} once ${busy} ends.` : `Already switching to ${pending.to}.` }
    }
    const nowMs = await $.clock.now()
    const snap = await refreshSnapshot($)
    const accounts = await read($, registry)
    const wanted = e.args.trim()
    const model = await sessionModel($)
    const to = wanted || pickNext(snap, accounts, identity.me, nowMs, identity.switchAt, model)
    if (to === undefined) return { text: 'No other account has headroom.' }
    if (to === identity.me) return { text: `This session already runs as ${to}.` }
    if (wanted && !(wanted in accounts) && !(wanted in snap)) return { text: `Unknown account ${wanted}.` }
    await switchTo($, to, 'manual')
    return { text: identity.isSdk ? `This session goes on as ${to} at its next turn.` : identity.handoffPath ? `Switching to ${to}.` : `Not under claude-rotate: run /login and pick ${to}.` }
  })

  on('command.run', { command: 'quota-probe' }, async ($, e) => {
    const wanted = e.args.trim()
    if (wanted) {
      const ok = await probe($, wanted, true)
      return { text: ok ? `Probed ${wanted}.` : `Could not probe ${wanted}.` }
    }
    await probeStale($, 0, true)
    return { text: 'Probed every other account.' }
  })

  on('command.run', { command: 'quota-setup' }, async $ => ({ text: await setup($) }))

  on('turn.start', async ($, e, next) => {
    turns.add(e.turnId)
    turnCount += 1
    if (e.agentId === undefined) {
      ownTurnCount += 1
      await loadWork($)
      // One main turn at a time: an earlier one whose end was lost with an old copy is over.
      if (takenTurn !== e.turnId) turns.delete(takenTurn)
      await changeWork($, current => ({ ...current, turnId: e.turnId }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    turns.delete(e.turnId)
    if (e.agentId === undefined) {
      await noteOutput($, e.answer.length)
      await changeWork($, current => ({
        ...current,
        turnId: current.turnId === e.turnId ? '' : current.turnId,
        hasFinishedTurn: true,
        // One that was refused raises no result. One of an agent's that still runs is the agent's, which is asked for.
        calls: [],
        ...(e.reason === 'answer' ? { tried: [] } : {}),
      }))
      await attemptSwitch($)
    } else if (identity.isSdk) {
      // An agent's turn ended. SubagentStop says the same, where Claude Code raises it.
      await attemptSwitch($)
    }
    return result
  })

  // Claude Code says idle after a turn's end is raised, and alone tells the end of a turn this copy did not hear.
  on('session.state', async ($, e, next) => {
    const result = await next(e)
    if (e.status === 'idle' && identity.isSdk) await attemptSwitch($)
    return result
  })

  on('session.measure', async ($, e, next) => {
    // session.start reads the usage itself.
    if (!isStarted) return next(e)
    if (e.rateLimits.length > 0) await record($, e.rateLimits)
    await maybeSwitch($, 'threshold', false)
    return next(e)
  })

  on('session.end', ($, e, next) => {
    // Already ending (the host closed it): a signal now would turn a clean exit into a failed one.
    if (identity.isSdk) {
      pending = undefined
      isSwitching = false
    }
    return next(e)
  })

  // Every tool call. Heard here as well as at the classic PreToolUse and PostToolUse: Claude Code raises
  // no classic event on some accounts (seen on one of a Team plan, 2026-12-29), and this one there too. The
  // hook only listens: the call and its result pass through unchanged, and its own failure never stops
  // a tool. It alone counts the output, so a result heard twice is counted once.
  on('tool.call', async ($, e, next) => {
    if (!tracksJobs()) return next(e)
    const id = e.tool_use_id
    // The event carries the tool's arguments beside its name.
    const leaves = id !== undefined && leavesWork(e.tool, e)
    // Noted before it runs: the result can be lost with the hooks worker.
    if (leaves) await changeWork($, current => (current.calls.includes(id) ? current : { ...current, calls: [...current.calls, id] })).catch(() => undefined)
    let result: Awaited<ReturnType<typeof next>>
    try {
      result = await next(e)
    } catch (error) {
      if (leaves) {
        await changeWork($, current => ({
          ...current,
          calls: current.calls.filter(call => call !== id),
          started: current.started.filter(task => task.toolUseId !== id),
        })).catch(() => undefined)
      }
      throw error
    }
    try {
      const answer = result as { result?: unknown; deny?: unknown }
      await noteOutput($, JSON.stringify(answer.result ?? '').length)
      const taskId = id === undefined || answer.deny !== undefined ? undefined : startedTaskId(e.tool, e, answer.result)
      if (id !== undefined && taskId !== undefined) {
        const kind = jobKindOf(e.tool)
        await changeWork($, current => ({
          ...current,
          calls: current.calls.filter(call => call !== id),
          started: [...current.started.filter(task => task.toolUseId !== id), { id: taskId, toolUseId: id, kind }],
        }))
        // The first command or watch shows whether the process list sees this session's tool shells.
        if (identity.isSdk && work.seesShells !== true && (kind === 'command' || kind === 'watch')) {
          const shells = await toolShells($)
          if (shells !== undefined && shells.commands + shells.watches > 0) await changeWork($, current => ({ ...current, seesShells: true }))
        }
      } else if (leaves) {
        // Refused, or it left nothing behind.
        await changeWork($, current => ({ ...current, calls: current.calls.filter(call => call !== id) }))
      }
      if (e.tool === 'TaskStop' && answer.deny === undefined) {
        const stopped = (e as { task_id?: unknown; shell_id?: unknown }).task_id ?? (e as { shell_id?: unknown }).shell_id
        if (typeof stopped === 'string' && stopped !== '') {
          await changeWork($, current => ({
            ...current,
            started: current.started.filter(task => task.id !== stopped),
            background: current.background.filter(task => task.id !== stopped),
          }))
        }
      }
    } catch {
      // The record is behind by one call; the process list is asked before the session ends.
    }
    return result
  })

  // The classic events say the same where Claude Code raises them, and a copy of this mod loaded in the
  // middle of a call hears that call's result from them alone. Each change is safe to make twice.
  on('classic.PreToolUse', async ($, e, next) => {
    heardClassic = true
    const id = e.tool_use_id
    if (tracksJobs() && id !== undefined && leavesWork(e.tool, e)) {
      await changeWork($, current => (current.calls.includes(id) ? current : { ...current, calls: [...current.calls, id] }))
    }
    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    heardClassic = true
    if (tracksJobs()) {
      const id = startedTaskId(e.tool_name, e.tool_input, e.tool_response)
      if (id !== undefined) {
        const kind = jobKindOf(e.tool_name)
        await changeWork($, current => ({
          ...current,
          calls: current.calls.filter(call => call !== e.tool_use_id),
          started: [...current.started.filter(task => task.toolUseId !== e.tool_use_id), { id, toolUseId: e.tool_use_id, kind }],
        }))
      }
    }
    return next(e)
  })

  on('classic.PostToolUseFailure', async ($, e, next) => {
    heardClassic = true
    if (tracksJobs() && leavesWork(e.tool_name, e.tool_input)) {
      await changeWork($, current => ({
        ...current,
        calls: current.calls.filter(call => call !== e.tool_use_id),
        started: current.started.filter(task => task.toolUseId !== e.tool_use_id),
      }))
    }
    return next(e)
  })

  // The usage limit as a row of the conversation: the signal of an account that gets no StopFailure.
  on('session.append', async ($, e, next) => {
    const result = await next(e)
    // This account does the work, maybe for hours: at its own limit a tried one can have been reset.
    if (isModelAnswer(e)) await forgetTried($)
    const text = limitTextOf(e)
    if (text !== undefined) await hearLimit($, text, 'row').catch(error => $.ui.log(`limit not handled: ${String(error).slice(0, 200)}`))
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    const ended = tracksJobs() && e.origin.kind === 'task-notification' ? endedTaskIds(e.text) : []
    if (ended.length > 0) {
      await changeWork($, current => ({
        ...current,
        started: current.started.filter(task => !ended.includes(task.id) && !ended.includes(task.toolUseId)),
        background: current.background.filter(task => !ended.includes(task.id)),
      }))
    }
    await hearPrompt($, e.origin.kind).catch(error => $.ui.log(`prompt not heard: ${String(error).slice(0, 200)}`))
    const result = await next(e)
    // At a hard limit Claude Code can take a notification without a turn, so no turn's end follows it.
    if (ended.length > 0 && identity.isSdk) await attemptSwitch($)
    return result
  })

  on('classic.Stop', async ($, e, next) => {
    heardClassic = true
    const { background_tasks: tasks, session_crons: crons } = e
    await changeWork($, current => ({
      ...current,
      // Without a list, what is known stays: a missing list is no empty one.
      ...(tasks === undefined
        ? {}
        : { started: [], background: tasks.map(({ id, type, status, description }) => ({ id, type, status, description })) }),
      ...(crons === undefined ? {} : { wakeups: crons.length }),
    }))
    return next(e)
  })

  on('classic.SubagentStop', async ($, e, next) => {
    const result = await next(e)
    await attemptSwitch($)
    return result
  })

  on('classic.StopFailure', { error: 'rate_limit' }, async ($, e, next) => {
    heardClassic = true
    await hearLimit($, e.last_assistant_message ?? e.error_details, 'StopFailure')
    return next(e)
  })

  on('classic.Notification', { notification_type: 'auth_success' }, async ($, e, next) => {
    await identify($)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const nowMs = await $.clock.now()
    const snap = await read($, snapshot)
    const accounts = await read($, registry)
    const names = [...new Set([identity.me, ...Object.keys(accounts), ...Object.keys(snap)])]
    const isRegistered = (name: string) => Object.keys(accounts).length === 0 || name in accounts
    const model = await sessionModel($)
    const candidates = rankCandidates(snap, accounts, identity.me, nowMs, model)
    const next = pickNext(snap, accounts, identity.me, nowMs, identity.switchAt, model)
    const width = Math.max(6, Math.min(20, (e.props.bodyColumns ?? 60) - 40))
    const nameWidth = Math.max(8, ...names.map(n => n.length))
    const busy = pending !== undefined ? await busyWith($, pending.reason !== 'threshold') : undefined

    const rows = names.flatMap(name => {
      const usage = snap[name]
      const isMe = name === identity.me
      const label = (isMe ? '● ' : '  ') + name.padEnd(nameWidth)
      if (!isRegistered(name)) {
        return [
          Box({
            key: `acct-${name}`,
            flexDirection: 'row',
            columnGap: 1,
            children: [
              Text({ bold: isMe, dimColor: true, children: [label] }),
              Text({ dimColor: true, children: [`unregistered (${Math.round(bindingPercent(usage, nowMs))}%), never switched to`] }),
            ],
          }),
        ]
      }
      if (!hasReading(usage)) {
        return [
          Box({
            key: `acct-${name}`,
            flexDirection: 'row',
            columnGap: 1,
            children: [Text({ bold: isMe, children: [label] }), Text({ dimColor: true, children: ['no reading yet'] })],
          }),
        ]
      }
      const kinds = Object.keys(usage!.windows).sort()
      return kinds.map((kind, i) => {
        const window = usage!.windows[kind]!
        const percent = Math.round(bindingPercent({ ...usage!, windows: { [kind]: window } }, nowMs))
        const reset = formatReset(window.resetsAt, nowMs)
        return Box({
          key: `acct-${name}-${kind}`,
          flexDirection: 'row',
          columnGap: 1,
          children: [
            Text({ bold: isMe, children: [i === 0 ? label : ' '.repeat(label.length)] }),
            Text({ dimColor: true, children: [windowLabel(kind).padEnd(3)] }),
            Text({ color: colorOf(percent), children: [bar(percent, width)] }),
            Text({ children: [`${String(percent).padStart(3)}%`] }),
            Text({ dimColor: true, children: [reset ? `resets ${reset}` : ''] }),
            ...(i === 0
              ? [Text({ dimColor: true, color: isStale(usage, nowMs, PROBE_AFTER_MS) ? 'warning' : undefined, children: [formatAge(usage!.observedAt, nowMs)] })]
              : []),
          ],
        })
      })
    })

    const summary =
      pending !== undefined
        ? busy !== undefined
          ? `switching to ${pending.to} once ${busy} ends`
          : `switching to ${pending.to}…`
        : next !== undefined
          ? `next: ${next} (${Math.round(candidates.find(c => c.account === next)?.percent ?? 0)}%)`
          : candidates.length === 0
            ? 'no other accounts registered'
            : 'no other account has headroom'

    return Box({
      flexDirection: 'column',
      children: [
        Box({
          flexDirection: 'row',
          columnGap: 2,
          children: [
            Text({ children: [`switch at ${identity.switchAt}%`] }),
            Text({ dimColor: true, children: [summary] }),
            Text({ dimColor: true, children: [identity.handoffPath ? '' : 'not under claude-rotate: manual /login'] }),
          ],
        }),
        Text({ children: [' '] }),
        ...rows,
        Text({ children: [' '] }),
        Box({
          flexDirection: 'row',
          columnGap: 2,
          children: [
            Button({
              key: 'refresh',
              label: 'Refresh',
              hotkey: 'r',
              plain: true,
              onPress: async () => {
                await refreshSnapshot($)
              },
            }),
            Button({
              key: 'probe',
              label: probing.size > 0 ? `Probing ${[...probing].join(', ')}…` : 'Probe others',
              hotkey: 'p',
              plain: true,
              dimColor: probing.size > 0,
              onPress: async () => {
                await probeStale($, 0, true)
              },
            }),
            Button({
              key: 'switch',
              label: next !== undefined ? `Switch to ${next}` : 'Switch',
              hotkey: 's',
              plain: true,
              dimColor: next === undefined,
              onPress: async () => {
                if (next !== undefined) await switchTo($, next, 'manual')
              },
            }),
          ],
        }),
      ],
    })
  })
}
