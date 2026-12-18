/**
 * Best-effort text extraction from OLE streams (WordDocument / PowerPoint).
 * Lossy by design — enough to open legacy .doc/.ppt locally for editing.
 */

function decodeUtf16Le(bytes: Uint8Array): string {
	let s = "";
	for (let i = 0; i + 1 < bytes.length; i += 2) {
		const code = bytes[i]! | (bytes[i + 1]! << 8);
		if (code === 0) {
			s += "\n";
			continue;
		}
		if (code >= 32 && code < 0xfffe) s += String.fromCharCode(code);
	}
	return s;
}

function decodeAsciiRuns(bytes: Uint8Array): string {
	let s = "";
	let run = "";
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i]!;
		if (b >= 32 && b < 127) {
			run += String.fromCharCode(b);
		} else {
			if (run.length >= 4) s += `${run}\n`;
			run = "";
		}
	}
	if (run.length >= 4) s += `${run}\n`;
	return s;
}

/** Pull readable paragraphs from a binary OLE stream. */
export function extractTextFromOleStream(bytes: Uint8Array): string[] {
	const utf16 = decodeUtf16Le(bytes);
	const ascii = decodeAsciiRuns(bytes);
	const combined = `${utf16}\n${ascii}`;
	const parts = combined
		.split(/\n+/)
		.map((p) => p.replace(/\s+/g, " ").trim())
		.filter((p) => p.length > 1)
		// Drop obvious binary garbage
		.filter((p) => /[A-Za-z0-9]/.test(p) && p.length < 2000);

	// De-dupe while preserving order
	const seen = new Set<string>();
	const out: string[] = [];
	for (const p of parts) {
		const key = p.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(p);
	}
	return out;
}

export function findStream(
	names: string[],
	candidates: string[],
): string | null {
	const lower = names.map((n) => ({ raw: n, low: n.toLowerCase() }));
	for (const cand of candidates) {
		const hit = lower.find((n) => n.low === cand || n.low.endsWith(`/${cand}`));
		if (hit) return hit.raw;
	}
	for (const cand of candidates) {
		const hit = lower.find((n) => n.low.includes(cand));
		if (hit) return hit.raw;
	}
	return null;
}
