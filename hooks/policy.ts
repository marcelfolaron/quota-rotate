// Pure decisions: which account has headroom, how a reading ages, how a row is drawn,
// what the mod runs on the host. Nothing here touches `$`, so `claude plugin test`
// checks it without a session.
import type { AccountUsage, Handoff, JobKind, RegistryAccount, Snapshot, UsageWindow, Work } from '../types'

export const PLUGIN_NAME = 'quota-rotate'
export const BASE_DIR_NAME = '.claude-accounts'
export const DEFAULT_ACCOUNT = 'default'
/** How long an account counts as out of a model when its weekly reset is not known. */
export const MODEL_LIMIT_RETRY_MS = 5 * 3_600_000

/** Points of headroom the target account must have below the switch threshold to be worth moving to. */
export const HEADROOM_MARGIN = 20

/** A window whose reset time has passed counts as empty. */
export function effectivePercent(window: UsageWindow, nowMs: number): number {
  if (window.resetsAt !== undefined) {
    const resets = Date.parse(window.resetsAt)
    if (Number.isFinite(resets) && resets <= nowMs) return 0
  }
  return window.percentUsed
}

/** The fullest window of an account: the one that blocks first. */
export function bindingPercent(usage: AccountUsage | undefined, nowMs: number): number {
  if (usage === undefined) return 0
  let max = 0
  for (const window of Object.values(usage.windows)) max = Math.max(max, effectivePercent(window, nowMs))
  return max
}

export function hasReading(usage: AccountUsage | undefined): boolean {
  return usage !== undefined && Object.keys(usage.windows).length > 0
}

/**
 * The model family whose allowance a limit message says is used up, or undefined for any other limit.
 * With usage credits the message names their limit first and the model's after it: `You've hit your
 * org's monthly spend limit · … · your Fable limit resets Jan 6`. Of the limits only a model's is
 * written with a capital (`your weekly limit`, `your 5-hour limit`).
 */
export function limitedModelOf(message: string | undefined): string | undefined {
  return /\byour ([A-Z][a-z]+) limit\b/.exec(message ?? '')?.[1]?.toLowerCase()
}

/** Whether this account is known to have no allowance left for `model` (a full id, `claude-fable-5-2`). */
export function isOutOfModel(usage: AccountUsage | undefined, model: string | undefined, nowMs: number): boolean {
  if (model === undefined) return false
  return Object.entries(usage?.exhaustedModels ?? {}).some(
    ([family, until]) => Date.parse(until) > nowMs && model.toLowerCase().includes(family),
  )
}

/**
 * When a model's own weekly allowance resets: with the account's weekly window. With no such reading
 * the account is tried again after MODEL_LIMIT_RETRY_MS.
 */
export function modelLimitUntil(usage: AccountUsage | undefined, nowMs: number): string {
  const weekly = usage?.windows.seven_day?.resetsAt
  return weekly !== undefined && Date.parse(weekly) > nowMs ? weekly : new Date(nowMs + MODEL_LIMIT_RETRY_MS).toISOString()
}

/**
 * True when two entries hold one login, by email and organization: they share every limit, under whatever
 * names. Both must be known: one email can hold several organizations.
 */
function isSameLogin(a: RegistryAccount | undefined, b: RegistryAccount | undefined): boolean {
  return a?.email !== undefined && a.orgId !== undefined && a.email === b?.email && a.orgId === b.orgId
}

/** The names of an account's login: its own, then every other entry that holds the same one. */
export function namesOfLogin(registry: Record<string, RegistryAccount>, account: string): string[] {
  return [account, ...Object.keys(registry).filter(name => name !== account && isSameLogin(registry[name], registry[account]))]
}

/** The newest reading of an account's login: the one under its second name can be the newer one. */
function readingOf(snapshot: Snapshot, registry: Record<string, RegistryAccount>, account: string): AccountUsage | undefined {
  return namesOfLogin(registry, account)
    .map(name => snapshot[name])
    .filter(hasReading)
    .sort((a, b) => Date.parse(b!.observedAt) - Date.parse(a!.observedAt))[0]
}

