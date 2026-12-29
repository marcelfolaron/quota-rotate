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
}

export type BackgroundTask = { id: string; type: string; status: string; description: string }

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
  /** Tasks started since that `Stop`. A turn that fails (a usage limit) raises none. */
  started: { id: string; toolUseId: string }[]
  /** Tool calls in flight that will leave a task behind, by tool call id. */
  calls: string[]
  /** The wakeups the last `Stop` reported (cron, /loop): they fire in this process alone. */
  wakeups: number
  /** The switch an SDK session waits to carry out, so a reload does not forget it. */
  next: { to: string; reason: Handoff['reason'] } | null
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
