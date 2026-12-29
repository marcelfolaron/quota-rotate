#!/usr/bin/env bash
# claude-rotate started by a program over stream-json (the Agent SDK): it runs claude, once, with the
# arguments, stdin, stdout, exit status and signals exactly the host's and claude's own. For a second
# claude after a hard limit see relay.test.sh.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
echo "sdk"

# What the Agent SDK passes first; the rest varies per session.
SDK=(--output-format stream-json --verbose --input-format stream-json)
SID=0b5c2a1e-1111-4222-8333-444455556666

# The fake of lib.sh, with what a host sees around it: it answers each line of stdin on stdout.
sdk_claude() {
  mv "$FAKE/claude" "$FAKE/claude-base"
  cat >"$FAKE/claude" <<'FAKE'
#!/usr/bin/env bash
case "$1" in -p) cat >"$FAKE_CLAUDE_DIR/probe-stdin" ;; esac
"$FAKE_CLAUDE_DIR/claude-base" "$@"; status=$?
case "$1" in auth | -p | mcp) exit "$status" ;; esac
echo "$$" >"$FAKE_CLAUDE_DIR/pid"
echo "SDK_PID=${QUOTA_ROTATE_SDK_PID-<unset>} PID=$$ RELAY=${QUOTA_ROTATE_RELAY_PID-<unset>} PARENT=$PPID" >>"$FAKE_CLAUDE_DIR/sdk.log"
if [ -n "${FAKE_HANG:-}" ]; then exec sleep 30; fi
while IFS= read -r line; do printf '{"echo":%s}\n' "$line"; done
exit "$status"
FAKE
  chmod +x "$FAKE/claude"
}
note() { # note <sid> <to> [at]
  mkdir -p "$BASE/sdk-next"
  printf '{"version":1,"from":"x","to":"%s","sessionId":"%s","cwd":"/w","reason":"rate_limit","at":"%s"}\n' \
    "$2" "$1" "${3:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}" >"$BASE/sdk-next/$1.json"
}

begin "a new thread: claude gets the host's arguments unchanged, once, and only its own output is on stdout"
world; register default 90; register work 40; sdk_claude
scenario "exit 0"
out="$(printf '{"n":1}\n{"n":2}\n' | bash "$ROTATE" "${SDK[@]}" --session-id "$SID" --permission-prompt-tool=stdio 2>/dev/null)"; status=$?
assert_eq 0 "$status" "exit status" &&
assert_eq 1 "$(launches)" "launches" &&
assert_eq "ARGV: [--output-format] [stream-json] [--verbose] [--input-format] [stream-json] [--session-id] [$SID] [--permission-prompt-tool=stdio]" "$(launch_n 1)" "argv" &&
assert_eq '{"echo":{"n":1}}'$'\n''{"echo":{"n":2}}' "$out" "stdout" &&
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=work QUOTA_ROTATE_HANDOFF=<unset>" && ok

begin "a resumed thread: the order stays, and no Remote Control name is added"
world; register default 90; register work 40; sdk_claude
mkdir -p "$HOME/.claude/projects/-w"
printf '%s\n' "{\"type\":\"bridge-session\",\"sessionId\":\"$SID\",\"bridgeSessionId\":\"c\"}" "{\"type\":\"custom-title\",\"customTitle\":\"T\",\"sessionId\":\"$SID\"}" >"$HOME/.claude/projects/-w/$SID.jsonl"
scenario "exit 0"
bash "$ROTATE" "${SDK[@]}" --resume "$SID" --model opus </dev/null >/dev/null 2>&1
assert_eq "ARGV: [--output-format] [stream-json] [--verbose] [--input-format] [stream-json] [--resume] [$SID] [--model] [opus]" "$(launch_n 1)" "argv" && ok

begin "the mod is told claude's own PID; the host's child is the relay, and claude its child"
world; register default 5; sdk_claude
bash "$ROTATE" "${SDK[@]}" </dev/null >/dev/null 2>&1 & launcher=$!
wait "$launcher"
own="$(cat "$FAKE/pid")"
assert_eq "SDK_PID=$own PID=$own RELAY=$launcher PARENT=$launcher" "$(cat "$FAKE/sdk.log")" && ok

begin "an error exit reaches the host, with no second launch"
world; register default 5; sdk_claude
scenario "exit 7"
bash "$ROTATE" "${SDK[@]}" </dev/null >/dev/null 2>&1; status=$?
assert_eq 7 "$status" "exit status" && assert_eq 1 "$(launches)" "launches" && ok

