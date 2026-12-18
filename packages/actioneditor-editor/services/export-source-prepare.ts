/**
 * export-source-prepare.ts — run the persist-once source upscale the export
 * scan asked for.
 *
 * `findSourcesNeedingUpscale` decides *what*; this is *how*. For each need:
 *
 *   1. Cut the window the timeline actually uses out of the long parent
 *      (`extractClipWindowToBlob`, in SOURCE time so a speed change is not
 *      baked in) and upload it, because Real-ESRGAN runs on another machine
 *      and cannot read an IndexedDB blob.
 *   2. Queue `editor_upscale_video` through `/api/editor/upscale-source`,
 *      chunking anything over the worker's 45s cap and concatenating after.
 *   3. Import the result as a NEW library item stamped with `sourceLineage`
 *      and the worker's lasting URL (`originalUrl`). Point the clips at it.
 *      The hour-long parent stays in the library — extend-trim, transcripts
 *      and other clips all still need it. Without that URL a reload saves an
 *      empty src and asks the user to relink footage that is still here.
 *
 * Lineage is stamped before the job runs, so a failure still leaves a child
 * that knows where it came from rather than an orphan.
 *
 * Where it runs (pickSourceUpscaler): this computer's Local AI Upscale in the
 * desktop app first, then the person's own Hugging Face (the studio Space's
 * upscale, on their GPU minutes), then our GPU boxes. The first two take the
 * cut window as a file, with no upload to our servers on the way in, so a guest
 * can use them; the result is uploaded only for an account, whose saved
 * template needs a lasting URL.
 */

import {
	derivedMediaName,
	isAlreadyLargeRefusal,
	mediaRevision,
	planUpscaleChunks,
	upscaleChunkSeconds,
	type SourceUpscaleNeed,
	type SourceUpscaleScan,
} from "@actioneditor/core";
import type { MediaItem, Project, SourceLineage } from "@actioneditor/core";
import { getEditorHost } from "@/packages/editor-host";
import { v4 as uuidv4 } from "uuid";
import type { GpuMachineConfig } from "./gpu-machine";
import { saveMediaBlob } from "./media-storage";
import { adoptPolledJobId } from "@/lib/job/poll";

export interface PrepareProgress {
	/** 1-based index of the source being worked on. */
	readonly index: number;
	readonly total: number;
	/** Worker passes finished across the whole run, for a smooth bar. */
	readonly chunksDone: number;
	readonly totalChunks: number;
	readonly sourceName: string;
	readonly message: string;
}

export interface PreparedSource {
	readonly parentMediaId: string;
	readonly childMediaId: string;
	readonly name: string;
	readonly width: number;
	readonly height: number;
	readonly clipIds: readonly string[];
	readonly reused: boolean;
}

export interface SkippedSource {
	readonly parentMediaId: string;
	readonly name: string;
	readonly reason: string;
}

export interface PrepareResult {
	readonly ok: boolean;
	readonly prepared: PreparedSource[];
	readonly failed: SkippedSource[];
	/** Sources the worker found already too large to scale up; left as they are. */
	readonly skipped?: SkippedSource[];
}

/**
 * Where sharpening runs. "computer": the desktop app's Local AI on this computer.
 * "huggingface": the person's own Hugging Face (our studio Space, their GPU
 * minutes). "cloud": our GPU boxes (an account only).
 */
export type SourceUpscaler =
	| { readonly where: "computer" | "huggingface"; readonly config: GpuMachineConfig }
	| { readonly where: "cloud" };

