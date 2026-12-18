/**
 * Does this hop need a new camera, rather than motion inside the start still?
 *
 * Wan I2V animates the frame it is given. It does not reframe, so a motion that
 * needs a different shot cannot happen: asked to stand up from an overhead
 * close-up of someone lying on a bed, Wan keeps the overhead crop and moves the
 * face. Measured on two takes (jobs 81260ff1 / 5d31a4eb, "she stands up and
 * walks forward" and "She stands up"): the last frame is still recumbent, and
 * adding "and walks forward" changed only the expression — forward has no
 * meaning in a top-down shot of someone on their back.
 *
 * The fix is an end frame Wan can interpolate toward. `endAnchor` already
 * generates one, but it defaults to `off` for good reason: on WALKING hops the
 * generated anchor asks for "standing where the described motion ends", which a
 * still model at denoise 1 / CFG 1 cannot resolve, so it re-renders the subject
 * at the original spot and cut net travel from 0.69 to 0.17 shoulder widths.
 * That measurement is about position within an already-correct shot. It says
 * nothing about a pose the start frame cannot reach, which is what this module
 * detects — and where a described endpoint is the only thing that works.
 *
 * So the gate is deliberately narrow: a pose-change verb whose start still is
 * not already upright, or travel asked of a subject sitting or lying on
 * furniture. An ordinary walk from a standing still stays on today's path.
 */

/**
 * Transitions whose endpoint is a different body pose than the start frame.
 *
 * Bare "stand" / "stands" is excluded on purpose: "she stands in the kitchen"
 * describes a static pose and would trigger a shot change on every hop that
 * merely mentions standing. The transition needs an explicit particle ("up"),
 * a destination ("to her feet"), or a support to leave ("out of bed").
 *
 * "Sits up" is not here: both routes this opens end with her on her feet, and
 * "She sits up on the couch." stood her up (job 30bad91d). Wan sits her up from
 * the photo as it is.
 */
export const POSE_CHANGE_RE =
	/\b(?:stands?\s+(?:back\s+)?up|stood\s+up|standing\s+up|gets?\s+up|getting\s+up|got\s+up|rises?|rising|to\s+(?:her|his|their)\s+feet|out\s+of\s+bed|off\s+the\s+(?:bed|couch|sofa|floor|ground)|out\s+of\s+the\s+(?:chair|seat))\b/i;

/**
 * Travel across the floor. Needs a real locomotion verb — "forward" alone
 * appears in plenty of static prompts ("facing forward", "hat brim forward").
 */
export const LOCOMOTION_RE =
	/\b(?:walks?|walking|walked|strides?|striding|runs?|running|jogs?|paces?|steps?\s+(?:forward|back|backward|toward|towards|across|out)|moves?\s+(?:forward|across|toward|towards)|crosses?\s+the\s+(?:room|floor|frame)|across\s+the\s+(?:room|floor|frame))\b/i;

/**
 * @typedef {{ x: number, y: number, width: number, height: number }} Box
 * @typedef {{ label?: string | null, score?: number, box?: Box }} Support
 * @typedef {{
 *   posture: "upright" | "supported" | "unknown",
 *   uprightRatio: number,
 *   supportOverlap: number,
 *   supportLabel: string | null,
 *   clear?: boolean,
 *   bareLegs?: boolean,
 *   legCover?: number,
 *   build?: number,
 *   legChroma?: number,
 *   legRatio?: number,
 *   source?: string,
 * }} Posture
 * @typedef {{
 *   frameWidth?: number,
 *   frameHeight?: number,
 *   person?: Box | null,
 *   supports?: (Support | Box)[],
 * }} Reading A frame as the CPU detector reports it (`detectPersonSupport`).
 */

/** COCO labels a person can be sitting or lying on. */
export const SUPPORT_LABELS = new Set(["bed", "couch", "chair", "bench"]);

/** Person box at least this tall relative to its width *can* be upright. */
export const UPRIGHT_RATIO = 1.55;
/**
 * Full-body standing, not an overhead fill. The failing stills are 512×768
 * portraits of someone lying on a bed: the person box is ~1.5–1.8 because the
 * crop is the body, not because they are on their feet. A real standing plate
 * is ~3–5. Only this ratio is enough to refuse a stand-up still without a
 * furniture reading — YOLOS often misses a white sheet as `bed`, and treating
 * that miss as "already upright" is how a4d888d7 regenerated still lying down.
 */
export const CLEAR_UPRIGHT_RATIO = 2.4;
/** Above this fraction of the person box on furniture, they are not on their feet. */
export const SUPPORTED_OVERLAP = 0.45;
/** Below this, furniture in frame is scenery rather than what they rest on. */
export const FREE_OVERLAP = 0.3;

export function posePromptIntent(motionPrompt) {
	const text = String(motionPrompt ?? "").trim();
	return {
		poseChange: POSE_CHANGE_RE.test(text),
		locomotion: LOCOMOTION_RE.test(text),
	};
}

/**
 * Fraction of `person` covered by `other`. 0 when they do not intersect.
 *
 * @param {Box | null | undefined} person
 * @param {Box | null | undefined} other
 * @returns {number}
 */
