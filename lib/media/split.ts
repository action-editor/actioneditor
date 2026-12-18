/**
 * media-split.ts — Browser-side splitting of oversized source videos into
 * overlapping stream-copy PARTS, entirely in the browser and without ever
 * holding the whole source in memory.
 *
 * Two entry points:
 *   • splitFileIntoParts(file, ...)  — for NEW uploads (we have the local File).
 *   • splitUrlIntoParts(url, ...)    — for EXISTING remote sources; the file is
 *     streamed to OPFS (disk-backed origin private file system) first, then the
 *     OPFS File is split. This keeps peak memory at ~one part even for a 2 GB
 *     remote source.
 *
 * The heavy lifting (WORKERFS mount + `-c copy` cuts) lives in
 * public/shared/ffmpeg-local.js (window.FFmpegLocal.splitByStreamCopy). This
 * module is the typed wrapper + OPFS plumbing.
 */

import {
	checkHeadroom,
	formatBytes,
	isQuotaExceeded,
	parseLeadingTimestamp,
	readDiskHeadroom,
	sweepStaleOpfsFiles,
} from "@actioneditor/core";
import {
	DEFAULT_PART_OVERLAP_SEC,
	DEFAULT_PART_TARGET_BYTES,
	partContainer,
	type SourcePart,
} from "@/lib/bulk-generate/source-parts";
import { ensureFFmpegLoaded } from "@/lib/editor/service-bridge";

export interface SplitPartMeta {
	index: number;
	startSec: number;
	endSec: number;
	overlapSec: number;
	durationSec: number;
	bytes: number;
	/** Populated by onPart's return (after upload) so it lands in the manifest. */
	fileId?: string;
	url?: string;
}

/**
 * Result of onPart: the caller uploads the part and returns its provider file
 * id / URL, which get folded into the manifest.
 */
export interface UploadedPartRef {
	fileId?: string;
	url?: string;
}

export interface SplitOptions {
	targetBytes?: number;
	overlapSec?: number;
	onProgress?: (msg: string) => void;
	/**
	 * Size of the source, when the caller already knows it. Used for the disk
	 * preflight on the URL path, where a `HEAD` may be refused or omit
	 * `content-length`.
	 */
	sourceBytes?: number;
	/**
	 * Container for the parts, as `.mp4` / `.wav` / `.ogg`. ffmpeg selects a muxer
	 * from the output extension, and `-c copy` fails when the codec has no place in
	 * it, so an audio source has to keep its own container rather than take the MP4
	 * default. Derived by `partContainer` — pass both fields from the same call.
	 */
	outputExt?: string;
	outputContentType?: string;
	/**
	 * Called once per finished part (awaited). Upload the blob here and return
	 * its fileId/url. Peak memory stays ~one part because the next part isn't
	 * produced until this resolves and the blob is released.
	 */
	onPart: (
		blob: Blob,
		meta: SplitPartMeta,
		index: number,
		total: number,
	) => Promise<UploadedPartRef | void> | UploadedPartRef | void;
}

export interface SplitResult {
	parts: SplitPartMeta[];
	totalDurationSec: number;
}

interface FFmpegLocalSplit {
	splitByStreamCopy: (
		file: File,
		opts: {
			targetBytes?: number;
			overlapSec?: number;
			outputExt?: string;
			outputContentType?: string;
			onProgress?: (msg: string) => void;
			onPart?: (
				blob: Blob,
				meta: SplitPartMeta,
				index: number,
				total: number,
			) => Promise<UploadedPartRef | void> | UploadedPartRef | void;
		},
	) => Promise<{
		ok: boolean;
		parts?: SplitPartMeta[];
		totalDurationSec?: number;
		error?: string;
	}>;
}

function getFFmpegLocal(): FFmpegLocalSplit {
	const w = window as unknown as { FFmpegLocal?: FFmpegLocalSplit };
	if (!w.FFmpegLocal?.splitByStreamCopy) {
		throw new Error("FFmpeg split not available (ffmpeg-local.js not loaded)");
	}
	return w.FFmpegLocal;
}