export interface PrepareDeps {
	/** Upload a blob and return an http(s) URL the worker can fetch. Optional off our boxes for a guest. */
	uploadBlob?: (
		blob: Blob,
		filename: string,
		contentType: string,
	) => Promise<string>;
	/** Live project, read fresh before each step. */
	getProject: () => Project;
	addMediaItem: (item: MediaItem) => void;
	setMediaSourceLineage: (
		mediaId: string,
		lineage: SourceLineage | null,
	) => void;
	retargetClipMedia: (
		clipId: string,
		mediaId: string,
		inPoint: number,
		outPoint: number,
	) => boolean;
	onProgress?: (progress: PrepareProgress) => void;
	signal?: AbortSignal;
	/** Where to run it (pickSourceUpscaler); our GPU boxes when left out. */
	upscaler?: SourceUpscaler;
}

/** Job ids started by the current run, so cancel can reach the worker. */
const activeJobIds = new Set<string>();

/**
 * Where sharpening can run now, in the order the person is best served: this
 * computer (no upload, no wait for a box), their own Hugging Face, then our GPU
 * boxes. Null: nowhere, and the export scales the footage on this device.
 */
export async function pickSourceUpscaler(
	options: { passHuggingFace?: boolean } = {},
): Promise<SourceUpscaler | null> {
	const { localMachineFor } = await import("./gpu-machine");
	const local = await localMachineFor("upscale");
	if (local) return { where: "computer", config: local };
	if (!options.passHuggingFace) {
		try {
			const { HF_STUDIO_CONFIG, hfStudioReady, hfStudioTakes } = await import("./hf-studio-runner");
			if (hfStudioTakes("upscale") && (await hfStudioReady())) return { where: "huggingface", config: HF_STUDIO_CONFIG };
		} catch {
			// No Hugging Face here: go on to the boxes.
		}
	}
	return (await cloudUpscaleReady()) ? { where: "cloud" } : null;
}

/**
 * The person's Hugging Face sign-in is kept in this browser's key vault, and the
 * vault stayed locked: they closed the master password question, or nobody was
 * there to answer it (hf-studio-runner deviceToken, lib/compute/device.ts).
 */
export function isKeyVaultLockedReason(reason: string): boolean {
	return /^Unlock your key vault\b/.test(reason);
}

/** What the progress line says when sharpening is passed by because the vault stayed locked. */
export const KEY_VAULT_LOCKED_SKIP = "key vault locked — exported without sharpening";

/**
 * The person's Hugging Face Space has no GPU and refused a clip too long for its CPU
 * (UPSCALE_CPU_MAX_SECONDS in workers/zerogpu-studio/app.py; its API answers in English).
 */
export function isSpaceWithoutGpuReason(reason: string): boolean {
	return /\bThis Space has no GPU\b/.test(reason);
}

/** What the progress line says when sharpening is passed by because the Space has no GPU for a clip this long. */
export const SPACE_WITHOUT_GPU_SKIP = "your Hugging Face Space has no GPU for a clip this long — exported without sharpening";

/** Can sharpening run anywhere now (pickSourceUpscaler)? */
export async function isSourceUpscaleAvailable(): Promise<boolean> {
	return (await pickSourceUpscaler()) !== null;
}

/** Is a box with the Real-ESRGAN bundle up? Never asked for a guest, who has no account on our servers. */
async function cloudUpscaleReady(): Promise<boolean> {
	if (!getEditorHost().compute.cloud) return false;
	try {
		const res = await fetch("/api/editor/upscale-source", {
			credentials: "include",
		});
		if (!res.ok) return false;
		const json = (await res.json()) as { ready?: boolean };
		return json.ready === true;
	} catch {
		return false;
	}
}

