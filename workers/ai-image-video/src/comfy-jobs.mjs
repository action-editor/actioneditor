/**
 * Orchestrate locked Comfy graphs + sidecars for mesh and talking-scene jobs.
 */

import { spawn } from "node:child_process";
import { trackChild } from "./job-cancel.mjs";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAmbientBed } from "./ambient-bed.mjs";
import { assertSafeComfyInputName } from "./box-guards.mjs";
import { phaseStage } from "./comfy-progress.mjs";
import { armRecipeSidecar, peekRecipeSidecar, takeRecipeSidecar } from "./comfy-runtime.mjs";
import {
	bustCropRect,
	cropMp4,
	extractJpegFrame,
	holdClosedStart,
	detectFaceRect,
	detectLetterboxRect,
	headCropInFrame,
	headCropRect,
	probeVideoSize,
	mixSpeechWithBed,
	muxVideoAudio,
	trimMp4,
	shouldSkipWan,
	stillHoldMp4,
	photoOnCanvas,
	pastePhotoIntoWide,
	pullBackFromPhoto,
} from "./ffmpeg-media.mjs";
import { cropRgb, decodeImageBytes, resizeRgb } from "./still-image.mjs";
import { detectStillMouth } from "./face-box.mjs";
import { subjectMatte } from "./subject-matte.mjs";
import { postprocessMeshGlb } from "./mesh-postprocess.mjs";
import { decodePng8, dilateGlbAtlases } from "./atlas-dilate.mjs";
import { measureBodyProfile } from "./biped-autorig.mjs";
import { compactGlb, parseGlb } from "./viseme-morphs.mjs";
import { huskRejectsJob, solidifyGlb } from "./mesh-solidify.mjs";
import { upscaleStillBytes } from "./upscale-job.mjs";
import {
	acceptShotChangeStill,
	classifyPosture,
	needsShotChange,
	posePromptIntent,
	SHOT_CHANGE_NEGATIVE,
	roomToStandPrompt,
	roomAroundPhotoPrompt,
	standRoomLayout,
	greyLeftAround,
	photoBorderSides,
	photoKeptScore,
	SIT_UP_RE,
	standUpEndFacePrompt,
	PHOTO_KEPT_MIN,
	standUpTrack,
	STAND_UP_MOTION,
	shotChangeAnchorPrompt,
	SUPPORT_LABELS,
	withAppearanceOvershoot,
	repeatPhysiqueBlock,
	bookendPhysique,
	OVERSHOOT_HEAVY,
	OVERSHOOT_THIN,
	OVERSHOOT_REPEAT,
} from "./pose-change.mjs";
import {
	clampSpeechStartSec,
	mixWavs,
	padTrimPcm16Wav,
	placeSpeechInClip,
	silenceWav,
	trimLeadingSilence,
	wavDurationSec,
} from "./tts-runtime.mjs";
import { detectPersonSupport } from "./vision-index.mjs";
import { composeWorkflowName } from "./comfy-bundle-status.mjs";
// No body-pose skeleton (D17, 2026-12-03): YOLOX-m HumanArt and RTMPose-m body7 were trained on
// research-only data, so no machine fetches them. Every posture read falls back to the box-shape
// reader; a caller (or a test) may still pass a reader in.
const noSkeleton = async () => null;
import { hasRoomToStand } from "./pose-skeleton.mjs";

// Unset in the desktop app's CommonJS bundle (stage 7 host): ROOT is "" there.
const ROOT = import.meta.url ? join(dirname(fileURLToPath(import.meta.url)), "..") : "";


const SCENE_TIMEOUT_MS = 20 * 60_000;
/** Breath after the last word, before the clip cuts. */
const SPEECH_TAIL_SEC = 0.18;
const MESH_TIMEOUT_MS = 10 * 60_000;
/** Qwen-Image-Edit 28-step on a 3090 can pass 10 min on a cold UNet+VL load. */
export const STILL_TIMEOUT_MS = 20 * 60_000;

/** Wan 81 frames at 16fps. Longer durationSec does not add motion; never loop picture. */
export const WAN_MOTION_MAX_SEC = 5;

/**
 * The longest speaking clip: nodes.py's S2V_MAX_CHUNKS (4) chunks, each moving
 * the speech on by 80 frames at 16 fps. A longer line is a second scene.
 */
export const S2V_MAX_SEC = 20;

export function clampDurationSec(n, fallback = 2, max = 12) {
	const v = Number(n);
	if (!Number.isFinite(v)) return fallback;
	return Math.min(max, Math.max(1, v));
}

/** How long a clip runs past the last word: the job's speechTailSec, else 0.18 s. */
export function speechTailSec(args) {
	const v = Number(args?.speechTailSec);
	if (!Number.isFinite(v) || v < 0) return SPEECH_TAIL_SEC;
	return Math.min(1.5, v);
}

/**
 * The clip length when the caller gives none. A scene with a line gets Wan's
 * full motion length, which the speech fit below then shortens to the line:
 * the old 2 seconds cut a two-sentence script off mid-word. A silent scene
 * keeps 2 seconds.
 */
export function defaultSceneDurationSec(args) {
	return castHasSpeech(normalizeCast(args ?? {})) ? WAN_MOTION_MAX_SEC : 2;
}

/**
 * A speaking clip's length: its line and the breath after it, up to S2V_MAX_SEC.
 * S2V draws as many chunks as the line needs, so a long line is no longer cut at
 * the scene's default 5 s (or at a shorter length the caller asked for), and a
 * short one still shrinks the clip. No line read: the length as it was.
 */
export function s2vDurationForSpeech(durationSec, spokenSec, tailSec = SPEECH_TAIL_SEC) {
	const base = Number(durationSec);
	if (!Number.isFinite(spokenSec) || spokenSec <= 0.25) return base;
	return Math.min(S2V_MAX_SEC, Math.max(1, spokenSec + tailSec));
}

/** A short line shrinks the clip. Wan still rejects duration_sec under 1 second. */
export function wanDurationForSpeech(durationSec, spokenSec, tailSec = SPEECH_TAIL_SEC) {
	const base = Number(durationSec);
	if (!Number.isFinite(base) || !Number.isFinite(spokenSec) || spokenSec <= 0.25) return base;
	const fitted = Math.min(base, spokenSec + tailSec);
	if (fitted >= base) return base;
	return Math.max(1, fitted);
}

function httpUrl(value) {
	return typeof value === "string" && /^https?:\/\//i.test(value.trim())
		? value.trim()
		: null;
}

function parseTalkingStyleArg(value) {
	return value === "photo" || value === "stylized" ? value : "auto";
}



