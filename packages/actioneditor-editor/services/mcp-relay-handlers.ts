"use client";

/**
 * mcp-relay-handlers.ts — Default browser-runtime MCP tool handlers.
 *
 * These run inside a connected browser session (dispatched via the relay bus)
 * and use the same in-browser libraries the UI uses: local-LLM clip detection
 * and social-copy generation. Heavy render pipelines (videos_from_clips /
 * videos_from_csv / generate_run) are registered by the Generate section UI at
 * runtime (registerMcpRelayHandler) because they need editor/planner context;
 * this module provides the always-available handlers.
 *
 * Heavy imports are loaded lazily so mounting the relay never bloats a page.
 */

import { currentRelayJobId } from "./relay-job-context";
import { planLineFor } from "@/lib/business/client";
import { planPostsLine } from "@/lib/business/plan";
import { WORKFLOW_SAVE_ARG } from "@/lib/fleet/workflow-stamp";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { fetchAllBrowsePages } from "@/lib/util/browse-all-pages";
import { GUEST_EDITOR_CONTEXT } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { canvasSummary } from "@/lib/mcp/quality-defaults";
import type { CheckedDocument } from "@/lib/doc-parse/check-document";
import { resolveVideoFormat } from "@/lib/mcp/video-format";
import { savedCopyWouldReplaceSession, sessionReloadFields } from "@/lib/mcp/visible-editor";
import { isGraphicKind } from "@/lib/template/components/graphics-catalog";
import { isLook, LOOKS, type MotionSpec } from "@/lib/template/components/motion";
import { isUserKindSlug } from "@/lib/template/components/user-kinds";
import {
	discoverFeedHref,
	looksLikeFeed,
	looksLikeHtml,
} from "@/lib/rss/discover";
import { TAB_CANNOT_READ, fetchPublicInTab, tabFetchTarget } from "@/lib/rss/tab-fetch";
import { trimFeedXml } from "@/lib/rss/trim-feed";
import { FEED_BODY_MAX_BYTES, FEED_POST_MAX_BYTES } from "@/lib/rss/types";
import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import { loadedSttModelId } from "@/lib/transcript/stt-model";
import { transcribeStatusMessage } from "@/lib/transcript/status";
import { buildFullEditorContext } from "../editor/generate/controls";
import {
	getMcpRelayPipelineId,
	type McpProgress,
	type McpRelayHandler,
} from "./mcp-relay-client";
import { splitResumedTabFiles } from "@/lib/source/vision/tab-resume";
import { PARTS_RESUME_MARK, type PageTranscribeResume, pageTranscribeResume } from "@/lib/transcript/page-resume";
import { BACKGROUND_REQUEST_HEADER } from "@/lib/plan/upgrade-offers";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import { copyMediaIntoStorage, reportWebsiteCopy } from "./copy-media";

// ─── provider_browse ──────────────────────────────────────────────────────────
// Browse live external providers through the user's session (cookie-authed
// routes). Returns the route payload as-is.

const rssPollFeed: McpRelayHandler = async (args, onProgress, signal) => {
	const feedId = String(args.feedId ?? "");
	const url = String(args.url ?? "");
	if (!feedId || !url) throw new Error("feedId and url are required");
	// The desktop app, then a plain fetch (lib/rss/tab-fetch.ts). A failure
	// here fails the check: no server of ours reads a feed. The feed's own size setting rides on
	// the job; a tab from before that has none and reads up to the default.
	const maxBytes =
		typeof args.maxBytes === "number" && args.maxBytes > 0
			? args.maxBytes
			: FEED_BODY_MAX_BYTES;
	let fetched = await fetchPublicInTab(url, {
		etag: typeof args.etag === "string" ? args.etag : null,
		lastModified:
			typeof args.lastModified === "string" ? args.lastModified : null,
		maxBytes,
	});
	if (!fetched.ok) {
		throw new Error(fetched.error || TAB_CANNOT_READ);
	}
	if (
		!fetched.notModified &&
		looksLikeHtml(fetched.body ?? "", fetched.contentType) &&
		!looksLikeFeed(fetched.body ?? "")
	) {
		const href = discoverFeedHref(fetched.body ?? "", url);
		if (!href) throw new Error("That page has no RSS or Atom feed link");
		fetched = await fetchPublicInTab(href, { maxBytes });
		if (!fetched.ok) {
			throw new Error(fetched.error || TAB_CANNOT_READ);
		}
	}
	const res = await fetch(
		`/api/pipeline-rss-feeds/${encodeURIComponent(feedId)}/ingest-document`,
		{
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				// The newest items only when the whole feed is more than one
				// request to our server may carry (lib/rss/trim-feed.ts).
				xml: trimFeedXml(fetched.body ?? "", FEED_POST_MAX_BYTES).xml,
				etag: fetched.etag ?? null,
				lastModified: fetched.lastModified ?? null,
				notModified: fetched.notModified === true,
				countTowardDaily: args.countTowardDaily === true,
			}),
		},
	);
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error || `Ingest failed (${res.status})`);
	}
	const saved = (await res.json()) as { result?: { media?: unknown } & Record<string, unknown> } & Record<string, unknown>;
	const { media, ...result } = saved.result ?? {};
	const mediaCopied = await copyMediaIntoStorage(
		media,
		(raw) => String(raw.itemId ?? ""),
		({ raw }, stored) =>
			fetch(`/api/pipeline-rss-feeds/${encodeURIComponent(feedId)}/items/${encodeURIComponent(String(raw.itemId ?? ""))}`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ hostedUrl: stored.url, contentType: stored.contentType }),
			}),
		onProgress,
		signal,
	);
	return { ...saved, result: { ...result, imported: Number(result.imported ?? 0), mediaCopied: mediaCopied.copied, mediaLeft: mediaCopied.left } };
};

/**
 * One file at a URL, brought into the person's storage by this computer
 * (lib/mcp/source-pull-local.ts): the desktop app downloads it, or the tab
 * does when the site lets a browser read it, and it is uploaded to My Files
 * like a file they picked. No server of ours contacts the other site, and
 * there is no size cap of ours on the download. A document is read here too,
 * before it is stored. A failure is the call's answer: nothing else tries.
 */
const sourcePullUrl: McpRelayHandler = async (args, onProgress, signal) => {
	const url = String(args.url ?? "");
	const name = String(args.name ?? "").trim();
	const target = tabFetchTarget(url);
	if ("error" in target) throw new Error(target.error);
	const { pullDocumentToThisComputer, pullFileToThisComputer } = await import("./pull-url-file");
	const mediaType = String(args.mediaType ?? "");
	onProgress?.({ message: "Downloading the file on this computer…" });
	const expected = mediaType === "video" || mediaType === "audio" || mediaType === "image" ? mediaType : undefined;
	const got: { file: File; via: "desktop" | "direct"; document?: CheckedDocument } =
		mediaType === "document"
			? await pullDocumentToThisComputer(target.url.toString(), { name, signal })
			: await pullFileToThisComputer(target.url.toString(), { name, mediaType, expected, signal });
	if (signal?.aborted) throw new Error("Cancelled");
	onProgress?.({ message: "Uploading to My Files…" });
	const { uploadToSource } = await import("./pipeline-source-upload");
	// A HighLevel workflow's pull: its save stamp goes with this upload and no other on the page (lib/storage/workflow-save-context.ts).
	const up = await uploadToSource({ provider: "SharedStorage", sourceId: "", parentFolderId: "", file: got.file, workflowSave: args[WORKFLOW_SAVE_ARG] });
	if (!up.url) throw new Error("The upload gave no address for the file");
	return {
		url: up.url,
		fileId: up.fileId || null,
		contentType: got.file.type || up.contentType || null,
		sizeBytes: got.file.size,
		via: got.via,
		...(got.document ? { document: got.document } : {}),
	};
};

const websitePollSource: McpRelayHandler = async (args, onProgress, signal) => {
	const sourceId = String(args.sourceId ?? "");
	const pages = Array.isArray(args.pages) ? args.pages : [];
	if (!sourceId || pages.length === 0) {
		throw new Error("sourceId and pages are required");
	}
	const fetched: Array<Record<string, unknown>> = [];
	for (const item of pages) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const url = typeof row.url === "string" ? row.url : "";
		if (!url) continue;
		const result = await fetchPublicInTab(url, {
			etag: typeof row.etag === "string" ? row.etag : null,
			lastModified:
				typeof row.lastModified === "string" ? row.lastModified : null,
		});
		if (!result.ok) {
			fetched.push({
				url,
				error: result.error || TAB_CANNOT_READ,
			});
			continue;
		}
		fetched.push({
			url,
			html: result.body ?? "",
			etag: result.etag ?? null,
			lastModified: result.lastModified ?? null,
			notModified: result.notModified === true,
		});
	}
	const res = await fetch(
		`/api/pipeline-websites/${encodeURIComponent(sourceId)}/ingest-document`,
		{
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ pages: fetched }),
		},
	);
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error || `Ingest failed (${res.status})`);
	}
	const { media, ...result } = (await res.json()) as { media?: unknown } & Record<string, unknown>;
	const mediaCopied = await copyMediaIntoStorage(
		media,
		(raw) => String(raw.pageId ?? ""),
		reportWebsiteCopy(sourceId),
		onProgress,
		signal,
	);
	return { ...result, imported: mediaCopied.copied, mediaLeft: mediaCopied.left };
};

const GOOGLE_TRENDS_RSS = "https://trends.google.com/trending/rss?geo=US";
const TIKTOK_HASHTAG_US =
	"https://ads.tiktok.com/business/creativecenter/inspiration/popular/hashtag/pc/en?region=US&period=7";
const X_EXPLORE = "https://x.com/explore?lang=en";
const PINTEREST_TRENDS = "https://trends.pinterest.com/";

const trendPoll: McpRelayHandler = async (args) => {
	const sources = Array.isArray(args.sources)
		? (args.sources as string[])
		: ["google_trends", "tiktok_hashtag"];
	const upserts: Array<{ source: string; upserted: number }> = [];

	if (sources.includes("google_trends")) {
		const fetched = await fetchPublicInTab(GOOGLE_TRENDS_RSS);
		if (fetched.ok && fetched.body) {
			const titles = [...fetched.body.matchAll(/<title>([\s\S]*?)<\/title>/gi)]
				.map((m) => m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim())
				.filter((t) => t && !/^trending/i.test(t))
				.slice(0, 30);
			const res = await fetch("/api/inspiration/poll", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					source: "google_trends",
					items: titles.map((query, rank) => ({
						query,
						rank: rank + 1,
						status: "active",
					})),
				}),
			});
			if (res.ok) {
				const json = (await res.json()) as { upserted?: number };
				upserts.push({ source: "google_trends", upserted: json.upserted ?? 0 });
			}
		}
	}

	for (const [source, url] of [
		["tiktok_hashtag", TIKTOK_HASHTAG_US],
		["x_explore", X_EXPLORE],
		["pinterest_trends", PINTEREST_TRENDS],
	] as const) {
		if (!sources.includes(source)) continue;
		const fetched = await fetchPublicInTab(url);
		if (!fetched.ok || !fetched.body) continue;
		const hashes = [...fetched.body.matchAll(/#([A-Za-z0-9_]{2,40})/g)]
			.map((m) => m[1])
			.slice(0, 24);
		if (!hashes.length) continue;
		const res = await fetch("/api/inspiration/poll", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				source,
				items: hashes.map((query, rank) => ({
					query,
					rank: rank + 1,
					status: "active",
				})),
			}),
		});
		if (res.ok) {
			const json = (await res.json()) as { upserted?: number };
			upserts.push({ source, upserted: json.upserted ?? 0 });
		}
	}

	return { ok: true, upserts };
};

const providerBrowse: McpRelayHandler = async (args) => {
	const provider = String(args.provider ?? "");
	const sourceId = String(args.sourceId ?? "");
	const folderId = args.folderId ? String(args.folderId) : "";

	const { items, firstPage } = await fetchAllBrowsePages((offset, limit) => {
		const qs = new URLSearchParams({
			limit: String(limit),
			offset: String(offset),
		});
		switch (provider) {
			case "HighLevel":
				qs.set("location_id", sourceId);
				if (folderId) qs.set("parent_id", folderId);
				return `/api/ghl/media/browse?${qs}`;
			case "SharedStorage":
				if (folderId) qs.set("parent_id", folderId);
				return `/api/ghl/media/browse-shared?${qs}`;
			default:
				throw new Error(`Unsupported provider: ${provider}`);
		}
	});
	return { ...firstPage, items, has_more: false, total: items.length };
};

// ─── shared transcription plumbing ───────────────────────────────────────────

/** Writes one transcript state to wherever this caller keeps transcripts. */
type TranscriptPatch = (body: Record<string, unknown>) => Promise<unknown>;

/**
 * Build a patcher that commits in call order.
 *
 * The partial-progress writes are fire-and-forget, so without a chain a stray
 * `{status:"processing"}` can land *after* the final `{status:"done"}` and revert
 * the status — which then reads as "no completed transcript" to everything
 * downstream. Chaining guarantees the last enqueued patch wins.
 *
 * Progress that is not kept is told again with the next piece. The finished
 * transcript is what the job is for: it is sent up to three times, and the job
 * fails when it was not kept. Its next run goes on from the pieces that were.
 */
function transcriptPatcher(
	label: string,
	url: string,
	body: (patch: Record<string, unknown>) => Record<string, unknown>,
): TranscriptPatch {
	let chain: Promise<unknown> = Promise.resolve();
	const send = async (patch: Record<string, unknown>): Promise<void> => {
		for (let tries = 1; ; tries++) {
			const res = await fetch(url, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify(body(patch)),
			}).catch((err) => console.warn(`[${label}] persist failed:`, err));
			if (res?.ok || patch.status !== "done") return;
			if (tries >= 3) throw new Error("The transcript could not be saved.");
			await new Promise((next) => setTimeout(next, tries * 2_000));
		}
	};
	return (patch) => {
		const sent = chain.then(() => send(patch));
		chain = sent.catch(() => undefined);
		return sent;
	};
}

/**
 * Transcribe one media URL, reporting progress and persisting as it goes.
 *
 * The three transcribe handlers differ only in where the transcript is written
 * and what they return; this is the part that is the same, kept in one place so a
 * fix to the progress mapping or the partial-persistence behaviour reaches all of
 * them rather than one.
 */
async function transcribeAndPersist(opts: {
	url: string;
	mediaType: "video" | "audio";
	patch: TranscriptPatch;
	onProgress: McpProgress;
	/** The job's cancel: stops the download, the decode and Whisper. */
	signal?: AbortSignal;
	/**
	 * Whisper's first load in a tab is a download of 240 to 560 MB. "ask" (the
	 * default) for a job someone asked for; "never" for the scan's background
	 * jobs, which then fail with words the server reads as "run it on the
	 * worker" (lib/mcp/retryable.ts). A box's Chrome downloads either way.
	 */
	download?: DownloadMode;
	/**
	 * What an earlier run of this file saved before it stopped: its chunks are
	 * not heard again (lib/transcript/page-resume.ts).
	 */
	resume?: PageTranscribeResume | null;
}) {
	const { transcribeMediaUrl } = await import("@/lib/transcript/browser");
	const { applyNoSpeechGuard } = await import("@/lib/transcript/no-speech");
	const { whisperLoadReport } = await import("@/lib/transcript/whisper-load-progress");
	let loadProgress = 2;
	const raw = await transcribeMediaUrl({
		url: opts.url,
		mediaType: opts.mediaType,
		signal: opts.signal,
		download: opts.download,
		betweenChunks: letWaitingJobsRun,
		...(opts.resume?.unit === "chunks"
			? {
					startChunk: opts.resume.startChunk,
					partialWords: opts.resume.words,
					partialChunksTotal: opts.resume.chunksTotal,
					language: opts.resume.language,
				}
			: {}),
		onProgress: (p) => {
			switch (p.phase) {
				case "loading-model": {
					// Loaded already, read from the cache or downloading, and how far:
					// it sat at "Loading Whisper… 5%" for the whole load.
					const report = whisperLoadReport(
						{
							inMemory: p.modelInMemory === true,
							cached: p.cached ?? null,
							loadedBytes: p.loadedBytes ?? 0,
							totalBytes: p.totalBytes ?? null,
						},
						loadProgress,
					);
					loadProgress = report.progress;
					opts.onProgress({
						phase: "loading",
						message: report.message,
						progress: report.progress,
					});
					break;
				}
				case "fetching": {
					const pct = p.totalBytes
						? Math.round(((p.loadedBytes ?? 0) / p.totalBytes) * 10) + 8
						: 8;
					opts.onProgress({
						phase: "fetching",
						message: "Downloading media…",
						progress: Math.min(18, pct),
					});
					break;
				}
				case "extracting":
					opts.onProgress({
						phase: "extracting",
						message: "Extracting audio…",
						progress: 20,
					});
					break;
				case "transcribing": {
					const done = p.chunksDone ?? 0;
					const total = p.chunksTotal ?? 0;
					const pct = total ? Math.round((done / total) * 75) + 20 : 25;
					opts.onProgress({
						phase: "transcribing",
						message: transcribeStatusMessage("Local Browser", done, total),
						progress: Math.min(95, pct),
						...(total > 0 ? { chunksDone: done, chunksTotal: total } : {}),
					});
					break;
				}
				case "gap-fill":
					opts.onProgress({
						phase: "transcribing",
						message: "Filling gaps…",
						progress: 96,
					});
					break;
			}
		},
		onChunkComplete: (cp) => {
			// Best-effort partial persistence so long jobs survive a disconnect.
			void opts.patch({
				status: "processing",
				transcript: {
					model: loadedSttModelId(),
					language: cp.language || "en",
					text: joinCaptionWords(cp.partialWords.map((w) => w.text)),
					words: cp.partialWords,
					duration_sec: null,
					// What a retry hears the rest of the file in.
					...(cp.language ? { languageHeard: cp.language } : {}),
				},
				chunksDone: cp.chunksDone,
				chunksTotal: cp.chunksTotal,
			});
		},
	});
	// Whisper's stock words over music or silence ("You") become no speech
	// before the transcript is saved (lib/transcript/no-speech.ts).
	return applyNoSpeechGuard(raw);
}