export function boxOverlapFraction(person, other) {
	if (!person || !other) return 0;
	const pw = Number(person.width) || 0;
	const ph = Number(person.height) || 0;
	if (pw <= 0 || ph <= 0) return 0;
	const px = Number(person.x) || 0;
	const py = Number(person.y) || 0;
	const ox = Number(other.x) || 0;
	const oy = Number(other.y) || 0;
	const ow = Number(other.width) || 0;
	const oh = Number(other.height) || 0;
	const w = Math.min(px + pw, ox + ow) - Math.max(px, ox);
	const h = Math.min(py + ph, oy + oh) - Math.max(py, oy);
	if (w <= 0 || h <= 0) return 0;
	return (w * h) / (pw * ph);
}

/**
 * Upright / supported / unknown from a person box and any furniture boxes.
 *
 * Box aspect alone is not enough, which is the whole reason furniture is read
 * too: an overhead portrait frame of someone lying down gives a TALL person box
 * (768/512 = 1.5 on the takes above), so aspect would have called it upright.
 * Resting on a bed is the signal that survives the camera angle.
 *
 * @param {Reading} [reading]
 * @returns {Posture | null} null when there is no usable person box.
 */
export function classifyPosture({ person, supports = [] } = {}) {
	if (!person) return null;
	const width = Number(person.width) || 0;
	const height = Number(person.height) || 0;
	if (width <= 0 || height <= 0) return null;
	let supportOverlap = 0;
	let supportLabel = null;
	for (const s of supports) {
		const frac = boxOverlapFraction(person, s?.box ?? s);
		if (frac > supportOverlap) {
			supportOverlap = frac;
			supportLabel = s?.label ?? null;
		}
	}
	const uprightRatio = height / width;
	let posture = "unknown";
	if (supportOverlap >= SUPPORTED_OVERLAP) posture = "supported";
	else if (uprightRatio >= CLEAR_UPRIGHT_RATIO && supportOverlap < FREE_OVERLAP) {
		posture = "upright";
	} else if (
		uprightRatio >= UPRIGHT_RATIO &&
		supportOverlap < FREE_OVERLAP &&
		supports.length > 0
	) {
		// Furniture in frame but not under them: a standing person next to a
		// couch. Without any furniture reading, a 1.55 box is the overhead
		// recumbent crop, not a standing plate.
		posture = "upright";
	}
	return { posture, uprightRatio, supportOverlap, supportLabel };
}

/**
 * Whether to generate a new-shot end still for this hop.
 *
 * Walking hops still need a real reading: an unverified positional anchor is
 * what cut travel from 0.69 to 0.17, so "walks forward" with no posture stays
 * off. A pose-change verb is different — "she stands up" names a shot the
 * start frame cannot contain, and that is true whether YOLOS is loaded or
 * not. clore-110499 regenerated a4d888d7 with vision-index unknown and this
 * gate off, so Wan only ever had the overhead bed still.
 *
 * @param {{ motionPrompt?: string, posture?: Posture | null }} [args]
 * @returns {boolean}
 */
export function needsShotChange({ motionPrompt, posture } = {}) {
	const intent = posePromptIntent(motionPrompt);
	if (intent.poseChange) {
		// A skeleton that reads standing is clear by itself; a box needs the tall aspect.
		if (
			posture?.posture === "upright" &&
			(posture.clear === true || (posture.uprightRatio ?? 0) >= CLEAR_UPRIGHT_RATIO)
		) {
			return false;
		}
		return true;
	}
	if (!posture || !posture.posture) return false;
	if (posture.posture === "upright") return false;
	// Travel asked of someone on a bed or couch has the same problem as standing
	// up: the floor is not in frame, so there is nowhere to walk.
	return intent.locomotion && posture.posture === "supported";
}

/**
 * Did the generated still actually change the pose?
 *
 * Verification is what makes the gate safe to widen: a failed edit — Qwen
 * keeping the overhead bed shot — is detected and the anchor is dropped, so the
 * hop falls back to today's start-frame-only path rather than pinning Wan to a
 * frame that does not answer the prompt.
 *
 * @param {Posture | null | undefined} before
 * @param {Posture | null | undefined} after
 * @returns {boolean}
 */
export function postureImproved(before, after) {
	if (!after || !after.posture) return false;
	if (after.posture === "upright") return true;
	if (!before) return false;
	return (
		after.supportOverlap <= FREE_OVERLAP &&
		after.uprightRatio > before.uprightRatio
	);
}

/**
 * Keep the generated still?
 *
 * A readable still that is still recumbent is dropped — pinning Wan to a
 * failed edit is worse than today's start-frame-only path. An *unreadable*
 * still is kept when the prompt itself asked for a pose change: that is the
 * vision-index-missing case, and refusing it is how a4d888d7 ran with no
 * end frame. Walking hops never reach here without a reading (see
 * `needsShotChange`).
 *
 * @param {Posture | null | undefined} before
 * @param {Posture | null | undefined} after
 * @param {{ poseChange?: boolean }} [intent]
 * @returns {{ ok: boolean, unverified: boolean, undressed?: boolean }}
 */