/** Last frame of a previous scene clip becomes the next I2V still. */
export async function stillFromContinueFrom(args, fetchBytes, writeComfyInput) {
	const src = typeof args?.continueFrom === "string" ? args.continueFrom.trim() : "";
	if (!src || !/^https?:\/\//i.test(src) || !fetchBytes || !writeComfyInput) {
		return args;
	}
	try {
		const bytes = await fetchBytes(src);
		const jpeg = await extractJpegFrame(bytes, { from: "end" });
		const name = `continue-${Date.now()}.jpg`;
		await writeComfyInput(name, jpeg);
		return { ...args, image: name };
	} catch (e) {
		const image = typeof args.image === "string" ? args.image.trim() : "";
		const keepStill =
			image &&
			(!/^https?:\/\//i.test(image) || !/\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(image));
		if (keepStill) {
			console.warn("[talking_scene] continueFrom last frame failed", e?.message ?? e);
			return args;
		}
		throw new Error(
			`continueFrom last frame failed (${e?.message ?? e}). Need a last-frame still to chain I2V.`,
		);
	}
}

// Mirror of DEFAULT_WALK_PROMPT in openreel_locked/nodes.py — keep in sync.
// Body volume is asserted positively and stays out of WAN_NEG; naming body
// terms in the negative pulled toward an average build in af2d402c.
export const DEFAULT_WALK_PROMPT =
	"the same character lowers the waving hand, then walks slowly from left to right across the frame, camera locked, stays facing the camera, hat brim in front, arms swing gently and slowly at his sides, no waving, no fast hand motion, full body visible, feet plant on the floor, same clothes and face, same body size and build, same weight, same body proportions";

/** Close-up + speech: Wan adds blinks/head motion; MuseTalk writes the mouth. */
/** MuseTalk was the only way to put a voice on a clip that already exists (removed 2026-12-03, D14). */
export const LIP_SYNC_CLIP_RETIRED =
	"Putting a voice on an existing clip is no longer offered. Pass the still (image) with the script: Wan S2V draws the clip and the speaking mouth together.";

/** Wan S2V draws from one still: a speaking scene has a start still and no end frame. */
export const SPEAKING_NEEDS_STILL =
	"A speaking scene starts from a still (image): Wan S2V draws the clip and the mouth from it. Make the still first, then animate it with the script.";
export const SPEAKING_NO_END_IMAGE =
	"A speaking scene cannot end on a chosen frame: Wan S2V draws from the start still only. Drop endImage, or make the move a silent scene and add the voice as narration.";

export const SPEAKING_IDLE_PROMPT =
	"the same character, head and shoulders, looking at the camera, subtle idle motion, gentle blink, slight natural head movement, mouth closed in a small smile, sharp face, clear lips, same clothes, locked camera, no walking, no turning away, no profile";

export function defaultMotionPrompt(args = {}) {
	const prompt = String(args.motionPrompt ?? args.prompt ?? "").trim();
	if (prompt) return prompt;
	if (args.closeUp === true) return "";
	return DEFAULT_WALK_PROMPT;
}

/** Photo + MuseTalk: Wan writes body motion; the overlay writes the mouth.
 *  Talking verbs on that plate fight quiet-frame hysteresis. */
export const TALKING_PLATE_SUFFIX =
	"mouth closed in a small smile, lips together, not speaking, no chewing";
/** Stylized skips MuseTalk and leaves Wan's pixels. The plate must talk. */
export const STYLIZED_TALKING_SUFFIX =
	"the mouth eases from a closed rest into a friendly smile as he is speaking, then can settle, eyes stay open looking at the camera, only a brief blink, no shocked open mouth, no long closed eyes";
/**
 * Positive phrasing only. The old clause ("hands stay down away from the
 * face, do not touch the mouth, no finger on the lips") put her hands on her
 * mouth in 3 of 3 bust takes of b8f38450: Wan's T5 keeps the nouns and drops
 * the negation, so naming the face and the lips next to "hands" is a request.
 * The S2V take of the same photo, whose prompt never carried this clause,
 * kept her hands down. The "no hand on face" terms live in WAN_NEG now,
 * where they only act on the final tier (CFG above 1).
 */
export const TALKING_HANDS_SUFFIX =
	"arms relaxed and still at the sides, shoulders level";
const HANDS_CLAUSE_RE = /hands stay down|hands rest|arms relaxed/i;
export const CLOSED_MOUTH_STYLIZED_PROMPT =
	"Keep the exact same Pixar / 3D-rendered character, clothes, pose, camera, and background. Close the mouth completely: lips gently together in a small closed smile, no teeth, no open cavity, no speaking. Do not change identity, costume, or framing.";
export const CLOSED_MOUTH_PHOTO_PROMPT =
	"Keep the exact same person, identity, lighting, clothes, pose, and camera. Close the mouth completely: lips gently together, no teeth showing, no open cavity. Photoreal, no stylization, no cartoon.";
export const CLOSED_MOUTH_RETRY_PROMPT =
	"Same image. Force the lips fully together with no gap, no teeth, no tongue, no open mouth. Keep identity, clothes, pose, and camera.";

export function closedMouthEditPrompt(style, { retry = false } = {}) {
	if (retry) return CLOSED_MOUTH_RETRY_PROMPT;
	return style === "photo" ? CLOSED_MOUTH_PHOTO_PROMPT : CLOSED_MOUTH_STYLIZED_PROMPT;
}

function sceneImageRef(args) {
	return (
		[args?.image, args?.startFrameUrl, args?.startImageUrl, args?.imageUrl].find(
			(u) => typeof u === "string" && u.trim(),
		) ?? null
	);
}

function applyClosedStartImage(args, image) {
	return {
		...args,
		image,
		startFrameUrl: image,
		startImageUrl: image,
		imageUrl: image,
	};
}

/**
 * @typedef {{
 *   name?: string,
 *   inputs: Record<string, unknown>,
 *   timeoutMs?: number,
 * }} LockedWorkflowJob
 */

/**
 * The sampler for a still that redraws a whole body. klein is distilled: the
 * extra steps are honoured up to its cap and the CFG is never read.
 */
export const ANCHOR_STRONG_SAMPLER = { steps: 20, cfg: 4 };

/** How many times the standing end still is drawn before the end frame is given up. */
export const SHOT_CHANGE_DRAWS = 3;

/**
 * A start with room to stand up in, for a pose change asked of someone seated
 * or lying in a tight shot.
 *
 * The first answer to that was a drawn standing end still (below), and it is
 * still the fallback. It has two faults nothing fixed: klein redraws clothes
 * and build when it changes the pose, and Wan cannot travel from a close
 * seated crop to a wide standing shot, so the clip cut or dissolved between
 * them (jobs 8a0ecc0e, d45ef6b6, 603fa798). Here the pose stays and klein
 * only pulls the camera back, leaving the top third empty; Wan then stands
 * her up by itself from that frame, with her own clothes and build carried
 * by the video model (job df00ba75).
 *
 * The wide shot is the photo itself with the room drawn around it: the photo
 * is set small into a grey picture (standRoomLayout) and klein fills the grey
 * (roomAroundPhotoPrompt). A wide shot drawn from the photo as a reference
 * came back with a plain wall, the plants, picture and window gone and a
 * slimmer woman (job b5a9dbdd); drawn around the photo, the room, her build
 * and what she holds are the photo's own. The middle of the result is
 * compared with the photo (photoKeptScore) and the draw refused when klein
 * redrew it, which is also the check of her build against the photo. `rect`
 * says where the photo sits, so the clip can open on the photo itself (`photo`)
 * and pull back. The last draw, and a box that cannot build the grey picture,
 * fall back to the wide shot drawn from the photo, which has no `rect`.
 *
 * A start that already has the room is used as it is. A drawn still is kept
 * only when the reader finds the head low enough and nobody standing in it.
 *
 * @typedef {{ noseY: number | null, posture: string, top?: number, height?: number }} StandFraming
 * @param {{
 *   imageRef?: string,
 *   imageBytes?: Uint8Array | null,
 *   motionPrompt?: string,
 *   appearance?: string,
 *   jobId?: string,
 *   runLockedWorkflow?: (job: { name: string, inputs: Record<string, unknown>, timeoutMs?: number }) => Promise<{ bytes?: Uint8Array } | null>,
 *   writeComfyInput?: (name: string, bytes: Uint8Array) => Promise<unknown>,
 *   fetchBytes?: (url: string) => Promise<Uint8Array>,
 *   report?: (pct: number, label: string, stage: string) => void,
 *   detectPosture?: (bytes: Uint8Array | null, supportLabels: Set<string>) => Promise<import("./pose-change.mjs").Reading | null>,
 *   readSkeleton?: (bytes: Uint8Array) => Promise<import("./pose-change.mjs").Posture | null>,
 *   readFraming?: (bytes: Uint8Array) => Promise<StandFraming | null>,
 *   makeCanvas?: ((bytes: Uint8Array, layout: NonNullable<ReturnType<typeof standRoomLayout>>) => Promise<Uint8Array>) | null,
 *   decodeImage?: (bytes: Uint8Array) => Promise<{ data: Uint8Array, width: number, height: number }>,
 *   pastePhoto?: ((wide: Uint8Array, photo: Uint8Array, place: { x: number, y: number, w: number, h: number }, photoRgb: Uint8Array, middleRgb: Uint8Array) => Promise<Uint8Array | null>) | null,
 * }} [deps]
 * @returns {Promise<{ hasRoom?: boolean, name?: string, bytes?: Uint8Array, draws?: number, framing?: StandFraming | null, before?: import("./pose-change.mjs").Posture | null, skip?: string, rect?: { x: number, y: number, w: number, h: number }, kept?: number, photo?: Uint8Array | null, pasted?: boolean, drawn?: "around" | "from" }>}
 */
export async function buildRoomToStandStart({
	imageRef,
	imageBytes,
	motionPrompt,
	appearance = "",
	jobId,
	runLockedWorkflow,
	writeComfyInput,
	fetchBytes,
	report,
	detectPosture = detectPersonSupport,
	readSkeleton = noSkeleton,
	readFraming = noSkeleton,
	makeCanvas = photoOnCanvas,
	decodeImage = decodeImageBytes,
	pastePhoto = pastePhotoIntoWide,
} = {}) {
	if (!imageRef || typeof runLockedWorkflow !== "function" || typeof writeComfyInput !== "function") {
		return { skip: "no-image" };
	}
	if (!posePromptIntent(motionPrompt).poseChange) return { skip: "no-intent" };
	let startBytes = imageBytes?.byteLength ? imageBytes : null;
	if (!startBytes && typeof fetchBytes === "function" && /^https?:\/\//i.test(imageRef)) {
		try {
			startBytes = await fetchBytes(imageRef);
		} catch (e) {
			console.warn("[talking_scene] stand-up start fetch failed", e?.message ?? e);
			return { skip: "fetch-failed" };
		}
	}
	const before = await readPosture(startBytes, detectPosture, readSkeleton);
	if (!needsShotChange({ motionPrompt, posture: before })) return { skip: "already-upright", before };
	const read = async (bytes) => {
		try {
			return typeof readFraming === "function" ? await readFraming(bytes) : null;
		} catch (e) {
			console.warn("[talking_scene] framing read skipped", e?.message ?? e);
			return null;
		}
	};
	const startFraming = startBytes ? await read(startBytes) : null;
	if (hasRoomToStand(startFraming)) return { hasRoom: true, before, framing: startFraming, draws: 0 };
	// No reader on this box: a wide still could not be checked, so none is drawn.
	if (startBytes && !startFraming) return { skip: "no-reader", before };
	if (typeof report === "function") report(16, "A wider shot with room to stand", "shot_change");
	const safeId = String(jobId ?? Date.now())
		.replace(/[^\w-]/g, "")
		.slice(0, 24);
	const pose = before?.supportLabel === "lying" ? "lying" : "seated";
	// The photo set into a grey picture, for klein to draw the room around.
	let layout = null;
	let photo = null;
	const canvasName = `stand-canvas-${safeId || "still"}.png`;
	if (startBytes && typeof makeCanvas === "function" && typeof decodeImage === "function") {
		try {
			photo = await decodeImage(startBytes);
			layout = standRoomLayout(photo.width, photo.height, startFraming?.noseY ?? null);
			if (layout) await writeComfyInput(canvasName, await makeCanvas(startBytes, layout));
		} catch (e) {
			console.warn("[talking_scene] the photo could not be set into a wide picture", e?.message ?? e);
			layout = null;
		}
	}
	let framing = null;
	for (let attempt = 1; attempt <= SHOT_CHANGE_DRAWS; attempt++) {
		// The last draw is the wide shot drawn from the photo, in case klein will not draw around it.
		const around = Boolean(layout) && attempt < SHOT_CHANGE_DRAWS;
		let edited = null;
		try {
			edited = await runLockedWorkflow({
				name: composeWorkflowName(),
				inputs: {
					image1: around ? canvasName : imageRef,
					prompt: around ? roomAroundPhotoPrompt(pose) : roomToStandPrompt(appearance, pose),
					...(attempt > 1 ? { seed: Math.floor(Math.random() * 2 ** 31) } : {}),
				},
				timeoutMs: STILL_TIMEOUT_MS,
			});
		} catch (e) {
			console.warn("[talking_scene] wide start still failed", e?.message ?? e);
			return { skip: "wide-edit-failed", before, draws: attempt - 1 };
		}
		let bytes = edited?.bytes;
		if (!bytes?.byteLength) return { skip: "wide-edit-failed", before, draws: attempt - 1 };
		framing = await read(bytes);
		let kept = null;
		let wide = null;
		let middle = null;
		if (around && hasRoomToStand(framing)) {
			try {
				wide = await decodeImage(bytes);
				middle = cropRgb(wide, {
					x: layout.rect.x * wide.width,
					y: layout.rect.y * wide.height,
					width: layout.rect.w * wide.width,
					height: layout.rect.h * wide.height,
				});
				kept = photoKeptScore(resizeRgb(photo, 32, 48), resizeRgb(middle, 32, 48));
				// A picture klein handed back with the grey still around the photo is no wide shot.
				if (greyLeftAround(resizeRgb(wide, 32, 48), 32, 48, layout.rect)) kept = 0;
				// Nor is the photo left as a hard-edged rectangle in a different room (job f37b0e59).
				if (photoBorderSides(wide, layout.rect) >= 2) kept = 0;
			} catch (e) {
				console.warn("[talking_scene] the wide still could not be compared with the photo", e?.message ?? e);
				kept = 0;
			}
			if (kept < PHOTO_KEPT_MIN) {
				console.warn(
					`[talking_scene] wide start still ${attempt}/${SHOT_CHANGE_DRAWS} redrew the photo (likeness ${kept}, wanted ${PHOTO_KEPT_MIN})`,
				);
				continue;
			}
		}
		// Drawn around the photo, the pose is the photo's own: the reader took her for standing on
		// both such draws of job f74145fd (seated, legs towards the camera), and they were refused.
		if (hasRoomToStand(framing) && (around || framing.posture !== "upright")) {
			const name = `stand-room-${safeId || "still"}.png`;
			// klein redraws the middle a little; the photo goes back over it so the clip starts from the photo itself.
			let pasted = false;
			if (around && wide && middle && typeof pastePhoto === "function") {
				try {
					const place = {
						x: Math.round(layout.rect.x * wide.width),
						y: Math.round(layout.rect.y * wide.height),
						w: Math.round((layout.rect.w * wide.width) / 2) * 2,
						h: Math.round((layout.rect.h * wide.height) / 2) * 2,
					};
					const back = await pastePhoto(bytes, startBytes, place, photo.data, middle.data);
					if (back?.byteLength) {
						bytes = back;
						pasted = true;
					}
				} catch (e) {
					console.warn("[talking_scene] the photo could not be laid back over the wide still", e?.message ?? e);
				}
			}
			try {
				await writeComfyInput(name, bytes);
			} catch (e) {
				console.warn("[talking_scene] wide start still write failed", e?.message ?? e);
				return { skip: "write-failed", before, framing, draws: attempt };
			}
			console.log(
				`[talking_scene] wide start still ${attempt}/${SHOT_CHANGE_DRAWS}: nose at ${framing.noseY} of the height${around ? `, likeness to the photo ${kept}` : ", drawn from the photo"}`,
			);
			return {
				name,
				bytes,
				before,
				framing,
				draws: attempt,
				drawn: around ? "around" : "from",
				...(around ? { rect: layout.rect, kept, photo: startBytes, pasted } : {}),
			};
		}
		console.warn(
			`[talking_scene] wide start still ${attempt}/${SHOT_CHANGE_DRAWS} leaves no room (nose at ${framing?.noseY ?? "?"}, ${framing?.posture ?? "unread"})`,
		);
	}
	return { skip: "wide-no-room", before, framing, draws: SHOT_CHANGE_DRAWS };
}

export { greyLeftAround, photoBorderSides };

/** From this much of the legs clothed, a standing still is taken as wearing long trousers. */
export const LEGS_CLOTHED = 0.8;

/**
 * Is standing still `a` the better end frame than `b`? More of the legs
 * clothed first (a tenth or more apart), then the wider build.
 */
export function shotChangeStillBeats(a, b) {
	const cover = (p) => Math.min(LEGS_CLOTHED, p?.legCover ?? LEGS_CLOTHED);
	if (Math.abs(cover(a) - cover(b)) >= 0.1) return cover(a) > cover(b);
	return (a?.build ?? 0) > (b?.build ?? 0);
}

/** What a job's result says about one posture reading. */
export function postureNote(p) {
	if (!p?.posture) return null;
	return {
		posture: p.posture,
		...(p.supportLabel ? { on: p.supportLabel } : {}),
		...(p.source ? { reader: p.source } : {}),
		...(p.bareLegs != null ? { bareLegs: p.bareLegs } : {}),
		...(p.legCover != null ? { legCover: p.legCover } : {}),
		...(p.build != null ? { build: p.build } : {}),
	};
}

/**
 * Posture on one still. The skeleton reader goes first (it is on every box
 * that draws, and tells standing from sitting by the joints); the person box
 * and furniture of the vision index answer when it cannot.
 */
async function readPosture(bytes, detectPosture, readSkeleton) {
	let skeleton = null;
	if (bytes?.byteLength && typeof readSkeleton === "function") {
		try {
			skeleton = await readSkeleton(bytes);
			if (skeleton?.posture && skeleton.posture !== "unknown") return skeleton;
		} catch (e) {
			console.warn("[talking_scene] skeleton posture skipped", e?.message ?? e);
		}
	}
	const boxed = await readPostureByBox(bytes, detectPosture);
	// A skeleton that could not tell still says a person was read: better than nothing.
	return boxed ?? (skeleton?.posture ? skeleton : null);
}

/** Person box + furniture on one still, folded into a posture verdict. */
async function readPostureByBox(bytes, detectPosture) {
	if (!bytes?.byteLength || typeof detectPosture !== "function") return null;
	let found = null;
	try {
		found = await detectPosture(bytes, SUPPORT_LABELS);
	} catch (e) {
		console.warn("[talking_scene] posture detect skipped", e?.message ?? e);
		return null;
	}
	if (!found?.person) return null;
	return classifyPosture({ person: found.person, supports: found.supports });
}

/**
 * Generate a standing end frame when the motion needs a shot the start still
 * cannot contain — asked to stand up from an overhead shot of a bed, Wan keeps
 * the overhead crop and animates the face instead (jobs 81260ff1 / 5d31a4eb).
 *
 * Three things separate this from `buildChainAnchorStill`, and all three are
 * why that path could not be turned on for this case:
 *
 *  - It only runs when a pose-change verb meets a start still that reads
 *    seated/recumbent, so ordinary walking hops keep the measured-better
 *    start-frame-only path (see pose-change.mjs for those numbers).
 *  - The prompt names a new camera and an absolute endpoint, not "same
 *    background" and "where the described motion ends".
 *  - The compose body lock is skipped, because "copy that exact silhouette" is
 *    an instruction to keep the pose we are trying to change. Physique is held
 *    by `appearance` as a description instead, which is what measured through.
 *
 * Then it VERIFIES: a still that came back still recumbent is discarded rather
 * than handed to Wan, so a failed edit costs one still and falls back to
 * today's behaviour instead of pinning the take to a wrong endpoint.
 *
 * @param {{
 *   imageRef?: string,
 *   imageBytes?: Uint8Array | null,
 *   motionPrompt?: string,
 *   appearance?: string,
 *   jobId?: string,
 *   runLockedWorkflow?: (job: {
 *     name: string,
 *     inputs: Record<string, unknown>,
 *     timeoutMs?: number,
 *   }) => Promise<{ bytes?: Uint8Array } | null>,
 *   writeComfyInput?: (name: string, bytes: Uint8Array) => Promise<unknown>,
 *   fetchBytes?: (url: string) => Promise<Uint8Array>,
 *   report?: (pct: number, label: string, stage: string) => void,
 *   detectPosture?: (
 *     bytes: Uint8Array | null,
 *     supportLabels: Set<string>,
 *   ) => Promise<import("./pose-change.mjs").Reading | null>,
 *   readSkeleton?: (bytes: Uint8Array) => Promise<import("./pose-change.mjs").Posture | null>,
 * }} [deps]
 * @returns {Promise<{
 *   name?: string,
 *   bytes?: Uint8Array,
 *   before?: import("./pose-change.mjs").Posture | null,
 *   after?: import("./pose-change.mjs").Posture | null,
 *   unverified?: boolean,
 *   draws?: number,
 *   skip?: string,
 * }>}
 */
export async function buildShotChangeStill({
	imageRef,
	imageBytes,
	motionPrompt,
	appearance = "",
	jobId,
	runLockedWorkflow,
	writeComfyInput,
	fetchBytes,
	report,
	detectPosture = detectPersonSupport,
	readSkeleton = noSkeleton,
} = {}) {
	if (
		!imageRef ||
		typeof runLockedWorkflow !== "function" ||
		typeof writeComfyInput !== "function"
	) {
		return { skip: "no-image" };
	}
	let startBytes = imageBytes?.byteLength ? imageBytes : null;
	if (!startBytes && typeof fetchBytes === "function" && /^https?:\/\//i.test(imageRef)) {
		try {
			startBytes = await fetchBytes(imageRef);
		} catch (e) {
			console.warn("[talking_scene] shot-change still fetch failed", e?.message ?? e);
			return { skip: "fetch-failed" };
		}
	}
	const before = await readPosture(startBytes, detectPosture, readSkeleton);
	if (!needsShotChange({ motionPrompt, posture: before })) {
		return { skip: before?.posture === "upright" ? "already-upright" : "no-intent", before };
	}
	const beforeLabel = before
		? `${before.posture} (h/w ${before.uprightRatio.toFixed(2)}, on ${before.supportLabel ?? "nothing"} ${before.supportOverlap.toFixed(2)})`
		: "unreadable";
	console.log(
		`[talking_scene] shot change: start reads ${beforeLabel} for "${String(motionPrompt).slice(0, 60)}"`,
	);
	if (typeof report === "function") report(16, "Standing end frame", "shot_change");
	// The still is drawn up to three times. One that reads wrong (still
	// seated, or standing with bare legs) is never kept. Of those that stand,
	// the one with the most of the legs clothed wins, then the widest: klein
	// swapped jeans for shorts and slimmed her on job d45ef6b6, and nothing
	// can say from the seated photo which garment or size is right, so the
	// draw that changed least is chosen. klein takes about 8 s a draw.
	let best = null;
	let last = null;
	let draws = 0;
	for (let attempt = 1; attempt <= SHOT_CHANGE_DRAWS; attempt++) {
		let edited = null;
		try {
			edited = await runLockedWorkflow({
				name: composeWorkflowName(),
				inputs: {
					image1: imageRef,
					prompt: shotChangeAnchorPrompt(appearance),
					negative: SHOT_CHANGE_NEGATIVE,
					skipComposeBodyLock: true,
					...ANCHOR_STRONG_SAMPLER,
					...(attempt > 1 ? { seed: Math.floor(Math.random() * 2 ** 31) } : {}),
				},
				timeoutMs: STILL_TIMEOUT_MS,
			});
		} catch (e) {
			console.warn("[talking_scene] shot-change still failed", e?.message ?? e);
			if (best) break;
			return { skip: "edit-failed", before, draws };
		}
		const drawn = edited?.bytes;
		if (!drawn?.byteLength) {
			if (best) break;
			return { skip: "edit-failed", before, draws };
		}
		draws = attempt;
		const read = await readPosture(drawn, detectPosture, readSkeleton);
		const verdict = acceptShotChangeStill(before, read, posePromptIntent(motionPrompt));
		last = { bytes: drawn, after: read, accepted: verdict };
		if (verdict.unverified) break;
		if (!verdict.ok) {
			console.warn(
				`[talking_scene] shot-change still ${attempt}/${SHOT_CHANGE_DRAWS} ${
					verdict.undressed
						? `stands with bare legs (chroma ${read?.legChroma ?? "?"})`
						: `did not stand up (${read?.posture ?? "unreadable"})`
				}`,
			);
			continue;
		}
		if (!best || shotChangeStillBeats(last.after, best.after)) best = last;
		console.log(
			`[talking_scene] shot-change still ${attempt}/${SHOT_CHANGE_DRAWS} stands, legs clothed ${read?.legCover ?? "?"}, build ${read?.build ?? "?"}`,
		);
		// One measured draw is not a choice; a second is taken even when the first is fully clothed.
		if (read?.legCover == null || (attempt >= 2 && (best.after?.legCover ?? 0) >= LEGS_CLOTHED)) break;
	}
	const chosen = best ?? last;
	const { bytes, after, accepted } = chosen;
	if (!best && accepted.undressed) return { skip: "still-undressed", before, after, draws };
	if (!best && !accepted.ok) return { skip: "still-recumbent", before, after, draws };
	if (accepted.unverified) {
		// Nothing on this box can read the still, so nothing says it is the same
		// person, dressed, standing (job 8a0ecc0e: klein drew her without her
		// jeans and slimmer, and Wan dissolved to it). Wan moves from the start
		// photo instead.
		console.warn(
			"[talking_scene] shot-change still could not be checked (no posture reading on this box); dropping the end frame",
		);
		return { skip: "unverified", before, after, draws };
	}
	const safeId = String(jobId ?? Date.now())
		.replace(/[^\w-]/g, "")
		.slice(0, 24);
	const name = `shot-change-${safeId || "still"}.png`;
	try {
		await writeComfyInput(name, bytes);
	} catch (e) {
		console.warn("[talking_scene] shot-change still write failed", e?.message ?? e);
		return { skip: "write-failed", before, after, draws };
	}
	return { name, bytes, before, after, draws, unverified: accepted.unverified };
}

/**
 * If the start still is already talking (open grin), close it with
 * a klein edit before Wan. Open starts make I2V shut-and-hold.
 * Also classifies photo vs stylized when talkingStyle is auto.
 *
 * @param {{
 *   imageBytes?: Buffer | Uint8Array | null,
 *   imageRef?: string | null,
 *   talkingStyle?: string,
 *   jobId?: string,
 *   runLockedWorkflow?: (job: LockedWorkflowJob) => Promise<{ bytes?: Buffer | Uint8Array } | null | undefined>,
 *   writeComfyInput?: (name: string, bytes: Buffer | Uint8Array) => Promise<string>,
 *   freeComfy?: () => Promise<void>,
 *   report?: (n: number, msg: string, phase: string) => void,
 *   detectMouth?: (
 *     bytes: Buffer | Uint8Array,
 *     opts?: { talkingStyle?: string },
 *   ) => Promise<{
 *     ok?: boolean,
 *     open?: boolean,
 *     style?: string,
 *     score?: number,
 *   } | null>,
 * }} [opts]
 * @returns {Promise<{
 *   argsPatch: Record<string, unknown> | null,
 *   image: string | null | undefined,
 *   styleBytes: Buffer | Uint8Array | null | undefined,
 *   talkingStyle: string,
 *   closed: boolean,
 *   closedStillBytes: Buffer | Uint8Array | null,
 *   score: number,
 *   edits: number,
 *   sourceScore: number,
 * }>}
 */
export async function ensureClosedTalkingStill({
	imageBytes,
	imageRef,
	talkingStyle = "auto",
	jobId,
	runLockedWorkflow,
	writeComfyInput,
	freeComfy,
	report,
	detectMouth = detectStillMouth,
} = {}) {
	const out = {
		argsPatch: null,
		image: imageRef,
		styleBytes: imageBytes,
		talkingStyle: talkingStyle === "photo" || talkingStyle === "stylized" ? talkingStyle : "auto",
		closed: false,
		closedStillBytes: null,
		score: 0,
		// How many close-mouth edits ran (0 none, 1 the first worked, 2 the retry ran)
		// and the mouth score of the still as it arrived.
		edits: 0,
		sourceScore: 0,
	};
	if (!imageBytes?.byteLength || !imageRef) return out;
	let detected = null;
	try {
		detected = await detectMouth(imageBytes, { talkingStyle: out.talkingStyle });
	} catch (e) {
		console.warn("[talking_scene] mouth-state failed", e?.message ?? e);
		return out;
	}
	if (detected?.style === "photo" || detected?.style === "stylized") {
		out.talkingStyle = detected.style;
	}
	out.score = Number(detected?.score) || 0;
	out.sourceScore = out.score;
	if (!detected?.open) return out;
	if (typeof runLockedWorkflow !== "function" || typeof writeComfyInput !== "function") {
		return out;
	}
	if (typeof report === "function") report(14, "Closing the start mouth", "closed_still");
	const style = out.talkingStyle === "photo" ? "photo" : "stylized";
	let best = null;
	let bestScore = out.score;
	for (const retry of [false, true]) {
		try {
			out.edits += 1;
			const edited = await runLockedWorkflow({
				name: composeWorkflowName(),
				inputs: {
					image1: imageRef,
					prompt: closedMouthEditPrompt(style, { retry }),
					skipComposeBodyLock: true,
				},
				timeoutMs: STILL_TIMEOUT_MS,
			});
			if (!edited?.bytes?.byteLength) continue;
			let verify = null;
			try {
				verify = await detectMouth(edited.bytes, { talkingStyle: style });
			} catch {
				verify = null;
			}
			const score = Number(verify?.score) || 0;
			if (!best || score < bestScore) {
				best = edited.bytes;
				bestScore = verify ? score : bestScore;
			}
			if (verify && !verify.open) {
				best = edited.bytes;
				bestScore = score;
				break;
			}
		} catch (e) {
			console.warn("[talking_scene] close-mouth edit failed", e?.message ?? e);
		}
	}
	if (typeof freeComfy === "function") {
		try {
			await freeComfy();
		} catch (e) {
			console.warn("[talking_scene] free after close-mouth failed", e?.message ?? e);
		}
	}
	console.log(
		`[talking_scene] close-mouth: ${out.edits} edit(s), score ${out.sourceScore.toFixed(3)} -> ${best ? bestScore.toFixed(3) : "no edit"}`,
	);
	if (!best) return out;
	if (bestScore >= 0.1 && bestScore > out.score * 0.85) {
		console.warn(
			`[talking_scene] close-mouth still looks open (${bestScore.toFixed(2)} from ${out.score.toFixed(2)}); using the edit anyway`,
		);
	}
	const safeId = String(jobId ?? Date.now()).replace(/[^\w-]/g, "").slice(0, 24);
	const name = `closed-start-${safeId || "still"}.png`;
	try {
		await writeComfyInput(name, best);
	} catch (e) {
		console.warn("[talking_scene] close-mouth write failed", e?.message ?? e);
		return out;
	}
	out.image = name;
	out.styleBytes = best;
	out.closedStillBytes = best;
	out.closed = true;
	out.score = bestScore;
	out.argsPatch = applyClosedStartImage({}, name);
	return out;
}

/** How far apart the frames of a stand-up clip are read. */
const STAND_TRACK_STEP_SEC = 0.25;

/**
 * A stand-up clip read frame by frame with the skeleton reader (standUpTrack):
 * whether she rose between the first frames and the last, and where the clip
 * should end if her arms go out after she is up. Null when the reader is not
 * on this box or too little of the clip could be read. About 19 frames for a
 * 5 second clip, on the CPU.
 *
 * @param {Uint8Array | Buffer} bytes
 * @param {number} [durationSec]
 * @param {{
 *   readSample?: (frame: Uint8Array) => Promise<Record<string, unknown> | null>,
 *   extractFrame?: (bytes: Uint8Array | Buffer, opts: { at: number, durationSec: number }) => Promise<Uint8Array>,
 * }} [deps]
 */
export async function readStandUpClip(bytes, durationSec, { readSample = noSkeleton, extractFrame = extractJpegFrame } = {}) {
	const length = Number(durationSec) > 0 ? Number(durationSec) : WAN_MOTION_MAX_SEC;
	const samples = [];
	for (let t = 0; t <= length - 0.3; t += STAND_TRACK_STEP_SEC) {
		let sample = null;
		try {
			sample = await readSample(await extractFrame(bytes, { at: t, durationSec: length }));
		} catch {
			sample = null;
		}
		// No reader at all: stop after the first frames instead of decoding the whole clip for nothing.
		if (!sample && samples.length >= 3 && samples.every((s) => s === null)) return null;
		samples.push(sample ? { t, ...sample } : null);
	}
	const track = standUpTrack(samples, { stepSec: STAND_TRACK_STEP_SEC });
	if (!track) return null;
	return { posture: track.stood ? "upright" : "supported", rise: track.rise, cutSec: track.cutSec, armsOutSec: track.armsOutSec };
}

/**
 * Her own face and clothes at the end of a stand-up. The clip's last frame is
 * touched up by klein from the photo (standUpEndFacePrompt) and Wan draws the
 * clip once more towards it. The touched-up frame is used only when the rest
 * of it is still the frame it was given (photoKeptScore against the last
 * frame), and the second clip is kept only when she stands in it.
 *
 * @param {{
 *   take: { bytes?: Uint8Array | Buffer | null } | null,
 *   photoBytes: Uint8Array | Buffer | null,
 *   durationSec: number,
 *   draw: (seed: number, extra?: Record<string, unknown>) => Promise<{ bytes?: Uint8Array | Buffer | null } | null>,
 *   seed: number,
 *   jobId?: string,
 *   runLockedWorkflow: Function,
 *   writeComfyInput: (name: string, bytes: Uint8Array | Buffer) => Promise<string>,
 *   extractFrame?: Function,
 *   decodeImage?: Function,
 *   readEnd?: Function,
 *   report?: () => void,
 * }} opts
 */
export async function restoreStandUpEnd({
	take,
	photoBytes,
	durationSec,
	draw,
	seed,
	jobId,
	runLockedWorkflow,
	writeComfyInput,
	extractFrame = extractJpegFrame,
	decodeImage = decodeImageBytes,
	readEnd = readStandUpClip,
	report,
}) {
	/** @type {{ take: typeof take, end: null | { restored: boolean, kept?: number, second?: string, skip?: string }, read: StandUpRead | null }} */
	const out = { take, end: null, read: null };
	if (!take?.bytes?.byteLength || !photoBytes?.byteLength || typeof runLockedWorkflow !== "function") return out;
	const safeId = String(jobId ?? "").replace(/[^\w-]/g, "").slice(0, 24) || "still";
	try {
		// Asked by time, a point past the clip's real end comes back as its first frame (job fd2fdc07: 77 frames, 4.81 s).
		const last = await extractFrame(take.bytes, { at: "end", durationSec });
		if (!last?.byteLength) return out;
		const lastName = `stand-last-${safeId}.jpg`;
		const photoName = `stand-who-${safeId}.png`;
		await writeComfyInput(lastName, last);
		await writeComfyInput(photoName, photoBytes);
		const edited = await runLockedWorkflow({
			name: composeWorkflowName(),
			inputs: {
				image1: lastName,
				image2: photoName,
				prompt: standUpEndFacePrompt(),
				skipComposeBodyLock: true,
				skipLightingLock: true,
			},
			timeoutMs: STILL_TIMEOUT_MS,
		});
		if (!edited?.bytes?.byteLength) {
			out.end = { restored: false, skip: "no-end-still" };
			return out;
		}
		const kept = photoKeptScore(resizeRgb(await decodeImage(last), 32, 48), resizeRgb(await decodeImage(edited.bytes), 32, 48));
		const score = Math.round(kept * 1000) / 1000;
		if (kept < PHOTO_KEPT_MIN) {
			console.log(`[talking_scene] stand-up end still redrew the frame (likeness ${score}); the clip stays as drawn`);
			out.end = { restored: false, kept: score, skip: "end-still-redrawn" };
			return out;
		}
		const endName = `stand-end-${safeId}.png`;
		await writeComfyInput(endName, edited.bytes);
		if (typeof report === "function") report();
		const again = await draw(seed, { endImage: endName });
		if (!again?.bytes?.byteLength) {
			out.end = { restored: false, kept: score, skip: "no-second-clip" };
			return out;
		}
		const got = await readEnd(again.bytes, durationSec);
		const read = typeof got === "string" ? { posture: got } : (got ?? null);
		out.end = { restored: read?.posture === "upright", kept: score, second: read?.posture ?? "unread" };
		if (out.end.restored) {
			out.take = again;
			out.read = read;
		}
		console.log(`[talking_scene] stand-up drawn again towards her own face (frame kept ${score}); second clip ended ${out.end.second}`);
	} catch (e) {
		console.warn("[talking_scene] stand-up end restore skipped", e?.message ?? e);
		out.end = { restored: false, skip: "error" };
	}
	return out;
}

/**
 * A stand-up clip is read across its length (readStandUpClip). One whose head
 * did not rise, or whose arms went out as she got up with no settled moment to
 * end on, is drawn once more at a new seed, and the second take is kept only
 * when it reads better: stood over not stood, arms down over arms out. A clip that could not be read is left alone, and so is
 * a take whose seed the caller pinned. `end.cutSec` is where the kept take
 * should stop, when her arms go out after she is up.
 *
 * @typedef {{ posture: string, rise?: number, cutSec?: number | null, armsOutSec?: number | null }} StandUpRead
 * @param {{
 *   first: { bytes?: Uint8Array | Buffer | null } | null,
 *   draw: (seed: number) => Promise<{ bytes?: Uint8Array | Buffer | null } | null>,
 *   seed: number,
 *   pinned?: boolean,
 *   durationSec?: number,
 *   readEnd?: (bytes: Uint8Array | Buffer, durationSec?: number) => Promise<StandUpRead | string | null>,
 *   report?: () => void,
 * }} opts
 */
export async function redrawUnfinishedStandUp({ first, draw, seed, pinned = false, durationSec, readEnd = readStandUpClip, report }) {
	/** @type {{ take: typeof first, end: null | { posture: string, redrawn: boolean, rise?: number, cutSec?: number, armsOutSec?: number, cutApplied?: boolean, first?: string, second?: string, seed?: number, kept?: "first" | "second", error?: string } }} */
	const out = { take: first, end: null };
	if (!first?.bytes?.byteLength) return out;
	/** @returns {Promise<StandUpRead | null>} */
	const read = async (bytes) => {
		const got = await readEnd(bytes, durationSec);
		return typeof got === "string" ? { posture: got } : (got ?? null);
	};
	const note = (end, r) => {
		end.posture = r.posture;
		for (const key of ["rise", "cutSec", "armsOutSec"]) {
			if (r[key] != null) end[key] = r[key];
			else delete end[key];
		}
	};
	let before = null;
	try {
		before = await read(first.bytes);
	} catch (e) {
		console.warn("[talking_scene] stand-up end check skipped", e?.message ?? e);
	}
	if (!before?.posture) return out;
	const end = { posture: before.posture, redrawn: false };
	note(end, before);
	out.end = end;
	// 0 she did not stand, 1 she stood and her arms went out with nowhere to end before them,
	// 2 there is a place to end before they do, 3 they stayed down.
	const grade = (r) =>
		r?.posture !== "upright" ? 0 : r.armsOutSec == null ? 3 : r.cutSec != null ? 2 : 1;
	if (before.posture === "unknown" || grade(before) >= 2 || pinned) return out;
	if (typeof report === "function") report();
	end.redrawn = true;
	end.first = grade(before) === 1 ? "arms-out" : before.posture;
	end.seed = seed;
	end.kept = "first";
	try {
		const again = await draw(seed);
		if (!again?.bytes?.byteLength) {
			end.error = "the second draw returned no clip";
			return out;
		}
		const after = await read(again.bytes);
		end.second = !after?.posture ? "unread" : grade(after) === 1 ? "arms-out" : after.posture;
		if (grade(after) > grade(before)) {
			out.take = again;
			end.kept = "second";
			note(end, after);
		}
		console.log(`[talking_scene] stand-up ended ${end.first}; second take at seed ${seed} ended ${end.second}; kept the ${end.kept}`);
	} catch (e) {
		console.warn("[talking_scene] stand-up redraw failed", e?.message ?? e);
		end.error = String(e?.message ?? e).slice(0, 160);
	}
	return out;
}

/** A seed for the second take: any positive 31-bit integer other than the first. */
export function talkingRerollSeed(firstSeed) {
	const first = Math.floor(Number(firstSeed) || 0);
	const next = (Math.imul(first || 0x9e3779b1, 1664525) + 1013904223) >>> 1;
	return next === first || next === 0 ? first + 1 : next;
}

const TALKING_VERBS =
	/\b(talking|speaking|talks|speaks|said|saying|mouth open)\b/gi;

export function motionPromptForSpeech(prompt, hasSpeech, talkingStyle) {
	const original = String(prompt ?? "").trim();
	if (!hasSpeech) return original;
	const asksHands = /\b(hand|hands|gesture|gestures|wave|waving)\b/i.test(
		original,
	);
	if (talkingStyle === "stylized") {
		let p = original;
		if (!/\b(talking|speaking|talks|speaks|mouth)\b/i.test(p)) {
			p = p ? `${p}, ${STYLIZED_TALKING_SUFFIX}` : STYLIZED_TALKING_SUFFIX;
		}
		if (!asksHands && !HANDS_CLAUSE_RE.test(p)) {
			p = `${p}, ${TALKING_HANDS_SUFFIX}`;
		}
		return p;
	}
	let p = original
		.replace(TALKING_VERBS, "")
		.replace(/,\s*,/g, ",")
		.replace(/\s+/g, " ")
		.replace(/^,\s*|,\s*$/g, "")
		.trim();
	if (!/mouth closed/i.test(p)) {
		p = p ? `${p}, ${TALKING_PLATE_SUFFIX}` : TALKING_PLATE_SUFFIX;
	}
	if (!asksHands && !HANDS_CLAUSE_RE.test(p)) {
		p = `${p}, ${TALKING_HANDS_SUFFIX}`;
	}
	return p;
}

/** Spoken lines, not just a cast row. Empty lines are motion-only. */
export function castHasSpeech(cast = []) {
	return (
		Array.isArray(cast) &&
		cast.some(
			(c) =>
				Array.isArray(c?.lines) &&
				c.lines.some((l) => String(l ?? "").trim()),
		)
	);
}

/**
 * Dual-expert Wan tiers: draft 12 steps, standard 20, final 30 + CFG.
 *
 * `fast`/`full` are the original names for draft/standard and still arrive from
 * older callers and stored rows, so they pass through untouched. With nothing
 * requested, speech gets the extra steps because a talking mouth shows sampler
 * noise that a wide motion shot hides.
 */
export function wanQualityForSpeech(hasSpeech, quality) {
	const q = String(quality ?? "").trim().toLowerCase();
	if (q === "draft" || q === "standard" || q === "final") return q;
	if (q === "fast" || q === "full") return q;
	return hasSpeech ? "full" : "fast";
}

export function normalizeCast(args = {}) {
	let raw = Array.isArray(args.cast) ? [...args.cast] : [];
	const script = typeof args.script === "string" ? args.script.trim() : "";
	if (raw.length === 0 && script) {
		raw = [
			{
				name: String(args.speakerName ?? "character"),
				lines: [script],
				voiceId: args.voiceId,
			},
		];
	}
	const generateDialogue = args.generateDialogue === true;
	return raw.slice(0, 2).map((c, i) => {
		const name = String(c?.name ?? `speaker${i + 1}`);
		let lines = Array.isArray(c?.lines)
			? c.lines.map((l) => String(l)).filter(Boolean)
			: [];
		if (generateDialogue && lines.length === 0) {
			lines = [`Hello, I'm ${name}.`];
		}
		const startSec = Number(c?.startSec);
		return {
			name,
			voiceId: String(c?.voiceId ?? args.voiceId ?? "af_heart"),
			lines,
			hint: c?.hint ?? null,
			startSec: Number.isFinite(startSec) ? Math.max(0, startSec) : null,
			referenceAudioUrl:
				typeof c?.referenceAudioUrl === "string"
					? c.referenceAudioUrl
					: typeof args.referenceAudioUrl === "string"
						? args.referenceAudioUrl
						: null,
			speechUrl:
				typeof c?.speechUrl === "string"
					? c.speechUrl
					: typeof args.speechUrl === "string"
						? args.speechUrl
						: null,
			referenceImage:
				typeof c?.referenceImage === "string" ? c.referenceImage : null,
		};
	});
}

function isCloneVoice(voiceId, refUrl) {
	if (refUrl) return true;
	if (typeof voiceId !== "string") return false;
	if (/^clone:/i.test(voiceId)) return true;
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
		voiceId,
	);
}

