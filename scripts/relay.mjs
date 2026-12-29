// Stands between an SDK host and claude, so that a session whose turn a usage limit cut goes on
// under the next account without a message from the host.
//
//   node relay.mjs <claude-rotate> [claude args...]
//
// It starts claude through `claude-rotate --under-relay`, which picks the account and becomes claude,
// and passes the host's lines on to it. claude writes to the host's stdout and stderr itself.
//
// The host tells a claude only once who it is (`initialize`: its MCP servers, hooks and system prompt),
// so the relay keeps that line, and the settings the host changed since, and tells them the next claude.
//
// The mod signals this process: SIGUSR1 before it ends claude, from when on the host's lines wait here
// and are not lost with it; SIGUSR2 when it does not end it after all. claude is started again only when
// it ended in between, and a usage limit was the reason or lines wait. Every other exit is the host's to
// see, as if claude were its own child: the same status, and its own signals reach claude.
//
// When this process is killed, claude reads the end of its stdin and ends by itself.
//
// Plain JavaScript: one of these runs beside every claude, and type stripping costs memory.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** A mod that announced the end and then went silent (its hooks worker was replaced) must not block the host. Longer than the mod's own checks take. */
const HOLD_MS = 60_000

/** The host's requests that change the running claude: a new one starts from the command line and knows none. */
const SETTING_REQUESTS = new Set(['set_permission_mode', 'set_model', 'set_max_thinking_tokens', 'apply_flag_settings', 'mcp_set_servers', 'mcp_toggle', 'set_mcp_permission_mode_override'])

/** Flags that say which session a launch opens, and whether a value follows. */
const SESSION_FLAGS = { '--session-id': true, '--resume': true, '-r': true, '--resume-session-at': true, '--fork-session': false, '--continue': false, '-c': false }

/** The session a launch opens, by its arguments, and the arguments that open it again. The id is undefined when they do not name it. */
export function sessionOf(args) {
  const rest = []
  const found = {}
  let index = 0
  for (; index < args.length && args[index] !== '--'; index += 1) {
    const [flag, ...value] = args[index].split('=')
    if (!Object.hasOwn(SESSION_FLAGS, flag)) {
      rest.push(args[index])
      continue
    }
    if (value.length > 0) found[flag] = value.join('=')
    else if (SESSION_FLAGS[flag] && args[index + 1] !== undefined && !args[index + 1].startsWith('-')) found[flag] = args[(index += 1)]
    else found[flag] = true
  }
  // A fork has its own id, or one that only claude knows.
  const id = found['--session-id'] ?? (found['--fork-session'] ? undefined : (found['--resume'] ?? found['-r']))
  if (typeof id !== 'string' || !/^[0-9A-Za-z-]+$/.test(id)) return { id: undefined, again: args }
  return { id, again: ['--resume', id, ...rest, ...args.slice(index)] }
}

/** The host's lines a new claude has to hear again: `initialize`, then the last of each setting it changed. */
export class HostState {
  #initialize
  #settings = new Map()

  note(line) {
    // Cheap first: most lines are prompts and answers, and some are megabytes.
    if (!line.slice(0, 200).includes('control_request')) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    const request = message?.type === 'control_request' ? message.request : undefined
    if (request?.subtype === 'initialize') this.#initialize = line
    else if (SETTING_REQUESTS.has(request?.subtype)) {
      // Two changes of different settings both count; a second of the same replaces the first.
      const key = [request.subtype, request.serverName ?? '', ...Object.keys(request.settings ?? {}).sort()].join(' ')
      this.#settings.delete(key)
      this.#settings.set(key, line)
    }
  }