export function acceptShotChangeStill(before, after, intent = {}) {
	// Standing, but the skeleton reader found bare upper legs where the start
	// photo is not known to have them: the edit dropped her clothes (job 8a0ecc0e).
	if (after?.posture === "upright" && after.bareLegs === true && before?.bareLegs !== true) {
		return { ok: false, unverified: false, undressed: true };
	}
	if (postureImproved(before, after)) return { ok: true, unverified: false };
	if (after?.posture) return { ok: false, unverified: false };
	if (intent.poseChange) return { ok: true, unverified: true };
	return { ok: false, unverified: true };
}

/**
 * Prompt for the new-shot end still.
 *
 * Differs from `chainAnchorPrompt` in the two things that made that one fail
 * here. It names the CAMERA (pulled back, eye level, floor in frame) instead of
 * saying "same background", which on a tight overhead crop is an instruction to
 * keep the shot that cannot contain the pose. And it describes the endpoint
 * absolutely — "standing upright on the floor" — rather than relationally
 * ("where the described motion ends"), which a still model has no referent for.
 *
 * `appearance` carries physique as a description because the compose body lock
 * is skipped for this still: that lock says "copy that exact silhouette", and
 * the silhouette is the thing that has to change. Volume has to be asserted
 * some other way or Qwen normalizes the build while it re-poses. A faithful
 * description is not enough — Qwen still pulls toward an average adult — so
 * `withAppearanceOvershoot` errs heavier or thinner than the cached sentence.
 *
 * Deliberately takes no motion prompt. The endpoint is the same frame whether
 * the hop said "stands up" or "stands up and walks forward" — on a 5s take the
 * useful end state is on her feet, and the measurements behind `endAnchor: off`
 * are what happens when a still model is asked to place a subject relative to a
 * movement instead. Travel within the new shot is Wan's to invent from the
 * motion prompt it already has.
 */
const HEAVY_RE =
	/\b(?:heavy|heavier|fat|obese|overweight|chubby|plump|voluptuous|curvaceous|plus[- ]size|full[- ]figured|thick|wide|large|belly)\b/gi;
const THIN_RE =
	/\b(?:thin|thinner|slim|slimmer|skinny|slender|lean|wiry|petite|gaunt|bony|underweight|willowy|narrow|slight)\b/gi;

export const OVERSHOOT_HEAVY =
	"((((((much fatter body)))))) (((((much thicker body))))) ((((((much wider body))))) " +
	"(((((much wider hips))))) (((((much wider shoulders))))) " +
	"(((((massively overhanging spherical stomach))))) (((((much thicker thighs))))) " +
	"(((((much thicker arms))))) (((((much larger chest))))) Err heavier than this, not slimmer.";
export const OVERSHOOT_THIN =
	"((((((much thinner body)))))) (((((much slimmer body))))) ((((((much narrower body))))) " +
	"(((((much narrower hips))))) (((((much narrower shoulders))))) " +
	"(((((much flatter stomach))))) (((((much slimmer thighs))))) " +
	"(((((much thinner arms))))) Err thinner than this, not heavier.";

export const OVERSHOOT_REPEAT = 3;

export function repeatPhysiqueBlock(block, times = OVERSHOOT_REPEAT) {
	const text = String(block ?? "").trim();
	const n = Math.max(1, Math.min(8, Math.floor(Number(times) || OVERSHOOT_REPEAT)));
	if (!text) return "";
	return Array.from({ length: n }, () => text).join(" ");
}

export function bookendPhysique(middle, physique) {
	const pose = String(middle ?? "").trim();
	const body = String(physique ?? "").trim();
	if (!body) return pose;
	if (!pose) return body;
	return `${body} ${pose} ${body}`;
}

/**
 * Keep in lockstep with lib/avatar-appearance.ts overshootAppearance.
 * Worker copy so a box that has not picked up the Next.js overshoot still
 * compensates Qwen's pull toward an average adult.
 */
export function withAppearanceOvershoot(appearance = "") {
	const who = String(appearance ?? "").trim();
	if (!who) return "";
	const heavy = who.match(HEAVY_RE)?.length ?? 0;
	const thin = who.match(THIN_RE)?.length ?? 0;
	if (heavy === thin) return who;
	const dir = heavy > thin ? "heavy" : "thin";
	const boosted = (
		dir === "heavy"
			? who
					.replace(/\bcurvaceous\b/gi, "extremely heavy")
					.replace(/\bplus[- ]size\b/gi, "extremely heavy")
					.replace(/\bfull[- ]figured\b/gi, "extremely heavy")
			: who.replace(/\bathletic\b/gi, "extremely slim")
	)
		.replace(/\s+/g, " ")
		.trim();
	const suffix = dir === "heavy" ? OVERSHOOT_HEAVY : OVERSHOOT_THIN;
	const re = dir === "heavy" ? /much fatter body/gi : /much thinner body/gi;
	const have = boosted.match(re)?.length ?? 0;
	const need = Math.max(0, OVERSHOOT_REPEAT - have);
	if (need === 0) return boosted;
	return `${boosted} ${repeatPhysiqueBlock(suffix, need)}`;
}

