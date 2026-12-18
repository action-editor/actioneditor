/**
 * One Wan hop is about 5 seconds, 12 words. Same cut as
 * lib/avatar/script-words.ts — a sentence end inside the window wins,
 * otherwise the cut is the word cap.
 */
export const WORDS_PER_SEGMENT = 12;
export const MAX_SEGMENTS = 12;

export function splitScriptForScenes(script, maxWords = WORDS_PER_SEGMENT) {
	const words = typeof script === "string" ? script.trim().split(/\s+/).filter(Boolean) : [];
	if (words.length === 0) return [];
	const cap = Math.max(1, Math.floor(maxWords));
	if (words.length <= cap) return [words.join(" ")];
	const chunks = [];
	let i = 0;
	while (i < words.length) {
		let end = Math.min(i + cap, words.length);
		if (end < words.length) {
			const minKeep = i + 1;
			for (let j = end; j > minKeep; j--) {
				if (/[.!?]$/.test(words[j - 1] ?? "")) {
					end = j;
					break;
				}
			}
		}
		chunks.push(words.slice(i, end).join(" "));
		i = end;
	}
	return chunks;
}

/** One still clip. Wan will not add frames past this. */
export const SEGMENT_MAX_SEC = 5;

/**
 * Seconds for one hop. A spoken line sets the length (~2.5 words a second).
 * With no line, the chosen length is used, still inside 1–5 seconds.
 */
export function segmentSeconds(text, fallbackSec = 4) {
	const words = String(text || "")
		.trim()
		.split(/\s+/)
		.filter(Boolean).length;
	const estimated = words ? words / 2.5 : Number(fallbackSec);
	const sec = Number.isFinite(estimated) && estimated > 0 ? estimated : 4;
	return Math.min(SEGMENT_MAX_SEC, Math.max(1, Math.round(sec * 10) / 10));
}

/**
 * Client segments win when they were sent. Otherwise a long script is split
 * and every later hop continues from the previous frame.
 * Returns [] when the line fits in one hop.
 */
export function parseScriptSegments(raw, fallbackText) {
	let list = null;
	if (typeof raw === "string" && raw.trim()) {
		try {
			list = JSON.parse(raw);
		} catch {
			throw new Error("The segments could not be read.");
		}
	} else if (Array.isArray(raw)) list = raw;
	const explicit = Array.isArray(list);
	let rows = explicit ? list : [];
	if (!rows.length) rows = splitScriptForScenes(fallbackText).map((text) => ({ text, start: "previous" }));
	const segments = [];
	for (const row of rows) {
		const text = String(row?.text || "").trim();
		// A sent list may include a motion-only segment. Auto-split never does.
		if (!text && !explicit) continue;
		const start = segments.length > 0 && row?.start === "image" ? "image" : "previous";
		segments.push({
			text,
			start,
			motion: String(row?.motion || "").trim(),
			durationSec: segmentSeconds(text, row?.durationSec),
			endOnNext: row?.endOnNext === true,
			imagePath: typeof row?.imagePath === "string" ? row.imagePath : "",
		});
	}
	if (segments.length > MAX_SEGMENTS) throw new Error("A script can be up to 12 segments.");
	return segments.length > 1 ? segments : [];
}
