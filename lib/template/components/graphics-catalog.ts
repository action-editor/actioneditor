/**
 * The motion graphics catalog: kinds a person clicks in the Graphics panel,
 * an MCP client inserts, and the AI Director picks per beat. Same shape as
 * `KindDef` plus `family: "graphic"`, a `defaultMotion` and a `defaultSeconds`.
 * Pure and browser-safe: it never imports db.ts or seed.ts, so the guest
 * editor ships it as static JSON.
 */

import type { MotionSpec } from "./motion";
import type { KindDef, SlotDef } from "./types";

export type GraphicGroup = "media" | "diagram" | "text" | "shape" | "particle" | "lottie";

export interface GraphicOption {
	key: string;
	values: readonly string[];
	default: string;
	hint?: string;
}

export interface GraphicKindDef extends KindDef {
	family: "graphic";
	group: GraphicGroup;
	defaultMotion: Partial<MotionSpec>;
	defaultSeconds: number;
	/** Nothing else on screen: the kind fills the frame. */
	exclusive?: boolean;
	/** Enum knobs specific to the kind (mode, direction, shape, focus), passed in `values`. */
	options?: GraphicOption[];
	/** Least seconds between two of this kind (Director thinning). */
	minGapSec: number;
	/** The Director may pick this kind. Per-request enums are built from these. */
	directorPick: boolean;
}

const BG = { color: "#00000000" };
const NO_RECIPES = { defaults: {}, options: [] };

function text(key: string, maxLength: number, required = true, hint?: string): SlotDef {
	return { key, type: "text", required, maxLength, ...(hint ? { hint } : {}) };
}
function media(key = "MEDIA", opts?: { min?: number; max?: number; hint?: string }): SlotDef {
	const multi = (opts?.max ?? 1) > 1;
	return {
		key,
		type: "media",
		required: true,
		...(multi ? { multi: true, minItems: opts?.min ?? 2, maxItems: opts?.max } : {}),
		...(opts?.hint ? { hint: opts.hint } : {}),
	};
}

function def(
	slug: string,
	name: string,
	description: string,
	group: GraphicGroup,
	slots: SlotDef[],
	defaultMotion: Partial<MotionSpec>,
	defaultSeconds: number,
	extra?: Partial<Pick<GraphicKindDef, "exclusive" | "options" | "minGapSec" | "directorPick" | "tags">>,
): GraphicKindDef {
	return {
		slug,
		name,
		description,
		role: "content",
		slots,
		background: BG,
		motion: NO_RECIPES,
		tags: ["graphic", group, ...(extra?.tags ?? [])],
		sortOrder: 0,
		isBuiltin: true,
		family: "graphic",
		group,
		defaultMotion,
		defaultSeconds,
		minGapSec: extra?.minGapSec ?? 4,
		directorPick: extra?.directorPick ?? true,
		...(extra?.exclusive ? { exclusive: true } : {}),
		...(extra?.options ? { options: extra.options } : {}),
	};
}

export const MEDIA_SWAP_MODES = ["push", "stack", "carousel"] as const;
export const FLOW_DIRECTIONS = ["lr", "tb"] as const;
export const HIGHLIGHT_SHAPES = ["rect", "circle"] as const;
export const ZOOM_FOCUS = ["tl", "tr", "bl", "br", "c"] as const;

