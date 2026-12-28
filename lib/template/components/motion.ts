/**
 * Motion model for motion graphics. Pure and browser-safe: a graphic is a
 * kind plus a few enum knobs (`MotionSpec`); everything numeric — easing,
 * overshoot, the 0.25 s lead-in, path waypoints, shadow values, idle periods —
 * is written here, once, by `compileMotion`. The Inspector, the MCP tools and
 * the AI Director all hand the same spec to the same compiler and get back
 * ordinary keyframes, a motion path, a mask and props that the editor applies
 * to any clip on any track.
 *
 * Coordinates: zones are fractions of the canvas (0..1, origin top-left, as
 * `ZoneRect` everywhere else in this package). Keyframe positions are the
 * clip's centre in canvas pixels; scale is a multiplier on the rest size;
 * rotation is degrees; opacity 0..1. Keyframe times are seconds from the
 * clip's own start.
 */

import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import { CAPTION_BAND_TOP, isPortraitRatio } from "./catalog";
import { soundsForMotion } from "./motion-sound";
import type { ComponentRatio, ZoneRect } from "./types";

export const ENTER = [
	"none",
	"fade",
	"fly-left",
	"fly-right",
	"fly-top",
	"fly-bottom",
	"drop",
	"pop",
	"orbit",
	"spin-in",
	"unfold",
] as const;
export const REST = [
	"pip-tl",
	"pip-tr",
	"pip-bl",
	"pip-br",
	"left",
	"right",
	"top",
	"bottom",
	"center",
	"full",
] as const;
export const IDLE = ["none", "float", "bob", "breathe", "sway", "drift"] as const;
export const EXIT = [
	"none",
	"fly-back",
	"shrink",
	"fade",
	"drop-out",
	"spin-out",
] as const;
export const FRAME = [
	"none",
	"rounded",
	"circle",
	"pill",
	"phone",
	"laptop",
	"polaroid",
	"glass",
] as const;
export const PATH = ["none", "arc", "spiral", "figure8", "bounce", "zigzag"] as const;
export const EMPHASIS = ["none", "shake", "pulse", "glow", "tilt3d", "flip3d"] as const;
export const SPEED = ["slow", "normal", "fast"] as const;
export const FOLLOW = ["face", "hand", "custom"] as const;

export type Enter = (typeof ENTER)[number];
export type Rest = (typeof REST)[number];
export type Idle = (typeof IDLE)[number];
export type Exit = (typeof EXIT)[number];
export type Frame = (typeof FRAME)[number];
export type Path = (typeof PATH)[number];
export type Emphasis = (typeof EMPHASIS)[number];
export type Speed = (typeof SPEED)[number];
export type Follow = (typeof FOLLOW)[number];

export interface MotionSpec {
	enter: Enter;
	rest: Rest;
	idle: Idle;
	exit: Exit;
	frame: Frame;
	path: Path;
	emphasis: Emphasis;
	speed: Speed;
	/** Drop shadow under the clip. Default true for media. */
	shadow: boolean;
	/** Resolve rest and path against the face box so nothing covers the speaker. */
	avoidFace: boolean;
	/** Tracked attach instead of a fixed rest. */
	follow?: Follow;
	/** The kind's default SFX plays on enter and exit. */
	sound: boolean;
	/** Enter snaps to the nearest music beat within ±250 ms when a bed is on the timeline. */
	snapToBeat: boolean;
}

/** What a clip stores: a spec, or "custom" when the user authored keyframes by hand. */
export type ClipMotion = MotionSpec | "custom";

export const MOTION_KNOBS = {
	enter: ENTER,
	rest: REST,
	idle: IDLE,
	exit: EXIT,
	frame: FRAME,
	path: PATH,
	emphasis: EMPHASIS,
	speed: SPEED,
} as const;

export const MOTION_DEFAULTS: MotionSpec = Object.freeze({
	enter: "fly-left",
	rest: "pip-tr",
	idle: "float",
	exit: "fly-back",
	frame: "rounded",
	path: "none",
	emphasis: "none",
	speed: "normal",
	shadow: true,
	avoidFace: true,
	sound: true,
	snapToBeat: true,
}) as MotionSpec;

/** Fill a partial spec from the defaults; unknown enum values fall back too. */
export function normalizeMotion(
	partial: Partial<MotionSpec> | null | undefined,
	base: MotionSpec = MOTION_DEFAULTS,
): MotionSpec {
	const p = partial ?? {};
	const pick = <T extends string>(
		list: readonly T[],
		raw: unknown,
		fallback: T,
	): T => (typeof raw === "string" && (list as readonly string[]).includes(raw) ? (raw as T) : fallback);
	const bool = (raw: unknown, fallback: boolean): boolean =>
		typeof raw === "boolean" ? raw : fallback;
	const follow =
		typeof p.follow === "string" && (FOLLOW as readonly string[]).includes(p.follow)
			? (p.follow as Follow)
			: base.follow;
	return {
		enter: pick(ENTER, p.enter, base.enter),
		rest: pick(REST, p.rest, base.rest),
		idle: pick(IDLE, p.idle, base.idle),
		exit: pick(EXIT, p.exit, base.exit),
		frame: pick(FRAME, p.frame, base.frame),
		path: pick(PATH, p.path, base.path),
		emphasis: pick(EMPHASIS, p.emphasis, base.emphasis),
		speed: pick(SPEED, p.speed, base.speed),
		shadow: bool(p.shadow, base.shadow),
		avoidFace: bool(p.avoidFace, base.avoidFace),
		...(follow ? { follow } : {}),
		sound: bool(p.sound, base.sound),
		snapToBeat: bool(p.snapToBeat, base.snapToBeat),
	};
}

export function isMotionSpec(raw: unknown): raw is MotionSpec {
	if (!raw || typeof raw !== "object") return false;
	const o = raw as Record<string, unknown>;
	return (
		typeof o.enter === "string" &&
		typeof o.rest === "string" &&
		typeof o.idle === "string" &&
		typeof o.exit === "string"
	);
}

// ---------------------------------------------------------------------------
// Looks
// ---------------------------------------------------------------------------

export const LOOKS = ["clean", "punchy", "playful", "corporate", "cinematic"] as const;
export type Look = (typeof LOOKS)[number];
export const DEFAULT_LOOK: Look = "clean";

