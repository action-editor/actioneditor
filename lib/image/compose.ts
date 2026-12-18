/**
 * Multi-ref still compose (FLUX.2 klein 4B): size presets, snap, and
 * prompt/image parsing shared by the storyboard UI and the worker job.
 */

import {
	classifyComposePoseRisk,
	shouldSkipComposeBodyLock,
} from "../ai-content/compose-pose-risk";
import { isChildRelatedPrompt } from "./gen";

export {
	classifyComposePoseRisk,
	composeMeshActionForRisk,
	composePoseDeferMessage,
	isComposePoseDeferral,
	shouldDeferComposeForPose,
	shouldSkipComposeBodyLock,
} from "../ai-content/compose-pose-risk";

export const COMPOSE_MAX_IMAGES = 6;
export const COMPOSE_MIN_DIM = 256;
export const COMPOSE_MAX_DIM = 1536;
export const COMPOSE_ALIGN = 16;
/** Stay near 1MP: klein's native scale, and what a 3090 draws in ~8 s. */
export const COMPOSE_MAX_PIXELS = 1328 * 1328;
export const COMPOSE_DEFAULT_SIZE = { width: 768, height: 1024 } as const;

export type ComposeSizePreset = {
	id: string;
	label: string;
	width: number;
	height: number;
};

/** Common social / product stills. Custom is the leftover when W×H match none. */
export const COMPOSE_SIZE_PRESETS: readonly ComposeSizePreset[] = [
	{ id: "9:16", label: "9:16", width: 768, height: 1344 },
	{ id: "2:3", label: "2:3", width: 768, height: 1152 },
	{ id: "4:5", label: "4:5", width: 832, height: 1040 },
	{ id: "3:4", label: "3:4", width: 768, height: 1024 },
	{ id: "1:1", label: "1:1", width: 1024, height: 1024 },
	{ id: "3:2", label: "3:2", width: 1152, height: 768 },
	{ id: "4:3", label: "4:3", width: 1024, height: 768 },
	{ id: "16:9", label: "16:9", width: 1344, height: 768 },
	{ id: "21:9", label: "21:9", width: 1344, height: 576 },
];

export function snapComposeDim(raw: unknown, fallback: number = COMPOSE_DEFAULT_SIZE.width): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallback;
	const clamped = Math.min(COMPOSE_MAX_DIM, Math.max(COMPOSE_MIN_DIM, Math.round(n)));
	return Math.max(
		COMPOSE_MIN_DIM,
		Math.round(clamped / COMPOSE_ALIGN) * COMPOSE_ALIGN,
	);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) << 24) |
		((bytes[offset + 1] ?? 0) << 16) |
		((bytes[offset + 2] ?? 0) << 8) |
		(bytes[offset + 3] ?? 0)
	) >>> 0;
}

function readU16BE(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

/** PNG IHDR or JPEG SOF from the file header. Null when the bytes are not a still. */
export function imageSizeFromBytes(bytes: Uint8Array): { width: number; height: number } | null {
	if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		const width = readU32BE(bytes, 16);
		const height = readU32BE(bytes, 20);
		if (width > 0 && height > 0) return { width, height };
	}
	if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		let i = 2;
		while (i + 8 < bytes.length) {
			if (bytes[i] !== 0xff) {
				i += 1;
				continue;
			}
			const marker = bytes[i + 1] ?? 0;
			if (marker === 0xd8 || marker === 0xd9) {
				i += 2;
				continue;
			}
			const size = readU16BE(bytes, i + 2);
			if (size < 2) return null;
			if (marker >= 0xc0 && marker <= 0xc3) {
				const height = readU16BE(bytes, i + 5);
				const width = readU16BE(bytes, i + 7);
				if (width > 0 && height > 0) return { width, height };
			}
			i += 2 + size;
		}
	}
	return null;
}

/** An image's bytes, read from its address. */
export type ComposeImageRead = (url: string) => Promise<ArrayBuffer>;