/**
 * What a transcription does between two stretches of the file: on a machine, whatever waits for its
 * browser has a turn (runWaitingJobs). A person's own tab goes straight on.
 */
async function letWaitingJobsRun(): Promise<void> {
	const { runWaitingJobs } = await import("./mcp-relay-client");
	await runWaitingJobs();
}

/** Result fields for a transcript the no-speech guard emptied. */
async function noSpeechResult(doc: { noSpeech?: boolean } | null | undefined) {
	if (doc?.noSpeech !== true) return {};
	const { NO_SPEECH_MESSAGE } = await import("@/lib/transcript/no-speech");
	return { noSpeech: true, message: NO_SPEECH_MESSAGE };
}

// ─── source_transcribe ──────────────────────────────────────────────────────
// Transcribe a media URL locally (Whisper) and persist the transcript. Streams
// progress and persists partial chunks so a disconnect can resume. Shares the
// exact pipeline the Transcribe button uses (lib/transcript/browser).

const sourceTranscribe: McpRelayHandler = async (args, onProgress, signal) => {
	const provider = String(args.provider ?? "");
	const fileId = String(args.fileId ?? "");
	const url = String(args.url ?? "");
	const mediaType = String(args.mediaType ?? "");
	const name = args.name ? String(args.name) : undefined;
	if (!provider || !fileId || !url) {
		throw new Error("provider, fileId, and url are required");
	}
	if (mediaType !== "video" && mediaType !== "audio") {
		throw new Error("mediaType must be 'video' or 'audio'");
	}

	const sourceId = args.sourceId ? String(args.sourceId) : "";
	const existingQs = new URLSearchParams({ provider, fileIds: fileId });
	if (sourceId) existingQs.set("sourceId", sourceId);
	if (name) existingQs.set("filename", name);
	const existingRes = await fetch(`/api/external-transcripts?${existingQs}`, {
		credentials: "include",
	});
	// What a run that stopped part-way saved: a retry picks up after it.
	let resume: PageTranscribeResume | null = null;
	if (existingRes.ok) {
		const { items } = (await existingRes.json()) as {
			items?: Record<
				string,
				{
					transcript_status?: string;
					transcript_chunks_done?: number;
					transcript_chunks_total?: number;
					transcript_json?: {
						words?: unknown[];
						text?: string;
						duration_sec?: number;
					};
				}
			>;
		};
		const { isStaleNoSpeechTranscript } = await import("@/lib/transcript/no-speech");
		const found = items?.[fileId];
		resume = pageTranscribeResume(found);
		// "You" saved over music before the no-speech guard ran on writes is
		// not reused: transcribe again so the save stores it as no speech.
		const entry =
			found?.transcript_status === "done" && isStaleNoSpeechTranscript(found.transcript_json)
				? undefined
				: found;
		const words = entry?.transcript_json?.words;
		if (
			entry?.transcript_status === "done" &&
			(entry.transcript_json as { noSpeech?: unknown } | undefined)?.noSpeech === true
		) {
			onProgress({ phase: "done", message: "No speech in this file", progress: 100 });
			return {
				ok: true,
				reused: true,
				provider,
				fileId,
				wordCount: 0,
				durationSec: entry.transcript_json?.duration_sec ?? null,
				textPreview: "",
				...(await noSpeechResult({ noSpeech: true })),
			};
		}
		if (
			entry?.transcript_status === "done" &&
			Array.isArray(words) &&
			words.length > 0
		) {
			const text =
				typeof entry.transcript_json?.text === "string"
					? entry.transcript_json.text
					: words
							.map((w) =>
								typeof w === "object" && w && "text" in w
									? String((w as { text?: unknown }).text ?? "")
									: "",
							)
							.filter(Boolean)
							.join(" ");
			onProgress({
				phase: "done",
				message: "Already transcribed",
				progress: 100,
			});
			return {
				ok: true,
				reused: true,
				provider,
				fileId,
				wordCount: words.length,
				durationSec: entry.transcript_json?.duration_sec ?? null,
				textPreview: text.slice(0, 500),
			};
		}
	}

	// Transcription is the slowest way to discover a link was never media: the
	// model loads, the fetch returns a share page, and the failure reads as a
	// transcription problem. Classify first so the caller hears the real reason.
	const { classifyMediaLink, mediaLinkRejection } = await import(
		"@/lib/mcp/classify-media-link"
	);
	const link = classifyMediaLink(url);
	if (!link.ingestible) throw new Error(mediaLinkRejection(link));

	const patch = transcriptPatcher(
		"source_transcribe",
		"/api/external-transcripts",
		(body) => ({ provider, providerFileId: fileId, filename: name, ...body }),
	);

	onProgress({
		phase: "loading",
		message: "Loading transcription model…",
		progress: 3,
	});
	await patch({ status: "processing" });

	// ── Logical multi-part source? Transcribe each part and merge (global time).
	const { resolveSourceManifest } = await import("@/lib/source/manifest");
	const manifest = await resolveSourceManifest({
		provider,
		fileId,
		parts: args.parts,
		totalDurationSec: args.totalDurationSec,
	});

	if (manifest && manifest.parts.length > 1) {
		const { transcribeMultiPart } = await import("@/lib/transcript/browser");
		const partInputs = manifest.parts.map((p) => ({
			url: p.url ?? "",
			startSec: p.startSec,
			overlapSec: p.overlapSec,
		}));
		if (partInputs.some((p) => !p.url)) {
			throw new Error(
				"Some source parts have no playable URL. Re-upload the source to split it, then retry.",
			);
		}
		const partsTotal = partInputs.length;
		const mergedRaw = await transcribeMultiPart(partInputs, {
			mediaType: mediaType as "video" | "audio",
			totalDurationSec: manifest.totalDurationSec,
			signal,
			betweenChunks: letWaitingJobsRun,
			resume:
				resume?.unit === "parts"
					? { partsDone: resume.startChunk, partsTotal: resume.chunksTotal, words: resume.words, language: resume.language }
					: null,
			onProgress: (mp) => {
				const base = (mp.partIndex / partsTotal) * 90 + 5;
				onProgress({
					phase: "transcribing",
					message: `Transcribing part ${mp.partIndex + 1}/${partsTotal}…`,
					progress: Math.min(95, Math.round(base)),
				});
			},
			onPartComplete: (mergedSoFar, partIndex) => {
				void patch({
					status: "processing",
					// The counts are parts: a retry reads that from the mark.
					transcript: { ...mergedSoFar, ...PARTS_RESUME_MARK, languageHeard: mergedSoFar.language },
					chunksDone: partIndex + 1,
					chunksTotal: partsTotal,
				});
			},
		});
		const { applyNoSpeechGuard } = await import("@/lib/transcript/no-speech");
		const merged = applyNoSpeechGuard(mergedRaw);
		onProgress({
			phase: "saving",
			message: "Saving transcript…",
			progress: 97,
		});
		await patch({ status: "done", transcript: merged });
		onProgress({ phase: "done", message: "Transcribed", progress: 100 });
		return {
			ok: true,
			provider,
			fileId,
			parts: partsTotal,
			wordCount: merged.words.length,
			durationSec: merged.duration_sec,
			textPreview: merged.text.slice(0, 500),
			...(await noSpeechResult(merged)),
		};
	}

	const result = await transcribeAndPersist({
		url: link.fetchUrl,
		mediaType: mediaType as "video" | "audio",
		patch,
		onProgress,
		signal,
		resume,
	});

	onProgress({ phase: "saving", message: "Saving transcript…", progress: 97 });
	await patch({ status: "done", transcript: result });

	onProgress({ phase: "done", message: "Transcribed", progress: 100 });
	return {
		ok: true,
		provider,
		fileId,
		wordCount: result.words.length,
		durationSec: result.duration_sec,
		textPreview: result.text.slice(0, 500),
		...(await noSpeechResult(result)),
	};
};

// ─── project_transcribe ──────────────────────────────────────────────────────
// The project-library counterpart of source_transcribe. Project media was
// queued for transcription on import but only ever drained by the browser idle
// runner, so a source sat at `queued` forever unless its owner happened to open
// the transcription panel and leave the tab up. This is what the scan cron
// enqueues so the always-on worker drains it instead.

const projectTranscribe: McpRelayHandler = async (args, onProgress, signal) => {
	const projectId = String(args.projectId ?? "");
	const itemId = String(args.itemId ?? "");
	const url = String(args.url ?? "");
	const mediaType = String(args.mediaType ?? "video");
	if (!projectId || !itemId || !url) {
		throw new Error("projectId, itemId, and url are required");
	}
	if (mediaType !== "video" && mediaType !== "audio") {
		throw new Error("mediaType must be 'video' or 'audio'");
	}

	const patch = transcriptPatcher(
		"project_transcribe",
		"/api/library/media/transcripts",
		(body) => ({ itemId, ...body }),
	);

	onProgress({
		phase: "loading",
		message: "Loading transcription model…",
		progress: 3,
	});
	await patch({ status: "processing" });

	try {
		const result = await transcribeAndPersist({
			url,
			mediaType: mediaType as "video" | "audio",
			// The scan's background work: no question, and no download in a
			// person's tab (the always-on worker downloads as before).
			download: "never",
			patch,
			onProgress,
			signal,
		});

		onProgress({
			phase: "saving",
			message: "Saving transcript…",
			progress: 97,
		});
		await patch({ status: "done", transcript: result });
		onProgress({ phase: "done", message: "Transcribed", progress: 100 });
		return {
			ok: true,
			projectId,
			itemId,
			wordCount: result.words.length,
			durationSec: result.duration_sec,
			textPreview: result.text.slice(0, 500),
			...(await noSpeechResult(result)),
		};
	} catch (err) {
		// Failed, not abandoned: the scan retries a failure up to its attempt cap,
		// but a row left at `processing` looks like work in flight forever.
		await patch({
			status: "failed",
			error: err instanceof Error ? err.message : String(err),
		});
		throw err;
	}
};

// ─── clip_generate_ideas ────────────────────────────────────────────────────
// Load the file's transcript, run local-LLM clip detection, persist the ideas.

/**
 * A file on This computer: its transcript and vision index are in this
 * browser, so the ideas are found here and kept on its record. The clipping
 * model is tried first; without it the pause-and-sentence heuristic runs, and
 * a file with no speech is clipped by its scene changes.
 */
async function clipGenerateIdeasLocal(
	fileId: string,
	args: Record<string, unknown>,
	onProgress: Parameters<McpRelayHandler>[1],
) {
	const { readLocalSource, localTranscriptWords, setLocalSourceClipIdeas } = await import("./local-sources");
	const { localSceneFrames } = await import("./local-vision");
	const row = await readLocalSource(fileId);
	if (!row) throw new Error("No such file on this computer.");
	onProgress({ phase: "loading", message: "Reading the transcript kept here…", progress: 5 });
	const words = localTranscriptWords(row);
	const frames = await localSceneFrames(fileId);
	const minDurationSec = typeof args.minDurationSec === "number" ? args.minDurationSec : 8;
	const maxDurationSec = typeof args.maxDurationSec === "number" ? args.maxDurationSec : 90;
	const maxSegments = typeof args.maxClips === "number" ? args.maxClips : 5;
	type Idea = {
		title: string;
		reason: string;
		text: string;
		hook_quality: number;
		start_sec: number;
		end_sec: number;
		detection_method?: string;
		fallbackReason?: string;
	};
	let ideas: Idea[] = [];
	let how = "";
	let provenance: import("@/lib/clip/segment-detection-llm").ClipIdeasProvenance = { source: "model" };
	if (words.length >= 10) {
		const { detectSegmentsLLM, heuristicLlmSegments, clipIdeasProvenance } = await import(
			"@/lib/clip/segment-detection-llm"
		);
		onProgress({ phase: "analyzing", message: "Detecting clip ideas on this device…", progress: 15 });
		// The Research list that steers these ideas: the one the job names, else the pipeline's.
		const { readPipelineSettings, steerLineForPipeline } = await import("../editor/clip-steer-store");
		const pipelineId = typeof args.pipelineId === "string" ? args.pipelineId : undefined;
		const steerHint = await steerLineForPipeline(pipelineId, args.steerList);
		// The language its post texts are written in: titles follow it.
		const { pipelineWriting } = await import("@/lib/social/pipeline-writing");
		const settings = pipelineId ? await readPipelineSettings(pipelineId).catch(() => null) : null;
		try {
			ideas = await detectSegmentsLLM(words, {
				minDurationSec,
				maxDurationSec,
				maxSegments,
				language: pipelineWriting(settings).aiSettings?.language,
				steerHint: steerHint || undefined,
				visionFrames: frames,
				onChunkProgress: (info) =>
					onProgress({
						phase: "analyzing",
						message: `Analyzing (${info.done}/${info.total})…`,
						progress: Math.min(95, 15 + Math.round((info.done / Math.max(1, info.total)) * 80)),
					}),
			});
			how = frames.length ? "the clipping model, with what the vision index saw" : "the clipping model";
		} catch (err) {
			console.warn("[clip_generate_ideas] local model unavailable, using the heuristic:", err);
			const why = err instanceof Error ? err.message : String(err);
			ideas = heuristicLlmSegments(
				words,
				{ minDurationSec, maxDurationSec, maxSegments },
				`the clipping model failed (${why.slice(0, 200)})`,
			);
		}
		provenance = clipIdeasProvenance(ideas);
		if (provenance.source === "pause-fallback") how = "pauses and sentence boundaries in the transcript";
	} else if (frames.length >= 2) {
		const { ideasFromSceneLines } = await import("@/lib/vision/clip-fallback");
		ideas = ideasFromSceneLines(frames, {
			minDurationSec,
			maxDurationSec,
			maxSegments,
			durationSec: row.vision?.durationSec,
		});
		how = "scene changes in the vision index kept on this device";
	} else {
		throw new Error(
			"This file has no transcript and no vision index yet. Transcribe it or press Vision Index in Sources; both run on this device.",
		);
	}
	const tagged = ideas;
	onProgress({ phase: "saving", message: "Keeping the clip ideas on this device…", progress: 96 });
	await setLocalSourceClipIdeas(fileId, tagged);
	return {
		count: tagged.length,
		provider: "Local",
		fileId,
		...provenance,
		ideas: tagged.map((s, index) => ({
			index,
			title: s.title,
			reason: s.reason,
			score: s.hook_quality,
			start_sec: s.start_sec,
			end_sec: s.end_sec,
			text: s.text,
			...(s.detection_method ? { detection_method: s.detection_method } : {}),
		})),
		note: `${tagged.length} clip idea${tagged.length === 1 ? "" : "s"} from ${how}, kept on this device.`,
	};
}

/** Said to a guest's agent that asked for clip ideas from a file that is not one of this computer's. */
export const GUEST_CLIP_SOURCE_MESSAGE =
	'Clip ideas come from a video file the person added: provider "Local" and a fileId from source_list_files. No such file was named. To make a new video with no source file (slides, a voiceover, AI pictures), use slide_plan instead.';

