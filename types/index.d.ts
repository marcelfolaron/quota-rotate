export type UsageWindow = {
  /** 0 to 100, as the API reports it. */
  percentUsed: number
  /** ISO 8601; absent when the API sent none. */
  resetsAt?: string
}

/** One account's last observed usage, as `~/.claude-accounts/usage/<account>.json` holds it. */
export type AccountUsage = {
  version: 1
  account: string
  configDir: string
  /** ISO 8601 time of the reading. */
  observedAt: string
  /** Keyed by window kind: `five_hour`, `seven_day`, ... */
  windows: Record<string, UsageWindow>
  /**
   * Models this account has no allowance left for while its windows still show headroom, by family
   * name (`fable`), each with the ISO 8601 time it resets. Claude Code reports no window for them.
   */
  exhaustedModels?: Record<string, string>
  sessionId?: string
}

export type Snapshot = Record<string, AccountUsage>

export type RegistryAccount = {
  configDir: string
  email?: string
  orgId?: string
  orgName?: string
  subscriptionType?: string
  enabled?: boolean
}

/** `~/.claude-accounts/accounts.json`, written by scripts/quota-accounts. */
export type Registry = {
  version: 1
  accounts: Record<string, RegistryAccount>
}

/** `$QUOTA_ROTATE_HANDOFF`, written by the mod and consumed by scripts/claude-rotate. */
export type Handoff = {
  version: 1
  from: string
  to: string
  sessionId: string
  cwd: string
  reason: 'threshold' | 'rate_limit' | 'manual'
  at: string
  /** At a hard limit: the accounts whose limit cut the same work, `from` included. The work is not sent back to one of them. */
  tried?: string[]
}

export type BackgroundTask = { id: string; type: string; status: string; description: string }

/** What a job is, for the question of what a switch waits for: a background command, a watch (Monitor), a scheduled wakeup, anything else. */
export type JobKind = 'command' | 'watch' | 'wakeup' | 'other'

/**
 * What runs in this session, as far as the mod heard. The host keeps it (`$.state`), because the mod's own
 * memory goes when its code is loaded again within one claude: a plugin reload, or a hooks worker that
 * Claude Code replaced (it runs every plugin's hooks, and one plugin that holds it up ends it for all).
 */
export type Work = {
  /** The main turn in flight, '' between turns. */
  turnId: string
  /** Whether a main turn ended in this process: an SDK session never ends itself before its first. */
  hasFinishedTurn: boolean
  /** The background tasks the last `Stop` reported. */
  background: BackgroundTask[]
  /** Tasks started since that `Stop`. A turn that fails (a usage limit) raises none; some accounts never do. */
  started: { id: string; toolUseId: string; kind?: JobKind }[]
  /** Tool calls in flight that will leave a task behind, by tool call id. */
  calls: string[]
  /** The wakeups the last `Stop` reported (cron, /loop): they fire in this process alone. */
  wakeups: number
  /** The switch an SDK session waits to carry out, so a reload does not forget it. */
  next: { to: string; reason: Handoff['reason'] } | null
  /** The switch (its note's `at`) whose work this process goes on with: a reload does not ask the model, or read the note, twice. */
  continued?: string
  /** The accounts whose limit cut the work this session still tries to finish; empty once the model answered or a person wrote. */
  tried?: string[]
  /** True in a terminal until the launcher's own prompt came, which asks to go on after a hard limit: no person wrote that one. */
  isLauncherPromptDue?: boolean
  /** True once the process list showed a tool shell of this session: from then on it answers for commands and watches. */
  seesShells?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'quota-rotate': {
      snapshot: Snapshot
      registry: Record<string, RegistryAccount>
      work: Work
    }
  }
}
