#!/usr/bin/env bash
# Print a Node >= 22.18 binary (native TypeScript type stripping), first match of: PI_MICRO_NODE, `node` on
# PATH, the newest under ~/.nvm. Needed by pi-micro-sandbox and the tests; pi-micro itself runs on pi's Node.
new_enough() {
	"$1" -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)' 2>/dev/null
}
for NODE in "${PI_MICRO_NODE:-}" "$(command -v node 2>/dev/null)" $(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -rV); do
	if [ -n "$NODE" ] && [ -x "$NODE" ] && new_enough "$NODE"; then
		echo "$NODE"
		exit 0
	fi
done
echo "Node >= 22.18 not found (pi-micro-sandbox and the tests need it): install it or set PI_MICRO_NODE" >&2
exit 1