const clipGenerateIdeas: McpRelayHandler = async (args, onProgress, signal) => {
	const provider = String(args.provider ?? "");
	const fileId = String(args.fileId ?? "");
	const maxClips =
		typeof args.maxClips === "number" ? args.maxClips : undefined;
	if (!provider || !fileId) throw new Error("provider and fileId are required");
	if (provider === "Local") return clipGenerateIdeasLocal(fileId, args, onProgress);
	// A guest's files are on this computer and nowhere else. Any other provider
	// would ask the account's transcript route, which a guest has no business
	// with (it answered 401, and the person read "Failed to load transcript").
	if (!getEditorHost().libraries.account) throw new Error(GUEST_CLIP_SOURCE_MESSAGE);

	// A queued job (from a pipeline, the agent or a schedule) runs the same steps as the
	// server's run did, here: cards, the joined idea, the vision signals, the save and the
	// links, with every prompt asked of this page's model (clip-ideas-browser-run.ts).
	// A file with no usable transcript goes on to the path below.
	const queuedJobId = currentRelayJobId();
	if (queuedJobId) {
		onProgress({ phase: "loading", message: "Loading transcript…", progress: 5 });
		const { runClipIdeasJobInBrowser } = await import("./clip-ideas-browser-run");
		// The scene read counts on its own 0 to 100: its words are shown, its number is not.
		const sceneProgress: McpProgress = (p) => onProgress({ phase: p.phase, message: p.message });
		const ran = await runClipIdeasJobInBrowser(queuedJobId, args, {
			signal,
			onProgress,
			sceneTimeline: (timelineArgs, stop) => mediaUnderstand(timelineArgs, sceneProgress, stop ?? signal),
			steerLine: async () => {
				const { steerLineForPipeline } = await import("../editor/clip-steer-store");
				return steerLineForPipeline(typeof args.pipelineId === "string" ? args.pipelineId : undefined, args.steerList);
			},
		});
		if (ran) return ran;
	}

	onProgress({ phase: "loading", message: "Loading transcript…", progress: 5 });
	const transcriptQs = new URLSearchParams({ provider, fileIds: fileId });
	if (args.sourceId) transcriptQs.set("sourceId", String(args.sourceId));
	const videoName = args.sourceVideoName ?? args.name;
	if (videoName) transcriptQs.set("filename", String(videoName));
	const tRes = await fetch(`/api/external-transcripts?${transcriptQs}`, {
		credentials: "include",
	});
	if (!tRes.ok) throw new Error(`Failed to load transcript (${tRes.status})`);
	type TranscriptEntry = {
		transcript_status: string;
		transcript_json?: unknown;
		transcript_text?: string;
		vision_frames?: unknown;
	};
	const { items } = (await tRes.json()) as {
		items: Record<string, TranscriptEntry>;
	};
	const { clipSourceGate, normalizeVisionFrames } = await import(
		"@/lib/vision/clip-fallback"
	);
	const readEntry = async () => {
		const res = await fetch(`/api/external-transcripts?${transcriptQs}`, {
			credentials: "include",
		});
		if (!res.ok) throw new Error(`Failed to load transcript (${res.status})`);
		const body = (await res.json()) as {
			items: Record<string, TranscriptEntry>;
		};
		return body.items[fileId];
	};
	const entryText = (row: TranscriptEntry | undefined) => {
		const doc = row?.transcript_json as { text?: string } | undefined;
		return (row?.transcript_text || doc?.text || "").trim();
	};
	const entryWords = (row: TranscriptEntry | undefined) => {
		const words = (row?.transcript_json as { words?: unknown[] } | undefined)
			?.words;
		return Array.isArray(words) ? words : [];
	};
	let entry = items[fileId];
	const deadline = Date.now() + 3 * 60_000;
	let sourceGate: "use" | "wait" | "missing" | "vision" = "missing";
	for (;;) {
		sourceGate = clipSourceGate({
			status: entry?.transcript_status,
			text: entryText(entry),
			wordCount: entryWords(entry).length,
			visionFrameCount: normalizeVisionFrames(entry?.vision_frames).length,
		});
		if (sourceGate === "use" || sourceGate === "vision") break;
		if (sourceGate === "missing" && args.__background !== true) {
			throw new Error(
				"This file has no completed transcript yet. Transcribe it first.",
			);
		}
		if (Date.now() > deadline) {
			throw new Error(
				"This file has no completed transcript yet. Transcribe it first.",
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 3000));
		entry = await readEntry();
	}
	const words = entryWords(entry);
	if (sourceGate !== "vision" && words.length === 0) {
		throw new Error("Transcript has no word-level timings to analyze.");
	}

	const { detectSegmentsLLM } = await import(
		"@/lib/clip/segment-detection-llm"
	);
	onProgress({
		phase: "analyzing",
		message: "Detecting clip ideas…",
		progress: 15,
	});

	let minDurationSec =
		typeof args.minDurationSec === "number" ? args.minDurationSec : undefined;
	let maxDurationSec =
		typeof args.maxDurationSec === "number" ? args.maxDurationSec : undefined;
	let maxClipsBrand =
		typeof args.maxClipsBrand === "number" ? args.maxClipsBrand : undefined;
	// The pipeline's claim strength for titles and hooks (lib/pipeline/agent/claim-strength.ts).
	let claimTone = "";
	// The language its post texts are written in: titles follow it.
	let language: string | undefined;
	const pipelineId = String(args.pipelineId ?? "");
	if (pipelineId) {
		try {
			const cfgRes = await fetch("/api/pipeline-configs", {
				credentials: "include",
			});
			if (cfgRes.ok) {
				const { configs } = (await cfgRes.json()) as {
					configs?: Array<{
						id: string;
						generation_settings?: Record<string, unknown>;
					}>;
				};
				const cfg = configs?.find((c) => c.id === pipelineId);
				const gs = cfg?.generation_settings;
				{
					const { claimStrengthDirectiveFromAgent } = await import("@/lib/pipeline/agent/claim-strength");
					claimTone = claimStrengthDirectiveFromAgent((gs as { agent?: unknown } | undefined)?.agent);
					const { pipelineWriting } = await import("@/lib/social/pipeline-writing");
					language = pipelineWriting(gs).aiSettings?.language;
				}
				if (minDurationSec == null || maxDurationSec == null) {
					const { clipLengthFromGenerationSettings } = await import(
						"@/lib/pipeline/agent/clip-length"
					);
					const len = clipLengthFromGenerationSettings(gs);
					minDurationSec ??= len.minDurationSec;
					maxDurationSec ??= len.maxDurationSec;
				}
				if (maxClipsBrand == null && maxClips == null) {
					const { normalizePipelineAgent } = await import(
						"@/lib/pipeline/agent/settings"
					);
					const agent = normalizePipelineAgent(
						(gs as { agent?: unknown } | undefined)?.agent,
					);
					maxClipsBrand = agent.brandIdeasPerRun;
				}
			}
		} catch (e) {
			console.warn("[clip_generate_ideas] failed to load pipeline settings:", e);
		}
	}
	maxClipsBrand ??= maxClips;
	// The Research list that steers these ideas: the one the job names, else the pipeline's.
	const { steerLineForPipeline } = await import("../editor/clip-steer-store");
	const steerHint = await steerLineForPipeline(pipelineId || undefined, args.steerList);
	const progressFor = (info: {
		done: number;
		total: number;
		phase?: string;
	}) => {
		const pct =
			info.total > 0 ? Math.round((info.done / info.total) * 80) + 15 : 30;
		onProgress({
			phase: info.phase,
			message: `Analyzing (${info.done}/${info.total})…`,
			progress: Math.min(95, pct),
		});
	};

	const tagged: Array<
		Awaited<ReturnType<typeof detectSegmentsLLM>>[number] & {
			refine?: {
				start?: { everySec: number; fromSec: number; toSec: number };
				end?: { everySec: number; fromSec: number; toSec: number };
			};
		}
	> = [];
	if (sourceGate === "vision") {
		const {
			coarseSampleTimes,
			coarseStepSec,
			mergeVisionFrames,
			normalizeVisionFrames,
			refineDescribeTimes,
			resolveIdeaBounds,
			visionClipPlan,
		} = await import("@/lib/vision/clip-fallback");
		const { runClipTimeline } = await import("@/lib/vision/clip-run");
		// The file the timelines read: what they caption is also saved as its
		// searchable moments and merged into its vision_frames when the job ends.
		const timelineFile = {
			provider,
			fileId,
			...(args.sourceId ? { sourceId: String(args.sourceId) } : {}),
			...(videoName ? { name: String(videoName) } : {}),
		};
		const doc = entry?.transcript_json as { duration_sec?: number } | undefined;
		let durationSec =
			typeof doc?.duration_sec === "number" ? doc.duration_sec : null;
		const videoUrl = String(args.sourceVideoUrl ?? "").trim();
		let frames = normalizeVisionFrames(entry?.vision_frames);
		const transcriptStatus =
			entry?.transcript_status === "skipped" ? "skipped" : "done";
		// The PATCH replaces vision_frames, and a timeline job on this file has
		// already merged its lines into the row, so send the row's lines as they
		// are now plus these, not this run's first read plus these.
		const withStoredFrames = async (next: typeof frames) => {
			const qs = new URLSearchParams({ provider, fileIds: fileId });
			if (args.sourceId) qs.set("sourceId", String(args.sourceId));
			try {
				const res = await fetch(`/api/external-transcripts?${qs}`, {
					credentials: "include",
				});
				if (!res.ok) return next;
				const body = (await res.json()) as {
					items?: Record<string, TranscriptEntry>;
				};
				return mergeVisionFrames(body.items?.[fileId]?.vision_frames, next);
			} catch {
				return next;
			}
		};
		const saveFrames = async (next: typeof frames) => {
			const merged = await withStoredFrames(next);
			await fetch("/api/external-transcripts", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({
					provider,
					providerFileId: fileId,
					status: transcriptStatus,
					visionFrames: merged,
				}),
			});
			return merged;
		};
		if (frames.length < 2) {
			if (!videoUrl) {
				const times = durationSec ? coarseSampleTimes(durationSec) : [];
				return {
					count: 0,
					ideas: [],
					needsVision: true,
					sampleEverySec: durationSec ? coarseStepSec(durationSec) : null,
					sampleTimes: times,
				};
			}
			onProgress({
				phase: "vision",
				message: "Reading scenes…",
				progress: 20,
			});
			const sampled = await runClipTimeline({
				videoUrl,
				times: durationSec ? coarseSampleTimes(durationSec) : [],
				keepImages: true,
				file: timelineFile,
				onProgress: (message) =>
					onProgress({ phase: "vision", message, progress: 40 }),
			});
			if (sampled.durationSec) durationSec = sampled.durationSec;
			frames = mergeVisionFrames(frames, sampled.frames);
			if (frames.length < 2) {
				throw new Error(
					"Vision did not describe enough frames to find a clip.",
				);
			}
			frames = await saveFrames(frames);
		}
		if (!(durationSec && durationSec > 0) && frames.length > 0) {
			durationSec = frames[frames.length - 1].t;
		}
		const maxSegments = maxClipsBrand ?? 0;
		const plan =
			maxSegments > 0
				? visionClipPlan({
						frames,
						durationSec,
						minDurationSec,
						maxDurationSec,
						maxSegments,
					})
				: { kind: "ideas" as const, ideas: [], refineReads: [] as number[] };
		if (plan.kind === "needs_samples") {
			return {
				count: 0,
				ideas: [],
				needsVision: true,
				sampleEverySec: plan.sampleEverySec,
				sampleTimes: plan.sampleTimes,
			};
		}
		let ideas = plan.ideas;
		const windows = ideas.flatMap((idea) =>
			[idea.refine?.start, idea.refine?.end].filter(
				(window): window is NonNullable<typeof window> => Boolean(window),
			),
		);
		if (windows.length > 0 && videoUrl && durationSec) {
			onProgress({
				phase: "vision",
				message: "Finding the cut…",
				progress: 60,
			});
			// Scene changes only: nothing is captioned, so no file and no moments.
			const scene = await runClipTimeline({
				videoUrl,
				times: [],
				windows,
				keepImages: false,
				onProgress: (message) =>
					onProgress({ phase: "vision", message, progress: 70 }),
			});
			const fineTimes = [
				...new Set(
					windows.flatMap((window) =>
						refineDescribeTimes(window, scene.sceneChanges, durationSec),
					),
				),
			].sort((a, b) => a - b);
			if (fineTimes.length > 0) {
				const finer = await runClipTimeline({
					videoUrl,
					times: fineTimes,
					keepImages: false,
					file: timelineFile,
					onProgress: (message) =>
						onProgress({ phase: "vision", message, progress: 85 }),
				});
				frames = mergeVisionFrames(frames, finer.frames);
				frames = await saveFrames(frames);
			}
			ideas = ideas.map((idea) => {
				const snapped = resolveIdeaBounds(idea, frames);
				const { refine: _refine, ...rest } = snapped;
				return rest;
			});
		}
		tagged.push(...ideas);
		onProgress({
			phase: "saving",
			message: "Saving clip ideas…",
			progress: 96,
		});
		await fetch("/api/external-transcripts", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				provider,
				providerFileId: fileId,
				status: transcriptStatus,
				clipAnalysis: tagged,
				clipAnalysisStatus: "done",
			}),
		});
		return {
			count: tagged.length,
			ideas: tagged.map((s, index) => ({
				index,
				title: s.title,
				reason: s.reason,
				score: s.hook_quality,
				start_sec: s.start_sec,
				end_sec: s.end_sec,
				suggested_platform: s.suggested_platform,
			})),
		};
	}
	if ((maxClipsBrand ?? 0) > 0) {
		const brandSegs = await detectSegmentsLLM(words as never, {
			maxSegments: maxClipsBrand,
			minDurationSec,
			maxDurationSec,
			claimTone,
			language,
			steerHint: steerHint || undefined,
			visionFrames: entry?.vision_frames,
			onChunkProgress: progressFor,
		});
		tagged.push(...brandSegs);
	}
	// The quality pipeline can widen clips into each other. Keep the better of
	// overlapping ideas and give each its own reason.
	{
		const { finalizeIdeaSet } = await import("@/lib/clip/idea-finalize");
		const finalTagged = finalizeIdeaSet(tagged);
		tagged.length = 0;
		tagged.push(...finalTagged);
	}

	onProgress({ phase: "saving", message: "Saving clip ideas…", progress: 96 });
	await fetch("/api/external-transcripts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			provider,
			providerFileId: fileId,
			status: "done",
			clipAnalysis: tagged,
			clipAnalysisStatus: "done",
		}),
	});

	const { clipIdeasProvenance } = await import("@/lib/clip/segment-detection-llm");
	return {
		count: tagged.length,
		// Pause-fallback ideas say so, with why the model path did not run.
		...clipIdeasProvenance(tagged),
		ideas: tagged.map((s, index) => ({
			index,
			title: s.title,
			reason: s.reason,
			score: s.hook_quality,
			start_sec: s.start_sec,
			end_sec: s.end_sec,
			suggested_platform: s.suggested_platform,
			detection_method: s.detection_method,
		})),
	};
};

// ─── ai_load_model ──────────────────────────────────────────────────────────
// Warm a local AI model in this browser so subsequent clip/social/SVG tasks run
// without a cold-start download. Loads by task category (respecting per-device
// prefs) or by an explicit model id. Streams download/init progress (0–100).

/**
 * Warm one of the WebGPU generative models. Reports what the deployment is
 * actually missing, because a caller told "ready" by an env-var check and then
 * handed the geometric fallback has no way to tell the two apart.
 */
async function warmGenerativeModel(
	category: "talkingPortrait",
	onProgress: McpProgress,
): Promise<Record<string, unknown>> {
	const report = (message: string, pct: number) =>
		onProgress({ phase: "loading", message, progress: Math.round(pct) });

	const { isWebGpuAvailable } = await import("./browser-ai/gpu-arbitration");
	if (!(await isWebGpuAvailable())) {
		throw new Error(
			"This browser has no usable WebGPU adapter, so the talking-portrait models cannot load here. Chrome or Edge 113+ on a machine with a GPU.",
		);
	}

	report("Checking the talking-portrait models…", 30);
	const { probeTalkingPortraitNeuralModels } = await import(
		"./browser-talking-portrait/client"
	);
	const probe = await probeTalkingPortraitNeuralModels();
	return {
		ok: true,
		category,
		ready: probe.configured,
		missing: probe.missing,
		notice: probe.configured
			? null
			: "The JoyVASA/LivePortrait weights are not published on this deployment, so editor_generate_portrait will render the lite (mouth-only) path instead.",
	};
}

