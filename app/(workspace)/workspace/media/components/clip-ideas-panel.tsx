"use client";


/**
 * ClipIdeasPanel — Analyzes transcribed source content for clip-worthy segments
 * using the local in-browser LLM.
 *
 * Displays detected clips with scores, time ranges, platform suggestions,
 * and generates social media metadata (titles, tags, descriptions) for each.
 *
 * All processing runs 100% locally in the browser.
 */

import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useTranslations } from "use-intl";
import { OWN_KEY_CONTEXT_SIZE, ownKeyAnswers, ownKeyProviderLabel } from "@/lib/browser-ai/own-key-route";
import { useOwnKeyChoice } from "@/lib/hooks/useOwnKeyChoice";
import { addSlotOption, type ClipSlot, normalizeClipSlots, swapClipSlot } from "@/lib/bulk-generate/clip-slots";
import { labelCardsFromTab } from "@/lib/cards/tab-label";
import { relinkFromTab } from "@/lib/clip/links/tab-relink";
import type { RelatedNote } from "@/lib/clip/links/types";
import { getEditorHost } from "@/packages/editor-host";
import { ClipRelated, type ClipRelatedContext, ClipSlots, type RelatedRole } from "./clip-related";
import {
	BrowserLLMEngine,
	type LLMStatus,
	DEFAULT_BACKEND,
	DEFAULT_MODEL_ID,
} from "@/lib/llm/engine";
import {
	MODEL_CATALOG,
	getModelsForBackend,
	getModelById,
	MOBILE_SAFE_MODEL_ID,
	type ModelEntry,
} from "@/lib/llm/backends/model-catalog";
import { BrowserAiModelPicker } from "@/packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker";
import { isDownloadConsentError } from "@/lib/browser-ai/download-consent";
import type { LLMBackendId } from "@/lib/llm/backends/types";
import { isBuiltinLLMBackendId } from "@/lib/llm/backends/registry";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { isRegisteredBackendChoice, resolveLlmChoice } from "@/lib/browser-ai/browser-ai-preference";
import {
	recordLoadPhase,
	assessAutoResume,
	clearLoadBreadcrumb,
	resetLoadCrashCount,
	MAX_LOAD_CRASHES,
} from "@/lib/llm/load-guard";
import {
	detectSegmentsLLM,
	isLLMAvailable,
	clipIdeasProvenance,
	quoteProtocolViable,
	type LLMDetectedSegment,
	type ChunkProgressInfo,
	typeClipLinkPairs,
	askRunModelStructured,
} from "@/lib/clip/segment-detection-llm";
import { generateSocialWhereItFits } from "@/lib/social/meta-client";
import { adoptPolledJobId } from "@/lib/job/poll";
import {
	type SocialMeta,
	type PlatformMeta,
} from "@/lib/social/meta-llm";
import {
	CLIP_STEER_CHANGED_EVENT,
	steerLineForPipeline,
} from "@/packages/actioneditor-editor/editor/clip-steer-store";
import { useSettingsStore } from "@/packages/actioneditor-editor/stores/settings-store";
import {
	detectSegments,
	type SttWord,
	type DetectedSegment,
} from "@/lib/clip/segment-detection";
import {
	processClipSegments,
	type AutoClipProgress,
	type AutoClipResult,
} from "@/lib/clip/auto-pipeline";
import {
	sourceKeyFor,
	computeClipKey,
	claimClip,
	finalizeClaim,
	getDeviceId,
	findClipConflict,
	type ClipConflict,
} from "@/lib/clip/claim";
import { useVisiblePoll } from "@/lib/hooks/use-visible-poll";
import { useInternalUserId, usePagePresence } from "./use-page-presence";

/** How often the panel re-reads which clips the account's other devices are making. */
const OTHER_DEVICE_CLIPS_POLL_MS = 30_000;
import { reportDeviceActivity } from "@/lib/device/activity";
import type { MediaEditorContext } from "../media-editor-context";
import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";
import { ClipTranscriptEditor, type ClipWord } from "./clip-transcript-editor";
import {
	useExportCapabilities,
	isWebCodecsSupported,
	WEBCODECS_UNSUPPORTED_MESSAGE,
	MOBILE_EXPORT_WARNING,
} from "@/lib/render/use-export-capabilities";
import { ThumbsUp } from "lucide-react";
import type { ReviewQueueItem } from "@/lib/clip/review-actions";
import {
	buildClipGenerations,
	generationUsedSource,
	rowClipBounds,
	type ClipGenerationEntry,
	type ClipGenerationRow,
} from "@/lib/clip/generations";

function browserBackend(id: LLMBackendId): Exclude<LLMBackendId, "remote"> {
	return id === "webllm" ? "webllm" : "wllama";
}

function defaultModelIdForBackend(
	backend: Exclude<LLMBackendId, "remote">,
): string {
	const models = getModelsForBackend(backend);
	return models.find((m) => m.recommended)?.id ?? models[0]?.id ?? DEFAULT_MODEL_ID;
}

/**
 * Map a clip-pipeline phase to a coarse, human-readable device-activity label
 * (shown in the editor's Devices panel). Returns null for terminal phases so the
 * device reads as idle once generation finishes.
 */
function clipPhaseToActivity(phase: AutoClipProgress["phase"]): string | null {
	switch (phase) {
		case "done":
		case "error":
			return null;
		case "trimming":
		case "reframing":
		case "adding-subtitles":
		case "saving-template":
		case "exporting":
			return "Rendering a video";
		case "uploading":
			return "Uploading a video";
		case "generating-meta":
			return "Writing captions";
		case "saving":
			return "Saving a clip";
		default:
			// initializing, loading-project, and any future phases.
			return "Generating clips";
	}
}

/**
 * Imperative controller populated by ClipIdeasPanel so an external, always-mounted
 * host (e.g. the pipeline drawer's Generate tab) can drive the model + analysis
 * without duplicating the engine.
 */
export interface ClipIdeasController {
  /** Rejects when the model was not downloaded (a "Not now"), so the host's picker can say so. */
  loadModel: () => void | Promise<void>;
  unloadModel: () => void;
  generate: () => void;
  /**
   * Generate, resolved when the ideas are written. avoidRanges names moments per file
   * that already have videos, so a later run finds new ones (the Claude artifact's Auto schedule).
   */
  generateAsync?: (opts?: { avoidRanges?: ClipAvoidRanges }) => Promise<void>;
  setBackend: (b: LLMBackendId) => void;
  setModelId: (id: string) => void;
}

/** Snapshot of the panel's model + analysis state, reported to external hosts. */
/** Moments per source file id that a run should leave alone. */
export type ClipAvoidRanges = Record<string, Array<{ start_sec: number; end_sec: number }>>;

export interface ClipIdeasControllerState {
  llmStatus: LLMStatus;
  llmAvailable: boolean | null;
  webgpuSupported: boolean | null;
  loadProgress: { pct: number; msg: string };
  analyzing: boolean;
  analysisProgress: { done: number; total: number };
  clipCount: number;
  analyzableCount: number;
  selectedBackend: LLMBackendId;
  selectedModelId: string;
  /** Said when the last ideas did not come from the model (pause detection); empty otherwise. */
  notice: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Format seconds as mm:ss (e.g. 125.3 → "2:05") */
function formatTimestamp(sec: number): string {
	const m = Math.floor(sec / 60);
	const s = Math.floor(sec % 60);
	return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * Compute time-range overlap between a clip suggestion and existing pipeline_queue items.
 * Returns a warning if the overlap exceeds 30% of the shorter segment's duration.
 * Per user rule: clips CAN overlap (a 15s clip inside a 60s clip is fine),
 * but we warn the user so they don't accidentally duplicate content.
 */
function computeOverlapWarning(
	clip: {
		start_sec: number;
		end_sec: number;
		sourceFileId?: string;
		sourceUrl?: string;
	},
	existing: Array<{
		start_sec: number;
		end_sec: number;
		clip_title: string;
		status: string;
		providerFileId?: string | null;
		source_video_url?: string | null;
		gen_start_sec?: number | null;
		gen_end_sec?: number | null;
	}>,
): { existingTitle: string; overlapPct: number; existingStatus: string } | undefined {
	let worstOverlap: { existingTitle: string; overlapPct: number; existingStatus: string } | undefined;

	for (const ex of existing) {
		if (
			(clip.sourceFileId || clip.sourceUrl) &&
			!generationUsedSource(clip, ex)
		) {
			continue;
		}
		const bounds = rowClipBounds(ex);
		const overlapStart = Math.max(clip.start_sec, bounds.start);
		const overlapEnd = Math.min(clip.end_sec, bounds.end);
		const overlapDuration = Math.max(0, overlapEnd - overlapStart);

		if (overlapDuration <= 0) continue;

		// Calculate overlap as percentage of the shorter segment
		const clipDuration = clip.end_sec - clip.start_sec;
		const existingDuration = bounds.end - bounds.start;
		const shorterDuration = Math.min(clipDuration, existingDuration);
		const overlapPct = shorterDuration > 0 ? Math.round((overlapDuration / shorterDuration) * 100) : 0;

		// Warn if >30% overlap of the shorter segment
		if (overlapPct > 30 && (!worstOverlap || overlapPct > worstOverlap.overlapPct)) {
			worstOverlap = {
				existingTitle: ex.clip_title,
				overlapPct,
				existingStatus: ex.status,
			};
		}
	}

	return worstOverlap;
}

function optionalQueueSec(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function queueSourceMeta(item: Record<string, unknown>): {
	providerFileId: string | null;
	source_video_url: string | null;
	gen_start_sec: number | null;
	gen_end_sec: number | null;
} {
	const meta = (item.social_meta ?? {}) as Record<string, unknown>;
	const ref = meta.source_ref as { providerFileId?: unknown } | undefined;
	const providerFileId =
		typeof ref?.providerFileId === "string" && ref.providerFileId.trim()
			? ref.providerFileId
			: null;
	const url = item.source_video_url;
	return {
		providerFileId,
		source_video_url: typeof url === "string" && url.trim() ? url : null,
		gen_start_sec: optionalQueueSec(meta.gen_start_sec),
		gen_end_sec: optionalQueueSec(meta.gen_end_sec),
	};
}

function resolveClipSource(
	clip: { sourceFileId?: string },
	files: SourceFileForClipping[],
	fallbackUrl?: string,
): { sourceFileId?: string; sourceUrl?: string } {
	const file = files.find((f) => f.id === clip.sourceFileId) ?? files[0];
	return {
		sourceFileId: clip.sourceFileId ?? file?.id,
		sourceUrl: file?.sourceUrl ?? fallbackUrl,
	};
}

/** A past generation of a clip idea: a date + its per-aspect-ratio editor links. */
type PanelClipGeneration = ClipGenerationEntry<ReviewQueueItem>;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SourceFileForClipping {
	id: string;
	name: string;
	/** Provider for looking up transcripts. */
	provider: string;
	/** The transcript words (if available). */
	words?: Array<{ text: string; start: number; end: number }>;
	/** Full transcript text (fallback if words unavailable). */
	transcriptText?: string;
	/** Is this file transcribed? */
	isTranscribed: boolean;
	/** Duration in seconds from transcript metadata. */
	durationSec?: number | null;
	/** Direct URL to the source video/audio file. */
	sourceUrl?: string;
	/** Cached clip analysis results from previous runs. */
	cachedClips?: LLMDetectedSegment[];
	/** Status of cached clip analysis: 'none' | 'partial' | 'done' | 'failed'. */
	cachedClipStatus?: string;
	/** Number of analysis chunks completed (for resume). */
	cachedClipChunksDone?: number;
	/** Total number of analysis chunks (for resume). */
	cachedClipChunksTotal?: number;
}

interface ClipIdea extends LLMDetectedSegment {
	/** A joined idea's stretches in play order; start_sec/end_sec are its body. */
	spans?: Array<{ startSec: number; endSec: number }>;
	/** A joined idea's stretches by role, each with the moments that could take its place. */
	slots?: ClipSlot[];
	socialMeta?: SocialMeta;
	generatingSocialMeta?: boolean;
	/** Persisted word-level edits with precise STT timestamps. */
	editedWords?: ClipWord[];
	/** If this clip overlaps with an already-processed pipeline_queue item */
	overlapWarning?: {
		existingTitle: string;
		overlapPct: number;
		existingStatus: string;
	};
	/** If true, this clip represents the full source video (no trimming). */
	isFullVideo?: boolean;
	/** If true, the user liked/approved this clip for a later generation step. */
	liked?: boolean;
	/**
	 * Transient provenance: the source file id this clip belongs to (matches
	 * SourceFileForClipping.id). Used to persist each clip back to its OWN
	 * transcript row and to attribute liked clips to the correct source video.
	 * Stripped before writing to the DB.
	 */
	sourceFileId?: string;
}

/**
 * Map a heuristic (non-LLM) DetectedSegment into the ClipIdea shape. Used as the
 * offline fallback on devices where neither the on-device model nor the cloud
 * worker can run — pause/sentence-boundary segments with synthesized metadata so
 * the rest of the pipeline (edit, like, generate) still works.
 */
function heuristicSegmentToClipIdea(seg: DetectedSegment): ClipIdea {
	const words = seg.text.trim().split(/\s+/).filter(Boolean);
	const title =
		words.slice(0, 8).join(" ") + (words.length > 8 ? "…" : "");
	const score01 = Math.max(0, Math.min(1, seg.score));
	const score10 = Math.round(score01 * 10);
	return {
		...seg,
		title: title || "Clip",
		reason: "Detected by pause/sentence-boundary heuristics (no AI model available).",
		hook_quality: score10,
		completeness: score10,
		engagement: score10,
		suggested_platform: "all",
		detection_method: "heuristic",
	};
}

async function sceneFramesForSource(
	file: SourceFileForClipping,
): Promise<unknown> {
	// A file on this computer: the scene lines come from the vision index kept
	// in this browser (objects, people, text on screen per two seconds).
	if (file.provider === "Local") {
		const { localSceneFrames } = await import("@/packages/actioneditor-editor/services/local-vision");
		return localSceneFrames(file.id);
	}
	try {
		const res = await fetch(
			`/api/external-transcripts?provider=${encodeURIComponent(file.provider)}&fileIds=${encodeURIComponent(file.id)}`,
			{ credentials: "same-origin" },
		);
		if (!res.ok) return [];
		const data = (await res.json()) as {
			items?: Record<string, { vision_frames?: unknown }>;
		};
		return data.items?.[file.id]?.vision_frames ?? [];
	} catch {
		return [];
	}
}

async function sceneLinesForLocalSpans(
	file: SourceFileForClipping,
	stored: unknown,
	spans: Array<{ start_sec: number; end_sec: number }>,
): Promise<unknown> {
	// A file on this computer has no box to describe its frames; the scorer
	// already holds the local index's scene lines through `visionFrames`.
	if (file.provider === "Local") return undefined;
	const { mergeVisionFrames, normalizeVisionFrames, timesInsideSpans } =
		await import("@/lib/vision/clip-fallback");
	const times = timesInsideSpans(spans, stored);
	const videoUrl = file.sourceUrl?.trim() ?? "";
	if (times.length === 0 || !videoUrl) return undefined;
	try {
		const { runClipTimeline } = await import("@/lib/vision/clip-run");
		const sampled = await runClipTimeline({
			videoUrl,
			times,
			keepImages: false,
			// What it captions is also saved as the file's searchable moments.
			file: { provider: file.provider, fileId: file.id, name: file.name },
		});
		const frames = mergeVisionFrames(stored, sampled.frames);
		if (sampled.frames.length > 0) {
			void fetch("/api/external-transcripts", {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: file.provider,
					providerFileId: file.id,
					filename: file.name,
					status: "done",
					visionFrames: normalizeVisionFrames(frames),
				}),
			}).catch(() => {});
		}
		return sampled.frames;
	} catch (err) {
		console.warn("[ClipIdeas] span timeline skipped", err);
		return undefined;
	}
}

/** Strip transient (non-persisted) fields before writing a clip to the DB. */
function stripClipForDb(clip: ClipIdea): Record<string, unknown> {
	// biome-ignore lint/correctness/noUnusedVariables: destructured purely to omit these transient fields from `rest`, which is what gets persisted.
	const { generatingSocialMeta, overlapWarning, sourceFileId, ...rest } = clip;
	return rest;
}

/**
 * Persist clips back to their source files, grouped by each clip's
 * `sourceFileId` (falling back to the primary source file when untagged), so
 * every file's transcript row holds only the clips that belong to it. This is
 * what keeps liked-clip attribution correct: a clip is only ever written under
 * the source video it came from — never smeared across all files. Returns the
 * per-file map of persisted (stripped) clips so hosts can mirror it in-session.
 */
async function persistClipsGroupedByFile(
	clips: ClipIdea[],
	sourceFiles: SourceFileForClipping[],
	clipAnalysisStatus: "done" | "partial" = "done",
): Promise<Record<string, unknown[]>> {
	const fallbackId = sourceFiles[0]?.id;
	const byFile = new Map<string, ClipIdea[]>();
	for (const c of clips) {
		const fid = c.sourceFileId || fallbackId;
		if (!fid) continue;
		const arr = byFile.get(fid);
		if (arr) arr.push(c);
		else byFile.set(fid, [c]);
	}

	const perFile: Record<string, unknown[]> = {};
	const jobs: Promise<unknown>[] = [];
	for (const [fileId, fileClips] of byFile) {
		const file = sourceFiles.find((f) => f.id === fileId);
		if (!file) continue;
		const clipsForDb = fileClips.map(stripClipForDb);
		perFile[fileId] = clipsForDb;
		// A file on this computer keeps its clip ideas in this browser.
		if (file.provider === "Local") {
			jobs.push(
				import("@/packages/actioneditor-editor/services/local-sources").then(({ setLocalSourceClipIdeas }) =>
					setLocalSourceClipIdeas(file.id, clipsForDb),
				),
			);
			continue;
		}
		jobs.push(
			fetch("/api/external-transcripts", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({
					provider: file.provider,
					providerFileId: file.id,
					filename: file.name,
					status: "done",
					clipAnalysis: clipsForDb,
					clipAnalysisStatus,
				}),
			}).catch((err) => console.warn("[ClipIdeas] Failed to persist clips:", err)),
		);
	}
	await Promise.allSettled(jobs);
	return perFile;
}

// ─── Platform Config ─────────────────────────────────────────────────────────

const PLATFORM_BADGES: Record<string, { label: string; cls: string; icon: string }> = {
	tiktok: { label: "TikTok", cls: "bg-pink-a3 text-pink-11", icon: "♪" },
	reels: { label: "Reels", cls: "bg-purple-a3 text-purple-11", icon: "◎" },
	shorts: { label: "Shorts", cls: "bg-red-a3 text-red-11", icon: "▶" },
	all: { label: "All", cls: "bg-blue-a3 text-blue-11", icon: "◆" },
};

// ─── Score Bar ───────────────────────────────────────────────────────────────

function ScoreBar({ label, score }: { label: string; score: number }) {
	const pct = Math.max(0, Math.min(100, score * 10));
	const color =
		score >= 8 ? "bg-green-9" : score >= 6 ? "bg-yellow-9" : score >= 4 ? "bg-orange-9" : "bg-red-9";

	return (
		<div className="flex items-center gap-1.5">
			<span className="text-1 text-gray-11 w-20 shrink-0">{label}</span>
			<div className="flex-1 h-1.5 bg-gray-a3 rounded-full overflow-hidden">
				<div
					className={`h-full rounded-full ${color} transition-all duration-300`}
					style={{ width: `${pct}%` }}
				/>
			</div>
			<span className="text-1 text-gray-11 w-4 text-right">{score}</span>
		</div>
	);
}

// ─── Format Helpers ──────────────────────────────────────────────────────────

