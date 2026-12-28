/**
 * clip-pipeline.ts — Client-side clip pipeline step definitions.
 *
 * Each step is a pure function: takes input URLs, produces output URLs.
 * No blobs are held across steps. The runner calls these sequentially.
 */

import { detectSegmentsWithAI, type SttWord } from "./segment-detection";
import { ensureSTTLoaded, ensureFFmpegLoaded } from "../editor/service-bridge";

export type ClipStatus = "pending" | "stt" | "trimming" | "rendering" | "posting" | "done" | "failed";

export interface ClipQueueItem {
	id: string;
	project_id: string;
	source_video_id: string;
	segment_start_sec: number;
	segment_end_sec: number;
	template_id: string | null;
	status: ClipStatus;
	step_data: Record<string, unknown>;
	output_url: string | null;
	error: string | null;
	source_video?: {
		id: string;
		original_filename: string;
		storage_path: string | null;
		ghl_media_url: string | null;
		duration_sec: number | null;
		stt_status: string;
		stt_result: unknown;
	};
}

export interface PipelineConfig {
	pipeline_clips_per_day: number;
	pipeline_default_template_ids: string[];
	pipeline_posting_target: string;
	pipeline_auto_run: boolean;
}

export interface PipelineCallbacks {
	onLog: (msg: string) => void;
	onStatusChange: (clipId: string, status: ClipStatus) => void;
	apiBase: string;
	projectId: string;
	/** Per-runner token so concurrent runners (tabs/devices) claim distinct clips. */
	claimToken?: string;
}

async function pipelineApiFetch(
	cb: PipelineCallbacks,
	method: "GET" | "POST",
	params?: Record<string, unknown>,
): Promise<unknown> {
	const url = method === "GET"
		? `${cb.apiBase}?${new URLSearchParams(params as Record<string, string>).toString()}`
		: cb.apiBase;

	const res = await fetch(url, {
		method,
		credentials: "same-origin",
		...(method === "POST"
			? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(params) }
			: {}),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`Pipeline API ${res.status}: ${text}`);
	}
	return res.json();
}

export async function fetchNextClip(cb: PipelineCallbacks): Promise<ClipQueueItem | null> {
	const result = await pipelineApiFetch(cb, "GET", {
		projectId: cb.projectId,
		action: "next",
		...(cb.claimToken ? { claimToken: cb.claimToken } : {}),
	}) as { clip: ClipQueueItem | null };
	return result.clip;
}

export async function fetchQueueStatus(cb: PipelineCallbacks): Promise<ClipQueueItem[]> {
	const result = await pipelineApiFetch(cb, "GET", {
		projectId: cb.projectId,
		action: "queue",
	}) as { clips: ClipQueueItem[] };
	return result.clips ?? [];
}

export async function updateClipStatus(
	cb: PipelineCallbacks,
	clipId: string,
	status: ClipStatus,
	extra?: { stepData?: Record<string, unknown>; error?: string; outputUrl?: string },
): Promise<void> {
	cb.onStatusChange(clipId, status);
	await pipelineApiFetch(cb, "POST", {
		projectId: cb.projectId,
		action: "update-clip",
		clipId,
		status,
		...(cb.claimToken ? { claimToken: cb.claimToken } : {}),
		...extra,
	});
}

export async function updateSourceVideoStt(
	cb: PipelineCallbacks,
	sourceVideoId: string,
	status: string,
	sttResult?: unknown,
): Promise<void> {
	await pipelineApiFetch(cb, "POST", {
		projectId: cb.projectId,
		action: "update-stt",
		clipId: sourceVideoId,
		status,
		stepData: sttResult as Record<string, unknown> | undefined,
	});
}

/**
 * Resolve the playable URL for a source video (prefers storage_path, falls back to ghl_media_url).
 */
export function resolveSourceVideoUrl(sv: ClipQueueItem["source_video"]): string | null {
	if (!sv) return null;
	return sv.storage_path || sv.ghl_media_url || null;
}

/**
 * Run STT on a source video. Returns word-level transcript.
 * Uses the existing window.__CFS_sttGenerate from the loaded scripts.
 */
