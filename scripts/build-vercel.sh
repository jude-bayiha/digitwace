#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
output="${1:-$PWD/.vercel/output}"
if [[ -e "$output" ]]; then
  echo "Choose a fresh Vercel output directory: $output" >&2
  exit 1
fi

pnpm build
node scripts/trace-vercel.cjs "$output"