/**
 * The size of the image at `url`, or null. On the server the address is a tool
 * argument, so the caller gives the `read` that takes public addresses only
 * (readComposeImage, lib/image/compose-read.ts); with none, the server asks
 * nothing and answers null. This file is also loaded by the editor, so it
 * cannot load that reader itself. A page reads with its own fetch.
 */
export async function probeComposeImageSize(url: string, read?: ComposeImageRead): Promise<{ width: number; height: number } | null> {
	if (!url) return null;
	try {
		let bytes: ArrayBuffer;
		if (read) bytes = await read(url);
		else if (typeof window === "undefined") return null;
		else {
			const res = await fetch(url);
			if (!res.ok) return null;
			bytes = await res.arrayBuffer();
		}
		const buf = new Uint8Array(bytes);
		const cap = buf.byteLength > 2_000_000 ? buf.subarray(0, 2_000_000) : buf;
		return imageSizeFromBytes(cap);
	} catch {
		return null;
	}
}

export function snapComposeSize(
	width: unknown,
	height: unknown,
): { width: number; height: number } {
	let w = snapComposeDim(width, COMPOSE_DEFAULT_SIZE.width);
	let h = snapComposeDim(height, COMPOSE_DEFAULT_SIZE.height);
	const px = w * h;
	if (px > COMPOSE_MAX_PIXELS) {
		const scale = Math.sqrt(COMPOSE_MAX_PIXELS / px);
		w = snapComposeDim(w * scale, COMPOSE_MIN_DIM);
		h = snapComposeDim(h * scale, COMPOSE_MIN_DIM);
	}
	return { width: w, height: h };
}

/**
 * New pixels at or under this share of the finished frame are an outpaint.
 * Anything larger is a new background, and the subjects are placed back on it.
 * Keep in lockstep with workers/gpu-panel/frame-size.mjs and
 * workers/ai-image-video/src/frame-extend.mjs.
 */
const OUTPAINT_MAX_NEW_FRACTION = 0.08;

function grownCanvas(
	sourceWidth: number,
	sourceHeight: number,
	targetWidth: number,
	targetHeight: number,
): { width: number; height: number } {
	const aspect = targetWidth / targetHeight;
	const sourceAspect = sourceWidth / sourceHeight;
	let width = sourceWidth;
	let height = sourceHeight;
	if (aspect > sourceAspect + 0.001) width = sourceHeight * aspect;
	else if (aspect < sourceAspect - 0.001) height = sourceWidth / aspect;
	return {
		width: alignUp16(width, sourceWidth),
		height: alignUp16(height, sourceHeight),
	};
}

/** Shrink a grown frame until Qwen can paint it. Aspect stays; a phone photo is not left at full size. */
export function capComposeCanvas(
	width: number,
	height: number,
): { width: number; height: number } {
	let w = Math.max(64, Math.round(width));
	let h = Math.max(64, Math.round(height));
	if (w * h <= COMPOSE_MAX_PIXELS) return { width: w, height: h };
	const scale = Math.sqrt(COMPOSE_MAX_PIXELS / (w * h));
	w = Math.max(64, Math.round((width * scale) / 16) * 16);
	h = Math.max(64, Math.round((height * scale) / 16) * 16);
	while (w * h > COMPOSE_MAX_PIXELS && (w > 64 || h > 64)) {
		if (w >= h && w > 64) w -= 16;
		else h = Math.max(64, h - 16);
	}
	return { width: w, height: h };
}

/**
 * How a photo's frame becomes the chosen frame without asking Qwen to
 * redraw the person. The first edit stays the photo's exact size.
 * A thin new border (at most 8% of the finished frame) is outpainted.
 * A larger share is a new background, and each subject is placed back on it.
 * "the same street" follows this percentage. It does not force either path.
 */
export type FrameExtend = "same" | "ends" | "sides";