class Cancelled extends Error {
	constructor() {
		super("Export source prepare cancelled");
		this.name = "Cancelled";
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Cancelled();
}

/**
 * Queue one worker upscale and wait for it.
 *
 * The 2-minute job heartbeat kills anything that goes quiet, so this polls at
 * the same cadence `useMcpJobProgress` does and surfaces the worker's own
 * message rather than inventing one.
 */
async function runUpscaleJob(
	url: string,
	scale: 2 | 4,
	kind: "video" | "image",
	signal: AbortSignal | undefined,
	onMessage: (message: string) => void,
): Promise<{ url: string; width: number; height: number }> {
	const res = await fetch("/api/editor/upscale-source", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ video: url, scale, kind }),
	});
	const json = (await res.json()) as Record<string, unknown>;
	if (!res.ok) {
		throw new Error(String(json.error ?? "Upscale request failed"));
	}

	if (json.status === "done" && typeof json.url === "string") {
		return {
			url: json.url,
			width: Number(json.width) || 0,
			height: Number(json.height) || 0,
		};
	}

	const jobId = typeof json.jobId === "string" ? json.jobId : "";
	if (!jobId) throw new Error("Upscale job did not start");
	activeJobIds.add(jobId);

	let pollId = jobId;
	try {
		for (;;) {
			throwIfAborted(signal);
			await new Promise((resolve) => setTimeout(resolve, 2500));
			throwIfAborted(signal);

			const poll = await fetch(`/api/mcp/jobs/${encodeURIComponent(pollId)}`, {
				credentials: "include",
			});
			if (!poll.ok) continue;
			const snap = (await poll.json()) as Record<string, unknown>;
			// The server may follow a retry and name the job it is reporting; track
			// it so cancelPreparedUpscales aborts the live job, not the dead attempt.
			const next = adoptPolledJobId(pollId, snap);
			if (next !== pollId) {
				activeJobIds.delete(pollId);
				activeJobIds.add(next);
				pollId = next;
			}
			if (typeof snap.message === "string" && snap.message) {
				onMessage(snap.message);
			}
			if (snap.failed === true) {
				throw new Error(String(snap.error ?? "Upscale failed on the worker"));
			}
			if (snap.done === true) {
				const out = typeof snap.url === "string" ? snap.url : "";
				if (!out) throw new Error("Upscale finished without a file");
				return {
					url: out,
					width: Number(snap.width) || 0,
					height: Number(snap.height) || 0,
				};
			}
		}
	} finally {
		activeJobIds.delete(pollId);
	}
}

/** Abort every worker upscale this module still has in flight. */
export async function cancelPreparedUpscales(): Promise<void> {
	const ids = [...activeJobIds];
	activeJobIds.clear();
	await Promise.allSettled(
		ids.map((jobId) =>
			fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}`, {
				method: "DELETE",
				credentials: "include",
			}),
		),
	);
}

/**
 * A fetchable URL for the parent's bytes at `timeSec`.
 *
 * Chunked sources (`parts`) only put part 1 on `originalUrl`, so a window at
 * minute forty of an hour has to resolve to the part that actually holds it —
 * the same rule `editor_add_media` follows.
 */
function resolveParentUrl(
	parent: MediaItem,
	timeSec: number,
): { url: string; partOffsetSec: number } | null {
	if (parent.parts?.length) {
		const part =
			parent.parts.find(
				(p) => timeSec >= p.startSec && timeSec < p.endSec && p.url,
			) ?? parent.parts.find((p) => p.url);
		if (part?.url) {
			return { url: part.url, partOffsetSec: part.startSec };
		}
	}
	if (parent.originalUrl) return { url: parent.originalUrl, partOffsetSec: 0 };
	return null;
}

async function concatBlobs(blobs: Blob[]): Promise<Blob> {
	if (blobs.length === 1) return blobs[0];
	const { getFFmpegFallback, setNativeMediaConverter } = await import(
		"@actioneditor/core/media/ffmpeg-fallback"
	);
	const { coreMediaConverter } = await import("@/lib/desktop/native-media");
	setNativeMediaConverter(coreMediaConverter());
	return getFFmpegFallback().concatenateSegments(blobs, "mp4");
}

async function fetchBlob(url: string): Promise<Blob> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Could not read upscaled file (${res.status})`);
	return res.blob();
}