function formatTime(sec: number): string {
	const m = Math.floor(sec / 60);
	const s = Math.round(sec % 60);
	return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatDuration(sec: number): string {
	const rounded = Math.round(sec);
	return rounded < 60 ? `${rounded}s` : `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

// ─── Social Meta Display ─────────────────────────────────────────────────────

function SocialMetaEditable({ meta, onUpdate }: { meta: SocialMeta; onUpdate?: (updated: SocialMeta) => void }) {
	const t = useTranslations("clipIdeas.social");
	const [copiedKey, setCopiedKey] = useState<string | null>(null);

	const copy = useCallback(async (text: string, key: string) => {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			const ta = document.createElement("textarea");
			ta.value = text;
			document.body.appendChild(ta);
			ta.select();
			document.execCommand("copy");
			document.body.removeChild(ta);
		}
		setCopiedKey(key);
		setTimeout(() => setCopiedKey(null), 2000);
	}, []);

	const updatePlatformField = useCallback(
		(platformIndex: number, field: keyof PlatformMeta, value: string | string[]) => {
			if (!onUpdate) return;
			const updated = {
				...meta,
				platforms: meta.platforms.map((p, i) =>
					i === platformIndex ? { ...p, [field]: value } : p,
				),
			};
			onUpdate(updated);
		},
		[meta, onUpdate],
	);

	return (
		<div className="mt-2 space-y-2">
			{meta.platforms.map((p, pIdx) => {
				const cfg = PLATFORM_BADGES[p.platform] ?? PLATFORM_BADGES.all;
				return (
					<div
						key={p.platform}
						className="border border-gray-a3 rounded-md p-2 bg-gray-a1"
					>
						<div className="flex items-center gap-1.5 mb-1.5">
							<span className={`text-1 px-1.5 py-0.5 rounded font-medium ${cfg.cls}`}>
								{cfg.icon} {cfg === PLATFORM_BADGES.all ? t("platformAll") : cfg.label}
							</span>
						</div>
						<div className="space-y-1">
							{/* Title — editable */}
							<div className="flex items-start gap-1">
								<span className="text-1 text-gray-11 shrink-0 w-12">{t("title")}</span>
								<input
									type="text"
									value={p.title}
									onChange={(e) => updatePlatformField(pIdx, "title", e.target.value)}
									className="text-1 text-gray-12 font-medium flex-1 bg-transparent border-b border-transparent hover:border-gray-a5 focus:border-blue-8 focus:outline-none transition-colors px-0.5 -mx-0.5 rounded-sm"
								/>
								<button
									type="button"
									onClick={() => copy(p.title, `${p.platform}-title`)}
									className={`text-1 px-1 rounded shrink-0 ${copiedKey === `${p.platform}-title` ? "text-green-11" : "text-gray-11 hover:text-gray-12"}`}
								>
									{copiedKey === `${p.platform}-title` ? "✓" : "⎘"}
								</button>
							</div>
							{/* Description — editable */}
							<div className="flex items-start gap-1">
								<span className="text-1 text-gray-11 shrink-0 w-12">{t("description")}</span>
								<textarea
									value={p.description}
									onChange={(e) => updatePlatformField(pIdx, "description", e.target.value)}
									rows={2}
									className="text-1 text-gray-11 flex-1 bg-transparent border border-transparent hover:border-gray-a5 focus:border-blue-8 focus:outline-none transition-colors px-0.5 -mx-0.5 rounded-sm resize-none"
								/>
								<button
									type="button"
									onClick={() => copy(p.description, `${p.platform}-desc`)}
									className={`text-1 px-1 rounded shrink-0 ${copiedKey === `${p.platform}-desc` ? "text-green-11" : "text-gray-11 hover:text-gray-12"}`}
								>
									{copiedKey === `${p.platform}-desc` ? "✓" : "⎘"}
								</button>
							</div>
							{/* Tags — editable as comma-separated */}
							{p.tags.length > 0 && (
								<div className="flex items-start gap-1">
									<span className="text-1 text-gray-11 shrink-0 w-12">{t("tags")}</span>
									<input
										type="text"
										value={p.tags.map((t) => `#${t}`).join(" ")}
										onChange={(e) => {
											const tags = e.target.value
												.split(/[\s,]+/)
												.map((t) => t.replace(/^#/, "").trim())
												.filter(Boolean);
											updatePlatformField(pIdx, "tags", tags);
										}}
										className="text-1 text-gray-11 flex-1 bg-transparent border-b border-transparent hover:border-gray-a5 focus:border-blue-8 focus:outline-none transition-colors px-0.5 -mx-0.5 rounded-sm"
									/>
									<button
										type="button"
										onClick={() =>
											copy(p.tags.map((t) => `#${t}`).join(" "), `${p.platform}-tags`)
										}
										className={`text-1 px-1 rounded shrink-0 ${copiedKey === `${p.platform}-tags` ? "text-green-11" : "text-gray-11 hover:text-gray-12"}`}
									>
										{copiedKey === `${p.platform}-tags` ? "✓" : "⎘"}
									</button>
								</div>
							)}
							{/* CTA — editable */}
							{p.call_to_action && (
								<div className="flex items-start gap-1">
									<span className="text-1 text-gray-11 shrink-0 w-12">{t("cta")}</span>
									<input
										type="text"
										value={p.call_to_action}
										onChange={(e) => updatePlatformField(pIdx, "call_to_action", e.target.value)}
										className="text-1 text-gray-11 italic flex-1 bg-transparent border-b border-transparent hover:border-gray-a5 focus:border-blue-8 focus:outline-none transition-colors px-0.5 -mx-0.5 rounded-sm"
									/>
								</div>
							)}
						</div>
					</div>
				);
			})}
			<p className="text-1 text-gray-11">
				{t("generatedBy", { by: meta.generated_by, time: new Date(meta.generated_at).toLocaleTimeString() })}
			</p>
		</div>
	);
}

// ─── Clip Card ───────────────────────────────────────────────────────────────

/**
 * A small dropdown listing past generations of a clip idea. Each row is a date
 * with one link per aspect ratio that opens that variant's template in the editor.
 */