const aiLoadModel: McpRelayHandler = async (args, onProgress) => {
	const category =
		typeof args.category === "string" ? args.category : undefined;
	const modelId = typeof args.modelId === "string" ? args.modelId : undefined;

	if (
		!modelId &&
		category === "talkingPortrait"
	) {
		return warmGenerativeModel(category, onProgress);
	}

	const { BrowserLLMEngine } = await import("@/lib/llm/engine");
	const engine = BrowserLLMEngine.getInstance();

	const progress = (pct: number, message: string) =>
		onProgress({
			phase: "loading",
			message,
			progress: Math.max(0, Math.min(100, Math.round(pct * 100))),
		});

	if (modelId) {
		const { getModelById } = await import("@/lib/llm/backends/model-catalog");
		if (!getModelById(modelId)) throw new Error(`Unknown modelId: ${modelId}`);
	}
	const cat = (category ?? "clipping") as
		| "clipping"
		| "contentWriting"
		| "svgGraphics";
	// Through the shared session: the ledger counts it, an explicit model wins
	// over the preference, and an agent's request overrides a crash-guard block.
	const { acquireLlm } = await import("@/lib/browser-ai/llm-session");
	const lease = await acquireLlm({
		task: cat,
		modelId,
		reason: "ai_load_model",
		priority: "background",
		onProgress: progress,
		force: true,
	});
	lease.release();

	if (engine.status !== "ready") {
		throw new Error(
			engine.error || `Model failed to load (status: ${engine.status})`,
		);
	}
	return {
		ok: true,
		status: engine.status,
		modelId: engine.modelId,
		// A built-in backend, or the `owner/name` of a registered one the person picked.
		backendId: engine.backendRef,
		activeTaskCategory: engine.activeTaskCategory ?? null,
		notice: engine.notice ?? "",
	};
};

// ─── generate_social_meta ──────────────────────────────────────────────────
// Generate titles/descriptions/hashtags for a review-queue clip with the local
// model, then save them onto the clip.

const generateSocialMeta: McpRelayHandler = async (args, onProgress) => {
	if (args.inline === true) {
		const { generateSocialMeta: generate } = await import(
			"@/lib/social/meta-llm"
		);
		onProgress({
			phase: "generating",
			message: "Writing social copy…",
			progress: 20,
		});
		const meta = await generate({
			transcript: String(args.transcript ?? ""),
			durationSec: Number(args.durationSec) || 0,
			sourceName: typeof args.sourceName === "string" ? args.sourceName : undefined,
			suggestedPlatform:
				typeof args.suggestedPlatform === "string" ? args.suggestedPlatform : undefined,
			clipTitle: typeof args.clipTitle === "string" ? args.clipTitle : undefined,
			aiSettings: args.aiSettings as GenerateSocialMetaOptions["aiSettings"],
			requiredTextRules:
				args.requiredTextRules as GenerateSocialMetaOptions["requiredTextRules"],
			targetPlatforms: Array.isArray(args.targetPlatforms)
				? args.targetPlatforms.map((platform) => String(platform))
				: undefined,
			brandCopy: typeof args.brandCopy === "string" ? args.brandCopy : undefined,
			agentCta: args.agentCta as GenerateSocialMetaOptions["agentCta"],
			claimTone: typeof args.claimTone === "string" ? args.claimTone : undefined,
			visual: typeof args.visual === "string" ? args.visual : undefined,
			aspectRatio: typeof args.aspectRatio === "string" ? args.aspectRatio : undefined,
			grounding: args.grounding as GenerateSocialMetaOptions["grounding"],
		});
		return { ok: true, socialMeta: meta };
	}
	const queueItemId = String(args.queueItemId ?? "");
	const platforms = Array.isArray(args.platforms)
		? (args.platforms as unknown[]).map((p) => String(p))
		: undefined;
	if (!queueItemId) {
		throw new Error("queueItemId is required");
	}

	// A queued job reads and saves exactly as the server's run did (the clip's
	// pipeline, brand guide, grounding and copy layers: lib/social/social-job-data.ts),
	// and only the writing happens here, on this page's model (stage 4b).
	const queuedJobId = currentRelayJobId();
	if (queuedJobId) {
		const { generateSocialMeta: generate } = await import("@/lib/social/meta-llm");
		const jobCall = async (body: Record<string, unknown>) => {
			const res = await fetch("/api/social-meta/job", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jobId: queuedJobId, ...body }),
			});
			const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
			if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : `Social copy could not be saved (${res.status})`);
			return json;
		};
		onProgress({ phase: "loading", message: "Loading clip…", progress: 5 });
		const { options } = (await jobCall({ action: "start" })) as { options: GenerateSocialMetaOptions };
		onProgress({ phase: "generating", message: "Writing social copy…", progress: 20 });
		const meta = await generate({
			...options,
			onPlatformComplete: (platform) => {
				onProgress({ phase: "generating", message: `Generated ${platform}…` });
			},
		});
		onProgress({ phase: "saving", message: "Saving…", progress: 95 });
		return jobCall({ action: "save", meta });
	}

	onProgress({ phase: "loading", message: "Loading clip…", progress: 5 });
	const listRes = await fetch("/api/pipeline-queue?limit=200", {
		credentials: "include",
	});
	if (!listRes.ok) throw new Error(`Failed to load queue (${listRes.status})`);
	const { items } = (await listRes.json()) as {
		items: Array<Record<string, unknown>>;
	};
	const item = items.find((i) => i.id === queueItemId);
	if (!item) throw new Error("Queue item not found");

	const startSec = Number(item.start_sec) || 0;
	const endSec = Number(item.end_sec) || 0;

	// Real transcript: prefer the clip's saved transcript (from generation), then
	// its word list, then fall back to the clip reason/title. Generating from the
	// full transcript (not a one-line reason) is what makes the copy usable.
	const social = item.social_meta as Record<string, unknown> | undefined;
	const savedTranscript =
		typeof social?.transcript === "string"
			? (social.transcript as string).trim()
			: "";
	const words = Array.isArray(social?.generation_words)
		? (social?.generation_words as Array<{ text?: string }>)
		: [];
	const clipTranscript =
		savedTranscript ||
		(words.length
			? words
					.map((w) => w?.text ?? "")
					.join(" ")
					.replace(/\s+/g, " ")
					.trim()
			: "");
	let transcript = clipTranscript;
	let generationSettings: Record<string, unknown> = {};

	// Pipeline-level AI settings + required-text rules, so MCP-generated copy
	// honors the SAME platform-specific requirements as the UI (per-platform /
	// per-account tone/length/char limits, mandatory disclaimers/links, etc.).
	const pipelineId = (item.pipeline_id as string) || "";
	if (pipelineId) {
		try {
			onProgress({
				phase: "loading",
				message: "Loading pipeline settings…",
				progress: 12,
			});
			const cfgRes = await fetch("/api/pipeline-configs", {
				credentials: "include",
			});
			if (cfgRes.ok) {
				const { configs } = (await cfgRes.json()) as {
					configs?: Array<{
						id: string;
						generation_settings?: Record<string, unknown>;
					}>;
				};
				const config = configs?.find((c) => c.id === pipelineId);
				const gs = (config?.generation_settings ?? {}) as Record<
					string,
					unknown
				>;
				generationSettings = gs;
			}
		} catch (e) {
			console.warn(
				"[generate_social_meta] failed to load pipeline settings:",
				e,
			);
		}
	}

	// The pipeline's required-text rules (lib/clip/copy-context.ts).
	const {
		clipIdeaForQueueItem,
		clipSpanForQueueItem,
		groupForQueueItem,
		pipelineRulesFromSettings,
	} = await import("@/lib/clip/copy-context");
	const { normalizeBulkGenerate: normalizeBulk } = await import("@/lib/bulk-generate/types");
	const socialRecord = (social ?? {}) as Record<string, unknown>;
	const bulkForClip = normalizeBulk(generationSettings.bulkGenerate as never);
	const clipGroup = groupForQueueItem(socialRecord, bulkForClip.groups as never);
	const clipIdea = clipIdeaForQueueItem(socialRecord, clipGroup);
	const clipSpan = clipSpanForQueueItem(socialRecord, clipIdea, item.source_spans);
	const requiredTextRules: GenerateSocialMetaOptions["requiredTextRules"] =
		pipelineRulesFromSettings(generationSettings);

	// Ground the copy in what the clip says; a silent render falls back to the
	// source transcript over the clip's span, then the words on it and the clip idea.
	const { chooseCopyGrounding, substantive, transcriptSpanText } = await import("@/lib/social/copy-text");
	const { detectNoSpeech } = await import("@/lib/transcript/no-speech");
	const clipNoSpeech =
		socialRecord.noSpeech === true ||
		detectNoSpeech({ text: clipTranscript, words, duration_sec: Math.max(0, endSec - startSec) }).noSpeech;
	let sourceSpanTranscript = "";
	if (clipNoSpeech || !substantive(clipTranscript)) {
		if (clipSpan) {
			try {
				onProgress({ phase: "loading", message: "Reading the source transcript…", progress: 16 });
				const res = await fetch("/api/mcp/invoke", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						tool: "source_get_transcript",
						args: { provider: clipSpan.provider, fileId: clipSpan.providerFileId, format: "words", ...(clipIdea?.sourceId ? { sourceId: clipIdea.sourceId } : {}) },
					}),
				});
				const body = (await res.json().catch(() => null)) as { result?: { words?: Array<{ text?: string; start?: number; end?: number }> } } | null;
				sourceSpanTranscript = transcriptSpanText(body?.result?.words ?? [], clipSpan.fromSec, clipSpan.toSec);
			} catch {
				/* fall back to the clip idea */
			}
		}
		if (!sourceSpanTranscript) sourceSpanTranscript = clipIdea?.text?.trim() ?? "";
	}
	let grounding = chooseCopyGrounding({
		clipTranscript,
		clipNoSpeech,
		sourceSpanTranscript,
		ideaTitle: clipIdea?.title || (item.clip_title as string) || "",
		ideaSummary: String(item.clip_reason ?? ""),
	});
	transcript = grounding.text;

	const { brandWithPlan, pipelineWriting } = await import("@/lib/social/pipeline-writing");
	const writing = pipelineWriting(generationSettings);
	writing.brandCopy = await brandWithPlan(writing.brandCopy, generationSettings, (id) => planLineFor(id, planPostsLine));

	const { generateSocialMeta: generate } = await import(
		"@/lib/social/meta-llm"
	);
	const { socialCopyHintsFromAgent } = await import(
		"@/lib/pipeline/agent/social-copy-context"
	);
	const copyHints = socialCopyHintsFromAgent(generationSettings.agent);
	if (grounding.basis === "none" || grounding.basis === "idea") {
		const { silentGrounding } = await import("@/lib/pipeline/agent/silent-copy");
		const { textsOfTemplate } = await import("@/lib/social/review-grounding");
		grounding = silentGrounding(grounding, {
			item,
			social: socialRecord,
			shown: await textsOfTemplate(item.template_id as string | null | undefined),
			groups: bulkForClip.groups,
			ctaLine: copyHints.cta.line,
		});
		transcript = grounding.text;
	}
	onProgress({
		phase: "generating",
		message: "Writing social copy…",
		progress: 20,
	});

	// What was on screen inside the cut, so the copy can name it.
	let visual = "";
	try {
		const { loadVisualBlock, sourceSpansOf } = await import("@/lib/social/visual-block");
		const spans = sourceSpansOf(item.source_spans);
		if (spans.length) {
			onProgress({ phase: "loading", message: "Reading what is on screen…", progress: 18 });
			visual = await loadVisualBlock(spans, async (tool, toolArgs) => {
				const res = await fetch("/api/mcp/invoke", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ tool, args: toolArgs }),
				});
				const body = (await res.json().catch(() => null)) as { result?: unknown } | null;
				return res.ok ? body?.result : null;
			});
		}
	} catch (e) {
		console.warn("[generate_social_meta] on-screen block skipped:", e);
	}
	const meta = await generate({
		transcript,
		...(visual ? { visual } : {}),
		durationSec: Math.max(0, endSec - startSec),
		clipTitle: (item.clip_title as string) || undefined,
		aspectRatio: typeof socialRecord.reframe_ratio === "string" ? socialRecord.reframe_ratio : undefined,
		grounding: { basis: grounding.basis, lowConfidence: grounding.lowConfidence, note: grounding.note },
		suggestedPlatform: (item.suggested_platform as string) || undefined,
		targetPlatforms: platforms,
		...writing,
		requiredTextRules,
		onPlatformComplete: (platform) => {
			onProgress({ phase: "generating", message: `Generated ${platform}…` });
		},
	});

	onProgress({ phase: "saving", message: "Saving…", progress: 95 });
	const { withAiCopy } = await import("@/lib/posting/copy");
	const nextSocial = withAiCopy(social, meta as unknown as Record<string, unknown>, { platforms, clipTitle: item.clip_title as string | null });
	await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			id: queueItemId,
			socialMeta: nextSocial,
		}),
	});

	const { nextStepAfterGenerateSocialMeta } = await import(
		"@/lib/mcp/workflow"
	);
	return {
		ok: true,
		queueItemId,
		platforms: meta.platforms.map((p) => p.platform),
		socialMeta: meta,
		groundedIn: grounding.basis,
		...(grounding.lowConfidence ? { lowConfidence: true } : {}),
		...(grounding.note ? { note: grounding.note } : {}),
		nextStep: nextStepAfterGenerateSocialMeta(queueItemId),
	};
};

// ─── template_render_image ──────────────────────────────────────────────────
// Render a single frame of a template at a given time to a still image and
// upload it. Used to VERIFY template layouts (e.g. building slideshows from
// scratch — one template per slide). Optionally hides caption/subtitle tracks
// for a cleaner still while leaving them intact in the actual video render.

/**
 * The MediaEditorContext a handler loads, renders and uploads through: the
 * editor page's builder, with the same app vs GHL bases as bulk generate. A
 * tool call names no experience; the app has one.
 */
export function buildImageRenderContext(): MediaEditorContext {
	// A guest has no account endpoints: what a guest makes stays on this device.
	if (!getEditorHost().storage.account) return GUEST_EDITOR_CONTEXT;
	return buildFullEditorContext();
}

/** The context a render of the open project goes through (a guest's is the guest editor's). */
async function openProjectRenderContext(): Promise<MediaEditorContext> {
	return buildImageRenderContext();
}

/** Fetch remote media blobs so templates with source video/image render fully. */
async function hydrateTemplateMedia(onProgress: McpProgress): Promise<void> {
	const { hydrateProjectMediaBlobs } = await import(
		"@/lib/media/hydrate-project-blobs"
	);
	await hydrateProjectMediaBlobs({
		onProgress: (message) =>
			onProgress({ phase: "loading", message, progress: 30 }),
		// MCP one-off renders should fail loudly rather than ship black video.
		requireVideoBlobs: true,
	});
}

/**
 * Load a saved template into the editor store and hydrate media for render.
 *
 * Over an editor session this page holds, only that session's own template
 * saved as it stands: the claim rule (lib/mcp/visible-editor.ts), checked again
 * here, since an edit can run after the claim and the in-app Director calls
 * this without one. The session then holds the copy loaded, bound to the
 * template at the version loaded (loadTemplateIntoStore notes both), counted
 * as saved in autosave's shape once its media is in, so neither a tick nor a
 * park writes it back and the next save is not refused as a conflict. Its undo
 * steps come back from the template's saved edit history, as after a wake
 * (restoreSavedEditHistory), so its next save keeps them.
 */