/**
 * Split a local File into overlapping stream-copy parts.
 *
 * No disk preflight here, deliberately: the source is already a file on the
 * user's own disk, mounted zero-copy through WORKERFS, and each output part is
 * produced in ffmpeg's in-memory filesystem and released once the caller uploads
 * it. Nothing is staged against the origin's storage quota, so
 * `navigator.storage.estimate()` has nothing to say about whether this will fit.
 * The staged path — {@link splitUrlIntoParts} — is the one that needs the check.
 */
export async function splitFileIntoParts(
	file: File,
	opts: SplitOptions,
): Promise<SplitResult> {
	await ensureFFmpegLoaded();
	const ff = getFFmpegLocal();
	const container = partContainer(file);
	const res = await ff.splitByStreamCopy(file, {
		targetBytes: opts.targetBytes ?? DEFAULT_PART_TARGET_BYTES,
		overlapSec: opts.overlapSec ?? DEFAULT_PART_OVERLAP_SEC,
		outputExt: opts.outputExt ?? container.ext,
		outputContentType: opts.outputContentType ?? container.contentType,
		onProgress: opts.onProgress,
		onPart: opts.onPart,
	});
	if (!res.ok || !res.parts) {
		throw new Error(res.error || "Split failed");
	}
	return {
		parts: res.parts,
		totalDurationSec: res.totalDurationSec ?? 0,
	};
}

// ─── OPFS streaming for existing remote sources ──────────────────────────────

function opfsSupported(): boolean {
	return (
		typeof navigator !== "undefined" &&
		!!navigator.storage &&
		typeof navigator.storage.getDirectory === "function"
	);
}

/** Prefix for the staged copies this module creates, so a sweep can find them. */
const OPFS_STAGE_PREFIX = "rechunk_";

/**
 * How long a staged file may sit before a sweep treats it as abandoned. Long
 * enough that a genuinely slow split in another tab is never harmed.
 */
export const STALE_STAGE_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * Delete staged copies left behind by runs that never finished, and report the
 * bytes reclaimed.
 *
 * The `finally` cleanup in {@link splitUrlIntoParts} covers a split that throws,
 * but not the more likely ending: the tab is closed, reloaded, or killed
 * mid-download. Sweeping before measuring headroom means an earlier crash cannot
 * be the reason the next attempt is refused.
 */
export async function sweepStaleStagedFiles(
	maxAgeMs = STALE_STAGE_AGE_MS,
): Promise<{ removed: number; bytesFreed: number }> {
	return sweepStaleOpfsFiles(
		{
			prefix: OPFS_STAGE_PREFIX,
			parseStartedAt: (name) => parseLeadingTimestamp(name, OPFS_STAGE_PREFIX),
		},
		maxAgeMs,
	);
}

/**
 * The size of a remote source, or null when the server will not say.
 *
 * Only used to decide whether to attempt the split at all, so an unknown size
 * means "proceed and rely on the mid-write error path" rather than "refuse".
 */
async function probeRemoteSize(url: string): Promise<number | null> {
	try {
		const res = await fetch(url, { method: "HEAD" });
		if (!res.ok) return null;
		const length = Number(res.headers.get("content-length"));
		return Number.isFinite(length) && length > 0 ? length : null;
	} catch {
		return null;
	}
}

/**
 * Refuse a staged split that cannot fit, before writing anything.
 *
 * Staging needs room for the whole source plus, briefly, one output part, since
 * ffmpeg writes each part before the caller uploads and releases it.
 */
async function assertRoomToStage(
	sourceBytes: number,
	partBytes: number,
	onProgress?: (msg: string) => void,
): Promise<void> {
	const swept = await sweepStaleStagedFiles();
	if (swept.removed > 0) {
		onProgress?.(
			`Reclaimed ${(swept.bytesFreed / 1e9).toFixed(1)} GB from ${swept.removed} interrupted re-chunk(s)`,
		);
	}
	if (sourceBytes <= 0) return;
	const check = checkHeadroom({
		requiredBytes: sourceBytes + partBytes,
		headroom: await readDiskHeadroom(),
		operation: "re-chunk this source",
	});
	if (!check.ok) throw new Error(check.message);
}

/**
 * Stream a remote URL into an OPFS file (on disk, not memory) and return a File
 * handle plus a cleanup fn. Used so we can WORKERFS-mount and split an existing
 * multi-GB source without ever buffering it in the JS heap.
 */