export type Candidate = { account: string; percent: number; isKnown: boolean }

/**
 * Every account but `me`, emptiest first; a known reading outranks a guess at the same percent.
 * With a registry, only registered accounts are candidates: a reading alone (an unregistered
 * config dir that ran the mod) is shown but never switched to. An account that is out of `model`
 * is no candidate: the session would hit the same limit there and come straight back. Nor is the
 * login of `me` under another name.
 */
export function rankCandidates(
  snapshot: Snapshot,
  registry: Record<string, RegistryAccount>,
  me: string,
  nowMs: number,
  model?: string,
): Candidate[] {
  const names = new Set(Object.keys(registry).length > 0 ? Object.keys(registry) : Object.keys(snapshot))
  names.delete(me)
  return [...names]
    .filter(account => registry[account]?.enabled !== false && !isSameLogin(registry[account], registry[me]))
    .map(account => ({ account, usage: readingOf(snapshot, registry, account) }))
    .filter(({ usage }) => !isOutOfModel(usage, model, nowMs))
    .map(({ account, usage }) => ({ account, percent: bindingPercent(usage, nowMs), isKnown: hasReading(usage) }))
    .sort(
      (a, b) =>
        a.percent - b.percent || Number(b.isKnown) - Number(a.isKnown) || a.account.localeCompare(b.account),
    )
}

/** The account to move to, or undefined when none has enough headroom. */
export function pickNext(
  snapshot: Snapshot,
  registry: Record<string, RegistryAccount>,
  me: string,
  nowMs: number,
  switchAt: number,
  model?: string,
): string | undefined {
  const best = rankCandidates(snapshot, registry, me, nowMs, model)[0]
  if (best === undefined) return undefined
  if (best.percent > switchAt - HEADROOM_MARGIN) return undefined
  return best.account
}

/** The account a session belongs to: the launcher's name, else derived from its config directory. */
export function accountNameOf(env: { account?: string; configDir?: string; home?: string }): string {
  if (env.account) return env.account
  const dir = env.configDir?.replace(/\/+$/, '')
  if (!dir) return DEFAULT_ACCOUNT
  const home = env.home?.replace(/\/+$/, '')
  if (home && dir === `${home}/.claude`) return DEFAULT_ACCOUNT
  const base = home ? `${home}/${BASE_DIR_NAME}/` : undefined
  if (base && dir.startsWith(base)) return dir.slice(base.length).split('/')[0] || DEFAULT_ACCOUNT
  return dir.split('/').pop() || DEFAULT_ACCOUNT
}

/** The registered account a live login belongs to: email plus organization, email alone when the entry has no org. */
export function matchAccount(
  registry: Record<string, RegistryAccount>,
  login: { email?: string; orgId?: string },
): string | undefined {
  if (!login.email) return undefined
  const sameEmail = Object.entries(registry).filter(([, account]) => account.email === login.email)
  if (sameEmail.length === 0) return undefined
  const byOrg = sameEmail.find(([, account]) => account.orgId !== undefined && account.orgId === login.orgId)
  if (byOrg) return byOrg[0]
  if (sameEmail.length === 1 && sameEmail[0]![1].orgId === undefined) return sameEmail[0]![0]
  return undefined
}

/** Six hours: a reading older than this is refreshed with a probe before it is trusted. */
export const PROBE_AFTER_MS = 6 * 3_600_000
/** A probe still running after this is killed; a healthy one takes two or three seconds. */
export const PROBE_TIMEOUT_MS = 60_000
/** After a failed probe the account is left alone for this long, by every session. */
export const PROBE_RETRY_MS = 30 * 60_000
/** A probe another session started less than this ago is still running: no second one. */
export const PROBE_INFLIGHT_MS = 3 * 60_000

/** True when the account has no reading, or one older than `maxAgeMs`. */
export function isStale(usage: AccountUsage | undefined, nowMs: number, maxAgeMs: number): boolean {
  if (!hasReading(usage)) return true
  const observed = Date.parse(usage!.observedAt)
  return !Number.isFinite(observed) || nowMs - observed > maxAgeMs
}

