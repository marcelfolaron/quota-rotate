#!/usr/bin/env bash
# relay.mjs, through claude-rotate as a host starts it, with a claude that plays the mod's part too:
# it tells the relay to hold, notes the next account and ends with SIGTERM's status.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
echo "relay"

SDK=(--output-format stream-json --verbose --input-format stream-json)
SID=0b5c2a1e-1111-4222-8333-444455556666
INIT='{"type":"control_request","request_id":"i1","request":{"subtype":"initialize","sdkMcpServers":["cochat"]}}'

# Answers each line on stdout with its account. Orders come as a user line: `end <reason>` is the mod's
# end, `hold` and `release` its signals, `quit <n>` an exit of its own, `die` a SIGTERM nobody announced.
relay_claude() {
  mv "$FAKE/claude" "$FAKE/claude-base"
  cat >"$FAKE/claude" <<'FAKE'
#!/usr/bin/env bash
"$FAKE_CLAUDE_DIR/claude-base" "$@"; status=$?
case "$1" in auth | -p | mcp) exit "$status" ;; esac
me="$QUOTA_ROTATE_ACCOUNT"
echo "$$" >"$FAKE_CLAUDE_DIR/pid"; echo "$$" >>"$FAKE_CLAUDE_DIR/pids"
echo "$me SDK=$([ "$QUOTA_ROTATE_SDK_PID" = "$$" ] && echo own) RELAY=$([ "$QUOTA_ROTATE_RELAY_PID" = "$PPID" ] && echo parent) CONTINUE=${QUOTA_ROTATE_CONTINUE-} TRIED=${QUOTA_ROTATE_TRIED-} PROMPT=${QUOTA_ROTATE_CONTINUE_PROMPT:+yes}" >>"$FAKE_CLAUDE_DIR/relay.log"
note() {
  mkdir -p "$BASE/sdk-next"
  printf '{"version":1,"from":"%s","to":"work","sessionId":"%s","cwd":"/w","reason":"%s","at":"%s","tried":["%s"]}\n' "$me" "$SID" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$me" >"$BASE/sdk-next/$SID.json"
}
while IFS= read -r line; do
  printf '{"%s":%s}\n' "$me" "$line"
  case "$line" in
    *'"end '*) reason="${line#*\"end }"; reason="${reason%%\"*}"
      kill -USR1 "$PPID"; note "$reason"; sleep "${FAKE_END_S:-0.2}"; exit 143 ;;
    *'"hold"'*) kill -USR1 "$PPID"; sleep 0.6; kill -USR2 "$PPID" ;;
    *'"quit '*) code="${line#*\"quit }"; exit "${code%%\"*}" ;;
    *'"die"'*) note rate_limit; exit 143 ;;
  esac
done
FAKE
  chmod +x "$FAKE/claude"
  export SID
}
user() { printf '{"type":"user","message":"%s"}\n' "$1"; }
two_accounts() { world; register default 5; register work 40; relay_claude; }
relay_n() { sed -n "$1p" "$FAKE/relay.log"; }
relay_ran() { [ "$(wc -l <"$FAKE/relay.log" 2>/dev/null || echo 0)" -ge "$1" ]; }
# Waits for what has to happen first, not for a time: a busy machine starts claude late.
until_true() { local _; for _ in $(seq 100); do "$@" && return; sleep 0.1; done; }

begin "after a hard limit claude runs again under the noted account, on the same pipes, and knows the host"
two_accounts
out="$( { echo "$INIT"; user "end rate_limit"; sleep 3; user hello; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" --model opus 2>/dev/null)"; status=$?
assert_eq 0 "$status" "exit status" &&
assert_eq 2 "$(launches)" "launches" &&
assert_eq "ARGV: [--output-format] [stream-json] [--verbose] [--input-format] [stream-json] [--session-id] [$SID] [--model] [opus]" "$(launch_n 1)" "first argv" &&
assert_eq "ARGV: [--resume] [$SID] [--output-format] [stream-json] [--verbose] [--input-format] [stream-json] [--model] [opus]" "$(launch_n 2)" "second argv" &&
assert_eq "default SDK=own RELAY=parent CONTINUE= TRIED= PROMPT=" "$(relay_n 1)" "first environment" &&
assert_contains "$(relay_n 2)" "work SDK=own RELAY=parent CONTINUE=20" "second environment" &&
assert_contains "$(relay_n 2)" "TRIED=default PROMPT=yes" "second environment" &&
assert_eq "{\"default\":$INIT}"$'\n'"{\"default\":$(user "end rate_limit")}"$'\n'"{\"work\":$INIT}"$'\n'"{\"work\":$(user hello)}" "$out" "stdout" && ok

begin "a plugin folder that is reached through a link works the same"
two_accounts
ln -s "$(cd "$(dirname "$ROTATE")/.." && pwd -P)" "$FAKE/linked"
out="$( { echo "$INIT"; user hello; } | bash "$FAKE/linked/scripts/claude-rotate" "${SDK[@]}" --session-id "$SID" 2>/dev/null)"
assert_eq "{\"default\":$INIT}"$'\n'"{\"default\":$(user hello)}" "$out" "stdout" &&
assert_eq "default SDK=own RELAY=parent CONTINUE= TRIED= PROMPT=" "$(relay_n 1)" "environment" && ok