/** Probe a blob for real pixels, so a child never lands with 0x0 metadata. */
async function probeDimensions(
	blob: Blob,
	kind: "video" | "image",
): Promise<{ width: number; height: number; duration: number }> {
	try {
		if (kind === "image") {
			const bitmap = await createImageBitmap(blob);
			const dims = {
				width: bitmap.width,
				height: bitmap.height,
				duration: 0,
			};
			bitmap.close();
			return dims;
		}
		const { videoBlobThumbnail } = await import("./browser-ai/mux-frames");
		const meta = await videoBlobThumbnail(blob);
		return {
			width: meta.width || 0,
			height: meta.height || 0,
			duration: meta.duration || 0,
		};
	} catch {
		return { width: 0, height: 0, duration: 0 };
	}
}

/** deps.uploadBlob, or a plain error naming what needed it. */
function uploader(deps: PrepareDeps): NonNullable<PrepareDeps["uploadBlob"]> {
	if (!deps.uploadBlob) throw new Error("This editor has no way to upload a file for the upscaler");
	return deps.uploadBlob;
}

/**
 * One piece through a machine's own upscale job (the desktop app's Local AI,
 * or the studio Space through the person's Hugging Face): the file goes in,
 * the sharper file comes back. Nothing passes through our servers on the way,
 * except the Hugging Face relay of a signed-in account, which holds the input
 * for the length of the job.
 */
async function upscaleOnMachine(
	config: GpuMachineConfig,
	blob: Blob,
	isImage: boolean,
	scale: number,
	signal: AbortSignal | undefined,
	onMessage: (message: string) => void,
): Promise<Blob> {
	const { runMachineJob } = await import("./gpu-machine");
	const type = blob.type || (isImage ? "image/png" : "video/mp4");
	const ext = isImage
		? type.includes("jpeg") ? "jpg" : type.includes("webp") ? "webp" : "png"
		: type.includes("webm") ? "webm" : type.includes("quicktime") ? "mov" : "mp4";
	const file = new File([blob], `upscale-source.${ext}`, { type });
	const { files } = await runMachineJob(config, "upscale", { image: file, scale: String(scale) }, {
		signal,
		onUpdate: (job) => {
			const pct = job.progress?.max ? Math.round((job.progress.value / job.progress.max) * 100) : null;
			const said = pct !== null ? `${pct}%` : job.label && job.label !== "Upscale" ? job.label.replace(/^Upscale: /, "") : "";
			if (said) onMessage(said);
		},
	});
	if (!files[0]) throw new Error("The upscale finished without a file");
	return files[0];
}