/** True when a window of the last reading stands at 100 and its reset is still ahead: nothing changes until then. */
export function isKnownFull(usage: AccountUsage | undefined, nowMs: number): boolean {
  if (!hasReading(usage)) return false
  return Object.values(usage!.windows).some(window => {
    if (window.percentUsed < 100 || window.resetsAt === undefined) return false
    const resets = Date.parse(window.resetsAt)
    return Number.isFinite(resets) && resets > nowMs
  })
}

/** `usage/<account>.probe.json`: what the last probe of that account came to, shared by every session. */
export type ProbeMark = {
  startedAt?: string
  failedAt?: string
}

export type ProbeVerdict = 'fresh' | 'full' | 'in-flight' | 'failed-recently' | 'due'

/** Whether to probe an account now. `isForced` (a person asked) skips only a probe already running. */
export function probeVerdict(
  usage: AccountUsage | undefined,
  mark: ProbeMark | undefined,
  nowMs: number,
  maxAgeMs: number,
  isForced = false,
): ProbeVerdict {
  const started = mark?.startedAt === undefined ? NaN : Date.parse(mark.startedAt)
  if (Number.isFinite(started) && nowMs - started < PROBE_INFLIGHT_MS && mark?.failedAt === undefined) return 'in-flight'
  if (isForced) return 'due'
  const failed = mark?.failedAt === undefined ? NaN : Date.parse(mark.failedAt)
  if (Number.isFinite(failed) && nowMs - failed < PROBE_RETRY_MS) return 'failed-recently'
  if (isKnownFull(usage, nowMs)) return 'full'
  if (!isStale(usage, nowMs, maxAgeMs)) return 'fresh'
  return 'due'
}

/**
 * Variables that would make the probe look like a child of this session (its id, its messaging
 * socket, its remote-control bridge) or change how it runs. A probe is a process of its own.
 */
export const PROBE_UNSET_VARS = [
  'CLAUDE_CONFIG_DIR',
  'QUOTA_ROTATE_HANDOFF',
  'QUOTA_ROTATE_SDK_PID',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_PLUGIN_DIRS',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_PLUGIN_DATA',
  'CLAUDE_PID',
  'CLAUDECODE',
] as const

/**
 * The argv of a probe: one headless Haiku turn under `account` with this mod loaded, so that
 * account's own mod instance writes its reading. Nothing else runs: no MCP server, no tool, no
 * transcript, and no wait at a usage limit (the run fails instead, and the failure is backed off).
 * `env -u` first, so the launcher's variables and an explicit ~/.claude never leak into the probe
 * (the primary's Keychain entry is keyed to NO variable). `pluginRoot` is passed only when the mod
 * is not installed: an installed copy loads in every account through the shared plugins directory.
 */
export function probeArgv(
  account: string,
  configDir: string | undefined,
  options: { pluginRoot?: string; claudeBin?: string } = {},
): string[] {
  return [
    'env',
    ...PROBE_UNSET_VARS.flatMap(name => ['-u', name]),
    ...(configDir !== undefined ? [`CLAUDE_CONFIG_DIR=${configDir}`] : []),
    `QUOTA_ROTATE_ACCOUNT=${account}`,
    'QUOTA_ROTATE_PROBE=1',
    ...(options.pluginRoot !== undefined ? [`CLAUDE_CODE_PLUGIN_DIRS=${options.pluginRoot}`] : []),
    options.claudeBin ?? 'claude',
    '-p', 'Reply with the single word ok.',
    '--model', 'haiku',
    '--setting-sources', 'user',
    '--settings', '{"autoContinueAtUsageLimit":false}',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--tools', '',
    '--no-session-persistence',
  ]
}

/**
 * Shell text that lists the tool shells of process `$1`. Claude Code runs every Bash and Monitor
 * command in a child shell whose command line sources a shell snapshot. One line for each:
 * `<pid> watch` when its output is a socket or a pipe back to claude (a Monitor), `<pid> command`
 * when it is a file (a background command) or cannot be read, and `0 unreadable` when the process
 * list itself cannot be read. awk joins the mark from two parts, so the command line of the shell
 * that runs this text does not carry it.
 */