async function loadTemplateForRender(
	templateId: string,
	onProgress: McpProgress,
): Promise<{ context: MediaEditorContext; sessionReloaded: string | null }> {
	const { heldEditorSession, noteSessionMatchesTemplate } = await import(
		"./editor-session-realm"
	);
	const { autoSaveManager } = await import("./auto-save");
	const held = heldEditorSession();
	if (savedCopyWouldReplaceSession(held, templateId, () => autoSaveManager.hasUnsavedProjectChanges())) {
		throw new Error(
			`This tab holds editor session ${held?.sessionId}, and loading template ${templateId} here would replace that session's project (another template, or edits that could not be saved first). The saved template renders in another tab or on a cloud editor; render what the session holds with editor_render_preview or editor_export_video.`,
		);
	}
	const context = buildImageRenderContext();
	onProgress({ phase: "loading", message: "Loading template…", progress: 10 });
	const { loadTemplateIntoStore } = await import(
		"@/lib/ai-director/load-template-into-store"
	);
	const { waitForEditorReady } = await import("@/lib/editor/automation");
	await loadTemplateIntoStore({ templateId, context });
	await waitForEditorReady();
	// On a cloud render machine: the approved plugins this template's clips need, before anything is drawn.
	await (await import("./plugins/cloud-render")).readyCloudRenderPlugins();
	await hydrateTemplateMedia(onProgress);
	const { useProjectStore } = await import(
		"@/packages/actioneditor-editor/stores/project-store"
	);
	// A generation run's load is not the session's: the run puts its project back.
	const reloaded = held && !useProjectStore.getState().generationInProgress ? held.sessionId : null;
	if (reloaded) {
		autoSaveManager.markProjectSaved();
		noteSessionMatchesTemplate();
		// The session's undo steps, saved with the template just before, come back with it.
		await (await import("./editor-session-load")).restoreSavedEditHistory();
	}
	// A picture or scene that finished after the template was saved is drawn, not its empty block.
	await (await import("./ai-recipe-jobs")).landFinishedAiRecipes();
	return { context, sessionReloaded: reloaded };
}

const templateAuthor: McpRelayHandler = async (args, onProgress) => {
	const name = String(args.name ?? "").trim();
	if (!name) {
		throw new Error("name is required");
	}
	const elements = Array.isArray(args.elements) ? args.elements : [];
	if (elements.length === 0) {
		throw new Error("elements[] is required (provide at least one element)");
	}

	// Throws on contradictory input: every element position is a fraction of
	// this canvas, so an unnoticed portrait/landscape mix-up is a rebuild.
	const format = resolveVideoFormat(args);
	const { width, height } = format;
	const background =
		typeof args.background === "string" ? args.background : undefined;

	const context = buildImageRenderContext();
	const {
		maybeAssignSavedTemplateToSelectedPipeline,
		resolveSelectedPipelineId,
	} = await import(
		"@/packages/actioneditor-editor/editor/assign-saved-template-pipeline"
	);
	const dest =
		typeof args.pipelineId === "string" ? args.pipelineId.trim() : "";
	const selected = dest || resolveSelectedPipelineId() || "";
	if (!selected) {
		throw new Error(
			"Pass pipelineId. Call pipeline_list and ask the user which pipeline this template should join (or pipeline_create). Omit pipelineId only when that pipeline is already selected in the open editor. A headless editor has no selection, and an unfiled template is invisible. Do not author until they choose.",
		);
	}
	const { setMcpRelayPipelineId } = await import("./mcp-relay-client");
	setMcpRelayPipelineId(selected);

	const { authorTemplateFromSpec } = await import(
		"@/lib/editor/template-author"
	);
	const result = await authorTemplateFromSpec(
		{
			name,
			width,
			height,
			background,
			elements: elements as never,
		},
		context,
		(p) => onProgress(p),
	);

	const { canvasQuestion, nextStepAfterEditorSave } = await import(
		"@/lib/mcp/workflow"
	);
	const assigned = await maybeAssignSavedTemplateToSelectedPipeline({
		templateId: result.templateId,
		name,
		ratioId: format.ratio,
		pipelineId: selected,
	});
	if (assigned.action !== "new-group" && assigned.action !== "unchanged") {
		throw new Error(
			`Template ${result.templateId} was saved but did not join a template group on pipeline ${selected}. Call pipeline_set_generate_section with bulkGenerate.templatesByRatio { "${format.ratio}": "${result.templateId}" }.`,
		);
	}
	const assignedPipelineId = assigned.pipelineId;
	const adapted = assigned.adapted;
	const formatSummary = {
		ratio: format.ratio,
		orientation: format.orientation,
		resolution: format.resolution,
		complete: format.complete,
		assumed: format.assumed,
		notes: format.notes,
		...(format.question ? { askUser: format.question.question } : {}),
	};
	return {
		ok: true,
		templateId: result.templateId,
		name,
		width: result.width,
		height: result.height,
		// The size in one block to read back to the user: every element was
		// placed as a fraction of it.
		canvas: canvasSummary(result.width, result.height, format),
		format: formatSummary,
		totalDuration: result.totalDuration,
		elementCount: result.elementCount,
		...(result.problems.length > 0 ? { problems: result.problems } : {}),
		note: assignedPipelineId
			? "Template saved and attached to the selected pipeline. Verify it with template_render_image (a render saves the template's open session first), or editor_render_preview for the project as it stands. Generate only when the user asks (generate_run)."
			: "Template saved. Verify it with template_render_image (a render saves the template's open session first), or editor_render_preview for the project as it stands. Then assign it to its aspect ratio with pipeline_set_generate_section (bulkGenerate.templatesByRatio).",
		nextStep: nextStepAfterEditorSave(
			result.templateId,
			name,
			canvasQuestion({ format: formatSummary }),
			{ ratioId: format.ratio, assignedPipelineId, adapted },
		),
	};
};

const templateRenderImage: McpRelayHandler = async (args, onProgress) => {
	const templateId = String(args.templateId ?? "");
	if (!templateId) {
		throw new Error("templateId is required");
	}
	const time = typeof args.time === "number" && args.time >= 0 ? args.time : 0;
	const format = (
		["jpg", "png", "webp"].includes(String(args.format))
			? String(args.format)
			: "jpg"
	) as "jpg" | "png" | "webp";
	const hideCaptions = args.hideCaptions === true;
	// Numeric `quality` is the JPEG/WebP slider; a string is the size ladder,
	// handled below by resolveSizeArgs. Both used to be impossible: the slider
	// was hardcoded at 90 and only exact width+height sized the output.
	const imageQuality =
		typeof args.quality === "number"
			? Math.min(100, Math.max(1, Math.round(args.quality)))
			: 90;

	const { context, sessionReloaded } = await loadTemplateForRender(templateId, onProgress);

	const { useProjectStore } = await import(
		"@/packages/actioneditor-editor/stores/project-store"
	);
	const { resolveSizeArgs } = await import("./mcp-export-ops");

	const baseProject = useProjectStore.getState().project;
	// Stills are not encoder output, so odd pixel counts are allowed; one axis
	// is enough and the other follows the template's aspect ratio.
	const { width, height } = resolveSizeArgs(args, baseProject, false);

	// Clone the project when hiding captions so the still omits them without
	// mutating the live project — captions stay in the actual video render.
	// The engine suppresses subtitles when all "captions" tracks are hidden.
	const renderProject = hideCaptions
		? {
				...baseProject,
				timeline: {
					...baseProject.timeline,
					subtitles: [],
					tracks: baseProject.timeline.tracks.map((t) =>
						t.type === "captions" ? { ...t, hidden: true } : t,
					),
				},
			}
		: baseProject;

	// Fonts first: nothing else on this path fetches them (see
	// lib/fonts/render-fonts.ts), and a still drawn before they arrive shows
	// the fallback face.
	const { ensureLiveProjectFonts } = await import("@/lib/fonts/render-fonts");
	const { fontsMissingWarning } = await import("@/lib/fonts/web-fonts");
	const fontsMissing = await ensureLiveProjectFonts(renderProject);

	onProgress({
		phase: "rendering",
		message: `Rendering frame at ${time.toFixed(2)}s…`,
		progress: 55,
	});
	const { getExportEngine } = await import("@actioneditor/core");
	const engine = getExportEngine();
	await engine.initialize();
	const result = await engine.exportFrame(renderProject, time, {
		format,
		quality: imageQuality,
		width,
		height,
	});
	if (!result.success || !result.blob) {
		throw new Error(result.error?.message || "Frame render failed");
	}

	onProgress({ phase: "uploading", message: "Uploading image…", progress: 82 });
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const mime = format === "jpg" ? "image/jpeg" : `image/${format}`;
	const imageUrl = await uploadMediaBlob({
		blob: result.blob,
		filename: `template-${templateId}-${Math.round(time * 1000)}ms.${format}`,
		contentType: mime,
		templateId,
		context,
	});

	onProgress({ phase: "done", message: "Image ready", progress: 100 });
	return {
		ok: true,
		imageUrl,
		templateId,
		time,
		width,
		height,
		format,
		captionsHidden: hideCaptions,
		...(fontsMissing.length > 0
			? { fontsMissing, fontsWarning: fontsMissingWarning(fontsMissing) }
			: {}),
		...sessionReloadFields(sessionReloaded),
	};
};

const templateRenderVideo: McpRelayHandler = async (args, onProgress) => {
	const templateId = String(args.templateId ?? "");
	if (!templateId) {
		throw new Error("templateId is required");
	}

	const outputQuality = String(args.outputQuality ?? "1080p");
	const { pipelineId, addToReviewQueue } = reviewQueueRequest(args);

	const { context, sessionReloaded } = await loadTemplateForRender(templateId, onProgress);

	const { useProjectStore } = await import(
		"@/packages/actioneditor-editor/stores/project-store"
	);
	const { exportWithFallback, resetRun } = await import(
		"@/lib/render/export-strategy"
	);
	const { renderedVideoFields } = await import("@/lib/render/video-fields");
	const { exportAndUpload } = await import("@/lib/editor/export-bridge");
	const { resolveSizeArgs, resolveVideoFormat, resolveFastExport } = await import(
		"./mcp-export-ops"
	);
	const { exportQualityFromArgs } = await import("./export-quality-args");
	const copyJoin = resolveFastExport(args);

	const project = useProjectStore.getState().project;
	// Explicit width/height beats outputQuality, and a single axis is a real
	// request — resolveSizeArgs reads both spellings off the same args. The
	// 1080p default predates custom sizing and has to survive it.
	const { width, height, sizeSource } = resolveSizeArgs(
		{ ...args, outputQuality },
		project,
		true,
	);
	const { format, codec } = resolveVideoFormat(args);
	const templateName = project.name?.trim() || templateId;
	const title =
		typeof args.title === "string" && args.title.trim()
			? args.title.trim()
			: templateName;

	onProgress({ phase: "rendering", message: "Encoding video…", progress: 45 });
	// The fallback ladder remembers the scale that last worked on this page. A
	// worker page renders every template for an account, so without a reset one
	// render that had to step down shrank every render after it.
	resetRun();
	// The request goes in as asked: exportWithFallback applies the encoder
	// ceiling first and reports it (requested / capped / capReasons).
	const exported = await exportWithFallback(width, height, {
		format,
		codec,
		...exportQualityFromArgs(args),
		...(copyJoin ? { copyJoin } : {}),
		onProgress: (phase, progress) =>
			onProgress({
				phase,
				message: `${phase} ${Math.round(progress)}%`,
				progress: 45 + progress * 0.35,
			}),
	});
	// Size, rate and length of the file written, read back from it, with what
	// was asked and why it differs (a "4k" render of a long timeline is 1080p30).
	const rendered = renderedVideoFields(exported, {
		requestedQuality:
			sizeSource === "quality" || sizeSource === "project" ? outputQuality : null,
	});
	const durationSec = rendered.durationSec;

	let videoUrl = "";
	onProgress({ phase: "uploading", message: "Uploading video…", progress: 85 });
	await exportAndUpload({
		exportBlob: exported.blob,
		format,
		templateId,
		context,
		onProgress: (s) => {
			if (s.phase) {
				onProgress({
					phase: "uploading",
					message: s.phase,
					progress: 90,
				});
			}
			if (s.fileUrl) videoUrl = s.fileUrl;
		},
	});
	if (!videoUrl) throw new Error("Upload finished but returned no URL");

	let queueItemId: string | undefined;
	if (addToReviewQueue) {
		onProgress({
			phase: "queue",
			message: "Adding to review queue…",
			progress: 95,
		});
		queueItemId = await addRenderToReviewQueue({
			pipelineId,
			templateId,
			videoUrl,
			title,
			durationSec,
		});
	}

	onProgress({ phase: "done", message: "Video ready", progress: 100 });
	const { enrichToolResult } = await import("@/lib/mcp/workflow");
	return enrichToolResult("template_render_video", {
		ok: true,
		videoUrl,
		templateId,
		// width, height, frameRate, durationSec and quality are the file's. A
		// render held by the encoder ceiling adds capped / cappedFrom /
		// cappedReason / requested*, one the ladder stepped down adds
		// downgraded / scale / attempts, and `notice` says it in a sentence.
		...rendered,
		format,
		// The file's own: a fast export in "source" mode has the footage's codec,
		// and a browser that cannot encode the one asked for writes another.
		codec: exported.output?.codec ?? codec,
		// Frames that had to be rendered twice because a GPU readback failed:
		// the render came out at the asked size, but the box is not well.
		...(exported.stats?.readbackRetries
			? {
					readbackRetries: exported.stats.readbackRetries,
					readbackRetryLog: exported.stats.readbackRetryLog,
				}
			: {}),
		// Which decoder answered the frames. A render on the fallback decoder or
		// the video element came out right but says the prebuilt decoder was
		// skipped, which is slower and, before the fallback reused its decoder,
		// filled the card.
		...(exported.stats?.decode ? { decode: exported.stats.decode } : {}),
		// Fonts that would not load: the video is whole, with that text in a
		// fallback face (lib/fonts/render-fonts.ts).
		...(exported.fontsMissing?.length
			? {
					fontsMissing: exported.fontsMissing,
					fontsWarning: (await import("@/lib/fonts/web-fonts")).fontsMissingWarning(
						exported.fontsMissing,
					),
				}
			: {}),
		pipelineId: pipelineId || undefined,
		...(queueItemId ? { queueItemId } : {}),
		...sessionReloadFields(sessionReloaded),
	});
};

/**
 * Whether template_render_video files its video in the review queue: on by
 * default when a pipelineId is given, off with `addToReviewQueue: false`.
 */
export function reviewQueueRequest(args: Record<string, unknown>): {
	pipelineId: string;
	addToReviewQueue: boolean;
} {
	const pipelineId =
		typeof args.pipelineId === "string" ? args.pipelineId.trim() : "";
	const addToReviewQueue =
		args.addToReviewQueue === false
			? false
			: args.addToReviewQueue === true || !!pipelineId;
	if (addToReviewQueue && !pipelineId) {
		throw new Error("pipelineId is required when addToReviewQueue is true");
	}
	return { pipelineId, addToReviewQueue };
}

/** A rendered video's review item, as template_render_video files it. Returns its id. */
export async function addRenderToReviewQueue(input: {
	pipelineId: string;
	templateId: string;
	videoUrl: string;
	title: string;
	durationSec: number;
}): Promise<string | undefined> {
	const res = await fetch("/api/pipeline-queue", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			pipelineId: input.pipelineId,
			status: "reviewing",
			sourceVideoUrl: input.videoUrl,
			sourceVideoName: input.title,
			trimmedVideoUrl: input.videoUrl,
			startSec: 0,
			endSec: input.durationSec,
			clipTitle: input.title,
			suggestedPlatform: "all",
			templateId: input.templateId,
			socialMeta: {
				source: "mcp-template-render",
			},
		}),
	});
	if (!res.ok) {
		const j = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(j.error || `Queue insert failed (${res.status})`);
	}
	const body = (await res.json()) as { item?: { id?: string } };
	const { keepStill } = await import("@/lib/clip/still");
	await keepStill(body.item?.id, input.videoUrl);
	return body.item?.id;
}

/**
 * template_render_video of the template open in the editor on screen, for the
 * in-app Director (lib/ai-director/run-mcp-tool.ts): the editor's own export
 * (editor_export_video, the Export button's engine) of the project as it
 * stands, unsaved edits included, loading and replacing nothing, at the same
 * 1080p default, filed in the review queue the way template_render_video files
 * it.
 */
export async function renderOpenTemplateVideo(
	args: Record<string, unknown>,
	onProgress: McpProgress,
): Promise<Record<string, unknown>> {
	const templateId = String(args.templateId ?? "");
	if (!templateId) {
		throw new Error("templateId is required");
	}
	const { pipelineId, addToReviewQueue } = reviewQueueRequest(args);
	const exported = (await editorExportVideo(
		{ ...args, outputQuality: args.outputQuality ?? "1080p" },
		onProgress,
	)) as Record<string, unknown> & { videoUrl: string; durationSec?: number };
	let queueItemId: string | undefined;
	if (addToReviewQueue) {
		const { useProjectStore } = await import(
			"@/packages/actioneditor-editor/stores/project-store"
		);
		const title =
			typeof args.title === "string" && args.title.trim()
				? args.title.trim()
				: useProjectStore.getState().project.name?.trim() || templateId;
		queueItemId = await addRenderToReviewQueue({
			pipelineId,
			templateId,
			videoUrl: exported.videoUrl,
			title,
			durationSec: Number(exported.durationSec) || 0,
		});
	}
	return {
		...exported,
		templateId,
		pipelineId: pipelineId || undefined,
		...(queueItemId ? { queueItemId } : {}),
	};
}

