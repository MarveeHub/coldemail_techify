#!/usr/bin/env bash
set -euo pipefail

skip_dependencies="${1:-}"

node_major() {
  node --version 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/'
}

node_action="already_available"
if ! command -v node >/dev/null 2>&1 || [ "$(node_major)" != "24" ]; then
  if ! command -v brew >/dev/null 2>&1; then
    printf '%s\n' '{"status":"action_required","message":"Node.js 24 LTS is required and Homebrew is unavailable. Install Node.js 24 LTS from https://nodejs.org, restart the coding app, and continue setup."}' >&2
    exit 1
  fi
  brew install node@24
  export PATH="$(brew --prefix node@24)/bin:$PATH"
  node_action="installed"
fi

if [ "$(node_major)" != "24" ] || ! command -v npm >/dev/null 2>&1; then
  printf '%s\n' '{"status":"action_required","message":"The coding session cannot use Node.js 24 and npm yet. Restart the coding app and continue setup."}' >&2
  exit 1
fi

dependencies="skipped"
if [ "$skip_dependencies" != "--skip-dependencies" ]; then
  npm ci --no-audit --no-fund
  dependencies="installed"
fi

printf '{"status":"ready","node":"%s","npm":"%s","nodeAction":"%s","dependencies":"%s"}\n' \
  "$(node --version)" "$(npm --version)" "$node_action" "$dependencies"
