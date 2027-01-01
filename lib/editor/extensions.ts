/**
 * OpenReel Extensions — Persist OpenReel-only properties via a ShotStack merge field.
 *
 * Properties like stroke, shadow, text decoration, border radius, blend modes,
 * text animations, emphasis animations, 3D transforms, and crop don't have
 * native ShotStack equivalents.  We store them as a JSON blob in the
 * `__OPENREEL_EXT__` merge field so they survive the full round-trip:
 *
 *   Save → merge field → DB → Load → parse → apply to clips
 */

import type { LocalMotionSettings } from "../ai-scene/local-motion";
import type { ClipPaint, LookValue, MotionSpec } from "../template/components/motion";

export type { LocalMotionSettings };

export const OPENREEL_EXT_MERGE_KEY = "__OPENREEL_EXT__";

/**
 * Schema version this build writes. Bump it when a bucket's *shape* changes in a
 * way an older build would misread; adding a bucket needs no bump, because
 * readers ignore buckets they don't know and {@link serializeExtensions} carries
 * them forward untouched.
 */
export const EXT_SCHEMA_VERSION = 1;

/** Vercel caps a serverless request body here, and template saves are one POST. */
export const TEMPLATE_BODY_LIMIT_BYTES = 4_500_000;

/** Past this the blob is worth a warning; the template still has room. */
export const EXT_SOFT_LIMIT_BYTES = 1_000_000;

/**
 * Past this a save is refused. The rest of the template — clips, merge fields,
 * ShotStack assets — shares the same body, so the blob cannot have all of it.
 */
export const EXT_HARD_LIMIT_BYTES = 3_000_000;

// ─── Schema ──────────────────────────────────────────────────────────────────

export interface OpenReelExtensions {
	/**
	 * Schema version of the blob this was read from, or
	 * {@link EXT_SCHEMA_VERSION} for one built here. Preserved on write so a
	 * newer blob round-trips as itself.
	 */
	v: number;
	/** Per-clip extension data, keyed by clip ID */
	clips?: Record<string, ClipExtensions>;
	/** Per-clip text animation data, keyed by clip ID */
	textAnimations?: Record<string, TextAnimationExt>;
	/** Per-clip emphasis animation data, keyed by clip ID */
	emphasisAnimations?: Record<string, EmphasisAnimationExt>;
	/** Per-clip SVG entry/exit animation data, keyed by clip ID */
	svgAnimations?: Record<string, SvgAnimationExt>;
	/** Per-clip avatar presenter data, keyed by clip ID (Feature 4) */
	avatars?: Record<string, AvatarExt>;
	/** Per-clip talking-object data, keyed by clip ID (Feature 4b) */
	talkingObjects?: Record<string, TalkingObjectExt>;
	/** Durable deck model (slide <-> clip index) for the AI chat director. */
	deckSpec?: DeckSpecExt;
	/**
	 * Clip masks. ShotStack has no mask primitive, so these ride along here to
	 * survive the template round-trip; each carries its own `clipId`.
	 */
	masks?: MaskExt[];
	/**
	 * Particle emitters. Same deal as masks: no ShotStack primitive, and each
	 * effect carries its own `clipId`.
	 */
	particles?: ParticleEffectExt[];
	/**
	 * Variable-speed data; each entry carries its own `clipId`. `Clip.speed`
	 * holds a single scalar, so ramp keyframes, freeze frames and pitch
	 * correction have nowhere to live on the timeline model and ride here.
	 */
	speed?: ClipSpeedExt[];
	/** Background removal / replacement settings, keyed by clip ID. */
	backgroundRemoval?: Record<string, BackgroundRemovalExt>;
	/** Adjustment layers — effect layers that apply to the tracks beneath them. */
	adjustmentLayers?: AdjustmentLayerExt[];
	/** Compound (nested) clips and the timeline instances that reference them. */
	nestedSequences?: NestedSequencesExt;
	/** Per-clip colour grade: wheels, curves, LUT, HSL. */
	colorGrading?: Record<string, ColorGradingExt>;
	/**
	 * Lottie graphics clips. Shapes and SVGs round-trip through their
	 * `_shotstack.*ClipData` sidebands; Lottie has none, so without this bucket
	 * an animation renders all session and is gone the next time the template
	 * is opened.
	 */
	lottieClips?: EngineClipExt[];
	/** Sticker/emoji graphics clips. Same missing-sideband story as Lottie. */
	stickerClips?: EngineClipExt[];
	/**
	 * Clips drawn by a registered clip kind. Each is
	 * an envelope — id, track, timing, transform, `kind`, `v` — around the
	 * kind's own `data`, which is written back exactly as it was read, whether
	 * or not this build has the kind.
	 */
	pluginClips?: EngineClipExt[];
	/** 3D viewports. No ShotStack primitive at all. */
	sceneClips?: EngineClipExt[];
	/** Meshes and avatars inside those viewports; each carries its `sceneId`. */
	object3dClips?: EngineClipExt[];
	/**
	 * The rows the Lottie, sticker and 3D clips sit on, and the order of every
	 * row. An edit writes a track only for a ShotStack clip on it, so a row
	 * holding only these clips was in no save (lib/editor/engine-clips-reopen.ts).
	 */
	engineTracks?: EngineTracksExt;
	/** Tracked motion paths and the elements pinned to them. */
	motionTracking?: MotionTrackingExt;
	/**
	 * Layered photo projects: layer stack, blend modes, adjustments, and the id
	 * each layer's pixels are stored under. Without this a reopened project has
	 * the flattened image and no layers to edit.
	 */
	photoProjects?: PhotoProjectExt[];
	/**
	 * Per-media flags that ShotStack has nowhere to put, keyed by media ID.
	 *
	 * A template carries media as an `asset.src` URL and nothing else, so a flag
	 * describing the *content* of that URL — such as a presenter overlay whose
	 * transparency is packed into its pixels — is lost on reload unless it rides
	 * here. Losing this one means the presenter comes back with its matte drawn
	 * as picture.
	 */
	mediaItems?: Record<string, MediaItemExt>;
	/**
	 * Timeline AI Scenes, keyed by scene id.
	 *
	 * A scene is a linked run of ordinary video clips ("hops") plus the recipe
	 * that produced them. The MP4s survive on their own as `asset.src`; the
	 * prompts, stills, narration and avatar/object picks do not, so a reloaded
	 * project could show the footage but never regenerate it without this.
	 */
	aiScenes?: Record<string, AiSceneExt>;
	/** Timeline AI Images, keyed by the image clip id. Same reasoning as {@link aiScenes}. */
	aiImages?: Record<string, AiImageExt>;
	/**
	 * Locally generated talking portraits, keyed by the video clip id. Same
	 * reasoning as {@link aiScenes}: the WebM survives as an `asset.src`, the
	 * still, script and voice that produced it do not.
	 */
	talkingPortraits?: Record<string, TalkingPortraitExt>;
	/**
	 * Spoken audio clips, keyed by the audio clip id. Same reasoning as
	 * {@link aiScenes}: the WAV survives as an `asset.src`, the script and voice
	 * that spoke it do not.
	 */
	voiceovers?: Record<string, VoiceoverExt>;
	/**
	 * Motion graphics: the project Look and settings plus each clip's
	 * MotionSpec (or "custom" for hand-authored keyframes). The compiled
	 * keyframes, masks and SFX clips survive on their own; the spec that made
	 * them does not, and without it the Inspector cannot show which Look or
	 * knobs a clip has, nor recompile it when the Look changes.
	 */
	motion?: MotionExt;
}