/**
 * `template_render_gif` / `template_render_audio` — the two kinds the export
 * dialog gained that had no template-side equivalent at all. Both load the
 * saved template into the same store the video render uses, then hand off to
 * the shared editor export ops.
 */
const templateRenderGif: McpRelayHandler = async (args, onProgress) => {
	const templateId = String(args.templateId ?? "");
	if (!templateId) {
		throw new Error("templateId is required");
	}
	const { context, sessionReloaded } = await loadTemplateForRender(templateId, onProgress);
	const ops = await import("./mcp-export-ops");
	const result = await ops.renderCurrentProjectGif(context, args, onProgress);
	return { ...result, templateId, ...sessionReloadFields(sessionReloaded) };
};

const templateRenderAudio: McpRelayHandler = async (args, onProgress) => {
	const templateId = String(args.templateId ?? "");
	if (!templateId) {
		throw new Error("templateId is required");
	}
	const { context, sessionReloaded } = await loadTemplateForRender(templateId, onProgress);
	const ops = await import("./mcp-export-ops");
	const result = await ops.exportCurrentProjectAudio(context, args, onProgress);
	return { ...result, templateId, ...sessionReloadFields(sessionReloaded) };
};

// ─── Stateful editor-session handlers (editor_*) ─────────────────────────────
// Each mutates the live useProjectStore singleton, which persists across relay
// jobs while the tab is open. Ops live in ./mcp-editor-ops (no build-slides dep).

async function ensureGroupSlotForkFromArgs(
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const groupId = String(args.templateGroupId ?? "").trim();
	const templateId = String(args.templateId ?? "").trim();
	const pipelineId =
		String(args.pipelineId ?? "").trim() || getMcpRelayPipelineId() || "";
	if (!groupId || !templateId || !pipelineId) return args;
	const { requestGroupSlotFork } = await import(
		"@/packages/actioneditor-editor/editor/generate/ensure-group-slot-fork"
	);
	const result = await requestGroupSlotFork({
		pipelineId,
		groupId,
		templateId,
		ratioId: typeof args.ratioId === "string" ? args.ratioId : undefined,
	});
	if (!result.templateId || result.templateId === templateId) return args;
	return { ...args, templateId: result.templateId };
}

const editorBegin: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const next = await ensureGroupSlotForkFromArgs(args);
	// A guest's editor on screen saves to one project on this device. The new
	// project must not land on that one: the open project is saved first, and
	// the new one gets its own row (services/guest-local-template.ts).
	if (getEditorHost().storage.account) return ops.editorBegin(next, onProgress);
	const { guestLeaveDeps, keepGuestProjectBeforeLeaving, startGuestProjectOnThisDevice } = await import("./guest-local-template");
	const deps = await guestLeaveDeps(buildImageRenderContext());
	const keptTemplateId = await keepGuestProjectBeforeLeaving(deps);
	const out = await ops.editorBegin(next, onProgress);
	const templateId = await startGuestProjectOnThisDevice(deps);
	return {
		...out,
		...(templateId ? { templateId, savedTo: "this device" } : {}),
		...(keptTemplateId ? { previousProject: { templateId: keptTemplateId, note: "Saved on this device before the new project replaced it in the editor." } } : {}),
	};
};
const editorOpen: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	const next = await ensureGroupSlotForkFromArgs(args);
	if (!getEditorHost().storage.account) {
		const { guestLeaveDeps, keepGuestProjectBeforeLeaving } = await import("./guest-local-template");
		await keepGuestProjectBeforeLeaving(await guestLeaveDeps(context));
	}
	return ops.editorOpen(context, next, onProgress);
};
const editorState: McpRelayHandler = async () => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorState();
};
const editorPreviewMergeRow: McpRelayHandler = async (args) => {
	const { getMcpRelayPipelineId } = await import("./mcp-relay-client");
	const { useProjectStore } = await import("../stores/project-store");
	const { runEditorPreviewMergeRow } = await import(
		"../editor/merge-row-actions"
	);
	const values =
		args.values && typeof args.values === "object"
			? (args.values as Record<string, string>)
			: null;
	return runEditorPreviewMergeRow({
		pipelineId:
			(typeof args.pipelineId === "string" && args.pipelineId) ||
			getMcpRelayPipelineId(),
		groupId: typeof args.groupId === "string" ? args.groupId : null,
		templateId: useProjectStore.getState().project.id,
		rowId: typeof args.rowId === "string" ? args.rowId : null,
		index: typeof args.index === "number" ? args.index : null,
		add: args.add === true,
		values,
		off: args.off === true,
		forEveryRow: args.forEveryRow === true,
	});
};
const editorGetClip: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorGetClip(args);
};
const editorAddTrack: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddTrack(args);
};
const editorAddMedia: McpRelayHandler = async (args, onProgress) => {
	const [ops, { keepAddedMediaLasting }] = await Promise.all([
		import("./mcp-editor-ops"),
		import("./source-timeline-add"),
	]);
	// A link that expires is kept by a copy, as a drop keeps it.
	return keepAddedMediaLasting(args, (next) => ops.editorAddMedia(next, onProgress));
};
const editorAddText: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddText(args);
};
const editorAddSvg: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddSvg(args);
};
const editorPluginClip: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorPluginClip(args);
};
const editorAddLottie: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddLottie(args);
};
const editorAddCaptions: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddCaptions(args);
};
const editorCaptionsFromAudio: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorCaptionsFromAudio(args, onProgress);
};
const editorSetProps: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetProps(args);
};

const editorEditClip: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorEditClip(args);
};

const editorEditTrack: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorEditTrack(args);
};

const editorSetText: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetText(args);
};

const editorSetEffects: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetEffects(args);
};

const editorSetMask: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetMask(args);
};

// Auto-reframe decodes and analyses the clip's frames, so this one reports
// progress rather than blocking the relay silently.
const editorSetCrop: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetCrop(args, onProgress);
};

// Ducking decodes the whole trigger track, so this one reports progress too.
const editorSetAudio: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetAudio(args, onProgress);
};
const editorSetSpeed: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetSpeed(args);
};
// The catalog's sounds are synthesized in the tab, so adding one uploads the
// audio — which needs the render context, the way the photo export does.
const editorAddSound: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorAddSound(context, args, onProgress);
};

// Silence detection and beat detection both decode the clip's audio, so this one
// reports progress rather than blocking the relay silently.
const editorAutoEdit: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAutoEdit(args, onProgress);
};
// Tracking decodes every frame of the requested span, so progress matters here.
const editorTrackMotion: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorTrackMotion(args, onProgress);
};
const editorAddShape: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddShape(args);
};
const editorAddScene3d: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddScene3d(args);
};
const editorAddObject3d: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddObject3d(args);
};
const setBuildTour: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.setBuildTour(args, context);
};
const editorCaptionsIo: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorCaptionsIo(args);
};
const editorAddMarker: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddMarker(args);
};
const editorSetProject: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetProject(args);
};
const editorHistory: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorHistory(args);
};
/**
 * Where an AI picture or video for a slide is made (lib/browser-ai/local-media-gate.ts).
 * "plate" means no work starts, and the note says what would make it. `boxUp` is
 * approximated by "signed in" here; the existing cloud dispatch below decides the
 * real box, and a guest never reaches it.
 */
async function localMediaFor(slot: "ai_image" | "ai_video", args: Record<string, unknown>) {
	const [{ localMediaDecision }, { useSettingsStore }] = await Promise.all([
		import("@/lib/browser-ai/local-media-gate"),
		import("../stores/settings-store"),
	]);
	const signedIn = getEditorHost().compute.cloud;
	return localMediaDecision({
		slot,
		pref: useSettingsStore.getState().browserAi,
		signedIn,
		boxUp: signedIn,
		forceLocal: args.mode === "local",
	});
}
/** The answer for a picture nothing here can draw: a brand plate the slide composes with, and what would fill it. */
async function imagePlate(args: Record<string, unknown>): Promise<Record<string, unknown> | null> {
	const decision = await localMediaFor("ai_image", args);
	if (decision.run !== "plate") return null;
	const [{ fallbackPlateFor }, { usePipelineBrandGuideStore }] = await Promise.all([
		import("@/lib/template/components/media-value"),
		import("../stores/pipeline-brand-guide-store"),
	]);
	return {
		ok: true,
		pending: true,
		plate: true,
		url: fallbackPlateFor("ai_image", usePipelineBrandGuideStore.getState().effective ?? null),
		note: decision.note,
	};
}
// Compose and generate hand off to the GPU box, so these report progress.
const editorAiScene: McpRelayHandler = async (args, onProgress) => {
	if (args.op === "create") {
		// Said as a refusal: "ok" with a stand-in picture read as a scene on its way.
		const { run, note } = await localMediaFor("ai_video", args);
		if (run === "plate") throw new Error(`No scene was added: AI videos on this device are turned off (Settings → AI Models). ${note}`);
	}
	const ops = await import("./mcp-editor-ops");
	return ops.editorAiScene(args, onProgress);
};
const editorAiImage: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAiImage(args, onProgress);
};
const editorSetTransition: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetTransition(args);
};
const editorSetKeyframes: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetKeyframes(args);
};
const editorSetMotionPath: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorSetMotionPath(args);
};
const editorAnimateText: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAnimateText(args);
};
const editorAddParticle: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorAddParticle(args);
};
const editorRenderPreview: McpRelayHandler = async (args, onProgress) => {
	const context = await openProjectRenderContext();
	const ops = await import("./mcp-editor-ops");
	const result = await ops.renderCurrentProjectFrame(context, args, onProgress);
	return { ok: true, ...result };
};

/**
 * The export half of the editor session: GIF, video, audio, and the
 * persist-once source upscale that runs in front of the last two. Each one is
 * the same code path the toolbar's export dialog drives, so an agent and a
 * human asking for "1000 wide, WebM" get the same file.
 */
const editorRenderGif: McpRelayHandler = async (args, onProgress) => {
	const context = await openProjectRenderContext();
	const ops = await import("./mcp-export-ops");
	return ops.renderCurrentProjectGif(context, args, onProgress);
};
const editorExportVideo: McpRelayHandler = async (args, onProgress) => {
	const context = await openProjectRenderContext();
	const ops = await import("./mcp-export-ops");
	return ops.exportCurrentProjectVideo(context, args, onProgress);
};
const editorExportAudio: McpRelayHandler = async (args, onProgress) => {
	const context = await openProjectRenderContext();
	const ops = await import("./mcp-export-ops");
	return ops.exportCurrentProjectAudio(context, args, onProgress);
};
const editorListExportSources: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-export-ops");
	return ops.listExportSources(args);
};
const editorPrepareExportSources: McpRelayHandler = async (
	args,
	onProgress,
) => {
	const ops = await import("./mcp-export-ops");
	return ops.prepareExportSourcesOp(
		buildImageRenderContext(),
		args,
		onProgress,
	);
};
const editorSaveTemplate: McpRelayHandler = async (args) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	const next = await ensureGroupSlotForkFromArgs(args);
	return ops.editorSaveTemplate(context, next);
};
const editorAddPresenter: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorAddPresenter(context, args, onProgress);
};
const editorAddVoiceover: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorAddVoiceover(context, args, onProgress);
};
/**
 * The person's own GPU machine, when this browser has one connected for AI
 * images and video (Settings → My GPU): the call goes there from this tab,
 * whatever the plan, a guest's too. Null when it doesn't apply.
 */
async function onOwnMachine(
	tool: string,
	args: Record<string, unknown>,
	onProgress: Parameters<McpRelayHandler>[1],
	signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
	const ops = await import("./mcp-editor-ops");
	if (!(await ops.machineTakesTool(tool, args, signal))) return null;
	return ops.runToolOnMachine(buildImageRenderContext(), tool, args, onProgress, signal);
}

const editorComposeImage: McpRelayHandler = async (args, onProgress, signal) => {
	const machine = await onOwnMachine("editor_compose_image", args, onProgress, signal);
	if (machine) return machine;
	throw new Error(
		"editor_compose_image runs on the GPU worker, not in this tab.",
	);
};
const editorGenerateImage: McpRelayHandler = async (args, onProgress, signal) => {
	const machine = await onOwnMachine("editor_generate_image", args, onProgress, signal);
	if (machine) return machine;
	const plate = await imagePlate(args);
	if (plate) return plate;
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorGenerateImage(context, args, onProgress);
};
/** A room or bake our server held for this tab, run on the person's Hugging Face (services/hf-studio-3d-tools.ts). */
const studioSetRoom: McpRelayHandler = async (args, onProgress, signal) =>
	(await import("./hf-studio-3d-tools")).runHeldStudio3dJob("studio_set_room", args, { onProgress, signal });
const studioObjectBake: McpRelayHandler = async (args, onProgress, signal) =>
	(await import("./hf-studio-3d-tools")).runHeldStudio3dJob("studio_object_bake", args, { onProgress, signal });
/** A product's 3D model our server held for this tab, made on the person's Hugging Face (lib/object/mesh-route.ts). */
const studioProductMesh: McpRelayHandler = async (args, onProgress, signal) =>
	(await import("./hf-studio-3d-tools")).runHeldStudio3dJob("studio_product_mesh", args, { onProgress, signal });
const editorGenerateMesh: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorGenerateMesh(context, args, onProgress);
};
const editorGenerateProductMesh: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorGenerateProductMesh(context, args, onProgress);
};
const editorOpenSavedJob: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	return ops.editorOpenSavedJob(buildImageRenderContext(), args, onProgress);
};

const editorAnimateScene: McpRelayHandler = async (args, onProgress, signal) => {
	// Talking scene in Local AI (Wan S2V on this computer), when it is ready and the scene fits it.
	const machine = await onOwnMachine("editor_animate_scene", args, onProgress, signal);
	if (machine) return machine;
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorAnimateScene(context, args, onProgress);
};
/**
 * A street interview reaches a page only when it was handed to the person's own machine to send to
 * their Hugging Face studio (lib/fleet/own-machine-studio.ts); in the editor the Interview panel
 * runs it. Anything else is an interview box's work.
 */
const editorInterview: McpRelayHandler = async (args, onProgress, signal) => {
	const machine = await onOwnMachine("editor_interview", args, onProgress, signal);
	if (machine) return machine;
	throw new Error("editor_interview runs on an interview box or on your Hugging Face, and neither could take this one. Nothing was run.");
};
const editorUpscaleVideo: McpRelayHandler = async (args, onProgress, signal) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	// Local AI's Upscale in the desktop app first (stage 6); else the cloud worker, as before.
	const local = await ops.upscaleOnThisComputer(context, args, onProgress, signal);
	if (local) return local;
	return ops.editorUpscaleVideo(context, args, onProgress);
};
const editorAnimateImage: McpRelayHandler = async (args, onProgress, signal) => {
	const machine = await onOwnMachine("editor_animate_image", args, onProgress, signal);
	if (machine) return machine;
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorAnimateImage(context, args, onProgress);
};
// Exporting the composite uploads it, so this one needs the render context.
const editorPhoto: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorPhoto(context, args, onProgress);
};
const editorGeneratePortrait: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.editorGeneratePortrait(context, args, onProgress);
};
const aiPreviewVoice: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.aiPreviewVoice(context, args, onProgress);
};
const aiCreateClonedVoice: McpRelayHandler = async (args, onProgress) => {
	const ops = await import("./mcp-editor-ops");
	const context = buildImageRenderContext();
	return ops.aiCreateClonedVoice(context, args, onProgress);
};

// ─── source_rechunk ─────────────────────────────────────────────────────────
// Re-chunk an existing large single-file source into overlapping parts,
// entirely browser-side (stream to OPFS → stream-copy split → upload parts →
// register manifest under the original file id). Lets deep clips in multi-GB
// sources decode reliably without re-uploading.

