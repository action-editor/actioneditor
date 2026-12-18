/**
 * Physique description for an avatar, used to condition generated end stills.
 *
 * Why this exists: the end-anchor still is produced by Qwen-Image-Edit at
 * denoise 1 and CFG 1 — it regenerates from pure noise with no source latent,
 * and applies no guidance. The relational instruction that used to carry
 * physique ("copy that exact silhouette, same body size and build") has no
 * referent under those settings and measurably does nothing: the anchor came
 * back 24% narrower at the torso than the source still, and the video model
 * then reproduced the anchor to within 2%.
 *
 * A description works where a comparison does not, because it is something the
 * model can render directly. So we derive one once per avatar and cache it.
 *
 * Derivation is not free — it needs the vision model, and a worker box runs
 * Chrome XOR Comfy XOR the LLM, so describing a still mid-scene would evict Wan
 * and cost more than the anchor it is trying to fix. Hence: cached per avatar,
 * filled lazily and out of band, never blocking a render.
 */

import { getServiceSupabase } from "../supabase/service";
import { VISION_MINOR_PHRASE } from "../vision/understand";

/**
 * Asks for physique in concrete, renderable terms. Deliberately not "is this
 * person fat" — the useful output is the shape a generator can draw, and the
 * phrasing steers toward build and proportion rather than a judgement.
 *
 * Vision models round extreme builds toward a typical adult ("curvaceous",
 * "athletic"). Qwen-Image-Edit then rounds again. The question asks the
 * describer to overshoot so the cached sentence is already past average.
 */
export const AVATAR_APPEARANCE_QUESTION =
	"Describe this person's body type and build in one sentence, as you would describe them to an artist who must draw the same person. Cover overall body size and weight, torso and waist shape, and limb thickness. Overstate in whichever direction they already sit: extremely heavy not curvaceous, extremely thin not athletic. If they are far from a typical adult build, say so in concrete terms — do not round toward an average or idealized body. Do not describe clothing, background, face, or hair.";

/** Longer than this is prompt bloat that crowds out the pose instruction. */
const MAX_APPEARANCE_CHARS = 240;

/**
 * Qwen-Image-Edit at denoise 1 regenerates the body from a prior. Measured on
 * extreme builds, that prior is an average adult, so a faithful description
 * still comes back slimmer (or fuller) than the source. Overshooting the
 * description in the source's direction is what lands near the original after
 * that pull. Average / mixed builds are left alone — amplifying those would
 * invent an extreme that was never there.
 */
/**
 * Stacked physique block, not a polite sentence. Whole-body "fatter" is too
 * vague — Qwen averages each part on its own — so the overshoot names the
 * parts the generate prompts already use (stomach, hips, thighs, shoulders,
 * arms, chest). Qwen-Image does not parse A1111 `((((word))))` attention;
 * parens stay as extra tokens, the working part is the repeated named parts.
 * Average builds never get this block.
 */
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

/**
 * Qwen has no A1111 attention. Repeating the overshoot is how tokens outvote
 * the average-adult prior. Bookend the pose instruction with this many copies.
 */
export const OVERSHOOT_REPEAT = 3;

export function repeatPhysiqueBlock(block: string, times: number = OVERSHOOT_REPEAT): string {
	const text = String(block ?? "").trim();
	const n = Math.max(1, Math.min(8, Math.floor(times)));
	if (!text) return "";
	return Array.from({ length: n }, () => text).join(" ");
}

/**
 * Put the physique stack at both ends so a long pose instruction cannot bury it.
 * Transformers overweight the start and the end; the average-adult prior sits
 * in the middle of the model's training mass.
 */
export function bookendPhysique(middle: string, physique: string): string {
	const pose = String(middle ?? "").trim();
	const body = String(physique ?? "").trim();
	if (!body) return pose;
	if (!pose) return body;
	return `${body} ${pose} ${body}`;
}