/** One clip's motion entry: the spec plus the ids the compile created. */
export interface MotionClipExt {
	spec: MotionSpec | "custom";
	/** Bezel shape clip drawn behind the media, when the spec has a frame. */
	frameClipId?: string;
	/** SFX clips the kind's default sounds put on the SFX track. */
	soundClipIds?: string[];
	/** Mask ids the frame shape created on the clip. */
	maskIds?: string[];
	/** Graphic kind slug, when the clip came from the graphics catalog. */
	kind?: string;
	/** The zone the graphic's layout gave this part, in canvas fractions; none for a clip placed by its `rest` knob. */
	zone?: { x: number; y: number; w: number; h: number };
	/**
	 * The paints the Look gave this part of a graphic: which of its values, and what that was. One that
	 * has another value now was picked by a person, and the next Look leaves it (editor/motion/look-paint.ts).
	 */
	paint?: Partial<Record<ClipPaint, { from: LookValue; value: string | number }>>;
}

export interface MotionSettingsExt {
	look: string;
	soundsEnabled: boolean;
	density: string;
	snapToBeat: boolean;
	avoidFace: boolean;
	/** 0 for a project saved before the feature. */
	motionVersion: number;
}

export interface MotionExt {
	settings?: MotionSettingsExt;
	clips: Record<string, MotionClipExt>;
}

/**
 * One generated hop: a single MP4 on the timeline and everything needed to make
 * it again. Mirrors a row of `avatar_generation_segments`, which is where these
 * come from when the scene was imported from generation history.
 */
export interface AiSceneSegment {
	/** Timeline clip holding this hop's MP4 (or its pending placeholder). */
	clipId: string;
	motionPrompt: string;
	script?: string;
	voiceId?: string;
	speakerAvatarId?: string;
	startFrameUrl?: string;
	endFrameUrl?: string;
	/**
	 * When true (the default on hop 2+), generate waits for the previous hop
	 * and starts on its last frame. False means a new camera — pick a start
	 * still, or leave it empty for text-to-video.
	 */
	chainFromPrev?: boolean;
	/**
	 * Last frame of the finished MP4, stamped as soon as the hop lands so the
	 * next hop can chain from it without re-decoding the video.
	 */
	lastFrameUrl?: string;
	/**
	 * URL of the MP4 currently on the clip. Kept so a re-poll of the backing
	 * generation can tell "already landed" from "a new take finished".
	 */
	outputUrl?: string;
	durationSec: number;
	/** DB segment this hop versions, when the scene is backed by a generation. */
	segmentId?: string;
	sortOrder?: number;
	jobId?: string;
	status?: "idle" | "pending" | "done" | "error";
	/**
	 * Which browser path produced a `local` hop's WebM. Worth keeping for the
	 * same reason as a talking portrait's: the geometric warp and the diffusion
	 * pass look different, and the user is owed the difference without having to
	 * re-render to find out which one they are looking at.
	 */
	localRenderMode?: "diffusion" | "geometric";
}

