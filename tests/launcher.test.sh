#!/usr/bin/env bash
# claude-rotate against a fake claude: the pick, the environment of each launch, the
# handoff loop, the flags that apply to the first launch only, install-mode detection.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
echo "launcher"

begin "picks the account with the most headroom and passes the rest through"
world; register default 90; register work 40; register personal 10
scenario "exit 0"
bash "$ROTATE" --model opus 2>/dev/null; status=$?
assert_eq 0 "$status" "exit status" &&
assert_eq 1 "$(launches)" "launches" &&
assert_contains "$(env_n 1)" "CLAUDE_CONFIG_DIR=$BASE/personal" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=personal" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_HANDOFF=$BASE/handoff." &&
assert_contains "$(env_n 1)" "CLAUDE_CODE_PLUGIN_DIRS=$REPO" &&
assert_contains "$(env_n 1)" "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 " &&
assert_eq "ARGV: [--model] [opus]" "$(launch_n 1)" "argv" && ok

begin "claude is the launcher's own child: the handoff file is named after claude's parent (the mod checks this)"
world; register default 90; register work 40; register personal 10
scenario "handoff work sid-9 threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
for n in 1 2; do
  line="$(env_n $n)"
  named="$(printf '%s' "$line" | sed -E 's/.*QUOTA_ROTATE_HANDOFF=[^ ]*handoff\.([0-9]+)\.json .*/\1/')"
  parent="$(printf '%s' "$line" | sed -E 's/.* PARENT=([0-9]+).*/\1/')"
  assert_eq "$parent" "$named" "launch $n: the PID in the file name is claude's parent" || break
done && ok

begin "the default account runs with CLAUDE_CONFIG_DIR unset"
world; register default 5; register work 40
scenario "exit 0"
bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CONFIG_DIR=<unset>" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=default" && ok

begin "--account forces the account; the exit status is claude's"
world; register default 5; register work 40
scenario "exit 3"
bash "$ROTATE" --account work 2>/dev/null; status=$?
assert_eq 3 "$status" "exit status" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=work" && ok

begin "a handoff relaunches under the next account with --resume, then stops when claude exits plainly"
world; register default 90; register work 40; register personal 10
scenario "handoff work sid-123 rate_limit" "exit 0"
out="$(bash "$ROTATE" -r old-session --model opus 2>&1 >/dev/null)"
assert_eq 2 "$(launches)" "launches" &&
assert_eq "ARGV: [-r] [old-session] [--model] [opus]" "$(launch_n 1)" "first argv" &&
assert_contains "$(launch_n 2)" "[--resume] [sid-123] [The account was switched because of a usage limit. Continue exactly where you left off. Background commands, watches, wakeups and agents that still ran were stopped: start again the ones you need.] [--model] [opus]" "second argv" &&
assert_contains "$(env_n 2)" "QUOTA_ROTATE_ACCOUNT=work" &&
assert_contains "$(env_n 2)" "CLAUDE_CONFIG_DIR=$BASE/work" &&
assert_contains "$(env_n 2)" "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1 " &&
assert_contains "$out" "handoff personal -> work (rate_limit)" &&
assert_no_file "$BASE/handoff.$$.json" && ok

begin "the account question: a value the caller set is kept, an empty one too"
world; register default 90; register work 40; register personal 10
scenario "handoff work sid-7 threshold" "exit 0"
CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG= bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG= CWD=" &&
assert_contains "$(env_n 2)" "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG= CWD=" && ok

begin "unattended retry mode: a usage limit ends the turn at once, unless the caller set a cap"
world; register default 90; register work 40; register personal 10
scenario "exit 0" "exit 0" "exit 0" "exit 0"
CLAUDE_CODE_RETRY_WATCHDOG=1 CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS=0 bash "$ROTATE" 2>/dev/null
CLAUDE_CODE_RETRY_WATCHDOG=1 bash "$ROTATE" 2>/dev/null
CLAUDE_CODE_RETRY_WATCHDOG=1 CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS=60000 bash "$ROTATE" 2>/dev/null
bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "LIMIT_WAIT=1" "cap 0" &&
assert_contains "$(env_n 2)" "LIMIT_WAIT=1" "no cap" &&
assert_contains "$(env_n 3)" "LIMIT_WAIT=60000" "own cap" &&
assert_contains "$(env_n 4)" "LIMIT_WAIT=<unset>" "retry mode off" && ok

begin "a threshold handoff resumes without a prompt; a second handoff follows the first"
world; register default 90; register work 40; register personal 10
scenario "handoff work sid-1 threshold" "handoff default sid-1 manual" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq 3 "$(launches)" "launches" &&
assert_eq "ARGV: [--resume] [sid-1]" "$(launch_n 2)" "second argv" &&
assert_eq "ARGV: [--resume] [sid-1]" "$(launch_n 3)" "third argv" &&
assert_contains "$(env_n 3)" "CLAUDE_CONFIG_DIR=<unset>" &&
assert_contains "$(env_n 3)" "QUOTA_ROTATE_ACCOUNT=default" && ok