export function shotChangeAnchorPrompt(appearance = "") {
	const who = withAppearanceOvershoot(appearance);
	const subject = who ? `The same person — ${who} —` : "The same person,";
	const weight = who
		? " Keep that exact body size and weight; do not slim a heavy build and do not fill out a thin one."
		: "";
	const middle =
		`${subject} now standing upright on the floor, both feet flat on the ground, ` +
		"full body visible from head to feet, photographed from eye level with the camera " +
		"pulled back so the floor and the room are in frame. Fully dressed in the outfit " +
		"from the photo: the same top, and the same trousers, skirt or shorts covering the " +
		"hips and legs down to where they end in the photo. Same face, same hair, same " +
		"room and lighting. Arms relaxed at the sides, weight on both feet, " +
		`neutral standing pose at the end of the movement.${weight}`;
	const heavy = who.match(HEAVY_RE)?.length ?? 0;
	const thin = who.match(THIN_RE)?.length ?? 0;
	if (heavy === thin) return middle;
	const stack = repeatPhysiqueBlock(
		heavy > thin ? OVERSHOOT_HEAVY : OVERSHOOT_THIN,
		OVERSHOOT_REPEAT,
	);
	return bookendPhysique(middle, stack);
}

/**
 * Negative for the new-shot end still.
 *
 * The locked graph's default negative names "changed silhouette", which is
 * correct for a compose and wrong here — the silhouette must change from lying
 * to standing. "Slimmer body" and "different body size" stay: they are what
 * stops Qwen slimming the subject while it re-poses. "Idealized proportions"
 * does not — at CFG 4 that phrase pulls extreme builds toward an average adult.
 */
export const SHOT_CHANGE_NEGATIVE =
	"lying down, reclining, sitting, on a bed, on a couch, overhead camera, top-down view, " +
	"cropped legs, cut off at the waist, close-up, cartoon, illustration, anime, " +
	"deformed hands, extra fingers, watermark, collage, split image, " +
	"different body size than Picture 1, slimmer body";

/**
 * Prompt for the wide start still of a stand-up.
 *
 * The pose is kept and only the camera moves, which klein holds well: on job
 * 9b4db1b7 it kept her build and her jeans, where every standing redraw
 * changed one or both (d45ef6b6 shorts and slimmer, 26bd56c1 black shorts and
 * a spare leg on the couch). The empty third above her is what lets Wan stand
 * her up inside the frame. No negations: klein runs without guidance.
 */
export function roomToStandPrompt(appearance = "", pose = "seated") {
	const who = String(appearance ?? "").trim();
	const subject = who ? `The same person, ${who},` : "The same person";
	const how = pose === "lying" ? "lying" : "seated";
	// The word "stand" stays out: with "room to stand up" in it klein drew her
	// standing on all three draws of job 6690781d.
	return (
		`${subject} in the same clothes, still ${how} exactly as in the photo, on the same furniture, in the same pose, ` +
		`photographed from eye level with the camera pulled far back. The ${how} person is small in the lower half of the picture, ` +
		(how === "lying" ? "" : "feet on the floor near the bottom edge, ") +
		"and empty wall fills the upper third of the picture above the head. " +
		`The whole ${how} body from head to feet, the furniture, the floor and the room are in frame. ` +
		"Same face, same hair, same body size and weight, same room and lighting."
	);
}

/** How much of the wide picture's width the photo takes when the room is drawn around it. */
export const STAND_ROOM_PHOTO_SHARE = 0.42;
/**
 * The share for a wide photo. At 0.42 klein left a 16:9 photo as a picture hung in an empty room on three draws
 * of three (jobs f37b0e59, fccfb9c6); at 0.6 it carried the bookshelves, sofa and floor outward and drew her
 * feet on two draws of two, and at 0.75 the room was right but her head had little space above it.
 */
export const STAND_ROOM_WIDE_PHOTO_SHARE = 0.6;
/** Where the nose should land in the wide picture, as a share of its height. */
export const STAND_ROOM_NOSE_AT = 0.38;

/**
 * The wide picture a photo is set into so the room can be drawn around it:
 * the same shape as the photo at about a megapixel, the photo scaled to 0.42
 * of the width, centred, and placed so the nose lands at about 0.38 of the height
 * (her head had room at 0.37 to 0.42 on jobs df00ba75, b5a9dbdd, e6868da8).
 * `rect` is the photo's place as shares of the picture, which is what the
 * check and the opening pull-back use.
 *
 * @param {number} photoW
 * @param {number} photoH
 * @param {number | null} [noseY] the nose in the photo as a share of its height
 */
