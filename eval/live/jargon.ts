// Reads a JSON list of texts on stdin; prints [{share, words}] per text, measured by pi-micro's own meter.
import { jargonShare, jargonWords } from "../../extensions/lib/plain.ts";
let raw = "";
process.stdin.on("data", (c) => (raw += c)).on("end", () => {
	const texts = JSON.parse(raw) as string[];
	console.log(JSON.stringify(texts.map((t) => ({ share: jargonShare(t), words: jargonWords(t) }))));
});