export function isLook(raw: unknown): raw is Look {
	return typeof raw === "string" && (LOOKS as readonly string[]).includes(raw);
}

/** Everything a Look decides besides the knobs: colours, weights, timing, sound and captions. */
export interface LookStyle {
	look: Look;
	/** Frame stroke colour. */
	frameColor: string;
	/** Accent for glow, counters, highlight boxes and the caption highlight. */
	accentColor: string;
	/** Plate behind text graphics. */
	plateColor: string;
	textColor: string;
	fontFamily: string;
	fontWeight: number;
	/** Frame stroke width as a fraction of the canvas height. */
	frameWidth: number;
	/** 0 = no shadow, 1 = hard. */
	shadowStrength: number;
	/** Multiplies every duration the compiler writes. */
	timingScale: number;
	/** Overshoot on pop / fly, as a fraction past the rest size. */
	overshoot: number;
	/** Gain applied to the kind's default SFX. */
	sfxGainDb: number;
	/** Stickers (emoji / SVG) are allowed as graphics. */
	stickers: boolean;
	/** Karaoke caption style that reads as the same system. */
	captions: {
		fontFamily: string;
		fontWeight: number;
		highlightColor: string;
		plateColor: string;
	};
	/** Letterbox-aware: rests stay out of a 2.39:1 band on 16:9. */
	letterboxAware: boolean;
}

/** The values of a {@link LookStyle} that graphics are painted with. */
export const LOOK_VALUES = ["accentColor", "frameColor", "plateColor", "textColor", "fontFamily", "fontWeight"] as const;
export type LookValue = (typeof LOOK_VALUES)[number];

/** What is painted on a clip: a shape's fill and stroke, a drawing's ink, a text's colour and font. */
export type ClipPaint = "fill" | "stroke" | "ink" | "color" | "fontFamily" | "fontWeight";

/** Which of a clip's paints are the Look's, and which of its values each one is. A paint its graphic fixed is not here. */
export type LookPaints = Partial<Record<ClipPaint, LookValue>>;

const LOOK_MOTION: Record<Look, MotionSpec> = {
	clean: {
		...MOTION_DEFAULTS,
		enter: "fly-left",
		idle: "float",
		exit: "fade",
		frame: "rounded",
		speed: "normal",
	},
	punchy: {
		...MOTION_DEFAULTS,
		enter: "pop",
		idle: "bob",
		exit: "shrink",
		frame: "rounded",
		emphasis: "none",
		speed: "fast",
	},
	playful: {
		...MOTION_DEFAULTS,
		enter: "drop",
		idle: "bob",
		exit: "drop-out",
		frame: "circle",
		path: "bounce",
		speed: "normal",
	},
	corporate: {
		...MOTION_DEFAULTS,
		enter: "fly-right",
		idle: "none",
		exit: "fade",
		frame: "pill",
		speed: "slow",
	},
	cinematic: {
		...MOTION_DEFAULTS,
		enter: "fly-bottom",
		idle: "drift",
		exit: "fade",
		frame: "glass",
		speed: "slow",
	},
};

const LOOK_STYLE: Record<Look, Omit<LookStyle, "look">> = {
	clean: {
		frameColor: "#ffffff",
		accentColor: "#4f8cff",
		plateColor: "#111111",
		textColor: "#ffffff",
		fontFamily: "Inter",
		fontWeight: 600,
		frameWidth: 0.003,
		shadowStrength: 0.45,
		timingScale: 1,
		overshoot: 0.04,
		sfxGainDb: -12,
		stickers: false,
		captions: {
			fontFamily: "Inter",
			fontWeight: 700,
			highlightColor: "#4f8cff",
			plateColor: "rgba(0,0,0,0.55)",
		},
		letterboxAware: false,
	},
	punchy: {
		frameColor: "#ffffff",
		accentColor: "#ffd60a",
		plateColor: "#000000",
		textColor: "#ffffff",
		fontFamily: "Inter",
		fontWeight: 900,
		frameWidth: 0.008,
		shadowStrength: 0.85,
		timingScale: 0.8,
		overshoot: 0.12,
		sfxGainDb: -9,
		stickers: true,
		captions: {
			fontFamily: "Inter",
			fontWeight: 900,
			highlightColor: "#ffd60a",
			plateColor: "rgba(0,0,0,0.75)",
		},
		letterboxAware: false,
	},
	playful: {
		frameColor: "#ffffff",
		accentColor: "#ff6fae",
		plateColor: "#2b1d3a",
		textColor: "#ffffff",
		fontFamily: "Inter",
		fontWeight: 800,
		frameWidth: 0.006,
		shadowStrength: 0.6,
		timingScale: 1,
		overshoot: 0.15,
		sfxGainDb: -10,
		stickers: true,
		captions: {
			fontFamily: "Inter",
			fontWeight: 800,
			highlightColor: "#ff6fae",
			plateColor: "rgba(43,29,58,0.7)",
		},
		letterboxAware: false,
	},
	corporate: {
		frameColor: "#dfe6ee",
		accentColor: "#1f6feb",
		plateColor: "#0b1f3a",
		textColor: "#ffffff",
		fontFamily: "Inter",
		fontWeight: 600,
		frameWidth: 0.002,
		shadowStrength: 0.25,
		timingScale: 1.3,
		overshoot: 0,
		sfxGainDb: -18,
		stickers: false,
		captions: {
			fontFamily: "Inter",
			fontWeight: 600,
			highlightColor: "#1f6feb",
			plateColor: "rgba(11,31,58,0.6)",
		},
		letterboxAware: false,
	},
	cinematic: {
		frameColor: "rgba(255,255,255,0.35)",
		accentColor: "#e0b15a",
		plateColor: "rgba(0,0,0,0.5)",
		textColor: "#f5f1e8",
		fontFamily: "Inter",
		fontWeight: 500,
		frameWidth: 0.0025,
		shadowStrength: 0.7,
		timingScale: 1.4,
		overshoot: 0,
		sfxGainDb: -14,
		stickers: false,
		captions: {
			fontFamily: "Inter",
			fontWeight: 500,
			highlightColor: "#e0b15a",
			plateColor: "rgba(0,0,0,0.5)",
		},
		letterboxAware: true,
	},
};

