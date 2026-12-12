#!/bin/sh
# Fake grok/agy/codex CLI for fault-injection tests; see fake-cli.mjs.
exec "${FAKE_NODE:-node}" "$(dirname "$0")/fake-cli.mjs" "$@"
