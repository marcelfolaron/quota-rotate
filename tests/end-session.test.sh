#!/usr/bin/env bash
# The two scripts the mod runs in its own Claude Code process, against real processes: the one that
# lists the session's tool shells, and the one that ends the session. Their text is taken from
# hooks/policy.ts itself (Node reads the file), so this is what a session runs, on this system's
# `ps`, `sh` and `/proc` or `lsof`.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
echo "end-session"

script() { # script <the constant's name in hooks/policy.ts>
  (cd "$REPO" && node --experimental-strip-types --no-warnings \
    -e "import('./hooks/policy.ts').then(m => process.stdout.write(m[process.argv[1]]))" "$1")
}
LIST="$(script TOOL_SHELLS_SCRIPT)" || LIST=""
END="$(script END_SESSION_SCRIPT)" || END=""
if [ -z "$LIST" ] || [ -z "$END" ]; then
  begin "the scripts are read from hooks/policy.ts"
  fail "node could not read them"
  finish
  exit 1
fi

STAGES=()
PID=""
# A process that plays Claude Code: it starts the tool shells named in KINDS as its own children,
# as Claude Code does (the path of a shell snapshot in each one's arguments; a background command
# writes to a file, a watch to a pipe), runs SCRIPT as its child, notes what it printed and its
# exit code, and lives on. `other` is a child without the mark: an MCP server.
stage() { # stage <process name> <kinds> <script> [hold] ; sets DIR and PID
  local name="$1" n=0
  # Not under TMPDIR: the script takes any path with "claude" in it for Claude Code.
  DIR="$(mktemp -d /tmp/qr-end.XXXXXX)"
  STAGES+=("$DIR")
  mkdir -p "$DIR/shell-snapshots"
  cat >"$DIR/$name" <<'FAKE'
#!/usr/bin/env bash
dir="$(cd "$(dirname "$0")" && pwd)"
mark="$dir/shell-snapshots/snapshot-zsh-1.sh"
echo "$$" >"$dir/pid"
for kind in $KINDS; do
  case "$kind" in
    command) bash -c 'while :; do sleep 1; done' tool "$mark" >"$dir/task.output" 2>&1 & ;;
    watch) bash -c 'while :; do sleep 1; done' tool "$mark" 2>/dev/null | cat >/dev/null & ;;
    other) bash -c 'while :; do sleep 1; done' tool /no/mark >/dev/null 2>&1 & ;;
  esac
done
jobs -p >"$dir/kids"
sleep 0.3
sh -c "$SCRIPT" sh ${HOLD:+"$HOLD"} >"$dir/out" 2>"$dir/err"
echo "$?" >"$dir/status"
while :; do sleep 1; done
FAKE
  chmod +x "$DIR/$name"
  # The shell around it notes how it ended, and keeps "Terminated" out of the test's output.
  (
    PATH="${STAGE_PATH:+$STAGE_PATH:}$PATH" KINDS="$2" SCRIPT="$3" HOLD="${4:-}" "$DIR/$name"
    echo "$?" >"$DIR/ended"
  ) 2>/dev/null &
  while [ ! -e "$DIR/status" ] && [ ! -e "$DIR/ended" ] && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done
  PID="$(cat "$DIR/pid" 2>/dev/null)"
}
status() { cat "$DIR/status" 2>/dev/null || echo none; }
is_alive() { [ -n "$PID" ] && [ ! -e "$DIR/ended" ] && kill -0 "$PID" 2>/dev/null && echo yes || echo no; }
# The exit status of the staged process once it ended: 143 is the script's SIGTERM.
ended_with() { cat "$DIR/ended" 2>/dev/null || echo alive; }
kinds() { awk '{ print $2 }' "$DIR/out" | sort | tr '\n' ' ' | sed 's/ $//'; }
clear_stages() {
  local dir pid
  for dir in ${STAGES[@]+"${STAGES[@]}"}; do
    for pid in $(cat "$dir/pid" "$dir/kids" 2>/dev/null); do kill "$pid" 2>/dev/null; done
    rm -rf "$dir"
  done
  wait 2>/dev/null
  STAGES=()
  PID=""
  return 0
}
trap clear_stages EXIT

begin "the list names a background command and a watch, each a child with the mark, and nothing else"
stage claude "command watch other" "$LIST"
first="$(sed -n 1p "$DIR/kids")"
assert_eq 0 "$(status)" "exit code" &&
assert_eq "command watch" "$(kinds)" "kinds" &&
assert_contains "$(cat "$DIR/out")" "$first command" "the command's own pid" &&
assert_eq yes "$(is_alive)" "the session lives" && ok
clear_stages

begin "with no tool shell the list is empty, and it is not 'unreadable'"
stage claude "other" "$LIST"
assert_eq 0 "$(status)" "exit code" && assert_eq "" "$(cat "$DIR/out")" "list" && ok
clear_stages

begin "at the threshold a background command holds the end back: no signal, exit code 4"
stage claude "command other" "$END" all
assert_eq 4 "$(status)" "exit code" &&
assert_eq "held 1" "$(cat "$DIR/out")" "what it printed" &&
assert_eq yes "$(is_alive)" "the session lives" && ok
clear_stages

begin "at a hard limit a command and a watch hold nothing: the session gets SIGTERM"
stage claude "command watch" "$END" none
assert_eq none "$(status)" "the script's parent ended before it noted a code" &&
assert_eq 143 "$(ended_with)" "the session's exit status" && ok
clear_stages

begin "at the threshold a watch holds the end back too"
stage claude "watch" "$END" all
assert_eq 4 "$(status)" "exit code" &&
assert_eq "held 1" "$(cat "$DIR/out")" "what it printed" &&
assert_eq yes "$(is_alive)" "the session lives" && ok
clear_stages

begin "with nothing running the session gets SIGTERM"
stage claude "other" "$END" all
assert_eq 143 "$(ended_with)" "the session's exit status" && ok
clear_stages

begin "a terminal session is ended as before: no hold given, no look at the tool shells"
stage claude "command" "$END"
assert_eq 143 "$(ended_with)" "the session's exit status" && ok
clear_stages

begin "a process list that cannot be read holds the end back"
# A `ps` that answers for one process and fails for the list of all.
BIN="$(mktemp -d /tmp/qr-end.XXXXXX)"; STAGES+=("$BIN")
printf '#!/bin/sh\ncase "$1" in -A) exit 1 ;; esac\nexec %s "$@"\n' "$(command -v ps)" >"$BIN/ps"
chmod +x "$BIN/ps"
STAGE_PATH="$BIN" stage claude "command" "$LIST"; listed="$(cat "$DIR/out")"
STAGE_PATH="$BIN" stage claude "" "$END" commands
assert_eq "0 unreadable" "$listed" "the list" &&
assert_eq 4 "$(status)" "exit code" &&
assert_eq "held 1" "$(cat "$DIR/out")" "what it printed" &&
assert_eq yes "$(is_alive)" "the session lives" && ok
clear_stages

begin "a parent that is not Claude Code is never signalled"
stage host "" "$END" commands
assert_eq 3 "$(status)" "exit code" &&
assert_contains "$(cat "$DIR/err")" "is not claude" "what it said" &&
assert_eq yes "$(is_alive)" "the host lives" && ok
clear_stages

finish