/** Kinds that override one or two knobs regardless of the Look. */
const KIND_MOTION_OVERRIDES: Record<string, Partial<MotionSpec>> = {
	orbit_clip: { enter: "orbit", path: "arc" },
	phone_frame: { enter: "spin-in", frame: "phone", emphasis: "tilt3d", rest: "right" },
	laptop_frame: { enter: "unfold", frame: "laptop", rest: "center" },
	circle_bubble: { enter: "pop", frame: "circle", idle: "bob" },
	broll_push: { rest: "full", frame: "none", idle: "none", shadow: false },
	chapter_card: { rest: "full", frame: "none", idle: "none", shadow: false, enter: "none", exit: "fade" },
	split_vs: { rest: "full", idle: "none" },
	grid_wall: { rest: "full", idle: "none", enter: "drop" },
	before_after: { rest: "full", idle: "none", enter: "none", exit: "none", frame: "none" },
	zoom_still: { rest: "center", idle: "none", enter: "none", exit: "fade" },
	tracked_clip: { follow: "face", frame: "circle" },
	keyword_pop: { enter: "pop", exit: "shrink", frame: "none", idle: "none", rest: "center" },
	number_counter: { enter: "pop", exit: "fade", frame: "none", idle: "none" },
	lower_third: { enter: "fly-left", exit: "fly-back", frame: "none", idle: "none", rest: "bottom" },
	sticker: { enter: "pop", idle: "sway", exit: "shrink", frame: "none", shadow: false },
	url_bar: { enter: "fly-bottom", exit: "fade", frame: "none", idle: "none", rest: "bottom" },
	progress_bar: { enter: "none", exit: "fade", frame: "none", idle: "none", rest: "bottom", shadow: false },
	confetti: { enter: "none", exit: "fade", frame: "none", idle: "none", rest: "full", shadow: false },
	sparkle: { enter: "none", exit: "fade", frame: "none", idle: "none", rest: "full", shadow: false },
	smoke: { enter: "none", exit: "fade", frame: "none", idle: "none", rest: "full", shadow: false },
};

/**
 * A Look is the one choice a person or model makes most of the time. Every
 * knob stays individually overridable after it. `kind` lets a graphic keep
 * the knobs that define it (an orbit clip orbits in every Look).
 */
export function motionForLook(
	look: Look,
	kind?: string,
	brand?: BrandGuide | null,
): MotionSpec {
	void brand; // colours and fonts come through lookStyle; the knobs do not change.
	const base = LOOK_MOTION[look] ?? LOOK_MOTION.clean;
	const over = kind ? KIND_MOTION_OVERRIDES[kind] : undefined;
	return normalizeMotion(over, base);
}

/** The Look's colours, weights and timing, with the brand guide's colours and fonts on top. */
export function lookStyle(look: Look, brand?: BrandGuide | null): LookStyle {
	const base = LOOK_STYLE[look] ?? LOOK_STYLE.clean;
	const accent = brand?.colors?.accent ?? brand?.colors?.primary;
	const plate = brand?.colors?.secondary ?? brand?.colors?.primary;
	const heading = brand?.fonts?.heading;
	return {
		look,
		...base,
		...(accent ? { accentColor: accent, frameColor: brand?.colors?.secondary ?? base.frameColor } : {}),
		...(plate ? { plateColor: plate } : {}),
		...(heading?.family ? { fontFamily: heading.family } : {}),
		...(heading?.weight ? { fontWeight: heading.weight } : {}),
		...(heading?.color ? { textColor: heading.color } : {}),
		captions: {
			...base.captions,
			...(accent ? { highlightColor: accent } : {}),
			...(heading?.family ? { fontFamily: heading.family } : {}),
		},
	};
}

// ---------------------------------------------------------------------------
// Rest zones per ratio
// ---------------------------------------------------------------------------

/** Mobile safe area: the centre ~80 % of a vertical canvas. */
export const SAFE_INSET_PORTRAIT = 0.1;

/**
 * `rest` names an intent, not a corner. On a landscape canvas a `pip-*` is
 * that corner's quarter; on a vertical canvas the same rest resolves to the
 * band above the speaker (`pip-t*`) or the band above the captions
 * (`pip-b*`), because corners on 9:16 land on the face.
 */
export function restZone(rest: Rest, ratio: ComponentRatio, captionBand = true): ZoneRect {
	const portrait = isPortraitRatio(ratio);
	const bottomLimit = captionBand ? CAPTION_BAND_TOP : 0.94;
	if (rest === "full") return { x: 0, y: 0, w: 1, h: 1 };
	if (portrait) {
		const inset = SAFE_INSET_PORTRAIT;
		const w = 0.58;
		const bandH = 0.26;
		const left = inset;
		const right = 1 - inset - w;
		switch (rest) {
			case "pip-tl":
				return { x: left, y: 0.08, w, h: bandH };
			case "pip-tr":
				return { x: right, y: 0.08, w, h: bandH };
			case "pip-bl":
				return { x: left, y: bottomLimit - 0.02 - bandH, w, h: bandH };
			case "pip-br":
				return { x: right, y: bottomLimit - 0.02 - bandH, w, h: bandH };
			case "left":
				return { x: inset, y: 0.3, w: 0.42, h: 0.3 };
			case "right":
				return { x: 1 - inset - 0.42, y: 0.3, w: 0.42, h: 0.3 };
			case "top":
				return { x: inset, y: 0.08, w: 1 - inset * 2, h: 0.3 };
			case "bottom":
				return { x: inset, y: bottomLimit - 0.02 - 0.26, w: 1 - inset * 2, h: 0.26 };
			default:
				return { x: inset, y: 0.3, w: 1 - inset * 2, h: 0.36 };
		}
	}
	const square = ratio === "1:1";
	const pw = square ? 0.4 : 0.34;
	const ph = square ? 0.34 : 0.4;
	const edge = 0.05;
	switch (rest) {
		case "pip-tl":
			return { x: edge, y: edge, w: pw, h: ph };
		case "pip-tr":
			return { x: 1 - edge - pw, y: edge, w: pw, h: ph };
		case "pip-bl":
			return { x: edge, y: bottomLimit - edge - ph, w: pw, h: ph };
		case "pip-br":
			return { x: 1 - edge - pw, y: bottomLimit - edge - ph, w: pw, h: ph };
		case "left":
			return { x: edge, y: 0.16, w: 0.44, h: 0.6 };
		case "right":
			return { x: 1 - edge - 0.44, y: 0.16, w: 0.44, h: 0.6 };
		case "top":
			return { x: 0.2, y: edge, w: 0.6, h: 0.34 };
		case "bottom":
			return { x: 0.2, y: bottomLimit - edge - 0.3, w: 0.6, h: 0.3 };
		default:
			return { x: 0.22, y: 0.2, w: 0.56, h: 0.56 };
	}
}

