# quota-rotate

A Claude Code plugin for people with more than one Claude subscription. It shows the
usage windows of every account you own in one pane, and when the account a session runs
under reaches its limit, it moves the session to the account with the most headroom and
resumes it there.

![The quota pane: one row per account and window, the next account, and the keys](docs/quota-pane.png)

- **One pane, every account.** `/quota` lists each account's 5-hour and 7-day windows,
  reset times, how old the reading is, and which account comes next.
- **Automatic handoff.** At 95 percent of any window (configurable), or the moment a turn
  dies on a rate limit, the session restarts under the next account and resumes with its
  whole conversation. A threshold handoff waits until the session is idle: no turn, no
  running agent, no background task.
- **Probes.** An idle account's reading is refreshed with a one-line headless run, so a
  handoff never trusts a blank or stale number.
- **MCP servers come along.** Each account keeps its own MCP configuration; before it
  starts a session under an account, the launcher brings it in step with the default
  login's: a server added there is copied, a server removed there is removed.

## Requirements

- Claude Code 2.1.295 or newer, on macOS or Linux, in a terminal. The pane also draws in
  the desktop app, but the handoff needs the launcher, which is a terminal program.
- Node.js 22.18 or newer on your PATH (the launcher's account picker is a `.ts` file).
- Subscription logins (Pro, Max, Team). Claude Code reports usage windows only for
  subscriptions; a Console or API-key login has none to track.

## Install

Three steps, about two minutes, plus one browser login per account.

**1. Install the plugin** in a Claude Code session, at the user scope:

```
/plugin install quota-rotate --marketplace marcelfolaron/quota-rotate
```

Answer `y` to add the marketplace, keep the user scope, keep the default threshold or set
your own. The pane opens in that session.

**2. Put the launcher on your PATH**, in the same session:

```
/quota-setup
```

This writes three small shims to `~/.local/bin`: `cr` (the launcher), `claude-rotate`
(its long name) and `quota-accounts`. The shims find the plugin wherever Claude Code
keeps it, so they survive plugin updates. If `~/.local/bin` is not on your PATH, the
command prints the line to add to your shell profile.

**3. Register your accounts** from a terminal. Each `add` opens the browser login once;
pick the right claude.ai account there.

```bash
quota-accounts add default     # the login already in ~/.claude
quota-accounts add work        # any name you like, one per account
quota-accounts add personal
quota-accounts list
```

Then start Claude Code with `cr` instead of `claude`:

```bash
cr                      # picks the account with the most headroom
cr --account work       # or name one
cr --model opus         # everything else goes to claude
cr --resume             # the session picker; every account sees every session
cr -r <id|name>         # resume one session; cr -c continues the latest here
```

Start each new account once by hand (`cr --account work`) before relying on a handoff
into it: the first start in a fresh config directory can show the onboarding and the
workspace-trust prompts, and those would sit in front of a resumed session.

## In a session

| Command | What it does |
| --- | --- |
| `/quota` | Opens the pane. `r` refreshes, `p` probes the other accounts, `s` switches to the next account now. |
| `/quota-switch [account]` | Hands the session off now, to the named account or the emptiest. |
| `/quota-probe [account]` | Refreshes the other accounts' readings with one headless run each. |
| `/quota-setup` | Writes or repairs the `cr` shims. |
| `/config` | `Switch at (%)`: the threshold, 50 to 100. 100 waits for the hard limit. |

The status line shows the current account's percentage from 70 percent on, and what a
pending switch is waiting for.

## How a handoff works

```
 session under "work"                      claude-rotate (the launcher)
 ────────────────────────────────────      ─────────────────────────────────────
 every turn: record work.json
 window reaches 95% ─► pick "personal"
 write handoff.<pid>.json {to, sessionId}
 wait until idle (turn, agents, tasks)
 toast, then SIGTERM to this process  ───► claude exits
                                           read the handoff, remove it
                                           link every account's shared folders
                                           sync the MCP servers into "personal"
                                           claude --resume <sessionId>
                                             CLAUDE_CONFIG_DIR=~/.claude-accounts/personal
 session under "personal", same conversation
```

- `session.measure` fires after every turn and whenever a window moves a whole point; the
  mod writes this account's reading and compares the fullest window against the threshold.
- The next account is the registered one with the lowest fullest window. It must be at
  least 20 points below the threshold, so two full accounts never trade a session back
  and forth. A target whose reading is older than an hour is probed first.
- A threshold switch waits for the running turn, for running agents (`$.agent.list()`)
  and for background tasks (reported by the `Stop` hook), then goes. A rate-limit switch
  waits for the turn alone: agents on the same account are blocked too.
- The process ends with SIGTERM, which Claude Code treats as a normal session end. The
  `/exit` command is not used: with a background task running it opens a confirmation
  that nobody is there to answer.
- At a hard limit an account gets the same work once: its reading can show headroom all the
  same, as at an organization's spend limit. The mod leaves the accounts that were tried in
  `sdk-next/<session>.json` for the next process. When every account had its try, the session
  stays on the limit message. Once the model answers, or you write a prompt, every account
  counts again. (Before 0.6.3 a session in a terminal went round between such accounts without end.)
- Two names for one login (the same email and organization) count as one account: they share
  every limit, and the newer reading counts for both. `quota-accounts add` says so when a login
  is registered already.
- After a rate-limit handoff the relaunch sends one prompt asking Claude to continue; a
  threshold handoff resumes idle. Your own flags go along. The prompt of the first launch
  (`cr "fix the tests"`), `--session-id` and `--fork-session` do not: the session already
  has them. (Before 0.5.0 the prompt was sent a second time.)
- A run that prints its answer and ends (`cr -p "…"`, or `cr "…"` with its output piped)
  never hands off. It starts on the account with the most headroom; at a hard limit it fails
  with Claude Code's own message. (Before 0.5.0 a run that ended above the threshold ran
  again on the next account.)