/** A run of linked AI video hops and the creative recipe behind them. */
export interface AiSceneExt {
	id: string;
	/**
	 * How the hops are rendered. `t2v` and `i2v` queue Wan on a cloud worker;
	 * `local` is the fallback that moves the camera over the start still in this
	 * tab, with no worker and no wait. See `lib/ai-scene/local-motion.ts`.
	 */
	mode: "t2v" | "i2v" | "local";
	/** Local mode's drift and frame rate. Ignored by the cloud modes. */
	localMotion?: LocalMotionSettings;
	avatarId?: string;
	voiceId?: string;
	/** avatarId → chosen still URL */
	selectedAvatars?: Record<string, string>;
	/** objectId → chosen still URL */
	selectedObjects?: Record<string, string>;
	layout?: "shared_scene" | "alternate";
	/** Set when the scene mirrors rows in `avatar_generations` / storylines. */
	sourceGenerationId?: string;
	sourceStorylineId?: string;
	sourceOutputId?: string;
	/** The files of the table row's shots it was laid out with, as the row had them (`lib/clip/row-shots.ts`). */
	rowShots?: string[];
	/** Timeline hops in play order; parallel to {@link segments}. */
	clipIds: string[];
	segments: AiSceneSegment[];
}

/** Recipe behind a generated still sitting on an image track. */
export interface AiImageExt {
	mode: "t2i" | "i2i" | "compose";
	prompt: string;
	avatarId?: string;
	avatarImageUrl?: string;
	objectIds?: string[];
	objectImageUrls?: string[];
	/** Backgrounds and other loose references fed to compose. */
	extraImageUrls?: string[];
	/** Image-to-image source. */
	initImageUrl?: string;
	strength?: number;
	width?: number;
	height?: number;
	jobId?: string;
	status?: "idle" | "pending" | "done" | "error";
}

/**
 * Recipe behind a browser-generated talking portrait: a still plus a script,
 * driven by JoyVASA + LivePortrait when the ONNX pack is reachable and by the
 * lite mouth-kit preview when it is not.
 */
export interface TalkingPortraitExt {
	/** Library item holding the portrait still, when it lives in this project. */
	stillMediaId?: string;
	/** Portrait still as a URL, which is what survives a reload. */
	stillUrl?: string;
	script: string;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
	/** Kokoro voice, or a `clone:` id routed to Chatterbox. */
	voiceId?: string;
	/** Speaking rate multiplier applied to the generated speech. */
	speed?: number;
	/** Chatterbox expressiveness; only read for a cloned voice. */
	exaggeration?: number;
	/** 512 quality bake, or the 256 preview it defaults to. */
	quality?: "preview" | "quality";
	fps?: number;
	/** Origin holding the JoyVASA / LivePortrait pack, when not the default. */
	modelBaseUrl?: string;
	/** Which path produced the WebM currently on the clip. */
	renderedMode?: "neural" | "lite";
	status?: "idle" | "pending" | "done" | "error";
}

/**
 * Recipe behind a spoken audio clip: the script, and the voice that read it.
 *
 * Kokoro (or a Chatterbox clone) synthesizes in the tab and the WAV lands in the
 * media library, so what a reload finds on its own is an audio file with a
 * generated name. Keeping the script here is what makes the clip re-speakable —
 * fixing a typo is then a re-generate rather than a new clip and a manual
 * re-trim of everything downstream of it.
 */
export interface VoiceoverExt {
	script: string;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
	/** Kokoro voice, or a `clone:` id routed to Chatterbox. */
	voiceId?: string;
	/** Speaking rate multiplier applied to the generated speech. */
	speed?: number;
	/** Chatterbox expressiveness; only read for a cloned voice. */
	exaggeration?: number;
	/** Lay karaoke captions from the script down alongside the speech. */
	captions?: boolean;
	status?: "idle" | "pending" | "done" | "error";
}

/** Flags about a media file that its URL cannot convey. */
export interface MediaItemExt {
	/** See `AvatarExt.alphaPacking`; `alpha-matte.ts` owns the layout. */
	alphaPacking?: "vertical-matte";
	/**
	 * The URL this row was saved under.
	 *
	 * Template load mints a fresh media id for every asset, so a flag stored
	 * under the previous id would never be found again. Matching `src` is how
	 * a reopened project puts the flag back on the same file.
	 */
	src?: string;
	/**
	 * Set when this item is a short, upscaled cut of a longer low-res item that
	 * is still in the library — see `MediaItem.sourceLineage`.
	 *
	 * Without this, reopening a template turns the child into an orphan: the
	 * next 4K export re-runs Real-ESRGAN on footage that is already sharp, and
	 * the transcript, which is keyed on the parent's `(provider, fileId)`, can
	 * no longer be found from the two-minute file.
	 */
	sourceLineage?: SourceLineageExt;
}