export interface FaceBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

export const FACE_INFLATE = 0.15;

export function inflateFace(face: FaceBox, by = FACE_INFLATE): FaceBox {
	const dx = face.w * by;
	const dy = face.h * by;
	return { x: face.x - dx, y: face.y - dy, w: face.w + dx * 2, h: face.h + dy * 2 };
}

function rectsIntersect(a: ZoneRect, b: FaceBox): boolean {
	const x = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const y = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	return x > 1e-6 && y > 1e-6;
}

function mirrorRest(rest: Rest): Rest {
	switch (rest) {
		case "pip-tl":
			return "pip-tr";
		case "pip-tr":
			return "pip-tl";
		case "pip-bl":
			return "pip-br";
		case "pip-br":
			return "pip-bl";
		case "left":
			return "right";
		case "right":
			return "left";
		default:
			return rest;
	}
}

/** The side of the face with more room. */
export function freeSide(face: FaceBox): "left" | "right" {
	const cx = face.x + face.w / 2;
	return cx > 0.5 ? "left" : "right";
}

/**
 * The rest zone that does not intersect the face box inflated by 15 %, in a
 * fixed fallback order: the asked rest → its mirror on the free side → top →
 * bottom. `full` and `center` are never moved (the user asked to cover).
 */
export function resolveRest(
	rest: Rest,
	ratio: ComponentRatio,
	face: FaceBox | null | undefined,
	opts?: { captionBand?: boolean; avoidFace?: boolean },
): { rest: Rest; zone: ZoneRect; moved: boolean } {
	const captionBand = opts?.captionBand ?? true;
	const asked = restZone(rest, ratio, captionBand);
	if (!face || opts?.avoidFace === false || rest === "full" || rest === "center") {
		return { rest, zone: asked, moved: false };
	}
	const box = inflateFace(face);
	if (!rectsIntersect(asked, box)) return { rest, zone: asked, moved: false };
	// On a vertical canvas a band is resolved against the face first: the top
	// band ends above it and the bottom band starts below it, as long as that
	// leaves a usable height. Only then do the fallbacks run.
	if (isPortraitRatio(ratio)) {
		const minH = 0.14;
		const gap = 0.02;
		if (rest === "pip-tl" || rest === "pip-tr" || rest === "top") {
			const h = box.y - gap - asked.y;
			if (h >= minH) return { rest, zone: { ...asked, h: round(h) }, moved: false };
		}
		if (rest === "pip-bl" || rest === "pip-br" || rest === "bottom") {
			const top = box.y + box.h + gap;
			const h = asked.y + asked.h - top;
			if (h >= minH) return { rest, zone: { ...asked, y: round(top), h: round(h) }, moved: false };
		}
	}
	const side = freeSide(face);
	const sideRest = (base: Rest): Rest => {
		const mirrored = mirrorRest(base);
		const zone = restZone(mirrored, ratio, captionBand);
		const zoneSide = zone.x + zone.w / 2 < 0.5 ? "left" : "right";
		return zoneSide === side ? mirrored : base;
	};
	const candidates: Rest[] = [sideRest(rest), "top", "bottom", "pip-tl", "pip-tr", "pip-bl", "pip-br"];
	for (const candidate of candidates) {
		if (candidate === rest) continue;
		const zone = restZone(candidate, ratio, captionBand);
		if (!rectsIntersect(zone, box)) return { rest: candidate, zone, moved: true };
	}
	return { rest, zone: asked, moved: false };
}

// ---------------------------------------------------------------------------
// Compile
// ---------------------------------------------------------------------------

export type MotionClipKind =
	| "media"
	| "video"
	| "text"
	| "svg"
	| "lottie"
	| "shape"
	| "particle";

export interface MotionContext {
	ratio: ComponentRatio;
	canvasWidth: number;
	canvasHeight: number;
	clip: {
		kind: MotionClipKind;
		/** Timeline seconds where the graphic is anchored (a spoken word, a beat, the playhead). */
		start: number;
		duration: number;
		/** A zone to rest in that overrides the `rest` knob (an exclusive kind's layout). */
		zone?: ZoneRect;
	};
	/** Face box as canvas fractions, when known. */
	face?: FaceBox | null;
	/** Captions will be drawn: keep rests above the band. */
	captionBand?: boolean;
	/** Music beat grid in timeline seconds (from `editor_auto_edit { op: "detectBeats" }`). */
	beats?: number[];
	/** The spoken word the graphic is anchored to; a beat may not land after it. */
	anchorWord?: { start: number; end: number };
	/** Graphic kind slug, for the default sound. */
	kind?: string;
	look?: Look;
	brand?: BrandGuide | null;
	/** Project-level "Graphics sounds" toggle. */
	soundsEnabled?: boolean;
}

export type KeyframeProperty = "x" | "y" | "scale" | "rotation" | "opacity" | "rotateX" | "rotateY";
export type MotionEasing = "linear" | "ease-in" | "ease-out" | "ease-in-out" | "back-out" | "bounce-out";

export interface MotionKeyframe {
	/** Seconds from the clip's start. */
	time: number;
	property: KeyframeProperty;
	value: number;
	easing: MotionEasing;
}

export interface MotionPathPoint {
	/** Canvas pixels. */
	x: number;
	y: number;
	/** Seconds from the clip's start. */
	t: number;
}

export interface MotionPathSpec {
	points: MotionPathPoint[];
	easing: MotionEasing;
	orientToPath: boolean;
}

export interface MotionMaskSpec {
	shape: "rect" | "rounded" | "circle" | "pill";
	/** Pixels. */
	cornerRadius: number;
	feather: number;
}