export function standRoomLayout(photoW, photoH, noseY = null) {
	if (!(photoW > 0) || !(photoH > 0)) return null;
	const even16 = (v) => Math.max(256, Math.round(v / 16) * 16);
	const width = even16(Math.sqrt((1024 * 1024 * photoW) / photoH));
	const height = even16((width * photoH) / photoW);
	const share = photoW > photoH * 1.2 ? STAND_ROOM_WIDE_PHOTO_SHARE : STAND_ROOM_PHOTO_SHARE;
	const w = Math.round((width * share) / 2) * 2;
	const h = Math.round((w * photoH) / photoW / 2) * 2;
	const nose = Number.isFinite(noseY) ? noseY : 0.15;
	// Low enough for the head to rise into the space above, high enough to leave the legs a quarter of the picture.
	const top = Math.min(height * 0.76 - h, Math.max(height * 0.2, height * STAND_ROOM_NOSE_AT - h * nose));
	const x = Math.round((width - w) / 2);
	const y = Math.max(0, Math.round(top));
	const part = (v, of) => Math.round((v / of) * 10000) / 10000;
	return {
		width,
		height,
		x,
		y,
		w,
		h,
		rect: { x: part(x, width), y: part(y, height), w: part(w, width), h: part(h, height) },
		noseY: Math.round(((y + h * nose) / height) * 100) / 100,
	};
}

/**
 * The prompt for the room drawn around the photo. The photo sits untouched in
 * the middle of a grey picture and klein fills the grey: on two draws on
 * clore-51a8035ff845 it kept the picture on the wall, the plants, the window,
 * her build and the plate on her lap, where a wide shot drawn from the photo
 * as a reference (roomToStandPrompt) gave a plain wall and a slimmer woman.
 */
export function roomAroundPhotoPrompt(pose = "seated") {
	return (
		"Extend the photo to fill the whole picture. The plain grey area around the photo becomes the rest of the same scene, " +
		"photographed from further back: the same room and furniture continue outward on every side, the same wall continues " +
		"upward above the head, and below the photo the person's body continues in the same clothes down to the feet" +
		(pose === "lying" ? ". " : " resting on the floor. ") +
		"The photo in the middle stays exactly as it is."
	);
}

/**
 * Is the picture around `rect` still the flat grey it was given? Read on a
 * small RGB copy: the spread of brightness outside the photo's place.
 */
export function greyLeftAround(data, width, height, rect) {
	let n = 0;
	let sum = 0;
	let squares = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const u = (x + 0.5) / width;
			const v = (y + 0.5) / height;
			if (u >= rect.x && u <= rect.x + rect.w && v >= rect.y && v <= rect.y + rect.h) continue;
			const i = (y * width + x) * 3;
			const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
			n++;
			sum += luma;
			squares += luma * luma;
		}
	}
	if (!n) return false;
	const mean = sum / n;
	return Math.sqrt(Math.max(0, squares / n - mean * mean)) < 8;
}

/** A side of the photo's place whose edge is this many times stronger than the picture near it is a drawn border. */
export const PHOTO_BORDER_RATIO = 4;

/**
 * How many sides of the photo's place carry a straight hard edge along their whole length: klein left the photo
 * as a picture hung in a different room instead of drawing the same room outward (job f37b0e59, a landscape
 * photo: an empty grey room around a rectangle of bookshelves, which the likeness check passed). Along each side
 * the colour step across the border is compared with the step across parallel lines a little inside and outside.
 * The bad room read 6.2, 8.5 and 19.1 on three sides; three good rooms had at most one side over 2.7 (a window
 * frame that happened to fall on the line read 10.2), so two sides are needed.
 *
 * @param {{ data: Uint8Array, width: number, height: number }} wide
 * @param {{ x: number, y: number, w: number, h: number }} rect shares of the picture
 */
export function photoBorderSides(wide, rect) {
	const { data, width, height } = wide ?? {};
	if (!data || !(width > 0) || !(height > 0) || !rect) return 0;
	const unit = Math.max(1, Math.round(width / 416));
	const x0 = Math.round(rect.x * width);
	const x1 = Math.round((rect.x + rect.w) * width);
	const y0 = Math.round(rect.y * height);
	const y1 = Math.round((rect.y + rect.h) * height);
	const step = (vertical, at, from, to) => {
		let sum = 0;
		let n = 0;
		for (let t = from; t < to; t++) {
			const ax = vertical ? at - unit : t;
			const ay = vertical ? t : at - unit;
			const bx = vertical ? at + unit : t;
			const by = vertical ? t : at + unit;
			if (ax < 0 || ay < 0 || bx >= width || by >= height) return 0;
			const i = (ay * width + ax) * 3;
			const j = (by * width + bx) * 3;
			sum += Math.abs(data[i] - data[j]) + Math.abs(data[i + 1] - data[j + 1]) + Math.abs(data[i + 2] - data[j + 2]);
			n++;
		}
		return n ? sum / n / 3 : 0;
	};
	let sides = 0;
	for (const [vertical, at, from, to] of [
		[true, x0, y0, y1],
		[true, x1, y0, y1],
		[false, y0, x0, x1],
		[false, y1, x0, x1],
	]) {
		let on = 0;
		for (let d = -2 * unit; d <= 2 * unit; d++) on = Math.max(on, step(vertical, at + d, from, to));
		const near = [-20, -14, -8, 8, 14, 20].map((d) => step(vertical, at + d * unit, from, to)).sort((a, b) => a - b);
		if (on >= 8 && on >= PHOTO_BORDER_RATIO * Math.max(1, near[3])) sides++;
	}
	return sides;
}

