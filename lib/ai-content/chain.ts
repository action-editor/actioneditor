/**
 * T2V / I2V hop wiring. Each hop is its own MP4. Expand starts from the
 * previous clip's last frame (or a custom still). Concat happens in the
 * editor after every hop is done — not in Comfy.
 */

import { WAN_MOTION_SEC } from "../avatar/script-words";

/**
 * Whether a still kept in this browser (`local://` in the media store, or a
 * `blob:` not yet kept) counts as a still. Only a guest's Storyline turns it on
 * (services/local-storylines.ts), in their page: its scenes never reach the
 * server, which reads only http stills and never turns this on.
 */
let browserStills = false;

export function acceptBrowserStills(on: boolean): void {
	browserStills = on;
}

export function isHttpStillUrl(url: string | null | undefined): url is string {
	if (typeof url !== "string") return false;
	const trimmed = url.trim();
	if (!/^https?:\/\//i.test(trimmed) && !(browserStills && /^(local|blob):/i.test(trimmed))) return false;
	return !/\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(trimmed);
}

export function sceneNeedsStill(opts: {
	image?: string | null;
	backend: "t2v" | "auto";
	continueFrom?: string;
}): boolean {
	if (opts.backend === "t2v") return false;
	if (
		typeof opts.continueFrom === "string" &&
		/^https?:\/\//i.test(opts.continueFrom.trim())
	) {
		return false;
	}
	return !opts.image;
}

export const END_ONLY_STILL_MESSAGE =
	"Add a start image, or clear the end image for text-to-video.";

export type HopMotionKind = "t2v" | "i2v" | "end-only";

/** I2V needs a start. End-only is invalid. Both empty is T2V. */
export function hopMotionKind(opts: {
	startUrl?: string | null;
	endUrl?: string | null;
}): HopMotionKind {
	const start = isHttpStillUrl(opts.startUrl);
	const end = isHttpStillUrl(opts.endUrl);
	if (!start && end) return "end-only";
	if (!start && !end) return "t2v";
	return "i2v";
}

export function hopMotionBlocker(kind: HopMotionKind): string | null {
	return kind === "end-only" ? END_ONLY_STILL_MESSAGE : null;
}

/**
 * Hop 2+ starts on the previous take's last frame unless the user picked a
 * start still or cleared the slot (new camera / text-to-video).
 */
export function sceneContinuesFromPrev(card: {
	sortOrder?: number;
	startFrameUrl?: string | null;
	clearedStart?: boolean;
	chainFromPrev?: boolean;
}): boolean {
	if ((card.sortOrder ?? 0) <= 0) return false;
	if (card.clearedStart) return false;
	if (card.chainFromPrev === false) return false;
	return !isHttpStillUrl(card.startFrameUrl);
}

/**
 * Start still to send on generate. `undefined` means "use the previous hop's
 * last frame when it lands" — do not send `""`, which is a clear.
 */
export function requestedStartForHop(
	card: {
		startFrameUrl?: string | null;
		clearedStart?: boolean;
		chainFromPrev?: boolean;
		sortOrder?: number;
	},
	inferred?: string | null,
): string | undefined {
	// Kept out of an `if (isHttpStillUrl(...))` narrowing: the predicate is
	// `url is string`, so a false result would drop `string` from the type even
	// though `""` — hop 0 with no still, i.e. text-to-video — lands here.
	const authored =
		typeof card.startFrameUrl === "string" ? card.startFrameUrl.trim() : undefined;
	const explicit = isHttpStillUrl(authored) ? authored : null;
	if (explicit) return explicit;
	if (card.clearedStart || card.chainFromPrev === false) return "";
	const neighbour = isHttpStillUrl(inferred) ? inferred.trim() : null;
	if (neighbour) return neighbour;
	if (sceneContinuesFromPrev(card)) return undefined;
	return authored;
}

/**
 * End-only is fine while a later hop is waiting on the previous last frame.
 * The generate request queues; dispatch fills the start when that hop finishes.
 */
export function hopDraftBlocker(opts: {
	startUrl?: string | null;
	endUrl?: string | null;
	continuesFromPrev?: boolean;
}): string | null {
	const kind = hopMotionKind({
		startUrl: opts.startUrl,
		endUrl: opts.endUrl,
	});
	if (kind === "end-only" && opts.continuesFromPrev) return null;
	return hopMotionBlocker(kind);
}

/** Unfinished hops through `throughSortOrder`, in play order. Already-running ones stay queued. */
export function scenesToQueue<
	T extends {
		sortOrder: number;
		motionPrompt?: string;
		outputUrl?: string | null;
		status?: string | null;
	},
>(scenes: T[], throughSortOrder: number): T[] {
	return [...scenes]
		.filter((s) => s.sortOrder <= throughSortOrder)
		.sort((a, b) => a.sortOrder - b.sortOrder)
		.filter((s) => Boolean(s.motionPrompt?.trim()))
		.filter((s) => {
			if (typeof s.outputUrl === "string" && s.outputUrl) return false;
			if (s.status === "pending" || s.status === "running") return false;
			return true;
		});
}

export function assertHopMotion(kind: HopMotionKind): void {
	const blocker = hopMotionBlocker(kind);
	if (blocker) throw new Error(blocker);
}

/**
 * First hop: a supplied start still is I2V. Avatar/object plan stills are only
 * a fallback. `plan.mode === "t2v"` must not drop a startFrameUrl — that is how
 * a scene start image was sent to Wan as text-to-video and ignored.
 * Collage keeps the composed startImageUrl ahead of the scene slot (which may
 * still hold a single preloaded avatar).
 */
export function resolveFirstHopStill(opts: {
	startFrameUrl?: string | null;
	startImageUrl?: string | null;
	planStill?: string | null;
	planMode?: "t2v" | "i2v" | "collage";
}): { image: string | null; backend: "t2v" | "i2v" } {
	const requested = requestedHopStill(opts.startFrameUrl, opts.startImageUrl);
	if (requested === "") return { image: null, backend: "t2v" };
	const startFrame = isHttpStillUrl(opts.startFrameUrl)
		? opts.startFrameUrl.trim()
		: null;
	const startImage = isHttpStillUrl(opts.startImageUrl)
		? opts.startImageUrl.trim()
		: null;
	const planStill = isHttpStillUrl(opts.planStill) ? opts.planStill.trim() : null;
	const image =
		opts.planMode === "collage"
			? startImage || planStill || startFrame
			: startFrame || startImage || planStill;
	return { image: image || null, backend: image ? "i2v" : "t2v" };
}

/**
 * `undefined` / all-omitted = infer. `""` = the user cleared the slot.
 * A http URL wins over a later empty string.
 */
export function requestedHopStill(
	...candidates: Array<string | null | undefined>
): string | null | undefined {
	let cleared = false;
	for (const c of candidates) {
		if (c == null) continue;
		if (typeof c !== "string") continue;
		if (c.trim() === "") {
			cleared = true;
			continue;
		}
		if (isHttpStillUrl(c)) return c.trim();
		cleared = true;
	}
	return cleared ? "" : undefined;
}

/**
 * A saved still slot is tri-state: `null` means "nothing authored, infer from a
 * neighbour", `""` means the user cleared it, a URL is an explicit choice.
 */
export function sceneStillSlot(
	url: string | null | undefined,
	cleared?: boolean,
): string | null {
	if (cleared) return "";
	const trimmed = typeof url === "string" ? url.trim() : "";
	return trimmed || null;
}

/** Read that tri-state back. `fallback` covers a save that is still in flight. */
export function stillSlotCleared(
	url: string | null | undefined,
	fallback = false,
): boolean {
	if (url === "") return true;
	if (typeof url === "string" && url.trim()) return false;
	return fallback;
}

/** Expand the clicked leftover hop, not only last+1 after a rematch. */
export function expandSegmentSortOrder(
	lastSortOrder: number,
	requested?: number | null,
	occupiedDoneSorts?: number[],
): number {
	if (
		typeof requested === "number" &&
		Number.isInteger(requested) &&
		requested >= 0
	) {
		if (occupiedDoneSorts && !occupiedDoneSorts.includes(requested)) {
			return requested;
		}
		if (requested > lastSortOrder) return requested;
	}
	return lastSortOrder + 1;
}

/** Hops immediately before / after this sort — start and end stills for a transition. */
export function hopNeighbors<T extends { sort_order: number }>(
	hops: T[],
	sortOrder: number,
): { previous: T | undefined; next: T | undefined } {
	const sorted = [...hops].sort((a, b) => a.sort_order - b.sort_order);
	let previous: T | undefined;
	let next: T | undefined;
	for (const hop of sorted) {
		if (hop.sort_order < sortOrder) previous = hop;
		if (hop.sort_order > sortOrder && !next) next = hop;
	}
	return { previous, next };
}

/** Previous last frame → this hop's start; next hop's start → this hop's end. */
export function neighborStillUrls(opts: {
	previous?: {
		lastFrameUrl?: string | null;
		startFrameUrl?: string | null;
	};
	next?: { startFrameUrl?: string | null };
}): { startFrameUrl: string; endFrameUrl: string } {
	const prevLast = opts.previous?.lastFrameUrl;
	const prevStart = opts.previous?.startFrameUrl;
	const start = isHttpStillUrl(prevLast)
		? prevLast.trim()
		: isHttpStillUrl(prevStart)
			? prevStart.trim()
			: "";
	const end = isHttpStillUrl(opts.next?.startFrameUrl)
		? opts.next.startFrameUrl.trim()
		: "";
	return { startFrameUrl: start, endFrameUrl: end };
}

/** Retry a hop that already has a take (including a failed one). */
export function hopGenerateOp(card: {
	outputUrl?: string | null;
	status?: string | null;
}): "regenerate" | "expand" {
	if (typeof card.outputUrl === "string" && card.outputUrl) return "regenerate";
	if (card.status === "failed" || card.status === "running") return "regenerate";
	return "expand";
}

/** Last finished hop → continueFrom video + optional last-frame still. */
export function expandHopSource(last: {
	output_url?: string | null;
	last_frame_url?: string | null;
}): { continueFrom?: string; image?: string } {
	const continueFrom =
		typeof last.output_url === "string" ? last.output_url.trim() : "";
	if (!continueFrom || !/^https?:\/\//i.test(continueFrom)) {
		throw new Error("Wait for the previous clip to finish before expanding");
	}
	const frame =
		typeof last.last_frame_url === "string" ? last.last_frame_url.trim() : "";
	// Same reasoning as resolveHopFrames: the stored still comes off the Wan
	// plate, the output URL is the composited take. Prefer the still and leave
	// continueFrom out so the worker does not re-derive a worse anchor from it.
	if (isHttpStillUrl(frame)) return { image: frame };
	return { continueFrom };
}

export function currentSegments<
	T extends { sort_order: number; version: number },
>(segments: T[]) {
	const latest = new Map<number, (typeof segments)[number]>();
	for (const s of segments) {
		const prev = latest.get(s.sort_order);
		if (!prev || s.version > prev.version) latest.set(s.sort_order, s);
	}
	return [...latest.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, s]) => s);
}