export function frameExtendPlan(
	sourceWidth: number,
	sourceHeight: number,
	targetWidth: number,
	targetHeight: number,
): FrameExtend {
	if (sourceWidth <= 0 || sourceHeight <= 0 || targetWidth <= 0 || targetHeight <= 0) {
		return "same";
	}
	const canvas = grownCanvas(
		sourceWidth,
		sourceHeight,
		targetWidth,
		targetHeight,
	);
	const sourceArea = sourceWidth * sourceHeight;
	const nextArea = canvas.width * canvas.height;
	if (nextArea <= sourceArea) return "same";
	const added = 1 - sourceArea / nextArea;
	if (added < 0.02) return "same";
	return added <= OUTPAINT_MAX_NEW_FRACTION ? "ends" : "sides";
}

export function frameExtendNote(plan: FrameExtend): string {
	if (plan === "ends") {
		return "Clothes change at each photo’s exact size first. The photo is centered and the small new edge is outpainted.";
	}
	if (plan === "sides") {
		return "A new empty room is built, then the person from the photo is drawn into it. Their old background is not pasted back on.";
	}
	return "Edit at this size. The frame stays the photo’s shape.";
}

/** Grow the photo’s own pixels to the target shape. Never shrink her. */
export function extendCanvasSize(
	sourceWidth: number,
	sourceHeight: number,
	targetWidth: number,
	targetHeight: number,
): { width: number; height: number; plan: FrameExtend } {
	const canvas = grownCanvas(
		sourceWidth,
		sourceHeight,
		targetWidth,
		targetHeight,
	);
	const capped = capComposeCanvas(canvas.width, canvas.height);
	return {
		...capped,
		plan: frameExtendPlan(
			sourceWidth,
			sourceHeight,
			targetWidth,
			targetHeight,
		),
	};
}

function alignUp16(value: number, min: number): number {
	const up = Math.ceil(Math.max(min, value) / 16) * 16;
	return Math.max(min, up);
}

const GARMENT =
	/\b(wear(?:ing|s)?|dressed|outfit|clothes|clothing|jacket|shirt|t-?shirt|top|dress|gown|legging|pants|skirt|coat|corset|shoes?|hat)\b/i;
const SCENE =
	/\b(street|talking|together|background|room|bed|bedroom|outdoor|outside|scene|sidewalk|park|gym|beach)\b/i;
const SETTING_WORDS = [
	"street",
	"outdoor",
	"outside",
	"sidewalk",
	"indoor",
	"room",
	"bed",
	"bedroom",
	"gym",
	"beach",
	"kitchen",
	"studio",
	"park",
	"couch",
	"sofa",
	"bench",
	"porch",
	"diner",
	"booth",
	"restaurant",
	"picnic",
	"breakfast",
	"dinner",
	"lounge",
	"pool",
];

/**
 * "At the camera", "in the mirror", "on the left": what she looks at, a prop, or a spot in the frame.
 * Read as a place, "She smiles at the camera." replaced the room with "a wide photograph of a camera" (job e6d9392e).
 */
const NOT_A_PLACE_WORD =
	/^(?:camera|lens|viewer|mirror|phone|screen|air|left|right|middle|center|centre|front|back|side|top|bottom|foreground|edge|corner|frame|picture|photo|image|pose|way|moment|hands?|arms?|lap|face|eyes?)$/;
const GAZE_BEFORE_AT = /\b(?:look|star|glanc|gaz|point|wav|wink|peer)[a-z]*(?:\s+[a-z]+)?\s+$/;

function notAPlace(phrase: string, before: string, whole: string): boolean {
	const last = phrase.trim().split(/\s+/).pop() ?? "";
	if (NOT_A_PLACE_WORD.test(last)) return true;
	return /^at\b/.test(whole) && GAZE_BEFORE_AT.test(before);
}

/**
 * Only a word that names somewhere to be makes "in a ..." a place. Any noun used to count, so "in a red dress",
 * "on a tray", "in a good mood" and "at a joke" each replaced the photo's room (15 of 40 everyday edit prompts).
 * The phrase is kept through its place word: "kitchen holding a cup" is "kitchen".
 */