export interface MotionFrameSpec {
	frame: Exclude<Frame, "none">;
	strokeColor: string;
	/** Pixels. */
	strokeWidth: number;
	/** Pixels of padding the bezel adds around the media. */
	padding: number;
	/** Extra bottom padding (polaroid). */
	paddingBottom: number;
	fillColor?: string;
	blur?: number;
}

export interface MotionShadowSpec {
	offsetX: number;
	offsetY: number;
	blur: number;
	color: string;
}

export interface MotionProps {
	/** Rest box in canvas pixels. */
	rect: { x: number; y: number; width: number; height: number };
	shadow?: MotionShadowSpec;
	frame?: MotionFrameSpec;
	/** 3D rest pose, when an emphasis holds it. */
	perspective?: number;
	rotateX?: number;
	rotateY?: number;
	/** Glow colour for the `glow` emphasis. */
	glowColor?: string;
}

export interface MotionSound {
	/** Id in the SFX library (lib/ai-director/sfx.ts). */
	sfx: string;
	/** Seconds from the clip's start. */
	at: number;
	gainDb: number;
	track: "SFX";
}

export interface MotionFollowRequest {
	target: Follow;
	/** Where the clip sits relative to the tracked point, canvas fractions. */
	offset: { x: number; y: number };
}

export interface CompiledMotion {
	spec: MotionSpec;
	/** The rest actually used after face avoidance. */
	rest: Rest;
	restZone: ZoneRect;
	restMoved: boolean;
	/** Timeline seconds the clip starts after lead-in and beat snap. */
	clipStart: number;
	clipDuration: number;
	/** How far the start moved to a beat (0 when it did not). */
	beatShift: number;
	timing: { leadIn: number; enter: number; exit: number; holdFrom: number; holdTo: number };
	keyframes: MotionKeyframe[];
	path?: MotionPathSpec;
	mask?: MotionMaskSpec;
	props: MotionProps;
	follow?: MotionFollowRequest;
	sounds: MotionSound[];
}

export const LEAD_IN_SEC = 0.25;
export const BEAT_SNAP_WINDOW_SEC = 0.25;

const SPEED_SCALE: Record<Speed, number> = { slow: 1.4, normal: 1, fast: 0.7 };

const ENTER_SECONDS: Record<Enter, number> = {
	none: 0,
	fade: 0.35,
	"fly-left": 0.5,
	"fly-right": 0.5,
	"fly-top": 0.5,
	"fly-bottom": 0.5,
	drop: 0.55,
	pop: 0.4,
	orbit: 0.9,
	"spin-in": 0.6,
	unfold: 0.6,
};

const EXIT_SECONDS: Record<Exit, number> = {
	none: 0,
	"fly-back": 0.45,
	shrink: 0.35,
	fade: 0.4,
	"drop-out": 0.45,
	"spin-out": 0.5,
};

/**
 * The enter / exit seconds a spec gets for a Look and a clip length, without
 * compiling keyframes. Recipes use it to place sounds and sequence items;
 * `compileMotion` uses the same numbers.
 */
export function motionTiming(
	spec: MotionSpec,
	durationSec: number,
	look: Look = DEFAULT_LOOK,
): { enter: number; exit: number; holdFrom: number; holdTo: number } {
	const scale = SPEED_SCALE[spec.speed] * lookStyle(look).timingScale;
	const enter = round(ENTER_SECONDS[spec.enter] * scale);
	const exit = round(Math.min(EXIT_SECONDS[spec.exit] * scale, Math.max(0, durationSec) * 0.4));
	return { enter, exit, holdFrom: enter, holdTo: round(Math.max(enter, durationSec - exit)) };
}

function round(n: number, places = 3): number {
	const f = 10 ** places;
	return Math.round(n * f) / f;
}

function clamp(n: number, lo: number, hi: number): number {
	return Math.max(lo, Math.min(hi, n));
}

/** Nearest beat within the window that does not land after the anchor word. */
export function snapToBeat(
	start: number,
	beats: number[] | undefined,
	anchorWord?: { start: number; end: number },
	window = BEAT_SNAP_WINDOW_SEC,
): { start: number; shift: number } {
	if (!beats || beats.length === 0) return { start, shift: 0 };
	let best: number | null = null;
	for (const beat of beats) {
		if (!Number.isFinite(beat)) continue;
		const d = Math.abs(beat - start);
		if (d > window + 1e-9) continue;
		if (anchorWord && beat > anchorWord.start + 1e-9) continue;
		if (best === null || d < Math.abs(best - start)) best = beat;
	}
	if (best === null) return { start, shift: 0 };
	return { start: best, shift: round(best - start) };
}

function offscreenFor(
	enter: Enter,
	rect: { x: number; y: number; width: number; height: number },
	W: number,
	H: number,
): { x: number; y: number } {
	const cx = rect.x + rect.width / 2;
	const cy = rect.y + rect.height / 2;
	switch (enter) {
		case "fly-left":
			return { x: -rect.width, y: cy };
		case "fly-right":
			return { x: W + rect.width, y: cy };
		case "fly-top":
		case "drop":
			return { x: cx, y: -rect.height };
		case "fly-bottom":
			return { x: cx, y: H + rect.height };
		default:
			return { x: cx, y: cy };
	}
}

function exitTarget(
	exit: Exit,
	enter: Enter,
	rect: { x: number; y: number; width: number; height: number },
	W: number,
	H: number,
): { x: number; y: number } {
	const cx = rect.x + rect.width / 2;
	const cy = rect.y + rect.height / 2;
	if (exit === "fly-back") {
		const back = offscreenFor(enter, rect, W, H);
		if (back.x !== cx || back.y !== cy) return back;
		return { x: cx < W / 2 ? -rect.width : W + rect.width, y: cy };
	}
	if (exit === "drop-out") return { x: cx, y: H + rect.height };
	return { x: cx, y: cy };
}

