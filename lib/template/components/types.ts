/**
 * Template component library — kinds, zones, motion recipes, compose/insert specs.
 */

import type { GraphicScene } from "./graphics-recipes";

export const COMPONENT_RATIOS = ["9:16", "4:5", "1:1", "16:9"] as const;
export type ComponentRatio = (typeof COMPONENT_RATIOS)[number];

export type ComponentRole =
	| "title"
	| "section"
	| "content"
	| "outro"
	| "footage"
	| "expander";

export type SlotType =
	| "text"
	| "media"
	| "video"
	| "captions"
	/** A region to point at or follow: "face" | "hand" | "x,y,w,h" (canvas fractions). */
	| "target"
	/** A Lottie animation: url, mediaId or inline JSON. */
	| "lottie";

export type TextRecipeId =
	| "all_at_once"
	| "stagger_lines"
	| "sequence_lines"
	| "alternate_lr"
	| "with_speech";

export type MediaRecipeId =
	| "hold"
	| "ken_burns"
	| "sequence"
	| "crossfade"
	| "alternate_push"
	| "cover"
	| "contain";

export type RecipeId = TextRecipeId | MediaRecipeId;

export type EnterPreset =
	| "none"
	| "fade"
	| "slide-left"
	| "slide-right"
	| "slide-up"
	| "slide-down"
	| "scale"
	| "pop"
	| "typewriter"
	| "word-by-word";

export type StackMode = "accumulate" | "replace";
export type BarFill = "black" | "color" | "blur";
export type SceneTransition = "cut" | "crossfade" | "dipToBlack";
export type CaptionPlacement = "bar" | "bottom";

export interface SlotDef {
	key: string;
	type: SlotType;
	required: boolean;
	multi?: boolean;
	maxLength?: number;
	hint?: string;
	/** Multi-media slots: how many items the recipe takes. */
	minItems?: number;
	maxItems?: number;
}

export interface ZoneRect {
	x: number;
	y: number;
	w: number;
	h: number;
	align?: "left" | "center" | "right";
}

export type ZoneMap = Record<string, ZoneRect>;

export interface RecipeSpec {
	recipe: RecipeId;
	secondsPerItem?: number;
	enter?: EnterPreset;
	exit?: EnterPreset;
	inDuration?: number;
	stack?: StackMode;
	enterCycle?: EnterPreset[];
	sourceRatio?: string;
	verticalAlign?: number;
	barFill?: BarFill;
	captionPlacement?: CaptionPlacement;
	/**
	 * Motion knobs on a media slot of a scene kind, on top of the recipe:
	 * enter / exit / frame / emphasis wrap it and idle replaces a plain hold.
	 * `rest` is ignored (the zone decides). lib/template/components/motion.ts
	 */
	motionSpec?: Partial<import("./motion").MotionSpec>;
}

export interface RecipeOption {
	id: RecipeId;
	when: string;
	params?: Partial<RecipeSpec>;
}

export interface KindMotion {
	defaults: Record<string, RecipeSpec>;
	options: RecipeOption[];
}

export interface KindDef {
	slug: string;
	name: string;
	description: string;
	role: ComponentRole;
	slots: SlotDef[];
	background: { color: string };
	motion: KindMotion;
	tags: string[];
	sortOrder: number;
	isBuiltin: boolean;
	/** Expander only — preferred child slugs per ratio. */
	preferredChildKinds?: Partial<Record<ComponentRatio, string[]>>;
}

export interface ComponentVariant {
	kindSlug: string;
	ratio: ComponentRatio;
	width: number;
	height: number;
	zones: ZoneMap;
	durationSeconds: number;
}

export interface AtomicScene {
	kind: string;
	values: Record<string, string | string[]>;
	duration?: number;
	motion?: Record<string, Partial<RecipeSpec>>;
	sourceRatio?: string;
	/** Seconds into the source file where a footage clip starts playing. */
	sourceIn?: number;
	/** When this scene's text is on screen, relative to the scene. Text runs the whole scene when omitted. */
	overlayAt?: { startSec: number; endSec: number };
	/**
	 * A picture behind a text slide, dimmed over the plate and pushed slowly
	 * (Ken Burns), so no slide is words on a flat colour. `dim` is how much of
	 * the plate shows through, 0..1; default 0.6.
	 */
	backdrop?: { src: string; dim?: number };
	/**
	 * Motion graphics laid over the scene the way `compileGraphic` lays them
	 * over footage: each compiles with its own merge prefix (`S3_G1_`), keeps
	 * out of the caption band, and is shifted to `atSec` inside the scene.
	 * At most `MAX_SLIDE_OVERLAYS`.
	 */
	overlays?: SceneOverlay[];
	/**
	 * Slot key → the merge key its clip binds to instead of the scene's own
	 * (`S3_MEDIA`). A named asset ("[Coin 1]") binds every slide that shows it
	 * to one key (`ASSET_COIN_1`, lib/template/components/named-assets.ts), so
	 * one merge value swaps the picture on all of them.
	 */
	slotMergeKeys?: Record<string, string>;
}

/** A graphic over a slide, anchored `atSec` seconds into it. */
export interface SceneOverlay extends GraphicScene {
	atSec?: number;
}