/** `MediaItem.sourceLineage`, restated structurally for the blob. */
export interface SourceLineageExt {
	parentMediaId: string;
	windowStartSec: number;
	windowEndSec: number;
	parentWidth: number;
	parentHeight: number;
	parentRevision: string;
	upscaledTo?: { width: number; height: number };
	transcript?: { provider: string; fileId: string };
	/**
	 * Parent's `originalUrl` at save time. Reload gives every asset a new id,
	 * so `parentMediaId` from the previous session matches nothing; this URL is
	 * how the child finds the same long original again.
	 */
	parentUrl?: string;
}

/**
 * `MotionTrackingState`, restated structurally (see `ParticleConfigExt` for why).
 *
 * Keyframes are flattened to `x`/`y` and rounded by the engine before they get
 * here: a 10-second track at 30fps is 300 entries, and this blob shares a 4.5MB
 * body with the whole template.
 */
export interface MotionTrackingExt {
	tracks: Array<{
		trackId: string;
		clipId: string;
		frameRate: number;
		region: { x: number; y: number; width: number; height: number };
		algorithm?: string;
		keyframes: Array<{
			frame: number;
			x: number;
			y: number;
			scale: number;
			rotation: number;
		}>;
		confidence: number[];
		lostFrames: number[];
	}>;
	attachments: Array<{
		elementId: string;
		trackId: string;
		offset: { x: number; y: number };
		applyScale: boolean;
		applyRotation: boolean;
	}>;
}

/**
 * `SerializedColorGradingSettings`, restated structurally.
 *
 * The LUT rides as base64 rather than a number array. A 33³ cube is ~108KB of
 * bytes, which becomes >400KB as `[12,34,…]` — a tenth of the 4.5MB template save
 * body for one clip's look. See `serializeColorGrading` in core.
 */
export interface ColorGradingExt {
	colorWheels?: {
		shadows: { r: number; g: number; b: number };
		midtones: { r: number; g: number; b: number };
		highlights: { r: number; g: number; b: number };
		shadowsLift: number;
		midtonesGamma: number;
		highlightsGain: number;
	};
	curves?: {
		rgb: { x: number; y: number }[];
		red: { x: number; y: number }[];
		green: { x: number; y: number }[];
		blue: { x: number; y: number }[];
	};
	lut?: { data: string; size: number; intensity: number };
	hsl?: { hue: number[]; saturation: number[]; luminance: number[] };
}

/** `ClipSpeedData`, restated structurally (see `ParticleConfigExt` for why). */
export interface ClipSpeedExt {
	clipId: string;
	baseSpeed: number;
	reverse: boolean;
	keyframes: { id: string; time: number; speed: number; easing: string }[];
	pitchCorrection: boolean;
	freezeFrames: {
		id: string;
		clipId: string;
		sourceTime: number;
		startTime: number;
		duration: number;
	}[];
	originalDuration: number;
}

/** `BackgroundRemovalSettings`, restated structurally. */
export interface BackgroundRemovalExt {
	enabled: boolean;
	mode: string;
	blurAmount: number;
	backgroundColor: string;
	backgroundImageUrl?: string;
	backgroundVideoUrl?: string;
	edgeBlur: number;
	threshold: number;
}

/** `AdjustmentLayer`, restated structurally. */
export interface AdjustmentLayerExt {
	id: string;
	trackId: string;
	name: string;
	startTime: number;
	duration: number;
	effects: {
		id: string;
		type: string;
		params: Record<string, unknown>;
		enabled: boolean;
	}[];
	opacity: number;
	blendMode: string;
	enabled: boolean;
	affectedTracks: string[] | "all";
	/**
	 * `unknown` rather than a restated shape: this module is engine-import-free
	 * (it runs server-side), and the engine's `Transform` has no index signature,
	 * so `Record<string, unknown>` would reject it. The transform is stored and
	 * returned verbatim; nothing here reads into it.
	 */
	transform?: unknown;
}

/**
 * Compound clips are reusable content; instances are placements of them on the
 * timeline. Both halves are needed — an instance without its definition renders
 * nothing, and a definition without instances is an unused library entry that
 * the user still expects to find after reloading.
 */
export interface NestedSequencesExt {
	compounds: {
		id: string;
		name: string;
		content: { clips: unknown[]; tracks: unknown[]; duration: number };
		createdAt: number;
		modifiedAt: number;
		color: string;
	}[];
	instances: {
		id: string;
		compoundClipId: string;
		trackId: string;
		startTime: number;
		duration: number;
		inPoint: number;
		outPoint: number;
		/** Verbatim; see `AdjustmentLayerExt.transform`. */
		transform?: unknown;
		volume: number;
		clipIds?: string[];
	}[];
}

/**
 * Layered photo projects, restated structurally like the rest of this file.
 *
 * Layer *pixels* are not here: a layer names them with `contentMediaId`, the
 * same way a clip names its media, so a 12-megapixel layer does not end up
 * base64'd into the template body.
 */