const sourceRechunk: McpRelayHandler = async (args, onProgress) => {
	const provider = String(args.provider ?? "");
	const url = String(args.url ?? "");
	const logicalFileId = String(args.fileId ?? args.logicalFileId ?? "");
	const name = args.name ? String(args.name) : "source.mp4";
	const parentFolderId = args.parentFolderId ? String(args.parentFolderId) : "";
	if (!provider || !url || !logicalFileId) {
		throw new Error("provider, fileId, and url are required");
	}

	// Where the parts get uploaded (must be a writable provider that returns
	// URLs). Defaults to SharedStorage so read-only/mirror providers still work — the manifest is keyed under `provider`/`fileId`.
	const uploadProvider = (
		args.uploadProvider ? String(args.uploadProvider) : "SharedStorage"
	) as "HighLevel" | "SharedStorage";
	const uploadSourceId = String(
		args.uploadSourceId ??
			(uploadProvider === "SharedStorage" ? "__shared_storage__" : ""),
	);
	if (uploadProvider !== "SharedStorage" && !uploadSourceId) {
		throw new Error(
			"uploadSourceId is required unless uploadProvider is SharedStorage",
		);
	}

	onProgress({
		phase: "prepare",
		message: "Preparing to re-chunk…",
		progress: 2,
	});
	const { rechunkExistingSource } = await import(
		"@/packages/actioneditor-editor/services/pipeline-source-upload"
	);
	const res = await rechunkExistingSource({
		manifestProvider: provider,
		logicalFileId,
		uploadProvider,
		uploadSourceId,
		parentFolderId,
		url,
		filename: name,
		// Lets the disk preflight run even when the source's host refuses HEAD.
		sourceBytes: Number(args.sizeBytes) || undefined,
		onProgress: (msg) =>
			onProgress({ phase: "rechunk", message: msg, progress: 50 }),
	});
	onProgress({ phase: "done", message: "Re-chunked", progress: 100 });
	return {
		ok: true,
		provider,
		fileId: logicalFileId,
		parts: res.parts.length,
		totalDurationSec: res.totalDurationSec,
		partIds: res.parts.map((p) => p.fileId),
	};
};

// ─── queue_render_frames ─────────────────────────────────────────────────────
// QUALITY-CONTROL: extract still frames from the PRODUCED video of a review-queue
// clip so the agent can inspect the actual rendered output (readability, mobile
// safe-area, transitions, CTA) before approving. Unlike template_render_image
// (which re-renders a template), this samples the finished MP4 — the only
// reframe-accurate check for multi-slide composites and 9:16 reframes.

/** Convert any canvas flavor the frame extractor may return into an image Blob. */
async function canvasToImageBlob(
	canvas: OffscreenCanvas | HTMLCanvasElement | ImageBitmap,
	type: string,
	quality: number,
): Promise<Blob> {
	if (
		typeof OffscreenCanvas !== "undefined" &&
		canvas instanceof OffscreenCanvas
	) {
		return canvas.convertToBlob({ type, quality });
	}
	if (
		typeof HTMLCanvasElement !== "undefined" &&
		canvas instanceof HTMLCanvasElement
	) {
		const b = await new Promise<Blob | null>((r) =>
			canvas.toBlob(r, type, quality),
		);
		if (!b) throw new Error("canvas.toBlob returned null");
		return b;
	}
	if (typeof ImageBitmap !== "undefined" && canvas instanceof ImageBitmap) {
		const off = new OffscreenCanvas(canvas.width, canvas.height);
		const ctx = off.getContext("2d");
		if (!ctx) throw new Error("2d context unavailable");
		ctx.drawImage(canvas, 0, 0);
		return off.convertToBlob({ type, quality });
	}
	throw new Error("Unsupported canvas type returned by the frame extractor");
}