export interface ComposeScene extends AtomicScene {
	expand?: {
		slideCount?: number;
		includeTitleSlide?: boolean;
		includeOutroSlide?: boolean;
		tone?: string;
		verbosity?: string;
		narrationEnabled?: boolean;
		minSlideSeconds?: number;
		allowedChildKinds?: string[];
		/** Skip planDeck (LLM) and chunk the source heuristically. */
		heuristicOnly?: boolean;
		/** Pre-planned slides (machine LLM). Used instead of planDeck / heuristic. */
		plannedSlides?: import("@/lib/video-template/types").PlannedSlide[];
		/** Karaoke word highlighting on this scene's spoken narration. */
		karaoke?: boolean;
	};
}

export interface CompiledClip {
	id: string;
	trackHint:
		| "background"
		| "image"
		| "video"
		| "text"
		| "captions"
		| "graphics"
		| "sfx";
	/** Same-track group: clips with the same shareTrack share one lane. */
	shareTrack?: string;
	/** Which of the graphics laid over a slide this is part of, from 1: a later one lies over an earlier one. */
	over?: number;
	slotKey: string;
	mergeKey: string;
	start: number;
	duration: number;
	zone: ZoneRect;
	kind:
		| "text"
		| "media"
		| "video"
		| "captions"
		| "background"
		| "svg"
		| "shape"
		| "lottie"
		| "particle"
		| "sound";
	text?: string;
	src?: string;
	/** Motion graphics: the kind this clip came from and its knobs (lib/template/components/motion.ts). */
	graphicKind?: string;
	motion?: Partial<import("./motion").MotionSpec>;
	/** The paints this piece has from the Look, so they can follow another one (graphics-recipes.ts). */
	lookPaints?: import("./motion").LookPaints;
	/** Inline SVG markup for an `svg` clip. */
	svg?: string;
	shape?: {
		type: "rectangle" | "circle";
		fill: string;
		stroke?: string;
		strokeWidth?: number;
		/** Pixels at 1080p. */
		cornerRadius?: number;
	};
	lottie?: { url?: string; mediaId?: string; json?: Record<string, unknown> };
	/** Particle preset id (packages/actioneditor-core/src/effects/particle-presets.ts). */
	particle?: string;
	/** SFX id (lib/ai-director/sfx.ts) for a `sound` clip. */
	sfx?: string;
	gainDb?: number;
	/** Explicit motion path in canvas fractions, seconds from the clip start (diagram kinds). */
	pathPoints?: Array<{ x: number; y: number; t: number }>;
	/** Scale toward a focus point over the clip (zoom_still). */
	zoomTo?: { x: number; y: number; scale: number };
	/** Width grows 0 → 1 over the clip (progress_bar). */
	fillLength?: boolean;
	/** Reveal the clip left → right with a growing mask (before_after). */
	wipeReveal?: "lr";
	/** A plate that dims everything except this hole (highlight_box). */
	maskHole?: ZoneRect & { shape?: "rect" | "circle" };
	/** The clip's own audio is muted (b-roll over a speaker). */
	muted?: boolean;
	/** A saved graphic's text style, media volume (1 as recorded) and sound file (lib/template/components/user-kinds.ts). */
	textStyle?: Record<string, unknown>;
	volume?: number;
	/** Plate behind text, as a colour. */
	plateColor?: string;
	/** Text drop shadow / stroke for text graphics. */
	textShadow?: boolean;
	/** 3D rest pose for stacked cards. */
	rotate3d?: { x: number; y: number; z: number };
	/** Seconds into the source file. The clip length is how long it plays from here. */
	trimStart?: number;
	color?: string;
	fontSize?: number;
	fontFamily?: string;
	fontWeight?: number;
	textColor?: string;
	textAlign?: "left" | "center" | "right";
	enter?: EnterPreset;
	inDuration?: number;
	unit?: "character" | "word" | "line";
	stagger?: number;
	mediaFit?: "cover" | "contain";
	/** Clip opacity 0..1; a dimmed backdrop sits under 1. */
	opacity?: number;
	barFill?: BarFill;
	kenBurns?: boolean;
	captionStyle?: "karaoke" | "word-highlight";
	openreelReveal?: {
		recipe: string;
		lineIndex: number;
		speechHint?: number;
	};
	crossfadeWithPrev?: number;
}

export interface CompiledScene {
	kind: string;
	duration: number;
	background: string;
	clips: CompiledClip[];
	mergeKeys: string[];
}

export interface PickInput {
	hasImages?: boolean;
	imageCount?: number;
	hasFootage?: boolean;
	footageRatio?: string;
	canvasRatio?: string;
	textBlocks?: string[];
	bulletCount?: number;
	hasPdf?: boolean;
	longForm?: boolean;
	wantTitle?: boolean;
	wantOutro?: boolean;
	narrationEnabled?: boolean;
	sourceCount?: number;
}

export interface PickResult {
	scenes: ComposeScene[];
}

export const MAX_BULLETS = 8;
export const MAX_IMAGES = 8;
export const DEFAULT_SECONDS_PER_LINE = 2;
export const DEFAULT_SECONDS_PER_IMAGE = 3;
export const WORDS_PER_SECOND = 2.5;
/** Graphics one slide may carry over itself. */
export const MAX_SLIDE_OVERLAYS = 3;