const TOOL_SHELLS_FN = [
  'tool_shells() {',
  '  list="$(ps -A -o pid= -o ppid= -o args= 2>/dev/null)"',
  '  if [ -z "$list" ]; then echo "0 unreadable"; return 0; fi',
  "  printf '%s\\n' \"$list\" | awk -v p=\"$1\" -v a=\"shell-snapshots/snap\" -v b=\"shot-\" '$2 == p && index($0, a b) > 0 { print $1 }' | while read -r pid; do",
  '    kind=command',
  '    if [ -e "/proc/$pid/fd/1" ]; then out="$(readlink "/proc/$pid/fd/1" 2>/dev/null)"',
  "    elif command -v lsof >/dev/null 2>&1; then out=\"$(lsof -a -p \"$pid\" -d 1 -Ft 2>/dev/null | sed -n 's/^t//p' | head -n 1)\"",
  '    else out=""; fi',
  '    case "$out" in unix|PIPE|FIFO|socket:*|pipe:*) kind=watch ;; esac',
  '    if kill -0 "$pid" 2>/dev/null; then echo "$pid $kind"; fi',
  '  done',
  '}',
].join('\n')

/** Prints the tool shells of the Claude Code process this mod runs in: `$.process.run` spawns the shell straight from it. */
export const TOOL_SHELLS_SCRIPT = [TOOL_SHELLS_FN, 'tool_shells "$PPID"'].join('\n')

export function toolShellsArgv(): string[] {
  return ['sh', '-c', TOOL_SHELLS_SCRIPT]
}

/** The tool shells that run in a session: background commands, and watches (Monitor). */
export type ToolShells = { commands: number; watches: number }

/** What TOOL_SHELLS_SCRIPT printed, counted; undefined when the list could not be read. */
export function parseToolShells(stdout: string): ToolShells | undefined {
  const shells: ToolShells = { commands: 0, watches: 0 }
  for (const line of stdout.split('\n')) {
    if (line.trim() === '') continue
    const match = /^\s*\d+ (command|watch|unreadable)\s*$/.exec(line)
    if (match === null || match[1] === 'unreadable') return undefined
    if (match[1] === 'watch') shells.watches += 1
    else shells.commands += 1
  }
  return shells
}

/** Whether the tool shells of an SDK session hold its end back: at the threshold `all` of them, at a hard limit `none`. */
export type EndHold = 'all' | 'none'

/** END_SESSION_SCRIPT's exit code when a tool shell holds the end back: no signal was sent. */
export const END_HELD_EXIT = 4

/**
 * The shell script that ends the Claude Code process this mod runs in. `$.process.run` spawns the
 * shell straight from that process, so its parent is the session; the name is checked first so a
 * host that spawns through a helper is never signalled. SIGTERM ends the session (`session.end`
 * with reason `other`); the launcher then reads the handoff file and relaunches.
 *
 * `$1` is an EndHold. The same shell that sends the signal looks for the tool shells first, so no
 * command starts between the check and the signal, and the check needs nothing the mod recorded: on
 * some accounts Claude Code raises no classic event, and a record can be lost. Held back, it prints
 * the count and exits END_HELD_EXIT. A process list that cannot be read holds it back too.
 */
export const END_SESSION_SCRIPT = [
  TOOL_SHELLS_FN,
  'parent="$(ps -o command= -p "$PPID" 2>/dev/null)"',
  'case "$parent" in',
  '  *claude*) ;;',
  '  *) echo "parent $PPID is not claude: $parent" >&2; exit 3 ;;',
  'esac',
  'if [ "${1:-none}" != none ]; then',
  "  held=\"$(tool_shells \"$PPID\" | awk '$2 == \"command\" || $2 == \"unreadable\" || $2 == \"watch\" { n++ } END { print n + 0 }')\"",
  `  if [ "$held" != 0 ]; then echo "held $held"; exit ${END_HELD_EXIT}; fi`,
  'fi',
  'kill -TERM "$PPID"',
].join('\n')

