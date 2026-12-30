/**
 * The stored data a clip-ideas run reads and writes, on the server: the file's
 * transcript row, the pipeline's settings, scene frames, the saved ideas.
 * Used by the data routes a browser machine's run calls (lib/clip/ideas-job-data.ts,
 * lib/clip/ideas-run.ts). No run happens on the server.
 *
 * Server only.
 */

import { assertFileReachable } from "@/lib/media/search/reachable";
import { claimStrengthDirectiveFromAgent } from "@/lib/pipeline/agent/claim-strength";
import { clipLengthFromGenerationSettings } from "@/lib/pipeline/agent/clip-length";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import { pipelineWriting } from "@/lib/social/pipeline-writing";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { fileTranscript } from "@/lib/transcript/file";
import { mergeVisionFrames, normalizeVisionFrames, type VisionFrame } from "@/lib/vision/clip-fallback";

type Word = { text: string; start: number; end: number };

/** The vision box is writing scene lines. The language box polls, then plans. */
export class VisionTimelineWait extends Error {
	readonly jobId: string;
	constructor(jobId: string) {
		super("vision-timeline");
		this.name = "vision-timeline";
		this.jobId = jobId;
	}
}

export function isVisionTimelineWait(err: unknown): err is VisionTimelineWait {
	return (
		err instanceof VisionTimelineWait ||
		(err instanceof Error &&
			err.name === "vision-timeline" &&
			typeof (err as VisionTimelineWait).jobId === "string")
	);
}

export function wordsFromTranscript(json: unknown): Word[] {
	if (!json || typeof json !== "object") return [];
	const raw = (json as { words?: unknown }).words;
	if (!Array.isArray(raw)) return [];
	return raw
		.map((word) => {
			const row = (word ?? {}) as Record<string, unknown>;
			return {
				text: String(row.text ?? row.word ?? "").trim(),
				start: Number(row.start) || 0,
				end: Number(row.end) || 0,
			};
		})
		.filter((word) => word.text);
}

export type ServiceClient = ReturnType<typeof getServiceSupabase>;

export type ClipSource = {
	status?: string;
	text: string;
	words: Word[];
	vision: unknown;
	durationSec: number;
	filename: string;
	transcriptJson: unknown;
	priorRanges: Array<{ start_sec: number; end_sec: number }>;
	/** The saved ideas whole, for a later pass to keep (lib/clip/ideas-pass.ts). */
	priorIdeas: unknown[];
};

export const CLIP_TRANSCRIPT_COLUMNS =
	"filename, transcript_status, transcript_json, transcript_text, vision_frames, clip_analysis_json";

export function transcriptIsThin(words: Word[], text: string): boolean {
	return words.length < 8 && text.trim().length < 40;
}

export function rangesFromAnalysis(
	json: unknown,
): Array<{ start_sec: number; end_sec: number }> {
	if (!Array.isArray(json)) return [];
	return json.flatMap((row) => {
		const item = (row ?? {}) as { start_sec?: unknown; end_sec?: unknown };
		const start = Number(item.start_sec);
		const end = Number(item.end_sec);
		return Number.isFinite(start) && Number.isFinite(end) && end > start
			? [{ start_sec: start, end_sec: end }]
			: [];
	});
}

export function sourceFromExternal(
	row: {
		filename?: string | null;
		transcript_status?: string | null;
		transcript_json?: unknown;
		transcript_text?: string | null;
		vision_frames?: unknown;
		clip_analysis_json?: unknown;
	} | null,
	fileId: string,
): ClipSource {
	const doc = row?.transcript_json as {
		text?: string;
		duration?: number;
		duration_sec?: number;
	} | null;
	const text = String(row?.transcript_text || doc?.text || "").trim();
	return {
		status: row?.transcript_status ?? undefined,
		text,
		words: wordsFromTranscript(row?.transcript_json),
		vision: row?.vision_frames,
		durationSec: Number(doc?.duration_sec ?? doc?.duration) || 0,
		filename: String(row?.filename || fileId),
		transcriptJson: row?.transcript_json,
		priorRanges: rangesFromAnalysis(row?.clip_analysis_json),
		priorIdeas: Array.isArray(row?.clip_analysis_json) ? row.clip_analysis_json : [],
	};
}

/**
 * The file's transcript row. A pipeline copy of the same file id may have its
 * row under a different provider; a file on the person's own computer has none.
 */
