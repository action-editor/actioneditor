/**
 * A caption moved to a new start: its end and its word timings move by the
 * same amount, and it never starts before zero. The one move behind a drag,
 * Alt+arrows and Move to time… (CaptionsLane, Timeline's clip mover).
 */
interface Timed {
	readonly startTime: number;
	readonly endTime: number;
}

export function captionMovedTo<W extends Timed>(
	caption: Timed & { readonly words?: readonly W[] },
	startTime: number,
): { startTime: number; endTime: number; words?: W[] } {
	const shift = Math.max(0, startTime) - caption.startTime;
	return {
		startTime: caption.startTime + shift,
		endTime: caption.endTime + shift,
		...(caption.words
			? { words: caption.words.map((w) => ({ ...w, startTime: w.startTime + shift, endTime: w.endTime + shift })) }
			: {}),
	};
}