export const GRAPHIC_KIND_DEFS: GraphicKindDef[] = [
	// ---- Media motion graphics (the core) ----
	def("floating_clip", "Floating clip", "A clip flies in beside the speaker, floats, then flies back. The workhorse picture-in-picture.", "media", [media()], { enter: "fly-left", rest: "pip-tr", idle: "float", exit: "fly-back", frame: "rounded", shadow: true }, 5, { minGapSec: 4 }),
	def("orbit_clip", "Orbit clip", "A clip arcs around the speaker's face into a corner.", "media", [media()], { enter: "orbit", rest: "pip-tr", idle: "float", exit: "fly-back", frame: "rounded", path: "arc" }, 5, { minGapSec: 6 }),
	def("media_swap", "Media swap", "Two to four clips take turns in one zone: push, stack or carousel.", "media", [media("MEDIA", { min: 2, max: 4 })], { enter: "fly-left", rest: "pip-tr", idle: "none", exit: "fly-back", frame: "rounded" }, 6, { minGapSec: 8, options: [{ key: "mode", values: MEDIA_SWAP_MODES, default: "push" }] }),
	def("broll_push", "B-roll push", "Full-frame b-roll with a slow push-in while the speaker keeps talking.", "media", [media()], { enter: "none", rest: "full", idle: "none", exit: "fade", frame: "none", shadow: false }, 4, { minGapSec: 6 }),
	def("tracked_clip", "Tracked clip", "A clip that follows the face, a hand or a custom region.", "media", [media(), { key: "TARGET", type: "target", required: false, hint: "face | hand | x,y,w,h" }], { enter: "pop", idle: "none", exit: "shrink", frame: "circle", follow: "face" }, 5, { minGapSec: 8, directorPick: false }),
	def("split_vs", "Split versus", "Two clips slam in from their sides with an optional label between them.", "media", [media("MEDIA_LEFT"), media("MEDIA_RIGHT"), text("LABEL", 12, false, "VS")], { enter: "fly-left", rest: "full", idle: "none", exit: "fade", frame: "none" }, 5, { exclusive: true, minGapSec: 10 }),
	def("phone_frame", "Phone frame", "A screen recording spins into a tilted phone on the free side.", "media", [media()], { enter: "spin-in", rest: "right", idle: "float", exit: "fly-back", frame: "phone", emphasis: "tilt3d" }, 6, { minGapSec: 8 }),
	def("laptop_frame", "Laptop frame", "A screen recording unfolds inside a laptop.", "media", [media()], { enter: "unfold", rest: "center", idle: "none", exit: "fade", frame: "laptop" }, 6, { minGapSec: 8 }),
	def("stack_3d", "3D stack", "Two to five cards fanned in 3D; one flips forward per beat.", "media", [media("MEDIA", { min: 2, max: 5 })], { enter: "fly-bottom", rest: "right", idle: "none", exit: "fade", frame: "rounded", emphasis: "flip3d" }, 6, { minGapSec: 10, directorPick: false }),
	def("circle_bubble", "Circle bubble", "A round reaction bubble pops in and bobs. A second speaker or a reaction.", "media", [media()], { enter: "pop", rest: "pip-bl", idle: "bob", exit: "shrink", frame: "circle" }, 4, { minGapSec: 5 }),
	def("zoom_still", "Zoom still", "A screenshot held centre while the camera pushes toward a corner.", "media", [media()], { enter: "none", rest: "center", idle: "none", exit: "fade", frame: "rounded" }, 4, { minGapSec: 5, options: [{ key: "FOCUS", values: ZOOM_FOCUS, default: "c" }] }),
	def("grid_wall", "Grid wall", "Four to nine tiles drop in one by one.", "media", [media("MEDIA", { min: 4, max: 9 })], { enter: "drop", rest: "full", idle: "none", exit: "fade", frame: "rounded" }, 6, { exclusive: true, minGapSec: 12, directorPick: false }),
	def("before_after", "Before / after", "A wipe reveals the right picture over the left.", "media", [media("MEDIA_LEFT"), media("MEDIA_RIGHT")], { enter: "none", rest: "full", idle: "none", exit: "none", frame: "none" }, 5, { exclusive: true, minGapSec: 10, directorPick: false }),

	// ---- Diagram kinds ----
	def("converge", "Converge", "Two or three items fly from the edges to the centre and merge into a target. A + B = C.", "diagram", [media("MEDIA", { min: 2, max: 3 }), { key: "TARGET", type: "media", required: false, hint: "media or text ≤ 24" }, { key: "LABELS", type: "text", required: false, multi: true, maxLength: 24, hint: "one per item" }], { enter: "fly-left", rest: "center", idle: "none", exit: "shrink", frame: "rounded" }, 6, { exclusive: true, minGapSec: 12 }),
	def("cycle", "Cycle", "Items on a loop with arrows between them; one travels the loop per beat.", "diagram", [{ key: "ITEMS", type: "text", required: true, multi: true, maxLength: 24 }, media("MEDIA", { min: 2, max: 5 }), { key: "LABELS", type: "text", required: false, multi: true, maxLength: 24 }], { enter: "pop", rest: "center", idle: "none", exit: "fade", frame: "circle" }, 8, { exclusive: true, minGapSec: 14 }),
	def("flow", "Flow", "Items travel along an arrow in order, pausing at each station.", "diagram", [{ key: "ITEMS", type: "text", required: true, multi: true, maxLength: 24 }, media("MEDIA", { min: 2, max: 5 }), { key: "LABELS", type: "text", required: false, multi: true, maxLength: 24 }], { enter: "fly-left", rest: "center", idle: "none", exit: "fade", frame: "rounded" }, 8, { exclusive: true, minGapSec: 14, options: [{ key: "direction", values: FLOW_DIRECTIONS, default: "lr" }] }),

	// ---- Text and shape graphics ----
	def("keyword_pop", "Keyword pop", "One word pops on screen for a beat.", "text", [text("TEXT", 24)], { enter: "pop", rest: "top", idle: "none", exit: "shrink", frame: "none" }, 1.8, { minGapSec: 3 }),
	def("callout_box", "Callout box", "A short note in a box flies in from the free side.", "text", [text("TEXT", 60), text("LABEL", 16, false)], { enter: "fly-left", rest: "left", idle: "none", exit: "fly-back", frame: "rounded" }, 3, { minGapSec: 5 }),
	def("lower_third", "Lower third", "Name and role, bottom-left.", "text", [text("NAME", 40), text("ROLE", 60, false)], { enter: "fly-left", rest: "bottom", idle: "none", exit: "fly-back", frame: "none" }, 4, { minGapSec: 30 }),
	def("number_counter", "Number counter", "A number counts up with its label.", "text", [text("STAT", 16, true, "has a digit"), text("LABEL", 40, false)], { enter: "pop", rest: "top", idle: "none", exit: "fade", frame: "none" }, 3, { minGapSec: 6 }),
	def("step_list", "Step list", "Two to five lines accumulate on the free side.", "text", [{ key: "ITEMS", type: "text", required: true, multi: true, maxLength: 40 }], { enter: "fly-left", rest: "left", idle: "none", exit: "fade", frame: "none" }, 6, { minGapSec: 10 }),
	def("chapter_card", "Chapter card", "A full-frame title over a dip to black.", "text", [text("TITLE", 40), text("NUMBER", 4, false)], { enter: "none", rest: "full", idle: "none", exit: "fade", frame: "none", shadow: false }, 1.5, { exclusive: true, minGapSec: 20 }),
	def("quote_card", "Quote card", "A quote on a plate across the lower two-thirds.", "text", [text("QUOTE", 140), text("ATTRIBUTION", 40, false)], { enter: "fly-bottom", rest: "bottom", idle: "none", exit: "fade", frame: "rounded" }, 5, { minGapSec: 12 }),
	def("arrow_pointer", "Arrow pointer", "An arrow draws on along a path to a target.", "shape", [{ key: "TARGET", type: "target", required: true, hint: "face | x,y,w,h" }], { enter: "fly-left", rest: "center", idle: "bob", exit: "fade", frame: "none", shadow: false }, 2.5, { minGapSec: 5, directorPick: false }),
	def("highlight_box", "Highlight box", "Draws a box or circle around a target and dims the rest.", "shape", [{ key: "TARGET", type: "target", required: true, hint: "x,y,w,h" }], { enter: "none", rest: "center", idle: "none", exit: "fade", frame: "none", shadow: false }, 3, { minGapSec: 5, options: [{ key: "shape", values: HIGHLIGHT_SHAPES, default: "rect" }] }),
	def("url_bar", "URL bar", "A link in a pill above the caption band.", "shape", [text("URL", 60)], { enter: "fly-bottom", rest: "bottom", idle: "none", exit: "fade", frame: "pill" }, 4, { minGapSec: 20, directorPick: false }),
	def("sticker", "Sticker", "An emoji or SVG pops in and sways.", "shape", [text("EMOJI", 8, false), { key: "SVG", type: "text", required: false, maxLength: 20000, hint: "inline SVG" }], { enter: "pop", rest: "pip-tl", idle: "sway", exit: "shrink", frame: "none", shadow: false }, 2.5, { minGapSec: 4 }),
	def("progress_bar", "Progress bar", "A bar fills across the bottom.", "shape", [], { enter: "none", rest: "bottom", idle: "none", exit: "fade", frame: "none", shadow: false }, 5, { minGapSec: 20, directorPick: false }),

	// ---- Particles ----
	def("confetti", "Confetti", "A burst of confetti.", "particle", [], { enter: "none", rest: "full", idle: "none", exit: "fade", frame: "none", shadow: false }, 3, { minGapSec: 15, directorPick: false }),
	def("sparkle", "Sparkle", "A shimmer of sparkles.", "particle", [], { enter: "none", rest: "full", idle: "none", exit: "fade", frame: "none", shadow: false }, 3, { minGapSec: 10, directorPick: false }),
	def("smoke", "Smoke", "Drifting smoke.", "particle", [], { enter: "none", rest: "full", idle: "none", exit: "fade", frame: "none", shadow: false }, 4, { minGapSec: 15, directorPick: false }),

	// ---- Bring your own ----
	def("custom_lottie", "Custom Lottie", "Your own After Effects / LottieFiles export with the same enter, rest, idle and exit knobs.", "lottie", [{ key: "LOTTIE", type: "lottie", required: true, hint: "url, mediaId or inline JSON" }, text("TEXT", 40, false)], { enter: "pop", rest: "pip-tr", idle: "none", exit: "fade", frame: "none", shadow: false }, 3, { minGapSec: 6, directorPick: false }),
];

