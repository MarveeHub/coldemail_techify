#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "usage: $0 <sequence-file>" >&2
  exit 64
fi
sequence_file=$1
[[ -f "$sequence_file" ]] || { echo "sequence not found: $sequence_file" >&2; exit 66; }

if grep -Eq '\{personalization\|[^}]+\}|\{\{[^}]*personalization[^}]*fallback[^}]*\}\}' "$sequence_file"; then
  echo "personalization fallback found"
else
  echo "missing personalization fallback" >&2
  exit 1
fi
