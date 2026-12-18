/**
 * Ask the vision worker to describe timestamps or to run the ffmpeg scene
 * clock. Clip ideas calls this instead of stopping at an empty timeline.
 */

import type { SceneChange, VisionFrame } from "@/lib/vision/clip-fallback";
import { adoptPolledJobId } from "@/lib/job/poll";

export type TimelineWindow = {
	fromSec: number;
	toSec: number;
	everySec: number;
};

export type ClipTimelineResult = {
	durationSec: number | null;
	frames: VisionFrame[];
	sceneChanges: SceneChange[];
};

type InvokeResult = {
	status?: string;
	jobId?: string;
	result?: unknown;
	error?: string;
};

/**
 * The library file a timeline reads (media_understand `file`): what the job
 * captions is saved as that file's searchable moments, and a rerun resumes
 * from them.
 */
export type TimelineFile = {
	provider: string;
	fileId: string;
	/** HighLevel location id, when the caller has it. */
	sourceId?: string;
	/** The file's name, for a transcript row its scene lines create. */
	name?: string;
};

/** The file to send, or none: a Local file never leaves the browser. */
function timelineFile(file: TimelineFile | undefined): TimelineFile | undefined {
	const provider = String(file?.provider ?? "").trim();
	const fileId = String(file?.fileId ?? "").trim();
	if (!provider || !fileId || provider === "Local") return undefined;
	const sourceId = String(file?.sourceId ?? "").trim();
	const name = String(file?.name ?? "").trim();
	return { provider, fileId, ...(sourceId ? { sourceId } : {}), ...(name ? { name } : {}) };
}

export async function runClipTimeline(input: {
	videoUrl: string;
	times?: number[];
	windows?: TimelineWindow[];
	keepImages?: boolean;
	/** The library file the video is. Its moments are extra: a refused file check runs without it. */
	file?: TimelineFile;
	onProgress?: (message: string) => void;
	fetchImpl?: typeof fetch;
}): Promise<ClipTimelineResult> {
	const fetchFn = input.fetchImpl ?? fetch;
	const file = timelineFile(input.file);
	const start = (withFile: boolean) =>
		fetchFn("/api/mcp/invoke", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				tool: "media_understand",
				args: {
					videoUrl: input.videoUrl,
					clipTimeline: true,
					mode: "describe",
					times: input.times ?? [],
					windows: input.windows ?? [],
					keepImages: input.keepImages !== false,
					...(withFile && file ? { file } : {}),
				},
			}),
		});
	type StartedBody = { result?: InvokeResult; error?: string };
	let started = await start(true);
	let startedBody = (await started.json()) as StartedBody;
	// media_understand checks the caller may read `file` (404/403 when not).
	// The timeline is what was asked for, so it runs without the moments.
	if (!started.ok && file && (started.status === 403 || started.status === 404)) {
		started = await start(false);
		startedBody = (await started.json()) as StartedBody;
	}
	if (!started.ok) {
		throw new Error(
			startedBody.error || `Vision timeline failed (${started.status})`,
		);
	}
	const queued = startedBody.result ?? {};
	if (queued.status !== "running" || !queued.jobId) {
		return normalizeTimeline(queued.result ?? queued);
	}
	const deadline = Date.now() + 25 * 60_000;
	let pollId = queued.jobId;
	for (;;) {
		if (Date.now() > deadline) {
			throw new Error("Vision timeline timed out");
		}
		await new Promise((resolve) => setTimeout(resolve, 3000));
		const poll = await fetchFn(
			`/api/mcp/jobs/${encodeURIComponent(pollId)}`,
			{
				credentials: "include",
			},
		);
		if (!poll.ok) continue;
		const snap = (await poll.json()) as {
			done?: boolean;
			failed?: boolean;
			error?: string;
			message?: string;
			result?: unknown;
		};
		// The server may follow a retry and name the job it is reporting.
		pollId = adoptPolledJobId(pollId, snap);
		if (snap.message) input.onProgress?.(snap.message);
		if (snap.failed) {
			throw new Error(snap.error || "Vision timeline failed");
		}
		if (snap.done) return normalizeTimeline(snap.result);
	}
}

function normalizeTimeline(raw: unknown): ClipTimelineResult {
	const row =
		raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const durationSec =
		typeof row.durationSec === "number" && row.durationSec > 0
			? row.durationSec
			: null;
	const frames: VisionFrame[] = [];
	if (Array.isArray(row.frames)) {
		for (const item of row.frames) {
			if (!item || typeof item !== "object") continue;
			const frame = item as {
				t?: unknown;
				description?: unknown;
				imageUrl?: unknown;
			};
			const t = typeof frame.t === "number" ? frame.t : Number(frame.t);
			const description =
				typeof frame.description === "string" ? frame.description.trim() : "";
			if (!Number.isFinite(t) || t < 0 || !description) continue;
			const next: VisionFrame = { t, description };
			if (typeof frame.imageUrl === "string" && frame.imageUrl.trim()) {
				next.image_url = frame.imageUrl.trim();
			}
			frames.push(next);
		}
	}
	const sceneChanges: SceneChange[] = [];
	if (Array.isArray(row.sceneChanges)) {
		for (const item of row.sceneChanges) {
			if (!item || typeof item !== "object") continue;
			const change = item as { t?: unknown; score?: unknown };
			const t = typeof change.t === "number" ? change.t : Number(change.t);
			const score =
				typeof change.score === "number" ? change.score : Number(change.score);
			if (!Number.isFinite(t) || !Number.isFinite(score)) continue;
			sceneChanges.push({ t, score });
		}
	}
	return { durationSec, frames, sceneChanges };
}
