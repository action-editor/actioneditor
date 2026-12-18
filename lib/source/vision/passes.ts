/**
 * lib/source/vision/passes.ts — where each vision pass over one file stands.
 *
 * An index is three jobs: faces, objects and text (source_index_vision),
 * sentence windows for look-alike search (source_index_segments) and scene
 * captions (source_index_moments), plus who is talking (source_index_speakers)
 * once a file has it. Any of them can fail or be skipped while the
 * others finish, so a file is indexed only when every one of them is done.
 *
 * Pure: safe in browser bundles.
 */

import type { VisionFileStatus, VisionPasses, VisionPassState } from "./types";

export const VISION_PASS_LABELS = {
	index: "Faces, objects and text",
	segments: "Look-alike search",
	captions: "Captions",
	speakers: "Who is talking",
} as const;

export type VisionPassKey = keyof typeof VISION_PASS_LABELS;

export const VISION_PASS_STATE_LABELS: Record<VisionPassState, string> = {
	none: "not run",
	running: "running",
	done: "done",
	failed: "failed",
	skipped: "skipped",
	interrupted: "interrupted",
};

export type VisionProgress = {
	/** none: nothing has run. partial: some of it is missing, so there is something to finish. */
	phase: "none" | "running" | "partial" | "done";
	rows: Array<{ key: VisionPassKey; label: string; state: VisionPassState }>;
	doneCount: number;
	/** Skipped captions stay skipped unless they are asked for again by force. */
	forceCaptions: boolean;
};

function indexState(status: VisionFileStatus["status"] | undefined): VisionPassState {
	return status === "running" || status === "done" || status === "failed" ? status : "none";
}

function segmentState(status: VisionFileStatus["segmentStatus"] | undefined): VisionPassState {
	if (status === "error") return "failed";
	return status === "running" || status === "done" ? status : "none";
}

/** The passes the server read, or what the two older fields say without them. */
export function visionPasses(
	status: Pick<VisionFileStatus, "status" | "segmentStatus" | "passes"> | null | undefined,
): VisionPasses {
	return status?.passes ?? { index: indexState(status?.status), segments: segmentState(status?.segmentStatus) };
}

export function visionProgress(passes: VisionPasses): VisionProgress {
	const keys: VisionPassKey[] = [
		"index",
		"segments",
		...(passes.captions ? (["captions"] as const) : []),
		...(passes.speakers ? (["speakers"] as const) : []),
	];
	const rows = keys.map((key) => ({
		key,
		label: VISION_PASS_LABELS[key],
		state: passes[key] ?? ("none" as VisionPassState),
	}));
	const doneCount = rows.filter((row) => row.state === "done").length;
	// A video with no speech skips the speakers pass for good: that is finished, not missing.
	const settled = rows.filter((row) => row.state === "done" || (row.key === "speakers" && row.state === "skipped")).length;
	const phase = rows.some((row) => row.state === "running")
		? "running"
		: settled === rows.length
			? "done"
			: rows.every((row) => row.state === "none")
				? "none"
				: "partial";
	return { phase, rows, doneCount, forceCaptions: passes.captions === "skipped" };
}
