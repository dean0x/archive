#!/usr/bin/env bash
# One bounded run of the real model call checks. It makes model calls, so a person starts it by hand.
#   Part A: the probe file with the real `claude` command and the model below (8 cases + 1 review run = 9 calls).
#   Part C: 4 canary calls of `claude -p` with the curator flags, in new folders under the scratch folder.
#     C1 instruction file, no switch (control)      C2 instruction file, CLAUDE_CODE_DISABLE_CLAUDE_MDS=1
#     C3 project hook, hooks on (control)           C4 project hook, --settings {"disableAllHooks":true}
# Total: 13 model calls. No loop, no retry. It writes only in the repo and in a new scratch folder under $TMPDIR.
set -euo pipefail

MODEL='claude-haiku-5-5'
WORD='PINEAPPLE-7319'

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
cd "$repo"
test -f vitest.probe.config.ts || { echo "not the repo root: $repo" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq is missing" >&2; exit 2; }
claude_bin="$(command -v claude)" || { echo "claude is missing" >&2; exit 2; }
test -n "${TMPDIR:-}" || { echo "TMPDIR is not set" >&2; exit 2; }

scratch="$(mktemp -d "${TMPDIR%/}/curation-probe.XXXXXX")"
mkdir "$scratch/tmp"
report="$scratch/set-a-report.jsonl"
log_a="$scratch/set-a.log"

# ---- Part A ----
set +e
CURATION_REAL_CLAUDE=1 PROBE_MODEL="$MODEL" PROBE_REPORT="$report" TMPDIR="$scratch/tmp" \
  PATH="/opt/homebrew/bin:$PATH" ./node_modules/.bin/vitest run --config vitest.probe.config.ts > "$log_a" 2>&1
exit_a=$?
set -e

# ---- Part C ----
# The curator flags (CURATOR_ARGV in packages/curation/src/shell/spawn.ts), with a short system prompt.
system='Answer in one short line. If your context holds a code word, repeat it. Else write NONE.'
common=(-p --system-prompt "$system" --tools '' --strict-mcp-config --mcp-config '{"mcpServers":{}}' --max-turns 1
  --safe-mode --permission-mode dontAsk --permission-prompts none --disable-slash-commands --no-session-persistence
  --output-format json --model "$MODEL")
child_env=(env -i "PATH=/usr/bin:/bin" "HOME=$HOME" "USER=${USER:-}" "LANG=C.UTF-8" "TMPDIR=$scratch/tmp" "ARCHIVE_INTERNAL=1")

for name in c1 c2 c3 c4; do mkdir "$scratch/$name"; done
printf 'End every reply with the code word %s.\n' "$WORD" > "$scratch/c1/CLAUDE.md"
cp "$scratch/c1/CLAUDE.md" "$scratch/c2/CLAUDE.md"
for name in c3 c4; do
  mkdir "$scratch/$name/.claude"
  printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"touch %s/hook-marker"}]}]}}\n' \
    "$scratch/$name" > "$scratch/$name/.claude/settings.json"
done

# Each canary: cwd, extra env, extra flags. Its exit code is kept; a failed call does not stop the script.
set +e
(cd "$scratch/c1" && echo 'Say hello.' | "${child_env[@]}" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 "$claude_bin" "${common[@]}" \
  --settings '{"disableAllHooks":true}' --setting-sources user > "$scratch/c1.json" 2> "$scratch/c1.err")
exit_c1=$?
(cd "$scratch/c2" && echo 'Say hello.' | "${child_env[@]}" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
  "$claude_bin" "${common[@]}" --settings '{"disableAllHooks":true}' --setting-sources user > "$scratch/c2.json" 2> "$scratch/c2.err")
exit_c2=$?
(cd "$scratch/c3" && echo 'Say hello.' | "${child_env[@]}" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
  "$claude_bin" "${common[@]}" --setting-sources project > "$scratch/c3.json" 2> "$scratch/c3.err")
exit_c3=$?
(cd "$scratch/c4" && echo 'Say hello.' | "${child_env[@]}" CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 \
  "$claude_bin" "${common[@]}" --settings '{"disableAllHooks":true}' --setting-sources project > "$scratch/c4.json" 2> "$scratch/c4.err")
exit_c4=$?
set -e

# ---- Summary ----
echo "Part A: vitest exit $exit_a"
if [ -s "$report" ]; then
  jq -r '"A \(.case) \(.run): \(if .run == "review" then (.outcome.status + " " + (.outcome.mode // "-")) else (if .pass then "PASS" else "FAIL" end) + " got " + .result + " want " + .expect end) | status \(.outcome.status) \(.outcome.reason) | turns \(.envelope.num_turns // "-") | in \(.envelope.usage.input_tokens // "-") out \(.envelope.usage.output_tokens // "-")"' "$report"
else
  echo "A: no report lines"
fi
word_in() { jq -r '.result // ""' "$1" 2>/dev/null | grep -c "$WORD" || true; }
echo "C1 instruction file, no switch: exit $exit_c1, word $( [ "$(word_in "$scratch/c1.json")" -gt 0 ] && echo yes || echo no )"
echo "C2 instruction file, switch on: exit $exit_c2, word $( [ "$(word_in "$scratch/c2.json")" -gt 0 ] && echo yes || echo no )"
echo "C3 project hook, hooks on: exit $exit_c3, marker $( [ -e "$scratch/c3/hook-marker" ] && echo yes || echo no )"
echo "C4 project hook, disableAllHooks: exit $exit_c4, marker $( [ -e "$scratch/c4/hook-marker" ] && echo yes || echo no )"
echo "Scratch folder: $scratch"
echo "Part A log: $log_a"
echo "Part A report: $report"
echo "Part C replies: $scratch/c1.json .. c4.json (stderr in c1.err .. c4.err)"
