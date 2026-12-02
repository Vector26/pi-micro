#!/usr/bin/env bash
# Print a Node >= 22.18 binary (native TypeScript type stripping): PI_MICRO_NODE, else the newest under ~/.nvm.
NODE="${PI_MICRO_NODE:-$(ls -d "$HOME"/.nvm/versions/node/v2[2-9]*/bin/node 2>/dev/null | sort -V | tail -1)}"
[ -x "$NODE" ] || { echo "Node >= 22.18 not found; set PI_MICRO_NODE" >&2; exit 1; }
echo "$NODE"