const HEAVY_RE =
	/\b(?:heavy|heavier|fat|obese|overweight|chubby|plump|voluptuous|curvaceous|plus[- ]size|full[- ]figured|thick|wide|large|belly)\b/gi;
const THIN_RE =
	/\b(?:thin|thinner|slim|slimmer|skinny|slender|lean|wiry|petite|gaunt|bony|underweight|willowy|narrow|slight)\b/gi;

export type AppearanceDirection = "heavy" | "thin" | null;

export function appearanceDirection(text: string): AppearanceDirection {
	const src = String(text ?? "");
	const heavy = src.match(HEAVY_RE)?.length ?? 0;
	const thin = src.match(THIN_RE)?.length ?? 0;
	if (heavy === thin) return null;
	return heavy > thin ? "heavy" : "thin";
}

function physiqueHits(text: string, dir: "heavy" | "thin"): number {
	const re = dir === "heavy" ? /much fatter body/gi : /much thinner body/gi;
	return text.match(re)?.length ?? 0;
}

function boostPoliteRoundDown(text: string, dir: "heavy" | "thin"): string {
	if (dir === "heavy") {
		return text
			.replace(/\bcurvaceous\b/gi, "extremely heavy")
			.replace(/\bplus[- ]size\b/gi, "extremely heavy")
			.replace(/\bfull[- ]figured\b/gi, "extremely heavy")
			.replace(/\s+/g, " ")
			.trim();
	}
	return text
		.replace(/\bathletic\b/gi, "extremely slim")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Prompt-side physique: overstate in the source's direction so Qwen's pull
 * toward an average adult lands closer to the still. Idempotent. Does not
 * rewrite the cached vision sentence — call this when sending to a generator.
 */
export function overshootAppearance(answer: string | null | undefined): string {
	const text = sanitizeAppearance(answer);
	if (!text) return "";
	const dir = appearanceDirection(text);
	if (!dir) return text;
	const boosted = boostPoliteRoundDown(text, dir);
	const suffix = dir === "heavy" ? OVERSHOOT_HEAVY : OVERSHOOT_THIN;
	const budget = MAX_APPEARANCE_CHARS;
	const base =
		boosted.length <= budget
			? boosted
			: (() => {
					const cut = boosted.slice(0, budget);
					const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(", "));
					return (stop > 60 ? cut.slice(0, stop) : cut).trim();
				})();
	const have = physiqueHits(base, dir);
	const need = Math.max(0, OVERSHOOT_REPEAT - have);
	if (need === 0) return base;
	return `${base} ${repeatPhysiqueBlock(suffix, need)}`.trim();
}

/**
 * Turn a raw vision answer into something safe to paste into an image prompt,
 * or "" if it must not be used.
 *
 * Older vision answers replaced every string with the VISION_MINOR_PHRASE
 * sentinel instead of describing the body; a stored one must never reach a
 * generator prompt, since it is not a description. Anything we cannot
 * positively identify as a body description is dropped.
 */