export interface PhotoProjectExt {
	id: string;
	name: string;
	width: number;
	height: number;
	selectedLayerIndex: number;
	backgroundColor: string;
	layers: {
		id: string;
		name: string;
		type: string;
		contentMediaId: string | null;
		opacity: number;
		blendMode: string;
		visible: boolean;
		locked: boolean;
		adjustments: {
			id: string;
			type: string;
			enabled: boolean;
			params: Record<string, unknown>;
		}[];
		transform: {
			x: number;
			y: number;
			scale: number;
			rotation: number;
			anchorX: number;
			anchorY: number;
		};
	}[];
}

/**
 * A persisted particle emitter. Mirrors `ParticleEffect` in actioneditor-core,
 * restated structurally so this module stays free of engine imports (it runs
 * server-side too).
 */
export interface ParticleEffectExt {
	id: string;
	clipId: string;
	type: string;
	startTime: number;
	duration: number;
	config: ParticleConfigExt;
	enabled: boolean;
}

/**
 * `ParticleConfig`, restated with widened primitives. Unions are `string` here
 * so the engine's narrower type assigns cleanly, and a tunable added to the
 * engine later still serializes (JSON.stringify takes the whole object) — the
 * engine spreads its own defaults over whatever loads, so a blob saved before a
 * field existed deserializes with that field at its default rather than
 * undefined.
 */
export interface ParticleConfigExt {
	particleCount: number;
	speed: number;
	speedVariance: number;
	gravity: number;
	wind: { x: number; y: number; z: number };
	turbulence: number;
	colors: string[];
	size: { min: number; max: number };
	opacity: { start: number; end: number };
	lifetime: { min: number; max: number };
	emissionRate: number;
	emissionShape: string;
	emissionRadius: number;
	rotationSpeed: number;
	fadeIn: number;
	fadeOut: number;
	blendMode: string;
}

/**
 * A clip owned wholly by a runtime engine — a Lottie, a sticker, a 3D scene or
 * an object in one.
 *
 * Unlike the buckets around it this is not restated field by field. Those
 * types are large, still moving, and nothing but the engine that wrote them
 * ever reads them back, so a second copy here would be a drift risk that buys
 * no checking. Only the identity fields the round-trip itself needs are named;
 * the rest is carried through verbatim. This module stays free of engine
 * imports because it also runs server-side, which is why the real types are
 * not referenced directly.
 */
export interface EngineClipExt {
	id: string;
	trackId?: string;
	/** Present on `object3dClips`: the `sceneClips` entry this belongs to. */
	sceneId?: string;
	/**
	 * On an `object3dClips` entry drawn from a library model file: that file's
	 * address, from which an open makes the library item again (lib/editor/engine-clips-reopen.ts).
	 */
	modelSrc?: string;
}

/** One row of {@link EngineTracksExt}: its id and type, its name and the switches that are on. */
export interface EngineTrackRowExt {
	id: string;
	type: string;
	name?: string;
	muted?: true;
	hidden?: true;
	locked?: true;
}

/** The rows Lottie, sticker and 3D clips sit on, with every row's order as saved. */
export interface EngineTracksExt {
	/** Every row's id, top first. */
	order: string[];
	/** The rows these clips are on. */
	rows: EngineTrackRowExt[];
}

/**
 * A persisted mask. Mirrors `Mask` in actioneditor-core, restated structurally so
 * this module stays free of engine imports (it runs server-side too).
 */
export interface MaskExt {
	id: string;
	clipId: string;
	type: "shape" | "drawn";
	path: {
		points: {
			x: number;
			y: number;
			cp1?: { x: number; y: number };
			cp2?: { x: number; y: number };
		}[];
		closed: boolean;
	};
	feathering: number;
	inverted: boolean;
	expansion: number;
	opacity: number;
	keyframes?: unknown[];
	revision?: number;
}

export interface ClipExtensions {
	// Text stroke
	strokeColor?: string;
	strokeWidth?: number;

	// Text shadow
	shadowColor?: string;
	shadowBlur?: number;
	shadowOffsetX?: number;
	shadowOffsetY?: number;

	// Text decoration
	textDecoration?: string;

	// Letter spacing
	letterSpacing?: number;

	// Visual
	borderRadius?: number;
	blendMode?: string;
	blendOpacity?: number;

	// 3D transforms
	rotate3d?: { x: number; y: number; z: number };
	perspective?: number;

	// Crop
	crop?: { x: number; y: number; width: number; height: number };

	// What a media clip has behind it where its picture leaves the canvas free
	cropFillMode?: "blur" | "black";
	backgroundFill?: "blur" | "black" | "color";
	backgroundFillColor?: string;

	// An SVG's colour (tint or replace) and its fit in its box, which a ShotStack
	// svg asset has no field for. Saved when they differ from what a load gives.
	colorStyle?: { colorMode: string; tintColor?: string; tintOpacity?: number };
	preserveAspectRatio?: string;

	// A shape's dashed stroke, and one as wide on every side (StrokeStyle.even)
	dashArray?: number[];
	evenStroke?: boolean;

