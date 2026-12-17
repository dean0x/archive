#!/usr/bin/env bash
# One bounded run of the real model call checks. It makes model calls, so a person starts it by hand.
#   Set A: the probe file with the real `claude` command and the model below (8 cases + 1 review run = 9 calls).
# Total: 9 model calls. No loop, no retry. It writes only in the repo and in a new scratch folder under $TMPDIR.
# The report keeps the model text of each reply and the first parse step that the text fails.
set -euo pipefail

MODEL='claude-haiku-5-5'

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../../.." && pwd)"
cd "$repo"
test -f vitest.probe.config.ts || { echo "not the repo root: $repo" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq is missing" >&2; exit 2; }
command -v claude >/dev/null || { echo "claude is missing" >&2; exit 2; }
test -n "${TMPDIR:-}" || { echo "TMPDIR is not set" >&2; exit 2; }

scratch="$(mktemp -d "${TMPDIR%/}/curation-probe.XXXXXX")"
mkdir "$scratch/tmp"
report="$scratch/set-a-report.jsonl"
log_a="$scratch/set-a.log"

set +e
CURATION_REAL_CLAUDE=1 PROBE_MODEL="$MODEL" PROBE_REPORT="$report" TMPDIR="$scratch/tmp" \
  PATH="/opt/homebrew/bin:$PATH" ./node_modules/.bin/vitest run --config vitest.probe.config.ts > "$log_a" 2>&1
exit_a=$?
set -e

echo "Set A: vitest exit $exit_a"
if [ -s "$report" ]; then
  jq -r '"A \(.case) \(.run): \(if .run == "review" then (.outcome.status + " " + (.outcome.mode // "-")) else (if .pass then "PASS" else "FAIL" end) + " got " + .result + " want " + .expect end) | status \(.outcome.status) \(.outcome.reason) | step \(.envelope.step // "-") | reply \(.envelope.replyChars // "-") chars | out \(.envelope.usage.output_tokens // "-")"' "$report"
else
  echo "A: no report lines"
fi
echo "Scratch folder: $scratch"
echo "Set A log: $log_a"
echo "Set A report (with the reply text): $report"