export function endSessionArgv(hold: EndHold = 'none'): string[] {
  return ['sh', '-c', END_SESSION_SCRIPT, 'sh', hold]
}

/**
 * Prints the PID of the process that started the Claude Code process this mod runs in: as for
 * END_SESSION_SCRIPT, the shell's parent is that process, so this prints its parent. claude-rotate
 * starts claude as its own child and names the handoff file after its own PID. A `claude` that a
 * session runs from its Bash tool inherits QUOTA_ROTATE_HANDOFF too, but its parent is that
 * session's shell.
 */
export const PARENT_PID_SCRIPT = 'ps -o ppid= -p "$PPID"'

export function parentPidArgv(): string[] {
  return ['sh', '-c', PARENT_PID_SCRIPT]
}

/** The launcher PID in a handoff path, as claude-rotate names the file: `handoff.<pid>.json`. */
export function handoffLauncherPid(path: string): number | undefined {
  const match = /(?:^|\/)handoff\.(\d+)\.json$/.exec(path)
  return match ? Number(match[1]) : undefined
}

/** True when the launcher that the handoff path names started this claude; `parentPid` is PARENT_PID_SCRIPT's output. */
export function ownsHandoff(path: string, parentPid: string): boolean {
  const launcher = handoffLauncherPid(path)
  const parent = /^\s*(\d+)\s*$/.exec(parentPid)
  return launcher !== undefined && parent !== null && Number(parent[1]) === launcher
}

/**
 * Prints the PID of the Claude Code process this mod runs in. For a program that drives claude over
 * stream-json, claude-rotate becomes claude (`exec`) and passes its PID in QUOTA_ROTATE_SDK_PID. A
 * claude started under that session inherits the variable, but has a PID of its own.
 */
export const OWN_PID_SCRIPT = 'echo "$PPID"'

export function ownPidArgv(): string[] {
  return ['sh', '-c', OWN_PID_SCRIPT]
}

/** True when `offered` (QUOTA_ROTATE_SDK_PID) names this very claude; `ownPid` is OWN_PID_SCRIPT's output. */
export function isSdkSession(offered: string, ownPid: string): boolean {
  return /^\d+$/.test(offered) && offered === ownPid.trim()
}

/** The argv that signals the relay between the host and this claude (scripts/relay.mjs): `hold` its host's lines, or `release` them. */
export function relaySignalArgv(relayPid: number, what: 'hold' | 'release'): string[] {
  return ['kill', what === 'hold' ? '-USR1' : '-USR2', String(relayPid)]
}

/** The relay's PID when `offered` (QUOTA_ROTATE_RELAY_PID) started this very claude; `parentPid` is PARENT_PID_SCRIPT's output. */
export function ownRelayPid(offered: string | undefined, parentPid: string): number | undefined {
  return offered !== undefined && /^\d+$/.test(offered) && offered === parentPid.trim() ? Number(offered) : undefined
}

/**
 * The registry without the accounts in `tried`: a limit of theirs cut the work that is to go on. A
 * reading can still show headroom there (an organization's spend limit is no window), and the session
 * would go back and forth between two of them with nobody watching.
 */
export function withoutTried(registry: Record<string, RegistryAccount>, tried: readonly string[]): Record<string, RegistryAccount> {
  return Object.fromEntries(Object.entries(registry).map(([name, account]) => [name, tried.includes(name) ? { ...account, enabled: false } : account]))
}

/**
 * True when the accounts that `note` names as tried are those of the work this process goes on with: a
 * hard limit ended the process before it, in this session, and the session was to go on under `account`.
 */
export function isNoteOfLaunch(note: Handoff, sessionId: string, account: string, nowMs: number): boolean {
  const age = nowMs - Date.parse(note.at)
  return note.version === 1 && note.sessionId === sessionId && note.to === account && note.reason === 'rate_limit' && age >= 0 && age < SDK_NEXT_MS
}

/**
 * What to tell the person when no account is left to move to. `limit` is the message of a hard limit:
 * the reading is not what stopped the session then, and a model's limit leaves the other models usable.
 */
