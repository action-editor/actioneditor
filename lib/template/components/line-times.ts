/**
 * Place each on-screen line at the spoken word that says it.
 *
 * Compose only has a word-rate guess. Once the voice exists, these times come
 * from that audio: Whisper's clock when it is available, otherwise each word's
 * share of the measured duration.
 */

export interface SpokenWord {
	text: string;
	start: number;
	end: number;
}

export function evenWords(text: string, start: number, duration: number): SpokenWord[] {
	const words = text.split(/\s+/).filter(Boolean);
	if (words.length === 0 || !(duration > 0)) return [];
	const each = duration / words.length;
	return words.map((word, i) => ({
		text: word,
		start: start + i * each,
		end: start + (i + 1) * each,
	}));
}

function token(value: string): string {
	return value
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.replace(/[^a-z0-9]/g, "");
}

/**
 * Timeline start of each line, found by walking the spoken words in order.
 * Null when that line is not in the speech, so an explain-mode bullet stays
 * where compose put it.
 */
export function lineStartsFromWords(
	lines: string[],
	words: SpokenWord[],
): Array<number | null> {
	let cursor = 0;
	return lines.map((line) => {
		const parts = line.trim().split(/\s+/).filter(Boolean);
		const want = token(parts[0] ?? "");
		let found = -1;
		if (want) {
			for (let i = cursor; i < words.length; i++) {
				if (token(words[i]?.text ?? "") === want) {
					found = i;
					break;
				}
			}
		}
		if (found < 0) return null;
		const start = words[found]?.start ?? null;
		cursor = Math.min(words.length, found + Math.max(1, parts.length));
		return start;
	});
}

export interface TimedTextClip {
	id?: string;
	startTime?: number;
	duration?: number;
	text?: string;
}

/**
 * Move line clips onto the words that say them, and keep every text clip in
 * the slide up until the slide's real end: longer when the voice ran past the
 * slide, shorter when it stopped early (windowEnd before previousEnd).
 */
export function placeLineClips<T extends TimedTextClip>(
	clips: T[],
	opts: {
		lines: string[];
		words: SpokenWord[];
		windowStart: number;
		windowEnd: number;
		previousEnd: number;
		/** Crossfade into the next slide: its clips start this long before previousEnd. */
		overlap?: number;
	},
): T[] {
	const starts = lineStartsFromWords(opts.lines, opts.words);
	const lineTokens = opts.lines.map((line) => token(line));
	const shift = opts.windowEnd - opts.previousEnd;
	const lead = Math.max(0, opts.overlap ?? 0);
	const nextFrom = opts.previousEnd - lead - 0.05;
	return clips.map((clip) => {
		const t0 = clip.startTime ?? 0;
		const inside = t0 >= opts.windowStart - 0.05 && t0 < nextFrom;
		if (!inside && t0 >= nextFrom) {
			return shift !== 0 ? { ...clip, startTime: Math.max(opts.windowStart, t0 + shift) } : clip;
		}
		if (!inside) return clip;
		const text = token(clip.text ?? "");
		const idx = text ? lineTokens.findIndex((line) => line === text) : -1;
		const start = idx >= 0 ? starts[idx] : null;
		if (start != null) {
			return {
				...clip,
				startTime: start,
				duration: Math.max(0.2, opts.windowEnd - start),
			};
		}
		const ownEnd = t0 + (clip.duration ?? 0);
		// A clip that reached the old end reaches the new one; a clip that ended
		// early keeps its own end unless the slide now ends before it.
		const reachedEnd = ownEnd >= opts.previousEnd - 0.05;
		const end = reachedEnd ? opts.windowEnd : Math.min(ownEnd, opts.windowEnd);
		return { ...clip, duration: Math.max(0.2, end - t0) };
	});
}
