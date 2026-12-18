/** Same wording on the queue for a cloud machine and for the open browser tab. */
export function transcribeStatusMessage(
	place: "Cloud" | "Local Browser",
	done: number,
	total: number,
): string {
	if (!(total > 0)) return `${place} · Transcribing`;
	const showing = Math.min(total, Math.max(1, done + (done < total ? 1 : 0)));
	return `${place} · Chunk ${showing} of ${total}`;
}
