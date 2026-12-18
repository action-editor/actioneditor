import { WORDS_PER_SECOND } from "./types";

export function wordCount(text: string): number {
	return text.trim().split(/\s+/).filter(Boolean).length;
}

export function estimateSpeechSeconds(text: string): number {
	return Math.max(0.4, wordCount(text) / WORDS_PER_SECOND);
}

/** Start times for each line when waiting on speech (word-rate). */
export function speechStarts(lines: string[]): {
	starts: number[];
	total: number;
} {
	const starts: number[] = [];
	let t = 0;
	for (const line of lines) {
		starts.push(t);
		t += estimateSpeechSeconds(line);
	}
	return { starts, total: t };
}