	// A title's words in a colour, weight or slope of their own, with the text
	// the offsets belong to (@actioneditor/core/text/styled-runs).
	styledRuns?: {
		text: string;
		runs: { start: number; end: number; color?: string; fontFamily?: string; fontWeight?: number; fontStyle?: "normal" | "italic"; highlight?: string; fontSize?: number; underline?: boolean; strike?: boolean }[];
	};
	// A title's space between paragraphs (px) and its cutting of a too-long word
	// (TextStyle.paragraphSpacing / breakWords): no ShotStack field holds them.
	paragraphSpacing?: number;
	breakWords?: boolean;
	// A bulleted paragraph's later lines start under its text (TextStyle.hangBullets),
	// and the text after a bullet starts at its tab stop (px, TextStyle.bulletTab).
	hangBullets?: boolean;
	bulletTab?: number;
}

export interface TextAnimationExt {
	preset: string;
	inDuration: number;
	outDuration: number;
	stagger?: number;
	unit?: string;
	params: Record<string, unknown>;
}

export interface EmphasisAnimationExt {
	type: string;
	speed: number;
	intensity: number;
	loop: boolean;
	focusPoint?: { x: number; y: number };
	zoomScale?: number;
	holdDuration?: number;
	startTime?: number;
	animationDuration?: number;
}

/** SVG entry/exit animation (e.g. the whiteboard `draw` stroke-reveal). */
export interface SvgAnimationExt {
	entryAnimation?: { type: string; duration: number; easing: string };
	exitAnimation?: { type: string; duration: number; easing: string };
	/** Optional whiteboard hand overlay metadata for the `draw` animation. */
	hand?: {
		enabled: boolean;
		style: string;
		/** Clip id of the bundled hand image overlay clip, if added. */
		overlayClipId?: string;
	};
}

/** A single viseme keyframe: viseme id + start time (s) + duration (s). */
export interface VisemeKeyframe {
	v: string;
	t: number;
	d: number;
}

/** AI avatar presenter (Feature 4). */
export interface AvatarExt {
	source: "preset" | "custom";
	presetId?: string;
	customGlbUrl?: string;
	voiceId?: string;
	/** Chatterbox clone expressiveness; only read for a cloned `voiceId`. */
	exaggeration?: number;
	position?: string;
	size?: number;
	/**
	 * Opaque card color the overlay was baked onto, for the bakes that could not
	 * carry alpha. Persisted so re-baking / self-heal reproduces the same card.
	 * Unset when `alphaPacking` is set — a packed bake is genuinely transparent.
	 */
	background?: string;
	/**
	 * How the baked overlay carries its transparency, since WebM from
	 * MediaRecorder has no alpha channel. `"vertical-matte"` means colour over
	 * matte; see `alpha-matte.ts`. Persisted so a reopened project knows to unpack
	 * rather than draw a double-height frame.
	 */
	alphaPacking?: "vertical-matte";
	/** Compact viseme timeline for re-driving / re-baking the avatar. */
	visemes?: VisemeKeyframe[];
	/** Original script text for re-editing. */
	script?: string;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
	/** Per-word timings for caption/karaoke generation. */
	wordTimings?: Array<{ text: string; start: number; end: number }>;
}

/** Talking-object / uploaded-character presenter (Feature 4b). */
export interface TalkingObjectExt {
	mode: "2d" | "3d";
	source: "ai" | "upload";
	subject?: string;
	uploadedCharacterUrl?: string;
	cutoutUrl?: string;
	/**
	 * Stable body image for rebuilding the 2.5D puppet (the uploaded cutout PNG,
	 * or the AI prop as an inline SVG data URL). Lets the editor live-layer and
	 * the regenerate re-bake reconstruct the body without re-running matting/LLM.
	 */
	bodyImageUrl?: string;
	faceStyle?: string;
	eyeStyle?: string;
	mouthSet?: string;
	/** Resolved face anchors (normalized 0..1) for mouth/eyes placement. */
	anchors?: {
		mouth?: { x: number; y: number; scale?: number };
		leftEye?: { x: number; y: number; scale?: number };
		rightEye?: { x: number; y: number; scale?: number };
	};
	motionPreset?: string;
	voiceId?: string;
	/** Chatterbox clone expressiveness; only read for a cloned `voiceId`. */
	exaggeration?: number;
	position?: string;
	size?: number;
	/**
	 * Opaque card color the overlay was baked onto, for the bakes that could not
	 * carry alpha. Unset when `alphaPacking` is set.
	 */
	background?: string;
	/** How the baked overlay carries its transparency. See `AvatarExt`. */
	alphaPacking?: "vertical-matte";
	/** Compact viseme timeline driving the mouth swap. */
	visemes?: VisemeKeyframe[];
	/** For the 3D tier, reuse the avatar block instead. */
	glbUrl?: string;
	/** Original script text for re-editing. */
	script?: string;
	/** Spoken text when the script language differs from the Kokoro voice. */
	translation?: string;
	/** Per-word timings for caption/karaoke generation. */
	wordTimings?: Array<{ text: string; start: number; end: number }>;
}

