#!/usr/bin/env bash
# Run pi-micro's tests against the installed pi. Needs Node >= 22.18 (native TS type stripping).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PI_PKG="$(dirname "$(dirname "$(readlink -f "$(command -v pi)")")")"
NODE="$(bash "$ROOT/scripts/node22.sh")"

# Resolve the pi packages the extension imports (dev only; pi itself aliases them at runtime).
mkdir -p "$ROOT/node_modules/@mariozechner"
ln -sfn "$PI_PKG" "$ROOT/node_modules/@mariozechner/pi-coding-agent"
ln -sfn "$PI_PKG/node_modules/@mariozechner/pi-ai" "$ROOT/node_modules/@mariozechner/pi-ai"

cd "$ROOT"
if [ $# -eq 0 ]; then set -- tests/*.test.ts; fi
exec "$NODE" --no-warnings --test "$@"