GRAPHIC_KIND_DEFS.forEach((k, i) => {
	k.sortOrder = 1000 + i * 10;
});

export const GRAPHIC_KIND_BY_SLUG: ReadonlyMap<string, GraphicKindDef> = new Map(
	GRAPHIC_KIND_DEFS.map((k) => [k.slug, k]),
);

export function getGraphicKind(slug: string): GraphicKindDef | undefined {
	return GRAPHIC_KIND_BY_SLUG.get(slug);
}

export function isGraphicKind(slug: string): boolean {
	return GRAPHIC_KIND_BY_SLUG.has(slug);
}

/** Particle preset per particle kind (packages/actioneditor-core/src/effects/particle-presets.ts). */
export const PARTICLE_PRESET: Record<string, string> = {
	confetti: "confetti-celebration",
	sparkle: "sparkle-magic",
	smoke: "smoke-drift",
};

/** The slugs the Director may pick, in catalog order; user kinds are appended per request. */
export function directorGraphicKinds(): string[] {
	return GRAPHIC_KIND_DEFS.filter((k) => k.directorPick).map((k) => k.slug);
}

/** The enum values of every knob, for `template_component_list { family: "graphic" }`. */
export function motionKnobs(): Record<string, readonly string[]> {
	// Imported lazily by callers that need the lists; kept here as a stable name.
	return GRAPHIC_MOTION_KNOBS;
}