begin "an installed plugin is not loaded a second time from the folder"
world; register default 5
printf '{"version":2,"plugins":{"quota-rotate@quota-rotate":[{"scope":"user","installPath":"/x"}]}}\n' >"$HOME/.claude/plugins/installed_plugins.json"
scenario "exit 0"
bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_PLUGIN_DIRS=<unset>" && ok

begin "an inherited CLAUDE_CODE_PLUGIN_DIRS keeps other folders and never repeats this one"
world; register default 5
scenario "exit 0"
CLAUDE_CODE_PLUGIN_DIRS="/other/mod:$REPO" bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_PLUGIN_DIRS=$REPO:/other/mod " && ok

begin "an inherited CLAUDE_CODE_PLUGIN_DIRS loses this folder when the plugin is installed"
world; register default 5
printf '{"version":2,"plugins":{"quota-rotate@quota-rotate":[{"scope":"user","installPath":"/x"}]}}\n' >"$HOME/.claude/plugins/installed_plugins.json"
scenario "exit 0"
CLAUDE_CODE_PLUGIN_DIRS="$REPO:/other/mod" bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_PLUGIN_DIRS=/other/mod " && ok

begin "QUOTA_ROTATE_LOAD_PLUGIN_DIR=1 loads the folder even when installed"
world; register default 5
printf '{"version":2,"plugins":{"quota-rotate@quota-rotate":[{"scope":"user","installPath":"/x"}]}}\n' >"$HOME/.claude/plugins/installed_plugins.json"
scenario "exit 0"
QUOTA_ROTATE_LOAD_PLUGIN_DIR=1 bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_PLUGIN_DIRS=$REPO" && ok

begin "accounts without a reading are probed before the first pick"
world; register default 50; register spare
scenario "exit 0"
FAKE_PROBE_PERCENT=5 QUOTA_ROTATE_NO_PROBE=0 bash "$ROTATE" 2>/dev/null
assert_contains "$(grep -c '\[-p\]' "$LOG")" "1" "probe calls" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=spare" && ok

begin "OAuth token and API key never reach the session"
world; register default 5
scenario "exit 0"
CLAUDE_CODE_OAUTH_TOKEN=tok ANTHROPIC_API_KEY=key bash "$ROTATE" 2>/dev/null
assert_contains "$(env_n 1)" "CLAUDE_CODE_OAUTH_TOKEN=<unset>" &&
assert_contains "$(env_n 1)" "ANTHROPIC_API_KEY=<unset>" && ok

begin "handoff files of launchers that are gone are removed; a live launcher's is kept"
world; register default 5
printf '{}' >"$BASE/handoff.4000000000.json"
printf '{}' >"$BASE/handoff.$$.json"
scenario "exit 0"
bash "$ROTATE" 2>/dev/null
assert_no_file "$BASE/handoff.4000000000.json" &&
assert_file "$BASE/handoff.$$.json" && ok

# transcript <sid> <row>...: the session's transcript in the shared projects folder.
transcript() {
  local sid="$1"; shift
  mkdir -p "$HOME/.claude/projects/-work-app"
  printf '%s\n' "$@" >"$HOME/.claude/projects/-work-app/$sid.jsonl"
}
SID=0b5c2a1e-1111-4222-8333-444455556666
RC_ROW="{\"type\":\"bridge-session\",\"sessionId\":\"$SID\",\"bridgeSessionId\":\"cse_abc\",\"lastSequenceNum\":0}"
RC_OFF="{\"type\":\"bridge-session\",\"sessionId\":\"$SID\",\"bridgeSessionId\":\"\",\"lastSequenceNum\":0}"
title_row() { printf '{"type":"custom-title","customTitle":"%s","sessionId":"%s"}' "$1" "${2:-$SID}"; }
ai_row() { printf '{"type":"ai-title","aiTitle":"%s","sessionId":"%s"}' "$1" "${2:-$SID}"; }
RESUME_TEXT="The account was switched because of a usage limit. Continue exactly where you left off. Background commands, watches, wakeups and agents that still ran were stopped: start again the ones you need."

begin "a handoff names the Remote Control session after the session's title, before the resume prompt"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(ai_row "auto name")" "$(title_row "Paper lead")" '{"type":"user","message":{"content":"hi"}}'
scenario "handoff work $SID rate_limit" "exit 0"
out="$(bash "$ROTATE" 2>&1 >/dev/null)"
assert_eq "ARGV: [--resume] [$SID] [--remote-control=Paper lead] [$RESUME_TEXT]" "$(launch_n 2)" "second argv" &&
assert_contains "$out" "launching as work (resuming $SID), Remote Control name \"Paper lead\"" && ok

