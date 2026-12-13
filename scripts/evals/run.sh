#!/usr/bin/env bash
# Run the paid evals for candidate models and record the scores in evals/results.tsv.
#
#   OPENROUTER_KEY=... scripts/evals/run.sh terra-6.1 luna-low [-- TEST_FILTER...]
#
# Each name is a setup in evals/models.tsv. The setups run in parallel, each
# scenario MIXINGPAL_EVAL_RUNS times (default 5), at MIXINGPAL_EVAL_EXPERIENCE
# (default new_to_live). A filter such as `real_set` runs only matching tests.
# Real sets: each evals/real-sets/NAME.json names a .als file, found in the
# local Live install or in evals/sets/ (not committed), and converted fresh.
# Every setup stops when the key's remaining credit falls below EVAL_FLOOR_USD
# (default 2). Raw reports stay in evals/runs/RUN/ (not committed).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
: "${OPENROUTER_KEY:?set OPENROUTER_KEY}"
setups=()
while [[ $# -gt 0 && "$1" != "--" ]]; do setups+=("$1"); shift; done
[[ "${1:-}" == "--" ]] && shift
filter=("$@")
[[ ${#setups[@]} -gt 0 ]] || { echo "name at least one setup from evals/models.tsv" >&2; exit 2; }

dirty="$(git -C "$root" diff --quiet HEAD -- src-tauri src evals || echo -dirty)"
run="$(date +%Y-%m-%d-%H%M)-$(git -C "$root" rev-parse --short HEAD)$dirty"
out="$root/evals/runs/$run"
mkdir -p "$out/sets"

# Convert each real set and render the context block the app would send.
for spec in "$root"/evals/real-sets/*.json; do
  name="$(basename "$spec" .json)"
  file="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["set"])' "$spec")"
  goal="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["goal"])' "$spec")"
  als="$(find /Applications/Ableton\ Live\ 12*.app/Contents/App-Resources "$root/evals/sets" -name "$file" -print -quit 2>/dev/null || true)"
  [[ -n "$als" ]] || { echo "$name: cannot find \"$file\" in the Live install or evals/sets/" >&2; exit 1; }
  python3 -I "$root/scripts/evals/als_to_fixture.py" "$als" "$goal" "$out/sets/$name-set.json"
done
(cd "$root" && npx esbuild scripts/evals/render-context.ts --bundle --platform=node --log-level=warning --outfile="$out/render-context.cjs")
node "$out/render-context.cjs" "$out"/sets/*-set.json

binary="$(cd "$root/src-tauri" && cargo test --features evals --test evals --no-run 2>&1 | sed -n 's/.*Executable tests\/evals.rs (\(.*\))/\1/p')"
binary="$root/src-tauri/$binary"
export MIXINGPAL_REAL_SETS="$out/sets"
# Free: the converted sets show their answer keys before any model is paid for.
"$binary" real_sets_show_their_answer_keys --exact --quiet

remaining() {
  curl -s -H "Authorization: Bearer $OPENROUTER_KEY" https://openrouter.ai/api/v1/key \
    | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["data"]["limit_remaining"])'
}
echo "run $run; key has \$$(remaining) left"

export MIXINGPAL_EVAL_BASE_URL=https://openrouter.ai/api/v1 MIXINGPAL_EVAL_KEY="$OPENROUTER_KEY"
export MIXINGPAL_JUDGE_MODEL="${MIXINGPAL_JUDGE_MODEL:-anthropic/claude-opus-5.5}"
export MIXINGPAL_EVAL_EXPERIENCE="${MIXINGPAL_EVAL_EXPERIENCE:-new_to_live}" MIXINGPAL_EVAL_MAX_TOKENS=12000
pids=()
for setup in "${setups[@]}"; do
  row="$(awk -F'\t' -v s="$setup" '$1 == s' "$root/evals/models.tsv")"
  [[ -n "$row" ]] || { echo "no setup $setup in evals/models.tsv" >&2; kill "${pids[@]}" 2>/dev/null; exit 2; }
  IFS=$'\t' read -r _ model providers effort <<< "$row"
  MIXINGPAL_EVAL_MODEL="$model" MIXINGPAL_EVAL_PROVIDERS="$providers" MIXINGPAL_EVAL_REASONING="$effort" \
    MIXINGPAL_EVAL_REPORT="$out/$setup.jsonl" "$binary" --test-threads=1 "${filter[@]}" > "$out/$setup.log" 2>&1 &
  pids+=($!)
done

running() { for pid in "${pids[@]}"; do kill -0 "$pid" 2>/dev/null && return 0; done; return 1; }
floor="${EVAL_FLOOR_USD:-2}"
while running; do
  sleep 30
  left="$(remaining)"
  if python3 -I -c 'import sys; sys.exit(float(sys.argv[1]) >= float(sys.argv[2]))' "$left" "$floor"; then
    echo "stopping: \$$left left, under the \$$floor floor" | tee -a "$out/stopped.txt"
    kill "${pids[@]}" 2>/dev/null || true
    break
  fi
done
wait || true
echo "key has \$$(remaining) left"
python3 -I "$root/scripts/evals/score.py" --record "$run" "$out"/*.jsonl