/** Points along an arc around the face centre from an entry angle to the rest centre. */
function orbitPoints(
	face: FaceBox,
	restCenter: { x: number; y: number },
	W: number,
	H: number,
	seconds: number,
	steps = 8,
): MotionPathPoint[] {
	const box = inflateFace(face);
	const fcx = (box.x + box.w / 2) * W;
	const fcy = (box.y + box.h / 2) * H;
	const halfDiag = Math.hypot((box.w * W) / 2, (box.h * H) / 2);
	const toRest = Math.hypot(restCenter.x - fcx, restCenter.y - fcy);
	const radius = Math.max(halfDiag * 1.2, Math.min(toRest, halfDiag * 2.2));
	const endAngle = Math.atan2(restCenter.y - fcy, restCenter.x - fcx);
	// Come in from the far side over the top of the face.
	const sweep = restCenter.x >= fcx ? -Math.PI * 0.9 : Math.PI * 0.9;
	const startAngle = endAngle + sweep;
	const points: MotionPathPoint[] = [];
	for (let i = 0; i <= steps; i++) {
		const u = i / steps;
		const a = startAngle + (endAngle - startAngle) * u;
		let x = fcx + Math.cos(a) * radius;
		let y = fcy + Math.sin(a) * radius;
		x = clamp(x, 0, W);
		y = clamp(y, 0, H);
		// Clamping to the canvas may put a point back over the face (a face at
		// the edge of the frame): move it to the nearest side of the box that is
		// still on the canvas.
		const inside = () =>
			x > box.x * W && x < (box.x + box.w) * W && y > box.y * H && y < (box.y + box.h) * H;
		if (inside()) {
			const margin = 2;
			const candidates = [
				{ x, y: box.y * H - margin },
				{ x, y: (box.y + box.h) * H + margin },
				{ x: box.x * W - margin, y },
				{ x: (box.x + box.w) * W + margin, y },
			].filter((c) => c.x >= 0 && c.x <= W && c.y >= 0 && c.y <= H);
			candidates.sort((p, q) => Math.hypot(p.x - x, p.y - y) - Math.hypot(q.x - x, q.y - y));
			const pick = candidates[0];
			if (pick) {
				x = pick.x;
				y = pick.y;
			}
		}
		points.push({ x: round(x, 1), y: round(y, 1), t: round(seconds * u) });
	}
	const last = points[points.length - 1];
	if (last) {
		last.x = round(restCenter.x, 1);
		last.y = round(restCenter.y, 1);
	}
	return points;
}

function decoratePath(
	path: Path,
	from: { x: number; y: number },
	to: { x: number; y: number },
	seconds: number,
	H: number,
): MotionPathPoint[] {
	const steps = 10;
	const amp = H * 0.06;
	const points: MotionPathPoint[] = [];
	for (let i = 0; i <= steps; i++) {
		const u = i / steps;
		let x = from.x + (to.x - from.x) * u;
		let y = from.y + (to.y - from.y) * u;
		const fade = 1 - u;
		switch (path) {
			case "arc":
				y -= Math.sin(u * Math.PI) * amp * 2;
				break;
			case "spiral": {
				const r = amp * 1.5 * fade;
				x += Math.cos(u * Math.PI * 3) * r;
				y += Math.sin(u * Math.PI * 3) * r;
				break;
			}
			case "figure8":
				x += Math.sin(u * Math.PI * 2) * amp * fade;
				y += Math.sin(u * Math.PI * 4) * amp * 0.5 * fade;
				break;
			case "bounce":
				y -= Math.abs(Math.sin(u * Math.PI * 3)) * amp * fade;
				break;
			case "zigzag":
				y += (i % 2 === 0 ? 1 : -1) * amp * 0.6 * fade;
				break;
			default:
				break;
		}
		points.push({ x: round(x, 1), y: round(y, 1), t: round(seconds * u) });
	}
	return points;
}

function frameSpec(frame: Frame, style: LookStyle, H: number): MotionFrameSpec | undefined {
	if (frame === "none") return undefined;
	const stroke = Math.max(1, Math.round(style.frameWidth * H));
	switch (frame) {
		case "phone":
			return { frame, strokeColor: "#101114", strokeWidth: Math.round(H * 0.012), padding: Math.round(H * 0.012), paddingBottom: Math.round(H * 0.012) };
		case "laptop":
			return { frame, strokeColor: "#1a1b1f", strokeWidth: Math.round(H * 0.01), padding: Math.round(H * 0.01), paddingBottom: Math.round(H * 0.03) };
		case "polaroid":
			return { frame, strokeColor: "#ffffff", strokeWidth: 0, padding: Math.round(H * 0.012), paddingBottom: Math.round(H * 0.05), fillColor: "#ffffff" };
		case "glass":
			return { frame, strokeColor: "rgba(255,255,255,0.35)", strokeWidth: stroke, padding: 0, paddingBottom: 0, fillColor: "rgba(255,255,255,0.08)", blur: Math.round(H * 0.01) };
		default:
			return { frame, strokeColor: style.frameColor, strokeWidth: stroke, padding: 0, paddingBottom: 0 };
	}
}

/** The corners a frame gives the picture it goes round. */
export function maskSpec(frame: Frame, rect: { width: number; height: number }): MotionMaskSpec | undefined {
	const minDim = Math.min(rect.width, rect.height);
	switch (frame) {
		case "rounded":
		case "glass":
		case "polaroid":
			return { shape: "rounded", cornerRadius: Math.round(minDim * 0.08), feather: 0 };
		case "phone":
			return { shape: "rounded", cornerRadius: Math.round(minDim * 0.14), feather: 0 };
		case "laptop":
			return { shape: "rounded", cornerRadius: Math.round(minDim * 0.03), feather: 0 };
		case "circle":
			return { shape: "circle", cornerRadius: Math.round(minDim / 2), feather: 0 };
		case "pill":
			return { shape: "pill", cornerRadius: Math.round(Math.min(rect.width, rect.height) / 2), feather: 0 };
		default:
			return undefined;
	}
}

/** Fit a rest zone to the frame's aspect (a phone is tall, a laptop wide). */
function fitRectToFrame(
	zone: ZoneRect,
	frame: Frame,
	W: number,
	H: number,
): { x: number; y: number; width: number; height: number } {
	let width = zone.w * W;
	let height = zone.h * H;
	const cx = (zone.x + zone.w / 2) * W;
	const cy = (zone.y + zone.h / 2) * H;
	const aspect =
		frame === "phone" ? 9 / 19.5 : frame === "laptop" ? 16 / 10 : frame === "circle" ? 1 : null;
	if (aspect) {
		if (width / height > aspect) width = height * aspect;
		else height = width / aspect;
	}
	return { x: round(cx - width / 2, 1), y: round(cy - height / 2, 1), width: round(width, 1), height: round(height, 1) };
}