export function stayText(me: string, percent: number, limit?: { message: string | undefined }): { toast: string; status: string } {
  if (limit === undefined) return { toast: `${me} at ${percent}% and no other account has headroom`, status: `${me} at ${percent}%: no account with headroom` }
  const family = limitedModelOf(limit.message)
  if (family === undefined) {
    return { toast: `${me} met a usage limit and no other account has headroom left to try`, status: `${me} at a usage limit: no account left to try` }
  }
  const model = family[0]!.toUpperCase() + family.slice(1)
  return {
    toast: `${me} is out of ${model} and no other account has headroom for it: /model picks another model`,
    status: `no account left for ${model}: /model picks another model`,
  }
}

/** How long the note of a switch counts: as long as a reading is trusted for a switch. */
export const SDK_NEXT_MS = 3_600_000

/**
 * Where the mod notes the account a session goes on under. For an SDK session the launch in which its
 * host resumes it reads it: the readings alone can name the full account again, as a limit can stop an
 * account whose windows still show headroom. In a terminal the next process's mod reads the tried
 * accounts there, and removes it. Undefined for anything but a plain session id.
 */
export function sdkNextPath(baseDir: string, sessionId: string): string | undefined {
  return /^[0-9A-Za-z-]+$/.test(sessionId) ? `${baseDir}/sdk-next/${sessionId}.json` : undefined
}

/**
 * Where an SDK session's switch decisions are logged, one JSON line each: the reason a process was
 * ended, or was not, is in no other record. Undefined for anything but a plain session id.
 */
export function sdkLogPath(baseDir: string, sessionId: string): string | undefined {
  return /^[0-9A-Za-z-]+$/.test(sessionId) ? `${baseDir}/sdk-log/${sessionId}.jsonl` : undefined
}

/** True while that note still holds: recent, for this session, and its account is enabled and below the threshold. */
export function isUsableNext(
  next: Handoff,
  sessionId: string,
  registry: Record<string, RegistryAccount>,
  snapshot: Snapshot,
  nowMs: number,
  switchAt: number,
): boolean {
  const age = nowMs - Date.parse(next.at)
  if (next.version !== 1 || next.sessionId !== sessionId || !(age >= 0 && age < SDK_NEXT_MS)) return false
  const account = registry[next.to]
  return account !== undefined && account.enabled !== false && bindingPercent(snapshot[next.to], nowMs) < switchAt
}

/**
 * When the host has read an SDK session's output, `length` characters more included; `clearAt` is the
 * answer for what came before. Claude Code does not wait for a slow reader when it is signalled, so a
 * long result still in the pipe would be cut off. The stream carries an answer up to three times
 * (deltas, message, result), and the pace of 100 characters a millisecond is far below what a host reads.
 */
export function pipeClearAt(clearAt: number, nowMs: number, length: number): number {
  return Math.max(clearAt, nowMs) + Math.ceil((3 * length) / 100)
}

/** How long an SDK session stays idle before it ends: until its output is read, and `baseMs` more. */
export function sdkEndDelayMs(clearAt: number, nowMs: number, baseMs: number): number {
  return baseMs + Math.max(0, clearAt - nowMs)
}

/** Tools that leave work behind their call without a task id in the result: a watch, a workflow, a scheduled wakeup. */
const LEAVES_WORK: ReadonlySet<string> = new Set(['Monitor', 'Workflow', 'CronCreate', 'ScheduleWakeup'])

/** True when a tool call, by its name and input, will leave work behind. Agents are left out: $.agent.list() reports them. */
export function leavesWork(toolName: string, input: unknown): boolean {
  const isBackground = (input as { run_in_background?: unknown } | null | undefined)?.run_in_background === true
  return (isBackground && toolName !== 'Agent') || LEAVES_WORK.has(toolName)
}

/** What a tool call leaves behind, for the question of what a switch waits for. */
export function jobKindOf(toolName: string): JobKind {
  if (toolName === 'Monitor') return 'watch'
  if (toolName === 'CronCreate' || toolName === 'ScheduleWakeup') return 'wakeup'
  // A Bash call that left a task behind: asked for (run_in_background), or moved there by Claude Code.
  return toolName === 'Bash' ? 'command' : 'other'
}

