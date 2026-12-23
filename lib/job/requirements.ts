/**
 * Which paid feature a job needs once it runs on our fleet rather than in the
 * user's own tab, own GPU machine or dedicated box.
 *
 * Everything a fleet box runs costs us: a Chrome page editing or rendering for
 * the user, Whisper, vision, the 27B language box. That is `cloud_compute`
 * (every paid plan). ComfyUI generation, Blender bakes and room bakes
 * are `comfy` (Action Editor or Team; a lifetime license has cloud only).
 * The same tool in the user's tab needs nothing. Pure, so tests and the editor bundle can read it.
 */

import { isBlenderObjectTool, shouldStampComfyJob } from "@/lib/fleet/features";
import { namesExternalProvider } from "@/lib/generators/external-marker";
import type { Feature } from "@/lib/plan/grants";
import { FACE_MODEL } from "@/lib/source/vision/shared/models";

/** GPU generation outside Comfy's own tool set that bills as Comfy. */
const COMFY_PLAN_TOOLS = new Set(["set_generate_room"]);

/**
 * Our own work that borrows a user's tab (trend polling for Pulse). The
 * account it runs under does not pay for it, so no plan is checked.
 */
const PLATFORM_TOOLS = new Set(["trend_poll"]);

/**
 * Our own work: trend polling, and a face re-index of any file whose faces
 * the earlier face model made (`__platform` with `__faceReindex` on a vision
 * index, lib/source/vision/face-reindex.ts: the change of model is ours).
 * Nobody's plan or credits are checked for these.
 */
export function isPlatformJob(tool: string, args: Record<string, unknown> = {}): boolean {
	if (PLATFORM_TOOLS.has(tool)) return true;
	if (args.__platform !== true || tool !== "source_index_vision") return false;
	const files = Array.isArray(args.files) ? args.files : [];
	return files.length > 0 && args.__faceReindex === FACE_MODEL;
}

/**
 * A job that runs on a person's own AI account (HeyGen, Higgsfield) with their own key
 * (lib/generators/external-job.ts). It never reaches our fleet, so it needs no paid feature
 * and spends no free credit; only the stored file counts, against storage.
 */
export function runsOnOwnAiAccount(args: Record<string, unknown> = {}): boolean {
	return namesExternalProvider(args);
}

export function fleetFeatureForJob(
	tool: string,
	args: Record<string, unknown> = {},
): Exclude<Feature, "team_share"> {
	// shouldStampComfyJob is false for a job on a person's own AI account, so it is never
	// `comfy`. Such a job is not offered to a box, so the answer below is never checked for it.
	if (shouldStampComfyJob(tool, args)) return "comfy";
	if (isBlenderObjectTool(tool) || COMFY_PLAN_TOOLS.has(tool)) return "comfy";
	return "cloud_compute";
}

/** One-time free credits a Free account can spend on cloud work it picks. */
export type TrialBucket =
	| "comfy_generation"
	| "director_video"
	| "director_revision"
	| "cloud_transcribe"
	| "vision_index";

export const TRIAL_BUCKETS: readonly TrialBucket[] = [
	"comfy_generation",
	"director_video",
	"director_revision",
	"cloud_transcribe",
	"vision_index",
];

/** The paid feature that makes each bucket's credits unnecessary. */
export const TRIAL_BUCKET_FEATURE: Record<TrialBucket, Exclude<Feature, "team_share">> = {
	comfy_generation: "comfy",
	director_video: "cloud_compute",
	director_revision: "cloud_compute",
	cloud_transcribe: "cloud_compute",
	vision_index: "cloud_compute",
};

/**
 * Every bucket draws from one monthly pool of free cloud credits (30 a month,
 * resetting on the sign-up day): nothing on the backend is free beyond the
 * 500 MB of storage. A bucket may also keep its own cap inside the pool: 5
 * generations a month, 5 director revisions per video. After the pool, the
 * prompt offers any plan on sale (none since 2026-12-11, lib/plan/tiers.ts
 * UPGRADE_TIERS) and says where the work runs instead, until the reset. The
 * Free plan no longer advertises the credits; an install with a backend still
 * meters them. The pool and its limits live in `trial_pool_limits` and
 * `trial_credit_limits.pool`; this map is the
 * same fact for copy and tests.
 */
export const TRIAL_POOL: Record<TrialBucket, "cloud"> = {
	comfy_generation: "cloud",
	director_video: "cloud",
	director_revision: "cloud",
	cloud_transcribe: "cloud",
	vision_index: "cloud",
};

/** The pool's monthly credits, as seeded; the database row is the source of truth. */
export const TRIAL_POOL_MONTHLY = 30;