begin "the last custom title wins, spaces folded"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")" "$(ai_row "auto name")" "$(title_row "Paper  verify ")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--remote-control=Paper verify]" "$(launch_n 2)" "second argv" && ok

begin "a session with no custom title takes its last AI title"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$(ai_row "first auto")" "$RC_ROW" "$(ai_row "Memory review plan")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--remote-control=Memory review plan]" "$(launch_n 2)" "second argv" && ok

begin "a session without Remote Control rows gets no flag"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$(title_row "Paper lead")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID]" "$(launch_n 2)" "second argv" && ok

begin "a session whose last Remote Control row names no session gets no flag"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")" "$RC_OFF"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID]" "$(launch_n 2)" "second argv" && ok

begin "rows of another session and row text inside a message do not count; no title, no flag"
world; register default 90; register work 40; register personal 10
OTHER=99999999-1111-4222-8333-444455556666
transcript "$SID" "$RC_ROW" "$(title_row "Not mine" "$OTHER")" \
  "{\"type\":\"user\",\"message\":{\"content\":\"$(title_row "Quoted" | sed 's/"/\\"/g')\"}}"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID]" "$(launch_n 2)" "second argv" && ok

begin "a title that starts with a dash stays the flag's value"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "-p lead")"
scenario "handoff work $SID rate_limit" "exit 0"
bash "$ROTATE" 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--remote-control=-p lead] [$RESUME_TEXT]" "$(launch_n 2)" "second argv" && ok

begin "the person's own --rc is left alone"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" --rc --model opus 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--rc] [--model] [opus]" "$(launch_n 2)" "second argv" && ok

begin "the person's own --remote-control=<name> is left alone"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" --remote-control=Mine 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--remote-control=Mine]" "$(launch_n 2)" "second argv" && ok

begin "a -p run gets no Remote Control name"
world; register default 5
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "exit 0"
bash "$ROTATE" -r "$SID" -p hello 2>/dev/null
# launch_n hides -p calls (they are probes there): read the log itself.
assert_eq "ARGV: [-r] [$SID] [-p] [hello]" "$(grep '^ARGV:' "$LOG" | tail -n 1)" "argv" && ok

begin "text after -- is not a flag: the name is still added, and the text is not sent again"
world; register default 90; register work 40; register personal 10
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "handoff work $SID threshold" "exit 0"
bash "$ROTATE" -- --rc 2>/dev/null
assert_eq "ARGV: [--resume] [$SID] [--remote-control=Paper lead]" "$(launch_n 2)" "second argv" && ok

# relaunched <first-launch args>...: the arguments of the launch after a threshold handoff.
relaunched() {
  world; register default 90; register work 40; register personal 10
  scenario "handoff work sid-1 threshold" "exit 0"
  bash "$ROTATE" "$@" 2>/dev/null
  launch_n 2
}

begin "the prompt goes to the first launch only, wherever it stands; flags and their values stay"
assert_eq "ARGV: [--resume] [sid-1]" "$(relaunched "do it")" "alone" &&
assert_eq "ARGV: [--resume] [sid-1] [--model] [opus]" "$(relaunched "do it" --model opus)" "before a flag" &&
assert_eq "ARGV: [--resume] [sid-1] [--model] [opus] [--verbose]" "$(relaunched --model opus --verbose "do it")" "after a flag without a value" &&
assert_eq "ARGV: [--resume] [sid-1] [--model=opus]" "$(relaunched --model=opus "do it")" "after --flag=value" &&
assert_eq "ARGV: [--resume] [sid-1] [--add-dir] [/a] [/b] [--ide]" "$(relaunched --add-dir /a /b --ide "do it")" "after a list" &&
assert_eq "ARGV: [--resume] [sid-1] [--ide]" "$(relaunched --ide -- "do it")" "after --" &&
assert_eq "ARGV: [--resume] [sid-1] [--append-system-prompt] [- be brief]" "$(relaunched --append-system-prompt "- be brief" "do it")" "after a value with a dash" &&
assert_eq "ARGV: [--resume] [sid-1] [-nfoo]" "$(relaunched -nfoo "do it")" "after an attached value" && ok

begin "a -p that is a flag's value does not make a single run: the session still hands off"
relaunched --append-system-prompt -p >/dev/null
# launch_n hides lines with -p (they are probes there): read the log itself.
assert_eq "ARGV: [--resume] [sid-1] [--append-system-prompt] [-p]" "$(grep '^ARGV:' "$LOG" | tail -n 1)" "argv" && ok

begin "a flag the launcher does not know keeps the word after it"
assert_eq "ARGV: [--resume] [sid-1] [--new-flag] [value] [--ide]" "$(relaunched --new-flag value --ide)" "argv" && ok

