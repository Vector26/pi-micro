/**
 * Tool arguments a small model glued together. Seen live (329 read calls in 17 of 61 benchmark runs, Gemma 4):
 * `{"limit=100,offset": 1570, "path": "x.py"}`. The read tool ignored the unknown key and returned the file from line 1
 * (the license header), so every edit after it failed to match and the model fell back to rewriting files with
 * scripts (iceberg-4096, 40 minutes). Repaired before validation: `limit=100,offset` -> limit 100, offset 1570.
 * A key the call also sets on its own is never overwritten.
 */
export function repairArgs(args: unknown): { args: unknown; repaired: string[] } {
	if (!args || typeof args !== "object" || Array.isArray(args)) return { args, repaired: [] };
	const src = args as Record<string, unknown>;
	const glued = Object.keys(src).filter((k) => /^[A-Za-z_]\w*\s*[=:]/.test(k) || /^[A-Za-z_]\w*\s*,\s*[A-Za-z_]/.test(k));
	if (!glued.length) return { args, repaired: [] };
	const out: Record<string, unknown> = Object.fromEntries(Object.entries(src).filter(([k]) => !glued.includes(k)));
	for (const key of glued) {
		const parts = key.split(/\s*,\s*/).filter(Boolean);
		parts.forEach((part, i) => {
			const m = /^([A-Za-z_]\w*)\s*[=:]\s*(.*)$/.exec(part);
			const [name, value] = m ? [m[1], m[2].replace(/^["']|["']$/g, "")] : i === parts.length - 1 ? [part, src[key]] : [undefined, undefined];
			if (name && /^[A-Za-z_]\w*$/.test(name) && !(name in out)) out[name] = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
		});
		// The glued key's own value belongs to its last part even when that part carried "=" (`offset=5,limit`: limit).
	}
	return { args: out, repaired: glued };
}