function str(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * A short, stable key for the media a URL points at: the URL without its
 * query or fragment (signatures and expiries), hashed so a long or `data:`
 * URL cannot overflow the ref index. Empty when there is no URL.
 */
export function mediaKey(url: unknown): string {
	const raw = str(url);
	if (!raw) return "";
	let base = raw.split("#")[0]?.split("?")[0] ?? raw;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			base = `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`;
		}
	} catch {
		/* not a URL: the raw text, minus any query, is the key */
	}
	// cyrb53: sync and pure, so this module stays loadable in the editor bundle.
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < base.length; i++) {
		const ch = base.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** One credit a job needs: per account, or per video for director revisions. */
export interface TrialCharge {
	bucket: TrialBucket;
	ref: string;
	scope?: string;
}

/** Which video and turn a director question belongs to, set by the director route. */
export function directorTrialOf(args: Record<string, unknown>): { threadId: string; turn: number } | null {
	const raw = args.__directorTrial as { threadId?: unknown; turn?: unknown } | undefined;
	const threadId = str(raw?.threadId);
	const turn = Number(raw?.turn);
	if (!threadId || !Number.isInteger(turn) || turn < 1) return null;
	return { threadId, turn };
}

/** A director turn's credits: the video's, plus a revision for every turn after the first. */
export function directorTrialCharges(threadId: string, turn: number): TrialCharge[] {
	const charges: TrialCharge[] = [{ bucket: "director_video", ref: `thread:${threadId}` }];
	if (turn > 1) {
		charges.push({ bucket: "director_revision", ref: `thread:${threadId}:${turn}`, scope: threadId });
	}
	return charges;
}

/**
 * The trial credits a fleet job would spend: per source file for transcription
 * and vision, per job for ComfyUI, per video and revision for the director.
 * `null` when no trial covers it (cloud editing, renders, LLM copy) or the job
 * opted out. Repeat refs are free, so a retry or a second pass over the same
 * file costs nothing more.
 */
export function trialCreditsForJob(
	tool: string,
	args: Record<string, unknown>,
	jobId: string,
): TrialCharge[] | null {
	if (args.__noTrial === true) return null;
	if (runsOnOwnAiAccount(args)) return null;
	if (fleetFeatureForJob(tool, args) === "comfy") {
		return [{ bucket: "comfy_generation", ref: `job:${jobId}` }];
	}
	if (tool === "director_ask") {
		const turn = directorTrialOf(args);
		return turn ? directorTrialCharges(turn.threadId, turn.turn) : null;
	}
	// Transcription and vision run in the background too (crons, indexing on
	// upload). Only a job marked `__trial` (the user, or their agent, asked for
	// this one) may spend a credit.
	if (args.__trial !== true) return null;
	if (tool === "source_transcribe") {
		const provider = str(args.provider);
		const fileId = str(args.fileId);
		if (!fileId) return null;
		// The box transcribes `url`, not the id, so the media is part of the
		// ref: one id sent with five urls is five files. A re-signed link to
		// the same media (only its query changes) stays one. This is the
		// fallback: when the fleet gate spends the credit, it keys it on the
		// file's content instead (lib/fleet/trial-credit-ref.ts), so the same file
		// is one credit however it is linked or uploaded again.
		const media = mediaKey(args.url);
		return [{ bucket: "cloud_transcribe", ref: media ? `${provider}:${fileId}@${media}` : `${provider}:${fileId}` }];
	}
	if (tool === "project_transcribe") {
		const itemId = str(args.itemId);
		return itemId ? [{ bucket: "cloud_transcribe", ref: `project_item:${itemId}` }] : null;
	}
	// Every vision pass over a file (faces and objects, sentence windows,
	// scene captions and who is talking) shares its one credit. The meaning
	// vectors of its cards cost none: only the person's own tab makes them. As with transcription this id ref is the
	// fallback: the fleet gate keys it on the file's content, and the pool
	// counts a file once across transcription and vision, so a file
	// transcribed and indexed is one credit (lib/fleet/trial-credit-ref.ts).
	if (
		tool === "source_index_vision" ||
		tool === "source_index_segments" ||
		tool === "source_index_moments" ||
		tool === "source_index_speakers"
	) {
		const files = Array.isArray(args.files) ? args.files : [];
		// A reindex is new work: its passes share one more credit.
		const reindex = str(args.__reindex);
		const charges = files.flatMap((f): TrialCharge[] => {
			const file = (f ?? {}) as Record<string, unknown>;
			const fileId = str(file.fileId);
			// The parts of a split upload are one file to the person who pressed.
			const ref = `${str(file.provider)}:${str(file.creditFileId) || fileId}`;
			return fileId ? [{ bucket: "vision_index", ref: reindex ? `reindex:${reindex}:${ref}` : ref }] : [];
		});
		return charges.length > 0 ? charges : null;
	}
	// A vision ask is one backend task: every ask costs one, even over the
	// same video (an MCP client asking in a loop is still GPU time).
	if (tool === "media_understand") return [{ bucket: "vision_index", ref: `job:${jobId}` }];
	return null;
}

/**
 * The metered tool each `?catalog=guided` macro (lib/mcp/tools/guided.ts)
 * hands its work to. Macros whose tools spend no credit (narrate,
 * add_captions, video_from_clips, publish) are not listed.
 */
const GUIDED_MACRO_RUNS: Record<string, string> = {
	talking_scene: "editor_animate_scene",
};

/**
 * The bucket an agent's tool call may spend from, for telling the agent what
 * is left. Null for tools no credit covers.
 */
export function trialBucketForTool(tool: string, args: Record<string, unknown> = {}): TrialBucket | null {
	// A guided macro spends from the bucket of the tool it runs.
	const runs = GUIDED_MACRO_RUNS[tool];
	if (runs) return trialBucketForTool(runs, {});
	if (tool === "source_transcribe") return "cloud_transcribe";
	if (tool === "source_index_vision" || tool === "media_understand") return "vision_index";
	if (runsOnOwnAiAccount(args)) return null;
	return fleetFeatureForJob(tool, args) === "comfy" ? "comfy_generation" : null;
}

/** Tools an agent runs on purpose that a Free account may spend a trial credit on. */
const AGENT_TRIAL_TOOLS = new Set(["source_transcribe"]);

/** Mark an agent's call to one of those tools as asked for. */
export function withAgentTrial(
	tool: string,
	args: Record<string, unknown>,
): Record<string, unknown> {
	return AGENT_TRIAL_TOOLS.has(tool) ? { ...args, __trial: true } : args;
}
