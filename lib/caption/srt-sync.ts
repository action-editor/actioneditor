/**
 * caption-srt-sync.ts — Server-side save-time caption SRT processing.
 *
 * ShotStack `rich-caption` assets require a `src` pointing to a subtitle file.
 * On template save we:
 *   1. Find caption assets (`caption` / `rich-caption`) and their word timings
 *      (from the inert `__CFS_CAPTION_*` merge metadata, or legacy inline words).
 *   2. Generate a per-word SRT and upload it to HighLevel (de-duped by word hash).
 *   3. Set the asset `src` to the permanent SRT URL, migrate the asset type to
 *      `rich-caption`, and record the URL in a `CAPTION_SRT_<n>` merge fallback.
 *   4. Return `caption_srt_assets` rows for the DB column.
 *
 * The pass is idempotent: unchanged captions (matching `srtHash`) reuse the
 * stored URL and skip the upload, so re-saves don't spam HighLevel.
 */

import {
	hashCaptionWords,
	hashString,
	readCaptionMeta,
	textToSrtSingleCue,
	wordsToSrtPerWord,
	writeCaptionMeta,
	writeCaptionSrtFallback,
	type CaptionWord,
} from "@/lib/caption/srt";
import { uploadCaptionSrtForUser } from "@/lib/caption/srt-storage";

export interface CaptionSrtAsset {
	trackIndex: number;
	clipIndex: number;
	srtUrl: string;
	ghlMediaId: string | null;
	storageType: string;
	wordHash: string;
}

interface ProcessResult {
	edit: Record<string, unknown>;
	captionAssets: CaptionSrtAsset[];
	/** Whether `edit` was modified (a new SRT was uploaded / src changed). */
	changed: boolean;
}

interface AssetLike {
	type?: string;
	src?: string;
	text?: string;
	words?: unknown;
	[key: string]: unknown;
}

interface ClipLike {
	asset?: AssetLike;
	length?: number | string;
	[key: string]: unknown;
}

function resolveLength(val: unknown): number {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const n = Number(val);
		if (Number.isFinite(n)) return n;
	}
	return 5;
}

/**
 * Generate + upload SRTs for every caption in `edit`, rewriting caption assets
 * to `rich-caption` with a HighLevel `src`. Mutates a shallow-safe copy of the
 * tracks; callers should persist the returned `edit`.
 */
export async function processTemplateCaptionsForSave(
	edit: Record<string, unknown>,
	options: {
		internalUserId: string;
		/**
		 * False: no new SRT is hosted, and a caption that needs one keeps its shape until a later
		 * save. For a save made by a HighLevel workflow machine's page, whose files never go to the
		 * account's My Files (lib/auth/workflow-machine-session.ts).
		 */
		hostNew?: boolean;
	},
): Promise<ProcessResult> {
	const { internalUserId } = options;
	const result: ProcessResult = { edit, captionAssets: [], changed: false };

	const timeline = edit?.timeline as { tracks?: unknown } | undefined;
	const tracks = timeline && Array.isArray(timeline.tracks) ? (timeline.tracks as Array<{ clips?: unknown }>) : [];
	if (tracks.length === 0) return result;

	let srtIndex = 0;

	for (let ti = 0; ti < tracks.length; ti++) {
		const clips = Array.isArray(tracks[ti]?.clips) ? (tracks[ti].clips as ClipLike[]) : [];
		for (let ci = 0; ci < clips.length; ci++) {
			const clip = clips[ci];
			const asset = clip?.asset;
			const type = typeof asset?.type === "string" ? asset.type.toLowerCase() : "";
			if (!asset || (type !== "caption" && type !== "rich-caption")) continue;

			// Resolve word timings: merge metadata first, then legacy inline words.
			const meta = readCaptionMeta(edit, ti, ci);
			let words: CaptionWord[] = [];
			if (Array.isArray(meta?.words) && meta!.words!.length > 0) {
				words = meta!.words as CaptionWord[];
			} else if (Array.isArray(asset.words) && (asset.words as unknown[]).length > 0) {
				words = asset.words as CaptionWord[];
			}

			const text = typeof asset.text === "string" ? asset.text : "";
			const clipLen = resolveLength(clip.length);

			// Build SRT content (per-word when available, else a single cue).
			const srt = words.length > 0 ? wordsToSrtPerWord(words) : textToSrtSingleCue(text, clipLen);
			if (!srt) continue; // nothing to caption

			const wordHash = words.length > 0 ? hashCaptionWords(words) : hashString(`${text}|${Math.round(clipLen * 1000)}`);

			// De-dupe: unchanged caption already has an uploaded SRT.
			const currentSrc = typeof asset.src === "string" ? asset.src : "";
			if (meta?.srtHash === wordHash && meta?.srtUrl) {
				if (currentSrc !== meta.srtUrl) {
					asset.src = meta.srtUrl;
					result.changed = true;
				}
				asset.type = "rich-caption";
				delete asset.words;
				srtIndex += 1;
				result.captionAssets.push({
					trackIndex: ti,
					clipIndex: ci,
					srtUrl: meta.srtUrl,
					ghlMediaId: null,
					storageType: "reused",
					wordHash,
				});
				continue;
			}

			if (options.hostNew === false) continue;

			// Host a fresh SRT in the person's My Files (HighLevel .txt, else their own folder).
			try {
				const upload = await uploadCaptionSrtForUser({ internalUserId, srt, hash: wordHash });

				asset.type = "rich-caption";
				asset.src = upload.url;
				delete asset.words;

				writeCaptionMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, ti, ci, {
					...(meta ?? {}),
					words,
					srtHash: wordHash,
					srtUrl: upload.url,
				});
				writeCaptionSrtFallback(edit as { merge?: Array<{ find: string; replace: unknown }> }, srtIndex, upload.url);
				srtIndex += 1;

				result.changed = true;
				result.captionAssets.push({
					trackIndex: ti,
					clipIndex: ci,
					srtUrl: upload.url,
					ghlMediaId: upload.ghlMediaId,
					storageType: upload.storageType,
					wordHash,
				});
			} catch (err) {
				// Don't block the save if HighLevel is unavailable — the caption
				// keeps its existing shape and can be re-synced on the next save.
				console.warn(`[caption-srt-sync] SRT upload failed for track ${ti} clip ${ci}:`, err);
			}
		}
	}

	return result;
}