const PLACE_WORD = new RegExp(
	"^(?:alley|alleyway|apartment|aquarium|arcade|arena|attic|bakery|balcony|bar|barn|basement|bathroom|beach|bedroom|bench|boardwalk|boat|booth|bridge|bus|cabin|cafe|campsite|canyon|car|carnival|casino|castle|cathedral|cave|cellar|cemetery|chapel|church|cinema|circus|city|classroom|club|cliff|clinic|concert|cottage|counter|countryside|courtyard|deck|desert|desk|diner|dock|dojo|dorm|downtown|driveway|elevator|factory|fair|farm|ferry|festival|field|forest|gallery|garage|garden|glacier|greenhouse|gym|hall|hallway|harbor|highway|hill|hilltop|home|hospital|hotel|house|island|jungle|kitchen|lab|laboratory|lake|library|lighthouse|lobby|loft|lounge|mall|mansion|marina|market|meadow|metro|moon|mosque|mountains?|museum|neighborhood|nursery|ocean|office|orchard|palace|pantry|parade|park|party|path|patio|penthouse|picnic|pier|plane|playground|plaza|pool|porch|prairie|pub|ranch|restaurant|rink|river|road|roof|room|rooftop|ruins|runway|salon|sauna|school|sea|shop|shore|shrine|sidewalk|spa|spaceship|square|stable|stadium|stage|station|store|street|studio|suburb|subway|supermarket|swamp|table|taxi|temple|tent|terrace|theater|theatre|tower|town|track|trail|train|tunnel|valley|village|vineyard|volcano|warehouse|waterfall|wedding|woods|yacht|yard|zoo|[a-z]+(?:room|shop|store|yard|house|side|land|town|field|club|scape))s?$",
);

function throughPlaceWord(phrase: string): string {
	const words = phrase.trim().split(/\s+/);
	const at = words.findIndex((word) => PLACE_WORD.test(word));
	return at < 0 ? "" : words.slice(0, at + 1).join(" ");
}

function scenePlaces(text: string): string[] {
	const lower = text.toLowerCase();
	const found: string[] = [];
	const push = (phrase: string) => {
		const clean = phrase.replace(/\s+/g, " ").trim();
		if (clean.length < 3) return;
		if (found.some((item) => item === clean || item.includes(clean) || clean.includes(item))) return;
		found.push(clean);
	};
	for (const word of SETTING_WORDS) {
		if (new RegExp(`\\b${word}s?\\b`).test(lower)) push(word);
	}
	const re =
		/\b(?:at|in|on|inside)\s+(?:a|an|the)\s+([a-z]+(?:\s+[a-z]+){0,3}?)(?=\s+(?:with|and|talking|wearing|beside|next|on|in|at)\b|[.,]|$)/gi;
	let match: RegExpExecArray | null;
	while ((match = re.exec(lower))) {
		if (notAPlace(match[1], lower.slice(0, match.index), match[0])) continue;
		const named = throughPlaceWord(match[1]);
		if (named) push(named);
	}
	return found;
}

const VAGUE_PLACE = /^(outdoor|outside|indoor)$/;

const OUTDOOR_PLACES = new Set([
	"street",
	"outdoor",
	"outside",
	"sidewalk",
	"beach",
	"park",
	"bench",
	"porch",
	"picnic",
	"pool",
]);

/** A room keeps a floor and furniture. A bench or a park keeps the ground and daylight. */
export function placeBackgroundLine(places: string[]): string {
	const list = places.filter((place) => !VAGUE_PLACE.test(place));
	const named =
		list.length === 1 && !/^(a|an|the)\b/.test(list[0] ?? "")
			? `a ${list[0]}`
			: list.join(", ");
	const where = list.length ? named : "this place";
	const outdoor = list.some((place) => OUTDOOR_PLACES.has(place));
	const tail = outdoor
		? "Continue the ground, the path, and the daylight."
		: "Continue the floor, furniture, and light.";
	return `A wide photograph of ${where}. ${tail}`;
}

const EDIT_PREFIX =
	"Keep this person, their pose, the camera, and the background unchanged.";