// ─── Deck spec (AI chat director) ─────────────────────────────────────────────

/**
 * One slide's persisted clip mapping. Slides are otherwise only implicit time
 * ranges on the timeline, so the AI director keeps this durable index to target
 * "slide N" and to reflow timings when slides are reordered/added/removed.
 */
export interface DeckSlideSpec {
	index: number;
	kind: "title" | "content" | "outro";
	heading: string;
	body: string;
	startTime: number;
	duration: number;
	headingClipId?: string;
	bodyClipId?: string;
	imageClipId?: string;
	imageUrl?: string;
	svgClipId?: string;
	svgConcept?: string;
	audioClipId?: string;
	narration?: string;
	layout?: string;
}

/** Track ids used by the deck build so the director can add clips to the right place. */
export interface DeckTracks {
	heading?: string;
	body?: string;
	image?: string;
	svg?: string;
	background?: string;
	audio?: string;
}

/** Durable deck model written by the generator + maintained by the AI director. */
export interface DeckSpecExt {
	topic: string;
	themeId: string;
	width?: number;
	height?: number;
	/** Full-timeline background SVG clip id (for theme/gradient edits). */
	backgroundClipId?: string;
	tracks?: DeckTracks;
	slides: DeckSlideSpec[];
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Serialize extensions to a JSON string for the merge field. */
/**
 * Every bucket, and what "this bucket holds something" means for it.
 *
 * One list rather than one per function: serializing and the has-anything check
 * used to carry separate literal lists, so a bucket missing from either was
 * dropped on save with nothing to show it had happened.
 */
const BUCKETS: {
	[K in Exclude<keyof OpenReelExtensions, "v">]: (
		value: NonNullable<OpenReelExtensions[K]>,
	) => boolean;
} = {
	clips: (v) => Object.keys(v).length > 0,
	textAnimations: (v) => Object.keys(v).length > 0,
	emphasisAnimations: (v) => Object.keys(v).length > 0,
	svgAnimations: (v) => Object.keys(v).length > 0,
	avatars: (v) => Object.keys(v).length > 0,
	talkingObjects: (v) => Object.keys(v).length > 0,
	deckSpec: (v) => (v.slides?.length ?? 0) > 0,
	masks: (v) => v.length > 0,
	particles: (v) => v.length > 0,
	speed: (v) => v.length > 0,
	backgroundRemoval: (v) => Object.keys(v).length > 0,
	adjustmentLayers: (v) => v.length > 0,
	nestedSequences: (v) => v.compounds.length > 0 || v.instances.length > 0,
	colorGrading: (v) => Object.keys(v).length > 0,
	lottieClips: (v) => v.length > 0,
	stickerClips: (v) => v.length > 0,
	pluginClips: (v) => v.length > 0,
	sceneClips: (v) => v.length > 0,
	object3dClips: (v) => v.length > 0,
	engineTracks: (v) => (v.rows?.length ?? 0) > 0,
	motionTracking: (v) => v.tracks.length > 0 || v.attachments.length > 0,
	photoProjects: (v) => v.length > 0,
	mediaItems: (v) => Object.keys(v).length > 0,
	aiScenes: (v) => Object.keys(v).length > 0,
	aiImages: (v) => Object.keys(v).length > 0,
	talkingPortraits: (v) => Object.keys(v).length > 0,
	voiceovers: (v) => Object.keys(v).length > 0,
	motion: (v) => Boolean(v.settings) || Object.keys(v.clips ?? {}).length > 0,
};

/** Whether `key` is a bucket this build understands. */
export function isKnownBucket(key: string): boolean {
	return key !== "v" && key in BUCKETS;
}

/**
 * Keys present on `ext` that this build knows nothing about — written by a newer
 * editor and carried through verbatim.
 */
export function unknownBuckets(ext: OpenReelExtensions): string[] {
	return Object.keys(ext).filter(
		(key) =>
			key !== "v" &&
			!(key in BUCKETS) &&
			(ext as unknown as Record<string, unknown>)[key] != null,
	);
}

/** The buckets of `ext` that hold data worth persisting. */
function populatedBuckets(
	ext: OpenReelExtensions,
): Array<Exclude<keyof OpenReelExtensions, "v">> {
	const keys = Object.keys(BUCKETS) as Array<
		Exclude<keyof OpenReelExtensions, "v">
	>;
	return keys.filter((key) => {
		const value = ext[key];
		if (value == null) return false;
		// The map is keyed by the same union, but TS can't correlate the key with
		// its own value type across an index like this.
		const isPopulated = BUCKETS[key] as (v: unknown) => boolean;
		return isPopulated(value);
	});
}

export function serializeExtensions(ext: OpenReelExtensions): string {
	const json = serializeWithoutGuards(ext);

	if (byteLength(json) > EXT_SOFT_LIMIT_BYTES) {
		const measured = measureExtensions(ext);
		console.warn(
			`[openreel-extensions] extension blob is ${formatBytes(measured.totalBytes)}, ` +
				`largest bucket ${describeBuckets(measured.byBucket, 3)}. ` +
				`Templates save through a ${formatBytes(TEMPLATE_BODY_LIMIT_BYTES)} request body.`,
		);
	}

	return json;
}

/** Thrown when the blob is large enough that the template save would 413. */
export class ExtensionsTooLargeError extends Error {
	readonly totalBytes: number;
	readonly byBucket: BucketSize[];