begin "--session-id and --fork-session go to the first launch only: claude refuses the one beside --resume"
assert_eq "ARGV: [--resume] [sid-1] [--model] [opus]" "$(relaunched --session-id "$SID" --model opus "do it")" "two words" &&
assert_eq "ARGV: [--resume] [sid-1]" "$(relaunched "--session-id=$SID" --fork-session)" "one word" && ok

begin "the first launch still gets the prompt; after a hard limit the resume prompt stands alone"
world; register default 90; register work 40; register personal 10
scenario "handoff work sid-1 rate_limit" "exit 0"
bash "$ROTATE" --model opus "do it" 2>/dev/null
assert_eq "ARGV: [--model] [opus] [do it]" "$(launch_n 1)" "first" &&
assert_eq "ARGV: [--resume] [sid-1] [$RESUME_TEXT] [--model] [opus]" "$(launch_n 2)" "second" && ok

begin "a -p run is launched once, with its stdin, and offers the mod no handoff"
for flag in -p --print -cp -pc; do
  world; register default 90; register work 40
  scenario "exit 0"
  printf 'piped' | bash "$ROTATE" --model opus "$flag" "do it" 2>/dev/null
  assert_eq 1 "$(grep -c '^ARGV: .*do it' "$LOG")" "$flag launches" &&
  assert_contains "$(grep -A1 '^ARGV: .*do it' "$LOG")" "QUOTA_ROTATE_ACCOUNT=work QUOTA_ROTATE_HANDOFF=<unset>" || break
done && ok

begin "a -p run reads the launcher's stdin, prints only its own answer and keeps its exit status; a closed stdin is no error"
world; register default 5; register work 90
printf '#!/usr/bin/env bash\necho "got:$(cat)"; exit 7\n' >"$FAKE/claude"
out="$(printf 'piped' | bash "$ROTATE" --account default -p 2>/dev/null)"; status=$?
assert_eq "got:piped 7" "$out $status" "piped" &&
out="$(bash "$ROTATE" --account default -p x <&- 2>/dev/null)"; status=$?
assert_eq "got: 7" "$out $status" "closed" && ok

begin "a first launch that resumes by id (-r <id>) is named"
world; register default 5
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "exit 0"
bash "$ROTATE" -r "$SID" --model opus 2>/dev/null
assert_eq "ARGV: [-r] [$SID] [--remote-control=Paper lead] [--model] [opus]" "$(launch_n 1)" "argv" && ok

begin "a first launch that resumes by --resume=<id> is named"
world; register default 5
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "exit 0"
bash "$ROTATE" "--resume=$SID" 2>/dev/null
assert_eq "ARGV: [--resume=$SID] [--remote-control=Paper lead]" "$(launch_n 1)" "argv" && ok

begin "the picker, --continue and a resume by title are not named"
world; register default 5
transcript "$SID" "$RC_ROW" "$(title_row "Paper lead")"
scenario "exit 0" "exit 0" "exit 0"
bash "$ROTATE" --resume 2>/dev/null
bash "$ROTATE" -c 2>/dev/null
bash "$ROTATE" -r "Paper lead" 2>/dev/null
assert_eq "ARGV: [--resume]" "$(launch_n 1)" "picker" &&
assert_eq "ARGV: [-c]" "$(launch_n 2)" "continue" &&
assert_eq "ARGV: [-r] [Paper lead]" "$(launch_n 3)" "by title" && ok

begin "no registry: a clear message and exit 1"
world
out="$(bash "$ROTATE" 2>&1)"; status=$?
assert_eq 1 "$status" "exit status" && assert_contains "$out" "quota-accounts add" && ok

begin "the shim finds the plugin folder through the pointer file and runs the launcher"
world; register default 5
printf '%s\n' "$REPO" >"$BASE/plugin-root"
node --disable-warning=ExperimentalWarning -e "import('$REPO/hooks/policy.ts').then(m => process.stdout.write(m.shimScript('claude-rotate')))" >"$FAKE/cr"
chmod +x "$FAKE/cr"
out="$("$FAKE/cr" --help 2>&1)"; status=$?
assert_eq 0 "$status" "exit status" && assert_contains "$out" "claude-rotate: run Claude Code" && ok

begin "the shim says what to do when no folder is known"
world
node --disable-warning=ExperimentalWarning -e "import('$REPO/hooks/policy.ts').then(m => process.stdout.write(m.shimScript('claude-rotate')))" >"$FAKE/cr"
chmod +x "$FAKE/cr"
out="$("$FAKE/cr" --help 2>&1)"; status=$?
assert_eq 1 "$status" "exit status" && assert_contains "$out" "cannot find the plugin folder" && ok

finish