begin "a prompt sent while claude ends is not lost, and goes before the continue"
two_accounts
out="$( { echo "$INIT"; user "end rate_limit"; until_true test -s "$BASE/sdk-next/$SID.json"; sleep 0.3; user late; until_true relay_ran 2; sleep 0.5; } | FAKE_END_S=2 bash "$ROTATE" "${SDK[@]}" --session-id "$SID" 2>/dev/null)"
assert_contains "$out" "{\"work\":$(user late)}" "stdout" &&
assert_not_contains "$out" "{\"default\":$(user late)}" "stdout" &&
assert_contains "$(relay_n 2)" "CONTINUE= " "the continue" && ok

begin "a stop sent while claude ends: nothing goes on by itself"
two_accounts
{ echo "$INIT"; user "end rate_limit"; sleep 1.6; printf '{"type":"control_request","request_id":"x","request":{"subtype":"interrupt"}}\n'; sleep 2; } | FAKE_END_S=2 bash "$ROTATE" "${SDK[@]}" --session-id "$SID" >/dev/null 2>&1
assert_contains "$(relay_n 2)" "CONTINUE= " "the continue" && ok

begin "at the threshold the exit is the host's to see; with a prompt waiting, claude runs again without a continue"
two_accounts
{ echo "$INIT"; user "end threshold"; sleep 2; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" >/dev/null 2>&1; status=$?
assert_eq "143 1" "$status $(launches)" "exit status and launches"; first=$?
two_accounts
out="$( { echo "$INIT"; user "end threshold"; sleep 1.6; user late; sleep 2; } | FAKE_END_S=2 bash "$ROTATE" "${SDK[@]}" --session-id "$SID" 2>/dev/null)"
[ "$first" -eq 0 ] && assert_contains "$out" "{\"work\":$(user late)}" "stdout" && assert_contains "$(relay_n 2)" "CONTINUE= " "the continue" && ok

begin "lines held back for an end that does not come are passed on, once and in order"
two_accounts
out="$( { user hold; sleep 0.3; user a; user b; sleep 1; user c; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" 2>/dev/null)"
assert_eq 1 "$(launches)" "launches" &&
assert_eq "$(for w in hold a b c; do echo "{\"default\":$(user "$w")}"; done)" "$out" "stdout" && ok

begin "the settings the host changed are told again: the last of each"
two_accounts
mode() { printf '{"type":"control_request","request_id":"%s","request":{"subtype":"set_permission_mode","mode":"%s"}}\n' "$1" "$2"; }
flag() { printf '{"type":"control_request","request_id":"%s","request":{"subtype":"apply_flag_settings","settings":{"%s":"%s"}}}\n' "$1" "$2" "$3"; }
out="$( { echo "$INIT"; mode m1 plan; flag f1 effortLevel low; flag f2 hooks x; mode m2 default; flag f3 effortLevel high
  printf '{"type":"control_request","request_id":"s1","request":{"subtype":"interrupt"}}\n'; user "end rate_limit"; sleep 3; } | bash "$ROTATE" "${SDK[@]}" --resume "$SID" 2>/dev/null)"
assert_eq "$(echo "$INIT"; flag f2 hooks x; mode m2 default; flag f3 effortLevel high)" "$(printf '%s\n' "$out" | sed -n 's/^{"work":\(.*\)}$/\1/p')" "what the second claude heard" && ok

begin "every other exit is the host's: a status of its own, and a SIGTERM that no mod announced"
two_accounts
{ user "quit 7"; sleep 1; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" >/dev/null 2>&1; one=$?
{ user die; sleep 1; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" >/dev/null 2>&1; two=$?
assert_eq "7 143 2" "$one $two $(launches)" "both statuses, and the launches" && ok

begin "an id the arguments do not name, or a fork without one: the exit is the host's"
two_accounts
{ user "end rate_limit"; sleep 1; } | bash "$ROTATE" "${SDK[@]}" >/dev/null 2>&1; one=$?
{ user "end rate_limit"; sleep 1; } | bash "$ROTATE" "${SDK[@]}" --resume "$SID" --fork-session >/dev/null 2>&1; two=$?
assert_eq "143 143 2" "$one $two $(launches)" "both statuses, and the launches" && ok

begin "a second launch that fails reaches the host as an exit"
two_accounts
{ echo "$INIT"; sleep 1.5; rm -rf "$BASE/work"; user "end rate_limit"; sleep 3; } | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" >/dev/null 2>"$FAKE/err"; status=$?
assert_eq 1 "$status" "exit status" && assert_contains "$(cat "$FAKE/err")" "work has no config dir" "stderr" && ok

begin "the relay killed outright leaves no claude behind"
two_accounts
mkfifo "$FAKE/in"
bash "$ROTATE" "${SDK[@]}" --session-id "$SID" <"$FAKE/in" >/dev/null 2>&1 & relay=$!
exec 8>"$FAKE/in"; echo "$INIT" >&8
for _ in $(seq 60); do [ -s "$FAKE/pid" ] && break; sleep 0.1; done
kill -KILL "$relay"; wait "$relay" 2>/dev/null
for _ in $(seq 30); do kill -0 "$(cat "$FAKE/pid")" 2>/dev/null || break; sleep 0.1; done
exec 8>&-
if kill -0 "$(cat "$FAKE/pid")" 2>/dev/null; then fail "claude still runs"; else ok; fi

begin "a line of a megabyte, and characters cut between two reads, arrive whole"
two_accounts
big="$(node -e 'process.stdout.write("ä€".repeat(300000))')"
printf '{"type":"user","message":"%s"}\n' "$big" >"$FAKE/big"
bash "$ROTATE" "${SDK[@]}" --session-id "$SID" <"$FAKE/big" 2>/dev/null | sed 's/^{"default"://; s/}$//' >"$FAKE/back"
cmp "$FAKE/big" "$FAKE/back" && ok || fail "the line changed"

finish