/** The same for a task as a `Stop` lists it, by its type label. */
export function jobKindOfTask(type: string): JobKind {
  if (type === 'shell') return 'command'
  return type === 'monitor' ? 'watch' : 'other'
}

/**
 * The id of the background task a tool call left running, `''` when it started one without naming it,
 * else undefined. A background command names it `backgroundTaskId`, a watch `taskId`.
 */
export function startedTaskId(toolName: string, input: unknown, response: unknown): string | undefined {
  const named = response as { backgroundTaskId?: unknown; taskId?: unknown } | null | undefined
  const id = named?.backgroundTaskId
  if (typeof id === 'string' && id !== '') return id
  if (!leavesWork(toolName, input)) return undefined
  return typeof named?.taskId === 'string' ? named.taskId : ''
}

/**
 * How many recorded jobs hold a switch at the threshold back (the wakeups a `Stop` counted are asked
 * for apart). Where the process list was seen to show this session's tool shells (`seesShells`), it
 * answers for commands and watches, and the record for the rest: a record alone can keep a job that ended.
 */
export function heldJobs(work: Work, seesShells: boolean): number {
  const holds = (kind: JobKind | undefined): boolean => !(seesShells && (kind === 'command' || kind === 'watch'))
  const started = work.started.filter(task => holds(task.kind)).length
  const background = work.background.filter(
    task => (task.status === 'running' || task.status === 'pending') && holds(jobKindOfTask(task.type)),
  ).length
  return started + background
}

/** True when `text` is what Claude Code says at a usage limit: of a window, a model, or an organization's spend. */
export function isLimitMessage(text: string | undefined): boolean {
  return /\bhit your\b[^\n]{0,80}\blimit\b/i.test(text ?? '')
}

/**
 * The limit message in a row Claude Code adds to the conversation, else undefined. It adds the message
 * as a response of the model `<synthetic>`; a real answer that quotes the sentence names a real model.
 * This is how a mod hears of a limit on an account where `StopFailure` is not raised.
 */
export function limitTextOf(row: {
  door?: unknown
  origin?: { kind?: unknown; model?: unknown } | null
  message?: { content?: unknown } | null
}): string | undefined {
  if (row.door !== 'response' || row.origin?.kind !== 'model' || row.origin.model !== '<synthetic>') return undefined
  const content = row.message?.content
  if (!Array.isArray(content)) return undefined
  const text = content
    .map(block => ((block as { type?: unknown; text?: unknown } | null)?.type === 'text' ? String((block as { text?: unknown }).text ?? '') : ''))
    .join('')
  return isLimitMessage(text) ? text : undefined
}

/** True for a row that the session's own model answered: none of an agent's, nor a line that Claude Code wrote itself. */
export function isModelAnswer(row: { door?: unknown; agentId?: unknown; origin?: { kind?: unknown; model?: unknown } | null }): boolean {
  return row.door === 'response' && row.agentId === undefined && row.origin?.kind === 'model' && row.origin.model !== '<synthetic>'
}

/** What a session knows when nothing ran in it yet. */
export const NO_WORK: Work = {
  turnId: '',
  hasFinishedTurn: false,
  background: [],
  started: [],
  calls: [],
  wakeups: 0,
  next: null,
}

/**
 * The kept record as a newly loaded copy of the mod takes it over. The result of a call that was in
 * flight can have been lost with the old copy, so its task counts as started: its result, its end or
 * the next `Stop` settles it.
 */
export function takenOver(work: Work): Work {
  return { ...work, calls: [], started: [...work.started, ...work.calls.map(toolUseId => ({ id: '', toolUseId }))] }
}

/** The ids a background-task notification reports as ended: the task's, and that of the tool call that started it. */
export function endedTaskIds(notification: string): string[] {
  if (!/<status>\s*(completed|failed|killed|stopped)\s*<\/status>/.test(notification)) return []
  return [...notification.matchAll(/<(task-id|tool-use-id)>\s*([^<\s]+)\s*<\/\1>/g)].map(match => match[2]!)
}