/** From this likeness to the photo, the middle of a wide picture is taken as the photo itself. */
export const PHOTO_KEPT_MIN = 0.8;

/**
 * How alike two equally sized RGB pictures are once brightness and contrast
 * are taken out: 1 the same picture, 0 unrelated. The two drawn-around stills
 * read 0.94 and 0.95 against the photo at 32 by 48, and three wide shots
 * redrawn from it -0.11, 0.12 and 0.27.
 *
 * @param {Uint8Array} a RGB bytes
 * @param {Uint8Array} b RGB bytes, the same length
 */
export function photoKeptScore(a, b) {
	const n = Math.min(a?.length ?? 0, b?.length ?? 0) / 3;
	if (!(n >= 1)) return 0;
	const luma = (d, i) => 0.299 * d[i * 3] + 0.587 * d[i * 3 + 1] + 0.114 * d[i * 3 + 2];
	let ma = 0;
	let mb = 0;
	for (let i = 0; i < n; i++) {
		ma += luma(a, i);
		mb += luma(b, i);
	}
	ma /= n;
	mb /= n;
	let ab = 0;
	let aa = 0;
	let bb = 0;
	for (let i = 0; i < n; i++) {
		const x = luma(a, i) - ma;
		const y = luma(b, i) - mb;
		ab += x * y;
		aa += x * x;
		bb += y * y;
	}
	return aa > 0 && bb > 0 ? Math.round((ab / Math.sqrt(aa * bb)) * 1000) / 1000 : 0;
}

/** The photo's edge blends into the drawn room over this share of the photo's width. */
export const PHOTO_PASTE_FEATHER = 0.22;

/**
 * The ffmpeg graph that lays the photo (input 1) back over its place in the
 * wide still (input 0). klein draws the room around the photo but redraws the
 * middle a little as it goes: a slightly different face, the plate a few
 * pixels off, the whole lit cooler. That is what Wan then animates, and what
 * showed as a double image when the clip opened on the real photo (job
 * 12d724a5). With the photo back in the middle the first frame is the photo.
 * Its colour is moved to the drawn middle's, channel by channel (the gain
 * held to 0.8 to 1.25), and its edge feathered wide, since a hard edge showed
 * the photo's darker wall as a rectangle on the drawn one.
 *
 * @param {{ x: number, y: number, w: number, h: number }} place the photo's place in the wide still, in pixels
 * @param {Uint8Array} photoRgb the photo as RGB bytes
 * @param {Uint8Array} middleRgb the drawn middle as RGB bytes
 */
export function photoPasteFilter(place, photoRgb, middleRgb) {
	const ok = [place?.x, place?.y, place?.w, place?.h].every((v) => Number.isFinite(v) && v >= 0);
	if (!ok || place.w < 16 || place.h < 16) return null;
	const stats = (data, c) => {
		const n = Math.floor((data?.length ?? 0) / 3);
		if (!n) return null;
		let sum = 0;
		let squares = 0;
		for (let i = c; i < n * 3; i += 3) {
			sum += data[i];
			squares += data[i] * data[i];
		}
		const mean = sum / n;
		return { mean, spread: Math.sqrt(Math.max(0, squares / n - mean * mean)) };
	};
	const lut = ["r", "g", "b"].map((name, c) => {
		const from = stats(photoRgb, c);
		const to = stats(middleRgb, c);
		if (!from || !to || !(from.spread > 0)) return `${name}='val'`;
		const gain = Math.min(1.25, Math.max(0.8, to.spread / from.spread));
		return `${name}='clip((val-${from.mean.toFixed(2)})*${gain.toFixed(3)}+${to.mean.toFixed(2)},0,255)'`;
	});
	const feather = Math.max(2, Math.round(place.w * PHOTO_PASTE_FEATHER));
	const edge = `clip(min(min(X,W-1-X),min(Y,H-1-Y))/${feather},0,1)`;
	return (
		`[1:v]scale=${place.w}:${place.h}:flags=lanczos,lutrgb=${lut.join(":")},format=rgba,` +
		`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='255*${edge}*${edge}*(3-2*${edge})'[photo];` +
		`[0:v][photo]overlay=${place.x}:${place.y}:format=auto`
	);
}

/** The opening pull-back holds on the photo's framing this long, then takes this long to reach the wide shot. */
export const PULL_BACK_HOLD_SEC = 0.25;
export const PULL_BACK_MOVE_SEC = 1.25;
/** The photo laid over the opening is gone this long after the hold. */
export const PULL_BACK_FADE_SEC = 0.2;

/**
 * The ffmpeg graph that opens a clip on `rect` (the photo's place in the wide
 * shot, as shares) and eases out to the whole frame, leaving the rest of the
 * clip untouched. The moving part is enlarged four times first: zoompan steps
 * in whole source pixels, which shows as a shake at the clip's own size.
 *
 * @param {{ x: number, y: number, w: number, h: number }} rect
 * @param {{ width: number, height: number, fps: number, frames?: number, photo?: boolean }} clip `photo` when the photo is input 1
 */
