/**
 * source-parts.ts — Logical multi-part source model.
 *
 * A large source video is split into overlapping stream-copy PARTS and the N
 * parts are treated as ONE logical source (see the external_transcripts_parts
 * migration and
 * lib/media/split.ts). Transcripts, clip ideas and liked clips all stay in
 * GLOBAL seconds (as if the source were one continuous file); only footage
 * fetch at generation time maps a global window back to the part that contains
 * it. This module is the pure glue for that mapping — no browser/DOM APIs — so
 * it can be used from the relay, generation, and MCP layers alike.
 */

export interface SourcePart {
	/** Provider file id of this chunk. */
	fileId: string;
	/** Playable URL of this chunk, when known (may be temporary). */
	url?: string;
	/** Global start offset of this part in the logical source (seconds). */
	startSec: number;
	/** Global end offset (seconds). */
	endSec: number;
	/** Overlap with the PREVIOUS part (seconds); 0 for the first part. */
	overlapSec: number;
	/** This part's own duration (seconds) = endSec - startSec. */
	durationSec: number;
	/**
	 * This part's size in bytes, as uploaded. Absent on manifests written before
	 * sizes were recorded — callers must treat it as unknown, not zero.
	 */
	bytes?: number;
}

export interface SourcePartsManifest {
	version: number;
	/** Global duration across all parts (seconds). */
	totalDurationSec: number;
	/**
	 * Summed size of every part (bytes) — the true size of the logical source,
	 * which no single provider file reports. Absent when the parts predate size
	 * recording. See totalManifestBytes.
	 */
	totalBytes?: number;
	parts: SourcePart[];
}

/** Bytes above which an uploaded source is split into parts. */
export const SPLIT_THRESHOLD_BYTES = 480 * 1024 * 1024; // 480 MB (< HighLevel's 500 MB cap)

/** Target size per part (kept comfortably under the provider cap). */
export const DEFAULT_PART_TARGET_BYTES = 400 * 1024 * 1024; // 400 MB

/**
 * Overlap between adjacent parts. MUST exceed the longest clip we might cut so
 * that any clip window is guaranteed to fall entirely inside a single part
 * (never straddling a seam). Clip max length is user-configurable (currently up
 * to 600s in the allowlist); 180s comfortably covers the common 90s default
 * while keeping overhead small on ~24-min parts. Callers may pass a larger
 * value derived from the pipeline's maxClipLength.
 */
export const DEFAULT_PART_OVERLAP_SEC = 180;

/**
 * Matches the `.part<N>of<M>.<ext>` suffix given to parts 2..N of a chunked
 * upload (see uploadLargeVideoInParts). Part 1 keeps the original name and
 * stands in for the whole logical source, so the suffixed files are hidden from
 * source listings. The capture group is the extension, which maps a part name
 * back to the logical name it belongs to.
 */
export const PART_SUFFIX_RE = /\.part\d+of\d+(\.[a-z0-9]+)$/i;

/** Enough of a `File` to decide how to split it. */
export interface SplittableFile {
	name: string;
	size: number;
	type?: string;
}

const VIDEO_EXT_RE = /\.(mp4|mov|mkv|webm|m4v|avi|wmv|mpg|mpeg|ts)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|flac|ogg|opus|aiff?|wma)$/i;

/**
 * Video vs audio, MIME first and the extension only as a fallback.
 *
 * The order matters for one container above all: `.webm` is a video extension,
 * but `MediaRecorder` writes an audio-only take as `audio/webm`. Reading the
 * extension first classified every microphone recording as video, which then cut
 * its parts into MP4 — a container Opus audio cannot be stream-copied into.
 *
 * A provider download URL often arrives with no content type at all, which is why
 * the extension is still consulted.
 */
