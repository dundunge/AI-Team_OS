#!/bin/sh
# Fake `codex` for the multi-account tests; see fake-codex.mjs.
exec "${FAKE_NODE:-node}" "$(dirname "$0")/fake-codex.mjs" "$@"
