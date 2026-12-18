/**
 * Which lines of an edited Street Interview still match the ones that were
 * rendered, so a redo draws only the rest. Shared by the dialog and the
 * tests; nothing here touches the network.
 */

export type InterviewBeatLike = {
	id: string;
	who: string;
	text: string;
	translation?: string;
	motion?: string;
	start?: string;
	shot?: string;
	backgroundPrompt?: string;
	backgroundUrl?: string;
};

export type InterviewSetupLike = {
	left: { prompt: string; imageUrl: string; engine: string; voice: string; refAudioUrl: string };
	right: { prompt: string; imageUrl: string; engine: string; voice: string; refAudioUrl: string };
	backgroundPrompt: string;
	backgroundUrl: string;
	frame: string;
	opening: boolean;
	jcut: boolean;
};

/** What a line's clip depends on; the first line always starts on the plate. */
function renderedKey(beat: InterviewBeatLike, index: number) {
	return JSON.stringify([
		beat.who === "right" ? "right" : "left",
		String(beat.text ?? "").trim(),
		String(beat.translation ?? "").trim(),
		String(beat.motion ?? "").trim(),
		index === 0 ? "plate" : String(beat.start || "plate"),
		String(beat.shot ?? ""),
		String(beat.backgroundPrompt ?? "").trim(),
		String(beat.backgroundUrl ?? ""),
	]);
}

/**
 * {newIndex: priorIndex} for every current line that was rendered as it is
 * now: the same beat (by id) with the same words, motion, camera and start,
 * whose earlier line has clips, that is not marked for a redo, and that is
 * the first line only if it was the first line before (the opener pulls out
 * to the first two-shot). Everything else renders.
 */
export function interviewKeepMap(
	baseline: InterviewBeatLike[],
	current: InterviewBeatLike[],
	opts: { redo?: Iterable<string>; withClips?: Iterable<number> } = {},
): Record<number, number> {
	const redo = new Set(opts.redo ?? []);
	const withClips = opts.withClips ? new Set(opts.withClips) : null;
	const prior = new Map<string, { index: number; key: string }>();
	baseline.forEach((beat, index) => {
		if (beat?.id) prior.set(beat.id, { index, key: renderedKey(beat, index) });
	});
	const keep: Record<number, number> = {};
	current.forEach((beat, index) => {
		const was = beat?.id ? prior.get(beat.id) : undefined;
		if (!was || redo.has(beat.id)) return;
		if (withClips && !withClips.has(was.index)) return;
		if ((index === 0) !== (was.index === 0)) return;
		if (was.key !== renderedKey(beat, index)) return;
		keep[index] = was.index;
	});
	return keep;
}

/** True when the people, voices, place or frame differ, so kept clips would not match. */
export function interviewSetupChanged(a: InterviewSetupLike, b: InterviewSetupLike): boolean {
	const side = (s: InterviewSetupLike["left"]) =>
		JSON.stringify([s.prompt.trim(), s.imageUrl, s.engine, s.engine === "chatterbox" ? s.refAudioUrl : s.voice]);
	return (
		side(a.left) !== side(b.left) ||
		side(a.right) !== side(b.right) ||
		a.backgroundPrompt.trim() !== b.backgroundPrompt.trim() ||
		a.backgroundUrl !== b.backgroundUrl ||
		a.frame !== b.frame ||
		a.opening !== b.opening ||
		a.jcut !== b.jcut
	);
}