export function isVideoFile(file: SplittableFile): boolean {
	const type = file.type ?? "";
	if (/^video\//i.test(type)) return true;
	if (/^audio\//i.test(type)) return false;
	return VIDEO_EXT_RE.test(file.name);
}

/** True for audio we can cut into parts without re-encoding the payload. */
export function isAudioFile(file: SplittableFile): boolean {
	const type = file.type ?? "";
	if (/^audio\//i.test(type)) return true;
	if (/^video\//i.test(type)) return false;
	return AUDIO_EXT_RE.test(file.name);
}

/**
 * Whether this upload has to be split.
 *
 * Audio counts, not as an edge case: 48 kHz stereo 24-bit WAV runs about 8.6 MB
 * per minute, so an hour of it clears the provider's cap, and the recorder
 * captures microphone and system audio directly. Anything we cannot cut on a
 * timeline (a document, an image) is uploaded whole whatever its size, since
 * splitting it would produce parts nothing can reassemble.
 */
export function shouldSplit(
	file: SplittableFile,
	threshold = SPLIT_THRESHOLD_BYTES,
): boolean {
	return file.size > threshold && (isVideoFile(file) || isAudioFile(file));
}

/**
 * The container each part is written into, and the type that describes it.
 *
 * Parts are produced with `-c copy`, so the container has to be one the source's
 * codec can legally live in. PCM out of a WAV cannot be copied into MP4, and
 * neither can FLAC or Opus — which is what the old hardcoded `part_N.mp4` output
 * name silently asked ffmpeg to do. Keeping the source's own container is what
 * makes the copy valid, so audio parts inherit it and only video normalizes.
 *
 * The splitter, the part filename, and the type reported to the provider all read
 * this, so the three cannot drift apart.
 */
export function partContainer(file: SplittableFile): {
	ext: string;
	contentType: string;
} {
	if (!isAudioFile(file)) return { ext: ".mp4", contentType: "video/mp4" };

	switch (fileExt(file.name)) {
		case ".wav":
			return { ext: ".wav", contentType: "audio/wav" };
		case ".mp3":
			return { ext: ".mp3", contentType: "audio/mpeg" };
		case ".flac":
			return { ext: ".flac", contentType: "audio/flac" };
		case ".ogg":
		case ".opus":
			return { ext: ".ogg", contentType: "audio/ogg" };
		case ".webm":
			return { ext: ".webm", contentType: "audio/webm" };
		case ".aiff":
		case ".aif":
			return { ext: ".aiff", contentType: "audio/aiff" };
		default:
			// AAC and ALAC both live in M4A, and it is also the best guess for a
			// provider download that named no extension and no type.
			return { ext: ".m4a", contentType: "audio/mp4" };
	}
}

/** Lowercased extension including the dot, or "" when the name has none. */
function fileExt(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/**
 * The provider-side name for one part.
 *
 * Part 1 keeps the original filename because it *is* the logical source the user
 * sees and selects; parts 2..N take the `.partNofM` suffix that
 * {@link PART_SUFFIX_RE} hides from listings and {@link foldChunkParts} adds back
 * into the reported size.
 */
export function partFilename(
	file: SplittableFile,
	index: number,
	total: number,
): string {
	if (index === 0) return file.name;
	const ext = fileExt(file.name);
	const base = ext ? file.name.slice(0, -ext.length) : file.name;
	// The source's own extension, not the part container's: `foldChunkParts` maps a
	// part back to its logical source by swapping the suffix for the captured
	// extension, so a `.mov` source whose parts were named `.mp4` would fold into a
	// logical name that no listing contains.
	return `${base}.part${index + 1}of${total}${ext || partContainer(file).ext}`;
}

/** Minimal shape of a file in a provider listing. */
export interface ListedFile {
	type?: string;
	name: string;
	size?: number;
}

/**
 * Fold a chunked upload's hidden parts into the row that represents it.
 *
 * A split upload lands as N provider files: part 1 under the original name and
 * parts 2..N suffixed `.partNofM`. Listing part 1 alone means the size the
 * provider reports for it covers only a fraction of what the user uploaded (an
 * 800 MB source reads as ~270 MB), so add the hidden parts' bytes back to get
 * the true total.
 */
export function foldChunkParts<T extends ListedFile>(items: T[]): T[] {
	const isPart = (it: T) =>
		it.type !== "folder" && PART_SUFFIX_RE.test(it.name);

	const partBytes = new Map<string, number>();
	for (const it of items) {
		if (!isPart(it)) continue;
		const logicalName = it.name.replace(PART_SUFFIX_RE, "$1");
		partBytes.set(
			logicalName,
			(partBytes.get(logicalName) ?? 0) + (it.size ?? 0),
		);
	}
	if (partBytes.size === 0) return items;

	return items
		.filter((it) => !isPart(it))
		.map((it) => {
			const extra = partBytes.get(it.name);
			return extra ? { ...it, size: (it.size ?? 0) + extra } : it;
		});
}

/**
 * Folders above files. Order inside each group stays as the caller had it, so a
 * vision cluster of similar clips is unchanged and a folder created yesterday
 * still sits with the other folders — just not under a page of files.
 */
export function foldersBeforeFiles<T extends { type?: string }>(items: T[]): T[] {
	let folderCount = 0;
	for (const item of items) {
		if (item.type === "folder") folderCount++;
	}
	if (folderCount === 0 || folderCount === items.length) return items;
	const folders: T[] = [];
	const files: T[] = [];
	for (const item of items) {
		if (item.type === "folder") folders.push(item);
		else files.push(item);
	}
	return [...folders, ...files];
}

/**
 * Type guard: is this a real logical multi-part manifest (2+ parts)?
 * A single-part manifest is treated as a plain source (no mapping needed).
 */
export function isMultiPart(
	m: SourcePartsManifest | null | undefined,
): m is SourcePartsManifest {
	return !!m && Array.isArray(m.parts) && m.parts.length > 1;
}

/** Parse a loosely-typed parts_json blob into a manifest (or null). */
export function parseManifest(raw: unknown): SourcePartsManifest | null {
	if (!raw || typeof raw !== "object") return null;
	const obj = raw as Record<string, unknown>;
	const partsRaw = obj.parts;
	if (!Array.isArray(partsRaw) || partsRaw.length === 0) return null;
	const parts: SourcePart[] = [];
	for (const p of partsRaw) {
		if (!p || typeof p !== "object") continue;
		const rp = p as Record<string, unknown>;
		const startSec = Number(rp.startSec);
		const endSec = Number(rp.endSec);
		if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;
		const bytes = Number(rp.bytes);
		parts.push({
			fileId: String(rp.fileId ?? ""),
			url: typeof rp.url === "string" ? rp.url : undefined,
			startSec,
			endSec,
			overlapSec: Number(rp.overlapSec) || 0,
			durationSec: Number(rp.durationSec) || Math.max(0, endSec - startSec),
			bytes: Number.isFinite(bytes) && bytes > 0 ? bytes : undefined,
		});
	}
	if (parts.length === 0) return null;
	const totalDurationSec =
		Number(obj.totalDurationSec) ||
		parts.reduce((max, p) => Math.max(max, p.endSec), 0);
	const storedTotalBytes = Number(obj.totalBytes);
	return {
		version: Number(obj.version) || 1,
		totalDurationSec,
		totalBytes:
			Number.isFinite(storedTotalBytes) && storedTotalBytes > 0
				? storedTotalBytes
				: totalManifestBytes(parts),
		parts,
	};
}

/**
 * Sum the parts' recorded sizes, or undefined when any part's size is unknown.
 *
 * A partial sum would silently understate the source — the exact failure the
 * stored sizes exist to prevent — so an incomplete manifest reports nothing and
 * lets the caller fall back (see foldChunkParts).
 */
export function totalManifestBytes(parts: SourcePart[]): number | undefined {
	if (parts.length === 0) return undefined;
	let total = 0;
	for (const p of parts) {
		if (!p.bytes) return undefined;
		total += p.bytes;
	}
	return total;
}

export interface ResolvedWindow {
	/** The part that best contains the requested global window. */
	part: SourcePart;
	/** Local start within the part (seconds). */
	localStartSec: number;
	/** Local end within the part (seconds). */
	localEndSec: number;
	/** True when the window had to be clamped (it straddled a seam). */
	clamped: boolean;
}

/**
 * Map a GLOBAL [startSec, endSec] window onto the single part that contains it.
 *
 * Prefers a part that fully contains the window. If none does (the window
 * straddles a seam despite overlap), falls back to the part covering the most
 * of the window and clamps the window to that part's bounds (marking clamped).
 * Returns null only when there are no parts at all.
 */
export function resolveWindowToPart(
	parts: SourcePart[],
	startSec: number,
	endSec: number,
): ResolvedWindow | null {
	if (!parts || parts.length === 0) return null;
	const s = Math.min(startSec, endSec);
	const e = Math.max(startSec, endSec);

	// 1. Fully-containing part (prefer the one whose start is closest to s, so
	//    the local seek is shallowest).
	let best: SourcePart | null = null;
	for (const p of parts) {
		if (p.startSec <= s + 0.001 && p.endSec >= e - 0.001) {
			if (!best || p.startSec > best.startSec) best = p;
		}
	}
	if (best) {
		return {
			part: best,
			localStartSec: Math.max(0, s - best.startSec),
			localEndSec: Math.max(0, e - best.startSec),
			clamped: false,
		};
	}

	// 2. No single part contains it — pick the part with the most overlap.
	let bestCover: SourcePart | null = null;
	let bestOverlap = -1;
	for (const p of parts) {
		const cover = Math.max(0, Math.min(e, p.endSec) - Math.max(s, p.startSec));
		if (cover > bestOverlap) {
			bestOverlap = cover;
			bestCover = p;
		}
	}
	if (!bestCover) bestCover = parts[0];
	const localStart = Math.max(0, s - bestCover.startSec);
	const localEnd = Math.min(bestCover.durationSec, e - bestCover.startSec);
	return {
		part: bestCover,
		localStartSec: localStart,
		localEndSec: Math.max(localStart, localEnd),
		clamped: true,
	};
}

/** Word-level timing in GLOBAL seconds — same shape as TranscriptWord. */
export interface TimedWord {
	text: string;
	start: number;
	end: number;
}

/** Logical listing name — strips `.partNofM` so part 2 maps back to part 1. */
export function logicalSourceName(name: string): string {
	return name.replace(PART_SUFFIX_RE, "$1");
}

/** Parts we can actually play (a file id or a URL). Hides empty 3/3 slots. */
export function playableParts(parts: SourcePart[]): SourcePart[] {
	return parts.filter((p) => Boolean(p.fileId?.trim() || p.url?.trim()));
}

/**
 * Which part a preview file belongs to: matching `fileId`, then `.partNofM`
 * in the name, then part 1 (the logical source).
 */
export function findPartForFile(
	parts: SourcePart[],
	file: { fileId?: string; name?: string },
): SourcePart | undefined {
	if (!parts.length) return undefined;
	const id = file.fileId?.trim();
	if (id) {
		const byId = parts.find((p) => p.fileId && p.fileId === id);
		if (byId) return byId;
	}
	const m = file.name?.match(/\.part(\d+)of\d+/i);
	if (m) return parts[Number(m[1]) - 1];
	return parts[0];
}

/**
 * Which stored transcript row owns this file: its own done row, or a
 * sibling/parent whose `parts_json` lists this file id.
 */
export function resolveTranscriptOwnerId(
	file: { fileId?: string; name: string },
	items: Record<string, { transcript_status?: string; parts_json?: unknown }>,
	siblings: Array<{ fileId?: string; name: string }> = [],
): string | null {
	const fileId = file.fileId?.trim();
	if (fileId && items[fileId]?.transcript_status === "done") return fileId;
	if (fileId) {
		for (const [id, row] of Object.entries(items)) {
			const manifest = parseManifest(row.parts_json);
			if (manifest?.parts.some((p) => p.fileId && p.fileId === fileId)) {
				return id;
			}
		}
	}
	const logical = logicalSourceName(file.name);
	const parent = [file, ...siblings].find(
		(s) => s.name === logical && s.fileId && items[s.fileId],
	);
	if (parent?.fileId) return parent.fileId;
	return fileId || null;
}

/** Words whose start falls in `[part.startSec, part.endSec)`. */
export function wordsForPart<T extends TimedWord>(
	words: T[],
	part: Pick<SourcePart, "startSec" | "endSec">,
): T[] {
	return words.filter((w) => w.start >= part.startSec && w.start < part.endSec);
}

/**
 * Replace every word whose start is in `[startSec, endSec)` with `slice`.
 * Last splice of an overlapping window wins (adjacent parts share ~180s).
 */
export function replaceWordsInRange<T extends TimedWord>(
	all: T[],
	startSec: number,
	endSec: number,
	slice: T[],
): T[] {
	const lo = Math.min(startSec, endSec);
	const hi = Math.max(startSec, endSec);
	const kept = all.filter((w) => w.start < lo || w.start >= hi);
	const insertAt = kept.findIndex((w) => w.start >= hi);
	if (insertAt < 0) return [...kept, ...slice];
	return [...kept.slice(0, insertAt), ...slice, ...kept.slice(insertAt)];
}

/**
 * Index of the word being spoken at `globalSec`.
 * Prefers a word that contains the time; otherwise the last word that has
 * already started (so a gap after a word still highlights it).
 */
export function activeWordIndex(
	words: TimedWord[],
	globalSec: number,
): number {
	if (words.length === 0 || !Number.isFinite(globalSec)) return -1;
	let lo = 0;
	let hi = words.length - 1;
	let started = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const w = words[mid];
		if (w.start <= globalSec) {
			started = mid;
			if (globalSec < w.end) return mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	if (started >= 0) {
		const w = words[started];
		if (globalSec < w.end) return started;
		return started;
	}
	return -1;
}

/** Local player time → global source seconds. */
export function localToGlobal(
	part: Pick<SourcePart, "startSec">,
	localSec: number,
): number {
	return part.startSec + localSec;
}

/** Global source seconds → local player time (clamped at 0). */
export function globalToLocal(
	part: Pick<SourcePart, "startSec">,
	globalSec: number,
): number {
	return Math.max(0, globalSec - part.startSec);
}