  lines() {
    return [...(this.#initialize === undefined ? [] : [this.#initialize]), ...this.#settings.values()]
  }
}

const isPrompt = line => /^\s*\{[^{]*"type"\s*:\s*"user"/.test(line.slice(0, 300))

const isInterrupt = line => line.length < 1000 && /"subtype"\s*:\s*"interrupt"/.test(line)

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

function main(launcher, args) {
  const base = process.env.QUOTA_ROTATE_BASE || join(process.env.HOME ?? '', '.claude-accounts')
  const session = sessionOf(args)
  const state = new HostState()
  const say = text => process.stderr.write(`claude-rotate: ${text}\n`)
  let child
  let hold
  /** Bytes after the last whole line. */
  let tail = []
  /** Whole lines that wait for the next claude, or for the mod to call the end off. */
  let waiting = []
  let isHostDone = false
  let isStopping = false

  /** The launcher of the plugin's current version: this one's folder can be gone when a session has run for days. */
  const currentLauncher = () => {
    try {
      const path = join(readFileSync(join(base, 'plugin-root'), 'utf8').trim(), 'scripts', 'claude-rotate')
      // One from before the relay would not know --under-relay.
      if (existsSync(path) && existsSync(join(dirname(path), 'relay.mjs'))) return path
    } catch {
      // no pointer: this one's own
    }
    return launcher
  }

  const write = line => {
    if (!child.stdin.write(line + '\n')) {
      process.stdin.pause()
      child.stdin.once('drain', () => process.stdin.resume())
    }
  }

  const release = () => {
    clearTimeout(hold)
    hold = undefined
    for (const line of waiting.splice(0)) write(line)
    if (isHostDone) child.stdin.end()
  }

  const start = (path, childArgs, env = {}) => {
    child = spawn('bash', [path, '--under-relay', ...childArgs], {
      stdio: ['pipe', 'inherit', 'inherit'],
      env: { ...process.env, QUOTA_ROTATE_RELAY_PID: String(process.pid), QUOTA_ROTATE_CONTINUE: '', QUOTA_ROTATE_TRIED: '', ...env },
    })
    // claude that is gone reads nothing more; its exit is what counts.
    child.stdin.on('error', () => process.stdin.resume())
    child.on('error', error => {
      say(`could not start claude: ${error.message}`)
      process.exit(1)
    })
    child.on('exit', onExit)
    // Paused for a claude that was full and is gone: its drain never comes.
    process.stdin.resume()
  }

  const onExit = (code, signal) => {
    const isEnded = hold !== undefined && !isStopping && (code === 143 || signal === 'SIGTERM')
    const note = isEnded && session.id !== undefined ? readJson(join(base, 'sdk-next', `${session.id}.json`)) : undefined
    if (note?.sessionId === session.id && session.id !== undefined && !isHostDone && (note.reason === 'rate_limit' || waiting.length > 0)) {
      // What the host said meanwhile is newer than the cut turn: its prompt is the work now, and a stop is a stop.
      const isCut = note.reason === 'rate_limit' && !waiting.some(line => isPrompt(line) || isInterrupt(line))
      say(`the session goes on as ${note.to}`)
      start(currentLauncher(), session.again, {
        QUOTA_ROTATE_CONTINUE: isCut ? String(note.at) : '',
        QUOTA_ROTATE_TRIED: Array.isArray(note.tried) ? note.tried.join(',') : '',
      })
      for (const line of state.lines()) write(line)
      release()
      return
    }
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0))
  }

  process.stdin.on('data', chunk => {
    // Split on the byte, so a character cut in two between chunks stays whole.
    let from = 0
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, from)) {
      const line = Buffer.concat([...tail, chunk.subarray(from, at)]).toString('utf8')
      tail = []
      from = at + 1
      state.note(line)
      if (hold === undefined) write(line)
      else waiting.push(line)
    }
    if (from < chunk.length) tail.push(chunk.subarray(from))
  })
  process.stdin.on('end', () => {
    isHostDone = true
    if (hold === undefined) child.stdin.end(Buffer.concat(tail))
  })
  process.on('SIGUSR1', () => {
    clearTimeout(hold)
    hold = setTimeout(release, HOLD_MS)
  })
  process.on('SIGUSR2', () => {
    if (hold !== undefined) release()
  })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => {
      isStopping = true
      child.kill(signal)
    })
  }
  start(launcher, args)
}

// Node resolves links in its own URL and not in argv: a plugin folder is often reached through one.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main(process.argv[2], process.argv.slice(3))
