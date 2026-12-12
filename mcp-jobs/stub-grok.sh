#!/bin/zsh
# Fake grok CLI for job tests: reads the prompt file, sleeps STUB_SLEEP seconds (or the number after "sleep=" in the prompt), prints grok-style JSON.
pf=""; while [[ $# -gt 0 ]]; do [[ $1 == --prompt-file ]] && pf=$2; shift; done
p=$(cat "$pf"); s=${STUB_SLEEP:-3}; [[ $p =~ 'sleep=([0-9]+)' ]] && s=$match[1]
echo "stub started, will sleep $s s" >&2
sleep $s
print -r -- "{\"text\":\"stub done after $s s: ${p//\"/}\",\"sessionId\":\"stub-session\",\"num_turns\":1}"