export async function runSttOnVideo(
	videoUrl: string,
	cb: PipelineCallbacks,
): Promise<{ text: string; words?: Array<{ word: string; start: number; end: number }> }> {
	cb.onLog("Extracting audio from video for STT…");

	// Self-load the STT (and best-effort FFmpeg) WASM services. The editor no
	// longer preloads all services on open, and this pipeline can run outside
	// the editor, so we can't assume the scripts are already present.
	await ensureSTTLoaded();
	await ensureFFmpegLoaded().catch(() => {
		/* FFmpeg is optional here — we fall back to the raw video blob below */
	});

	const w = window as unknown as {
		FFmpegLocal?: { extractAudioFromVideo: (blob: Blob) => Promise<{ ok: boolean; blob?: Blob; error?: string }> };
		__CFS_sttGenerate?: (blob: Blob, opts?: Record<string, unknown>) => Promise<{ text: string; words?: Array<{ word: string; start: number; end: number }> }>;
	};

	if (!w.__CFS_sttGenerate) {
		throw new Error("STT not loaded — ensure cfs-web-ai scripts are loaded");
	}

	const response = await fetch(videoUrl);
	if (!response.ok) throw new Error(`Failed to fetch video: ${response.status}`);
	const videoBlob = await response.blob();

	// Strip the entire audio track. extractSegment needs a duration, so it is the
	// wrong helper for this — asking it for a whole file yielded an empty blob.
	let audioBlob: Blob = videoBlob;
	if (w.FFmpegLocal?.extractAudioFromVideo) {
		cb.onLog("Extracting audio track with FFmpeg…");
		const result = await w.FFmpegLocal.extractAudioFromVideo(videoBlob);
		if (result.ok && result.blob) {
			audioBlob = result.blob;
		} else {
			cb.onLog(
				`Audio extraction failed (${result.error ?? "unknown"}) — passing the video to STT directly.`,
			);
		}
	}

	cb.onLog("Local Browser · Transcribing");
	const { transcribeMediaUrl } = await import("../transcript/browser");
	const { transcribeStatusMessage } = await import("../transcript/status");
	const audioUrl = URL.createObjectURL(audioBlob);
	try {
		const result = await transcribeMediaUrl({
			url: audioUrl,
			mediaType: audioBlob === videoBlob ? "video" : "audio",
			onChunkComplete: (cp) => {
				cb.onLog(transcribeStatusMessage("Local Browser", cp.chunksDone, cp.chunksTotal));
			},
		});
		cb.onLog(`STT complete: "${result.text.slice(0, 100)}…"`);
		return {
			text: result.text,
			words: result.words.map((w) => ({
				word: w.text,
				start: w.start,
				end: w.end,
			})),
		};
	} catch (err) {
		const { localFailureGoesToCloud } = await import("../transcript/stt-model");
		const msg = err instanceof Error ? err.message : String(err);
		const { siteCloudForMe } = await import("@/packages/actioneditor-editor/services/site-gpu-offer");
		if (!localFailureGoesToCloud(msg) || !(await siteCloudForMe("transcribe"))) throw err;
		cb.onLog("Local transcription failed — continuing in the cloud…");
		const { continueTranscribeOnCloud } = await import("../transcript/handoff-client");
		let fileKey = 0;
		for (let i = 0; i < videoUrl.length; i++) fileKey = (fileKey * 31 + videoUrl.charCodeAt(i)) >>> 0;
		await continueTranscribeOnCloud({
			tool: "source_transcribe",
			args: {
				provider: "LocalBrowser",
				fileId: `url-${fileKey.toString(16)}`,
				url: videoUrl,
				mediaType: "video",
				name: "transcription",
			},
		});
		const qs = new URLSearchParams({
			provider: "LocalBrowser",
			fileIds: `url-${fileKey.toString(16)}`,
		});
		const saved = await fetch(`/api/external-transcripts?${qs}`, { credentials: "include" });
		const body = (await saved.json()) as {
			items?: Record<string, { transcript_json?: { text?: string; words?: Array<{ text?: string; start?: number; end?: number }> } }>;
		};
		const doc = body.items?.[`url-${fileKey.toString(16)}`]?.transcript_json;
		const words = Array.isArray(doc?.words) ? doc.words : [];
		return {
			text: doc?.text ?? words.map((w) => w.text ?? "").join(" "),
			words: words.map((w) => ({
				word: String(w.text ?? ""),
				start: Number(w.start) || 0,
				end: Number(w.end) || 0,
			})),
		};
	} finally {
		URL.revokeObjectURL(audioUrl);
	}
}