export async function loadClipSource(
	supabase: ServiceClient,
	provider: string,
	fileId: string,
): Promise<ClipSource> {
	const { data: row } = await fileTranscript(supabase, "external_media_transcripts", CLIP_TRANSCRIPT_COLUMNS)
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	let source = sourceFromExternal(row, fileId);
	if (provider !== "Local" && transcriptIsThin(source.words, source.text)) {
		const { data: siblings } = await fileTranscript(supabase, "external_media_transcripts", CLIP_TRANSCRIPT_COLUMNS)
			.eq("provider_file_id", fileId);
		const sibling = (siblings ?? []).find((entry) => {
			const next = sourceFromExternal(entry, fileId);
			return !transcriptIsThin(next.words, next.text);
		});
		if (sibling) {
			const next = sourceFromExternal(sibling, fileId);
			source = {
				...next,
				vision: source.vision ?? next.vision,
				priorRanges:
					source.priorRanges.length > 0 ? source.priorRanges : next.priorRanges,
				priorIdeas: source.priorRanges.length > 0 ? source.priorIdeas : next.priorIdeas,
				filename: next.filename || source.filename,
			};
		}
	}
	return source;
}

/**
 * The library file a scene timeline may save what it sees for (media_understand
 * `file`: source_moments plus these vision_frames, see saveMomentsFromJob), or
 * none. The video URL of a clip-idea job is the caller's, so the file must be
 * one they may read; a Local file never leaves the browser. Without it the
 * timeline runs as before.
 */
export async function momentsFileFor(
	supabase: ServiceClient,
	userId: string,
	ref: { provider: string; fileId: string; sourceId?: unknown; name?: string },
): Promise<{ provider: string; fileId: string; name?: string } | undefined> {
	if (!ref.provider || !ref.fileId || ref.provider === "Local") return undefined;
	const sourceId = typeof ref.sourceId === "string" ? ref.sourceId.trim() : "";
	try {
		await assertFileReachable(supabase, userId, {
			provider: ref.provider,
			fileId: ref.fileId,
			...(sourceId ? { sourceId } : {}),
		});
	} catch {
		return undefined;
	}
	return {
		provider: ref.provider,
		fileId: ref.fileId,
		...(ref.name ? { name: ref.name } : {}),
	};
}

/**
 * `frames` over the lines a file's transcript row holds now. A timeline job
 * given the file merges what it saw into the same column when it ends
 * (saveMomentsFromJob), and this run read the row before that, so writing
 * its own copy in place of the column could drop lines.
 */
export async function transcriptFramesPlus(
	supabase: ServiceClient,
	provider: string,
	fileId: string,
	frames: unknown,
): Promise<VisionFrame[]> {
	const { data } = await fileTranscript(supabase, "external_media_transcripts", "vision_frames")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	return mergeVisionFrames(data?.vision_frames, frames);
}

export async function persistSceneFrames(input: {
	supabase: ServiceClient;
	provider: string;
	fileId: string;
	source: ClipSource;
	frames: unknown;
}): Promise<void> {
	const frames = await transcriptFramesPlus(
		input.supabase,
		input.provider,
		input.fileId,
		input.frames,
	);
	const { data: updated } = await input.supabase
		.from("external_media_transcripts")
		.update({ vision_frames: frames })
		.eq("provider", input.provider)
		.eq("provider_file_id", input.fileId)
		.select("id");
	if (!updated?.length) {
		await input.supabase.from("external_media_transcripts").upsert(
			{
				provider: input.provider,
				provider_file_id: input.fileId,
				filename: input.source.filename || input.fileId,
				transcript_status: input.source.status || "none",
				transcript_json: input.source.transcriptJson ?? null,
				transcript_text: input.source.text || null,
				vision_frames: frames,
			},
			{ onConflict: "provider,provider_file_id" },
		);
	}
}

export async function saveClipAnalysis(input: {
	supabase: ServiceClient;
	provider: string;
	fileId: string;
	source: ClipSource;
	tagged: unknown[];
	frames?: unknown;
}): Promise<void> {
	const now = new Date().toISOString();
	const patch: Record<string, unknown> = {
		clip_analysis_json: input.tagged,
		clip_analysis_status: "done",
		clip_analysis_updated_at: now,
	};
	if (
		input.source.status === "done" ||
		!transcriptIsThin(input.source.words, input.source.text)
	) {
		patch.transcript_status = "done";
	}
	if (input.frames) {
		patch.vision_frames = await transcriptFramesPlus(
			input.supabase,
			input.provider,
			input.fileId,
			input.frames,
		);
	}
	const { data: updated } = await input.supabase
		.from("external_media_transcripts")
		.update(patch)
		.eq("provider", input.provider)
		.eq("provider_file_id", input.fileId)
		.select("id");
	if (!updated?.length) {
		await input.supabase.from("external_media_transcripts").upsert(
			{
				provider: input.provider,
				provider_file_id: input.fileId,
				filename: input.source.filename || input.fileId,
				transcript_json: input.source.transcriptJson ?? null,
				transcript_text: input.source.text || null,
				...patch,
			},
			{ onConflict: "provider,provider_file_id" },
		);
	}
	// Ideas, and a transcript row this save may have made (SOURCE_STORE_WRITE; written after the reply).
	await recordsAfterPass(input.supabase, [{ provider: input.provider, fileId: input.fileId }], "ideas");
}