async function prepareOne(
	need: SourceUpscaleNeed,
	deps: PrepareDeps,
	report: (message: string, chunkDelta: number) => void,
): Promise<PreparedSource> {
	const project = deps.getProject();
	const parent = project.mediaLibrary.items.find(
		(m) => m.id === need.parentMediaId,
	);
	if (!parent) throw new Error(`${need.parentName} is no longer in the library`);

	// Someone already built this exact window — just re-point the clips.
	if (need.action === "retarget" && need.reuseMediaId) {
		const child = project.mediaLibrary.items.find(
			(m) => m.id === need.reuseMediaId,
		);
		if (child?.sourceLineage) {
			for (const clipId of need.clipIds) {
				const offset = need.windowStartSec - child.sourceLineage.windowStartSec;
				deps.retargetClipMedia(
					clipId,
					child.id,
					Math.max(0, offset),
					Math.max(0, offset + (need.windowEndSec - need.windowStartSec)),
				);
			}
			return {
				parentMediaId: parent.id,
				childMediaId: child.id,
				name: child.name,
				width: child.metadata.width,
				height: child.metadata.height,
				clipIds: need.clipIds,
				reused: true,
			};
		}
	}

	const isImage = need.mediaType === "image";
	const upscaler: SourceUpscaler = deps.upscaler ?? { where: "cloud" };
	const onMachine = upscaler.where !== "cloud";
	const account = getEditorHost().storage.account;
	const source = resolveParentUrl(parent, need.windowStartSec);
	if (!source && !parent.blob) {
		throw new Error(`${parent.name} has no file the upscaler can read`);
	}
	// A machine is handed the file: the copy kept in this browser first (a
	// guest's only copy, and no download), else the saved URL.
	const localUrl = onMachine && parent.blob ? URL.createObjectURL(parent.blob) : null;
	const readable = localUrl ? { url: localUrl, partOffsetSec: 0 } : source;

	// Lineage is stamped first so a failed job still leaves a traceable child.
	const lineage: SourceLineage = {
		parentMediaId: parent.id,
		windowStartSec: need.windowStartSec,
		windowEndSec: need.windowEndSec,
		parentWidth: need.parentWidth,
		parentHeight: need.parentHeight,
		parentRevision: need.parentRevision,
		...(need.transcript ? { transcript: need.transcript } : {}),
	};

	const upscaledPieces: Blob[] = [];
	const pieceUrls: string[] = [];
	const chunks =
		need.action === "materialize"
			? planUpscaleChunks(need.windowStartSec, need.windowEndSec, upscaleChunkSeconds(parent.metadata.frameRate))
			: [{ startSec: need.windowStartSec, endSec: need.windowEndSec }];

	try {
	for (let i = 0; i < chunks.length; i++) {
		throwIfAborted(deps.signal);
		const chunk = chunks[i];
		const label =
			chunks.length > 1
				? `${parent.name} — part ${i + 1}/${chunks.length}`
				: parent.name;

		if (upscaler.where !== "cloud") {
			let piece: Blob;
			if (need.action === "materialize" && readable) {
				report(`Trimming ${label}`, 0);
				const { extractClipWindowToBlob } = await import("@/lib/editor/automation");
				piece = await extractClipWindowToBlob(
					readable.url,
					chunk.startSec - readable.partOffsetSec,
					chunk.endSec - readable.partOffsetSec,
				);
			} else if (parent.blob) {
				piece = parent.blob;
			} else {
				piece = await fetchBlob((source as { url: string }).url);
			}
			throwIfAborted(deps.signal);
			const where = upscaler.where === "computer" ? "on this computer" : "on your Hugging Face";
			report(`Upscaling ${label} ${where}`, 0);
			upscaledPieces.push(
				await upscaleOnMachine(upscaler.config, piece, isImage, need.scale, deps.signal, (message) =>
					report(`${label} ${where} — ${message}`, 0),
				),
			);
			report(`Upscaled ${label}`, 1);
			continue;
		}

		let sourceUrl: string;
		if (need.action === "materialize" && source) {
			report(`Trimming ${label}`, 0);
			const { extractClipWindowToBlob } = await import(
				"@/lib/editor/automation"
			);
			// Part URLs address a slice of the logical source, so the cut has to
			// be measured from the start of the part, not of the whole file.
			const cut = await extractClipWindowToBlob(
				source.url,
				chunk.startSec - source.partOffsetSec,
				chunk.endSec - source.partOffsetSec,
			);
			throwIfAborted(deps.signal);
			report(`Uploading ${label}`, 0);
			// MP4 from the browser's encoder; WebM where the browser has none.
			const webm = cut.type === "video/webm";
			sourceUrl = await uploader(deps)(
				cut,
				`${parent.id}-${i}.${webm ? "webm" : "mp4"}`,
				webm ? "video/webm" : "video/mp4",
			);
		} else if (source) {
			sourceUrl = source.url;
		} else {
			report(`Uploading ${label}`, 0);
			sourceUrl = await uploader(deps)(
				parent.blob as Blob,
				`${parent.id}.${isImage ? "png" : "mp4"}`,
				isImage ? "image/png" : "video/mp4",
			);
		}

		throwIfAborted(deps.signal);
		report(`Upscaling ${label}`, 0);
		const job = await runUpscaleJob(
			sourceUrl,
			need.scale,
			isImage ? "image" : "video",
			deps.signal,
			(message) => report(`${label} — ${message}`, 0),
		);
		upscaledPieces.push(await fetchBlob(job.url));
		if (/^https?:\/\//i.test(job.url)) pieceUrls.push(job.url);
		report(`Upscaled ${label}`, 1);
	}
	} finally {
		if (localUrl) URL.revokeObjectURL(localUrl);
	}

	throwIfAborted(deps.signal);
	const blob =
		upscaledPieces.length > 1
			? await concatBlobs(upscaledPieces)
			: upscaledPieces[0];
	const probed = await probeDimensions(blob, isImage ? "image" : "video");

	const childId = uuidv4();
	// One worker pass already lives at a lasting URL. A concat does not — the
	// pieces are separate files — so upload the joined result before the clips
	// leave their parent. Swapping first and hoping the blob survives a reload
	// is what turns the timeline into "relink media".
	// A result made on a machine has no URL of ours yet: an account uploads it
	// like any library file. A guest keeps it in this browser (saveMediaBlob
	// below), as every guest file is kept.
	let originalUrl = "";
	if (upscaledPieces.length === 1 && pieceUrls.length === 1) {
		originalUrl = pieceUrls[0];
	} else if (account && (upscaledPieces.length > 1 || onMachine)) {
		report(`Saving ${parent.name}`, 0);
		originalUrl = await uploader(deps)(
			blob,
			`${childId}.${isImage ? "png" : "mp4"}`,
			isImage ? "image/png" : "video/mp4",
		);
	}
	if (account && !/^https?:\/\//i.test(originalUrl)) {
		throw new Error(
			`${parent.name} was upscaled, but the result has no lasting file URL, so the timeline was left on the original`,
		);
	}

	const name = derivedMediaName(
		parent.name,
		need.targetWidth,
		need.targetHeight,
		need.windowStartSec,
		need.windowEndSec,
	);
	const child: MediaItem = {
		id: childId,
		name,
		type: need.mediaType,
		fileHandle: null,
		blob,
		metadata: {
			duration: probed.duration || need.windowDurationSec,
			width: probed.width || need.parentWidth * need.scale,
			height: probed.height || need.parentHeight * need.scale,
			frameRate: parent.metadata.frameRate,
			codec: isImage ? "png" : "h264",
			sampleRate: parent.metadata.sampleRate,
			channels: parent.metadata.channels,
			fileSize: blob.size,
		},
		thumbnailUrl: null,
		waveformData: null,
		originalUrl,
		sourceLineage: {
			...lineage,
			upscaledTo: {
				width: probed.width || need.parentWidth * need.scale,
				height: probed.height || need.parentHeight * need.scale,
			},
		},
	};

	deps.addMediaItem(child);

	// The URL is what a reload fetches. The blob is what this tab plays, and
	// what a crash recovery can restore without downloading the file again.
	try {
		await saveMediaBlob(
			deps.getProject().id,
			childId,
			blob,
			child.metadata,
		);
	} catch (err) {
		console.warn(
			"[export-source-prepare] Could not store the upscaled file in this browser; the saved URL still reloads it:",
			err,
		);
	}

	// Only the clips that asked for this window move; the parent is untouched
	// and every other clip on it keeps working.
	for (const clipId of need.clipIds) {
		deps.retargetClipMedia(
			clipId,
			childId,
			0,
			child.metadata.duration || need.windowDurationSec,
		);
	}

	return {
		parentMediaId: parent.id,
		childMediaId: childId,
		name,
		width: child.metadata.width,
		height: child.metadata.height,
		clipIds: need.clipIds,
		reused: false,
	};
}

/**
 * Prepare every source the scan flagged.
 *
 * A failure stops the run by default rather than exporting a silent mix of 4K
 * and 720p footage. Children that did land are kept — they are a cache, and the
 * next attempt reuses them.
 */
export async function prepareExportSources(
	scan: SourceUpscaleScan,
	deps: PrepareDeps,
): Promise<PrepareResult> {
	const prepared: PreparedSource[] = [];
	const failed: SkippedSource[] = [];
	const skipped: SkippedSource[] = [];
	let chunksDone = 0;
	let upscaler = deps.upscaler;

	for (let i = 0; i < scan.needs.length; i++) {
		const need = scan.needs[i];
		const report = (message: string, chunkDelta: number) => {
			chunksDone += chunkDelta;
			deps.onProgress?.({
				index: i + 1,
				total: scan.needs.length,
				chunksDone,
				totalChunks: scan.totalChunks,
				sourceName: need.parentName,
				message,
			});
		};

		try {
			throwIfAborted(deps.signal);
			prepared.push(await prepareOne(need, upscaler ? { ...deps, upscaler } : deps, report));
		} catch (error) {
			if (error instanceof Cancelled || deps.signal?.aborted) {
				await cancelPreparedUpscales();
				return { ok: false, prepared, failed, skipped };
			}
			const reason = error instanceof Error ? error.message : "Upscale failed";
			if (isAlreadyLargeRefusal(reason)) {
				// The real file is bigger than the library said: already sharp enough.
				skipped.push({ parentMediaId: need.parentMediaId, name: need.parentName, reason });
				report("already large enough — kept as is", need.chunks);
				continue;
			}
			const locked = isKeyVaultLockedReason(reason);
			if (upscaler?.where === "huggingface" && (locked || isSpaceWithoutGpuReason(reason))) {
				// Their Hugging Face can't be reached with the vault locked, or their Space
				// has only a CPU and the clip is too long for it. That is no reason to lose
				// the export: the next place that can sharpen takes the rest (our boxes, for
				// an account whose editor can upload), and with none the export goes on and
				// the encode scales the footage, as it does when sharpening can run nowhere.
				const next = await pickSourceUpscaler({ passHuggingFace: true });
				if (next && (next.where !== "cloud" || deps.uploadBlob)) {
					upscaler = next;
					i--;
					continue;
				}
				for (const rest of scan.needs.slice(i)) {
					skipped.push({ parentMediaId: rest.parentMediaId, name: rest.parentName, reason });
				}
				report(locked ? KEY_VAULT_LOCKED_SKIP : SPACE_WITHOUT_GPU_SKIP, scan.needs.slice(i).reduce((sum, n) => sum + n.chunks, 0));
				return { ok: true, prepared, failed, skipped };
			}
			failed.push({ parentMediaId: need.parentMediaId, name: need.parentName, reason });
			return { ok: false, prepared, failed, skipped };
		}
	}

	return { ok: true, prepared, failed, skipped };
}

/**
 * Rebuild a wider window when a trim reaches past the child's slice.
 *
 * `trimClip` clamps to the current file, so without this a clip sitting on a
 * two-minute upscaled child can never be dragged back into the rest of the
 * hour. The caller detects the escape with `trimEscapesLineage`, computes the
 * parent window with `parentWindowForTrim`, and hands both here.
 */
export async function rematerializeForTrim(
	need: SourceUpscaleNeed,
	deps: PrepareDeps,
): Promise<PreparedSource> {
	return prepareOne(need, deps, (message) =>
		deps.onProgress?.({
			index: 1,
			total: 1,
			chunksDone: 0,
			totalChunks: need.chunks,
			sourceName: need.parentName,
			message,
		}),
	);
}

/** Convenience for callers that only have a project and a target size. */
export function describePrepare(scan: SourceUpscaleScan): string {
	if (scan.needs.length === 0) return "All footage already meets the export size.";
	const clips = scan.needs.reduce((sum, n) => sum + n.clipIds.length, 0);
	return `${scan.needs.length} source${scan.needs.length === 1 ? "" : "s"} (${clips} clip${clips === 1 ? "" : "s"}) will be upscaled once.`;
}

/** Re-export so callers need one import for the whole prepare flow. */
export { mediaRevision };
