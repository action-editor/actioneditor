/**
 * Split text for Chatterbox generate calls (max_new_tokens: 256 ≈ 5–10s).
 * Prefer sentence boundaries; fall back to clause / hard length splits.
 */

const MAX_CHARS = 180;
const TARGET_CHARS = 140;

export function chunkTextForChatterbox(text: string): string[] {
	const cleaned = String(text || "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return [];

	const sentences = cleaned.match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [cleaned];
	const chunks: string[] = [];
	let buf = "";

	const flush = () => {
		const t = buf.trim();
		if (t) chunks.push(t);
		buf = "";
	};

	for (const raw of sentences) {
		const s = raw.trim();
		if (!s) continue;
		if (s.length > MAX_CHARS) {
			flush();
			for (const part of splitLong(s)) chunks.push(part);
			continue;
		}
		if (!buf) {
			buf = s;
			continue;
		}
		if (buf.length + 1 + s.length <= TARGET_CHARS) {
			buf = `${buf} ${s}`;
		} else {
			flush();
			buf = s;
		}
	}
	flush();
	return chunks;
}

function splitLong(s: string): string[] {
	const parts: string[] = [];
	const clauses = s.split(/(?<=[,;:])\s+/);
	let buf = "";
	for (const c of clauses) {
		if (!buf) {
			buf = c;
			continue;
		}
		if (buf.length + 1 + c.length <= MAX_CHARS) {
			buf = `${buf} ${c}`;
		} else {
			parts.push(...hardSplit(buf));
			buf = c;
		}
	}
	if (buf) parts.push(...hardSplit(buf));
	return parts;
}

function hardSplit(s: string): string[] {
	if (s.length <= MAX_CHARS) return [s];
	const out: string[] = [];
	let i = 0;
	while (i < s.length) {
		let end = Math.min(i + MAX_CHARS, s.length);
		if (end < s.length) {
			const space = s.lastIndexOf(" ", end);
			if (space > i + 40) end = space;
		}
		out.push(s.slice(i, end).trim());
		i = end;
	}
	return out.filter(Boolean);
}