export type RunningGenerationJob = {
	jobId: string;
	sortOrder: number;
	sceneId?: string;
};

/**
 * Reattach a tab to the hop that is still rendering. `job_id` lives on the
 * segment (and on the hydrated storyline scene) so a reload of the same
 * storyline can poll the same mcp_jobs row.
 */
export function runningGenerationJob(
	rows: Array<{
		status?: string | null;
		jobId?: string | null;
		job_id?: string | null;
		sortOrder?: number;
		sort_order?: number;
		sceneId?: string | null;
		storyline_scene_id?: string | null;
	}>,
): RunningGenerationJob | null {
	let found: RunningGenerationJob | null = null;
	for (const row of rows) {
		if (row.status !== "running") continue;
		const jobId =
			(typeof row.jobId === "string" && row.jobId) ||
			(typeof row.job_id === "string" && row.job_id) ||
			"";
		if (!jobId) continue;
		const sortOrder =
			typeof row.sortOrder === "number"
				? row.sortOrder
				: typeof row.sort_order === "number"
					? row.sort_order
					: 0;
		const sceneId =
			(typeof row.sceneId === "string" && row.sceneId) ||
			(typeof row.storyline_scene_id === "string" && row.storyline_scene_id) ||
			undefined;
		if (!found || sortOrder >= found.sortOrder) {
			found = { jobId, sortOrder, ...(sceneId ? { sceneId } : {}) };
		}
	}
	return found;
}