/**
 * MotionSpec + clip + canvas + optional face box → keyframes, motion path,
 * mask, props and sounds. The only place easing, overshoot, lead-in, path
 * waypoints and shadow values are written.
 */
export function compileMotion(input: Partial<MotionSpec> | MotionSpec, ctx: MotionContext): CompiledMotion {
	const look = ctx.look ?? DEFAULT_LOOK;
	const isMedia = ctx.clip.kind === "media" || ctx.clip.kind === "video";
	const base = motionForLook(look, ctx.kind, ctx.brand);
	// The Look's frame goes round a picture. Words and shapes have one only when it is asked for.
	const spec = normalizeMotion(input, isMedia ? base : { ...base, frame: "none" });
	const style = lookStyle(look, ctx.brand);
	const W = Math.max(16, ctx.canvasWidth);
	const H = Math.max(16, ctx.canvasHeight);
	const scale = SPEED_SCALE[spec.speed] * style.timingScale;

	const resolved = ctx.clip.zone
		? { rest: spec.rest, zone: ctx.clip.zone, moved: false }
		: resolveRest(spec.rest, ctx.ratio, ctx.face, {
				captionBand: ctx.captionBand ?? true,
				avoidFace: spec.avoidFace,
			});
	const rect = fitRectToFrame(resolved.zone, spec.frame, W, H);
	const cx = rect.x + rect.width / 2;
	const cy = rect.y + rect.height / 2;

	// Timing: the graphic is up by its anchor, so the clip starts a lead-in early.
	const rawStart = Math.max(0, ctx.clip.start - LEAD_IN_SEC);
	const snapped = spec.snapToBeat
		? snapToBeat(rawStart, ctx.beats, ctx.anchorWord)
		: { start: rawStart, shift: 0 };
	const clipStart = round(Math.max(0, snapped.start));
	const clipDuration = round(Math.max(0.4, ctx.clip.duration + (ctx.clip.start - clipStart)));
	const enterSec = round(ENTER_SECONDS[spec.enter] * scale);
	const exitSec = round(Math.min(EXIT_SECONDS[spec.exit] * scale, clipDuration * 0.4));
	const holdFrom = enterSec;
	const holdTo = round(Math.max(holdFrom, clipDuration - exitSec));

	const keyframes: MotionKeyframe[] = [];
	const kf = (time: number, property: KeyframeProperty, value: number, easing: MotionEasing = "ease-out") =>
		keyframes.push({ time: round(Math.max(0, time)), property, value: round(value), easing });

	let path: MotionPathSpec | undefined;

	// Enter
	const overshoot = style.overshoot;
	switch (spec.enter) {
		case "none":
			kf(0, "x", cx, "linear");
			kf(0, "y", cy, "linear");
			kf(0, "opacity", 1, "linear");
			break;
		case "fade":
			kf(0, "x", cx, "linear");
			kf(0, "y", cy, "linear");
			kf(0, "opacity", 0, "ease-out");
			kf(enterSec, "opacity", 1, "ease-out");
			break;
		case "pop":
			kf(0, "scale", 0.2, "back-out");
			kf(0, "opacity", 0, "ease-out");
			kf(enterSec * 0.7, "scale", 1 + overshoot + 0.08, "back-out");
			kf(enterSec, "scale", 1, "ease-out");
			kf(enterSec * 0.4, "opacity", 1, "ease-out");
			kf(0, "x", cx, "linear");
			kf(0, "y", cy, "linear");
			break;
		case "spin-in":
			kf(0, "rotation", -180, "ease-out");
			kf(0, "scale", 0.4, "ease-out");
			kf(0, "opacity", 0, "ease-out");
			kf(enterSec, "rotation", 0, "ease-out");
			kf(enterSec, "scale", 1, "back-out");
			kf(enterSec * 0.5, "opacity", 1, "ease-out");
			kf(0, "x", cx, "linear");
			kf(0, "y", cy, "linear");
			break;
		case "unfold":
			kf(0, "rotateX", -90, "ease-out");
			kf(0, "opacity", 0, "ease-out");
			kf(enterSec, "rotateX", 0, "back-out");
			kf(enterSec * 0.5, "opacity", 1, "ease-out");
			kf(0, "x", cx, "linear");
			kf(0, "y", cy, "linear");
			break;
		case "orbit": {
			kf(0, "opacity", 0, "ease-out");
			kf(enterSec * 0.25, "opacity", 1, "ease-out");
			kf(0, "scale", 0.7, "ease-out");
			kf(enterSec, "scale", 1, "ease-out");
			const face = ctx.face ?? { x: 0.38, y: 0.22, w: 0.24, h: 0.36 };
			path = { points: orbitPoints(face, { x: cx, y: cy }, W, H, enterSec), easing: "ease-out", orientToPath: false };
			break;
		}
		default: {
			const from = offscreenFor(spec.enter, rect, W, H);
			const easing: MotionEasing = spec.enter === "drop" ? "bounce-out" : overshoot > 0 ? "back-out" : "ease-out";
			if (spec.path !== "none") {
				path = { points: decoratePath(spec.path, from, { x: cx, y: cy }, enterSec, H), easing, orientToPath: false };
			} else {
				kf(0, "x", from.x, easing);
				kf(0, "y", from.y, easing);
				kf(enterSec, "x", cx, easing);
				kf(enterSec, "y", cy, easing);
			}
			kf(0, "opacity", 1, "linear");
			break;
		}
	}

	// Idle, between enter and exit.
	const holdLen = holdTo - holdFrom;
	if (spec.idle !== "none" && holdLen > 0.6) {
		const idle = spec.idle;
		const period = (idle === "bob" ? 1.2 : idle === "breathe" ? 2.5 : idle === "drift" ? 6 : 3) * scale;
		const half = period / 2;
		let t = holdFrom;
		let i = 0;
		const prop: KeyframeProperty = idle === "breathe" ? "scale" : idle === "sway" ? "rotation" : "y";
		const amp = idle === "float" ? H * 0.015 : idle === "bob" ? H * 0.01 : idle === "breathe" ? 0.03 : idle === "sway" ? 2 : H * 0.02;
		const base = prop === "y" ? cy : prop === "scale" ? 1 : 0;
		kf(t, prop, base, "ease-in-out");
		if (idle === "drift") kf(t, "x", cx, "ease-in-out");
		while (t + half <= holdTo) {
			t = round(t + half);
			i += 1;
			const sign = i % 2 === 1 ? -1 : 1;
			kf(t, prop, base + sign * amp, "ease-in-out");
			if (idle === "drift") kf(t, "x", cx + sign * W * 0.015, "ease-in-out");
		}
		if (t < holdTo) {
			kf(holdTo, prop, base, "ease-in-out");
			if (idle === "drift") kf(holdTo, "x", cx, "ease-in-out");
		}
	}

	// Emphasis: a short beat after the enter settles.
	if (spec.emphasis !== "none") {
		const at = holdFrom + 0.1;
		switch (spec.emphasis) {
			case "shake": {
				const step = 0.08 * scale;
				for (let k = 0; k < 4; k++) {
					kf(at + step * k, "x", cx + (k % 2 === 0 ? -1 : 1) * W * 0.01, "linear");
				}
				kf(at + step * 4, "x", cx, "linear");
				break;
			}
			case "pulse":
				kf(at, "scale", 1, "ease-in-out");
				kf(at + 0.2 * scale, "scale", 1.08, "ease-in-out");
				kf(at + 0.4 * scale, "scale", 1, "ease-in-out");
				break;
			case "flip3d":
				kf(at, "rotateY", 0, "ease-in-out");
				kf(at + 0.8 * scale, "rotateY", 360, "ease-in-out");
				break;
			default:
				break;
		}
	}

	// Exit
	switch (spec.exit) {
		case "none":
			break;
		case "fade":
			kf(holdTo, "opacity", 1, "ease-in");
			kf(clipDuration, "opacity", 0, "ease-in");
			break;
		case "shrink":
			kf(holdTo, "scale", 1, "ease-in");
			kf(clipDuration, "scale", 0, "ease-in");
			break;
		case "spin-out":
			kf(holdTo, "rotation", 0, "ease-in");
			kf(holdTo, "scale", 1, "ease-in");
			kf(clipDuration, "rotation", 180, "ease-in");
			kf(clipDuration, "scale", 0, "ease-in");
			break;
		default: {
			const to = exitTarget(spec.exit, spec.enter, rect, W, H);
			kf(holdTo, "x", cx, "ease-in");
			kf(holdTo, "y", cy, "ease-in");
			kf(clipDuration, "x", to.x, "ease-in");
			kf(clipDuration, "y", to.y, "ease-in");
			break;
		}
	}

	keyframes.sort((a, b) => a.time - b.time || a.property.localeCompare(b.property));

	const props: MotionProps = { rect };
	if (spec.shadow && style.shadowStrength > 0 && ctx.clip.kind !== "particle") {
		props.shadow = {
			offsetX: 0,
			offsetY: Math.round(H * 0.012 * style.shadowStrength),
			blur: Math.round(H * (0.02 + 0.02 * style.shadowStrength)),
			color: `rgba(0,0,0,${round(0.25 + 0.45 * style.shadowStrength, 2)})`,
		};
	}
	const frame = isMedia || ctx.clip.kind === "shape" || ctx.clip.kind === "text" ? frameSpec(spec.frame, style, H) : undefined;
	if (frame) props.frame = frame;
	const mask = isMedia ? maskSpec(spec.frame, rect) : undefined;
	if (spec.emphasis === "tilt3d") {
		props.perspective = Math.round(H * 1.1);
		props.rotateY = cx < W / 2 ? 18 : -18;
		props.rotateX = 4;
	}
	if (spec.emphasis === "glow") props.glowColor = style.accentColor;

	const follow: MotionFollowRequest | undefined = spec.follow
		? {
				target: spec.follow,
				offset: { x: resolved.zone.x + resolved.zone.w / 2 - 0.5, y: resolved.zone.y + resolved.zone.h / 2 - 0.5 },
			}
		: undefined;

	const sounds =
		spec.sound && ctx.soundsEnabled !== false
			? soundsForMotion(spec, { kind: ctx.kind, enterSec, exitAt: holdTo, lookGainDb: style.sfxGainDb })
			: [];

	return {
		spec,
		rest: resolved.rest,
		restZone: resolved.zone,
		restMoved: resolved.moved,
		clipStart,
		clipDuration,
		beatShift: snapped.shift,
		timing: { leadIn: LEAD_IN_SEC, enter: enterSec, exit: exitSec, holdFrom, holdTo },
		keyframes,
		...(path ? { path } : {}),
		...(mask ? { mask } : {}),
		props,
		...(follow ? { follow } : {}),
		sounds,
	};
}