/** Repeated lock lines. "Do not add another person" makes the model draw one. */
const EDIT_LOCK_PHRASES = [
	"Do not add another person.",
	"Picture 1 is the photo to edit.",
	"Keep that exact person, pose, camera, and background.",
	"Copy that silhouette, volume, and weight.",
	"Change only what the prompt names.",
	"Do not stand them up, do not move them, and do not replace the room.",
	"Change only the clothes and objects the prompt names.",
	"The body under the clothes stays the same volume and weight.",
	"Keep the same belly, hips, chest, and width as Picture 1.",
	"The new clothes stretch over that same body.",
	"The new clothes stretch over the same belly, hips, chest, and width.",
	"Keep this person, their pose, and the camera.",
	"Do not stand them up and do not move them.",
	"Keep that background. Do not replace the room.",
	"Keep that exact person, pose, and camera.",
];

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripEditPhrases(text: string, phrases: string[]): string {
	let out = text;
	for (const phrase of phrases) {
		out = out.replace(new RegExp(`${escapeRegExp(phrase)}\\s*`, "gi"), " ");
	}
	return out.replace(/\s+/g, " ").trim();
}

/** Clothes stay on the same-size edit. The place is only for the later background. */
export function splitGeneratePrompt(prompt: string): { edit: string; background: string } {
	const text = stripEditPhrases(String(prompt ?? "").trim(), [
		EDIT_PREFIX,
		...EDIT_LOCK_PHRASES,
	]);
	const parts = text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
	const sentences = parts.length ? parts : text ? [text] : [];
	const addedPerson =
		/\b(?:another|extra|second)\s+(?:person|woman|man|guy|people)\b|\bstanding next to (?:her|him|them)\b/i;
	const local = sentences.filter(
		(sentence) =>
			!addedPerson.test(sentence) &&
			(GARMENT.test(sentence) || !SCENE.test(sentence)),
	);
	const combining =
		/\b(?:picture|photo|image)\s*[2-9]\b/i.test(text) ||
		/\b(?:both (?:women|men|people|of them)|interview)/i.test(text);
	const places = scenePlaces(text).filter((place) => !VAGUE_PLACE.test(place));
	const prefix = combining
		? "Keep each person from their own photo."
		: places.length
			? ""
			: EDIT_PREFIX;
	const kept = local.join(" ");
	let edit = combining
		? `${prefix}${kept ? ` ${kept}` : ""}`.trim()
		: [prefix, kept].filter(Boolean).join(" ");
	// A place-only line leaves no clothes sentence. Keep it, or From images
	// rejects the job as a missing prompt.
	if (!edit) edit = text;
	const background = placeBackgroundLine(places);
	return { edit, background };
}

export function composePresetId(
	width: number,
	height: number,
): string {
	const size = snapComposeSize(width, height);
	const hit = COMPOSE_SIZE_PRESETS.find(
		(p) => p.width === size.width && p.height === size.height,
	);
	return hit?.id ?? "custom";
}

export function parseComposeImageUrls(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		let parsed: URL;
		try {
			parsed = new URL(trimmed);
		} catch {
			continue;
		}
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
		seen.add(trimmed);
		out.push(parsed.toString());
		if (out.length >= COMPOSE_MAX_IMAGES) break;
	}
	return out;
}

/**
 * Bidirectional person lock. Picture 1 is the silhouette; the prompt may
 * change scene / pose / clothes only. Do not put "skinny" / "slim" /
 * "weight gain" / "idealized proportions" on the negative — those pull every
 * body toward average. Keep in lockstep with workers/ai-image-video/src/comfy-runtime.mjs
 * COMPOSE_BODY_LOCK.
 */
export const COMPOSE_BODY_LOCK =
	"Picture 1 is the person lock. Copy that exact silhouette, volume, and weight. Replace the setting with what the prompt describes. Do not change the body type.";

/**
 * Generate Image → From images. Clothes and objects change on the same body.
 * A named place (street, bedroom, beach) may replace the room. The old lock
 * always kept the background, so a scene change never happened.
 */