- The handoff file belongs to the claude the launcher started. Every `claude` started
  under a session inherits the launcher's variables, a `claude -p` the session runs from
  its Bash tool included. The mod uses the file only when the launcher that named it
  (`handoff.<pid>.json`) is its claude's parent process. Any other claude neither writes
  nor removes it, and its start line says "not started by claude-rotate". Just before it
  ends the session, the mod writes the file once more, so the file always names the
  session that ends. (Before 0.4.3 a test run of `claude -p` could put its own id there,
  and the launcher resumed that run instead of the session.)
- The Remote Control session keeps the session's name. Claude Code names a new Remote
  Control session after the conversation's title, but not when the conversation's last
  one belonged to another account: then it uses the hostname and a random suffix, and the
  phone shows that. Every handoff is such a resume, so the launcher names it itself with
  `--remote-control=<title>`: the session's last custom title (`/rename`, `--name`), else
  its last AI-made title. It does so only when the session had Remote Control on (its
  transcript's last Remote Control row names a session), because the flag also turns
  Remote Control on. A first launch that resumes by id (`cr -r <id>`) is named the same
  way. Your own `--remote-control`/`--rc` and `-p` runs are left as they are.
- The relaunch does not stop at "This session belongs to another account". Claude Code
  2.1.337 asks that before a session started under one account sends anything under
  another, and between accounts that do not know each other it offers only Exit, Change
  login and Copy; Copy goes on in a new session id. The launcher starts Claude with
  `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, so the same session goes on, as before 2.1.337.
- Outside the launcher (plain `claude`) the mod still records and shows usage, and asks
  you to `/login` yourself when a switch is due. `/login` keeps the session in place but
  needs a click in the browser.

## Under a program that drives Claude Code

A program built on the Agent SDK starts Claude Code with `--input-format stream-json` and
talks to it over stdin and stdout. It can use `cr` as its Claude executable. The launcher
sees the flag and works differently, because only that program can start a session
properly: it gives each new claude its MCP servers, hooks and permission prompts.

- The launcher becomes a small relay (`scripts/relay.mjs`, about 15 MB) that starts claude
  as its child, with the arguments exactly as given. It passes the host's lines on to
  claude's stdin. claude writes to the host's stdout itself. The host's signals reach
  claude, and claude's exit status reaches the host. When the relay is killed, claude's
  stdin ends and claude ends too.
- When the account runs out, the mod waits until nothing runs. It then sends the host one
  `ui_log` line and ends the process.
  - At the switch threshold, and at a switch that you asked for, "nothing" is: no turn, no
    agent, no background command, no watch (`Monitor`), no other background task and no
    scheduled wakeup.
  - At a hard limit only the session's own turn is waited for. Agents, background commands,
    watches and wakeups are stopped with the process: the session answers nobody until it
    is switched, and a command that waits for CI can run for hours. Claude Code tells the
    resumed session what stopped, and the prompt to go on asks for a new start of what is
    still needed.
- The mod hears a job start from the tool call itself (`tool.call`), and a hard limit from
  the row that Claude Code writes into the conversation. It does not need the classic hook
  events (`PostToolUse`, `Stop`, `StopFailure`), and uses them where they come. Under one
  account of a Team plan Claude Code 2.1.358 raised none of them (a test showed it; the
  cause is not known).
- The script that sends the signal looks at the process list first, in the same shell. A
  background command or a watch of this session that still runs holds an end at the
  threshold back, whatever the record says, and so does a process list that cannot be
  read. No command can start between that look and the signal.
- What runs is recorded in the session's state (`$.state`), which Claude Code itself holds.
  The mod can be loaded again in the middle of a turn: on a plugin reload, or when any
  plugin holds up the hooks worker for 20 seconds and Claude Code replaces it. The new copy
  reads the record, so it still waits for a watch or a background command that it did not
  see start. Whether a turn runs it also asks Claude Code itself, right before the end.
- After a **hard limit** the relay starts claude again at once under the noted account, with
  `--resume`, on the same stdin and stdout. The host sees no exit. The relay tells the new
  claude what the host told the old one: the `initialize` request (MCP servers, hooks,
  system prompt) and the last of each setting the host changed (permission mode, model,
  flag settings, MCP servers). The mod then asks the model once to go on. The turn that hit
  the limit stays failed; the work goes on in a turn of claude's own.
  `QUOTA_ROTATE_RESUME_PROMPT` changes the text.
- An account whose limit cut the work gets it once. When every account had its try, the
  session stays on the limit message. An answer of the model, or a prompt of the host, makes
  every account count again.
- What the host sends while claude ends waits in the relay and goes to the next claude. A
  prompt of the host, or a stop, takes the place of the mod's own request.
- After a switch **at the threshold**, or one that you asked for, nothing was cut: the host
  sees the exit (status 143) and starts claude again for its next turn. The launcher puts
  the session on the account the mod noted for it
  (`~/.claude-accounts/sdk-next/<session>.json`, valid for one hour), else on the emptiest.
  This is also what happens after a hard limit when the arguments name no session id.
- With `--account`, or when only the output is stream-json or `-p` is given, the mod never ends the session.

The host must treat an exit between turns as normal and resume the session. It must also
take a turn that it did not start, as it does when a watch reports something.

When a plugin holds up the hooks worker, the hooks of those 20 seconds are lost. For a
background command and a watch the process list makes up for it: a start that was lost is
seen there, and so is an end. One case is not made up for: a background task without a
shell of its own (a workflow) whose end was lost keeps the session where it is, under an
account that gets no `Stop` event, until the session ends.

Under an account that gets no `Stop` event, nothing tells the mod that a scheduled wakeup
is over. A wakeup that it saw start there holds a switch at the threshold back until the
session ends. It does not hold a hard limit back.

What the mod decided at a switch is in `~/.claude-accounts/sdk-log/<session>.jsonl`, one
line per step: the limit it heard and from where, the switch, what it waits for, and the
end, and that the session goes on. Each line carries what the record held at that moment.

## Accounts on disk

```
~/.claude-accounts/
  accounts.json          registry: name -> configDir, email, orgId, orgName, enabled
  usage/<name>.json      last reading per account, written by that account's mod
  mcp-sync/<name>.json   the MCP server and switch names that account got from default
  plugin-root            where the plugin lives right now, for the shims
  handoff.<pid>.json     one per running launcher, only during a handoff
  sdk-next/<id>.json     the next account of a session that an SDK host resumes, and the
                         accounts tried when a hard limit moved a session
  sdk-log/<id>.jsonl     what the mod decided at each switch of that session (kept a week)
  <name>/                a CLAUDE_CONFIG_DIR per extra account
  <name>/.claude.json    that account's login state and MCP servers (Claude Code's file)