export const GRAPHIC_MOTION_KNOBS: Record<string, readonly string[]> = {
	enter: ["none", "fade", "fly-left", "fly-right", "fly-top", "fly-bottom", "drop", "pop", "orbit", "spin-in", "unfold"],
	rest: ["pip-tl", "pip-tr", "pip-bl", "pip-br", "left", "right", "top", "bottom", "center", "full"],
	idle: ["none", "float", "bob", "breathe", "sway", "drift"],
	exit: ["none", "fly-back", "shrink", "fade", "drop-out", "spin-out"],
	frame: ["none", "rounded", "circle", "pill", "phone", "laptop", "polaroid", "glass"],
	path: ["none", "arc", "spiral", "figure8", "bounce", "zigzag"],
	emphasis: ["none", "shake", "pulse", "glow", "tilt3d", "flip3d"],
	speed: ["slow", "normal", "fast"],
	follow: ["face", "hand", "custom"],
	look: ["clean", "punchy", "playful", "corporate", "cinematic"],
};

/** Static catalog for the guest editor and the in-tab Director (`/generated/graphics-catalog.json`). */
export function graphicsCatalogJson(): {
	version: number;
	kinds: Array<Omit<GraphicKindDef, "motion" | "background" | "role" | "isBuiltin">>;
	motionKnobs: Record<string, readonly string[]>;
} {
	return {
		version: 1,
		kinds: GRAPHIC_KIND_DEFS.map(({ motion: _m, background: _b, role: _r, isBuiltin: _i, ...rest }) => rest),
		motionKnobs: GRAPHIC_MOTION_KNOBS,
	};
}