export const COMPOSE_EDIT_BODY =
	"Picture 1 is the photo to edit. Keep that exact person, pose, and camera. Keep the same belly, hips, chest, and width as Picture 1. The new clothes stretch over that same body. Do not stand them up and do not move them.";

export const COMPOSE_EDIT_ROOM = "Keep that background. Do not replace the room.";

export const COMPOSE_EDIT_LOCK = `${COMPOSE_EDIT_BODY} ${COMPOSE_EDIT_ROOM}`;

/**
 * Color lock. Any sampler will restyle white balance unless this is in the
 * prompt. The worker renames "Picture 1" to klein's "Image 1". Keep in
 * lockstep with workers/ai-image-video/src/comfy-runtime.mjs.
 */
export const COMPOSE_LIGHTING_LOCK =
	"Match Picture 1's photoreal color exactly: true skin tones, original white balance, sharp saturated daylight, glossy highlights. No sepia, no vintage grade, no blotchy or muddy color, no haze, no film grain, no desaturation.";

export const COMPOSE_LIGHTING_NEGATIVE =
	"sepia, vintage, posterized, blotchy lighting, muddy skin, desaturated, color graded, haze, film grain, soft muddy colors";

export function withComposeBodyLock(prompt: string): string {
	const text = String(prompt ?? "").trim();
	if (!text) return text;
	if (text.includes(COMPOSE_BODY_LOCK)) return text;
	return `${text} ${COMPOSE_BODY_LOCK}`;
}

/** A named place is a new setting. "Do not replace the room" would cancel it. */
export function promptChangesPlace(prompt: string): boolean {
	const text = stripEditPhrases(String(prompt ?? ""), EDIT_LOCK_PHRASES);
	// Furniture or a meal is something in the room she is already in, not a new room.
	return scenePlaces(text).some(
		(place) =>
			!/^(outdoor|outside|indoor)$/.test(place) &&
			!/(?:^|\s)(?:couch|sofa|bed|table|desk|counter|booth|breakfast|dinner)$/.test(place),
	);
}

export function withComposeEditLock(prompt: string): string {
	const text = stripEditPhrases(String(prompt ?? "").trim(), EDIT_LOCK_PHRASES);
	if (!text) return text;
	const lock = promptChangesPlace(text) ? COMPOSE_EDIT_BODY : COMPOSE_EDIT_LOCK;
	if (text.includes(lock)) return text;
	return `${text} ${lock}`;
}

/**
 * Whether a compose keeps each photo at its own size (true) or is one
 * full-frame edit (false). What the caller said wins; unsaid, one photo or a
 * supplied background keeps its size and two or more photos are drawn together.
 */
export function composeKeepsScene(asked: unknown, photoCount: number, hasBackground: boolean): boolean {
	if (asked === true) return true;
	if (asked === false) return false;
	return hasBackground || photoCount < 2;
}

/** "the same street" is this photo's place. The new-pixel share picks outpaint or redraw. */
function keepsCurrentPlace(prompt: string): boolean {
	return /\bsame\s+(?:[a-z]+\s+){0,2}(?:street|background|room|scene|place|setting|sidewalk|bedroom|kitchen|studio|park|gym|beach|restaurant|diner|lounge|porch)\b/i.test(
		String(prompt ?? ""),
	);
}

/**
 * A different place is a new background, with the person put back on it.
 * Keeping the current place follows the frame percentage instead.
 */
export function frameForKeepScene(
	userPrompt: string,
	source: { width: number; height: number } | null,
	extend: { plan: "ends" | "sides"; width: number; height: number } | null,
): { plan: "ends" | "sides"; width: number; height: number } | null {
	if (keepsCurrentPlace(userPrompt) || !promptChangesPlace(userPrompt)) return extend;
	if (extend?.plan === "sides") return extend;
	const width = extend?.width ?? source?.width ?? 0;
	const height = extend?.height ?? source?.height ?? 0;
	if (width <= 0 || height <= 0) return extend;
	return { plan: "sides", width, height };
}