export function latestDoneClip<
	T extends { output_url?: string | null; sort_order?: number },
>(segments: T[]): T | null {
	const done = segments.filter(
		(s) => typeof s.output_url === "string" && s.output_url,
	);
	if (done.length === 0) return null;
	return done.reduce((a, b) =>
		(a.sort_order ?? 0) >= (b.sort_order ?? 0) ? a : b,
	);
}

export type HopFrames = {
	continueFrom?: string;
	image?: string;
	endImage?: string;
	startFrameUrl: string | null;
	endFrameUrl: string | null;
};

/** Custom stills win; otherwise previous last frame / next hop start.
 * Empty string means the slot was cleared — do not infer a neighbor. */
export function resolveHopFrames(opts: {
	customStart?: string | null;
	customEnd?: string | null;
	previousOutputUrl?: string | null;
	previousLastFrame?: string | null;
	nextStartFrame?: string | null;
}): HopFrames {
	const startCleared = opts.customStart === "";
	const endCleared = opts.customEnd === "";
	const customStart = isHttpStillUrl(opts.customStart)
		? opts.customStart.trim()
		: null;
	const customEnd = isHttpStillUrl(opts.customEnd) ? opts.customEnd.trim() : null;
	const prevFrame = isHttpStillUrl(opts.previousLastFrame)
		? opts.previousLastFrame.trim()
		: null;
	const nextStart = isHttpStillUrl(opts.nextStartFrame)
		? opts.nextStartFrame.trim()
		: null;
	const image = startCleared
		? undefined
		: (customStart ?? prevFrame ?? undefined);
	// continueFrom is only a still source: the worker downloads that video and
	// pulls its last frame, overwriting whatever `image` it was given. That
	// video is the *composited* take, so chaining through it feeds the mouth
	// overlay into the next hop, and the artifacts compound over 5-6 hops.
	// The worker now derives last_frame_url from the Wan plate at the trim
	// point, so when a still is in hand it is strictly the better anchor and
	// continueFrom is redundant — pass it only as the fallback it is.
	const continueFrom =
		!startCleared &&
		!image &&
		typeof opts.previousOutputUrl === "string" &&
		/^https?:\/\//i.test(opts.previousOutputUrl.trim())
			? opts.previousOutputUrl.trim()
			: undefined;
	const endImage = endCleared
		? undefined
		: (customEnd ?? nextStart ?? undefined);
	return {
		continueFrom,
		image,
		endImage,
		startFrameUrl: startCleared ? "" : (image ?? null),
		endFrameUrl: endCleared ? "" : (endImage ?? null),
	};
}