export function pullBackFilter(rect, clip) {
	const { width, height, fps } = clip;
	const ok = [rect?.x, rect?.y, rect?.w, rect?.h, width, height, fps].every((v) => Number.isFinite(v));
	if (!ok || rect.w <= 0.1 || rect.w >= 0.95 || fps <= 0) return null;
	const hold = Math.round(PULL_BACK_HOLD_SEC * fps);
	const move = Math.max(2, Math.round(PULL_BACK_MOVE_SEC * fps));
	const end = hold + move;
	if (Number.isFinite(clip.frames) && clip.frames <= end + 1) return null;
	// Smoothstep from 0 on the photo's framing to 1 on the whole frame.
	const t = `clip((on-${hold})/${move},0,1)`;
	const e = `(${t}*${t}*(3-2*${t}))`;
	const zoom = `1/(${rect.w}+(1-${rect.w})*${e})`;
	const pan = `zoompan=z='${zoom}':x='iw*${rect.x}*(1-${e})':y='ih*${rect.y}*(1-${e})':d=1:s=${width}x${height}:fps=${fps}`;
	const big = { w: width * 4, h: height * 4 };
	const graph = [
		"[0:v]split[open][rest]",
		`[open]trim=end_frame=${end},setpts=PTS-STARTPTS,scale=${big.w}:${big.h}:flags=lanczos,${pan},setsar=1[zoomed]`,
		`[rest]trim=start_frame=${end},setpts=PTS-STARTPTS,setsar=1[tail]`,
	];
	if (clip.photo) {
		// The photo itself over its own place, moved by the same pull-back: whole while the
		// clip holds, gone PULL_BACK_FADE_SEC later. The enlargement of the wide shot under it
		// is soft at draft size, and by then the frame is wide enough not to show it.
		const pw = Math.round((big.w * rect.w) / 2) * 2;
		const ph = Math.round((big.h * rect.h) / 2) * 2;
		const fade = Math.max(2, Math.round(PULL_BACK_FADE_SEC * fps));
		graph.push(
			`[1:v]trim=end_frame=${end},setpts=PTS-STARTPTS,format=yuva444p,scale=${pw}:${ph}:flags=lanczos,` +
				`pad=${big.w}:${big.h}:${Math.round(big.w * rect.x)}:${Math.round(big.h * rect.y)}:color=black@0,${pan},` +
				`fade=t=out:s=${hold}:n=${fade}:alpha=1[photo]`,
			"[zoomed][photo]overlay=format=auto,format=yuv420p,setsar=1[opened]",
			"[opened][tail]concat=n=2:v=1:a=0[v]",
		);
	} else {
		graph.push("[zoomed][tail]concat=n=2:v=1:a=0[v]");
	}
	return graph.join(";");
}

/**
 * Added to the caller's motion when the clip starts from a shot with room to
 * stand: "she stands up" alone leaves Wan to shift her on the seat.
 */
export const STAND_UP_MOTION =
	"The person leans forward, pushes off the seat with both hands and straightens the legs until fully upright " +
	"on the floor, facing the camera with arms at the sides. One continuous movement. The camera stays still.";

/**
 * The prompt that puts the photo's person back on the last frame of a stand-up
 * clip. Wan redraws her as she rises: by the end the face is another woman's
 * and the top has changed shape (job 2a696526). klein holds a picture it is
 * only asked to touch up, so the last frame stays (Picture 1: the room, the
 * pose, the framing) and she is taken from the photo (Picture 2). Wan then
 * draws the clip again towards that frame. By hand on that job the second
 * clip ended on her own face, smiling, in the same room (job aca19537).
 */
export function standUpEndFacePrompt() {
	return (
		"Picture 1 stays as it is: the same room, the same standing pose, the same framing and everything in it. " +
		"The person in Picture 1 gets the face, hair, clothes and build of the person in Picture 2."
	);
}

/** "Sits up": a movement on the seat that takes Wan its full motion length, like standing up. */
export const SIT_UP_RE = /\b(?:sits?\s+up|sitting\s+up|sat\s+up)\b/i;

/** A nose that rose by at least this share of the standing torso between the start and the end of a clip stood up. */
export const STOOD_RISE_MIN = 0.3;
/** A wrist this far above the hips (in torsos) or this far out from them (in shoulder widths) is a raised arm. */
export const ARM_LIFT_MAX = 0.45;
export const ARM_SPREAD_MAX = 1.25;
/** A stand-up is never cut shorter than this. */
export const STAND_UP_MIN_SEC = 2;

