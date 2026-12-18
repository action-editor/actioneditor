/**
 * The result a finished scene (editor_animate_scene, editor_animate_image)
 * sends to PATCH /api/worker/jobs, and the parts it uploads on the way: the
 * clip, then its last frame, the closed-mouth still, the anchor still and the
 * Wan plate when the scene made them. One builder for the box's controller
 * and the desktop's job host (desktop/src/comfy-jobs-host.ts), as
 * interviewResult is for interviews, so both write the same row.
 *
 * `uploadMain(bytes, contentType)` answers the clip's address or null;
 * `uploadPart(part, bytes, contentType, ext)` a part's, or null. A part that
 * fails is left out; a clip that cannot be uploaded fails the job.
 */

export function uploadRefused(what) {
	return `The ${what} was made but its upload was refused (the job's upload link may have expired). Run it again.`;
}

async function part(uploadPart, name, bytes, contentType, ext) {
	if (!bytes || typeof uploadPart !== "function") return null;
	try {
		return await uploadPart(name, bytes, contentType, ext);
	} catch (e) {
		console.warn(`[comfy] ${name.replace(/-/g, " ")} upload failed`, e?.message ?? e);
		return null;
	}
}

export async function sceneResult(produced, { tool, uploadMain, uploadPart }) {
	const bytes = produced?.bytes ?? null;
	if (!bytes?.byteLength) throw new Error(`${tool} produced no file`);
	const url = await uploadMain(bytes, produced.contentType ?? "application/octet-stream");
	if (!url) throw new Error(uploadRefused(tool));
	const lastFrameUrl = await part(uploadPart, "last-frame", produced.lastFrameBytes, "image/jpeg", "jpg");
	const closedStillUrl = await part(uploadPart, "closed-still", produced.closedStillBytes, "image/png", "png");
	// Wan interpolates start -> end, so the anchor decides where the take
	// lands. When a physique drifts partway through a clip this is the first
	// thing to look at, and without the upload it is invisible.
	const anchorStillUrl = await part(uploadPart, "anchor-still", produced.anchorStillBytes, "image/png", "png");
	const wanPlateUrl = await part(uploadPart, "wan-plate", produced.wanPlateBytes, "video/mp4", "mp4");
	const generationRecipe =
		produced.generationRecipe && typeof produced.generationRecipe === "object" ? { ...produced.generationRecipe } : null;
	if (generationRecipe && anchorStillUrl) {
		generationRecipe.endImage = anchorStillUrl;
	}
	const generationParams =
		produced.generationParams && typeof produced.generationParams === "object"
			? {
					...produced.generationParams,
					...(generationRecipe ? { generationRecipe } : {}),
				}
			: null;
	return {
		ok: true,
		url,
		durationSec: produced.durationSec,
		mode: produced.mode,
		voiceId: produced.voiceId,
		cast: produced.cast,
		tool,
		...(lastFrameUrl ? { lastFrameUrl } : {}),
		...(wanPlateUrl ? { wanPlateUrl } : {}),
		...(produced.talkingError
			? { talkingError: produced.talkingError }
			: {}),
		...(produced.warning ? { warning: produced.warning } : {}),
		...(produced.talkingCoverage != null
			? { talkingCoverage: produced.talkingCoverage }
			: {}),
		...(produced.talkingSkips
			? { talkingSkips: produced.talkingSkips }
			: {}),
		...(produced.talkingStyle
			? { talkingStyle: produced.talkingStyle }
			: {}),
		...(produced.talkingDisk ? { talkingDisk: true } : {}),
		...(produced.overlayRevision
			? { overlayRevision: produced.overlayRevision }
			: {}),
		...(produced.faceGender
			? { faceGender: produced.faceGender }
			: {}),
		...(produced.voiceFaceWarning
			? { voiceFaceWarning: produced.voiceFaceWarning }
			: {}),
		...(produced.mouthClosed ? { mouthClosed: true } : {}),
		...(produced.mouthEdits ? { mouthEdits: produced.mouthEdits } : {}),
		...(produced.mouthScore ? { mouthScore: produced.mouthScore } : {}),
		...(closedStillUrl ? { closedStillUrl } : {}),
		// Reproducing a take needs the seed and the tier that made it.
		// This object is rebuilt field by field, so anything runSceneJob
		// returns and nobody lists here is silently dropped before it
		// reaches mcp_jobs.result — and persist-generated only ever sees
		// what lands there.
		...(anchorStillUrl ? { anchorStillUrl } : {}),
		...(produced.seed ? { seed: produced.seed } : {}),
		...(produced.width ? { width: produced.width } : {}),
		...(produced.height ? { height: produced.height } : {}),
		...(generationParams ? { generationParams } : {}),
		...(generationRecipe ? { generationRecipe } : {}),
	};
}
