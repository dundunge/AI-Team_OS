#!/bin/zsh
# Usage: smoke-wait-loop.sh <server.mjs> <prefix> <start-args-json>
# Starts one job with a fresh server, then calls <prefix>_wait from a NEW server process each round
# (each round is a server restart) until the job finishes. Env (AI_JOBS_DIR, *_CLI_PATH...) passes through.
here=${0:A:h}
server=$1; p=$2; args=$3
id=$(node $here/call.mjs $server ${p}_start $args | grep -o "${p}-[0-9]*-[0-9]*-[0-9a-f]*" | head -1)
echo "$(date +%T) started $id"
for i in {1..60}; do
  out=$(node $here/call.mjs $server ${p}_wait "{\"job_id\":\"$id\"}")
  if print -r -- "$out" | grep -q "Not finished after waiting"; then
    echo "$(date +%T) round $i: $(print -r -- "$out" | grep -E '^(state|running for|output so far):' | tr '\n' ' ')"
  else
    echo "$(date +%T) round $i: finished"; print -r -- "$out"; exit 0
  fi
done
echo "gave up"; exit 1