/**
 * A stand-up read across the whole clip instead of on one frame.
 *
 * One frame cannot say whether she stood: seated with her legs towards the
 * camera reads "upright" (job f74145fd refused two good stills for it). The
 * clip can, because the camera is the same from first frame to last: the nose
 * of three clips that stood rose by 0.56, 0.73 and 0.89 of the standing torso
 * (jobs 93b2fd9d, e6868da8, b5a9dbdd) and by 0.52 on 185a790c, where the
 * camera drifted back; on ba6acb45, where she only shifted on the seat, it
 * fell by 0.06.
 *
 * It also says when to stop. Wan stands her up and then spreads her arms
 * (wrists 0.5 to 0.95 torsos above the hips and 1.4 to 1.8 shoulder widths
 * out, against 0.25 to 0.35 and 0.8 to 1.05 with the arms down). `armsOutSec`
 * is when they go out and stay out once she is up. `cutSec` is where the clip
 * can end before that: after the last sample with her arms down, and only
 * when she had stood settled for two samples by then. A clip with arms out
 * and no such place is one to draw again.
 *
 * @typedef {{ x: number, y: number, score: number } | null} TrackPoint
 * @typedef {{ t: number, nose?: TrackPoint, leftShoulder?: TrackPoint, rightShoulder?: TrackPoint, leftHip?: TrackPoint, rightHip?: TrackPoint, leftWrist?: TrackPoint, rightWrist?: TrackPoint } | null} TrackSample
 * @param {TrackSample[]} samples in time order
 * @param {{ stepSec?: number }} [opts] the time between samples
 * @returns {{ stood: boolean, rise: number, cutSec: number | null, armsOutSec: number | null, read: number } | null} null when too little of the clip could be read
 */
export function standUpTrack(samples, opts = {}) {
	const seen = (p, min) => Boolean(p) && Number.isFinite(p.x) && Number.isFinite(p.y) && p.score >= min;
	const ok = (p) => seen(p, 0.5);
	// The nose carries the rise and is read on nearly every frame. Shoulders and hips are
	// surer standing than seated, so a frame without them still counts for the rise.
	const body = (samples ?? [])
		.filter((s) => s && ok(s.nose))
		.map((s) => {
			// Hips in a tight seated shot score 0.22 to 0.34 and still sit in the right place (ba6acb45 read on the box).
			const framed = [s.leftShoulder, s.rightShoulder, s.leftHip, s.rightHip].every((p) => seen(p, 0.2));
			if (!framed) return { t: s.t, nose: s.nose.y, torso: null, raised: false, armsRead: false };
			const hipX = (s.leftHip.x + s.rightHip.x) / 2;
			const hipY = (s.leftHip.y + s.rightHip.y) / 2;
			const torso = hipY - (s.leftShoulder.y + s.rightShoulder.y) / 2;
			const width = Math.abs(s.leftShoulder.x - s.rightShoulder.x);
			// A wrist the reader is unsure of says nothing either way.
			const wrists = [s.leftWrist, s.rightWrist].filter(ok);
			const measurable = torso > 0 && width > 0;
			const raised =
				measurable && wrists.some((w) => (hipY - w.y) / torso > ARM_LIFT_MAX || Math.abs(w.x - hipX) / width > ARM_SPREAD_MAX);
			return { t: s.t, nose: s.nose.y, torso: torso > 0 ? torso : null, raised, armsRead: measurable && wrists.length > 0 };
		});
	if (body.length < 4) return null;
	const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
	const start = median(body.slice(0, 3).map((b) => b.nose));
	const end = median(body.slice(-3).map((b) => b.nose));
	const torsos = body.filter((b) => b.torso != null).map((b) => b.torso);
	if (!torsos.length) return null;
	const torso = median(torsos.slice(-3));
	const rise = Math.round(((start - end) / torso) * 100) / 100;
	const stood = rise >= STOOD_RISE_MIN;
	const out = { stood, rise, cutSec: null, armsOutSec: null, read: body.length };
	if (!stood) return out;
	// Up: within a tenth of the rise of where the head ends. At a fifth she is still straightening.
	// And no longer rising: e6868da8 is inside that tenth at 2.0 s with a fifth of the rise still to come.
	const up = (b, i) =>
		b.nose <= end + (start - end) * 0.1 && (i === body.length - 1 || Math.abs(body[i + 1].nose - b.nose) < (start - end) * 0.1);
	const firstUp = body.findIndex(up);
	if (firstUp < 0) return out;
	const out1 = body.findIndex((b, i) => i >= firstUp && b.armsRead && b.raised);
	if (out1 < 0) return out;
	const later = body.slice(out1).filter((b) => b.armsRead);
	// Arms that come back down are a gesture, and the clip is left whole.
	if (later.filter((b) => b.raised).length / later.length < 0.7) return out;
	out.armsOutSec = body[out1].t;
	// A clip can end before the arms go out only if she has stood settled for two samples
	// first: cut on the first one, job 876b715c ended while she was still straightening.
	const settled = body.slice(firstUp, out1).filter((b) => b.armsRead && !b.raised).length;
	if (settled < 2) return out;
	const step = Number.isFinite(opts.stepSec) ? opts.stepSec : 0.25;
	const cut = Math.round((body[out1 - 1].t + step / 2) * 100) / 100;
	if (cut >= STAND_UP_MIN_SEC) out.cutSec = cut;
	return out;
}