export function sanitizeAppearance(answer: string | null | undefined): string {
	const text = String(answer ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return "";
	if (text.toLowerCase().includes(VISION_MINOR_PHRASE.toLowerCase())) return "";
	// Markdown and quotes survive the model more often than they should, and a
	// stray ** or trailing quote changes how the image model reads the clause.
	const clean = text
		.replace(/[*_`#]+/g, "")
		.replace(/^["'\s]+|["'\s]+$/g, "")
		.trim();
	if (clean.length < 8) return "";
	if (clean.length <= MAX_APPEARANCE_CHARS) return clean;
	// Cut at a sentence or clause boundary so the prompt does not end mid-word.
	const cut = clean.slice(0, MAX_APPEARANCE_CHARS);
	const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(", "));
	return (stop > 60 ? cut.slice(0, stop) : cut).trim();
}

/**
 * Marks a vision job as an appearance derivation and names the avatar to write
 * back to. The vision tool itself is generic, so without this the completion
 * handler has no way to tell this job from a user asking a question about a
 * frame.
 */
export const APPEARANCE_JOB_AVATAR_ARG = "__avatarAppearanceFor";

/** Pull the usable description out of an `ask` mode vision result. */
export function appearanceFromVisionResult(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const obj = result as Record<string, unknown>;
	const structured =
		obj.structured && typeof obj.structured === "object"
			? (obj.structured as Record<string, unknown>)
			: obj;
	const answer =
		typeof structured.answer === "string"
			? structured.answer
			: typeof obj.text === "string"
				? obj.text
				: "";
	return sanitizeAppearance(answer);
}

export type AvatarAppearanceRow = {
	id: string;
	appearance_description: string | null;
	source_images: unknown;
};

/** First usable still URL on an avatar row, for the vision call. */
export function avatarStillUrl(row: AvatarAppearanceRow): string {
	const images = Array.isArray(row.source_images) ? row.source_images : [];
	for (const img of images) {
		if (img && typeof img === "object" && (img as { kind?: unknown }).kind === "model") continue;
		const url =
			typeof img === "string"
				? img
				: typeof (img as { url?: unknown })?.url === "string"
					? (img as { url: string }).url
					: "";
		if (/\.(glb|gltf|vrm)(\?|$)/i.test(url)) continue;
		if (url.startsWith("http")) return url;
	}
	return "";
}

/** The service client, typed the way the rest of lib/ types it. */
type ServiceSupabase = ReturnType<typeof getServiceSupabase>;

/**
 * Persist the description once the vision job lands.
 *
 * Deliberately never clears an existing value: a later job that comes back
 * empty (refusal, a still that no longer resolves) should leave a good
 * description alone rather than blanking it.
 */
export async function syncAvatarAppearanceFromJob(opts: {
	supabase: ServiceSupabase;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<string> {
	const avatarId = opts.args?.[APPEARANCE_JOB_AVATAR_ARG];
	if (typeof avatarId !== "string" || !avatarId) return "";
	if (opts.status !== "done") return "";
	const description = appearanceFromVisionResult(opts.result);
	if (!description) return "";
	const { error } = await opts.supabase
		.from("user_avatars")
		.update({ appearance_description: description })
		.eq("id", avatarId);
	if (error) return "";
	return description;
}

/**
 * Read the cached description, and if it is missing, ask for one.
 *
 * Returns whatever is available *now* — deriving takes a vision job, and a
 * render must never wait on it. The first scene for a new avatar therefore
 * renders without a description and later ones get it, which is the right
 * trade: blocking a render on a description would cost more than the drift it
 * prevents, and the anchor degrades to its previous behaviour rather than
 * failing.
 */
export async function ensureAvatarAppearance(opts: {
	supabase: ServiceSupabase;
	userId: string;
	avatarId: string;
	enqueue?: (job: {
		userId: string;
		tool: string;
		args: Record<string, unknown>;
	}) => Promise<unknown>;
}): Promise<string> {
	if (!opts.avatarId) return "";
	const { data } = await opts.supabase
		.from("user_avatars")
		.select("id,appearance_description,source_images")
		.eq("id", opts.avatarId)
		.maybeSingle();
	const row = (data ?? null) as AvatarAppearanceRow | null;
	if (!row) return "";
	const cached = sanitizeAppearance(row.appearance_description);
	if (cached) return overshootAppearance(cached);
	const still = avatarStillUrl(row);
	if (!still || !opts.enqueue) return "";
	try {
		await opts.enqueue({
			userId: opts.userId,
			tool: "media_understand",
			args: {
				mode: "ask",
				question: AVATAR_APPEARANCE_QUESTION,
				images: [still],
				[APPEARANCE_JOB_AVATAR_ARG]: opts.avatarId,
			},
		});
	} catch {
		// Best effort: a failed enqueue just means no description this time.
	}
	return "";
}