/**
 * End still for a new take. `""` on the request or the live scene means the
 * user cleared the slot — do not fall back to the previous take's end frame
 * or the next hop's start.
 */
export function resolveRegenEndFrame(opts: {
	requested?: string | null;
	live?: string | null;
	stored?: string | null;
}): string | undefined {
	// `!= null` because "nothing to say" and "no slot" both mean fall through;
	// only a URL or `""` (cleared) is an answer.
	const fromRequest = requestedHopStill(opts.requested);
	if (fromRequest != null) return fromRequest;
	const fromLive = requestedHopStill(opts.live);
	if (fromLive != null) return fromLive;
	if (opts.stored === "") return "";
	const stored = isHttpStillUrl(opts.stored) ? opts.stored.trim() : null;
	return stored ?? undefined;
}

export type AssembleClip = {
	sortOrder: number;
	url: string;
	startSec: number;
	durationSec: number;
	startFrameUrl: string | null;
	endFrameUrl: string | null;
};

export function assembleBlockedReason(
	segments: Array<{ status?: string | null; output_url?: string | null }>,
): string | null {
	// Bytes are what Place needs. Wan writes `output_url` before the row flips
	// off `running`, and a one-scene storyline only has that one row — treating
	// "still running" as a hard stop made Place look dead after a single T2V.
	if (segments.some((s) => typeof s.output_url === "string" && s.output_url)) {
		return null;
	}
	if (segments.some((s) => s.status === "running")) {
		return "Wait for every hop to finish before placing them on the timeline";
	}
	return "No finished clips to assemble";
}

/** Sequential editor placements. Does not concat or touch Comfy. */
export function assembleTimelineClips(
	segments: Array<{
		sort_order?: number;
		output_url?: string | null;
		duration_sec?: number | null;
		start_frame_url?: string | null;
		end_frame_url?: string | null;
		status?: string | null;
	}>,
): AssembleClip[] {
	const done = segments
		.filter(
			(s) =>
				s.status !== "failed" &&
				typeof s.output_url === "string" &&
				s.output_url,
		)
		.sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));
	let t = 0;
	return done.map((s) => {
		const durationSec =
			typeof s.duration_sec === "number" && s.duration_sec > 0
				? s.duration_sec
				: WAN_MOTION_SEC;
		const row: AssembleClip = {
			sortOrder: s.sort_order ?? 0,
			url: s.output_url as string,
			startSec: t,
			durationSec,
			startFrameUrl: s.start_frame_url ?? null,
			endFrameUrl: s.end_frame_url ?? null,
		};
		t += durationSec;
		return row;
	});
}

/**
 * Merge a queued hop's snapshot with the scene as it stands now.
 *
 * A pending `avatar_generation_segments` row is written when the chain is
 * expanded. Editing scene 3 while scene 2 renders is the normal way to work, so
 * by the time scene 3 dispatches its snapshot can be minutes out of date — and
 * the stale copy is what used to reach ComfyUI.
 *
 * A live string wins even when empty, because "" is how a cleared field
 * outranks the take's own value; null/undefined mean the live row simply has
 * nothing to say, so the snapshot stands.
 */