	constructor(measured: ExtensionSizes) {
		super(
			`Saved editor data is ${formatBytes(measured.totalBytes)}, over the ` +
				`${formatBytes(EXT_HARD_LIMIT_BYTES)} a template save can carry. ` +
				`Largest: ${describeBuckets(measured.byBucket, 3)}.`,
		);
		this.name = "ExtensionsTooLargeError";
		this.totalBytes = measured.totalBytes;
		this.byBucket = measured.byBucket;
	}
}

export interface BucketSize {
	bucket: Exclude<keyof OpenReelExtensions, "v">;
	bytes: number;
}

export interface ExtensionSizes {
	totalBytes: number;
	/** Populated buckets, largest first. */
	byBucket: BucketSize[];
}

/**
 * Per-bucket serialized size, largest first.
 *
 * Which bucket is oversized is the only actionable part of "the save was too
 * big": a motion track is hundreds of keyframes and a LUT is ~144KB of base64,
 * so the fix differs entirely depending on the answer.
 */
export function measureExtensions(ext: OpenReelExtensions): ExtensionSizes {
	const byBucket = populatedBuckets(ext)
		.map((bucket) => ({
			bucket,
			bytes: byteLength(JSON.stringify(ext[bucket])),
		}))
		.sort((a, b) => b.bytes - a.bytes);

	return {
		totalBytes: byteLength(serializeWithoutGuards(ext)),
		byBucket,
	};
}

/**
 * Refuse a blob that would make the template save fail as a 413, naming the
 * bucket responsible. Losing the save with an opaque status is worse than
 * refusing it with something the user can act on.
 */
export function assertExtensionsWithinBudget(ext: OpenReelExtensions): void {
	const totalBytes = byteLength(serializeWithoutGuards(ext));
	if (totalBytes <= EXT_HARD_LIMIT_BYTES) return;
	throw new ExtensionsTooLargeError(measureExtensions(ext));
}

/**
 * Serializes exactly as {@link serializeExtensions} does, minus the warning.
 *
 * Empty buckets are stripped — this blob rides in a template save with a 4.5MB
 * body limit — and anything a newer build wrote is carried through untouched, so
 * opening a project in an older editor and saving does not erase features that
 * editor has never heard of.
 */
function serializeWithoutGuards(ext: OpenReelExtensions): string {
	const cleaned: Record<string, unknown> = { v: ext.v ?? EXT_SCHEMA_VERSION };
	for (const key of populatedBuckets(ext)) {
		cleaned[key] = ext[key];
	}
	for (const key of unknownBuckets(ext)) {
		cleaned[key] = (ext as unknown as Record<string, unknown>)[key];
	}
	return JSON.stringify(cleaned);
}

function byteLength(json: string): number {
	return new TextEncoder().encode(json).length;
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function describeBuckets(sizes: BucketSize[], count: number): string {
	if (sizes.length === 0) return "nothing";
	return sizes
		.slice(0, count)
		.map((s) => `${s.bucket} ${formatBytes(s.bytes)}`)
		.join(", ");
}

/** Parse extensions from a merge field value. Returns null on failure. */
export function parseExtensions(raw: string): OpenReelExtensions | null {
	if (!raw || raw === "{}") return null;
	let obj: unknown;
	try {
		obj = JSON.parse(raw);
	} catch {
		// Corrupted JSON — ignore
		return null;
	}
	if (typeof obj !== "object" || obj === null) return null;

	const version = (obj as { v?: unknown }).v;
	if (typeof version === "number" && version > EXT_SCHEMA_VERSION) {
		// A newer editor wrote this. Buckets are independent and additive, so
		// reading the ones we understand is right; silently restamping it as our
		// version is not, because writing it back would drop the rest.
		console.warn(
			`[openreel-extensions] blob is schema v${version}, this build understands v${EXT_SCHEMA_VERSION}; ` +
				"unknown data is preserved as-is and unknown buckets are ignored.",
		);
	}

	// Absent version means the blob predates the field; it was v1 by definition.
	return {
		...(obj as Omit<OpenReelExtensions, "v">),
		v: typeof version === "number" ? version : EXT_SCHEMA_VERSION,
	};
}

/** Check if a ClipExtensions object has any meaningful values. */
export function hasExtensions(ext: ClipExtensions): boolean {
	return Object.entries(ext).some(
		([, v]) => v !== undefined && v !== null && v !== 0 && v !== "",
	);
}

/**
 * Check if an OpenReelExtensions object carries any persistable data.
 *
 * A bucket from a newer build counts: it is data, and dropping the write would
 * mean an older editor's save silently discards it.
 */
export function hasAnyExtensions(ext: OpenReelExtensions): boolean {
	return populatedBuckets(ext).length > 0 || unknownBuckets(ext).length > 0;
}