begin "a signal to the launcher's PID ends claude: none is left behind"
world; register default 5; sdk_claude
FAKE_HANG=1 bash "$ROTATE" "${SDK[@]}" </dev/null >/dev/null 2>&1 & launcher=$!
for _ in $(seq 100); do [ -s "$FAKE/pid" ] && break; sleep 0.1; done
kill -TERM "$launcher"; wait "$launcher" 2>/dev/null; status=$?
assert_eq 143 "$status" "exit status" &&
if kill -0 "$(cat "$FAKE/pid")" 2>/dev/null; then fail "claude still runs"; else ok; fi

begin "nothing before claude reads the host's stdin: a probe gets none of it"
world; register default 50; register spare; sdk_claude
out="$(printf '{"n":1}\n' | QUOTA_ROTATE_NO_PROBE=0 bash "$ROTATE" "${SDK[@]}" 2>/dev/null)"
assert_file "$FAKE/probe-stdin" &&
assert_eq "" "$(cat "$FAKE/probe-stdin")" "the probe's stdin" &&
assert_eq '{"echo":{"n":1}}' "$out" "stdout" && ok

begin "the account the mod noted comes first for that session, also when another looks emptier"
world; register default 10; register work 40; sdk_claude
note "$SID" work
bash "$ROTATE" "${SDK[@]}" --resume "$SID" </dev/null >/dev/null 2>&1
bash "$ROTATE" "${SDK[@]}" "--resume=$SID" </dev/null >/dev/null 2>&1
bash "$ROTATE" "${SDK[@]}" --resume other </dev/null >/dev/null 2>&1
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=work" &&
assert_contains "$(env_n 2)" "QUOTA_ROTATE_ACCOUNT=work" &&
assert_contains "$(env_n 3)" "QUOTA_ROTATE_ACCOUNT=default" && ok

begin "a note that is old, broken or names a full account does not count"
world; register default 10; register work 97; register spare 40; sdk_claude
note s-full work; note s-old spare 2020-01-01T00:00:00Z; mkdir -p "$BASE/sdk-next"; echo '{' >"$BASE/sdk-next/s-broken.json"
for s in s-full s-old s-broken; do bash "$ROTATE" "${SDK[@]}" --resume "$s" </dev/null >/dev/null 2>&1; done
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=default" &&
assert_contains "$(env_n 2)" "QUOTA_ROTATE_ACCOUNT=default" &&
assert_contains "$(env_n 3)" "QUOTA_ROTATE_ACCOUNT=default" && ok

begin "a session's decision log is kept a week, then deleted at a launch"
world; register default 5; sdk_claude
mkdir -p "$BASE/sdk-log"; echo '{}' >"$BASE/sdk-log/s-new.jsonl"; echo '{}' >"$BASE/sdk-log/s-old.jsonl"
touch -t 202001010000 "$BASE/sdk-log/s-old.jsonl"
bash "$ROTATE" "${SDK[@]}" </dev/null >/dev/null 2>&1
assert_file "$BASE/sdk-log/s-new.jsonl" && assert_no_file "$BASE/sdk-log/s-old.jsonl" && ok

begin "--account, and a run that only prints stream-json: launched the same way, never ended by the mod"
world; register default 5; register work 40; sdk_claude
bash "$ROTATE" --account work "${SDK[@]}" </dev/null >/dev/null 2>&1
bash "$ROTATE" --verbose --output-format=stream-json hello </dev/null >/dev/null 2>&1
assert_contains "$(env_n 1)" "QUOTA_ROTATE_ACCOUNT=work" &&
assert_eq "ARGV: [--verbose] [--output-format=stream-json] [hello]" "$(launch_n 2)" "argv" &&
assert_eq 2 "$(grep -c 'SDK_PID=<unset>' "$FAKE/sdk.log")" "launches without the PID" && ok

begin "stream-json in a value or after -- is not an SDK host"
world; register default 5
scenario "exit 0" "exit 0"
bash "$ROTATE" --append-system-prompt stream-json 2>/dev/null
bash "$ROTATE" -- --input-format stream-json 2>/dev/null
assert_contains "$(env_n 1)" "QUOTA_ROTATE_HANDOFF=$BASE/handoff." &&
assert_contains "$(env_n 2)" "QUOTA_ROTATE_HANDOFF=$BASE/handoff." && ok

finish