export async function resolveClipMix(
	supabase: ReturnType<typeof getServiceSupabase>,
	args: Record<string, unknown>,
	userId: string,
): Promise<{
	/** The style line from the Research list that steers these ideas. */
	steerHint?: string;
	minDurationSec?: number;
	maxDurationSec?: number;
	maxClips?: number;
	maxClipsBrand?: number;
	/** The pipeline's claim-strength line (lib/pipeline/agent/claim-strength.ts). */
	claimTone?: string;
	/** agent.claimStrength, 1-5. */
	claimStrength?: number;
	/** The language its post texts are written in; titles follow it. */
	language?: string;
	/** agent.joinedClipIdeas: add one idea joined from several moments. */
	joinedClipIdeas?: boolean;
	/** agent.cardIdeas: brand ideas from the file's cards. */
	cardIdeas?: boolean;
}> {
	let minDurationSec =
		typeof args.minDurationSec === "number" ? args.minDurationSec : undefined;
	let maxDurationSec =
		typeof args.maxDurationSec === "number" ? args.maxDurationSec : undefined;
	const maxClips = typeof args.maxClips === "number" ? args.maxClips : undefined;
	let maxClipsBrand =
		typeof args.maxClipsBrand === "number" ? args.maxClipsBrand : undefined;
	let claimTone = "";
	let claimStrength: number | undefined;
	let language: string | undefined;
	let joinedClipIdeas = args.joinedClipIdeas === true;
	let cardIdeas = args.cardIdeas === true;
	let steerList: unknown = args.steerList;
	const pipelineId = String(args.pipelineId ?? "");
	if (pipelineId) {
		const kit = await loadPipelineSourceKit(supabase, pipelineId);
		const gs = kit?.generationSettings ?? {};
		claimTone = claimStrengthDirectiveFromAgent(gs.agent);
		language = pipelineWriting(gs).aiSettings?.language;
		const agentSettings = normalizePipelineAgent(gs.agent);
		claimStrength = agentSettings.claimStrength;
		if (args.joinedClipIdeas === undefined) joinedClipIdeas = agentSettings.joinedClipIdeas === true;
		if (args.cardIdeas === undefined) cardIdeas = agentSettings.cardIdeas === true;
		if (minDurationSec == null || maxDurationSec == null) {
			const len = clipLengthFromGenerationSettings(gs);
			minDurationSec ??= len.minDurationSec;
			maxDurationSec ??= len.maxDurationSec;
		}
		if (maxClipsBrand == null && maxClips == null) maxClipsBrand = agentSettings.brandIdeasPerRun;
		steerList ??= agentSettings.steerList;
	}
	if (maxClipsBrand == null) maxClipsBrand = maxClips;
	const { accountSteerLine } = await import("@/lib/inspiration/libraries");
	const steerHint = await accountSteerLine(supabase, userId, steerList);
	return {
		...(steerHint ? { steerHint } : {}),
		minDurationSec,
		maxDurationSec,
		maxClips,
		maxClipsBrand,
		...(claimTone ? { claimTone } : {}),
		...(claimStrength != null ? { claimStrength } : {}),
		...(language ? { language } : {}),
		...(joinedClipIdeas ? { joinedClipIdeas } : {}),
		...(cardIdeas ? { cardIdeas } : {}),
	};
}

export async function framesFromVisionJob(
	supabase: ReturnType<typeof getServiceSupabase>,
	jobId: string,
	minFrames: number,
): Promise<VisionFrame[]> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("status, result, error")
		.eq("id", jobId)
		.maybeSingle();
	if (!data) throw new Error("Scene timeline job disappeared.");
	if (data.status === "error") {
		throw new Error(String(data.error || "Scene timeline failed"));
	}
	if (data.status !== "done") throw new VisionTimelineWait(jobId);
	const frames = framesFromUnknown(data.result);
	if (minFrames > 0 && frames.length < minFrames) {
		throw new Error("The vision box returned no scene lines for this file.");
	}
	return frames;
}

export function framesFromUnknown(out: unknown): VisionFrame[] {
	if (!out || typeof out !== "object") return normalizeVisionFrames(out);
	const row = out as { frames?: unknown; result?: { frames?: unknown } };
	return normalizeVisionFrames(row.frames ?? row.result?.frames ?? out);
}