function synthOne({ text, voiceId, refAudioPath, outPath, durationSec }) {
	return new Promise((resolve) => {
		const args = [
			join(ROOT, "scripts", "tts-synth.py"),
			"--text",
			text,
			"--voice",
			voiceId,
			"--out",
			outPath,
			"--duration-sec",
			String(durationSec),
		];
		if (refAudioPath) {
			args.push("--ref-audio", refAudioPath);
		}
		const child = spawn("python3", args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, CHATTERBOX_DEVICE: "cpu" },
		});
		trackChild(child);
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
			process.stderr.write(`[tts] ${d}`);
		});
		const timeoutMs = refAudioPath ? 10 * 60_000 : 120_000;
		const t = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			console.warn("[tts] timeout", stderr.slice(-500));
			resolve(false);
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(t);
			if (code !== 0) {
				console.warn("[tts] exit", code, stderr.slice(-800));
			}
			resolve(code === 0);
		});
		child.on("error", (e) => {
			clearTimeout(t);
			console.warn("[tts] spawn", e.message);
			resolve(false);
		});
	});
}

async function downloadRef(url, dest, fetchBytes) {
	if (!url || !fetchBytes) return null;
	try {
		const bytes = await fetchBytes(url);
		await writeFile(dest, bytes);
		return dest;
	} catch {
		return null;
	}
}