/** Every rest position in a compiled motion as canvas fractions, for checks. */
export function restBoundsOf(motion: CompiledMotion, W: number, H: number): ZoneRect {
	const r = motion.props.rect;
	return { x: r.x / W, y: r.y / H, w: r.width / W, h: r.height / H };
}

/** Sample the position keyframes at `t` (seconds from clip start): a linear read for tests and QC. */
export function positionAt(motion: CompiledMotion, t: number): { x: number; y: number } {
	const read = (prop: KeyframeProperty, fallback: number): number => {
		const list = motion.keyframes.filter((k) => k.property === prop);
		if (list.length === 0) return fallback;
		let prev = list[0];
		if (t <= prev.time) return prev.value;
		for (const next of list) {
			if (next.time >= t) {
				const span = next.time - prev.time;
				const u = span <= 0 ? 1 : (t - prev.time) / span;
				return prev.value + (next.value - prev.value) * u;
			}
			prev = next;
		}
		return prev.value;
	};
	if (motion.path && t <= (motion.path.points[motion.path.points.length - 1]?.t ?? 0)) {
		const pts = motion.path.points;
		let prev = pts[0];
		for (const next of pts) {
			if (next.t >= t) {
				const span = next.t - prev.t;
				const u = span <= 0 ? 1 : (t - prev.t) / span;
				return { x: prev.x + (next.x - prev.x) * u, y: prev.y + (next.y - prev.y) * u };
			}
			prev = next;
		}
	}
	const cx = motion.props.rect.x + motion.props.rect.width / 2;
	const cy = motion.props.rect.y + motion.props.rect.height / 2;
	return { x: read("x", cx), y: read("y", cy) };
}