/** True when `~/.claude/plugins/installed_plugins.json` (its text) records this mod under any marketplace. */
export function isInstalled(installedJson: string | undefined): boolean {
  if (!installedJson) return false
  try {
    const parsed = JSON.parse(installedJson) as { plugins?: Record<string, unknown> }
    return Object.keys(parsed.plugins ?? {}).some(key => key.split('@')[0] === PLUGIN_NAME)
  } catch {
    return false
  }
}

/** The commands `/quota-setup` puts on the PATH: `cr` is the short name of the launcher. */
export const SHIMS: ReadonlyArray<{ name: string; target: 'claude-rotate' | 'quota-accounts' }> = [
  { name: 'claude-rotate', target: 'claude-rotate' },
  { name: 'cr', target: 'claude-rotate' },
  { name: 'quota-accounts', target: 'quota-accounts' },
]

/** The first comment line of every shim: a file without it is somebody else's and is left alone. */
export const SHIM_MARKER = '# quota-rotate shim, written by /quota-setup; safe to delete.'

/**
 * A shim that runs `scripts/<target>` of whichever folder the plugin currently lives in. The folder
 * changes with every `claude plugin update`, so the shim resolves it at run time: the pointer file the
 * mod refreshes on every session start, else the install record.
 */
export function shimScript(target: 'claude-rotate' | 'quota-accounts'): string {
  return `#!/usr/bin/env bash
${SHIM_MARKER}
set -eu
base="\${QUOTA_ROTATE_BASE:-$HOME/.claude-accounts}"
root="$(cat "$base/plugin-root" 2>/dev/null || true)"
if [ -z "$root" ] || [ ! -f "$root/scripts/${target}" ]; then
  root="$("\${CLAUDE_BIN:-claude}" plugin list --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const rows = JSON.parse(s); const hit = rows.find(r => r.enabled && String(r.id).split("@")[0] === "${PLUGIN_NAME}");
      if (hit) console.log(hit.installPath) })' 2>/dev/null || true)"
fi
if [ -z "$root" ] || [ ! -f "$root/scripts/${target}" ]; then
  echo "quota-rotate: cannot find the plugin folder. Start claude once with the plugin enabled, then try again (or run /quota-setup in that session)." >&2
  exit 1
fi
exec bash "$root/scripts/${target}" "$@"
`
}

export function clampThreshold(value: unknown, fallback = 95): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(100, Math.max(50, Math.round(n)))
}

export function bar(percent: number, width: number): string {
  const filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * width)
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

export function colorOf(percent: number): 'green' | 'yellow' | 'red' {
  if (percent >= 85) return 'red'
  if (percent >= 60) return 'yellow'
  return 'green'
}

export function windowLabel(kind: string): string {
  if (kind === 'five_hour') return '5h'
  if (kind === 'seven_day') return '7d'
  return kind.replace(/^seven_day_/, '7d ').replace(/_/g, ' ')
}

/** "in 2h 05m", "now" once passed, "" when unknown. */
export function formatReset(resetsAt: string | undefined, nowMs: number): string {
  if (resetsAt === undefined) return ''
  const resets = Date.parse(resetsAt)
  if (!Number.isFinite(resets)) return ''
  const left = resets - nowMs
  if (left <= 0) return 'now'
  const hours = Math.floor(left / 3_600_000)
  const minutes = Math.floor((left % 3_600_000) / 60_000)
  if (hours >= 48) return `in ${Math.round(hours / 24)}d`
  if (hours > 0) return `in ${hours}h ${String(minutes).padStart(2, '0')}m`
  return `in ${minutes}m`
}

/** "2m ago", "3h ago", "4d ago". */
export function formatAge(observedAt: string, nowMs: number): string {
  const observed = Date.parse(observedAt)
  if (!Number.isFinite(observed)) return ''
  const age = Math.max(0, nowMs - observed)
  const minutes = Math.floor(age / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}