/**
 * The cast's speech, placed and mixed into one `durationSec` track. `synth`
 * speaks one line as synthOne does ({ text, voiceId, refAudioPath, outPath,
 * durationSec } -> whether the WAV was written); the desktop app passes its
 * own Kokoro (comfy-jobs-host.ts), a box uses tts-synth.py.
 */
export async function mixCastAudio(cast, durationSec, fetchBytes, speechStartSec = 0, synth = synthOne) {
	if (!cast.length) return silenceWav(durationSec);
	const dir = await mkdtemp(join(tmpdir(), "openreel-tts-"));
	try {
		const parts = [];
		const scripts = [];
		for (let i = 0; i < cast.length; i++) {
			const c = cast[i];
			const text = c.lines.join(" ") || `Hello, I'm ${c.name}.`;
			scripts.push(text);
			const out = join(dir, `${i}.wav`);
			if (c.speechUrl && fetchBytes) {
				try {
					const supplied = await fetchBytes(c.speechUrl);
					if (supplied?.byteLength > 44) {
						const wav = trimLeadingSilence(new Uint8Array(supplied));
						wav.visemeEvents = [];
						wav.visemeSource = "supplied";
						parts.push(wav);
						continue;
					}
				} catch (e) {
					console.warn("[tts] supplied speech failed", e?.message ?? e);
				}
			}
			const ref = c.referenceAudioUrl
				? await downloadRef(c.referenceAudioUrl, join(dir, `${i}-ref.wav`), fetchBytes)
				: null;
			const ok = await synth({
				text,
				voiceId: c.voiceId,
				refAudioPath: ref,
				outPath: out,
				durationSec: Math.min(2, durationSec),
			});
			if (ok) {
				try {
					const rawWav = new Uint8Array(await readFile(out));
					let visemeEvents = [];
					let visemeSource = "";
					try {
						const raw = JSON.parse(await readFile(`${out}.visemes.json`, "utf8"));
						visemeEvents = Array.isArray(raw?.events) ? raw.events : [];
						visemeSource = typeof raw?.source === "string" ? raw.source : "";
					} catch {
						visemeEvents = [];
					}
					const wav = trimLeadingSilence(rawWav);
					const shift = Number(wav.trimmedSec) || 0;
					wav.visemeSource = visemeSource;
					wav.visemeEvents = visemeEvents.map((ev) => ({
						...ev,
						t: Math.max(0, Number(ev.t || 0) - shift),
					}));
					parts.push(wav);
					continue;
				} catch {
					// fall through
				}
			}
			if (isCloneVoice(c.voiceId, c.referenceAudioUrl)) {
				throw new Error(`clone TTS failed for ${c.voiceId}`);
			}
			parts.push(silenceWav(Math.min(2, durationSec)));
		}
		const tracks = [];
		const visemeEvents = [];
		let cursor = speechStartSec;
		for (let i = 0; i < parts.length; i++) {
			const start =
				Number.isFinite(cast[i]?.startSec) && cast[i].startSec != null
					? Math.max(0, Number(cast[i].startSec))
					: cursor;
			tracks.push(placeSpeechInClip(parts[i], durationSec, start));
			for (const ev of parts[i].visemeEvents || []) {
				visemeEvents.push({
					...ev,
					t: Number(ev.t || 0) + start,
				});
			}
			cursor = start + wavDurationSec(parts[i]);
		}
		const mixed = mixWavs(tracks, durationSec);
		mixed.visemeEvents = visemeEvents;
		// Worst source across the cast: one voice silently falling back to the
		// energy heuristic is the failure we want visible, not averaged away.
		mixed.visemeSource =
			["energy", "whisper", "kokoro"].find((s) =>
				parts.some((p) => p.visemeSource === s),
			) ?? "";
		mixed.script = scripts.filter(Boolean).join(" ").trim();
		mixed.spokenSec = cursor;
		return mixed;
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export { shouldSkipWan };

const GLASS_STANDIN_PROMPT =
	"Replace clear or see-through packaging with opaque frosted plastic of the same silhouette. Keep the printed label, cap, and outline. Do not show the background or contents through the container.";

async function buildTrellisMesh(runLockedWorkflow, inputs, timeoutMs) {
	const run = async (plate) =>
		runLockedWorkflow({
			name: "trellis_product",
			inputs: { ...inputs, watertight: true, ...(plate ? { plate } : {}) },
			timeoutMs,
		});
	let result = await run(inputs.plate);
	if (!result?.bytes) {
		throw new Error("TRELLIS produced no mesh");
	}
	let solid = solidifyGlb(result.bytes);
	const median = solid.plate?.foregroundMedian;
	if (solid.husk && median != null && median < 80 && inputs.plate !== "flip") {
		const retry = await run("flip");
		if (retry?.bytes) {
			const again = solidifyGlb(retry.bytes);
			if (!again.husk) {
				result = retry;
				solid = again;
			}
		}
	}
	if (huskRejectsJob(solid, inputs.character === true)) {
		throw new Error("The 3D mesh came out flat. Try a full-body photo on a plain background.");
	}
	return { bytes: solid.bytes, plate: solid.plate ?? null };
}

// Positive wording only: a "no background" prompt draws one (prompt-no-negations).
export const PLAIN_BACKDROP_PROMPT =
	"The same product, unchanged in shape, colour, label and size, centred on a seamless plain light grey studio backdrop, evenly lit, the whole product in view with clear space around it.";

/** For a product the key cannot tell from a light backdrop (trellis_v1.PaleProduct): white on white. */
export const BLACK_BACKDROP_PROMPT =
	"Replace the whole background, floor and shadow included, with one flat, solid, even black colour, edge to edge, like a cut-out pasted on black paper. The product stays exactly as it is: same place, same size, same shape, same label, same colours, its white parts pure white.";

/** Whether the mesh node refused the still because its cutout would lose much of the product. */
export function isPaleProduct(err) {
	return /PaleProduct/.test(err instanceof Error ? err.message : String(err ?? ""));
}

/** The bytes of a Comfy input name or an http URL, or null. */
async function stillBytesOf(image, fetchBytes) {
	if (typeof image === "string" && /^https?:\/\//i.test(image) && fetchBytes) return fetchBytes(image);
	if (typeof image === "string" && image && !image.includes("://")) {
		const { comfyInputDir } = await import("./comfy-runtime.mjs");
		return readFile(join(comfyInputDir(), assertSafeComfyInputName(image)));
	}
	return null;
}

export const CHARACTER_BACKDROP_PROMPT =
	"The same person, unchanged in face, hair, clothes, pose and proportions, full body, standing on a seamless plain light grey studio backdrop, evenly lit, the whole figure in view with clear space around it.";

/**
 * The mesh nodes key a subject off a plain backdrop (trellis_v1.backdrop_mask):
 * U²-Net is gone (D18, its training data has no commercial licence). A photo
 * whose background is not plain gets one first: a character is cut out with
 * MediaPipe's segmenter and put on a plain colour (the person is not redrawn); a
 * product, or a character the segmenter cannot find, is redrawn on one by
 * FLUX.2 klein. Returns the Comfy input to mesh and how it got its backdrop.
 */
export async function ensurePlainBackdrop(image, { runLockedWorkflow, fetchBytes, freeComfy, report, jobId, character = false, matte = subjectMatte, writeInput }) {
	let bytes = null;
	try {
		bytes = await stillBytesOf(image, fetchBytes);
	} catch (e) {
		console.warn("[openreel] backdrop check skipped:", e?.message ?? e);
		return { image, redrawn: false };
	}
	if (!bytes?.byteLength) return { image, redrawn: false };
	if (await matte(bytes, { mode: "backdrop" })) return { image, redrawn: false };
	const stamp = String(jobId ?? Date.now()).replace(/[^\w-]/g, "").slice(0, 24);
	const write = writeInput ?? (await import("./comfy-runtime.mjs")).writeComfyInput;
	if (character) {
		const cut = await matte(bytes, { mode: "person", flatten: true });
		if (cut?.flat?.byteLength) {
			const name = `plain-backdrop-${stamp}.png`;
			await write(name, cut.flat);
			return { image: name, redrawn: false, cutOut: true };
		}
	}
	if (typeof report === "function") report(20, character ? "Putting the character on a plain backdrop…" : "Putting the product on a plain backdrop…", "plain_backdrop");
	const edited = await runLockedWorkflow({
		name: composeWorkflowName(),
		inputs: { image1: image, prompt: character ? CHARACTER_BACKDROP_PROMPT : PLAIN_BACKDROP_PROMPT, skipComposeBodyLock: true },
		timeoutMs: MESH_TIMEOUT_MS,
	});
	if (typeof freeComfy === "function") await freeComfy();
	if (!edited?.bytes?.byteLength) throw new Error("Could not put the product on a plain backdrop. Try a photo on a plain background.");
	const name = `plain-backdrop-${stamp}.png`;
	await write(name, edited.bytes);
	return { image: name, redrawn: true };
}

/** Builds the mesh; a pale product is redrawn from its own photo on black first, once. */
export async function meshOrRedrawOnBlack({ photo, image, build, runLockedWorkflow, freeComfy, report, jobId, writeInput }) {
	try {
		return await build(image);
	} catch (err) {
		if (!isPaleProduct(err)) throw err;
	}
	report(22, "Putting the product on a plain backdrop…", "plain_backdrop");
	const edited = await runLockedWorkflow({
		name: composeWorkflowName(),
		inputs: { image1: photo, prompt: BLACK_BACKDROP_PROMPT, skipComposeBodyLock: true },
		timeoutMs: MESH_TIMEOUT_MS,
	});
	if (typeof freeComfy === "function") await freeComfy();
	if (!edited?.bytes?.byteLength) throw new Error("Could not put the product on a plain backdrop. Try a photo on a darker plain background.");
	const name = `black-backdrop-${String(jobId ?? Date.now()).replace(/[^\w-]/g, "").slice(0, 24)}.png`;
	await (writeInput ?? (await import("./comfy-runtime.mjs")).writeComfyInput)(name, edited.bytes);
	return build(name);
}

export async function runProductMeshJob(job, { runLockedWorkflow, fetchBytes, freeComfy, reportProgress }) {
	const report = (progress, message, phase) => {
		if (typeof reportProgress === "function") {
			const stage = phaseStage(phase);
			reportProgress({
				progress,
				message,
				phase,
				source: "worker",
				...(stage ? { stage } : {}),
			});
		}
	};
	const args = job.args ?? {};
	const clearGlass = args.clearGlass === true;
	let image = args.image ?? args.imageUrl ?? args.initImage;
	let glassStandIn = false;
	if (clearGlass) {
		report(12, "Preparing a solid stand-in for the glass…", "glass_standin");
		const edited = await runLockedWorkflow({
			name: composeWorkflowName(),
			inputs: {
				image1: image,
				prompt: GLASS_STANDIN_PROMPT,
				skipComposeBodyLock: true,
			},
			timeoutMs: MESH_TIMEOUT_MS,
		});
		if (edited?.bytes) {
			const name = `glass-standin-${String(job.jobId ?? Date.now()).replace(/[^\w-]/g, "").slice(0, 24)}.png`;
			const { writeComfyInput } = await import("./comfy-runtime.mjs");
			await writeComfyInput(name, edited.bytes);
			image = name;
			glassStandIn = true;
		}
		if (typeof freeComfy === "function") await freeComfy();
	}
	if (args.skipSourceUpscale !== true) {
		try {
			let srcBytes = null;
			if (typeof image === "string" && /^https?:\/\//i.test(image) && fetchBytes) {
				srcBytes = await fetchBytes(image);
			} else if (typeof image === "string" && image && !image.includes("://")) {
				const { comfyInputDir } = await import("./comfy-runtime.mjs");
				srcBytes = await readFile(join(comfyInputDir(), assertSafeComfyInputName(image)));
			}
			if (srcBytes) {
				report(18, "Sharpening the source still…", "upscale");
				if (typeof freeComfy === "function") await freeComfy();
				const up = await upscaleStillBytes(srcBytes);
				if (!up.skipped && up.bytes?.length) {
					const stamp = String(job.jobId ?? Date.now())
						.replace(/[^\w-]/g, "")
						.slice(0, 24);
					const name = `trellis-up-${stamp}.png`;
					const { writeComfyInput } = await import("./comfy-runtime.mjs");
					await writeComfyInput(name, up.bytes);
					image = name;
				}
			}
		} catch (e) {
			console.log(
				`[openreel] trellis source upscale skipped: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
	const backdrop = await ensurePlainBackdrop(image, { runLockedWorkflow, fetchBytes, freeComfy, report, jobId: job.jobId });
	report(22, "Building the packshot…", "packshot");
	const packed = await meshOrRedrawOnBlack({
		photo: image,
		image: backdrop.image,
		build: (still) => buildTrellisMesh(runLockedWorkflow, { ...args, image: still }, MESH_TIMEOUT_MS),
		runLockedWorkflow,
		freeComfy,
		report,
		jobId: job.jobId,
	});
	// The colours stay as baked. Evening plain cloth and blending the seams are for a character, whose photo is painted
	// over the bake: they turned a plain duck into patches and specks.
	const bytes = compactGlb(dilateGlbAtlases(packed.bytes, { blendSeams: false }).bytes);
	return {
		ok: true,
		bytes,
		contentType: "model/gltf-binary",
		filename: "packshot.glb",
		glassStandIn,
		plate: packed.plate,
		tool: "editor_generate_product_mesh",
	};
}

function foregroundAspect(decoded) {
	const { rgba, width, height } = decoded;
	const cr = rgba[0];
	const cg = rgba[1];
	const cb = rgba[2];
	let minX = width;
	let maxX = 0;
	let minY = height;
	let maxY = 0;
	let n = 0;
	const step = Math.max(1, Math.floor(Math.min(width, height) / 180));
	for (let y = 0; y < height; y += step) {
		for (let x = 0; x < width; x += step) {
			const o = (y * width + x) * 4;
			const d = Math.abs(rgba[o] - cr) + Math.abs(rgba[o + 1] - cg) + Math.abs(rgba[o + 2] - cb);
			if (d < 36) continue;
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			n += 1;
		}
	}
	if (n < 30 || maxY <= minY) return null;
	return (maxX - minX) / (maxY - minY);
}

function meshProfile(bytes) {
	try {
		const { json, bin } = parseGlb(bytes);
		const prim = json.meshes?.[0]?.primitives?.[0];
		const acc = json.accessors?.[prim?.attributes?.POSITION];
		if (!acc) return null;
		const view = json.bufferViews[acc.bufferView];
		const off = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
		const positions = new Float32Array(acc.count * 3);
		const dv = new DataView(bin.buffer, bin.byteOffset + off, positions.length * 4);
		for (let i = 0; i < positions.length; i++) positions[i] = dv.getFloat32(i * 4, true);
		return measureBodyProfile(positions);
	} catch {
		return null;
	}
}

function sideFrameMatches(png, profile) {
	const decoded = decodePng8(png);
	if (!decoded || !profile) return false;
	const aspect = foregroundAspect(decoded);
	if (!aspect || !(profile.depthOverHeight > 0.02)) return false;
	const err = Math.abs(aspect - profile.depthOverHeight) / profile.depthOverHeight;
	const front = Math.max(profile.widthOverHeight, 0.02);
	const frontErr = Math.abs(aspect - profile.widthOverHeight) / front;
	return err < 0.12 && err <= frontErr;
}

async function stillAt(videoBytes, ss) {
	const dir = await mkdtemp(join(tmpdir(), "openreel-turn-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "frame.png");
	try {
		await writeFile(vid, videoBytes);
		await new Promise((resolve, reject) => {
			const child = spawn("ffmpeg", ["-y", "-ss", String(ss), "-i", vid, "-frames:v", "1", out], {
				stdio: "ignore",
			});
			trackChild(child);
			child.on("error", reject);
			child.on("close", (code) => (code === 0 ? resolve() : reject(new Error("ffmpeg"))));
		});
		return await readFile(out);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

/** Two quarter turns from the same still. A frame that changes the body is dropped. */
async function captureQuarterTurns(runLockedWorkflow, sourceImage, meshBytes) {
	const photos = {};
	if (typeof runLockedWorkflow !== "function" || !sourceImage) return photos;
	const profile = meshProfile(meshBytes);
	const turns = [
		[
			"leftPhoto",
			"the same character slowly turns a quarter turn to their left, feet planted, camera locked, full body visible",
		],
		[
			"rightPhoto",
			"the same character slowly turns a quarter turn to their right, feet planted, camera locked, full body visible",
		],
	];
	for (const [key, motionPrompt] of turns) {
		try {
			const clip = await runLockedWorkflow({
				name: "i2v",
				inputs: {
					image: sourceImage,
					motionPrompt,
					durationSec: 5,
					fps: 16,
					turntable: true,
					quality: "full",
				},
				timeoutMs: MESH_TIMEOUT_MS,
			});
			const png = clip?.bytes ? await stillAt(clip.bytes, 4.2) : null;
			if (png && sideFrameMatches(png, profile)) photos[key] = png;
		} catch (e) {
			console.log(`[openreel] texture turn skipped: ${e instanceof Error ? e.message : e}`);
		}
	}
	return photos;
}

export async function runMeshJob(job, { runLockedWorkflow, fetchBytes, freeComfy, reportProgress }) {
	const args = { ...(job.args ?? {}) };
	let image = args.image ?? args.initImage;
	let photoBytes = null;
	if (args.skipSourceUpscale !== true) {
		try {
			let srcBytes = null;
			if (typeof image === "string" && /^https?:\/\//i.test(image) && fetchBytes) {
				srcBytes = await fetchBytes(image);
			} else if (typeof image === "string" && image && !image.includes("://")) {
				const { comfyInputDir } = await import("./comfy-runtime.mjs");
				srcBytes = await readFile(join(comfyInputDir(), assertSafeComfyInputName(image)));
			}
			if (srcBytes) {
				photoBytes = srcBytes;
				if (typeof reportProgress === "function") {
					reportProgress({
						progress: 18,
						message: "Sharpening the source still…",
						phase: "upscale",
						source: "worker",
					});
				}
				if (typeof freeComfy === "function") await freeComfy();
				const up = await upscaleStillBytes(srcBytes);
				if (!up.skipped && up.bytes?.length) {
					// Keep TRELLIS on the small still (low-res + watertight is the
					// better silhouette). The sharp still is only the atlas paint.
					photoBytes = up.bytes;
				}
			}
		} catch (e) {
			console.log(
				`[openreel] character source upscale skipped: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
	if (typeof reportProgress === "function") {
		reportProgress({
			progress: 22,
			message: "Building the character…",
			phase: "packshot",
			source: "worker",
		});
	}
	const backdrop = await ensurePlainBackdrop(image, {
		runLockedWorkflow,
		fetchBytes,
		freeComfy,
		jobId: job.jobId,
		character: true,
		report: (progress, message, phase) =>
			typeof reportProgress === "function" && reportProgress({ progress, message, phase, source: "worker" }),
	});
	image = backdrop.image;
	const result = await buildTrellisMesh(
		runLockedWorkflow,
		{ ...args, image, character: true, watertight: true },
		MESH_TIMEOUT_MS,
	);
	if (typeof reportProgress === "function") {
		reportProgress({
			progress: 86,
			message: "Shaping the body…",
			phase: "shape",
			stage: "polishing",
			source: "worker",
		});
	}
	if (!photoBytes) {
		const img = job.args?.image ?? job.args?.initImage;
		if (typeof img === "string" && /^https?:\/\//i.test(img) && fetchBytes) {
			try {
				photoBytes = await fetchBytes(img);
			} catch {
				photoBytes = null;
			}
		}
	}
	if (typeof freeComfy === "function") {
		try {
			await freeComfy();
		} catch (e) {
			console.log(
				`[openreel] free before texture turns failed: ${e instanceof Error ? e.message : e}`,
			);
		}
	}
	let sidePhotos = {};
	if (typeof reportProgress === "function") {
		reportProgress({
			progress: 90,
			message: "Checking the sides…",
			phase: "turns",
			stage: "polishing",
			source: "worker",
		});
	}
	try {
		sidePhotos = await captureQuarterTurns(runLockedWorkflow, image, result.bytes);
	} catch (e) {
		console.log(`[openreel] texture turn skipped: ${e instanceof Error ? e.message : e}`);
	}
	if (typeof reportProgress === "function") {
		reportProgress({
			progress: 94,
			message: "Rigging the character…",
			phase: "rig",
			stage: "polishing",
			source: "worker",
		});
	}
	const post = await postprocessMeshGlb(result.bytes, {
		photoBytes,
		leftPhoto: sidePhotos.leftPhoto,
		rightPhoto: sidePhotos.rightPhoto,
	});
	return {
		ok: true,
		bytes: post.bytes,
		contentType: "model/gltf-binary",
		filename: "mesh.glb",
		visemeMorphs: post.visemeMorphs,
		faceMorphs: post.faceMorphs,
		rigged: post.rigged,
		animations: post.animations,
		bodyProfile: post.bodyProfile,
		plate: result.plate,
		tool: "editor_generate_mesh",
	};
}

/** Comfy caches LoadVideo / TalkingHead by filename. Stamp with job id. */
export function talkingInputNames(jobId) {
	const stamp =
		String(jobId ?? "")
			.replace(/[^\w-]/g, "")
			.slice(0, 36) || `t${Date.now()}`;
	return { video: `scene-${stamp}.mp4`, audio: `speech-${stamp}.wav` };
}

/**
 * A `synthSpeech` that writes the WAV or throws (interview-job.mjs's seam, the
 * desktop's hostSynthSpeech) as mixCastAudio's synth, which answers whether it
 * wrote one.
 */
function synthFrom(synthSpeech) {
	if (typeof synthSpeech !== "function") return synthOne;
	return async (line) => {
		try {
			await synthSpeech(line);
			return true;
		} catch (e) {
			console.warn("[tts]", e?.message ?? e);
			return false;
		}
	};
}

export async function runSceneJob(job, { runLockedWorkflow, fetchBytes, writeComfyInput, freeComfy, reportProgress, synthSpeech }) {
	const report = (progress, message, phase) => {
		if (typeof reportProgress === "function") {
			const stage = phaseStage(phase);
			reportProgress({
				progress,
				message,
				phase,
				source: "worker",
				...(stage ? { stage } : {}),
			});
		}
	};
	report(8, "Preparing the scene", "prepare");
	try {
		armRecipeSidecar(job.jobId ?? "scene");
	} catch {
		// The note is optional. A failed sidecar must not fail the scene.
	}
	const args = await stillFromContinueFrom(job.args ?? {}, fetchBytes, writeComfyInput);
	// Shot-change replaces args.endImage with a Comfy filename. Keep the caller's
	// URL so the recipe does not store a name that only exists on this box.
	const callerEndImage =
		typeof args.endImage === "string" && /^https?:\/\//i.test(args.endImage)
			? args.endImage
			: "";
	const cast = normalizeCast(args);
	const hasSpeech = castHasSpeech(cast);
	// A speaking clip may run to S2V's four chunks; a silent one stays within Wan's 12 s.
	let durationSec = clampDurationSec(args.durationSec, defaultSceneDurationSec(args), hasSpeech ? S2V_MAX_SEC : 12);
	const speechStartSec = clampSpeechStartSec(
		durationSec,
		args.speechStartSec ?? args.padBeforeSec,
	);
	const fps = Math.min(30, Math.max(8, Math.round(Number(args.fps) || 16)));
	let talkingStyle = parseTalkingStyleArg(args.talkingStyle);
	let videoBytes = null;
	let contentType = "video/mp4";
	let mode = "i2v";
	let closedStillUsed = false;
	let mouthEdits = 0;
	let mouthScore = null;
	let closedStillBytes = null;
	let styleBytes = null;

	// A saved plate or clip was for re-lip-syncing without Wan (MuseTalk,
	// removed 2026-12-03). S2V draws mouth and motion together, so a speaking
	// scene draws again from its still, and one with only a clip is refused.
	const plateUrl = hasSpeech ? null : httpUrl(args.wanPlateUrl);
	const clipUrl = hasSpeech ? null : httpUrl(args.videoUrl);
	if (hasSpeech && httpUrl(args.videoUrl) && !sceneImageRef(args)) throw new Error(LIP_SYNC_CLIP_RETIRED);
	const existingVideo = plateUrl || clipUrl;
	const existingIsPlate = Boolean(plateUrl);
	if (hasSpeech && !existingVideo && fetchBytes && writeComfyInput) {
		const imageRef =
			[args.image, args.startFrameUrl, args.startImageUrl, args.imageUrl].find(
				(u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()),
			) ?? sceneImageRef(args);
		if (imageRef) {
			try {
				const localStill = imageRef.startsWith("/") || imageRef.includes("\\");
				const stillBytes =
					/^https?:\/\//i.test(imageRef) || localStill ? await fetchBytes(imageRef) : null;
				if (stillBytes?.byteLength && talkingStyle === "auto") {
					try {
						const detected = await detectStillMouth(stillBytes, {
							talkingStyle: "auto",
						});
						if (detected?.style === "photo" || detected?.style === "stylized") {
							talkingStyle = detected.style;
						}
					} catch (e) {
						console.warn("[talking_scene] style detect skipped", e?.message ?? e);
					}
				}
				if (talkingStyle !== "stylized" && stillBytes?.byteLength) {
					const closed = await ensureClosedTalkingStill({
						imageBytes: stillBytes,
						imageRef,
						talkingStyle,
						jobId: job.jobId,
						runLockedWorkflow,
						writeComfyInput,
						freeComfy,
						report,
					});
					if (closed.talkingStyle === "photo" || closed.talkingStyle === "stylized") {
						talkingStyle = closed.talkingStyle;
					}
					mouthEdits = closed.edits;
					if (closed.closed && closed.argsPatch) {
						Object.assign(args, closed.argsPatch);
						mouthScore = {
							before: Math.round(closed.sourceScore * 1000) / 1000,
							after: Math.round(closed.score * 1000) / 1000,
						};
						closedStillUsed = true;
						closedStillBytes = closed.closedStillBytes;
					}
					if (closed.styleBytes?.byteLength) styleBytes = closed.styleBytes;
				}
			} catch (e) {
				console.warn("[talking_scene] start stills skipped", e?.message ?? e);
			}
		}
	}
	let motionPrompt = motionPromptForSpeech(
		defaultMotionPrompt(args),
		hasSpeech,
		talkingStyle,
	);

	// An end frame is only ever the caller's own (endImage) or a drawn stand-up
	// still below. A still drawn for every hop (`endAnchor`) was measured worse on
	// build, motion and time under Qwen, and under klein it came back slim and bare
	// from the waist down with the clip dissolving into it (job 934ff30c,
	// 2026-11-18), so the argument is no longer read.
	let anchorStillBytes = null;

	// A pose the start frame cannot reach is a different problem from a position
	// within the frame, and it is the one case where a generated end still is the
	// only thing that works: Wan animates the shot it is handed and never
	// reframes, so "she stands up" over an overhead bed close-up moves the face
	// and leaves her lying down. Narrow by construction — a pose-change verb over
	// a seated/recumbent start still, verified standing before Wan sees it — so a
	// plain walk from a standing still keeps the path measured above.
	let shotChangeUsed = false;
	let shotChangeUnverified = false;
	let shotChangeSkip = null;
	let shotChangeDraws = 0;
	let shotChangeRead = null;
	// First choice: a start with room to stand in, and no end frame. The drawn
	// standing still is what is left when that cannot be made or checked.
	let standUpStart = null;
	let standRoom = null;
	if (
		!args.endImage &&
		typeof args.image === "string" &&
		args.image.trim() &&
		args.backend !== "t2v" &&
		!existingVideo
	) {
		standRoom = await buildRoomToStandStart({
			imageRef: args.image,
			imageBytes: closedStillBytes,
			motionPrompt,
			appearance: args.appearance,
			jobId: job.jobId,
			runLockedWorkflow,
			writeComfyInput,
			fetchBytes,
			report,
		});
		if (standRoom.name || standRoom.hasRoom) {
			standUpStart = standRoom.name ? "wide-still" : "as-given";
			if (standRoom.name) {
				Object.assign(args, applyClosedStartImage({}, standRoom.name));
				anchorStillBytes = standRoom.bytes;
			}
			motionPrompt = `${motionPrompt} ${STAND_UP_MOTION}`.trim();
			// Two seconds is a shift on the seat; standing up takes Wan's full motion length.
			if (args.durationSec == null) durationSec = WAN_MOTION_MAX_SEC;
		}
	}
	// Sitting up is drawn from the photo as given, at Wan's full motion length: in 2 s she only shifts (job bdd56c60), in 5 s she sits up (job ffbc0f72).
	if (!standUpStart && !hasSpeech && args.durationSec == null && SIT_UP_RE.test(motionPrompt)) {
		durationSec = WAN_MOTION_MAX_SEC;
	}
	if (
		!standUpStart &&
		!["no-intent", "already-upright", "no-image"].includes(standRoom?.skip ?? "") &&
		!args.endImage &&
		typeof args.image === "string" &&
		args.image.trim() &&
		args.backend !== "t2v" &&
		!existingVideo
	) {
		const shot = await buildShotChangeStill({
			imageRef: args.image,
			imageBytes: closedStillBytes,
			motionPrompt,
			appearance: args.appearance,
			jobId: job.jobId,
			runLockedWorkflow,
			writeComfyInput,
			fetchBytes,
			report,
		});
		if (shot?.name) {
			args.endImage = shot.name;
			anchorStillBytes = shot.bytes;
			shotChangeUsed = true;
			shotChangeUnverified = shot.unverified === true;
		} else {
			shotChangeSkip = shot?.skip ?? "skipped";
		}
		// The fallback travels from a close start to a wide end still: 2 seconds
		// dissolves between them, 5 at least shows her rising (job 603fa798).
		if (shot?.name && args.durationSec == null) durationSec = WAN_MOTION_MAX_SEC;
		shotChangeDraws = Number(shot?.draws) || 0;
		shotChangeRead = { before: postureNote(shot?.before), after: postureNote(shot?.after) };
	}

	// Synthesize before Wan, not after, so num_frames follows the line instead
	// of the requested clip length. Wan used to render the full durationSec and
	// the trim below threw the tail away — on a 5s scene carrying 2.5s of
	// narration that is about half the sampling, spent on frames nobody sees.
	// TTS runs on CPU, so it costs the same wall clock wherever it sits.
	// The speech is mixed with room for S2V's longest clip, then the clip takes
	// the line's own length (s2vDurationForSpeech), so a line past the scene's
	// default 5 s plays whole: S2V goes on in more chunks.
	let speech = null;
	let audio = null;
	if (hasSpeech) {
		report(73, "Generating voiceover", "tts");
		speech = await mixCastAudio(cast, Math.max(durationSec, S2V_MAX_SEC), fetchBytes, speechStartSec, synthFrom(synthSpeech));
		report(74, "Voiceover ready", "tts_ready");
	}
	const spokenSec = Number(speech?.spokenSec);
	const fitted = speech
		? s2vDurationForSpeech(durationSec, spokenSec, speechTailSec(args))
		: wanDurationForSpeech(durationSec, spokenSec, speechTailSec(args));
	if (fitted !== durationSec) {
		console.log(
			`[talking_scene] clip ${durationSec.toFixed(2)}s -> ${fitted.toFixed(2)}s (speech ${spokenSec.toFixed(2)}s)`,
		);
		durationSec = fitted;
	}
	if (speech) {
		// The track as long as the clip: S2V (and the desktop's chunk plan) read its length.
		const fittedSpeech = padTrimPcm16Wav(speech, durationSec);
		for (const key of ["visemeEvents", "visemeSource", "script", "spokenSec"]) fittedSpeech[key] = speech[key];
		speech = fittedSpeech;
		audio = speech;
	}

	// Echoed back so a take can be reproduced. 0 lets the node draw its own,
	// which is only reproducible once it reports what it picked.
	const rawSeed = Number(args.seed);
	const renderSeed =
		Number.isFinite(rawSeed) && rawSeed > 0 ? Math.floor(rawSeed) : 0;
	let renderQuality = null;
	let s2vUsed = false;
	let standUpEnd = null;
	let standUpFirstRecipe = null;
	let standUpOpening = null;
	const drawSpeakingPlate = async () => {
		const drawAt = (seed, extra = null) =>
			runLockedWorkflow({
				name: "i2v",
				inputs: { ...args, motionPrompt, durationSec, fps, quality: renderQuality, seed, ...(extra ?? {}) },
				timeoutMs: SCENE_TIMEOUT_MS,
			});
		let take = await drawAt(renderSeed);
		if (standUpStart && take?.bytes?.byteLength) {
			// Does she end on her feet? Then open on the photo's framing and pull back to the wide shot.
			const recipe = peekRecipeSidecar();
			const ended = await redrawUnfinishedStandUp({
				first: take,
				draw: drawAt,
				seed: talkingRerollSeed(Date.now() + 1),
				pinned: renderSeed > 0,
				durationSec,
				report: () => report(72, "Drawing the stand-up again for a cleaner finish", "motion_reroll"),
			});
			standUpEnd = ended.end;
			if (ended.end?.redrawn && ended.end.kept === "first") standUpFirstRecipe = recipe;
			take = ended.take;
			// Wan redraws her as she rises: the clip is drawn once more towards its own last frame with her face put back.
			if (ended.end?.posture === "upright" && standRoom?.photo) {
				const restored = await restoreStandUpEnd({
					take,
					photoBytes: standRoom.photo,
					durationSec,
					draw: drawAt,
					seed: talkingRerollSeed(Date.now() + 2),
					jobId: job.jobId,
					runLockedWorkflow,
					writeComfyInput,
					report: () => report(74, "Drawing the stand-up again with her own face at the end", "motion_reroll"),
				});
				if (restored.end) standUpEnd.endFace = restored.end;
				if (restored.end?.restored && restored.read) {
					take = restored.take;
					standUpEnd.rise = restored.read.rise;
					standUpEnd.cutSec = restored.read.cutSec ?? null;
					standUpEnd.armsOutSec = restored.read.armsOutSec ?? null;
				}
			}
			// She is up and then her arms go out: a silent clip nobody gave a length ends before they do.
			const cut = Number(standUpEnd?.cutSec);
			if (cut > 0 && cut < durationSec - 0.4 && !hasSpeech && args.durationSec == null) {
				try {
					const trimmed = await trimMp4(take.bytes, cut);
					if (trimmed?.byteLength) {
						take = { ...take, bytes: trimmed };
						durationSec = cut;
						standUpEnd.cutApplied = true;
					}
				} catch (e) {
					console.warn("[talking_scene] stand-up trim skipped", e?.message ?? e);
				}
			}
			if (standRoom?.rect) {
				try {
					const opened = await pullBackFromPhoto(take.bytes, standRoom.rect, fps, standRoom.photo);
					if (opened?.byteLength && opened !== take.bytes) {
						take = { ...take, bytes: opened };
						standUpOpening = "pull-back";
					}
				} catch (e) {
					console.warn("[talking_scene] opening pull-back skipped", e?.message ?? e);
				}
			}
		}
		return take;
	};

	if (existingVideo && fetchBytes) {
		report(70, "Using the existing clip", "motion_ready");
		videoBytes = await fetchBytes(existingVideo);
		if (!videoBytes?.byteLength) {
			throw new Error(`videoUrl returned no bytes (${existingVideo.slice(0, 80)})`);
		}
		mode = "i2v";
	} else if (hasSpeech) {
		// Wan 2.2 S2V draws every speaking still: motion and lip-sync in one
		// audio-conditioned pass (D14, 2026-12-03; MuseTalk is gone). A close-up
		// with no motion asked keeps the idle prompt, not S2V's default walk.
		// A failed pass fails the hop: there is no second lip-sync to fall back on.
		if (!speech || !writeComfyInput) throw new Error("A speaking scene needs its speech written for ComfyUI.");
		const still = sceneImageRef(args);
		if (!still) throw new Error(SPEAKING_NEEDS_STILL);
		if (callerEndImage) throw new Error(SPEAKING_NO_END_IMAGE);
		renderQuality = wanQualityForSpeech(hasSpeech, args.quality);
		const names = talkingInputNames(job.jobId ?? args.jobId);
		const audioPath = await writeComfyInput(names.audio, speech);
		const s2v = await runLockedWorkflow({
			name: "talking_s2v",
			inputs: {
				...args,
				image: still,
				audioPath,
				motionPrompt: shouldSkipWan({ ...args, motionPrompt }) ? SPEAKING_IDLE_PROMPT : motionPrompt,
				durationSec,
				fps,
				quality: renderQuality,
				seed: renderSeed,
			},
			// One S2V chunk per 5 s of line, each about as long as a whole short scene.
			timeoutMs: SCENE_TIMEOUT_MS * Math.max(1, Math.ceil(durationSec / WAN_MOTION_MAX_SEC)),
		});
		videoBytes = s2v?.bytes ?? null;
		contentType = s2v?.contentType ?? contentType;
		if (!videoBytes?.byteLength) throw new Error("Wan S2V finished without a video.");
		mode = "talking_scene";
		s2vUsed = true;
		report(72, "Motion clip ready", "motion_ready");
	} else if (shouldSkipWan({ ...args, motionPrompt }) && fetchBytes && typeof args.image === "string") {
		if (cast.length > 0) {
			try {
				const i2v = await runLockedWorkflow({
					name: "i2v",
					inputs: {
						...args,
						motionPrompt: SPEAKING_IDLE_PROMPT,
						durationSec,
						fps: 16,
						framing: args.framing || "close",
						quality: "full",
					},
					timeoutMs: SCENE_TIMEOUT_MS,
				});
				videoBytes = i2v?.bytes ?? null;
				contentType = i2v?.contentType ?? contentType;
			} catch (e) {
				console.warn("[talking_scene] speaking idle I2V failed", e?.message ?? e);
			}
		}
		if (!videoBytes) {
			const img = await fetchBytes(args.image);
			videoBytes = await stillHoldMp4(img, durationSec, 25);
			mode = "still_hold";
		}
		report(70, "Motion clip ready", "motion_ready");
	} else {
		renderQuality = wanQualityForSpeech(hasSpeech, args.quality);
		const i2v = await drawSpeakingPlate();
		videoBytes = i2v?.bytes ?? null;
		contentType = i2v?.contentType ?? contentType;
		report(72, "Motion clip ready", "motion_ready");
	}

	let plateCutSec = null;
	let wanPlateBytes = null;
	const startImage =
		[args.image, args.startFrameUrl, args.startImageUrl, args.imageUrl].find(
			(u) => typeof u === "string" && /^https?:\/\//i.test(u),
		) ?? null;
	if (!styleBytes && startImage && fetchBytes) {
		try {
			styleBytes = await fetchBytes(startImage);
		} catch (e) {
			console.warn("[talking_scene] style still skipped", e?.message ?? e);
		}
	}
	if (hasSpeech && videoBytes && styleBytes?.byteLength && talkingStyle !== "stylized") {
		try {
			// Photo only: ~200ms closed start. Stylized paints the still
			// mouth in overlay — the full-hop FFmpeg hold hangs and skips.
			videoBytes = await holdClosedStart(videoBytes, styleBytes, 0.2);
		} catch (e) {
			console.warn("[talking_scene] closed-plate hold skipped", e?.message ?? e);
		}
	}
	if (videoBytes && (!existingVideo || existingIsPlate) && !s2vUsed) {
		// Captured before the trim below, so the plate runs past where the
		// delivered clip ends. plateCutSec records where that cut lands.
		//
		// Not stored for S2V: a plate exists so reuseMotion can re-lip-sync
		// without re-running Wan, and an S2V take has no separable mouth pass
		// to redo — re-syncing it means generating it again.
		wanPlateBytes = videoBytes;
	}
	// Still needed after the pre-fit above: Wan quantizes num_frames (4n+1), and
	// the existingVideo path never went through Wan at all, so the clip on hand
	// can still run past the line.
	if (hasSpeech && speech && videoBytes && talkingStyle !== "stylized") {
		const spoken = Number(speech.spokenSec);
		if (spoken > 0.25) {
			const cut = Math.min(durationSec, spoken + speechTailSec(args));
			try {
				videoBytes = await trimMp4(videoBytes, cut);
				durationSec = cut;
				plateCutSec = cut;
			} catch (e) {
				console.warn("[talking_scene] trim to speech skipped", e?.message ?? e);
			}
		}
	}
	// The next hop starts from this frame, so take it from the Wan plate rather
	// than the delivered clip: the delivered clip carries the mouth overlay, and
	// feeding a composited mouth back in is what compounds into invented detail
	// by hop 5. The plate is untrimmed, so seek to where the trim cut landed
	// instead of its end, or the next hop starts ahead of the visible cut.
	let lastFrameBytes = null;
	const anchorSource = wanPlateBytes || videoBytes;
	if (anchorSource) {
		const seekPlate = wanPlateBytes && plateCutSec && plateCutSec > 0.05;
		try {
			lastFrameBytes = await extractJpegFrame(
				anchorSource,
				seekPlate
					? { at: Math.max(0, plateCutSec - 0.05), durationSec }
					: { from: "end" },
			);
		} catch (e) {
			console.warn("[talking_scene] last frame extract failed", e?.message ?? e);
		}
	}
	if (!lastFrameBytes && videoBytes && anchorSource !== videoBytes) {
		try {
			lastFrameBytes = await extractJpegFrame(videoBytes, { from: "end" });
		} catch (e) {
			console.warn("[talking_scene] last frame extract failed", e?.message ?? e);
		}
	}

	let chosenBed = null;
	if (hasSpeech && videoBytes && wavDurationSec(speech) > 0) {
		try {
			let framePath = null;
			const frameDir = await mkdtemp(join(tmpdir(), "openreel-bed-frame-"));
			try {
				const jpeg = lastFrameBytes ?? (await extractJpegFrame(videoBytes));
				framePath = join(frameDir, "frame.jpg");
				await writeFile(framePath, jpeg);
			} catch {
				framePath = null;
			}
			const picked = resolveAmbientBed({
				bed: args.bed,
				prompt: motionPrompt,
				imagePath: framePath,
				closeUp: args.closeUp === true,
			});
			if (picked?.id) chosenBed = picked.id;
			if (picked.path && picked.id !== "none") {
				audio = await mixSpeechWithBed(speech, picked.path, durationSec);
				console.log(`[talking_scene] ambient bed ${picked.id} (${picked.source})`);
			}
			await rm(frameDir, { recursive: true, force: true }).catch(() => {});
		} catch (e) {
			console.warn("[talking_scene] ambient bed skipped", e?.message ?? e);
		}
		try {
			report(90, "Mixing audio", "mux");
			videoBytes = await muxVideoAudio(videoBytes, audio);
			contentType = "video/mp4";
			report(96, "Finishing", "finish");
		} catch {
			// keep video without mux
			report(96, "Finishing", "finish");
		}
	} else {
		report(96, "Finishing", "finish");
	}

	const {
		activeWanAttention,
		activeWanScheduler,
		activeWanEndLatentStrength,
		activeWanQuant,
		activeWanWeights,
	} = await import("./comfy-runtime.mjs");

	let sidecar = null;
	try {
		sidecar = takeRecipeSidecar();
	} catch {
		sidecar = null;
	}
	if (standUpFirstRecipe) sidecar = standUpFirstRecipe;
	const sideSeed = Number(sidecar?.seed);
	const echoedSeed =
		Number.isFinite(sideSeed) && sideSeed > 0 ? Math.floor(sideSeed) : renderSeed;
	const sideWidth = Number(sidecar?.width);
	const sideHeight = Number(sidecar?.height);
	const hasSideSize =
		Number.isFinite(sideWidth) &&
		sideWidth >= 16 &&
		Number.isFinite(sideHeight) &&
		sideHeight >= 16;
	const scheduler = activeWanScheduler();
	const recordedScheduler =
		typeof args.__recordedScheduler === "string" ? args.__recordedScheduler.trim() : "";
	const schedulerNote =
		recordedScheduler && recordedScheduler !== scheduler
			? `This box sampled with ${scheduler}; the original take used ${recordedScheduler}.`
			: undefined;
	const motionText =
		typeof args.motionPrompt === "string" ? args.motionPrompt : "";
	const generationRecipe = {
		kind:
			typeof sidecar?.kind === "string" && sidecar.kind
				? sidecar.kind
				: "i2v",
		...(echoedSeed ? { seed: echoedSeed } : {}),
		...(hasSideSize ? { width: sideWidth, height: sideHeight } : {}),
		...(hasSideSize
			? {
					ratio:
						sideWidth === sideHeight ? "1:1" : sideWidth > sideHeight ? "16:9" : "9:16",
				}
			: {}),
		...(Number(sidecar?.steps) > 0 ? { steps: Number(sidecar.steps) } : {}),
		...(sidecar?.cfg != null && Number.isFinite(Number(sidecar.cfg))
			? { cfg: Number(sidecar.cfg) }
			: {}),
		...(renderQuality ? { quality: renderQuality } : {}),
		fps,
		durationSec,
		attention: activeWanAttention(),
		scheduler: activeWanScheduler(),
		...(schedulerNote ? { schedulerNote } : {}),
		...(motionText ? { prompt: motionText } : {}),
		...(typeof args.image === "string" && args.image ? { image: args.image } : {}),
		...(callerEndImage ? { endImage: callerEndImage } : {}),
		...(chosenBed ? { bed: chosenBed } : {}),
		...(typeof args.replayOf === "string" && args.replayOf
			? { replayOf: args.replayOf }
			: {}),
		...(activeWanQuant() ? { quant: activeWanQuant() } : {}),
		...(activeWanWeights() ? { weights: activeWanWeights() } : {}),
	};

	return {
		ok: true,
		bytes: videoBytes,
		contentType,
		filename: "scene.mp4",
		durationSec,
		mode,
		voiceId: cast[0]?.voiceId ?? (typeof args.voiceId === "string" ? args.voiceId : "af_heart"),
		cast: cast.map((c) => ({ name: c.name, voiceId: c.voiceId })),
		tool: job.tool,
		lastFrameBytes,
		...(wanPlateBytes ? { wanPlateBytes } : {}),
		...(talkingStyle && talkingStyle !== "auto" ? { talkingStyle } : {}),
		...(closedStillUsed ? { mouthClosed: true } : {}),
		...(mouthEdits > 0 ? { mouthEdits } : {}),
		...(mouthScore ? { mouthScore } : {}),
		...(closedStillBytes ? { closedStillBytes } : {}),
		...(echoedSeed ? { seed: echoedSeed } : {}),
		...(hasSideSize ? { width: sideWidth, height: sideHeight } : {}),
		generationRecipe,
		...(anchorStillBytes ? { anchorStillBytes } : {}),
		...(renderQuality
			? {
					generationParams: {
						quality: renderQuality,
						fps,
						durationSec,
						attention: activeWanAttention(),
						scheduler: activeWanScheduler(),
						// A generated standing end frame is the difference between
						// "Wan ignored the prompt" and "Wan was handed the pose",
						// so a take has to say which one it was.
						...(shotChangeUsed ? { shotChange: true } : {}),
						...(shotChangeUnverified ? { shotChangeUnverified: true } : {}),
						...(shotChangeSkip ? { shotChangeSkip } : {}),
						...(shotChangeDraws ? { shotChangeDraws } : {}),
						...(shotChangeDraws && shotChangeRead ? { shotChangeRead } : {}),
						...(standUpStart ? { standUpStart } : {}),
						...(standRoom?.draws ? { standRoomDraws: standRoom.draws } : {}),
						...(standRoom?.drawn ? { standRoomDrawn: standRoom.drawn } : {}),
						...(standRoom?.kept != null ? { standRoomLikeness: standRoom.kept } : {}),
						...(standRoom?.pasted ? { standRoomPhotoKept: true } : {}),
						...(standUpOpening ? { standUpOpening } : {}),
						...(standUpEnd ? { standUpEnd } : {}),
						...(standRoom?.framing ? { standRoomFraming: standRoom.framing } : {}),
						...(!standUpStart && standRoom?.skip && !["no-intent", "no-image"].includes(standRoom.skip)
							? { standRoomSkip: standRoom.skip }
							: {}),
						// Omitted unless overridden: empty means the shipped
						// fp8_scaled weights, and recording "" on every take
						// would read as a missing value rather than a default.
						...(activeWanQuant() ? { quant: activeWanQuant() } : {}),
						...(activeWanWeights() ? { weights: activeWanWeights() } : {}),
						// Only meaningful when an end frame was actually supplied.
						...(args.endImage
							? { endLatentStrength: activeWanEndLatentStrength() }
							: {}),
						...(speech?.visemeSource ? { visemeSource: speech.visemeSource } : {}),
						...(echoedSeed ? { seed: echoedSeed } : {}),
						...(hasSideSize ? { width: sideWidth, height: sideHeight } : {}),
						...(Number(sidecar?.steps) > 0 ? { steps: Number(sidecar.steps) } : {}),
						...(sidecar?.cfg != null && Number.isFinite(Number(sidecar.cfg))
							? { cfg: Number(sidecar.cfg) }
							: {}),
						...(schedulerNote ? { schedulerNote } : {}),
						generationRecipe,
					},
				}
			: {}),
	};
}