function ClipGenerationsDropdown({
	generations,
	onOpenReview,
}: {
	generations: PanelClipGeneration[];
	/** When provided, ratio rows open the review panel instead of the template. */
	onOpenReview?: (item: ReviewQueueItem) => void;
}) {
	const t = useTranslations("clipIdeas.card");
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const totalVersions = generations.reduce((n, g) => n + g.ratios.length, 0);

	useEffect(() => {
		if (!open) return;
		const onClick = (e: MouseEvent) => {
			if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
		};
		document.addEventListener("mousedown", onClick);
		return () => document.removeEventListener("mousedown", onClick);
	}, [open]);

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
				className="text-10px px-2 py-0.5 rounded border border-indigo-6 bg-indigo-2 text-indigo-11 hover:bg-indigo-3 transition-colors flex items-center gap-1"
				title={t("generationsTitle")}
			>
				📼 {t("generatedCount", { count: totalVersions })} <span className="text-8px">{open ? "▲" : "▼"}</span>
			</button>
			{open && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: stopPropagation only, so a click in the popover does not reach the idea card underneath; its links and buttons are the controls
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: stopPropagation only, so a click in the popover does not reach the idea card underneath; its links and buttons are the controls
				<div
					className="absolute left-0 bottom-full mb-1 z-50 w-56 max-h-64 overflow-y-auto rounded-lg border border-gray-a5 bg-gray-1 shadow-xl py-1"
					onClick={(e) => e.stopPropagation()}
				>
					{generations.map((gen, gi) => (
						<div key={`${gen.date}-${gi}`} className="px-2 py-1.5 border-b border-gray-a3 last:border-b-0">
							<div className="text-10px text-gray-11 font-medium mb-1">
								{new Date(gen.date).toLocaleString(undefined, {
									month: "short",
									day: "numeric",
									hour: "numeric",
									minute: "2-digit",
								})}
							</div>
							<div className="flex flex-wrap gap-1">
								{gen.ratios.map((r) =>
									onOpenReview && r.item ? (
										<button
											key={r.templateId}
											type="button"
											onClick={(e) => {
												e.stopPropagation();
												setOpen(false);
												onOpenReview(r.item!);
											}}
											className="text-10px px-1.5 py-0.5 rounded border border-indigo-6 bg-indigo-2 text-indigo-11 hover:bg-indigo-3 transition-colors tabular-nums"
											title={t("reviewVersion", { ratio: r.label })}
										>
											{r.label}
										</button>
									) : (
										<a
											key={r.templateId}
											href={r.href}
											target="_blank"
											rel="noopener noreferrer"
											className="text-10px px-1.5 py-0.5 rounded border border-indigo-6 bg-indigo-2 text-indigo-11 hover:bg-indigo-3 transition-colors tabular-nums"
											title={t("openVersion", { ratio: r.label })}
										>
											{r.label}
										</a>
									),
								)}
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

function ClipCard({
	clip,
	index,
	onGenerateSocialMeta,
	onUpdateSocialMeta,
	onGenerateClip,
	onDismiss,
	onUpdateClipText,
	canGenerate,
	pipelineRunning,
	generateDisabled,
	generateDisabledTitle,
	touchFriendly,
	sourceWords,
	isSelected,
	onToggleSelect,
	generations,
	likeMode,
	onToggleLike,
	hideSocialMeta,
	onOpenReview,
	relatedContext,
	onSwapSlot,
	onUseRelated,
}: {
	clip: ClipIdea;
	index: number;
	/** Where this clip's file lives, for the related-moments list. Absent for a guest's library file. */
	relatedContext?: ClipRelatedContext;
	/** Play another of a joined idea's alternates in one of its slots. */
	onSwapSlot?: (idx: number, slot: number, option: number) => void;
	onUseRelated?: (idx: number, role: RelatedRole, item: RelatedNote) => string | undefined;
	onGenerateSocialMeta: (idx: number) => void;
	onUpdateSocialMeta?: (idx: number, meta: SocialMeta) => void;
	onGenerateClip?: (idx: number) => void;
	onDismiss?: (idx: number) => void;
	onUpdateClipText?: (idx: number, text: string, words: Array<{ text: string; start: number; end: number; deleted?: boolean }>, newBounds?: { start_sec?: number; end_sec?: number; startWordIdx?: number; endWordIdx?: number }) => void;
	canGenerate?: boolean;
	pipelineRunning?: boolean;
	/** Disable this clip's Generate button (e.g. WebCodecs unsupported for an export). */
	generateDisabled?: boolean;
	/** Tooltip explaining why Generate is disabled. */
	generateDisabledTitle?: string;
	/** Mobile/touch mode for the transcript editor (larger tap targets). */
	touchFriendly?: boolean;
	/** Full source transcript words for extracting clip-level words. */
	sourceWords?: Array<{ text: string; start: number; end: number }>;
	/** Whether this clip is selected for generation */
	isSelected?: boolean;
	/** Toggle selection callback */
	onToggleSelect?: (idx: number) => void;
	/** Past generations of this clip (grouped by date, each with aspect-ratio editor links). */
	generations?: PanelClipGeneration[];
	/** Show a thumbs-up Like toggle in place of the Generate button (generation deferred). */
	likeMode?: boolean;
	/** Toggle the liked/approved state of this clip. */
	onToggleLike?: (idx: number) => void;
	/** Hide the social-meta generation block (deferred to a later step). */
	hideSocialMeta?: boolean;
	/** Open a generated version in the review panel (from the Generated dropdown). */
	onOpenReview?: (item: ReviewQueueItem) => void;
}) {
	const t = useTranslations("clipIdeas.card");
	const [expanded, setExpanded] = useState(false);
	const [showSocialMeta, setShowSocialMeta] = useState(false);
	const cardSlots = useMemo(() => normalizeClipSlots(clip.slots), [clip.slots]);
	// A joined idea runs as long as its stretches together, not its body alone.
	const duration =
		Array.isArray(clip.spans) && clip.spans.length > 1
			? clip.spans.reduce((sum, s) => sum + Math.max(0, s.endSec - s.startSec), 0)
			: clip.end_sec - clip.start_sec;
	const platform = PLATFORM_BADGES[clip.suggested_platform] ?? PLATFORM_BADGES.all;
	const overallScore = Math.round(
		(clip.hook_quality + clip.completeness + clip.engagement) / 3,
	);

	return (
		<div className={`border rounded-lg transition-colors hover:border-gray-a5 ${
			clip.overlapWarning ? "border-amber-7 bg-amber-2/30" : "border-gray-a4 bg-gray-a1"
		}`}>
			{/* Header */}
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="w-full flex items-start justify-between px-3 py-2.5 text-left hover:bg-gray-a2 transition-colors rounded-t-[7px]"
			>
				<div className="flex-1 min-w-0">
					<div className="flex items-center gap-1.5 mb-0.5">
						{/* Selection checkbox */}
						{onToggleSelect && (
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									onToggleSelect(index);
								}}
								className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 transition-colors ${
									isSelected
										? "bg-emerald-9 border-emerald-8 text-white"
										: "border-gray-a6 hover:border-gray-a8"
								}`}
								title={isSelected ? t("deselect") : t("select")}
							>
								{isSelected && (
									<svg width="10" height="10" viewBox="0 0 10 10" fill="none">
										<path d="M2 5L4.5 7.5L8 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
									</svg>
								)}
							</button>
						)}
						<span className="text-1 text-gray-11 font-mono">#{index + 1}</span>
						<span className="text-2 text-gray-12 font-medium truncate">
							{clip.title}
						</span>
					</div>

					<div className="flex items-center gap-1.5 flex-wrap">
						{clip.isFullVideo ? (
							<span className="text-1 px-1.5 py-0.5 rounded font-medium bg-teal-3 text-teal-11">
								📌 {t("fullVideo")}
							</span>
						) : (
							<span className="text-1 text-gray-11 font-mono">
								{formatTime(clip.start_sec)} → {formatTime(clip.end_sec)}
							</span>
						)}
						{Array.isArray(clip.spans) && clip.spans.length > 1 && (
							<span
								className="text-1 px-1.5 py-0.5 rounded font-medium bg-violet-3 text-violet-11"
								title={clip.spans.map((s) => `${formatTime(s.startSec)} → ${formatTime(s.endSec)}`).join(", ")}
							>
								{t("joinedFrom", { count: clip.spans.length })}
							</span>
						)}
						<span className="text-1 px-1.5 py-0.5 rounded bg-gray-a3 text-gray-11 font-medium">
							{formatDuration(duration)}
						</span>
						<span className={`text-1 px-1.5 py-0.5 rounded font-medium ${platform.cls}`}>
							{platform.icon} {platform === PLATFORM_BADGES.all ? t("platformAll") : platform.label}
						</span>
						{!clip.isFullVideo && (
							<span
								className={`text-1 px-1.5 py-0.5 rounded font-bold ${
									overallScore >= 8
										? "bg-green-a3 text-green-11"
										: overallScore >= 6
											? "bg-yellow-a3 text-yellow-11"
											: "bg-orange-a3 text-orange-11"
								}`}
							>
								{overallScore}/10
							</span>
						)}
						{clip.overlapWarning && (
							<span className="text-1 px-1.5 py-0.5 rounded font-medium bg-amber-3 text-amber-11" title={t("overlapTitle", { pct: clip.overlapWarning.overlapPct, title: clip.overlapWarning.existingTitle })}>
								⚠ {t("overlap")}
							</span>
						)}
					</div>
				</div>
				<span className="text-2 text-gray-11 ml-2 mt-1">
					{expanded ? "▾" : "▸"}
				</span>
			</button>

			{/* Per-clip action buttons */}
			<div className={`flex items-center gap-0.5 px-2 py-1.5 border-t border-gray-a3 bg-gray-a1 ${expanded ? "" : "rounded-b-[7px]"}`}>
				{likeMode ? (
					onToggleLike && (
						<button
							type="button"
							onClick={(e) => { e.stopPropagation(); onToggleLike(index); }}
							className={`text-10px px-2 py-0.5 rounded border transition-colors flex items-center gap-1 ${
								clip.liked
									? "border-emerald-7 bg-emerald-3 text-emerald-12"
									: "border-gray-a4 bg-gray-a2 text-gray-11 hover:bg-gray-a3 hover:text-gray-12"
							}`}
							title={clip.liked ? t("likedTitle") : t("likeTitle")}
							aria-pressed={!!clip.liked}
						>
							<ThumbsUp
								size={11}
								className={clip.liked ? "fill-current" : ""}
							/>
							{clip.liked ? t("liked") : t("like")}
						</button>
					)
				) : (
					canGenerate && onGenerateClip && (
						<button
							type="button"
							onClick={(e) => { e.stopPropagation(); onGenerateClip(index); }}
							disabled={pipelineRunning || generateDisabled}
							className="text-10px px-2 py-0.5 rounded border border-emerald-6 bg-emerald-2 text-emerald-11 hover:bg-emerald-3 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1"
							title={generateDisabled ? (generateDisabledTitle ?? t("generateUnavailable")) : t("generateTitle")}
						>
							🎬 {t("generate")}
						</button>
					)
				)}
				{generations && generations.length > 0 && (
					<ClipGenerationsDropdown generations={generations} onOpenReview={onOpenReview} />
				)}
				<div className="flex-1" />
				{onDismiss && (
					<button
						type="button"
						onClick={(e) => { e.stopPropagation(); onDismiss(index); }}
						className="text-10px px-1.5 py-0.5 rounded text-gray-11 hover:text-red-11 hover:bg-red-2 transition-colors"
						title={t("dismissTitle")}
					>
						✕ {t("dismiss")}
					</button>
				)}
			</div>

			{/* Expanded details */}
			{expanded && (
				<div className="border-t border-gray-a3 px-3 py-2.5 space-y-2 rounded-b-[7px]">
					{/* Overlap warning banner */}
					{clip.overlapWarning && (
						<div className="px-2.5 py-2 rounded-md bg-amber-2 border border-amber-6 text-10px text-amber-12 space-y-0.5">
							<p className="font-medium">⚠ {t("overlapExisting", { pct: clip.overlapWarning.overlapPct })}</p>
							<p className="text-amber-11">
								&quot;{clip.overlapWarning.existingTitle}&quot; ({clip.overlapWarning.existingStatus})
							</p>
							<p className="text-amber-11 italic">{t("overlapIntentional")}</p>
						</div>
					)}
					{/* Reason */}
					<p className="text-2 text-gray-11 italic">&quot;{clip.reason}&quot;</p>
					{cardSlots && onSwapSlot && (
						<div className="-mx-3">
							<ClipSlots
								slots={cardSlots}
								disabled={pipelineRunning}
								onSwap={(slot, option) => onSwapSlot(index, slot, option)}
							/>
						</div>
					)}
					{relatedContext && !clip.isFullVideo && (
						<div className="-mx-3">
							<ClipRelated
								context={relatedContext}
								startSec={clip.start_sec}
								endSec={clip.end_sec}
								onUseAs={onUseRelated && !pipelineRunning ? (role, item) => onUseRelated(index, role, item) : undefined}
							/>
						</div>
					)}

					{/* Score breakdown — hidden for full video clips */}
					{!clip.isFullVideo && (
						<div className="space-y-1">
							<ScoreBar label={t("scoreHook")} score={clip.hook_quality} />
							<ScoreBar label={t("scoreComplete")} score={clip.completeness} />
							<ScoreBar label={t("scoreEngage")} score={clip.engagement} />
						</div>
					)}

					{/* Editable word-level transcript */}
					{(() => {
						// Priority: persisted editedWords > source words by index > source words by time range > text split fallback
						let clipWords: ClipWord[];
						let resolvedStartIdx = clip.startWordIdx;
						let resolvedEndIdx = clip.endWordIdx;

						if (clip.editedWords && clip.editedWords.length > 0) {
							clipWords = clip.editedWords;
						} else if (sourceWords && clip.startWordIdx != null && clip.endWordIdx != null) {
							clipWords = sourceWords.slice(clip.startWordIdx, clip.endWordIdx).map((w) => ({
								text: w.text,
								start: w.start,
								end: w.end,
							}));
						} else if (sourceWords && sourceWords.length > 0 && clip.start_sec != null && clip.end_sec != null) {
							// Self-heal: find words by time range when indices are missing (legacy clips)
							const matched = sourceWords.reduce<{ word: { text: string; start: number; end: number }; idx: number }[]>(
								(acc, w, idx) => {
									if (w.end > clip.start_sec - 0.5 && w.start < clip.end_sec + 0.5) {
										acc.push({ word: w, idx });
									}
									return acc;
								},
								[],
							);
							if (matched.length > 0) {
								resolvedStartIdx = matched[0].idx;
								resolvedEndIdx = matched[matched.length - 1].idx + 1;
								clipWords = matched.map(({ word: w }) => ({ text: w.text, start: w.start, end: w.end }));
							} else {
								clipWords = [];
							}
						} else if (clip.text) {
							clipWords = clip.text.split(/\s+/).filter(Boolean).map((word, i, arr) => {
								const dur = clip.end_sec - clip.start_sec;
								const perWord = dur / arr.length;
								return {
									text: word,
									start: clip.start_sec + i * perWord,
									end: clip.start_sec + (i + 1) * perWord,
								};
							});
						} else {
							clipWords = [];
						}

						if (clipWords.length === 0) return null;

						return (
							<ClipTranscriptEditor
								words={clipWords}
								onChange={(updatedWords, newText, newBounds) => {
									onUpdateClipText?.(index, newText, updatedWords, newBounds);
								}}
								sourceWords={sourceWords}
								startWordIdx={resolvedStartIdx}
								endWordIdx={resolvedEndIdx}
								touchFriendly={touchFriendly}
							/>
						);
					})()}

					{/* Social Meta (deferred to a later step when hideSocialMeta) */}
					{!hideSocialMeta && (
					<div className="mt-2 pt-2 border-t border-gray-a3">
						{clip.socialMeta ? (
							<>
								<button
									type="button"
									onClick={() => setShowSocialMeta(!showSocialMeta)}
									className="text-2 text-gray-12 font-medium hover:text-gray-12 transition-colors"
								>
									{showSocialMeta ? "▾" : "▸"} {t("socialCopy")}
								</button>
								{showSocialMeta && (
									<SocialMetaEditable meta={clip.socialMeta} onUpdate={(updated) => onUpdateSocialMeta?.(index, updated)} />
								)}
							</>
						) : (
							<button
								type="button"
								onClick={() => onGenerateSocialMeta(index)}
								disabled={clip.generatingSocialMeta}
								className={`text-2 px-2.5 py-1 rounded-md border transition-colors ${
									clip.generatingSocialMeta
										? "bg-blue-a3 text-blue-11 border-blue-a5"
										: "bg-gray-a2 text-gray-11 border-gray-a4 hover:bg-gray-a3 hover:text-gray-12"
								} disabled:opacity-70`}
							>
								{clip.generatingSocialMeta
									? `◔ ${t("generatingSocial")}`
									: `✦ ${t("generateSocial")}`}
							</button>
						)}
					</div>
					)}
				</div>
			)}
		</div>
	);
}

// ─── Main Panel ──────────────────────────────────────────────────────────────

export function ClipIdeasPanel({
	sourceFiles,
	pipelineId,
	sourceVideoUrl,
	sourceVideoName,
	subtitleSettings,
	subtitlesByPlatform,
	reframeSettings,
	targetPlatforms,
	aiSettings,
	requiredTextRules,
	minClipLength,
	maxClipLength,
	ideasPerRun = 5,
	brandIdeasPerRun,
	clipLengthByPlatform,
	videoGenerationEnabled = true,
	onAddAsIsClipRef,
	controllerRef,
	onControllerStateChange,
	onClipsPersisted,
	onIdeasGenerated,
	resultsOnly = false,
	likeMode = false,
	hideSocialMeta = false,
	onOpenReview,
}: {
	sourceFiles: SourceFileForClipping[];
	pipelineId?: string;
	sourceVideoUrl?: string;
	sourceVideoName?: string;
	/** Effective all-scope (pipeline default) caption style; `enabled` gates burn-in. */
	subtitleSettings?: SubtitleSettings;
	/** Per-platform caption overrides (resolved per clip by suggested platform). */
	subtitlesByPlatform?: Record<string, SubtitleSettings>;
	reframeSettings?: import("@/lib/pipeline/pipeline-settings").ReframeSettings;
	/** If set, only generate social meta for these platforms (from default publishing profiles). */
	targetPlatforms?: string[];
	/** AI settings from pipeline generation config. */
	aiSettings?: import("@/lib/pipeline/pipeline-settings").AISettings;
	/** Required text rules from pipeline generation config. */
	requiredTextRules?: import("@/lib/pipeline/pipeline-settings").RequiredTextRule[];
	/** Minimum clip length in seconds (widened-net min). Default: 10 */
	minClipLength?: number;
	/** Maximum clip length in seconds (widened-net max). Default: 90 */
	maxClipLength?: number;
	/** How many ideas (template groups) one generate pass should keep. */
	ideasPerRun?: number;
	/** Ideas this pass. Omit = ideasPerRun. */
	brandIdeasPerRun?: number;
	/** Per-platform clip length ranges for posting eligibility. */
	clipLengthByPlatform?: Record<string, { min?: number; max?: number }>;
	/** When false (Video Generation toggle off), clip-generation actions are disabled. Default: true. */
	videoGenerationEnabled?: boolean;
	/** Ref that parent can use to call addAsIsClip from outside. */
	onAddAsIsClipRef?: React.MutableRefObject<((file: SourceFileForClipping) => void) | null>;
	/** Ref populated with imperative model/analysis actions for external hosts. */
	controllerRef?: React.MutableRefObject<ClipIdeasController | null>;
	/** Called whenever the panel's model/analysis state changes. */
	onControllerStateChange?: (state: ClipIdeasControllerState) => void;
	/** Called after clips are persisted (like/unlike, edit, dismiss, social meta,
	 *  analysis) so an external host (the pipeline drawer) can keep its own
	 *  cached clip analysis — and the Generate tab's liked-clips list — in sync
	 *  in-session, without waiting for a refetch. Receives a per-source-file map
	 *  of the persisted clips (fileId → clips), matching how they were written to
	 *  the DB, so attribution stays correct. */
	onClipsPersisted?: (clipsByFileId: Record<string, unknown[]>) => void;
	/** Fired when Generate Ideas (or the heuristic fallback) finishes a full pass. */
	onIdeasGenerated?: (clipsByFileId: Record<string, unknown[]>) => void;
	/** Hide the model/analyze controls + batch generate footer; render only the clip-card list.
	 *  Used when an external control (e.g. the pipeline drawer) already drives the model. */
	resultsOnly?: boolean;
	/** Replace the per-clip Generate button with a thumbs-up Like toggle (generation deferred). */
	likeMode?: boolean;
	/** Hide per-clip social-meta generation (deferred to a later step). */
	hideSocialMeta?: boolean;
	/** Open a generated version in the review panel (from the per-clip Generated dropdown). */
	onOpenReview?: (item: ReviewQueueItem) => void;
}) {
	// Without account storage there is no queue or account templates: clips are made on this device.
	// Without account libraries there are no queue rows or past generations to read.
	const savesToAccount = getEditorHost().storage.account;
	const readsAccount = getEditorHost().libraries.account;
	const t = useTranslations("clipIdeas.panel");
	const phaseLabel = (phase: string) =>
		t.has(`phases.${phase}` as never) ? t(`phases.${phase}` as never) : phase.replace(/-/g, " ");
	// Client export capabilities — hard-gate when WebCodecs is missing, soft-warn on mobile/low tier.
	const exportCaps = useExportCapabilities();
	// Prefer cloud offload when the device can't safely run the model locally
	// (mobile webviews OOM-crash the in-browser LLM). Settled once caps are ready.
	// The account's own AI key answers clipping in this tab: nothing loads on this
	// device (a phone included) and nothing is handed to the cloud worker.
	const clippingKey = useOwnKeyChoice("clipping");
	// The Claude artifact has no server: Claude finds the moments, on a phone too.
	const useCloudOffload = exportCaps.ready && exportCaps.isMobile && !clippingKey && !isClaudeArtifact();

	// Resolve the effective caption style for a clip: the clip's suggested
	// platform override wins, else the all-scope default. Returns undefined when
	// captions are disabled for that clip.
	const resolveSubtitles = useCallback(
		(suggestedPlatform?: string): SubtitleSettings | undefined => {
			const p =
				suggestedPlatform && suggestedPlatform !== "all" ? suggestedPlatform : undefined;
			const resolved = (p && subtitlesByPlatform?.[p]) || subtitleSettings;
			return resolved?.enabled ? resolved : undefined;
		},
		[subtitlesByPlatform, subtitleSettings],
	);

	// Effective clip-length range (widened net) used for detection + defaults.
	const clipLengthRange = useMemo(
		() => ({ min: minClipLength ?? 10, max: maxClipLength ?? 90 }),
		[minClipLength, maxClipLength],
	);

	// Filter target platforms to those whose length range contains the clip's
	// duration (posting eligibility). Falls back to the full list if none match.
	const eligiblePlatformsFor = useCallback(
		(durationSec: number): string[] | undefined => {
			if (!targetPlatforms?.length) return targetPlatforms;
			const filtered = targetPlatforms.filter((p) => {
				const range = clipLengthByPlatform?.[p];
				const min = range?.min ?? clipLengthRange.min;
				const max = range?.max ?? clipLengthRange.max;
				return durationSec >= min && durationSec <= max;
			});
			return filtered.length ? filtered : targetPlatforms;
		},
		[targetPlatforms, clipLengthByPlatform, clipLengthRange],
	);

	const anySubtitleEnabled = useMemo(
		() =>
			!!subtitleSettings?.enabled ||
			Object.values(subtitlesByPlatform ?? {}).some((s) => s?.enabled),
		[subtitleSettings, subtitlesByPlatform],
	);
	const videoEffectsEnabled = !!(anySubtitleEnabled || reframeSettings?.enabled);

	const [engineStatus, setLlmStatus] = useState<LLMStatus>("unloaded");
	// A key is always ready: no gate below waits for a model on this device.
	const llmStatus: LLMStatus = clippingKey ? "ready" : engineStatus;
	// The picker writes the clipping task preference — the same value
	// `ensureModelForTask("clipping")` loads. Local state used to drift from
	// that store, so Generate settings could show one model and always load
	// another (the category default).
	const clippingPref = useSettingsStore((s) => s.taskModelPreferences.clipping);
	const setTaskModelPreference = useSettingsStore((s) => s.setTaskModelPreference);
	const selectedBackend = browserBackend(clippingPref.backendId);
	const selectedModelId = getModelsForBackend(selectedBackend).some(
		(m) => m.id === clippingPref.modelId,
	)
		? clippingPref.modelId
		: defaultModelIdForBackend(selectedBackend);
	const applyClippingModel = useCallback(
		(backend: LLMBackendId, modelId: string, opts?: { picked?: boolean }) => {
			// The person picked a registered backend's model (a plugin's,
			// lib/llm/backends/registry.ts) for clipping in the shared picker. This
			// panel's own backend and model are catalog ones, a stand-in beside that
			// choice: the writes this panel makes on its own (before a load, after
			// one, the device defaults) would replace what the person picked, so
			// only a pick made here (`picked`) goes through.
			if (!opts?.picked) {
				const pref = useSettingsStore.getState().browserAi;
				if (pref && isRegisteredBackendChoice(resolveLlmChoice("clipping", { pref }))) return;
			}
			const nextBackend = browserBackend(backend);
			const models = getModelsForBackend(nextBackend);
			const nextId = models.some((m) => m.id === modelId)
				? modelId
				: defaultModelIdForBackend(nextBackend);
			setTaskModelPreference("clipping", nextId, nextBackend);
		},
		[setTaskModelPreference],
	);
	const [customGgufUrl, setCustomGgufUrl] = useState("");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [loadProgress, setLoadProgress] = useState({ pct: 0, msg: "" });
	// Short note when the engine self-healed at load time (backend fallback or
	// f16 -> f32 variant swap for GPUs without shader-f16).
	const [llmNotice, setLlmNotice] = useState<string | null>(null);
	// Whether the AI feature can run at all (wllama-CPU via WASM, or WebLLM via
	// WebGPU). Kept null until probed. Distinct from raw WebGPU support below.
	const [llmAvailable, setLlmAvailable] = useState<boolean | null>(null);
	// Raw WebGPU support — gates the WebLLM backend specifically. When false we
	// steer to wllama (CPU) and disable the WebLLM tab.
	const [webgpuSupported, setWebgpuSupported] = useState<boolean | null>(null);
	const [prefsLoaded, setPrefsLoaded] = useState(false);
	const [savingPrefs, setSavingPrefs] = useState(false);

	// The style line from the Research list this pipeline steers with, built in this browser.
	const [steerHint, setSteerHint] = useState("");

	const [analyzing, setAnalyzing] = useState(false);
	const [analysisProgress, setAnalysisProgress] = useState({ done: 0, total: 0 });
	const [clips, setClips] = useState<ClipIdea[]>([]);
	const [analysisError, setAnalysisError] = useState<string | null>(null);
	const [clipsPersisted, setClipsPersisted] = useState(false);
	const [clipSearchQuery, setClipSearchQuery] = useState("");

	/** Max candidates to present to the LLM (fits within context window) */
	const MAX_CANDIDATE_POOL = 100;

	/** Eligible clips = those NOT already generated (no high-overlap warning) */
	const eligibleClips = useMemo(() => {
		return clips
			.map((c, i) => ({ clip: c, originalIndex: i }))
			.filter(({ clip }) => {
				// Skip clips with >50% overlap with existing generated clips
				if (clip.overlapWarning && clip.overlapWarning.overlapPct > 50) return false;
				return true;
			});
	}, [clips]);

	/** How many clips are available for selection */
	const eligibleCount = eligibleClips.length;

	// ── Clip selection state ──────────────────────────────────────────
	// Selected clip indices for selective generation. When empty, all clips are eligible.
	const [selectedClipIndices, setSelectedClipIndices] = useState<Set<number>>(new Set());
	const [selectBestCount, setSelectBestCount] = useState<number>(10);
	const [selectingBest, setSelectingBest] = useState(false);

	/** Toggle a single clip's selection */
	const toggleClipSelection = useCallback((index: number) => {
		setSelectedClipIndices((prev) => {
			const next = new Set(prev);
			if (next.has(index)) next.delete(index);
			else next.add(index);
			return next;
		});
	}, []);

	/** Select all clips */
	const selectAllClips = useCallback(() => {
		setSelectedClipIndices(new Set(clips.map((_, i) => i)));
	}, [clips]);

	/** Deselect all clips */
	const deselectAllClips = useCallback(() => {
		setSelectedClipIndices(new Set());
	}, []);

	/** Score-based fallback: pick top N by composite score, skipping generated clips */
	const selectBestByScore = useCallback((count: number) => {
		const n = Math.min(count, eligibleCount);
		if (n <= 0) return;
		const sorted = [...eligibleClips]
			.map((e) => ({ ...e, score: e.clip.score ?? ((e.clip.hook_quality + e.clip.completeness + e.clip.engagement) / 3) }))
			.sort((a, b) => b.score - a.score);
		setSelectedClipIndices(new Set(sorted.slice(0, n).map((s) => s.originalIndex)));
	}, [eligibleClips, eligibleCount]);

	/** Select best N clips — uses AI model for diversity-aware selection, falls back to score sort */
	const handleSelectBest = useCallback(async () => {
		const count = Math.min(selectBestCount, eligibleCount);
		if (count <= 0) return;

		setSelectingBest(true);

		try {
			const engine = BrowserLLMEngine.getInstance();

			// Load model if not ready
			if (llmStatus !== "ready") {
				if (llmAvailable === false) {
					selectBestByScore(count);
					return;
				}
				try {
					const effectiveUrl = selectedBackend === "wllama" && customGgufUrl.trim()
						? customGgufUrl.trim()
						: undefined;

					if (!effectiveUrl) applyClippingModel(selectedBackend, selectedModelId);
					// Through the shared session so the ledger counts the load; a custom
					// GGUF rides on the model variant.
					const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
					const lease = await acquireLlm({
						task: "clipping",
						...(effectiveUrl
							? { modelId: selectedModelId, backendId: "wllama" as const, customGgufUrl: effectiveUrl }
							: {}),
						reason: "select best clips",
						onProgress: (pct, msg) => {
							setLoadProgress({ pct: Math.round(pct * 100), msg });
						},
					});
					lease.release();
					setLlmNotice(engine.notice);
				} catch (err) {
					console.warn("[ClipIdeas] Failed to load AI model for selection, falling back to score:", err);
					selectBestByScore(count);
					return;
				}
			}

			// Build candidate pool from eligible clips (no already-generated ones).
			// Sort by score first, then take up to MAX_CANDIDATE_POOL.
			// If there are more eligible clips than the pool size, randomly sample
			// so repeated runs surface different candidates.
			let poolEntries: typeof eligibleClips;
			if (eligibleClips.length <= MAX_CANDIDATE_POOL) {
				poolEntries = [...eligibleClips];
			} else {
				// Take the top half by score for quality, randomly sample the rest
				// for variety across repeated runs.
				const scored = [...eligibleClips]
					.map((e) => ({ ...e, score: e.clip.score ?? ((e.clip.hook_quality + e.clip.completeness + e.clip.engagement) / 3) }))
					.sort((a, b) => b.score - a.score);

				const guaranteedSlots = Math.floor(MAX_CANDIDATE_POOL * 0.6); // top 60% by score
				const randomSlots = MAX_CANDIDATE_POOL - guaranteedSlots;

				const guaranteed = scored.slice(0, guaranteedSlots);
				const rest = scored.slice(guaranteedSlots);

				// Fisher-Yates shuffle on the rest, take randomSlots
				for (let i = rest.length - 1; i > 0; i--) {
					const j = Math.floor(Math.random() * (i + 1));
					[rest[i], rest[j]] = [rest[j], rest[i]];
				}
				const randomPicks = rest.slice(0, randomSlots);

				poolEntries = [...guaranteed, ...randomPicks];
			}

			const candidatePool = poolEntries.map((e: { clip: ClipIdea; originalIndex: number; score?: number }) => ({
				clip: e.clip,
				originalIndex: e.originalIndex,
				score: e.clip.score ?? ((e.clip.hook_quality + e.clip.completeness + e.clip.engagement) / 3),
			}));

			// Build compact summaries — truncate titles, use short format
			const clipSummaries = candidatePool.map((entry: { clip: ClipIdea; score: number }, poolIdx: number) => {
				const c = entry.clip;
				const dur = Math.round(c.end_sec - c.start_sec);
				const title = c.title.length > 50 ? c.title.slice(0, 47) + "…" : c.title;
				const sc = Math.round(entry.score);
				const plat = c.suggested_platform === "tiktok" ? "TT"
					: c.suggested_platform === "youtube_shorts" ? "YS"
					: c.suggested_platform === "instagram_reels" ? "IG"
					: c.suggested_platform === "twitter" ? "TW"
					: c.suggested_platform?.slice(0, 2)?.toUpperCase() ?? "—";
				return `${poolIdx + 1}."${title}" ${dur}s ${plat} ${sc}/10`;
			}).join("\n");

			const prompt = `Pick the best ${count} clips from ${candidatePool.length} candidates for social media.
Goals: high quality, diverse topics, varied platforms, good length mix.

${clipSummaries}

JSON array of numbers (1-indexed). Example: [3,7,1]
Exactly ${count} numbers:`;

			// The account's own key when it answers clipping; otherwise the model loaded above.
			const { acquireOwnKeyLlm } = await import("@/lib/browser-ai/llm-session");
			const keyLease = await acquireOwnKeyLlm("clipping", undefined, { ask: true });
			let response: string;
			try {
				response = await (keyLease ?? engine).complete(prompt, {
					maxTokens: 200,
					temperature: 0.2,
					systemPrompt: "Return only a JSON array of integers.",
				});
			} finally {
				keyLease?.release();
			}

			// Parse the response — extract JSON array
			const jsonMatch = response.match(/\[[\d,\s]+\]/);
			if (jsonMatch) {
				const poolIndices: number[] = JSON.parse(jsonMatch[0]);
				// Map pool indices (1-indexed) back to original clip indices
				const valid = poolIndices
					.map((n) => n - 1)
					.filter((n) => n >= 0 && n < candidatePool.length)
					.map((poolIdx) => candidatePool[poolIdx].originalIndex);

				if (valid.length > 0) {
					setSelectedClipIndices(new Set(valid.slice(0, count)));
					console.log(`[ClipIdeas] AI selected ${valid.length} clips from pool of ${candidatePool.length} (${eligibleCount} eligible, ${clips.length - eligibleCount} already generated):`, valid.map((i) => clips[i].title));
					return;
				}
			}

			// If parsing failed, fall back to score
			console.warn("[ClipIdeas] AI response didn't parse, falling back to score sort:", response);
			selectBestByScore(count);
		} catch (err) {
			console.warn("[ClipIdeas] AI selection failed, falling back to score:", err);
			selectBestByScore(count);
		} finally {
			setSelectingBest(false);
		}
	}, [clips, selectBestCount, llmStatus, llmAvailable, selectedBackend, selectedModelId, customGgufUrl, selectBestByScore, applyClippingModel]);

	// Derived: how many clips will be generated
	const clipsToGenerate = selectedClipIndices.size > 0
		? clips.filter((_, i) => selectedClipIndices.has(i))
		: clips;
	const generateCount = clipsToGenerate.length;

	// Partial analysis state for crash recovery / resume
	const [partialAnalysis, setPartialAnalysis] = useState<{
		chunksDone: number;
		chunksTotal: number;
	} | null>(null);

	// Auto-clip pipeline state
	const [pipelineRunning, setPipelineRunning] = useState(false);
	const [pipelineProgress, setPipelineProgress] = useState<AutoClipProgress | null>(null);
	// Clips currently being generated on OTHER devices/tabs for this pipeline,
	// so the user understands work is being split across their computers.
	const [otherDeviceClips, setOtherDeviceClips] = useState<
		Array<{ id: string; clip_title?: string; status: string; claimed_by?: string }>
	>([]);
	const userId = useInternalUserId();

	// Fetch in-progress (claimed) clips owned by other devices. Called on mount
	// and while the page is on screen.
	const pollOtherDeviceClips = useCallback(async () => {
		if (!readsAccount) return;
		try {
			const params = new URLSearchParams({ status: "trimming,pending" });
			if (pipelineId) params.set("pipelineId", pipelineId);
			const res = await fetch(`/api/pipeline-queue?${params.toString()}`, { credentials: "include" });
			if (!res.ok) return;
			const data = await res.json();
			const myDevice = getDeviceId();
			const others = ((data.items ?? []) as Array<{ id: string; clip_title?: string; status: string; claimed_by?: string }>)
				.filter((it) => it.claimed_by && it.claimed_by !== myDevice)
				.map((it) => ({ id: it.id, clip_title: it.clip_title, status: it.status, claimed_by: it.claimed_by }));
			setOtherDeviceClips(others);
		} catch {
			/* transient: the next read will refresh */
		}
	}, [readsAccount, pipelineId]);

	useEffect(() => {
		if (!pipelineId) {
			setSteerHint("");
			return;
		}
		let cancelled = false;
		const read = () => {
			void steerLineForPipeline(pipelineId).then((line) => {
				if (!cancelled) setSteerHint(line);
			});
		};
		read();
		window.addEventListener(CLIP_STEER_CHANGED_EVENT, read);
		return () => {
			cancelled = true;
			window.removeEventListener(CLIP_STEER_CHANGED_EVENT, read);
		};
	}, [pipelineId]);

	useEffect(() => {
		if (readsAccount) pollOtherDeviceClips();
	}, [readsAccount, pollOtherDeviceClips]);
	useVisiblePoll(pollOtherDeviceClips, OTHER_DEVICE_CLIPS_POLL_MS, Boolean(readsAccount));

	usePagePresence({ userId, isGenerating: () => pipelineRunning });

	// Local progress -> setPipelineProgress, and what this device is doing
	// goes on its presence row (push-on-change).
	const onLocalProgress = useCallback((info: AutoClipProgress) => {
		setPipelineProgress(info);
		reportDeviceActivity(clipPhaseToActivity(info.phase));
	}, []);

	// Reflect run state as device activity: a generic label on start (refined by
	// the progress handler above) and a clean idle when generation stops or the
	// panel unmounts, covering paths that don't emit a terminal progress frame.
	useEffect(() => {
		if (pipelineRunning) reportDeviceActivity("Generating clips");
		else reportDeviceActivity(null);
		return () => reportDeviceActivity(null);
	}, [pipelineRunning]);

	const [pipelineResult, setPipelineResult] = useState<AutoClipResult | null>(null);
	/** Clips a guest made: templates saved on this device, one per idea. */
	const [localMade, setLocalMade] = useState<{
		made: Array<{ id: string; name: string; href: string }>;
		failed: Array<{ title: string; error: string }>;
	} | null>(null);
	const pipelineAbortRef = useRef<AbortController | null>(null);
	// Synchronous guard against a double-click firing two single-clip generates
	// before the pipelineRunning state update lands (React batches state).
	const singleGenBusyRef = useRef(false);

	// Duplicate-clip warning modal: set when a manual single-clip Generate would
	// recreate a clip that was already produced or is in-flight on another
	// device. The user can Cancel or "Recreate anyway" (creates a separate clip).
	const [duplicateWarning, setDuplicateWarning] = useState<{
		index: number;
		clipTitle: string;
		conflict: NonNullable<ClipConflict>;
	} | null>(null);

	// Existing pipeline_queue items for duplicate detection
	const [existingQueueItems, setExistingQueueItems] = useState<Array<{
		start_sec: number;
		end_sec: number;
		clip_title: string;
		status: string;
		providerFileId?: string | null;
		source_video_url?: string | null;
		gen_start_sec?: number | null;
		gen_end_sec?: number | null;
	}>>([]);

	// Richer pipeline_queue rows used to surface past generations (per aspect
	// ratio) of each clip idea in a dropdown of editor links.
	const [generationRows, setGenerationRows] = useState<ClipGenerationRow[]>([]);
	// Full pipeline_queue rows keyed by template_id, so the per-clip Generated
	// dropdown can open a generation in the review panel.
	const [reviewItemsByTemplateId, setReviewItemsByTemplateId] = useState<
		Map<string, ReviewQueueItem>
	>(() => new Map());

	const initRef = useRef(false);
	// True when the user had a saved model preference (so we don't override it
	// with the mobile-safe default).
	const hadSavedModelRef = useRef(false);
	// Ensures the mobile-safe default is applied at most once.
	const mobileDefaultAppliedRef = useRef(false);
	// Ensures the post-reload auto-resume assessment runs at most once per mount.
	const autoResumeAttemptedRef = useRef(false);

	// ── Add As-Is Clip (full video, no trimming) ─────────────────────────

	const handleAddAsIsClip = useCallback((file: SourceFileForClipping) => {
		if (!videoGenerationEnabled) {
			console.warn("[ClipIdeas] Video Generation is disabled — enable it in Generation Settings.");
			return;
		}
		// Compute duration from transcript words or metadata
		let durationSec = file.durationSec ?? null;
		if (!durationSec && file.words && file.words.length > 0) {
			// Fall back to last word's end time
			durationSec = file.words[file.words.length - 1].end;
		}
		if (!durationSec) {
			console.warn("[ClipIdeas] Cannot add as-is clip — no duration available. Transcribe the file first.");
			return;
		}

		// Derive a clean title from the filename
		const baseName = file.name.replace(/\.[^.]+$/, "").replace(/[_-]/g, " ");
		const clipTitle = `${baseName} (Full Video)`;

		// Build the full transcript text
		const text = file.transcriptText || (file.words ?? []).map((w) => w.text).join(" ");

		const asIsClip: ClipIdea = {
			start_sec: 0,
			end_sec: durationSec,
			title: clipTitle,
			text,
			score: 0,
			word_count: file.words?.length ?? text.split(/\s+/).length,
			hook_quality: 0,
			completeness: 0,
			engagement: 0,
			reason: "Full source video — posted as-is without clipping.",
			suggested_platform: "all",
			detection_method: "manual",
			isFullVideo: true,
			generatingSocialMeta: false,
			sourceFileId: file.id,
		};

		// Check if already added
		const alreadyExists = clips.some(
			(c) => c.isFullVideo && c.title === clipTitle,
		);
		if (alreadyExists) {
			console.log("[ClipIdeas] As-is clip already exists:", clipTitle);
			return;
		}

		setClips((prev) => [asIsClip, ...prev]);
		console.log(`[ClipIdeas] Added as-is clip: "${clipTitle}" (${durationSec.toFixed(1)}s)`);
	}, [clips, videoGenerationEnabled]);

	// Expose addAsIsClip to parent via ref
	useEffect(() => {
		if (onAddAsIsClipRef) {
			onAddAsIsClipRef.current = handleAddAsIsClip;
		}
		return () => {
			if (onAddAsIsClipRef) {
				onAddAsIsClipRef.current = null;
			}
		};
	}, [handleAddAsIsClip, onAddAsIsClipRef]);


	// Probe capabilities on mount: whether AI can run at all (WASM or WebGPU),
	// and WebGPU support specifically (for backend steering).
	useEffect(() => {
		isLLMAvailable().then(setLlmAvailable);
		BrowserLLMEngine.getInstance().isWebGPUAvailable().then(setWebgpuSupported);
		// Asked again when a key starts or stops answering clipping: a key needs nothing from this device.
	}, [clippingKey]);

	// When WebGPU is unavailable, WebLLM can't run — steer to wllama (CPU).
	useEffect(() => {
		if (webgpuSupported !== false) return;
		if (selectedBackend === "webllm") {
			const wllamaModels = getModelsForBackend("wllama");
			const nextId = wllamaModels.some((m) => m.id === selectedModelId)
				? selectedModelId
				: defaultModelIdForBackend("wllama");
			applyClippingModel("wllama", nextId);
		}
	}, [webgpuSupported, selectedBackend, selectedModelId, applyClippingModel]);

	// Subscribe to LLM engine status
	useEffect(() => {
		const engine = BrowserLLMEngine.getInstance();
		return engine.subscribe((status) => {
			setLlmStatus(status);
			// Keep the self-healing note in sync with the active engine state
			// (covers auto-loads and disposal, not just the manual Load button).
			if (status === "ready") {
				setLlmNotice(engine.notice);
				setModelLoadFailed(false);
			} else if (status === "unloaded") {
				setLlmNotice(null);
			} else if (status === "error") {
				// On-device load failed — enable the cloud/heuristic fallback.
				setModelLoadFailed(true);
			}
		});
	}, []);

	// ── Load cached clip analysis results when sourceFiles updates ──────
	// sourceFiles.cachedClips is populated asynchronously (after the
	// SourceFileTranscriber fetches from /api/external-transcripts), so
	// this effect must be allowed to re-run when new cached data arrives.
	useEffect(() => {
		// Don't overwrite clips during active analysis or fresh user-analyzed clips
		if (analyzing) return;
		if (clips.length > 0 && !clipsPersisted) return;

		// Check each source file for cached clips
		const allCachedClips: ClipIdea[] = [];
		let detectedPartial: { chunksDone: number; chunksTotal: number } | null = null;
		for (const f of sourceFiles) {
			if ((f.cachedClipStatus === "done" || f.cachedClipStatus === "partial") && f.cachedClips && f.cachedClips.length > 0) {
				allCachedClips.push(
					...f.cachedClips.map((s) => ({
						...s,
						// Preserve socialMeta, editedWords, and liked if saved to DB, cast since LLMDetectedSegment doesn't type them
						socialMeta: (s as unknown as ClipIdea).socialMeta ?? undefined,
						editedWords: (s as unknown as ClipIdea).editedWords ?? undefined,
						liked: (s as unknown as ClipIdea).liked ?? undefined,
						generatingSocialMeta: false,
						// Remember which source file this clip came from so later
						// edits/likes persist back to the right row (correct
						// attribution) instead of collapsing onto the first file.
						sourceFileId: f.id,
					})),
				);
				if (f.cachedClipStatus === "partial" && f.cachedClipChunksDone && f.cachedClipChunksTotal) {
					detectedPartial = {
						chunksDone: f.cachedClipChunksDone,
						chunksTotal: f.cachedClipChunksTotal,
					};
				}
			}
		}

		if (allCachedClips.length > 0 && allCachedClips.length !== clips.length) {
			// Filter out clips outside the widened min/max clip-length net
			const effectiveMinLength = minClipLength ?? 10;
			const effectiveMaxLength = maxClipLength ?? 90;
			const beforeCount = allCachedClips.length;
			const filteredClips = allCachedClips.filter((c) => {
				const dur = (c.end_sec ?? 0) - (c.start_sec ?? 0);
				return (dur >= effectiveMinLength && dur <= effectiveMaxLength) || c.isFullVideo;
			});
			const removedCount = beforeCount - filteredClips.length;
			if (removedCount > 0) {
				console.log(`[ClipIdeas] Removed ${removedCount} clip(s) outside ${effectiveMinLength}–${effectiveMaxLength}s from cached results`);
			}

			// Sort by score (descending) to match fresh analysis output
			filteredClips.sort((a, b) => b.score - a.score);
			setClips(filteredClips);
			setClipsPersisted(true);
			console.log(`[ClipIdeas] Loaded ${filteredClips.length} cached clip(s) from DB (status: ${detectedPartial ? "partial" : "done"})`);

			// If we removed short clips, persist the cleaned list back to each
			// clip's own source file (grouped) and mirror to the host.
			if (removedCount > 0 && sourceFiles[0]) {
				void persistClipsGroupedByFile(
					filteredClips,
					sourceFiles,
					detectedPartial ? "partial" : "done",
				).then((perFile) => onClipsPersisted?.(perFile));
			}
		}

		// Track partial analysis for resume UI
		setPartialAnalysis(detectedPartial);
	}, [sourceFiles, minClipLength, maxClipLength, analyzing]); // eslint-disable-line react-hooks/exhaustive-deps

	// ── Self-heal clips with missing word data ──────────────────────────
	// Legacy clips may have start_sec/end_sec but no editedWords or
	// startWordIdx/endWordIdx. When the source transcript words become
	// available, populate the missing data from the time range and persist.
	const selfHealRanRef = useRef(false);
	useEffect(() => {
		if (clips.length === 0 || analyzing) return;

		const allSourceWords = sourceFiles
			.filter((f) => f.isTranscribed && f.words && f.words.length > 10)
			.flatMap((f) => f.words ?? []);
		if (allSourceWords.length === 0) return;

		let anyRepaired = false;
		const repaired = clips.map((clip) => {
			const hasEditedWords = clip.editedWords && clip.editedWords.length > 0;
			const hasWordIndices = clip.startWordIdx != null && clip.endWordIdx != null;
			if (hasEditedWords || hasWordIndices) return clip;
			if (clip.start_sec == null || clip.end_sec == null) return clip;

			const matched: { word: typeof allSourceWords[0]; idx: number }[] = [];
			for (let i = 0; i < allSourceWords.length; i++) {
				const w = allSourceWords[i];
				if (w.end > clip.start_sec - 0.5 && w.start < clip.end_sec + 0.5) {
					matched.push({ word: w, idx: i });
				}
			}
			if (matched.length === 0) return clip;

			anyRepaired = true;
			const repairedWords = matched.map(({ word: w }) => ({
				text: w.text,
				start: w.start,
				end: w.end,
			}));
			const repairedText = repairedWords.map((w) => w.text).join(" ");
			return {
				...clip,
				editedWords: repairedWords,
				text: repairedText || clip.text,
				startWordIdx: matched[0].idx,
				endWordIdx: matched[matched.length - 1].idx + 1,
				word_count: repairedWords.length,
			};
		});

		if (anyRepaired && !selfHealRanRef.current) {
			selfHealRanRef.current = true;
			const repairedCount = repaired.filter((c, i) => c !== clips[i]).length;
			console.log(`[ClipIdeas] Self-healed ${repairedCount} clip(s) with missing word data`);
			setClips(repaired as ClipIdea[]);
			// Persist the repaired clips back to each clip's own source file.
			if (sourceFiles[0]) {
				void persistClipsGroupedByFile(
					repaired as ClipIdea[],
					sourceFiles,
				).then((perFile) => onClipsPersisted?.(perFile));
			}
		}
	}, [clips, sourceFiles, analyzing]); // eslint-disable-line react-hooks/exhaustive-deps

	// ── Persist clips (with socialMeta) to DB ────────────────────────────
	const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const persistClipsToDb = useCallback(
		(updatedClips: ClipIdea[], debounceMs = 0) => {
			if (persistTimerRef.current) clearTimeout(persistTimerRef.current);

			const doSave = () => {
				if (!sourceFiles[0]) return;
				// Persist each clip back to its OWN source file (grouped by
				// sourceFileId), then mirror the per-file result to the host so
				// dependent views (e.g. the drawer's Generate tab liked-clips)
				// update in-session rather than only after a reopen/refetch.
				void persistClipsGroupedByFile(updatedClips, sourceFiles).then(
					(perFile) => onClipsPersisted?.(perFile),
				);
			};

			if (debounceMs > 0) {
				persistTimerRef.current = setTimeout(doSave, debounceMs);
			} else {
				doSave();
			}
		},
		[sourceFiles, onClipsPersisted],
	);

	// Cleanup persist timer on unmount
	useEffect(() => {
		return () => { if (persistTimerRef.current) clearTimeout(persistTimerRef.current); };
	}, []);

	const sourceFileKey = sourceFiles.map((f) => f.id).filter(Boolean).join(",");

	// ── Fetch existing pipeline_queue items for overlap + past generations ──
	useEffect(() => {
		if (!readsAccount || !sourceFileKey) {
			setExistingQueueItems([]);
			setGenerationRows([]);
			setReviewItemsByTemplateId(new Map());
			return;
		}
		let cancelled = false;
		(async () => {
			try {
				const params = new URLSearchParams({
					limit: "500",
					sourceFileId: sourceFileKey,
				});
				const res = await fetch(`/api/pipeline-queue?${params.toString()}`, {
					credentials: "same-origin",
				});
				if (res.ok) {
					const data = await res.json();
					const items = (data.items ?? []) as Array<Record<string, unknown>>;
					if (!cancelled) {
						setExistingQueueItems(
							items.map((item) => {
								const src = queueSourceMeta(item);
								return {
									start_sec: Number(item.start_sec) || 0,
									end_sec: Number(item.end_sec) || 0,
									clip_title: (item.clip_title as string) || "Untitled",
									status: (item.status as string) || "unknown",
									providerFileId: src.providerFileId,
									source_video_url: src.source_video_url,
									gen_start_sec: src.gen_start_sec,
									gen_end_sec: src.gen_end_sec,
								};
							}),
						);
						const withTemplate = items.filter((item) => !!item.template_id);
						setGenerationRows(
							withTemplate.map((item) => {
									const meta = (item.social_meta ?? {}) as Record<string, unknown>;
									const src = queueSourceMeta(item);
									return {
										start_sec: Number(item.start_sec) || 0,
										end_sec: Number(item.end_sec) || 0,
										template_id: item.template_id as string,
										reframe_ratio: (meta.reframe_ratio as string) ?? null,
										clip_group_id: (meta.clip_group_id as string) ?? null,
										created_at:
											(item.created_at as string) ||
											new Date().toISOString(),
										source_video_url: src.source_video_url,
										providerFileId: src.providerFileId,
										gen_start_sec: src.gen_start_sec,
										gen_end_sec: src.gen_end_sec,
									};
								}),
						);
						const itemMap = new Map<string, ReviewQueueItem>();
						for (const item of withTemplate) {
							itemMap.set(item.template_id as string, item as unknown as ReviewQueueItem);
						}
						setReviewItemsByTemplateId(itemMap);
					}
				}
			} catch {
				/* non-critical */
			}
		})();
		return () => { cancelled = true; };
	}, [readsAccount, sourceFileKey]);

	// ── Tag clips with overlap warnings whenever clips or queue changes ─
	useEffect(() => {
		if (clips.length === 0 || existingQueueItems.length === 0) return;

		let anyChanged = false;
		const updated = clips.map((clip) => {
			const warning = computeOverlapWarning(
				{ ...clip, ...resolveClipSource(clip, sourceFiles, sourceVideoUrl) },
				existingQueueItems,
			);
			if (
				(warning && !clip.overlapWarning) ||
				(!warning && clip.overlapWarning) ||
				(warning && clip.overlapWarning && warning.overlapPct !== clip.overlapWarning.overlapPct)
			) {
				anyChanged = true;
				return { ...clip, overlapWarning: warning };
			}
			return clip;
		});

		if (anyChanged) {
			setClips(updated);
		}
	}, [clips.length, existingQueueItems, sourceFiles, sourceVideoUrl]); // Only re-run when count changes, not on every clip update

	// ── Past generations (per aspect ratio) for each clip idea ─────────
	const clipGenerations = useMemo<PanelClipGeneration[][]>(() => {
		if (!readsAccount || generationRows.length === 0) {
			return clips.map(() => []);
		}
		const editorPrefix = `/app/media/editor`;
		return clips.map((clip) =>
			buildClipGenerations(
				{ ...clip, ...resolveClipSource(clip, sourceFiles, sourceVideoUrl) },
				generationRows,
				editorPrefix,
				reviewItemsByTemplateId,
			),
		);
	}, [clips, generationRows, readsAccount, reviewItemsByTemplateId, sourceFiles, sourceVideoUrl]);

	// Load user preferences from DB on mount
	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const res = await fetch("/api/user/ai-preferences", { credentials: "same-origin" });
				if (res.ok) {
					const data = await res.json();
					if (!cancelled) {
						// Model/backend live on the clipping task preference now.
						// Only migrate a legacy row when the store is still the
						// category default — otherwise this fetch would undo the
						// Generate settings picker (and Settings → AI Models).
						if (data.modelId) {
							hadSavedModelRef.current = true;
							const current =
								useSettingsStore.getState().taskModelPreferences.clipping;
							const stillDefault =
								current.modelId === DEFAULT_MODEL_ID &&
								current.backendId === DEFAULT_BACKEND;
							if (
								stillDefault &&
								(data.modelId !== DEFAULT_MODEL_ID ||
									(data.backend && data.backend !== DEFAULT_BACKEND))
							) {
								useSettingsStore
									.getState()
									.setTaskModelPreference(
										"clipping",
										data.modelId,
										data.backend === "webllm" ? "webllm" : "wllama",
									);
							}
						}
						if (data.customGgufUrl) {
							setCustomGgufUrl(data.customGgufUrl);
							setShowAdvanced(true);
						}
					}
				}
			} catch { /* non-critical */ }
			if (!cancelled) setPrefsLoaded(true);
		})();
		return () => { cancelled = true; };
	}, []);

	// On mobile with no saved preference, default to the smallest model on the
	// CPU-friendly wllama backend to avoid slow loads / out-of-memory crashes.
	// Runs once, after both prefs and device capabilities have resolved.
	useEffect(() => {
		if (!prefsLoaded || !exportCaps.ready || mobileDefaultAppliedRef.current) return;
		mobileDefaultAppliedRef.current = true;
		if (!hadSavedModelRef.current && exportCaps.isMobile) {
			applyClippingModel("wllama", MOBILE_SAFE_MODEL_ID);
		}
	}, [prefsLoaded, exportCaps.ready, exportCaps.isMobile, applyClippingModel]);


	// Memory guard: warn before loading a model that's likely too heavy for the
	// device. Safari/iOS doesn't expose deviceMemory, so the helper falls back to
	// a size cap on mobile.
	// Transcribed files that can be analyzed
	const analyzableFiles = sourceFiles.filter(
		(f) => f.isTranscribed && f.words && f.words.length > 10,
	);
	const transcribedFiles = sourceFiles.filter((f) => f.isTranscribed);
	const localQuoteModelReady =
		llmStatus === "ready" &&
		quoteProtocolViable(clippingKey ? OWN_KEY_CONTEXT_SIZE : (BrowserLLMEngine.getInstance().contextSize ?? 0));
	const analyzeTargets = localQuoteModelReady ? analyzableFiles : transcribedFiles;
	const untranscribedFiles = sourceFiles.filter((f) => !f.isTranscribed);

	// ── Save preferences ────────────────────────────────────────────────

	const savePreferences = useCallback(async (
		backend: LLMBackendId,
		modelId: string,
		ggufUrl?: string,
	) => {
		// A guest has no account to save to: the choice is already kept in this
		// browser, and the write would only open the sign-up prompt on its own.
		if (!getEditorHost().storage.account) return;
		setSavingPrefs(true);
		try {
			await fetch("/api/user/ai-preferences", {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					backend,
					modelId,
					customGgufUrl: ggufUrl || null,
				}),
			});
		} catch { /* non-critical */ }
		setSavingPrefs(false);
	}, []);

	// ── LLM Init ─────────────────────────────────────────────────────────

	/**
	 * `download`: "ask" for a Load click, which shows the model's size and waits
	 * for a yes when it is not in this browser yet; "never" for the resume after
	 * a reload, which loads only a model already downloaded. A model that was not
	 * downloaded rejects (DownloadConsentError) so the picker can say so.
	 */
	const handleInitLLM = useCallback(async (download: "ask" | "never" = "ask") => {
		if (initRef.current) return;
		initRef.current = true;
		const engine = BrowserLLMEngine.getInstance();

		// If a custom GGUF URL is set (per-pipeline feature), use the legacy
		// manual path. Otherwise use the centralized task model system.
		const effectiveUrl = selectedBackend === "wllama" && customGgufUrl.trim()
			? customGgufUrl.trim()
			: undefined;

		setLlmNotice(null);
		// Leave a breadcrumb so that, if the page reloads mid-load (mobile
		// webviews can jettison the process at load completion), the next mount
		// can auto-resume from cache and detect a reload-during-load loop.
		recordLoadPhase("clipping", selectedModelId, "loading");
		try {
			// Persist the picker first so the session loads this model, not a
			// stale Settings → AI Models default. A custom GGUF (per-pipeline
			// override) rides on the model variant instead.
			if (!effectiveUrl) applyClippingModel(selectedBackend, selectedModelId);
			const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
			const lease = await acquireLlm({
				task: "clipping",
				...(effectiveUrl
					? { modelId: selectedModelId, backendId: "wllama" as const, customGgufUrl: effectiveUrl }
					: {}),
				reason: "clip ideas load",
				force: true,
				download,
				onProgress: (pct, msg) => {
					setLoadProgress({ pct: Math.round(pct * 100), msg });
				},
			});
			lease.release();
			// Surface any self-healing (fallback / f16->f32 swap) the engine did,
			// and persist what actually loaded rather than what was requested.
			// A custom GGUF URL only applies to wllama — drop it if we fell back.
			setLlmNotice(engine.notice);
			recordLoadPhase("clipping", engine.modelId, "ready");
			// A registered backend's model (the person's pick in the shared picker)
			// is kept in the `browserAi` preference: this panel's catalog model and
			// the account's legacy clip-ideas row hold built-in backends only.
			const loadedBackend = engine.backendRef;
			if (isBuiltinLLMBackendId(loadedBackend)) {
				if (
					loadedBackend !== "remote" &&
					(engine.modelId !== selectedModelId ||
						browserBackend(loadedBackend) !== selectedBackend)
				) {
					applyClippingModel(loadedBackend, engine.modelId);
				}
				savePreferences(
					loadedBackend,
					engine.modelId,
					loadedBackend === "wllama" ? effectiveUrl : undefined,
				);
			}
		} catch (err) {
			// Not downloaded: a "Not now", or nothing here to resume. This device
			// can still run the model, so no cloud offer and no crash mark for the
			// next reload; the picker under it says what happened.
			if (isDownloadConsentError(err)) {
				clearLoadBreadcrumb();
				throw err;
			}
			console.error("LLM init failed:", err);
			// Surface the cloud/heuristic fallback whether or not the engine
			// transitions to an "error" status (some failures revert to unloaded).
			setModelLoadFailed(true);
		} finally {
			initRef.current = false;
		}
	}, [selectedBackend, selectedModelId, customGgufUrl, savePreferences, applyClippingModel]);

	// Auto-resume a previously-loaded model after a page reload. Mobile webviews
	// (notably iOS WKWebViews) can jettison the process at model-load
	// completion and silently reload the page, dropping the in-memory "ready"
	// state back to a manual Load button. Since the weights are cached, we reload
	// from cache without a click. A loop guard stops after MAX_LOAD_CRASHES
	// consecutive reload-during-load crashes so the user is never trapped.
	useEffect(() => {
		if (autoResumeAttemptedRef.current) return;
		// Wait until prefs + device caps are settled and the feature is probed.
		if (!prefsLoaded || !exportCaps.ready || llmAvailable === null) return;
		autoResumeAttemptedRef.current = true;

		// On memory-constrained devices we offload to the cloud worker instead of
		// loading the model locally, so never auto-resume the on-device load here
		// (that's exactly what triggers the mobile OOM reload loop).
		if (useCloudOffload) return;
		if (!llmAvailable) return;
		// A key answers clipping: there is no model to bring back.
		if (ownKeyAnswers("clipping")) return;
		// Don't fight an in-progress or already-ready engine.
		if (BrowserLLMEngine.getInstance().status !== "unloaded") return;

		const assessment = assessAutoResume();
		if (assessment.shouldAutoResume) {
			// From this browser's copy only: a resume is nobody's yes to a download.
			handleInitLLM("never").catch(() => {});
		} else if (
			assessment.crashed &&
			assessment.crashCount >= MAX_LOAD_CRASHES
		) {
			setLlmNotice(t("crashLoopNotice"));
			// The model can't load here without crashing — offer the cloud fallback.
			setModelLoadFailed(true);
		}
	}, [prefsLoaded, exportCaps.ready, llmAvailable, handleInitLLM, useCloudOffload]);

	// ── Analyze ──────────────────────────────────────────────────────────

	const [chunkDetail, setChunkDetail] = useState<ChunkProgressInfo | null>(null);
	const analysisStartRef = useRef<number>(0);

	// ── Cloud offload (memory-constrained devices, e.g. iOS) ───────────────
	// On mobile webviews the in-browser LLM OOM-crashes; instead of loading it
	// here we hand generation to the always-on SaladCloud worker (bigger model)
	// and poll for the result, or fall back to a heuristic if offload is off.
	const [cloudPhase, setCloudPhase] = useState<
		"idle" | "dispatching" | "running" | "error"
	>("idle");
	const [cloudMessage, setCloudMessage] = useState<string>("");
	const cloudPollRef = useRef<number | null>(null);
	// True once the on-device model has demonstrably failed to load on this
	// device — a hard load error, or the OOM reload-loop guard giving up. When
	// this happens we surface the Salad cloud fallback even on non-mobile widths,
	// so "Generate clips" isn't permanently gated behind a
	// model that can't load here.
	const [modelLoadFailed, setModelLoadFailed] = useState(false);

	useEffect(() => {
		return () => {
			if (cloudPollRef.current) window.clearTimeout(cloudPollRef.current);
		};
	}, []);

	// ── Incremental persist helper (saves clips to DB after each chunk) ──

	const persistClipsIncremental = useCallback(
		(
			file: SourceFileForClipping,
			clipSegments: unknown[],
			chunksCompleted: number,
			chunksTotal: number,
			isComplete: boolean,
		) => {
			const status = isComplete ? "done" : "partial";
			const payload = { [file.id]: clipSegments };
			if (file.provider === "Local") {
				void import("@/packages/actioneditor-editor/services/local-sources")
					.then(({ setLocalSourceClipIdeas }) => setLocalSourceClipIdeas(file.id, clipSegments))
					.then(() => onClipsPersisted?.(payload))
					.catch((err) => console.warn("[ClipIdeas] Local save failed:", err));
				return;
			}
			void fetch("/api/external-transcripts", {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					provider: file.provider,
					providerFileId: file.id,
					filename: file.name,
					status: "done",
					clipAnalysis: clipSegments,
					clipAnalysisStatus: status,
					clipAnalysisChunksDone: chunksCompleted,
					clipAnalysisChunksTotal: chunksTotal,
				}),
			})
				.then(() => onClipsPersisted?.(payload))
				.catch((err) => console.warn("[ClipIdeas] Incremental save failed:", err));
		},
		[onClipsPersisted],
	);

	const handleAnalyze = useCallback(async (resumeOptions?: {
		startFromChunk: number;
		existingSegments: LLMDetectedSegment[];
	}, avoidRanges?: ClipAvoidRanges) => {
		if (analyzing || analyzableFiles.length === 0) return;
		setAnalyzing(true);
		setAnalysisError(null);
		// The model is answering now: drop a note left by an earlier pause-detection run.
		setCloudMessage("");
		setPartialAnalysis(null);
		if (!resumeOptions) {
			setClips([]);
			setClipsPersisted(false);
		}
		setChunkDetail(null);
		analysisStartRef.current = Date.now();

		const toIdea = (fileId: string, s: LLMDetectedSegment) => ({
			...s,
			socialMeta: undefined,
			generatingSocialMeta: false,
			sourceFileId: fileId,
		});

		try {
			const brandN = Math.max(0, brandIdeasPerRun ?? ideasPerRun ?? 5);
			const collected: ReturnType<typeof toIdea>[] = [];
			const files = resumeOptions ? analyzableFiles.slice(0, 1) : analyzableFiles;
			const runPass = async (remaining: number) => {
				let left = remaining;
				for (let i = 0; i < files.length && left > 0; i++) {
					const file = files[i]!;
					const words: SttWord[] = (file.words ?? []).map((w) => ({
						text: w.text,
						start: w.start,
						end: w.end,
					}));
					if (words.length < 10) continue;
					setAnalysisProgress({
						done: i,
						total: files.length,
					});
					const sceneFrames = await sceneFramesForSource(file);
					const segments = await detectSegmentsLLM(words, {
						minDurationSec: minClipLength ?? 8,
						maxDurationSec: maxClipLength ?? 90,
						maxSegments: left,
						language: aiSettings?.language,
						steerHint: steerHint || undefined,
						visionFrames: sceneFrames,
						beforeScore: (spans) =>
							sceneLinesForLocalSpans(file, sceneFrames, spans),
						startFromChunk: resumeOptions?.startFromChunk,
						existingSegments: resumeOptions?.existingSegments,
						existingClipRanges: [
							...(avoidRanges?.[file.id] ?? []),
							...collected.map((c) => ({
								start_sec: c.start_sec,
								end_sec: c.end_sec,
							})),
						],
						onChunkProgress: (info) => {
							setChunkDetail(info);
							setAnalysisProgress({
								done: i + info.done / Math.max(1, info.total),
								total: files.length,
							});
						},
						onClipsFound: (clipsSoFar, info) => {
							const mapped = clipsSoFar.map((s) => toIdea(file.id, s));
							setClips([...collected, ...mapped]);
							persistClipsIncremental(
								file,
								clipsSoFar,
								info.chunksCompleted,
								info.chunksTotal,
								info.isComplete,
							);
						},
					});
					const mapped = segments.map((s) => toIdea(file.id, s));
					collected.push(...mapped);
					setClips([...collected]);
					persistClipsIncremental(
						file,
						segments,
						1,
						1,
						true,
					);
					onIdeasGenerated?.({
						[file.id]: segments,
					});
					left -= segments.length;
				}
			};
			if (brandN > 0) {
				await runPass(brandN);
			}
			if (collected.length === 0) {
				setAnalysisError(t("notEnoughTranscript"));
				return;
			}
			setClipsPersisted(true);
			// The model's answer could not be used for some or all of these (they were cut at
			// pauses): say so, as the agent tools do (clipIdeasProvenance).
			if (clipIdeasProvenance(collected).source !== "model") {
				setCloudMessage(isClaudeArtifact() ? t("fallbackNoClaude") : t("modelFallback"));
			}
			resetLoadCrashCount();
			// Ideas made here are linked like the ones a box makes; the model that wrote them types the pairs.
			if (getEditorHost().libraries.account) {
				const linked = files.filter((f) => f.provider && f.provider !== "Local").map((f) => ({ provider: f.provider as string, fileId: f.id }));
				// Then the file's cards are read by the same model, so related moments and topics have them.
				// A run on the account's own key holds it for these too; a device model is still loaded.
				void (async () => {
					const { acquireOwnKeyLlm } = await import("@/lib/browser-ai/llm-session");
					const keyLease = await acquireOwnKeyLlm("clipping").catch(() => null);
					try {
						await relinkFromTab(linked, { typePairs: typeClipLinkPairs });
						await labelCardsFromTab(linked, askRunModelStructured);
					} finally {
						keyLease?.release();
					}
				})();
			}
		} catch (err) {
			setAnalysisError(
				err instanceof Error ? err.message : t("analysisFailed"),
			);
		} finally {
			setAnalyzing(false);
			setAnalysisProgress({ done: 0, total: 0 });
			setChunkDetail(null);
		}
	}, [analyzing, analyzableFiles, persistClipsIncremental, minClipLength, maxClipLength, ideasPerRun, brandIdeasPerRun, onIdeasGenerated, steerHint, aiSettings?.language]);

	// Refetch the persisted clip ideas for a file and load them into the panel.
	// The cloud worker writes clip_analysis_json, so after a cloud job completes
	// we just re-read it (mirrors the cached-clips effect).
	const loadClipsFromServer = useCallback(
		async (file: SourceFileForClipping): Promise<number> => {
			if (file.provider === "Local") {
				const { readLocalSource } = await import("@/packages/actioneditor-editor/services/local-sources");
				const row = await readLocalSource(file.id);
				const ideas = Array.isArray(row?.clipIdeas) ? (row!.clipIdeas as ClipIdea[]) : [];
				const mapped = ideas.map((s) => ({ ...s, generatingSocialMeta: false, sourceFileId: file.id }));
				mapped.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
				setClips(mapped);
				setClipsPersisted(true);
				onClipsPersisted?.({ [file.id]: mapped });
				onIdeasGenerated?.({ [file.id]: mapped });
				return mapped.length;
			}
			const res = await fetch(
				`/api/external-transcripts?provider=${encodeURIComponent(file.provider)}&fileIds=${encodeURIComponent(file.id)}`,
				{ credentials: "same-origin" },
			);
			if (!res.ok) throw new Error("Failed to load clip ideas");
			const data = (await res.json()) as {
				items?: Record<string, { clip_analysis_json?: unknown }>;
			};
			const raw = data.items?.[file.id]?.clip_analysis_json;
			const ideas = Array.isArray(raw) ? (raw as ClipIdea[]) : [];
			const mapped = ideas.map((s) => ({
				...s,
				generatingSocialMeta: false,
				sourceFileId: file.id,
			}));
			mapped.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
			setClips(mapped);
			setClipsPersisted(true);
			onClipsPersisted?.({ [file.id]: mapped });
			onIdeasGenerated?.({ [file.id]: mapped });
			return mapped.length;
		},
		[onClipsPersisted, onIdeasGenerated],
	);

	// Run the offline heuristic detector (no LLM) as a last resort and persist.
	/**
	 * Clip ideas for files on this computer that have no usable speech but do
	 * have a vision index: scene changes in the index's lines become clips.
	 * Returns how many were added; they are kept on the file's record.
	 */
	const addLocalVisualIdeas = useCallback(
		async (budget: number): Promise<number> => {
			const speechless = sourceFiles.filter(
				(f) => f.provider === "Local" && !(f.words && f.words.length > 10),
			);
			if (!speechless.length || budget <= 0) return 0;
			const { localSceneFrames } = await import("@/packages/actioneditor-editor/services/local-vision");
			const { ideasFromSceneLines } = await import("@/lib/vision/clip-fallback");
			let added = 0;
			let left = budget;
			for (const file of speechless) {
				if (left <= 0) break;
				const frames = await localSceneFrames(file.id);
				if (frames.length < 2) continue;
				const ideas = ideasFromSceneLines(frames, {
					minDurationSec: minClipLength ?? 8,
					maxDurationSec: maxClipLength ?? 90,
					maxSegments: left,
					durationSec: file.durationSec ?? undefined,
				}).map((idea) => ({
					...idea,
					reason: `${idea.reason} Seen on this device: ${idea.text.slice(0, 120)}`,
					sourceFileId: file.id,
					generatingSocialMeta: false,
				}));
				if (!ideas.length) continue;
				persistClipsIncremental(file, ideas, 1, 1, true);
				onIdeasGenerated?.({ [file.id]: ideas });
				setClips((prev) => [...prev, ...ideas]);
				added += ideas.length;
				left -= ideas.length;
			}
			return added;
		},
		[sourceFiles, minClipLength, maxClipLength, persistClipsIncremental, onIdeasGenerated],
	);

	const runHeuristicFallback = useCallback(
		(reason: string, avoidRanges?: ClipAvoidRanges) => {
			const remaining = Math.max(
				1,
				brandIdeasPerRun ?? ideasPerRun ?? 5,
			);
			let left = remaining;
			const collected: ReturnType<typeof heuristicSegmentToClipIdea>[] = [];
			for (const file of analyzableFiles) {
				if (left <= 0) break;
				const words: SttWord[] = (file.words ?? []).map((w) => ({
					text: w.text,
					start: w.start,
					end: w.end,
				}));
				if (words.length < 10) continue;
				const avoid = avoidRanges?.[file.id] ?? [];
				const segments = detectSegments(words, {
					minDurationSec: minClipLength ?? 8,
					maxDurationSec: maxClipLength ?? 90,
					maxSegments: left + avoid.length,
				})
					.filter(
						(seg) =>
							!avoid.some(
								(r) =>
									Math.min(r.end_sec, seg.end_sec) - Math.max(r.start_sec, seg.start_sec) >
									0.5 * Math.min(r.end_sec - r.start_sec, seg.end_sec - seg.start_sec),
							),
					)
					.slice(0, left);
				const ideas = segments
					.map(heuristicSegmentToClipIdea)
					.map((c) => ({ ...c, sourceFileId: file.id }));
				collected.push(...ideas);
				persistClipsIncremental(
					file,
					segments,
					1,
					1,
					true,
				);
				onIdeasGenerated?.({
					[file.id]: segments,
				});
				left -= segments.length;
			}
			if (collected.length === 0) {
				// Nothing said: files on this computer may still have scenes to clip.
				void addLocalVisualIdeas(left).then((added) => {
					if (added === 0) {
						setCloudPhase("error");
						setAnalysisError(t("notEnoughTranscript"));
						return;
					}
					setClipsPersisted(true);
					setCloudPhase("idle");
					setCloudMessage(t("visionIdeasNote"));
				});
				return;
			}
			setClips(collected);
			setClipsPersisted(true);
			setCloudPhase("idle");
			setCloudMessage(reason);
			void addLocalVisualIdeas(left);
		},
		[
			analyzableFiles,
			minClipLength,
			maxClipLength,
			ideasPerRun,
			brandIdeasPerRun,
			persistClipsIncremental,
			onIdeasGenerated,
			addLocalVisualIdeas,
		],
	);

	const handleAnalyzeCloud = useCallback(async () => {
		if (analyzing || cloudPhase === "dispatching" || cloudPhase === "running") {
			return;
		}
		const files = transcribedFiles.filter((file) => file.provider && file.id);
		if (files.length === 0) return;

		setAnalysisError(null);
		setClips([]);
		setClipsPersisted(false);
		setCloudPhase("dispatching");
		setCloudMessage(t("sendingToModel"));

		const waitForJob = (jobId: string) =>
			new Promise<void>((resolve, reject) => {
				const startedAt = Date.now();
				let pollId = jobId;
				const poll = async () => {
					try {
						const res = await fetch(
							`/api/clip-ideas/offload?jobId=${encodeURIComponent(pollId)}`,
							{ credentials: "same-origin" },
						);
						const job = (await res.json()) as {
							jobId?: string;
							status?: string;
							progress?: { message?: string } | null;
							error?: string;
						};
						// The server follows a retry and names the job it is reporting.
						pollId = adoptPolledJobId(pollId, job);
						if (job.status === "done") {
							resolve();
							return;
						}
						if (job.status === "error") {
							reject(new Error(job.error || t("errorUnknown")));
							return;
						}
						if (job.progress?.message) setCloudMessage(job.progress.message);
						if (Date.now() - startedAt > 20 * 60_000) {
							reject(new Error(t("errorTooLong")));
							return;
						}
						cloudPollRef.current = window.setTimeout(poll, 2500);
					} catch {
						cloudPollRef.current = window.setTimeout(poll, 4000);
					}
				};
				cloudPollRef.current = window.setTimeout(poll, 2000);
			});

		const collected: ClipIdea[] = [];
		const byFile: Record<string, ClipIdea[]> = {};
		try {
			for (const file of files) {
				setCloudMessage(t("sendingFileToModel", { name: file.name }));
				const res = await fetch("/api/clip-ideas/offload", {
					method: "POST",
					credentials: "same-origin",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						provider: file.provider,
						fileId: file.id,
						maxClips: ideasPerRun,
						maxClipsBrand: brandIdeasPerRun,
						minDurationSec: minClipLength,
						maxDurationSec: maxClipLength,
						pipelineId,
						sourceVideoUrl: file.sourceUrl || sourceVideoUrl || undefined,
						sourceVideoName: file.name || sourceVideoName,
					}),
				});
				const dispatch = (await res.json()) as {
					available?: boolean;
					status?: "running" | "done";
					jobId?: string;
					error?: string;
				};
				if (!res.ok) throw new Error(dispatch.error || t("errorOffload"));
				if (dispatch.available === false) {
					throw new Error(t("errorNoBox"));
				}
				if (dispatch.status === "running") {
					if (!dispatch.jobId) throw new Error(t("errorNoStart"));
					setCloudPhase("running");
					await waitForJob(dispatch.jobId);
				}
				const loaded = await fetch(
					`/api/external-transcripts?provider=${encodeURIComponent(file.provider)}&fileIds=${encodeURIComponent(file.id)}`,
					{ credentials: "same-origin" },
				);
				if (!loaded.ok) throw new Error(t("errorLoadIdeas"));
				const data = (await loaded.json()) as {
					items?: Record<string, { clip_analysis_json?: unknown }>;
				};
				const raw = data.items?.[file.id]?.clip_analysis_json;
				const ideas = (Array.isArray(raw) ? raw : []) as ClipIdea[];
				const mapped = ideas.map((segment) => ({
					...segment,
					generatingSocialMeta: false,
					sourceFileId: file.id,
				}));
				byFile[file.id] = mapped;
				collected.push(...mapped);
			}
		} catch (err) {
			runHeuristicFallback(
				t("cloudUnavailable", { error: err instanceof Error ? err.message : t("errorUnknown") }),
			);
			return;
		}

		collected.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
		setClips(collected);
		setClipsPersisted(true);
		onClipsPersisted?.(byFile);
		onIdeasGenerated?.(byFile);
		setCloudPhase("idle");
		setCloudMessage(collected.length > 0 ? "" : t("noClipsReturned"));
		resetLoadCrashCount();
	}, [
		analyzing,
		cloudPhase,
		transcribedFiles,
		pipelineId,
		sourceVideoUrl,
		sourceVideoName,
		ideasPerRun,
		brandIdeasPerRun,
		minClipLength,
		maxClipLength,
		onClipsPersisted,
		onIdeasGenerated,
		runHeuristicFallback,
	]);

	// ── Expose imperative controller + report state to external hosts ──────
	useEffect(() => {
		if (!controllerRef) return;
		// Read the engine as it is now, not as this render saw it: Generate Ideas Now
		// loads the model (Claude, in the artifact) and then calls generate() on this
		// same object before React re-renders, so localQuoteModelReady here is still
		// false and the first press fell back to pause detection.
		const quoteReadyNow = () =>
			clippingKey
				? quoteProtocolViable(OWN_KEY_CONTEXT_SIZE)
				: BrowserLLMEngine.getInstance().status === "ready" &&
					quoteProtocolViable(BrowserLLMEngine.getInstance().contextSize ?? 0);
		// In the Claude artifact there is no model to load: say that Claude was not used.
		const fallbackReason = () => (isClaudeArtifact() ? t("fallbackNoClaude") : t("guestTranscriptOnly"));
		controllerRef.current = {
			loadModel: () => handleInitLLM(),
			unloadModel: () => {
				void import("@/lib/browser-ai/llm-session").then((m) => m.switchLlmModel());
				setLlmNotice(null);
			},
			generate: () => {
				if (quoteReadyNow()) {
					void handleAnalyze().then(() => {
						if (!getEditorHost().libraries.account) void addLocalVisualIdeas(Math.max(1, ideasPerRun ?? 5));
					});
				}
				// A guest has no cloud: ideas come from the transcript alone until
				// the clipping model is loaded (the Load model button above).
				else if (!getEditorHost().compute.cloud) runHeuristicFallback(fallbackReason());
				else void handleAnalyzeCloud();
			},
			generateAsync: async (opts) => {
				if (quoteReadyNow()) {
					await handleAnalyze(undefined, opts?.avoidRanges);
					if (!getEditorHost().libraries.account) await addLocalVisualIdeas(Math.max(1, ideasPerRun ?? 5));
				} else if (!getEditorHost().compute.cloud) runHeuristicFallback(fallbackReason(), opts?.avoidRanges);
				else await handleAnalyzeCloud();
			},
			setBackend: (b) => applyClippingModel(b, selectedModelId, { picked: true }),
			setModelId: (id) => applyClippingModel(selectedBackend, id, { picked: true }),
		};
		return () => {
			if (controllerRef) controllerRef.current = null;
		};
	}, [controllerRef, handleInitLLM, handleAnalyze, handleAnalyzeCloud, runHeuristicFallback, addLocalVisualIdeas, ideasPerRun, clippingKey, applyClippingModel, selectedBackend, selectedModelId]);

	useEffect(() => {
		onControllerStateChange?.({
			llmStatus,
			llmAvailable,
			webgpuSupported,
			loadProgress,
			analyzing,
			analysisProgress,
			clipCount: clips.length,
			analyzableCount: analyzableFiles.length,
			selectedBackend,
			selectedModelId,
			notice: cloudPhase === "idle" ? cloudMessage : "",
		});
	}, [
		onControllerStateChange,
		llmStatus,
		llmAvailable,
		webgpuSupported,
		loadProgress,
		analyzing,
		analysisProgress,
		clips.length,
		analyzableFiles.length,
		selectedBackend,
		selectedModelId,
		cloudPhase,
		cloudMessage,
	]);

	const handleResumeAnalysis = useCallback(() => {
		if (!partialAnalysis || clips.length === 0) return;
		// Resume from where we left off, pre-seeding existing clips
		const existingSegments: LLMDetectedSegment[] = clips.map((c) => ({
			...c,
			detection_method: c.detection_method || "llm",
			title: c.title || "",
			reason: c.reason || "",
			hook_quality: c.hook_quality || 5,
			completeness: c.completeness || 5,
			engagement: c.engagement || 5,
			suggested_platform: c.suggested_platform || "all",
		}));
		handleAnalyze({
			startFromChunk: partialAnalysis.chunksDone,
			existingSegments,
		});
	}, [partialAnalysis, clips, handleAnalyze]);

	// ── Generate Social Meta for a clip ──────────────────────────────────

	const handleGenerateSocialMeta = useCallback(
		async (clipIndex: number) => {
			const clip = clips[clipIndex];
			if (!clip || clip.generatingSocialMeta || clip.socialMeta) return;

			// Mark as generating
			setClips((prev) =>
				prev.map((c, i) =>
					i === clipIndex ? { ...c, generatingSocialMeta: true } : c,
				),
			);

			try {
				const meta = await generateSocialWhereItFits({
					transcript: clip.text,
					durationSec: clip.end_sec - clip.start_sec,
					clipTitle: clip.title,
					suggestedPlatform: clip.suggested_platform,
					targetPlatforms: eligiblePlatformsFor(clip.end_sec - clip.start_sec),
					aiSettings: aiSettings ? {
						tone: aiSettings.tone,
						length: aiSettings.length,
						hashtagCount: aiSettings.hashtagCount,
						minChars: aiSettings.minChars,
						maxChars: aiSettings.maxChars,
						includeEmojis: aiSettings.includeEmojis,
						includeCTA: aiSettings.includeCTA,
						language: aiSettings.language,
					} : undefined,
					requiredTextRules: requiredTextRules?.map((r) => ({
						id: r.id,
						scopeMode: r.scopeMode,
						platform: r.platform,
						accountId: r.accountId,
						field: r.field,
						mode: r.mode,
						position: r.position,
						text: r.text,
					})),
				});

				setClips((prev) => {
					const updated = prev.map((c, i) =>
						i === clipIndex
							? { ...c, socialMeta: meta, generatingSocialMeta: false }
							: c,
					);
					// Persist immediately after generation
					persistClipsToDb(updated);
					return updated;
				});
			} catch (err) {
				console.error("Social meta generation failed:", err);
				setClips((prev) =>
					prev.map((c, i) =>
						i === clipIndex ? { ...c, generatingSocialMeta: false } : c,
					),
				);
			}
		},
		[clips, eligiblePlatformsFor, aiSettings, requiredTextRules],
	);

	// ── Update Social Meta (inline editing) ───────────────────────────────

	const handleUpdateSocialMeta = useCallback(
		(clipIndex: number, updated: SocialMeta) => {
			setClips((prev) => {
				const updatedClips = prev.map((c, i) =>
					i === clipIndex ? { ...c, socialMeta: updated } : c,
				);
				// Debounce save to avoid hammering DB on every keystroke
				persistClipsToDb(updatedClips, 1200);
				return updatedClips;
			});
		},
		[persistClipsToDb],
	);

	// ── Generate N Social Metas ──────────────────────────────────────────

	const [bgGenerateEnabled, setBgGenerateEnabled] = useState(false);
	const [batchGenerating, setBatchGenerating] = useState(false);
	const [batchProgress, setBatchProgress] = useState({ done: 0, total: 0 });
	const [batchCount, setBatchCount] = useState(0); // 0 = all remaining
	const bgIdleRef = useRef<number | null>(null);
	const bgAbortRef = useRef(false);

	// Count of clips without social meta
	const clipsWithoutMeta = clips.filter((c) => !c.socialMeta && !c.generatingSocialMeta);

	// Generate a batch of N social metas sequentially
	const handleBatchGenerate = useCallback(async (count?: number) => {
		if (batchGenerating || llmStatus !== "ready") return;

		const targets = clips
			.map((c, i) => ({ clip: c, index: i }))
			.filter((x) => !x.clip.socialMeta && !x.clip.generatingSocialMeta);

		const toGenerate = count && count > 0 ? targets.slice(0, count) : targets;
		if (toGenerate.length === 0) return;

		setBatchGenerating(true);
		setBatchProgress({ done: 0, total: toGenerate.length });
		bgAbortRef.current = false;

		for (let i = 0; i < toGenerate.length; i++) {
			if (bgAbortRef.current) break;
			setBatchProgress({ done: i, total: toGenerate.length });
			await handleGenerateSocialMeta(toGenerate[i].index);
		}

		setBatchProgress({ done: toGenerate.length, total: toGenerate.length });
		setBatchGenerating(false);
	}, [clips, batchGenerating, llmStatus, handleGenerateSocialMeta]);

	// Stop batch generation
	const handleStopBatch = useCallback(() => {
		bgAbortRef.current = true;
	}, []);

	// ── Background (Idle) Generation ─────────────────────────────────────

	useEffect(() => {
		if (!bgGenerateEnabled || llmStatus !== "ready" || analyzing || batchGenerating) {
			return;
		}

		// Find the next clip without social meta
		const nextIdx = clips.findIndex((c) => !c.socialMeta && !c.generatingSocialMeta);
		if (nextIdx === -1) {
			// All clips have meta — turn off auto-generate
			setBgGenerateEnabled(false);
			return;
		}

		const runIdle = () => {
			if (!bgGenerateEnabled) return;

			const idleCb = typeof requestIdleCallback !== "undefined"
				? requestIdleCallback
				: (fn: () => void) => setTimeout(fn, 100) as unknown as number;

			bgIdleRef.current = idleCb(() => {
				bgIdleRef.current = null;
				// Re-check: is there still work to do and are we still enabled?
				handleGenerateSocialMeta(nextIdx);
			}) as number;
		};

		// Small delay to let user interactions take priority
		const timer = setTimeout(runIdle, 500);

		return () => {
			clearTimeout(timer);
			if (bgIdleRef.current != null) {
				if (typeof cancelIdleCallback !== "undefined") {
					cancelIdleCallback(bgIdleRef.current);
				}
				bgIdleRef.current = null;
			}
		};
	}, [bgGenerateEnabled, llmStatus, analyzing, batchGenerating, clips, handleGenerateSocialMeta]);

	// ── Dismiss a clip suggestion ─────────────────────────────────────────

	const handleDismissClip = useCallback((index: number) => {
		setClips((prev) => {
			const updated = prev.filter((_, i) => i !== index);
			persistClipsToDb(updated);
			return updated;
		});
	}, [persistClipsToDb]);

	// ── Like / unlike a clip (persisted selection for a later generation step) ─
	const handleToggleLike = useCallback((index: number) => {
		setClips((prev) => {
			const updated = prev.map((c, i) =>
				i === index ? { ...c, liked: !c.liked } : c,
			);
			persistClipsToDb(updated);
			return updated;
		});
	}, [persistClipsToDb]);

	/** A joined idea plays another of its alternates; its spans follow, and it is saved. */
	const handleSwapSlot = useCallback((index: number, slot: number, option: number) => {
		setClips((prev) => {
			const target = prev[index];
			if (!target) return prev;
			const swap = swapClipSlot(target as unknown as Record<string, unknown>, slot, option);
			if (swap.error) {
				console.warn("[ClipIdeas] swap refused:", swap.error);
				return prev;
			}
			const updated = prev.map((c, i) => (i === index ? (swap.idea as unknown as ClipIdea) : c));
			persistClipsToDb(updated);
			return updated;
		});
	}, [persistClipsToDb]);

	/** A related moment becomes the clip's hook or payoff; an ordinary idea becomes a joined one. Returns why not, when it can't. */
	const handleUseRelated = useCallback(
		(index: number, role: RelatedRole, item: RelatedNote): string | undefined => {
			const target = clips[index];
			if (!target) return t("ideaGone");
			if (!item.sameFile && !item.note.url) {
				return t("noPlayableLink");
			}
			const added = addSlotOption(target as unknown as Record<string, unknown>, role, {
				startSec: item.note.t0,
				endSec: item.note.t1,
				text: item.note.text,
				why: item.why,
				...(item.sameFile
					? {}
					: {
							provider: item.note.provider,
							fileId: item.note.fileId,
							sourceId: item.note.sourceId,
							sourceUrl: item.note.url,
							fileName: item.note.fileName,
						}),
			});
			if (added.error) return added.error;
			const updated = clips.map((c, i) => (i === index ? (added.idea as unknown as ClipIdea) : c));
			setClips(updated);
			persistClipsToDb(updated);
			return undefined;
		},
		[clips, persistClipsToDb],
	);

	/**
	 * Where a clip's file lives, for its related-moments list. A file on this
	 * computer is related to the other files here in this tab, for a guest too;
	 * a library file's related moments are the account's, read from the server.
	 */
	const relatedContextFor = useCallback(
		(clip: ClipIdea): ClipRelatedContext | undefined => {
			const file = analyzableFiles.find((f) => f.id === clip.sourceFileId) ?? analyzableFiles[0];
			if (!file?.provider || !file.id) return undefined;
			if (file.provider === "Local") return { provider: file.provider, fileId: file.id };
			if (!getEditorHost().libraries.account) return undefined;
			return {
				provider: file.provider,
				fileId: file.id,
				pipelineId,
			};
		},
		[analyzableFiles, pipelineId],
	);

	const handleUpdateClipText = useCallback(
		(index: number, newText: string, words: Array<{ text: string; start: number; end: number; deleted?: boolean }>, newBounds?: { start_sec?: number; end_sec?: number; startWordIdx?: number; endWordIdx?: number }) => {
			setClips((prev) => {
				const updated = prev.map((c, i) => {
					if (i !== index) return c;
					const changes: Partial<ClipIdea> = { text: newText, editedWords: words };
					if (newBounds) {
						if (newBounds.start_sec !== undefined) changes.start_sec = newBounds.start_sec;
						if (newBounds.end_sec !== undefined) changes.end_sec = newBounds.end_sec;
						if (newBounds.startWordIdx !== undefined) changes.startWordIdx = newBounds.startWordIdx;
						if (newBounds.endWordIdx !== undefined) changes.endWordIdx = newBounds.endWordIdx;
					}
					return { ...c, ...changes };
				});
				persistClipsToDb(updated, 1500);
				return updated;
			});
		},
		[persistClipsToDb],
	);

	// ── Generate a single clip via pipeline ───────────────────────────────

	/**
	 * A guest's clips: no queue and no server, so each idea becomes a template
	 * saved on this device (the source trimmed to it, captions from its words),
	 * listed below with a link to open it.
	 */
	const generateClipsLocally = useCallback(async (indices: number[]) => {
		const url = sourceVideoUrl || analyzableFiles[0]?.sourceUrl || "";
		if (!url || indices.length === 0) {
			console.error("[ClipIdeas] No source video on this device to clip.");
			return;
		}
		if (!isWebCodecsSupported()) {
			console.warn(`[ClipIdeas] ${WEBCODECS_UNSUPPORTED_MESSAGE}`);
			return;
		}
		setPipelineRunning(true);
		setPipelineResult(null);
		setLocalMade(null);
		setPipelineProgress(null);
		const abortController = new AbortController();
		pipelineAbortRef.current = abortController;
		try {
			const { buildLocalClips } = await import("@/packages/actioneditor-editor/services/local-clip-build");
			const picked = indices.map((i) => clips[i]).filter(Boolean);
			const local = analyzableFiles.find((f) => f.provider === "Local");
			const result = await buildLocalClips({
				clips: picked.map((c) => ({
					title: c.title,
					start_sec: c.start_sec,
					end_sec: c.end_sec,
					text: c.text,
					editedWords: c.editedWords,
				})),
				sourceUrl: url,
				sourceName: sourceVideoName || local?.name || analyzableFiles[0]?.name || "source",
				localSourceId: local?.id ?? null,
				transcriptWords: analyzableFiles.flatMap((f) =>
					(f.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end })),
				),
				subtitleSettings: resolveSubtitles(picked[0]?.suggested_platform),
				signal: abortController.signal,
				onProgress: (p) =>
					setPipelineProgress({
						currentIndex: p.index,
						totalSegments: p.total,
						clipTitle: p.title,
						phase: p.phase === "building" ? "loading-project" : p.phase,
						phaseProgress: p.phase === "done" ? 100 : p.phase === "saving" ? 80 : 20,
						completedCount: p.phase === "done" ? p.index + 1 : p.index,
						...(p.error ? { error: p.error } : {}),
					}),
			});
			setLocalMade(result);
		} catch (err) {
			console.error("[ClipIdeas] Clips on this device failed:", err);
		} finally {
			setPipelineRunning(false);
			pipelineAbortRef.current = null;
		}
	}, [sourceVideoUrl, sourceVideoName, analyzableFiles, clips, resolveSubtitles]);

	const handleGenerateSingleClip = useCallback(async (index: number, recreateNonce?: string) => {
		if (!videoGenerationEnabled) {
			console.warn("[ClipIdeas] Video Generation is disabled — enable it in Generation Settings.");
			return;
		}
		const clip = clips[index];
		if (!clip || pipelineRunning || singleGenBusyRef.current) return;
		singleGenBusyRef.current = true;
		const releaseBusy = () => { singleGenBusyRef.current = false; };

		// A guest has no queue: the clip is saved on this device.
		if (!getEditorHost().storage.account) {
			try {
				await generateClipsLocally([index]);
			} finally {
				releaseBusy();
			}
			return;
		}

		// ── Smart pipeline routing for full-video as-is clips ──────────
		// If the clip is a full video AND no video effects are enabled,
		// use the lightweight path: skip the editor entirely, just
		// generate social meta and POST directly to pipeline_queue.
		const clipSubtitles = resolveSubtitles(clip.suggested_platform);
		const hasVideoEffects = !!clipSubtitles || !!reframeSettings?.enabled;

		if (clip.isFullVideo && !hasVideoEffects) {
			if (!sourceVideoUrl || !savesToAccount) { releaseBusy(); return; }

			const asIsSourceKey = sourceKeyFor({
				provider: analyzableFiles[0]?.provider,
				fileId: analyzableFiles[0]?.id,
				sourceVideoUrl,
			});

			// Pre-check for a previously-made / in-flight duplicate, unless this is
			// an explicit override (recreateNonce set → user already confirmed).
			if (!recreateNonce) {
				const asIsPrecheckKey = await computeClipKey({
					sourceKey: asIsSourceKey,
					pipelineId,
					startSec: 0,
					endSec: clip.end_sec,
					ratio: "source",
				});
				const conflict = await findClipConflict({
					clipKeys: [asIsPrecheckKey],
					myDeviceId: getDeviceId(),
				});
				if (conflict) {
					setDuplicateWarning({ index, clipTitle: clip.title, conflict });
					releaseBusy();
					return;
				}
			}

			setPipelineRunning(true);
			setPipelineResult(null);
			setPipelineProgress({
				currentIndex: 0,
				totalSegments: 1,
				clipTitle: clip.title,
				phase: "generating-meta",
				phaseProgress: 50,
				completedCount: 0,
			});

			try {
				// ── Claim this clip across devices before doing the work ──
				const asIsClipKey = await computeClipKey({
					sourceKey: asIsSourceKey,
					pipelineId,
					startSec: 0,
					endSec: clip.end_sec,
					ratio: "source",
					recreateNonce,
				});
				const asIsClaim = await claimClip({
					clipKey: asIsClipKey,
					pipelineId,
					sourceVideoUrl,
					sourceVideoName,
					startSec: 0,
					endSec: clip.end_sec,
					clipTitle: clip.title,
					clipScore: 0,
					clipReason: clip.reason,
					suggestedPlatform: "all",
					claimedBy: getDeviceId(),
				});
				if (!asIsClaim.claimed || !asIsClaim.item || !asIsClaim.claimToken) {
					console.log(`[ClipIdeas] As-is clip already handled by another device — skipping`);
					setPipelineResult({ totalProcessed: 0, totalFailed: 0, totalSkipped: 1, queueItemIds: [] });
					setPipelineProgress({
						currentIndex: 0, totalSegments: 1, clipTitle: clip.title,
						phase: "done", phaseProgress: 100, completedCount: 0,
					});
					setPipelineRunning(false);
					return;
				}
				const asIsClaimId = asIsClaim.item.id;
				const asIsClaimToken = asIsClaim.claimToken;
				// Generate social meta via LLM (if available)
				let socialMeta: Record<string, unknown> = {};
				try {
					const meta = await generateSocialWhereItFits({
						transcript: clip.text || "",
						clipTitle: clip.title,
						durationSec: clip.end_sec - clip.start_sec,
						suggestedPlatform: "all",
							targetPlatforms: eligiblePlatformsFor(clip.end_sec - clip.start_sec),
						aiSettings: aiSettings ? {
							tone: aiSettings.tone,
							length: aiSettings.length,
							hashtagCount: aiSettings.hashtagCount,
							minChars: aiSettings.minChars,
							maxChars: aiSettings.maxChars,
							includeEmojis: aiSettings.includeEmojis,
							includeCTA: aiSettings.includeCTA,
						language: aiSettings.language,
						} : undefined,
						requiredTextRules: requiredTextRules?.map((r) => ({
							id: r.id,
							scopeMode: r.scopeMode,
							platform: r.platform,
							accountId: r.accountId,
							field: r.field,
							mode: r.mode,
							position: r.position,
							text: r.text,
						})),
					});
					if (meta?.platforms?.length > 0) {
						socialMeta = meta as unknown as Record<string, unknown>;
					}
				} catch (metaErr) {
					console.warn("[ClipIdeas] Social meta generation failed for as-is clip (using fallback):", metaErr);
				}

				setPipelineProgress({
					currentIndex: 0,
					totalSegments: 1,
					clipTitle: clip.title,
					phase: "saving",
					phaseProgress: 90,
					completedCount: 0,
				});

				// Finalize the claimed row — use source URL directly (no re-encoding)
				const fin = await finalizeClaim({
					id: asIsClaimId,
					claimToken: asIsClaimToken,
					trimmedVideoUrl: sourceVideoUrl,
					socialMeta,
					clipTitle: clip.title,
				});

				if (fin.ok) {
					console.log(`[ClipIdeas] ✅ As-is clip finalized in pipeline_queue: ${asIsClaimId}`);
					setPipelineResult({ totalProcessed: 1, totalFailed: 0, totalSkipped: 0, queueItemIds: [asIsClaimId] });
				} else if (fin.claimLost) {
					console.warn(`[ClipIdeas] ⚠️ As-is clip claim lost — another device finished it`);
					setPipelineResult({ totalProcessed: 0, totalFailed: 0, totalSkipped: 1, queueItemIds: [] });
				} else {
					console.error(`[ClipIdeas] ❌ Failed to finalize as-is clip`);
					setPipelineResult({ totalProcessed: 0, totalFailed: 1, totalSkipped: 0, queueItemIds: [] });
				}

				setPipelineProgress({
					currentIndex: 0,
					totalSegments: 1,
					clipTitle: clip.title,
					phase: "done",
					phaseProgress: 100,
					completedCount: 1,
				});
			} catch (err) {
				console.error("[ClipIdeas] As-is clip lightweight pipeline failed:", err);
			} finally {
				setPipelineRunning(false);
				releaseBusy();
			}
			return;
		}

		// ── Standard pipeline path (with editor, trimming, effects) ────
		// This path exports via WebCodecs — fail fast on unsupported browsers
		// instead of running load→trim→subtitle and failing at the export step.
		if (!isWebCodecsSupported()) {
			console.warn(`[ClipIdeas] ${WEBCODECS_UNSUPPORTED_MESSAGE}`);
			releaseBusy();
			return;
		}
		const context = buildEditorContext?.();
		if (!context || !sourceVideoUrl || !savesToAccount) { releaseBusy(); return; }

		let effectiveStartSec = clip.start_sec;
		let effectiveEndSec = clip.end_sec;

		if (clip.editedWords && clip.editedWords.length > 0) {
			const activeWords = clip.editedWords.filter((w) => !w.deleted);
			if (activeWords.length > 0) {
				const firstWordStart = activeWords[0].start;
				const lastWordEnd = activeWords[activeWords.length - 1].end;
				if (firstWordStart < effectiveStartSec) {
					console.warn(`[ClipIdeas] Boundary fix: start_sec ${effectiveStartSec.toFixed(2)} → ${firstWordStart.toFixed(2)} (word extends before clip start)`);
					effectiveStartSec = firstWordStart;
				}
				if (lastWordEnd > effectiveEndSec) {
					console.warn(`[ClipIdeas] Boundary fix: end_sec ${effectiveEndSec.toFixed(2)} → ${lastWordEnd.toFixed(2)} (word extends past clip end)`);
					effectiveEndSec = lastWordEnd;
				}
			}
		}

		// Pre-check for a previously-made / in-flight duplicate, unless this is an
		// explicit override. The pipeline emits one clip per ratio variant, so
		// check the clip_key for every ratio it could produce: each target ratio
		// when reframe is on, plus "source" (the runtime fallback when reframe
		// analysis fails, and the only variant when reframe is off).
		if (!recreateNonce) {
			const precheckRatios =
				reframeSettings?.enabled && reframeSettings?.targetRatios?.length
					? [...reframeSettings.targetRatios.map(String), "source"]
					: ["source"];
			const precheckSourceKey = sourceKeyFor({
				provider: analyzableFiles[0]?.provider,
				fileId: analyzableFiles[0]?.id,
				sourceVideoUrl,
			});
			const precheckKeys = await Promise.all(
				Array.from(new Set(precheckRatios)).map((ratio) =>
					computeClipKey({
						sourceKey: precheckSourceKey,
						pipelineId,
						startSec: effectiveStartSec,
						endSec: effectiveEndSec,
						ratio,
					}),
				),
			);
			const conflict = await findClipConflict({
				clipKeys: precheckKeys,
				myDeviceId: getDeviceId(),
			});
			if (conflict) {
				setDuplicateWarning({ index, clipTitle: clip.title, conflict });
				releaseBusy();
				return;
			}
		}

		setPipelineRunning(true);
		setPipelineResult(null);
		setPipelineProgress(null);

		const abortController = new AbortController();
		pipelineAbortRef.current = abortController;

		try {
			const segment = {
				title: clip.title,
				start_sec: effectiveStartSec,
				end_sec: effectiveEndSec,
				reason: clip.reason,
				suggested_platform: clip.suggested_platform,
				hook_quality: clip.hook_quality,
				completeness: clip.completeness,
				engagement: clip.engagement,
				score: clip.score,
				text: clip.text,
				detection_method: clip.detection_method || "llm" as const,
				word_count: clip.text ? clip.text.split(/\s+/).length : 0,
				editedWords: clip.editedWords,
			};

			const result = await processClipSegments({
				segments: [segment],
				sourceVideoUrl,
				sourceVideoName: sourceVideoName || analyzableFiles[0]?.name || "source",
				pipelineId,
				context,
				onProgress: onLocalProgress,
				signal: abortController.signal,
				recreateNonce,
				subtitleSettings: resolveSubtitles(clip.suggested_platform),
				reframeSettings,
				targetPlatforms: eligiblePlatformsFor(effectiveEndSec - effectiveStartSec),
				aiSettings: aiSettings ? {
					tone: aiSettings.tone,
					length: aiSettings.length,
					hashtagCount: aiSettings.hashtagCount,
					minChars: aiSettings.minChars,
					maxChars: aiSettings.maxChars,
					includeEmojis: aiSettings.includeEmojis,
					includeCTA: aiSettings.includeCTA,
						language: aiSettings.language,
				} : undefined,
				requiredTextRules: requiredTextRules?.map((r) => ({
					id: r.id,
					scopeMode: r.scopeMode,
					platform: r.platform,
					accountId: r.accountId,
					field: r.field,
					mode: r.mode,
					position: r.position,
					text: r.text,
				})),
				sourceProvider: analyzableFiles[0]?.provider,
				sourceFileId: analyzableFiles[0]?.id,
				transcriptWords: analyzableFiles.flatMap((f) =>
					(f.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end })),
				),
			});

			setPipelineResult(result);
		} catch (err) {
			console.error("[AutoClip] Single clip pipeline failed:", err);
		} finally {
			setPipelineRunning(false);
			pipelineAbortRef.current = null;
			releaseBusy();
		}
	}, [clips, pipelineRunning, sourceVideoUrl, sourceVideoName, savesToAccount, pipelineId, analyzableFiles, resolveSubtitles, reframeSettings, eligiblePlatformsFor, aiSettings, requiredTextRules, videoGenerationEnabled, onLocalProgress]);

	// ── Auto-Clip Pipeline ────────────────────────────────────────────────

	const buildEditorContext = useCallback((): MediaEditorContext | null => {
		if (!savesToAccount) return null;
		return {
			templatesApiBase: "/api/editor/shotstack-templates",
			templatesApiQuery: "",
			browserRenderUrl: "/api/editor/shotstack/browser-render",
			browserRenderFields: {},
			editorUrlPrefix: `/app/media/editor`,
			backUrl: `/app/media`,
			presignedUploadUrl: "/api/editor/shotstack/presigned-upload",
			confirmUploadUrl: "/api/editor/shotstack/confirm-upload",
			resolveUploadTargetUrl: "/api/editor/shotstack/resolve-upload-target",
		};
	}, [savesToAccount]);

	const handleStartPipeline = useCallback(async () => {
		if (!videoGenerationEnabled) {
			console.warn("[ClipIdeas] Video Generation is disabled — enable it in Generation Settings.");
			return;
		}
		if (!isWebCodecsSupported()) {
			console.warn(`[ClipIdeas] ${WEBCODECS_UNSUPPORTED_MESSAGE}`);
			return;
		}
		if (pipelineRunning || clips.length === 0) return;

		// A guest has no queue: every clip (or the chosen ones) is saved on this device.
		if (!getEditorHost().storage.account) {
			const indices = selectedClipIndices.size > 0 ? [...selectedClipIndices] : clips.map((_, i) => i);
			await generateClipsLocally(indices);
			return;
		}

		const context = buildEditorContext();
		if (!context) {
			console.error("[AutoClip] Cannot build editor context: not signed in");
			return;
		}

		// Find a valid source video URL from the selected files
		const videoUrl = sourceVideoUrl || "";
		const videoName = sourceVideoName || analyzableFiles[0]?.name || "source";

		if (!videoUrl) {
			console.error("[AutoClip] No source video URL available");
			return;
		}

		setPipelineRunning(true);
		setPipelineResult(null);
		setPipelineProgress(null);

		const abortController = new AbortController();
		pipelineAbortRef.current = abortController;

		try {
			// Use only selected clips if any are selected, otherwise all clips
			const clipsToProcess = selectedClipIndices.size > 0
				? clips.filter((_, i) => selectedClipIndices.has(i))
				: clips;
			const segments = clipsToProcess.map((c) => {
				let startSec = c.start_sec;
				let endSec = c.end_sec;
				if (c.editedWords && c.editedWords.length > 0) {
					const activeWords = c.editedWords.filter((w) => !w.deleted);
					if (activeWords.length > 0) {
						const firstWordStart = activeWords[0].start;
						const lastWordEnd = activeWords[activeWords.length - 1].end;
						if (firstWordStart < startSec) startSec = firstWordStart;
						if (lastWordEnd > endSec) endSec = lastWordEnd;
					}
				}
				return {
					title: c.title,
					start_sec: startSec,
					end_sec: endSec,
					reason: c.reason,
					suggested_platform: c.suggested_platform,
					hook_quality: c.hook_quality,
					completeness: c.completeness,
					engagement: c.engagement,
					score: c.score,
					text: c.text,
					detection_method: "llm" as const,
					word_count: c.text ? c.text.split(/\s+/).length : 0,
					editedWords: c.editedWords,
				};
			});

			// Group clips that share the same resolved caption style + eligible
			// platform set. The single-render pipeline burns one video per clip,
			// so grouping lets each clip honor its per-platform caption + length
			// settings without a separate render per platform.
			const groups = new Map<
				string,
				{ subtitleSettings?: SubtitleSettings; targetPlatforms?: string[]; segments: typeof segments }
			>();
			for (const seg of segments) {
				const dur = seg.end_sec - seg.start_sec;
				const subs = resolveSubtitles(seg.suggested_platform);
				const elig = eligiblePlatformsFor(dur);
				const key = `${subs ? JSON.stringify(subs) : "none"}|${(elig ?? []).slice().sort().join(",")}`;
				const g = groups.get(key);
				if (g) g.segments.push(seg);
				else groups.set(key, { subtitleSettings: subs, targetPlatforms: elig, segments: [seg] });
			}

			const aiSettingsPayload = aiSettings ? {
				tone: aiSettings.tone,
				length: aiSettings.length,
				hashtagCount: aiSettings.hashtagCount,
				minChars: aiSettings.minChars,
				maxChars: aiSettings.maxChars,
				includeEmojis: aiSettings.includeEmojis,
				includeCTA: aiSettings.includeCTA,
						language: aiSettings.language,
			} : undefined;
			const requiredTextRulesPayload = requiredTextRules?.map((r) => ({
				id: r.id,
				scopeMode: r.scopeMode,
				platform: r.platform,
				accountId: r.accountId,
				field: r.field,
				mode: r.mode,
				position: r.position,
				text: r.text,
			}));
			const transcriptWords = analyzableFiles.flatMap((f) =>
				(f.words ?? []).map((w) => ({ text: w.text, start: w.start, end: w.end })),
			);

			const aggregate = {
				totalProcessed: 0,
				totalFailed: 0,
				totalSkipped: 0,
				queueItemIds: [] as string[],
			};
			for (const group of groups.values()) {
				if (abortController.signal.aborted) break;
				const groupResult = await processClipSegments({
					segments: group.segments,
					sourceVideoUrl: videoUrl,
					sourceVideoName: videoName,
					pipelineId,
					context,
					onProgress: onLocalProgress,
					signal: abortController.signal,
					subtitleSettings: group.subtitleSettings,
					reframeSettings,
					targetPlatforms: group.targetPlatforms,
					aiSettings: aiSettingsPayload,
					requiredTextRules: requiredTextRulesPayload,
					sourceProvider: analyzableFiles[0]?.provider,
					sourceFileId: analyzableFiles[0]?.id,
					transcriptWords,
				});
				aggregate.totalProcessed += groupResult.totalProcessed;
				aggregate.totalFailed += groupResult.totalFailed;
				aggregate.totalSkipped += groupResult.totalSkipped;
				aggregate.queueItemIds.push(...groupResult.queueItemIds);
			}

			setPipelineResult(aggregate);
		} catch (err) {
			console.error("[AutoClip] Pipeline failed:", err);
		} finally {
			setPipelineRunning(false);
			pipelineAbortRef.current = null;
		}
	}, [pipelineRunning, clips, buildEditorContext, sourceVideoUrl, sourceVideoName, analyzableFiles, pipelineId, resolveSubtitles, reframeSettings, eligiblePlatformsFor, aiSettings, requiredTextRules, videoGenerationEnabled, onLocalProgress]);

	const handleStopPipeline = useCallback(() => {
		pipelineAbortRef.current?.abort();
	}, []);

	// ── Render ────────────────────────────────────────────────────────────

	return (
		<div className="space-y-3 pt-4 border-t border-gray-6" data-tour="clip-ideas">
			{!resultsOnly && (
				<h4 className="px-3 text-2 font-semibold text-gray-11 uppercase tracking-wider flex items-center gap-1.5">
					<span>✦</span> {t("heading")}
					<span className="text-1 font-normal normal-case text-gray-11 ml-1">
						{clippingKey ? ownKeyProviderLabel(clippingKey) : useCloudOffload ? t("cloudAi") : t("localAi")}
					</span>
				</h4>
			)}

			{!resultsOnly && sourceFiles.length === 0 && (
				<div className="px-3 py-3 rounded-lg border border-dashed border-gray-6 bg-gray-1 text-center">
					<p className="text-1 text-gray-11">
						{t("emptySelect")}
					</p>
					<p className="text-10px text-gray-11 mt-1">
						{t("emptyHint")}
					</p>
				</div>
			)}

			{/* Main panel content — only when files are selected */}
			{sourceFiles.length > 0 && (
				<>
			{/* AI cannot run at all (no WASM and no WebGPU — very old browser) */}
			{llmAvailable === false && (
				<div className="px-3 py-2 rounded-lg bg-red-2 dark:bg-red-3/30 border border-red-6 text-1 text-red-11">
					{t("unsupportedBrowser")}
				</div>
			)}

			{/* Un-transcribed files notice */}
			{untranscribedFiles.length > 0 && (
				<div className="px-3 py-2 rounded-lg bg-yellow-2 dark:bg-yellow-3/30 border border-yellow-6 text-1 text-yellow-12 dark:text-yellow-11">
					{t("untranscribed", { count: untranscribedFiles.length })}
				</div>
			)}

			{llmAvailable !== false && (
				<>
					{!resultsOnly && (
						steerHint ? (
							<p className="text-11px text-text-muted leading-relaxed line-clamp-2">
								{t("steeredBy", { line: steerHint })}
							</p>
						) : null
					)}
					{/* CPU-only note when WebGPU is unavailable (wllama still runs) */}
					{webgpuSupported === false && !clippingKey && (
						<div className="px-3 py-2 rounded-lg bg-amber-2 dark:bg-amber-3/30 border border-amber-6 text-11px text-amber-11">
							{t("noWebgpu")}
						</div>
					)}

					{/* Ideas that did not come from the model say so (the cloud card below says it when it shows). */}
					{!resultsOnly && (clippingKey || !(useCloudOffload || modelLoadFailed)) && cloudPhase === "idle" && cloudMessage && (
						<p className="text-10px text-amber-11 leading-relaxed">{cloudMessage}</p>
					)}
					{/* Cloud offload card — mobile/constrained devices generate clip
					    ideas on the always-on cloud worker instead of loading the
					    memory-heavy model in this webview — or when the on-device
					    model fails to load anywhere. */}
					{!resultsOnly && !clippingKey && (useCloudOffload || modelLoadFailed) && (
						<div className="px-3 py-2.5 rounded-lg border border-indigo-6 bg-indigo-2 dark:bg-indigo-3/20 space-y-2.5">
							<div className="flex items-center justify-between">
								<span className="text-1 font-medium text-indigo-11 flex items-center gap-1.5">
									<span>☁️</span> {t("cloudAi")}
								</span>
								{(cloudPhase === "dispatching" || cloudPhase === "running") && (
									<span className="text-10px px-1.5 py-0.5 rounded font-medium bg-accent-3 dark:bg-accent-3/40 text-accent-11">
										◔ {t("working")}
									</span>
								)}
							</div>

							<p className="text-10px text-indigo-11 dark:text-indigo-11/80 leading-relaxed">
								{modelLoadFailed && !useCloudOffload
									? t("cloudAfterLoadFailed")
									: t("cloudOnThisDevice")}
							</p>

							{(cloudPhase === "dispatching" || cloudPhase === "running") && (
								<div className="space-y-1">
									<div className="w-full h-1.5 bg-indigo-3 dark:bg-indigo-3/40 rounded-full overflow-hidden">
										<div className="h-full w-1/3 bg-indigo-9 rounded-full animate-pulse" />
									</div>
									<p className="text-10px text-indigo-11 truncate">
										{cloudMessage || t("working")}
									</p>
								</div>
							)}

							{cloudPhase === "idle" && cloudMessage && (
								<p className="text-10px text-amber-11 leading-relaxed">
									{cloudMessage}
								</p>
							)}

							<button
								type="button"
								onClick={() => void handleAnalyzeCloud()}
								disabled={
									analyzableFiles.length === 0 ||
									cloudPhase === "dispatching" ||
									cloudPhase === "running"
								}
								className="w-full text-1 py-1.5 rounded border border-indigo-6 bg-gray-1 dark:bg-indigo-3/30 text-indigo-11 hover:bg-indigo-3 dark:hover:bg-indigo-3/50 transition-colors disabled:opacity-60"
							>
								{cloudPhase === "dispatching" || cloudPhase === "running"
									? t("generating")
									: `✦ ${analyzableFiles.length > 1 ? t("generateIdeasFiles", { count: analyzableFiles.length }) : t("generateIdeas")}`}
							</button>

							{analyzableFiles.length === 0 && (
								<p className="text-10px text-indigo-11 dark:text-indigo-11/70 text-center">
									{t("needTranscribedCloud")}
								</p>
							)}
						</div>
					)}

					{/* The account's own key answers clipping: one line, nothing to download or load. */}
					{!resultsOnly && clippingKey && (
						<p
							data-testid="clip-ideas-own-key"
							className="px-3 py-2 rounded-lg border border-gray-6 bg-gray-1 dark:bg-gray-3/50 text-1 text-gray-11"
						>
							{t("usingYourKey", { provider: ownKeyProviderLabel(clippingKey) })}
						</p>
					)}

					{/* LLM Model Selection */}
					{!resultsOnly && !useCloudOffload && !clippingKey && (
					<div className="px-3 py-2.5 rounded-lg border border-gray-6 bg-gray-1 dark:bg-gray-3/50 space-y-2.5">
						{/* Status badge row */}
						<div className="flex items-center justify-between">
							<span className="text-1 font-medium text-gray-11">
								{t("aiModel")}
							</span>
							<div className="flex items-center gap-1.5">
								{savingPrefs && (
									<span className="text-10px text-gray-11">{t("saving")}</span>
								)}
								<span
									className={`text-1 px-1.5 py-0.5 rounded font-medium ${
										llmStatus === "ready"
											? "bg-green-3 dark:bg-green-3/40 text-green-11"
											: llmStatus === "loading"
												? "bg-accent-3 dark:bg-accent-3/40 text-accent-11"
												: llmStatus === "error"
													? "bg-red-3 dark:bg-red-3/40 text-red-11"
													: "bg-gray-2 dark:bg-gray-3 text-gray-11"
									}`}
								>
									{llmStatus === "ready"
										? `● ${t("statusReady")}`
										: llmStatus === "loading"
											? `◔ ${t("statusLoading")}`
											: llmStatus === "error"
												? `✕ ${t("statusError")}`
												: `○ ${t("statusNotLoaded")}`}
								</span>
							</div>
						</div>

						{/* The shared picker: backend, model, heavy-device warning, progress and
						    Load. The load itself stays here (handleInitLLM) for the custom
						    GGUF override, the crash breadcrumbs and the per-pipeline save. */}
						<BrowserAiModelPicker
							scope="clipping"
							variant="compact"
							tone="surface"
							disabled={llmStatus === "loading"}
							onLoad={handleInitLLM}
							onChangeModel={() => {
								// Unloads now, or once a run in flight releases the model.
								void import("@/lib/browser-ai/llm-session").then((m) => m.switchLlmModel());
								setLlmNotice(null);
							}}
							progress={llmStatus === "loading" ? loadProgress : null}
							footnote={
								<>
									{t("localFootnote")}
									{selectedBackend === "wllama" && ` ${t("webWorkerFootnote")}`}
								</>
							}
						>
							{/* Advanced: Custom GGUF URL (wllama only) */}
							{selectedBackend === "wllama" && (
								<>
									<button
										type="button"
										onClick={() => setShowAdvanced(!showAdvanced)}
										className="text-10px text-gray-11 hover:text-gray-11 transition-colors"
									>
										{showAdvanced ? "▾" : "▸"} {t("advancedGguf")}
									</button>
									{showAdvanced && (
										<input
											type="url"
											value={customGgufUrl}
											onChange={(e) => setCustomGgufUrl(e.target.value)}
											placeholder="https://huggingface.co/.../model.gguf"
											className="w-full text-10px px-2 py-1.5 rounded border border-gray-6 bg-gray-1 dark:bg-gray-2 text-gray-11 dark:text-gray-12 placeholder-gray-9 dark:placeholder-gray-10"
											disabled={llmStatus === "loading"}
										/>
									)}
								</>
							)}
						</BrowserAiModelPicker>

						{/* Self-healing note: backend fallback or f16 -> f32 variant swap */}
						{llmStatus === "ready" && llmNotice && (
							<p className="text-10px text-amber-11 leading-relaxed">
								{llmNotice}
							</p>
						)}
					</div>
					)}

					{/* Analyze Button */}
					{!resultsOnly && llmStatus === "ready" && (
						<div className="space-y-1.5">
							{analyzableFiles.length === 0 && !analyzing && (
								<p className="text-10px text-gray-11 text-center px-3">
									{t("needTranscribedLocal")}
								</p>
							)}

							{/* Detailed progress card while analyzing */}
							{analyzing && chunkDetail && (
								<div className="px-3 py-2.5 rounded-lg border border-indigo-6 bg-indigo-2/50 space-y-2">
									<div className="flex items-center justify-between">
										<span className="text-1 font-medium text-indigo-11 flex items-center gap-1.5">
											<span className="animate-pulse">◔</span>
											{t("analyzingTranscript")}
										</span>
										<span className="text-10px text-indigo-11">
											{t("elapsed", { seconds: Math.floor((Date.now() - analysisStartRef.current) / 1000) })}
										</span>
									</div>

									{/* Progress bar */}
									<div className="w-full h-1.5 bg-indigo-3 rounded-full overflow-hidden">
										<div
											className="h-full bg-indigo-9 rounded-full transition-all duration-500"
											style={{ width: `${chunkDetail.total > 0 ? (chunkDetail.done / chunkDetail.total) * 100 : 5}%` }}
										/>
									</div>

									{/* Detail rows */}
									<div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-10px">
										<span className="text-indigo-11">{t("section")}</span>
										<span className="text-indigo-12 font-medium text-right">
											{t("nOfTotal", { n: chunkDetail.done + 1, total: chunkDetail.total })}
										</span>

										<span className="text-indigo-11">{t("timeRange")}</span>
										<span className="text-indigo-12 font-medium text-right">
											{formatTimestamp(chunkDetail.chunkStartSec)} → {formatTimestamp(chunkDetail.chunkEndSec)}
										</span>

										<span className="text-indigo-11">{t("wordsInSection")}</span>
										<span className="text-indigo-12 font-medium text-right">
											{chunkDetail.chunkWords.toLocaleString()}
										</span>

										<span className="text-indigo-11">{t("clipsFoundSoFar")}</span>
										<span className="text-indigo-12 font-medium text-right">
											{chunkDetail.clipsFoundSoFar}
										</span>

										<span className="text-indigo-11">{t("status")}</span>
										<span className="text-indigo-12 font-medium text-right">
											{chunkDetail.phase === "analyzing"
												? `🧠 ${t("chunkAnalyzing")}`
												: chunkDetail.phase === "parsing"
													? `📋 ${t("chunkParsing")}`
													: chunkDetail.phase === "scoring"
														? `📊 ${t("chunkScoring")}`
														: chunkDetail.phase === "refining"
															? `✨ ${t("chunkRefining")}`
															: chunkDetail.phase === "quality"
																? `🔍 ${t("chunkQuality")}`
																: `✓ ${t("chunkComplete")}`}
										</span>
									</div>

									<p className="text-10px text-indigo-11 leading-relaxed">
										{t("runningLocally")}
									</p>
								</div>
							)}

							{/* Analyze button (hidden during analysis) */}
							{!analyzing && (
								<div className="px-3">
									<button
										type="button"
										onClick={() => {
											if (localQuoteModelReady) void handleAnalyze();
											else void handleAnalyzeCloud();
										}}
										disabled={
											analyzeTargets.length === 0 ||
											cloudPhase === "dispatching" ||
											cloudPhase === "running"
										}
										className={`w-full py-2 rounded-lg border text-2 font-medium transition-colors flex items-center justify-center gap-2 ${
											analyzeTargets.length === 0
												? "bg-gray-1 text-gray-10 border-gray-6 cursor-not-allowed"
												: "bg-indigo-9 text-white border-indigo-8 hover:bg-indigo-10 shadow-sm"
										} disabled:opacity-70`}
									>
										{analyzeTargets.length === 0 ? (
											<>{t("noFilesToAnalyze")}</>
										) : (
											<>
												{clips.length > 0 ? (
													<>✨ {t("reanalyzeFiles", { count: analyzeTargets.length })}</>
												) : (
													<>✦ {t("analyzeFiles", { count: analyzeTargets.length })}</>
												)}
											</>
										)}
									</button>
								</div>
							)}

							{analyzableFiles.length > 0 && !analyzing && clips.length === 0 && (
								<p className="text-10px text-gray-11 text-center px-3">
									{t("analyzeHint")}
								</p>
							)}
						</div>
					)}

					{/* Analysis Error */}
					{analysisError && (
						<div className="px-3 py-2 rounded-lg bg-red-2 dark:bg-red-3/30 border border-red-6 text-1 text-red-11">
							{analysisError}
						</div>
					)}

					{/* Partial Analysis Resume Banner */}
					{!resultsOnly && partialAnalysis && !analyzing && clips.length > 0 && (
						<div className="px-3 py-3 rounded-lg border border-amber-7 bg-amber-2 space-y-2">
							<div className="flex items-start gap-2">
								<span className="text-amber-11 text-2 mt-0.5">⚠</span>
								<div className="flex-1 min-w-0">
									<p className="text-1 font-medium text-amber-12">
										{t("interrupted")}
									</p>
									<p className="text-11px text-amber-11 mt-0.5">
										{t("interruptedDetail", { done: partialAnalysis.chunksDone, total: partialAnalysis.chunksTotal, count: clips.length })}
									</p>
								</div>
							</div>
							{useCloudOffload ? (
								<button
									type="button"
									onClick={() => void handleAnalyzeCloud()}
									disabled={cloudPhase === "dispatching" || cloudPhase === "running"}
									className="w-full py-1.5 rounded-md border text-1 font-medium transition-colors bg-amber-9 text-white border-amber-8 hover:bg-amber-10 disabled:opacity-50 disabled:cursor-not-allowed"
								>
									{cloudPhase === "dispatching" || cloudPhase === "running"
										? t("generating")
										: `☁️ ${t("regenerateCloud")}`}
								</button>
							) : (
								<>
									<div className="flex items-center gap-2">
										<button
											type="button"
											onClick={handleResumeAnalysis}
											disabled={llmStatus !== "ready"}
											className="flex-1 py-1.5 rounded-md border text-1 font-medium transition-colors bg-amber-9 text-white border-amber-8 hover:bg-amber-10 disabled:opacity-50 disabled:cursor-not-allowed"
										>
											▶ {t("resumeFromChunk", { n: partialAnalysis.chunksDone + 1 })}
										</button>
										<button
											type="button"
											onClick={() => handleAnalyze()}
											disabled={llmStatus !== "ready"}
											className="flex-1 py-1.5 rounded-md border text-1 font-medium transition-colors bg-gray-1 text-gray-11 border-gray-6 hover:bg-gray-2 disabled:opacity-50 disabled:cursor-not-allowed"
										>
											↻ {t("reanalyzeScratch")}
										</button>
									</div>
									{llmStatus !== "ready" && (
										<p className="text-10px text-amber-11">
											{t("loadToResume")}
										</p>
									)}
								</>
							)}
						</div>
					)}
					{clips.length > 0 && (
						<div className="space-y-2">
							<div className="flex items-center justify-between px-3">
								<span className="text-1 font-medium text-gray-11 flex items-center gap-1.5">
									{t("clipsFound", { count: clips.length })}
									{clipsPersisted && (
										<span className="text-10px px-1.5 py-0.5 rounded bg-green-3 text-green-11 font-medium">
											✓ {t("saved")}
										</span>
									)}
									{(() => {
										const overlapCount = clips.filter((c) => c.overlapWarning).length;
										return overlapCount > 0 ? (
											<span className="text-10px px-1.5 py-0.5 rounded bg-amber-3 text-amber-11 font-medium">
												⚠ {t("overlaps", { count: overlapCount })}
											</span>
										) : null;
									})()}
								</span>
								<span className="text-10px text-gray-11">
									{t("sortedByScore")}
								</span>
							</div>

						{/* Search / Filter */}
						{clips.length > 5 && (
							<div className="px-3">
								<div className="relative">
									<input
										type="text"
										placeholder={t("searchPlaceholder")}
										value={clipSearchQuery}
										onChange={(e) => setClipSearchQuery(e.target.value)}
										className="w-full pl-7 pr-7 py-1.5 text-1 rounded-md border border-gray-6 bg-gray-1 text-gray-11 placeholder:text-gray-10 focus:outline-none focus:ring-1 focus:ring-indigo-7 focus:border-indigo-7 transition-colors"
									/>
									<span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-11 text-11px pointer-events-none">🔍</span>
									{clipSearchQuery && (
										<button
											type="button"
											onClick={() => setClipSearchQuery("")}
											className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-11 hover:text-gray-11 text-1 transition-colors"
											aria-label={t("clearSearch")}
										>
											✕
										</button>
									)}
								</div>
							</div>
						)}

						{/* Select Best N Clips */}
						{!resultsOnly && clips.length > 1 && (
							<div className="space-y-1.5 px-3">
								<div className="flex items-center gap-2 flex-wrap">
									<div className="flex items-center gap-1 bg-gray-1 border border-gray-6 rounded-lg overflow-hidden">
										<button
											type="button"
											onClick={handleSelectBest}
											disabled={selectingBest || analyzing}
											className="text-11px px-2.5 py-1.5 font-medium text-indigo-11 hover:bg-indigo-2 transition-colors disabled:opacity-50 whitespace-nowrap flex items-center gap-1.5"
										>
											{selectingBest ? (
												<>
													<span className="animate-spin inline-block w-3 h-3 border-2 border-indigo-7 border-t-indigo-8 rounded-full" />
													{llmStatus !== "ready" ? t("loadingAi") : t("selecting")}
												</>
											) : (
												<>✨ {t("selectBest")}</>
											)}
										</button>
								<input
									type="number"
									min={1}
									max={Math.min(eligibleCount, MAX_CANDIDATE_POOL)}
									value={selectBestCount}
									disabled={selectingBest}
									onChange={(e) => setSelectBestCount(Math.max(1, Math.min(Math.min(eligibleCount, MAX_CANDIDATE_POOL), Number(e.target.value) || 1)))}
									className="w-12 text-center text-1 py-1.5 border-l border-gray-6 bg-gray-1 text-gray-11 focus:outline-none focus:ring-1 focus:ring-indigo-7 disabled:opacity-50"
								/>
							</div>

							{/* Selection summary + bulk actions */}
							{selectedClipIndices.size > 0 && (
								<>
									<span className="text-10px text-emerald-11 font-medium">
										{t("selectedCount", { count: selectedClipIndices.size })}
									</span>
									<button
										type="button"
										onClick={deselectAllClips}
										className="text-10px px-1.5 py-0.5 rounded text-gray-11 hover:text-red-11 hover:bg-red-2 transition-colors"
									>
										{t("clear")}
									</button>
								</>
							)}
							{selectedClipIndices.size === 0 && clips.length > 5 && (
								<button
									type="button"
									onClick={selectAllClips}
									className="text-10px px-1.5 py-0.5 rounded text-gray-11 hover:text-indigo-11 hover:bg-indigo-2 transition-colors"
								>
									{t("selectAll")}
								</button>
							)}

							{/* Eligible clip count note */}
							{clips.length !== eligibleCount && (
								<span className="text-10px text-gray-11" title={t("alreadyGeneratedTitle", { count: clips.length - eligibleCount })}>
									{t("eligible", { n: eligibleCount, total: clips.length })}
								</span>
							)}
						</div>

								{/* AI loading progress during Select Best */}
								{selectingBest && llmStatus !== "ready" && loadProgress.msg && (
									<div className="flex items-center gap-2 px-2 py-1.5 rounded-md bg-indigo-2 border border-indigo-6">
										<div className="flex-1 min-w-0">
											<div className="flex items-center justify-between mb-0.5">
												<span className="text-10px text-indigo-11 font-medium truncate">{loadProgress.msg}</span>
												<span className="text-10px text-indigo-11 tabular-nums">{loadProgress.pct}%</span>
											</div>
											<div className="w-full h-1 bg-indigo-3 rounded-full overflow-hidden">
												<div
													className="h-full bg-indigo-9 rounded-full transition-all duration-300"
													style={{ width: `${loadProgress.pct}%` }}
												/>
											</div>
										</div>
									</div>
								)}
							</div>
						)}

							{/* Social Meta Generation Controls */}
							{!resultsOnly && llmStatus === "ready" && clipsWithoutMeta.length > 0 && (
								<div className="px-3 py-2.5 rounded-lg border border-gray-6 bg-gray-1 space-y-2">
									<div className="flex items-center justify-between">
										<span className="text-10px font-medium text-gray-11 uppercase tracking-wider">
											{t("socialMeta")}
										</span>
										<span className="text-10px text-gray-11">
											{t("metaGenerated", { done: clips.length - clipsWithoutMeta.length, total: clips.length })}
										</span>
									</div>

									<div className="flex items-center gap-1.5">
										{/* Generate 1 */}
										{!batchGenerating && (
											<button
												type="button"
												onClick={() => handleBatchGenerate(1)}
												className="text-10px px-2 py-1 rounded border border-gray-6 bg-gray-1 text-gray-11 hover:bg-gray-2 transition-colors"
											>
												{t("genOne")}
											</button>
										)}

										{/* Generate N */}
										{!batchGenerating && (
											<div className="flex items-center gap-0.5">
												<button
													type="button"
													onClick={() => handleBatchGenerate(batchCount || undefined)}
													className="text-10px px-2 py-1 rounded-l border border-gray-6 bg-gray-1 text-gray-11 hover:bg-gray-2 transition-colors"
												>
													{t("generate")}
												</button>
												<input
													type="number"
													min={1}
													max={clipsWithoutMeta.length}
													value={batchCount || clipsWithoutMeta.length}
													onChange={(e) => setBatchCount(Math.max(0, parseInt(e.target.value) || 0))}
													className="w-8 text-10px px-1 py-1 border border-l-0 border-gray-6 bg-gray-1 text-gray-11 text-center rounded-r"
												/>
											</div>
										)}

										{/* Batch progress */}
										{batchGenerating && (
											<div className="flex items-center gap-1.5 flex-1">
												<span className="text-10px text-indigo-11 animate-pulse">
													◔ {batchProgress.done}/{batchProgress.total}…
												</span>
												<button
													type="button"
													onClick={handleStopBatch}
													className="text-10px px-1.5 py-0.5 rounded border border-red-6 bg-red-2 text-red-11 hover:bg-red-3 transition-colors"
												>
													{t("stop")}
												</button>
											</div>
										)}

										{/* Spacer */}
										<div className="flex-1" />

										{/* Auto-generate toggle */}
										<label className="flex items-center gap-1 cursor-pointer select-none">
											<span className="text-10px text-gray-11">{t("auto")}</span>
											<button
												type="button"
												role="switch"
												aria-checked={bgGenerateEnabled}
												onClick={() => setBgGenerateEnabled(!bgGenerateEnabled)}
												className={`relative inline-flex h-4 w-7 items-center rounded-full transition-colors ${
													bgGenerateEnabled ? "bg-indigo-9" : "bg-gray-4"
												}`}
											>
												<span
													className={`inline-block h-3 w-3 transform rounded-full bg-gray-1 transition-transform ${
														bgGenerateEnabled ? "translate-x-3.5" : "translate-x-0.5"
													}`}
												/>
											</button>
										</label>
									</div>

									{bgGenerateEnabled && !batchGenerating && (
										<p className="text-10px text-indigo-11">
											⚡ {t("autoGenerating")}
										</p>
									)}
								</div>
							)}

					{/* Auto-Clip Pipeline Controls */}
					{!resultsOnly && savesToAccount && sourceVideoUrl && !analyzing && (
						<div className="space-y-2">
							{otherDeviceClips.length > 0 && (
								<div className="px-3 py-2 rounded-lg border border-accent-6 bg-accent-2/60 text-11px text-accent-11">
									<div className="font-medium flex items-center gap-1.5">
										<span className="animate-pulse">◔</span>
										{t("otherDevices", { count: otherDeviceClips.length })}
									</div>
									<div className="mt-0.5 text-accent-11 truncate">
										{otherDeviceClips.map((c) => c.clip_title).filter(Boolean).slice(0, 3).join(", ")}
										{otherDeviceClips.length > 3 ? "…" : ""}
									</div>
								</div>
							)}
							{pipelineRunning && pipelineProgress && (
								<div className="px-3 py-2.5 rounded-lg border border-emerald-6 bg-emerald-2/50 space-y-2">
									<div className="flex items-center justify-between">
										<span className="text-1 font-medium text-emerald-11 flex items-center gap-1.5">
											<span className="animate-pulse">◔</span>
											{t("creatingClip", { n: pipelineProgress.currentIndex + 1, total: pipelineProgress.totalSegments })}
										</span>
										<button type="button" onClick={handleStopPipeline} className="text-10px px-1.5 py-0.5 rounded border border-red-6 bg-red-2 text-red-11 hover:bg-red-3 transition-colors">{t("stop")}</button>
									</div>
									<div className="w-full h-1.5 bg-emerald-3 rounded-full overflow-hidden">
										<div className="h-full bg-emerald-9 rounded-full transition-all duration-500" style={{ width: `${((pipelineProgress.currentIndex + (pipelineProgress.phaseProgress / 100)) / pipelineProgress.totalSegments) * 100}%` }} />
									</div>
									<div className="grid grid-cols-2 gap-x-3 gap-y-0.5 text-10px">
										<span className="text-emerald-11">{t("clip")}</span>
										<span className="text-emerald-12 font-medium text-right truncate">{pipelineProgress.clipTitle}</span>
										<span className="text-emerald-11">{t("phase")}</span>
										<span className="text-emerald-12 font-medium text-right">{phaseLabel(pipelineProgress.phase)}</span>
										<span className="text-emerald-11">{t("completed")}</span>
										<span className="text-emerald-12 font-medium text-right">{pipelineProgress.completedCount} / {pipelineProgress.totalSegments}</span>
									</div>
									{pipelineProgress.error && <p className="text-10px text-red-11">⚠ {pipelineProgress.error}</p>}
								</div>
							)}
							{localMade && !pipelineRunning && (
								<div className={`px-3 py-2 rounded-lg border text-1 ${localMade.failed.length === 0 ? "bg-green-2 border-green-6 text-green-11" : "bg-yellow-2 border-yellow-6 text-yellow-11"}`}>
									<p>
										✓ {t("localSaved", { count: localMade.made.length, failed: localMade.failed.length })}
									</p>
									<ul className="mt-1 space-y-0.5">
										{localMade.made.map((m) => (
											<li key={m.id}>
												<a href={m.href} className="underline hover:no-underline">{m.name}</a>
											</li>
										))}
										{localMade.failed.map((f) => (
											<li key={f.title} className="text-red-11">{f.title}: {f.error}</li>
										))}
									</ul>
								</div>
							)}
							{pipelineResult && !pipelineRunning && (
								<div className={`px-3 py-2 rounded-lg border text-1 ${pipelineResult.totalFailed === 0 ? "bg-green-2 border-green-6 text-green-11" : "bg-yellow-2 border-yellow-6 text-yellow-11"}`}>
									✓ {t("pipelineResult", { count: pipelineResult.totalProcessed, failed: pipelineResult.totalFailed, skipped: pipelineResult.totalSkipped })}
								</div>
							)}
							{!pipelineRunning && (
								<div className="px-3">
									<button
										type="button"
										onClick={handleStartPipeline}
										disabled={generateCount === 0 || !videoGenerationEnabled || !exportCaps.webCodecsSupported}
										title={
											!videoGenerationEnabled
												? t("videoGenOffTitle")
												: !exportCaps.webCodecsSupported
													? WEBCODECS_UNSUPPORTED_MESSAGE
													: selectedClipIndices.size > 0
														? t("generateSelectedTitle", { count: generateCount })
														: undefined
										}
										className="w-full py-2 rounded-lg border text-2 font-medium transition-colors flex items-center justify-center gap-2 bg-emerald-9 text-white border-emerald-8 hover:bg-emerald-10 shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
									>
										🎬 {!getEditorHost().storage.account ? t("makeVideoClips", { count: generateCount }) : t("generateVideoClips", { count: generateCount })}
										{selectedClipIndices.size > 0 && selectedClipIndices.size < clips.length && (
											<span className="text-emerald-11 text-10px font-normal">({t("nOfTotal", { n: selectedClipIndices.size, total: clips.length })})</span>
										)}
									</button>
								</div>
							)}
							{!videoGenerationEnabled && (
								<p className="text-11px text-amber-11 text-center px-3">
									{t("videoGenOff")}
								</p>
							)}
							{videoGenerationEnabled && !exportCaps.webCodecsSupported && (
								<p className="text-11px text-red-11 text-center px-3">
									{WEBCODECS_UNSUPPORTED_MESSAGE}
								</p>
							)}
							{videoGenerationEnabled && exportCaps.webCodecsSupported && exportCaps.isMobile && (
								<p className="text-11px text-amber-11 text-center px-3">
									{MOBILE_EXPORT_WARNING}
								</p>
							)}
						</div>
					)}

							{(() => {
								const query = clipSearchQuery.toLowerCase().trim();
								const filtered = query
									? clips
										.map((clip, i) => ({ clip, originalIndex: i }))
										.filter(({ clip }) =>
											(clip.title || "").toLowerCase().includes(query) ||
											(clip.text || "").toLowerCase().includes(query) ||
											(clip.reason || "").toLowerCase().includes(query) ||
											(clip.socialMeta?.platforms || []).some(p =>
												p.title.toLowerCase().includes(query) ||
												p.description.toLowerCase().includes(query),
											),
										)
									: clips.map((clip, i) => ({ clip, originalIndex: i }));

								return (
									<>
										{query && (
											<p className="text-10px text-gray-11 px-3">
												{t("showingMatches", { shown: filtered.length, count: clips.length, query: clipSearchQuery })}
											</p>
										)}
										<div
											className="overflow-y-auto space-y-1.5 -mr-1 pr-1"
											style={{ maxHeight: "calc(min(70vh, 640px))" }}
										>
											{filtered.map(({ clip, originalIndex }) => (
												<ClipCard
													key={`clip-${originalIndex}`}
													clip={clip}
													index={originalIndex}
													onGenerateSocialMeta={handleGenerateSocialMeta}
													onUpdateSocialMeta={handleUpdateSocialMeta}
													onGenerateClip={handleGenerateSingleClip}
													onDismiss={handleDismissClip}
													onUpdateClipText={handleUpdateClipText}
													canGenerate={!!(savesToAccount && sourceVideoUrl) && videoGenerationEnabled}
													pipelineRunning={pipelineRunning}
													generateDisabled={!exportCaps.webCodecsSupported && !(clip.isFullVideo && !videoEffectsEnabled)}
													generateDisabledTitle={WEBCODECS_UNSUPPORTED_MESSAGE}
													touchFriendly={exportCaps.isMobile}
													sourceWords={analyzableFiles[0]?.words}
													isSelected={selectedClipIndices.has(originalIndex)}
													onToggleSelect={toggleClipSelection}
													generations={clipGenerations[originalIndex]}
													likeMode={likeMode}
													onToggleLike={handleToggleLike}
													hideSocialMeta={hideSocialMeta}
													onOpenReview={onOpenReview}
													relatedContext={relatedContextFor(clip)}
													onSwapSlot={handleSwapSlot}
													onUseRelated={handleUseRelated}
												/>
											))}
											{filtered.length === 0 && query && (
												<div className="py-6 text-center text-2 text-gray-11">
													{t("noMatches", { query: clipSearchQuery })}
												</div>
											)}
										</div>
									</>
								);
							})()}
						</div>
					)}
				</>
			)}
			</>
			)}

			{duplicateWarning && (
				<div className="fixed inset-0 z-(--layer-float) flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
					<div className="w-full max-w-sm rounded-xl bg-gray-1 shadow-xl border border-gray-6 p-4 space-y-3">
						<div className="flex items-start gap-2">
							<span className="text-amber-11 text-4 leading-none">⚠</span>
							<div className="space-y-1">
								<h5 className="text-2 font-semibold text-gray-12">
									{duplicateWarning.conflict.kind === "previously-made"
										? t("dupMadeTitle")
										: t("dupElsewhereTitle")}
								</h5>
								<p className="text-1 text-gray-11">
									{duplicateWarning.conflict.kind === "previously-made" ? (
										<>
											{t("dupMadeBody", {
												title: duplicateWarning.conflict.row.clip_title || duplicateWarning.clipTitle,
												status: duplicateWarning.conflict.row.status ? ` (${duplicateWarning.conflict.row.status})` : "",
											})}
											{" "}{t("dupRecreateNote")}
										</>
									) : (
										<>
											{t("dupElsewhereBody", {
												title: duplicateWarning.clipTitle,
												device: duplicateWarning.conflict.row.claimed_by ? ` (${duplicateWarning.conflict.row.claimed_by})` : "",
											})}
											{" "}{t("dupRecreateNote")}
										</>
									)}
								</p>
							</div>
						</div>
						<div className="flex justify-end gap-2 pt-1">
							<button
								type="button"
								onClick={() => setDuplicateWarning(null)}
								className="px-3 py-1.5 rounded-lg text-1 font-medium border border-gray-6 text-gray-11 hover:bg-gray-2"
							>
								{t("cancel")}
							</button>
							<button
								type="button"
								onClick={() => {
									const idx = duplicateWarning.index;
									setDuplicateWarning(null);
									// Fresh nonce → distinct clip_key → a genuinely separate clip.
									void handleGenerateSingleClip(idx, crypto.randomUUID());
								}}
								className="px-3 py-1.5 rounded-lg text-1 font-medium bg-amber-9 text-white hover:bg-amber-10"
							>
								{t("recreateAnyway")}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