export function resolveQueuedHopScene(
	segment: {
		motion_prompt?: string | null;
		start_frame_url?: string | null;
		lines?: unknown;
		duration_sec?: number | null;
	},
	live?: Record<string, unknown> | null,
): {
	motionPrompt: string;
	lines: unknown;
	durationSec: number | undefined;
	startFrameUrl: string | null | undefined;
} {
	const liveText = (key: string): string | undefined => {
		const raw = live?.[key];
		return typeof raw === "string" ? raw : undefined;
	};
	const liveDuration = Number(live?.duration_sec);
	return {
		motionPrompt: liveText("motion_prompt") ?? segment.motion_prompt ?? "",
		lines: live && live.lines !== undefined && live.lines !== null
			? live.lines
			: segment.lines,
		durationSec: Number.isFinite(liveDuration)
			? liveDuration
			: (segment.duration_sec ?? undefined),
		startFrameUrl: liveText("start_frame_url") ?? segment.start_frame_url,
	};
}

/**
 * Render tiers. `fast`/`full` are the original names for draft/standard and are
 * still accepted, so older callers and stored rows keep working.
 *
 * The tiers differ by steps, guidance, and post-processing — never resolution.
 * Generating above 832x480 is an explicit, repeated invariant here; the
 * sanctioned route to a bigger frame is the 2x Real-ESRGAN upscale.
 */
export type SceneQuality = "draft" | "standard" | "final" | "fast" | "full";

export function isFinalQuality(quality?: string | null): boolean {
	const q = String(quality ?? "").trim().toLowerCase();
	return q === "final" || q === "best" || q === "max";
}

/**
 * A stable per-take seed.
 *
 * Wan used a hardcoded 1234567, so regenerating a scene with unchanged inputs
 * returned a byte-identical clip and "regenerate" looked broken. Deriving from
 * segment plus version means a new take differs while a given take stays
 * reproducible — and reproducible without a round-trip, since the worker never
 * has to report back a seed it chose.
 *
 * Reproduction still needs the same steps, CFG, resolution, prompt, and model
 * build. fp8 weights with nondeterministic attention kernels mean two runs can
 * differ in the last bits, so this buys "the same take", not bit-exactness.
 */
export function sceneSeed(segmentId?: string | null, version?: number): number {
	const id = typeof segmentId === "string" ? segmentId.trim() : "";
	if (!id) return 0;
	const key = `${id}:${Number.isFinite(version) ? version : 1}`;
	// FNV-1a, kept inline so the worker and the app can agree on it.
	let hash = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		hash ^= key.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	// 0 means "pick a random one" downstream, so never return it.
	return hash === 0 ? 1 : hash;
}

/** Wan's own cap: 81 frames at 16fps. */
const MOTION_PROMPT_MAX = 240;

/**
 * Trim a motion prompt to something Wan can act on.
 *
 * Real jobs have sent 300+ character document blobs as motion prompts. T5
 * truncates them anyway, and the tail is where the identity-preserving suffix
 * lives, so an over-long prompt quietly drops the part that matters most. Cut on
 * a clause boundary rather than mid-word.
 */
export function clampMotionPrompt(raw?: string | null): string {
	const text = String(raw ?? "").replace(/\s+/g, " ").trim();
	if (text.length <= MOTION_PROMPT_MAX) return text;
	const head = text.slice(0, MOTION_PROMPT_MAX);
	const cut = Math.max(head.lastIndexOf(", "), head.lastIndexOf(". "));
	return (cut > MOTION_PROMPT_MAX * 0.6 ? head.slice(0, cut) : head).trim();
}

/**
 * Markdown out of narration before it reaches TTS.
 *
 * Scripts arrive from the agent as markdown, and lines like `- **Earned:**` were
 * being read aloud as punctuation and fed to the viseme aligner as words that
 * are not in the audio.
 */
export function plainNarration(raw?: string | null): string {
	return String(raw ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s{0,3}>\s?/gm, "")
		.replace(/^\s{0,3}([-*+]|\d+[.)])\s+/gm, "")
		.replace(/(\*\*|__)(.*?)\1/g, "$2")
		.replace(/(\*|_)(.*?)\1/g, "$2")
		.replace(/~~(.*?)~~/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

const SCENE_QUALITIES: readonly string[] = [
	"draft",
	"standard",
	"final",
	"fast",
	"full",
];

/** Request-body parser: unknown tiers fall through to the per-scene default. */
export function parseSceneQuality(raw: unknown): SceneQuality | undefined {
	const q = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return SCENE_QUALITIES.includes(q) ? (q as SceneQuality) : undefined;
}

/** Request-body parser for a replay seed. */
export function parseSceneSeed(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.floor(n) % 0x100000000;
}
