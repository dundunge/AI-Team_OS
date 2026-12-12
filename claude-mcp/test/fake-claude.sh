#!/bin/sh
# Fake `claude` CLI for offline multi-account tests; see fake-claude.mjs.
exec "${FAKE_NODE:-node}" "$(dirname "$0")/fake-claude.mjs" "$@"