export function withComposeLightingLock(prompt: string): string {
	const text = String(prompt ?? "").trim();
	if (!text) return text;
	if (text.includes(COMPOSE_LIGHTING_LOCK)) return text;
	return `${text} ${COMPOSE_LIGHTING_LOCK}`;
}

export function composePromptWithRefs(
	prompt: string,
	imageCount: number,
	opts?: { skipBodyLock?: boolean; skipLightingLock?: boolean; keepScene?: boolean },
): string {
	const text = String(prompt ?? "").trim();
	const n = Math.max(1, Math.min(COMPOSE_MAX_IMAGES, Math.floor(imageCount)));
	if (!text) return text;
	const withoutLock = text.includes(COMPOSE_BODY_LOCK)
		? text.replaceAll(COMPOSE_BODY_LOCK, "").trim()
		: text;
	const withRefs = /\bpicture\s+[123]\b/i.test(withoutLock)
		? text
		: `Use ${Array.from({ length: n }, (_, i) => `Picture ${i + 1}`).join(", ")} as visual references. ${text}`;
	const keepScene = Boolean(opts?.keepScene);
	const skipBody =
		keepScene ||
		Boolean(opts?.skipBodyLock) ||
		shouldSkipComposeBodyLock(withoutLock);
	const stripped = withRefs.includes(COMPOSE_BODY_LOCK)
		? withRefs.replaceAll(COMPOSE_BODY_LOCK, "").replace(/\s+/g, " ").trim()
		: withRefs;
	const body = skipBody ? stripped : withComposeBodyLock(withRefs);
	const scene = keepScene ? withComposeEditLock(body) : body;
	if (opts?.skipLightingLock) return scene;
	return withComposeLightingLock(scene);
}

export function assertComposePrompt(prompt: string): string {
	const text = String(prompt ?? "").trim();
	if (!text) throw new Error("Add a prompt describing the composed still.");
	if (isChildRelatedPrompt(text)) {
		throw new Error("Child-related prompts are not allowed for image generation.");
	}
	return text;
}

export function composeUrlFromResult(result: unknown): string | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (typeof row.url === "string" && row.url) return row.url;
	if (Array.isArray(row.kept) && row.kept[0] && typeof row.kept[0] === "object") {
		const first = row.kept[0] as { url?: unknown };
		if (typeof first.url === "string" && first.url) return first.url;
	}
	return null;
}

export function runningComposeHandle(
	result: unknown,
): { status: "running"; jobId: string } | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (row.status === "running" && typeof row.jobId === "string" && row.jobId) {
		return { status: "running", jobId: row.jobId };
	}
	return null;
}

/** Shared keep-scene planning for the Generate Image window and MCP compose. */
export async function keepSceneComposeFields(opts: {
	prompt: string;
	imageUrl: string;
	targetWidth?: number;
	targetHeight?: number;
	/** How the image is read for its size; see {@link probeComposeImageSize}. */
	read?: ComposeImageRead;
}): Promise<Record<string, unknown>> {
	const split = splitGeneratePrompt(opts.prompt);
	const probed = await probeComposeImageSize(opts.imageUrl, opts.read);
	let extendFrame: { plan: "ends" | "sides"; width: number; height: number } | null =
		null;
	const targetW = Number(opts.targetWidth);
	const targetH = Number(opts.targetHeight);
	if (probed && targetW > 0 && targetH > 0) {
		const canvas = extendCanvasSize(probed.width, probed.height, targetW, targetH);
		if (canvas.plan !== "same") {
			extendFrame = { plan: canvas.plan, width: canvas.width, height: canvas.height };
		}
		extendFrame = frameForKeepScene(opts.prompt, probed, extendFrame);
	} else {
		extendFrame = frameForKeepScene(opts.prompt, probed, null);
	}
	const edit = split.edit.trim() || String(opts.prompt ?? "").trim();
	return {
		prompt: edit,
		editPrompt: edit,
		backgroundPrompt: split.background,
		scenePrompt: opts.prompt,
		keepScene: true,
		holdPhysique: true,
		skipComposeBodyLock: true,
		requireFace: false,
		...(extendFrame ? { extendFrame } : {}),
	};
}