/**
 * Fetch source videos that need STT processing.
 */
export async function fetchSourcesNeedingStt(
	cb: PipelineCallbacks,
): Promise<Array<{ id: string; original_filename: string; storage_path: string | null; ghl_media_url: string | null; duration_sec: number | null; stt_status: string }>> {
	const result = await pipelineApiFetch(cb, "GET", {
		projectId: cb.projectId,
		action: "sources-needing-stt",
	}) as { sources: Array<{ id: string; original_filename: string; storage_path: string | null; ghl_media_url: string | null; duration_sec: number | null; stt_status: string }> };
	return result.sources ?? [];
}

/**
 * Process a source video through STT and generate clip queue entries.
 */
export async function processSourceVideoStt(
	source: { id: string; storage_path: string | null; ghl_media_url: string | null; original_filename: string },
	templateId: string | null,
	cb: PipelineCallbacks,
): Promise<number> {
	const videoUrl = source.storage_path || source.ghl_media_url;
	if (!videoUrl) {
		cb.onLog(`Source "${source.original_filename}" has no URL — skipping`);
		return 0;
	}

	await updateSourceVideoStt(cb, source.id, "processing");
	cb.onLog(`Running STT on "${source.original_filename}"…`);

	try {
		const sttResult = await runSttOnVideo(videoUrl, cb);

		await updateSourceVideoStt(cb, source.id, "done", {
			text: sttResult.text,
			words: sttResult.words,
		});

		if (!sttResult.words?.length) {
			cb.onLog("STT produced no word timestamps — cannot detect segments");
			return 0;
		}

		cb.onLog("Detecting clip-worthy segments…");
		const normalizedWords = (sttResult.words as Array<{ word?: string; text?: string; start: number; end: number }>).map(
			(w) => ({ text: w.text || w.word || "", start: w.start, end: w.end }),
		);
		const segments = await detectSegmentsWithAI(normalizedWords as SttWord[]);
		cb.onLog(`Found ${segments.length} candidate segments`);

		if (segments.length > 0) {
			const res = (await pipelineApiFetch(cb, "POST", {
				projectId: cb.projectId,
				action: "generate-clips",
				clipId: source.id,
				stepData: { segments, template_id: templateId },
			})) as { count?: number; skipped?: number } | null;
			const queued = res?.count ?? segments.length;
			const skipped = res?.skipped ?? 0;
			cb.onLog(
				`Queued ${queued} clip${queued === 1 ? "" : "s"} from "${source.original_filename}"` +
					(skipped > 0 ? ` (${skipped} already queued — skipped)` : ""),
			);
		}

		return segments.length;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		cb.onLog(`STT failed for "${source.original_filename}": ${msg}`);
		await updateSourceVideoStt(cb, source.id, "failed").catch(() => {});
		return 0;
	}
}

/**
 * Upload a blob to Supabase Storage via presigned URL.
 * Returns the public URL.
 */
export async function uploadToStorage(
	blob: Blob,
	filename: string,
	presignedUploadUrl: string,
	fields: Record<string, string>,
): Promise<string> {
	const presignRes = await fetch(presignedUploadUrl, {
		method: "POST",
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			...fields,
			filename,
			content_type: blob.type || "video/mp4",
			size_bytes: blob.size,
			template_id: "pipeline",
		}),
	});
	if (!presignRes.ok) {
		throw new Error(`Presigned upload failed: ${presignRes.status}`);
	}
	const presignData = await presignRes.json() as { upload_url: string; file_url: string; upload_token: string };

	const uploadRes = await fetch(presignData.upload_url, {
		method: "PUT",
		headers: { "Content-Type": blob.type || "video/mp4" },
		body: blob,
	});
	if (!uploadRes.ok) {
		throw new Error(`Upload PUT failed: ${uploadRes.status}`);
	}

	return presignData.file_url;
}
