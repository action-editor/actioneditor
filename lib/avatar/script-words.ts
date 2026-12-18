/** Same rate as clip-segment-detection-llm: ~2.5 words per second of unique motion. */
export const SCRIPT_WORDS_PER_SEC = 2.5;
export const WAN_MOTION_SEC = 5;

export function maxScriptWords(durationSec: number, wordsPerSec = SCRIPT_WORDS_PER_SEC): number {
	const sec = Number.isFinite(durationSec) ? Math.max(0, durationSec) : 0;
	return Math.floor(sec * wordsPerSec);
}

export function countScriptWords(script: string | null | undefined): number {
	if (!script) return 0;
	return script
		.trim()
		.split(/\s+/)
		.filter(Boolean).length;
}

/** One Wan hop holds this many words (~5s). */
export const WORDS_PER_SCENE = maxScriptWords(WAN_MOTION_SEC);

/**
 * Split a line so each piece fits one 5s hop. Prefers a sentence end
 * inside the window; otherwise cuts on the word cap.
 */
export function splitScriptForScenes(
	script: string | null | undefined,
	maxWords = WORDS_PER_SCENE,
): string[] {
	const words = typeof script === "string"
		? script.trim().split(/\s+/).filter(Boolean)
		: [];
	if (words.length === 0) return [];
	const cap = Math.max(1, Math.floor(maxWords));
	if (words.length <= cap) return [words.join(" ")];
	const chunks: string[] = [];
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

export function assertScriptWordCap(
	script: string | null | undefined,
	durationSec: number,
): void {
	const max = maxScriptWords(durationSec);
	const n = countScriptWords(script);
	if (n > max) {
		throw new Error(`Script is ${n} words; max is ${max} for ${durationSec}s (~${SCRIPT_WORDS_PER_SEC} words/sec)`);
	}
}