const queueRenderFrames: McpRelayHandler = async (args, onProgress) => {
	const queueItemId = String(args.queueItemId ?? "").trim();
	const pipelineId = String(args.pipelineId ?? "").trim();
	if (!queueItemId) throw new Error("queueItemId is required");
	const times = (Array.isArray(args.times) ? args.times : [])
		.map((t) => Number(t))
		.filter((t) => Number.isFinite(t) && t >= 0);
	if (times.length === 0) {
		throw new Error(
			"times[] must contain at least one non-negative timestamp (in seconds)",
		);
	}
	const format = (
		["jpg", "png", "webp"].includes(String(args.format))
			? String(args.format)
			: "jpg"
	) as "jpg" | "png" | "webp";
	const downscaleWidth =
		typeof args.width === "number" && args.width > 0
			? Math.round(args.width)
			: undefined;

	// 1. Resolve the produced video URL for this queue item.
	onProgress({ phase: "loading", message: "Resolving clip…", progress: 5 });
	const qs = new URLSearchParams({ id: queueItemId });
	if (pipelineId) qs.set("pipelineId", pipelineId);
	const res = await fetch(`/api/pipeline-queue?${qs.toString()}`, {
		credentials: "include",
	});
	if (!res.ok) throw new Error(`Failed to load queue item (${res.status})`);
	const data = (await res.json()) as {
		items?: Array<Record<string, unknown>>;
	};
	const item = (data.items ?? []).find((i) => i.id === queueItemId);
	if (!item) {
		throw new Error(
			`Queue item ${queueItemId} not found${pipelineId ? ` on pipeline ${pipelineId}` : ""}`,
		);
	}
	const videoUrl = String(item.trimmed_video_url ?? "").trim();
	if (!videoUrl) {
		throw new Error(
			`Queue item ${queueItemId} has no produced video yet (trimmed_video_url is empty). Wait for the render to finish (poll mcp_job_status) before running QC.`,
		);
	}

	// 2. Download the produced MP4.
	onProgress({
		phase: "loading",
		message: "Downloading rendered video…",
		progress: 18,
	});
	const videoRes = await fetch(videoUrl);
	if (!videoRes.ok) {
		throw new Error(`Failed to download produced video (${videoRes.status})`);
	}
	const videoBlob = await videoRes.blob();

	// 3. Extract frames with the shared media engine.
	const { getMediaEngine } = await import("@actioneditor/core");
	const engine = getMediaEngine();
	await engine.initialize();

	let durationSec: number | undefined;
	try {
		const meta = await engine.extractMetadata(videoBlob);
		durationSec =
			typeof meta.duration === "number" && meta.duration > 0
				? meta.duration
				: undefined;
	} catch {
		durationSec = undefined;
	}

	const mime = format === "jpg" ? "image/jpeg" : `image/${format}`;
	const { uploadMediaBlob } = await import("@/lib/editor/export-bridge");
	const context = buildImageRenderContext();

	const frames: Array<{
		time: number;
		imageUrl: string;
		width: number;
		height: number;
	}> = [];
	const errors: string[] = [];
	const sorted = [...new Set(times)].sort((a, b) => a - b);

	for (let i = 0; i < sorted.length; i++) {
		const requested = sorted[i];
		// Clamp to just inside the clip so an over-shoot still yields the last frame.
		const time =
			durationSec !== undefined
				? Math.min(requested, Math.max(0, durationSec - 0.05))
				: requested;
		if (durationSec !== undefined && requested > durationSec + 0.05) {
			errors.push(
				`Requested ${requested}s is past the clip end (${durationSec.toFixed(2)}s) — clamped to ${time.toFixed(2)}s.`,
			);
		}
		onProgress({
			phase: "rendering",
			message: `Extracting frame at ${time.toFixed(2)}s (${i + 1}/${sorted.length})…`,
			progress: 25 + Math.round((i / sorted.length) * 60),
		});
		try {
			const frame = await engine.getFrameAtTime(
				videoBlob,
				time,
				downscaleWidth,
			);
			if (!frame) {
				errors.push(`No frame available at ${time.toFixed(2)}s.`);
				continue;
			}
			const blob = await canvasToImageBlob(frame.canvas, mime, 0.9);
			const imageUrl = await uploadMediaBlob({
				blob,
				filename: `qc-${queueItemId}-${Math.round(time * 1000)}ms.${format}`,
				contentType: mime,
				templateId: queueItemId,
				context,
			});
			frames.push({
				time,
				imageUrl,
				width: frame.width,
				height: frame.height,
			});
		} catch (e) {
			errors.push(
				`Frame at ${time.toFixed(2)}s failed: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
	}

	onProgress({
		phase: "done",
		message: `Extracted ${frames.length} frame${frames.length === 1 ? "" : "s"}`,
		progress: 100,
	});

	if (frames.length === 0) {
		throw new Error(
			`Could not extract any frames from the produced video. ${errors.join(" ")}`,
		);
	}

	return {
		ok: true,
		queueItemId,
		videoUrl,
		...(durationSec !== undefined ? { durationSec } : {}),
		frames,
		errors,
	};
};

const pipelineGenerateAiContent: McpRelayHandler = async (args) => {
	const { planAiContentStills, assertChosenStills } = await import(
		"@/lib/ai-content/stills"
	);
	const { collageStillsToUrl } = await import("../editor/ai-content-collage");
	const avatars = Array.isArray(args.avatars) ? (args.avatars as never) : [];
	const objects = Array.isArray(args.objects) ? (args.objects as never) : [];
	const layout =
		args.layout === "alternate" || args.layout === "shared_scene"
			? args.layout
			: undefined;
	const plan = planAiContentStills({ avatars, objects, layout });
	assertChosenStills(plan);
	let startImageUrl: string | null = null;
	if (plan.mode === "collage") {
		startImageUrl = await collageStillsToUrl(plan.stills, plan.tileLayout);
	} else if (plan.mode === "i2v") {
		startImageUrl = plan.stills[0] ?? null;
	}
	const res = await fetch("/api/ai-content/generate", {
		method: "POST",
		credentials: "include",
		// An agent's job: its 402 goes back to the agent, not into a prompt here.
		headers: { "Content-Type": "application/json", [BACKGROUND_REQUEST_HEADER]: "1" },
		body: JSON.stringify({
			pipelineId: args.pipelineId,
			avatars,
			objects,
			layout,
			motionPrompt: args.motionPrompt,
			script: args.script,
			voiceId: args.voiceId,
			startImageUrl,
			durationSec: args.durationSec,
			speechStartSec: args.speechStartSec,
			lines: args.lines,
			speakerAvatarId: args.speakerAvatarId,
			storylineId: args.storylineId,
			storylineSceneId: args.storylineSceneId,
		}),
	});
	const json = await res.json();
	if (!res.ok) throw new Error(json.error || "Generate failed");
	return json;
};

const avatarExpandClip: McpRelayHandler = async (args) => {
	const generationId = String(args.generationId ?? "");
	const res = await fetch(
		`/api/ai-content/generations/${encodeURIComponent(generationId)}`,
		{
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				op: "expand",
				motionPrompt: args.motionPrompt,
				script: args.script,
				sortOrder: args.sortOrder,
				startFrameUrl: args.startFrameUrl,
				endFrameUrl: args.endFrameUrl,
				durationSec: args.durationSec,
				speechStartSec: args.speechStartSec,
				lines: args.lines,
				speakerAvatarId: args.speakerAvatarId,
				avatars: args.avatars,
				storylineSceneId: args.storylineSceneId,
			}),
		},
	);
	const json = await res.json();
	if (!res.ok) throw new Error(json.error || "Expand failed");
	return json;
};

const avatarRegenerateSegment: McpRelayHandler = async (args) => {
	const generationId = String(args.generationId ?? "");
	const res = await fetch(
		`/api/ai-content/generations/${encodeURIComponent(generationId)}`,
		{
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				op: "regenerate",
				sortOrder: args.sortOrder,
				motionPrompt: args.motionPrompt,
				script: args.script,
				startFrameUrl: args.startFrameUrl,
				startImageUrl: args.startImageUrl,
				endFrameUrl: args.endFrameUrl,
				durationSec: args.durationSec,
				speechStartSec: args.speechStartSec,
				lines: args.lines,
				speakerAvatarId: args.speakerAvatarId,
				avatars: args.avatars,
			}),
		},
	);
	const json = await res.json();
	if (!res.ok) throw new Error(json.error || "Regenerate failed");
	return json;
};

const avatarAssembleInEditor: McpRelayHandler = async (args) => {
	const generationId = String(args.generationId ?? "");
	const res = await fetch(
		`/api/ai-content/generations/${encodeURIComponent(generationId)}`,
		{
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ op: "assemble" }),
		},
	);
	const json = (await res.json()) as {
		error?: string;
		storylineId?: string | null;
		clips?: Array<{
			url: string;
			startSec: number;
			durationSec: number;
			startFrameUrl?: string | null;
			endFrameUrl?: string | null;
		}>;
	};
	if (!res.ok) throw new Error(json.error || "Assemble failed");

	const { hopFromStorylineScene, placeAiHopsOnTimeline } = await import(
		"./ai-scene-actions"
	);
	type ImportedHop = import("./ai-scene-actions").ImportedHop;
	let hops: ImportedHop[] = (json.clips ?? []).map((c) => ({
		url: c.url,
		durationSec: c.durationSec,
		startFrameUrl: c.startFrameUrl,
		endFrameUrl: c.endFrameUrl,
	}));
	let selectedAvatars: Record<string, string> | undefined;
	let selectedObjects: Record<string, string> | undefined;
	let layout: "shared_scene" | "alternate" | undefined;
	if (json.storylineId) {
		const packRes = await fetch(
			`/api/storylines/${encodeURIComponent(json.storylineId)}`,
			{ credentials: "include" },
		);
		if (packRes.ok) {
			const pack = (await packRes.json()) as {
				storyline?: {
					layout?: "shared_scene" | "alternate";
					selectedAvatars?: Record<string, string>;
					selected_avatars?: Record<string, string>;
					selectedObjects?: Record<string, string>;
					selected_objects?: Record<string, string>;
				};
				scenes?: Array<{
					outputUrl?: string | null;
					durationSec?: number | null;
					motionPrompt?: string | null;
					lines?: Array<{
						script?: string;
						voiceId?: string;
						avatarId?: string;
					}>;
					startFrameUrl?: string | null;
					endFrameUrl?: string | null;
					lastFrameUrl?: string | null;
					currentSegmentId?: string | null;
					sortOrder?: number | null;
				}>;
			};
			const fromScenes = [...(pack.scenes ?? [])]
				.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
				.map(hopFromStorylineScene)
				.filter((hop): hop is NonNullable<typeof hop> => hop !== null);
			if (fromScenes.length) hops = fromScenes;
			selectedAvatars =
				pack.storyline?.selectedAvatars ?? pack.storyline?.selected_avatars;
			selectedObjects =
				pack.storyline?.selectedObjects ?? pack.storyline?.selected_objects;
			layout = pack.storyline?.layout;
		}
	}
	if (hops.length === 0) throw new Error("No finished clips to assemble");
	const placed = await placeAiHopsOnTimeline({
		hops,
		selectedAvatars,
		selectedObjects,
		layout,
		sourceStorylineId: json.storylineId ?? undefined,
		sourceGenerationId: generationId,
	});
	return {
		ok: true,
		merge: "editor",
		sceneId: placed.sceneId,
		clipIds: placed.clipIds,
		clips: placed.clipIds.map((clipId, i) => ({
			clipId,
			url: hops[i]?.url,
			durationSec: hops[i]?.durationSec,
		})),
		nextStep: {
			workflow: "editor-authoring",
			step: 2,
			label:
				"Hops landed as one AI Scene — inspect, regenerate, or add segments, then render",
			tool: "editor_state",
			remaining:
				"editor_ai_scene / editor_render_preview → editor_save_template",
		},
	};
};

const templateComponentInsert: McpRelayHandler = async (args) => {
	const kind = String(args.kind ?? "");
	if (!kind) {
		return {
			ok: false,
			error: "kind is required",
			clipCount: 0,
			trackCount: 0,
		};
	}
	// Graphic kinds are static and compile in the tab, and a saved one (user_…) is
	// replayed there; scene kinds need the component rows, which a guest has no server for.
	if (isGraphicKind(kind) || isUserKindSlug(kind)) {
		const { insertGraphic } = await import("../editor/motion/insert-graphic");
		return insertGraphic({
			kind,
			values: (args.values as Record<string, string | string[]>) ?? undefined,
			motion:
				args.motion && typeof args.motion === "object"
					? (args.motion as Partial<MotionSpec>)
					: undefined,
			atTime: typeof args.atTime === "number" ? args.atTime : undefined,
			durationSec:
				typeof args.durationSec === "number" && args.durationSec > 0
					? args.durationSec
					: undefined,
		});
	}
	if (!getEditorHost().libraries.account) {
		return {
			ok: false,
			kind,
			error:
				"Scene kinds need an account; a guest can insert motion graphic kinds (template_component_list { family: 'graphic' }).",
			clipCount: 0,
			trackCount: 0,
		};
	}
	const { insertTemplateComponent } = await import(
		"@/packages/actioneditor-editor/editor/insert-template-component"
	);
	return insertTemplateComponent({
		kind,
		values: (args.values as Record<string, string | string[]>) ?? undefined,
		motion: args.motion as never,
		atTime: typeof args.atTime === "number" ? args.atTime : undefined,
		expand: (args.expand as never) ?? undefined,
	});
};

// ─── motion graphics (lib/mcp/tools/motion-graphics.ts) ──────────────────────

const editorSetMotion: McpRelayHandler = async (args) => {
	const clipId = String(args.clipId ?? "");
	if (!clipId) throw new Error("clipId is required");
	const motion =
		args.motion === "custom"
			? "custom"
			: args.motion && typeof args.motion === "object"
				? (args.motion as Partial<MotionSpec>)
				: {};
	const { applyMotionToClip, inPlaceOptions } = await import("../editor/motion/apply-motion");
	return applyMotionToClip(clipId, motion, {
		...inPlaceOptions(clipId, typeof motion === "object" ? Object.keys(motion) : []),
		...(isLook(args.look) ? { look: args.look } : {}),
		...(typeof args.kind === "string" && args.kind ? { kind: args.kind } : {}),
		...(typeof args.soundsEnabled === "boolean"
			? { soundsEnabled: args.soundsEnabled }
			: {}),
	});
};

const editorSetLook: McpRelayHandler = async (args) => {
	if (!isLook(args.look)) {
		throw new Error(`look must be one of ${LOOKS.join(", ")}`);
	}
	const { setProjectLook } = await import("../editor/motion/apply-motion");
	return setProjectLook(args.look, { recompile: args.recompile !== false });
};

const editorGraphicsContactSheet: McpRelayHandler = async (args, onProgress) => {
	const { renderContactSheet } = await import("../editor/motion/contact-sheet");
	// One tile per beat time (the Director's card), labelled by its second.
	const suggestions = (Array.isArray(args.beats) ? (args.beats as unknown[]) : [])
		.filter((b): b is number => typeof b === "number" && Number.isFinite(b))
		.map((atSec) => ({ atSec, kind: "beat", values: {}, source: "model" as const }));
	return renderContactSheet(
		{ suggestions, timeline: args.timeline === true },
		onProgress,
	);
};

const templateComponentSave: McpRelayHandler = async (args) => {
	const clipIds = Array.isArray(args.clipIds)
		? args.clipIds.filter((id): id is string => typeof id === "string" && !!id)
		: [];
	if (!clipIds.length) throw new Error("clipIds is required");
	const name = typeof args.name === "string" ? args.name.trim() : "";
	if (!name) throw new Error("name is required");
	const { saveUserGraphicKind } = await import("../editor/motion/save-user-kind");
	return saveUserGraphicKind({
		clipIds,
		name,
		description: typeof args.description === "string" ? args.description : undefined,
	});
};

const productLabListLocalDocuments: McpRelayHandler = async () => {
	const { listLocalDocuments } = await import(
		"@/app/(workspace)/document/lib/local/document-idb"
	);
	const documents = await listLocalDocuments();
	return {
		documents: documents.map((d) => ({
			id: d.id,
			title: d.title,
			kind: d.kind,
			updatedAt: d.updatedAt,
			unitCount: d.unitCount,
		})),
	};
};

const productLabAttachLocalDocument: McpRelayHandler = async (args) => {
	const offerId = String(args.offerId ?? "").trim();
	const documentId = String(args.documentId ?? "").trim();
	if (!offerId || !documentId)
		throw new Error("offerId and documentId are required");
	const { loadLocalDocument } = await import(
		"@/app/(workspace)/document/lib/local/document-idb"
	);
	const rec = await loadLocalDocument(documentId);
	if (!rec) throw new Error("Local document not found in this browser");
	const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
	let url = "";
	let kind: "pdf" | "worksheet" = "pdf";
	if ((rec as { kind?: string }).kind === "workbook") {
		const { exportWorkbookToXlsxBlob } = await import(
			"@/app/(workspace)/document/lib/sheet/export-xlsx"
		);
		const blob = await exportWorkbookToXlsxBlob(rec as never);
		const up = await uploadToAppStorage({
			blob,
			filename: `${rec.title || "sheet"}.xlsx`,
			contentType:
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		});
		url = up.url;
		kind = "worksheet";
	} else {
		const { exportDocumentToPdfBlob } = await import(
			"@/app/(workspace)/document/lib/pdf/export-pdf"
		);
		const blob = await exportDocumentToPdfBlob(rec as never);
		const up = await uploadToAppStorage({
			blob,
			filename: `${rec.title || "document"}.pdf`,
			contentType: "application/pdf",
		});
		url = up.url;
	}
	const res = await fetch(
		`/api/product-lab/offers/${encodeURIComponent(offerId)}/items`,
		{
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: rec.title || "Document",
				documentId,
				libraryFileId: url || undefined,
				kind,
				source: "attached",
			}),
		},
	);
	const json = (await res.json().catch(() => ({}))) as {
		error?: string;
		items?: unknown;
	};
	if (!res.ok) throw new Error(json.error || `Attach failed (${res.status})`);
	return {
		ok: true,
		documentId,
		libraryFileUrl: url || null,
		kind,
		items: json.items,
	};
};

/**
 * `translate`: a Kokoro language pair through opus-mt or M2M100 in this tab
 * (packages/actioneditor-editor/services/browser-translate). The server sends it here
 * when a capable desktop is connected; the fleet's boxes (the same models) are the fallback.
 */
const translateInBrowser: McpRelayHandler = async (args, onProgress) => {
	const text = typeof args.text === "string" ? args.text : "";
	const source = typeof args.source === "string" ? args.source : "";
	const target = typeof args.target === "string" ? args.target : "";
	if (!text.trim() || !source || !target) throw new Error("translate needs text, source and target.");
	const { translateInTab } = await import("./browser-translate/client");
	return translateInTab({
		text,
		source,
		target,
		onProgress: (p) => onProgress({ phase: p.phase, message: p.message, progress: p.progress }),
	});
};

/**
 * The vision index in this tab (lib/mcp/index-route.ts decides when a job is
 * offered to one): the box's CPU ONNX models in ORT-web, rows saved chunk by
 * chunk through /api/source-vision/persist, the summary in the job result.
 * In the box's Chrome it samples a still every second, and between stills it
 * runs whatever is waiting for this page (runWaitingJobs).
 */
const BOX_INDEX_STILL_SEC = 1;

const sourceIndexVision: McpRelayHandler = async (rawArgs, onProgress) => {
	const { args, skipped } = splitResumedTabFiles(rawArgs);
	const files = Array.isArray(args.files) ? args.files : [];
	// Every file was saved by an earlier run: the finish marks them done.
	if (skipped.length && !files.length) return { ok: true, chunked: true, files: skipped };
	const out = await runTabVisionIndex(args, onProgress);
	// A chunked result's files are marked done from the list; a whole result
	// is written from its rows, and a resumed file has none to write.
	const result = out as { chunked?: unknown; files?: unknown } | null;
	if (skipped.length && result && result.chunked === true) {
		return { ...result, files: [...skipped, ...(Array.isArray(result.files) ? result.files : [])] };
	}
	return out;
};

const runTabVisionIndex: McpRelayHandler = async (args, onProgress) => {
	const { runVisionIndexInTab } = await import("./browser-vision-index/client");
	const { runWaitingJobs } = await import("./mcp-relay-client");
	const onBox =
		typeof window !== "undefined" &&
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker === true;
	return runVisionIndexInTab(args, {
		...(onBox
			? {
					stillSec: BOX_INDEX_STILL_SEC,
					betweenStills: async () => {
						await runWaitingJobs();
					},
				}
			: {}),
		onProgress: (p) =>
			onProgress({
				phase: p.phase,
				message: p.message,
				progress: p.progress,
				...(typeof p.chunksDone === "number" ? { chunksDone: p.chunksDone } : {}),
				...(typeof p.chunksTotal === "number" ? { chunksTotal: p.chunksTotal } : {}),
			}),
	});
};

// Sentence windows and their search with CLIP, and describe / ask / compare
// with a small vision model, when the relay offers them to this tab
// (lib/mcp/index-route.ts, lib/mcp/understand-route.ts).
const sourceIndexSegments: McpRelayHandler = async (rawArgs, onProgress) => {
	const { args, skipped } = splitResumedTabFiles(rawArgs);
	const files = Array.isArray(args.files) ? args.files : [];
	if (skipped.length && !files.length) return { ok: true, files: skipped };
	const { indexSegmentsInTab } = await import("./browser-segments");
	const out = await indexSegmentsInTab(args, onProgress);
	const result = out as { files?: unknown } | null;
	if (!skipped.length || !result || typeof result !== "object") return out;
	return { ...result, files: [...skipped, ...(Array.isArray(result.files) ? result.files : [])] };
};

// Who is talking, with the boxes' voice separator built for the browser and
// the index's face models (lib/mcp/index-route.ts offers it here).
const sourceIndexSpeakers: McpRelayHandler = async (rawArgs, onProgress, signal) => {
	const { args, skipped } = splitResumedTabFiles(rawArgs);
	const files = Array.isArray(args.files) ? args.files : [];
	// A file an earlier run saved is not run again; the finish leaves it as it is.
	const saved = skipped.map((f) => ({ ok: true, ...f }));
	if (saved.length && !files.length) return { ok: true, files: saved };
	const { speakersInTab } = await import("./browser-speakers/client");
	const out = await speakersInTab(args, onProgress, signal);
	if (!saved.length) return out;
	return { ...out, ok: true, files: [...saved, ...out.files] };
};

const sourceSearchVision: McpRelayHandler = async (args, onProgress) => {
	const { searchSegmentsInTab } = await import("./browser-segments");
	return searchSegmentsInTab(args, onProgress);
};

// Card meaning vectors (snowflake-arctic-embed-m-v2.0), when the relay asks this
// tab for them (lib/mcp/relay.ts embedCardsTabRoute). Only a person's own tab makes them.
const sourceEmbedCards: McpRelayHandler = async (args, onProgress, signal) => {
	const { embedCardsInTab } = await import("./browser-text-embed/cards");
	return embedCardsInTab(args, onProgress, signal);
};

// The signal is the job's cancel (mcp-relay-client.ts): the X on the row, or on
// the "On this computer" list, stops the model load, the frames and the answer.
const mediaUnderstand: McpRelayHandler = async (args, onProgress, signal) => {
	const { understandInTab } = await import("./browser-understand");
	return understandInTab(args, onProgress, signal);
};

// Scene captions for search with the same picture model, file by file
// (lib/source/vision/enqueue.ts queues them beside the vision index).
const sourceIndexMoments: McpRelayHandler = async (args, onProgress, signal) => {
	const { momentsIndexInTab } = await import("./browser-moments-index");
	return momentsIndexInTab(args, onProgress, signal);
};

// Layout QC and the face compare in the tab, or in the 9B editor's
// Chrome, when no box can run them (lib/fleet/editor-vision-fallback.ts).
const queueQcRender: McpRelayHandler = async (args, onProgress, signal) => {
	const { qcRenderInTab } = await import("./browser-qc");
	return qcRenderInTab(args, onProgress, signal);
};

const editorCompareMedia: McpRelayHandler = async (args, onProgress, signal) => {
	const { compareMediaInTab } = await import("./browser-compare");
	return compareMediaInTab(args, onProgress, signal);
};

export const defaultMcpRelayHandlers: Record<string, McpRelayHandler> = {
	rss_poll_feed: rssPollFeed,
	website_poll_source: websitePollSource,
	source_pull_url: sourcePullUrl,
	trend_poll: trendPoll,
	provider_browse: providerBrowse,
	source_transcribe: sourceTranscribe,
	project_transcribe: projectTranscribe,
	source_rechunk: sourceRechunk,
	clip_generate_ideas: clipGenerateIdeas,
	generate_social_meta: generateSocialMeta,
	ai_load_model: aiLoadModel,
	translate: translateInBrowser,
	source_index_vision: sourceIndexVision,
	source_index_segments: sourceIndexSegments,
	source_index_speakers: sourceIndexSpeakers,
	source_search_vision: sourceSearchVision,
	source_embed_cards: sourceEmbedCards,
	media_understand: mediaUnderstand,
	source_index_moments: sourceIndexMoments,
	queue_qc_render: queueQcRender,
	editor_compare_media: editorCompareMedia,
	template_author: templateAuthor,
	template_component_insert: templateComponentInsert,
	template_component_save: templateComponentSave,
	editor_set_motion: editorSetMotion,
	editor_set_look: editorSetLook,
	editor_graphics_contact_sheet: editorGraphicsContactSheet,
	template_render_image: templateRenderImage,
	template_render_video: templateRenderVideo,
	template_render_gif: templateRenderGif,
	template_render_audio: templateRenderAudio,
	editor_render_gif: editorRenderGif,
	editor_export_video: editorExportVideo,
	editor_export_audio: editorExportAudio,
	editor_list_export_sources: editorListExportSources,
	editor_prepare_export_sources: editorPrepareExportSources,
	editor_begin: editorBegin,
	editor_open: editorOpen,
	editor_import_pptx: async (args, onProgress) =>
		(await import("./mcp-pptx-import")).editorImportPptx(buildImageRenderContext(), args, onProgress),
	editor_state: editorState,
	editor_preview_merge_row: editorPreviewMergeRow,
	editor_get_clip: editorGetClip,
	editor_add_track: editorAddTrack,
	editor_add_media: editorAddMedia,
	editor_add_text: editorAddText,
	editor_add_svg: editorAddSvg,
	editor_add_lottie: editorAddLottie,
	editor_plugin_clip: editorPluginClip,
	editor_add_captions: editorAddCaptions,
	editor_captions_from_audio: editorCaptionsFromAudio,
	editor_set_props: editorSetProps,
	editor_edit_clip: editorEditClip,
	editor_edit_track: editorEditTrack,
	editor_set_text: editorSetText,
	editor_set_effects: editorSetEffects,
	editor_set_mask: editorSetMask,
	editor_set_crop: editorSetCrop,
	editor_set_audio: editorSetAudio,
	editor_add_sound: editorAddSound,
	editor_set_speed: editorSetSpeed,
	editor_auto_edit: editorAutoEdit,
	editor_track_motion: editorTrackMotion,
	editor_add_shape: editorAddShape,
	editor_add_scene3d: editorAddScene3d,
	editor_add_object3d: editorAddObject3d,
	set_build_tour: setBuildTour,
	editor_captions_io: editorCaptionsIo,
	editor_add_marker: editorAddMarker,
	editor_set_project: editorSetProject,
	editor_history: editorHistory,
	editor_ai_scene: editorAiScene,
	editor_ai_image: editorAiImage,
	editor_set_transition: editorSetTransition,
	editor_set_keyframes: editorSetKeyframes,
	editor_set_motion_path: editorSetMotionPath,
	editor_animate_text: editorAnimateText,
	editor_add_particle: editorAddParticle,
	editor_add_presenter: editorAddPresenter,
	editor_add_voiceover: editorAddVoiceover,
	editor_generate_image: editorGenerateImage,
	editor_compose_image: editorComposeImage,
	studio_set_room: studioSetRoom,
	studio_object_bake: studioObjectBake,
	studio_product_mesh: studioProductMesh,
	editor_animate_image: editorAnimateImage,
	editor_generate_portrait: editorGeneratePortrait,
	editor_generate_mesh: editorGenerateMesh,
	editor_generate_product_mesh: editorGenerateProductMesh,
	editor_animate_scene: editorAnimateScene,
	editor_interview: editorInterview,
	editor_open_saved_job: editorOpenSavedJob,
	editor_upscale_video: editorUpscaleVideo,
	editor_photo: editorPhoto,
	ai_preview_voice: aiPreviewVoice,
	ai_create_cloned_voice: aiCreateClonedVoice,
	editor_render_preview: editorRenderPreview,
	editor_save_template: editorSaveTemplate,
	// Relay-only (not in tools/list): a render saves its template's session first.
	editor_save_for_render: async (args) => (await import("./save-for-render")).saveHeldTemplateForRender(args),
	queue_render_frames: queueRenderFrames,
	pipeline_generate_ai_content: pipelineGenerateAiContent,
	avatar_expand_clip: avatarExpandClip,
	avatar_regenerate_segment: avatarRegenerateSegment,
	avatar_assemble_in_editor: avatarAssembleInEditor,
	product_lab_list_local_documents: productLabListLocalDocuments,
	product_lab_attach_local_document: productLabAttachLocalDocument,
};
