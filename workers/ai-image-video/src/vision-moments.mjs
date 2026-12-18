/**
 * source_index_moments on a box: Qwen3-VL captions of each file's moments,
 * kept as searchable text (source_moments) and saved as they come. A video
 * gets a scene scan over the whole file, then one caption per keyframe (the
 * cuts, then a floor: runVisionClipTimeline with keyframes); an image gets
 * one caption at 0. Moments an earlier run saved are not described again,
 * so a pre-empted box picks up where it stopped. A file that fails is
 * reported in the result and the next one runs.
 */

import { isJobCancelledError, throwIfJobCancelled } from "./job-cancel.mjs";
import { MOMENT_MODEL, momentFile } from "./moments.mjs";
import { retryFileOnce } from "./source-cache.mjs";
import { runVisionClipTimeline } from "./vision-clip-timeline.mjs";

/** The vision index's image rule (vision-index.mjs): an image content type, or an image file name in the URL. */
export function isImageFile(file) {
	const url = String(file?.url ?? "");
	return /^image\//i.test(file?.contentType ?? "") || /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
}

/** The job's files, each with its URL; a file must name a provider and a fileId. */
export function momentJobFiles(raw) {
	return (Array.isArray(raw) ? raw : []).flatMap((item) => {
		const file = momentFile(item);
		if (!file) return [];
		return [
			{
				provider: file.provider,
				fileId: file.fileId,
				tOffsetSec: 0,
				url: typeof item.url === "string" ? item.url.trim() : "",
				contentType: typeof item.contentType === "string" ? item.contentType : undefined,
				name: typeof item.name === "string" ? item.name : undefined,
			},
		];
	});
}

/** A walk's step as a share of its file: the scene scan is the first fifth, the captions the rest. */
function fileShare(info) {
	const part = info.total > 0 ? Math.min(1, info.done / info.total) : 0;
	return /^Scene changes/.test(String(info.message ?? "")) ? part * 0.2 : 0.2 + part * 0.8;
}

/**
 * @param {{
 *   files: unknown,
 *   uploadUrl?: string | null,
 *   loadExisting: (file: { provider: string, fileId: string, tOffsetSec: number }) => Promise<unknown[]>,
 *   saveMoments: (file: { provider: string, fileId: string, tOffsetSec: number }, frames: unknown[]) => Promise<void>,
 *   onProgress?: (blob: { progress: number, message: string, value: number, max: number }) => void,
 * }} opts
 * @returns {Promise<{ ok: true, model: string, files: Array<{ provider: string, fileId: string, count: number, error?: string }> }>}
 */
export async function runVisionMoments(opts) {
	const files = momentJobFiles(opts.files);
	const out = [];
	for (const [index, file] of files.entries()) {
		throwIfJobCancelled();
		const ref = { provider: file.provider, fileId: file.fileId };
		if (!file.url) {
			out.push({ ...ref, count: 0, error: "no fetchable url" });
			continue;
		}
		const label = file.name || file.fileId;
		try {
			// One more try after a network error, resuming from what the first
			// try saved (loadExisting reads it again).
			const timeline = await retryFileOnce(label, async () => runVisionClipTimeline({
				videoUrl: file.url,
				file: ref,
				keyframes: true,
				image: isImageFile(file),
				keepImages: true,
				uploadUrl: opts.uploadUrl ?? null,
				stillPrefix: `f${index}-`,
				existing: await opts.loadExisting(file),
				onMoments: (frames) => opts.saveMoments(file, frames),
				onProgress: (info) =>
					opts.onProgress?.({
						progress: Math.round(((index + fileShare(info)) / files.length) * 100),
						message: `${label}: ${info.message}`,
						value: index + 1,
						max: files.length,
					}),
			}));
			out.push({
				...ref,
				count: timeline.frames.length,
				...(timeline.missedTimes?.length ? { missedTimes: timeline.missedTimes } : {}),
				...(timeline.momentsError ? { error: `moments not saved: ${timeline.momentsError}`.slice(0, 300) } : {}),
			});
		} catch (error) {
			if (isJobCancelledError(error)) throw error;
			out.push({ ...ref, count: 0, error: String(error?.message ?? error).slice(0, 300) });
		}
	}
	return { ok: true, model: MOMENT_MODEL, files: out };
}