export async function streamUrlToOpfsFile(
	url: string,
	filename: string,
	onProgress?: (loaded: number, total: number | null) => void,
): Promise<{ file: File; cleanup: () => Promise<void> }> {
	if (!opfsSupported()) {
		throw new Error(
			"This browser can't re-chunk existing files (no OPFS). Re-upload the source to split it.",
		);
	}
	const root = await navigator.storage.getDirectory();
	// Unique name so concurrent re-chunks don't collide. The leading timestamp is
	// what sweepStaleStagedFiles reads to age an abandoned file.
	const safeName = `${OPFS_STAGE_PREFIX}${Date.now()}_${filename.replace(/[^\w.-]+/g, "_")}`;
	const handle = await root.getFileHandle(safeName, { create: true });
	let writable: FileSystemWritableFileStream;
	try {
		writable = await handle.createWritable();
	} catch (err) {
		// The entry exists the moment getFileHandle succeeds, so a failure here
		// would otherwise leave an empty file behind forever.
		await root.removeEntry(safeName).catch(() => {});
		throw err;
	}

	const resp = await fetch(url);
	if (!resp.ok || !resp.body) {
		try {
			await writable.close();
		} catch {
			/* ignore */
		}
		await root.removeEntry(safeName).catch(() => {});
		throw new Error(`Failed to fetch source for re-chunk: ${resp.status}`);
	}
	const total = Number(resp.headers.get("content-length")) || null;
	const reader = resp.body.getReader();
	let loaded = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			await writable.write(value);
			loaded += value.byteLength;
			onProgress?.(loaded, total);
		}
		await writable.close();
	} catch (err) {
		try {
			await writable.abort?.();
		} catch {
			/* ignore */
		}
		// Cleanup happens before the throw, so the failure cannot leave a partial
		// multi-gigabyte file pinning the quota that the retry will need.
		await root.removeEntry(safeName).catch(() => {});
		if (isQuotaExceeded(err)) {
			const headroom = await readDiskHeadroom();
			throw new Error(
				`Ran out of browser storage after writing ${formatBytes(loaded)} of this source` +
					(total ? ` (of ${formatBytes(total)})` : "") +
					`. ${formatBytes(headroom.available)} is free. The partial copy has been removed — ` +
					`free up disk space, or remove unused projects and media from this editor, and try again.`,
			);
		}
		throw err;
	}

	const file = await handle.getFile();
	const cleanup = async () => {
		await root.removeEntry(safeName).catch(() => {});
	};
	return { file, cleanup };
}

/**
 * Re-chunk an EXISTING remote source URL into overlapping parts, browser-side.
 * Streams the source to OPFS first (disk), then splits from there.
 */
export async function splitUrlIntoParts(
	url: string,
	filename: string,
	opts: SplitOptions,
): Promise<SplitResult> {
	const targetBytes = opts.targetBytes ?? DEFAULT_PART_TARGET_BYTES;
	// Checked before the first byte is written: a 5 GB source that cannot fit used
	// to fail somewhere in the middle, with a raw browser error and a partial file
	// left on disk.
	await assertRoomToStage(
		opts.sourceBytes ?? (await probeRemoteSize(url)) ?? 0,
		targetBytes,
		opts.onProgress,
	);

	opts.onProgress?.("Downloading source to disk…");
	const { file, cleanup } = await streamUrlToOpfsFile(
		url,
		filename,
		(loaded, total) => {
			if (total) {
				const pct = Math.round((loaded / total) * 100);
				opts.onProgress?.(`Downloading source to disk… ${pct}%`);
			} else {
				opts.onProgress?.(
					`Downloading source to disk… ${(loaded / 1e6).toFixed(0)} MB`,
				);
			}
		},
	);
	try {
		return await splitFileIntoParts(file, opts);
	} finally {
		await cleanup();
	}
}

/** Build a SourcePart[] manifest from finished split metas (with upload refs). */
export function metasToManifestParts(metas: SplitPartMeta[]): SourcePart[] {
	return metas.map((m) => ({
		fileId: m.fileId ?? "",
		url: m.url,
		startSec: m.startSec,
		endSec: m.endSec,
		overlapSec: m.overlapSec,
		durationSec: m.durationSec,
		bytes: m.bytes,
	}));
}