```

Each extra account's directory holds its own login and little else: `projects/`,
`plugins/`, `skills/`, `commands/`, `agents/`, `settings.json`, `CLAUDE.md`,
`keybindings.json`, `tasks/`, `file-history/` and `plans/` are symlinks to `~/.claude`.
Every account sees the same sessions, plugins and settings, which is also why an
installed quota-rotate loads under every account without further setup. `.claude.json`
is not shared: see [MCP servers](#mcp-servers).

The links are checked for every registered account before each launch, and by
`quota-accounts sync-shared`. An entry that appears in `~/.claude` later (a first
`commands/`, say) therefore reaches the accounts that were added before it.

`tasks/`, `file-history/` and `plans/` are the session's own state. A session that moves
to another account resumes the same conversation, and it has to find the same task list
and the same file versions there. Claude Code creates these three folders by itself, so
an account can hold a real one of its own, and every account added before 0.4.0 does.
The first check merges that folder into `~/.claude` and keeps it beside the new link as
`<folder>.before-share-<time>`:

- `tasks/`: per task list, the one written last wins whole. Its numbered files only
  make sense together.
- `file-history/` and `plans/`: the union. Where both have a file, the one written last
  stays. That happens: before the folder was shared, a session that moved could write a
  second, different file version under a name it had already used under another account.
  An older one from the account remains in its kept folder. An older one in `~/.claude`
  is replaced and not kept: copy `~/.claude/file-history` first if you want it.

The merge copies file by file, so the first launch after an upgrade can take a while
(about 20 seconds for 12,000 file versions). On a terminal it says how far it is on
one line, and that line goes away when it is done. Launchers started at the same moment,
as when a terminal reopens its tabs, wait for the one that merges and say so; a lock
left by a launcher that was killed is taken over after two minutes. To do the merge
before the next launch, run `quota-accounts sync-shared` once.

Delete the kept folders once you are satisfied. Anything else an account has under a
shared name (its own `commands/`, a link that points elsewhere) is left alone;
`quota-accounts sync-shared` lists it.

`default` is `~/.claude` itself, run with `CLAUDE_CONFIG_DIR` **unset**. On macOS the
Keychain entry is keyed to the variable, so `CLAUDE_CONFIG_DIR=~/.claude` reads a
different, empty entry and reports "Not logged in". The scripts handle this. Its
`.claude.json` is `~/.claude.json`, beside the folder, not inside it.

The mod attributes a session to an account by the launcher's `QUOTA_ROTATE_ACCOUNT`, else
by the config directory, and then checks `claude auth status` against the registry's
email and organization, so a manual `/login` is attributed correctly.

## MCP servers

Claude Code keeps MCP servers in each account's own `.claude.json`. That file also holds
the account's login state, so it cannot be a symlink like the folders above. Instead the
launcher brings an account in step with the default login's MCP setup before every launch
under it, a handoff included; `quota-accounts add` does the same after the login, and
`quota-accounts sync-mcp [name]` does it on demand (for a session started with plain
`claude`, say).

- **Servers** at user scope, and at local scope for each project folder that still exists.
  A server missing from the account, or different there, is written with
  `claude mcp add-json`. A server that came from `default` and is gone from it now is
  removed with `claude mcp remove`. A server only the account has is kept.
- **Per-project switches.** A server that `/mcp` disables in a project under `default` is
  disabled in that project under the account too, and enabled again when `default`
  enables it again. `default`'s `.mcp.json` approvals and rejections replace the account's
  for the same servers, and one that `default` withdraws is withdrawn there too. No
  command writes these, so they go into the file under the lock Claude Code takes for it
  (`.claude.json.lock`), from a fresh read inside it.

`mcp-sync/<name>.json` records which names the account got from `default`: the ones
`default` has now, and earlier ones the account still has, so a removal that failed is
tried again at the next launch. It holds names only, never a server's settings. An
account's first sync under 0.3.0 starts the record and removes nothing: a server removed
under `default` before then stays in the account until you remove it there once, for
example `CLAUDE_CONFIG_DIR=~/.claude-accounts/work claude mcp remove <server> -s user`.

Make changes under the default login (`claude mcp add` with `CLAUDE_CONFIG_DIR` unset, or
in a `cr --account default` session). A server added under another account stays in that
account only, and one removed there comes back at its next launch while `default` still
has it.

A session reads its servers when it starts, so a running one sees a new server after its
next start. claude.ai connectors belong to each claude.ai account and are not copied. The
output names servers and folders, never a server's settings: those carry tokens.

## Probes

An account that has not run a session has no reading, and claude.ai web use on an idle
account is invisible. A probe is a one-line headless run under that account with the mod
loaded (`claude -p "Reply with the single word ok." --model haiku`), so that account's
own mod instance writes its file. Two or three seconds and one tiny Haiku request each.
The run starts no MCP server, loads no tool, saves no transcript, and does not wait at a
usage limit; it fails instead.

- A session probes every other account whose reading is missing or older than six hours,
  shortly after start and then once a minute.
- Before a handoff, a target chosen on a reading older than an hour is probed first.
- `/quota-probe`, the pane's `p` key and `quota-accounts probe` do it on demand.
- `cr` probes accounts with no reading before its first pick (`QUOTA_ROTATE_NO_PROBE=1`
  skips that).
- An account whose last reading stands at 100 percent with the reset still ahead is not
  probed: nothing changes there until the reset, and a passed reset already counts as 0.
- A probe still running after 60 seconds is killed and reported once; the account is then
  left alone for 30 minutes by every session. One probe per account runs at a time across
  all sessions (`usage/<account>.probe.json` carries the state).

## Limits and caveats

- **Terms.** Several accounts per machine is documented by Anthropic ("Log in with
  multiple accounts", `CLAUDE_CONFIG_DIR`). Rotating between your own paid accounts to keep
  working past one account's window is not addressed by the Consumer Terms or the Usage
  Policy either way. Read both before relying on this.
- **Resuming with background agents.** If the session had background agents or tasks when
  it moved (a rate-limit handoff does not wait for them), Claude Code asks on resume
  whether to restart them. Answer the prompt and the session continues.
- **A merge under a running session.** The first check after an upgrade can merge an
  account's `tasks/` or `file-history/` while a session runs under that account. What
  the session writes afterwards goes through the link. A write that lands between the
  copy and the link stays in the kept `before-share` folder.
- **Readings age.** Between probes an idle account's reading can be up to six hours old;
  the pane colors the age when it is. A window whose reset time has passed counts as 0.
- **Task status is as fresh as the last turn.** In a terminal the list of background tasks comes from
  the `Stop` hook, so a task that finished after the last turn ended still counts as
  running until the next turn ends. An idle session burns nothing while it waits.
- **`autoContinueAtUsageLimit`.** Claude Code's own setting (on by default) parks a session
  at a usage limit to wait for the reset. Under the launcher the threshold handoff
  normally fires first; to be safe set `"autoContinueAtUsageLimit": false` in the shared
  `settings.json`.
- **Unattended retry mode.** With `CLAUDE_CODE_RETRY_WATCHDOG=1` a turn that meets a usage limit
  waits for the reset instead of failing, so nothing tells the mod to hand off. cmux sets this in
  its terminals, with a wait cap of 0 that Claude Code 2.1.358 reads as no cap. The launcher sets
  `CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS=1` then, so the turn fails at once and the
  session moves. A cap above 0 that you set yourself is kept.
- **Limits of one model.** Claude Code reports no window for a model's own weekly limit (Fable,
  Opus), so an account can be out of one model with room in its windows. The mod learns it when a
  turn hits the limit, notes it in the account's usage file until the weekly window resets, and
  does not move a session on that model there. An account nobody has hit the limit on yet can still
  be chosen; the session then moves once more. When no account has the model left, the session
  stays and says so: `/model` picks another model, which the same account can still answer.
  (Before 0.6.3 a limit that came with a spend limit, "… monthly spend limit · … · your Fable limit
  resets …", was not read as the model's.)
- **Tokens outrank logins.** Do not keep `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`
  in your shell: both override every account's login. The launcher unsets them for its run.
- **Headroom can run out.** When no other account is at least 20 points under the
  threshold, the session stays, the status line says so, and a toast repeats every ten
  minutes.
- **Terminal wrappers.** A terminal that ships its own `claude` wrapper (cmux does) can
  break `claude plugin test`; set `CLAUDE_BIN` to the real binary for the scripts and
  the mod. The handoff needs claude to be the launcher's own child: a wrapper that
  starts Claude Code with `exec` (cmux's does) is fine. A wrapper that stays in between
  makes the session say "not started by claude-rotate" at start and not switch; set
  `CLAUDE_BIN` to the real binary then.
- **Background sessions do not switch.** A session moved to the background runs under
  Claude Code's background host, not under the launcher, so it does not take the
  handoff: at its limit it stays, and you move it with `/login` or resume it with `cr`.
  (Before 0.4.3 it ended itself, and the launcher resumed it only when its own terminal
  session ended.)
- **Remote Control names.** The name is set once, when the session resumes: an AI-made
  title that changes later does not follow. A `/rename` in the terminal reaches the
  phone at the next switch at the latest. A session resumed with
  `--continue`, the picker or by its title gets the name Claude Code chooses. A session
  that had Remote Control on in an earlier run, but not in its last one, gets it back on
  after a handoff.
- **The account question.** With the question off, a handoff sends the conversation's
  history to the next account without asking, as every handoff did before Claude Code
  2.1.337. When the accounts are in different organizations, the next organization's
  admins may be able to read it. To keep the question, set the variable yourself, even
  empty (`CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG= cr`): the launcher leaves a value you set.
  A session in an organization that keeps conversations for a limited time is asked
  anyway. Plain `claude` and `/login` still ask; to stop that too, put the variable in
  the `env` of the shared `settings.json`.
- **Project-scope installs do not probe.** Probes run with `--setting-sources user`, so
  install at the user scope (the default).

## Without the marketplace

Clone the repository and run the scripts from it. The launcher loads the mod from the
clone (`CLAUDE_CODE_PLUGIN_DIRS`) whenever the plugin is not installed, and stops doing so
once it is, so the mod never runs twice.

```bash
git clone https://github.com/marcelfolaron/quota-rotate ~/quota-rotate
~/quota-rotate/scripts/quota-accounts add default
alias cr=~/quota-rotate/scripts/claude-rotate
```

`QUOTA_ROTATE_LOAD_PLUGIN_DIR=1` forces the clone to load even when a copy is installed
(for working on the mod); `=0` forces the installed copy. `QUOTA_ROTATE_BASE` moves the
accounts directory; `QUOTA_ROTATE_SWITCH_AT` sets the picker's threshold;
`QUOTA_ROTATE_RESUME_PROMPT` replaces the prompt sent after a rate-limit handoff.

## Develop

```bash
claude plugin validate --strict .     # manifest, marketplace, hooks module
claude plugin test .                  # hooks/*.test.ts: policy and the mod against a mocked host
bash tests/run.sh                     # the above plus the shell tests (fake claude, temp HOME)
claude --plugin-dir .                 # one session with the mod; saving a file hot-reloads it
```

The engine writes its API typings to `.claude-plugin/types/` the first time the mod
loads in a session (they are gitignored); after that `tsc -p .` type-checks the mod.
The shell tests need `node` and a bash of 3.2 or newer; they never call the real `claude`.

With a copy installed, `cr` uses that copy, not your checkout; run the checkout with
`QUOTA_ROTATE_LOAD_PLUGIN_DIR=1 cr` or `claude --plugin-dir .` while working on it.

**Releasing:** bump `version` in both `.claude-plugin/plugin.json` and
`.claude-plugin/marketplace.json`, commit, tag `v<version>`, push. Installed copies are
cached under their version, and `claude plugin update quota-rotate` fetches the new one.

## License

MIT, see [LICENSE](LICENSE).
