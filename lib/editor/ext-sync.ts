/**
 * openreel-ext-sync.ts — Shared helper to collect OpenReel-only extension
 * properties from the live engines into an {@link OpenReelExtensions} blob and
 * to write that blob into a project's ShotStack `merge` array.
 *
 * This is the single source of truth used by BOTH:
 *   - the editor host save path (interactive Save), and
 *   - the pipeline save path (`saveProjectAsTemplate`),
 * so text/SVG animations, stroke/shadow, emphasis, etc. persist identically and
 * survive editor reload + headless regeneration.
 *
 * Structural (duck-typed) interfaces are used intentionally so this module does
 * not hard-depend on the engine package types and can run in any context.
 * (styled-runs is a pure module: no engine state, safe anywhere.)
 */

import { runsForText, type StyledRuns } from "@actioneditor/core/text/styled-runs";
import {
	type AdjustmentLayerExt,
	type AiImageExt,
	type AiSceneExt,
	assertExtensionsWithinBudget,
	type BackgroundRemovalExt,
	type ClipExtensions,
	type ClipSpeedExt,
	type ColorGradingExt,
	type EngineClipExt,
	EXT_SCHEMA_VERSION,
	hasAnyExtensions,
	hasExtensions,
	type MaskExt,
	type MediaItemExt,
	type MotionClipExt,
	type MotionExt,
	type MotionTrackingExt,
	type NestedSequencesExt,
	OPENREEL_EXT_MERGE_KEY,
	type OpenReelExtensions,
	type ParticleEffectExt,
	type PhotoProjectExt,
	parseExtensions,
	serializeExtensions,
	type SourceLineageExt,
	type TalkingPortraitExt,
	unknownBuckets,
} from "./extensions";
import { engineRowsForSave, withModelSources } from "./engine-clips-reopen";
import { isLottieUrlThatLasts } from "../media/lottie-source";

// ─── Structural engine/clip shapes (subset of the real engine types) ──────────

interface TextStyleLike {
	strokeColor?: string;
	strokeWidth?: number;
	shadowColor?: string;
	shadowBlur?: number;
	shadowOffsetX?: number;
	shadowOffsetY?: number;
	textDecoration?: string;
	letterSpacing?: number;
	paragraphSpacing?: number;
	breakWords?: boolean;
	hangBullets?: boolean;
	bulletTab?: number;
}

interface TransformLike {
	borderRadius?: number;
	rotate3d?: { x: number; y: number; z: number };
	perspective?: number;
	crop?: { x: number; y: number; width: number; height: number };
}

interface AnimationLike {
	preset: string;
	inDuration: number;
	outDuration: number;
	stagger?: number;
	unit?: string;
	// Structural: the real TextAnimationParams has no index signature, so accept
	// it as `unknown` here and normalize to a record when copying.
	params?: unknown;
}

interface EmphasisLike {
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

interface GraphicAnimationLike {
	type: string;
	duration: number;
	easing: string;
}

interface TextClipLike {
	id: string;
	text?: string;
	styledRuns?: StyledRuns;
	style: TextStyleLike;
	transform: TransformLike;
	blendMode?: string;
	blendOpacity?: number;
	animation?: AnimationLike;
	emphasisAnimation?: EmphasisLike;
}

interface GraphicClipLike {
	id: string;
	transform: TransformLike;
	blendMode?: string;
	blendOpacity?: number;
	emphasisAnimation?: EmphasisLike;
	entryAnimation?: GraphicAnimationLike;
	exitAnimation?: GraphicAnimationLike;
	hand?: { enabled: boolean; style: string };
	/** An SVG's. */
	colorStyle?: { colorMode: string; tintColor?: string; tintOpacity?: number };
	preserveAspectRatio?: string;
	/** A shape's. */
	style?: { stroke?: { dashArray?: readonly number[]; even?: boolean } };
}

interface TimelineClipLike {
	id: string;
	transform?: Record<string, unknown>;
}

export interface TitleEngineLike {
	getAllTextClips(): TextClipLike[];
}

export interface GraphicsEngineLike {
	getAllShapeClips(): GraphicClipLike[];
	getAllSVGClips(): GraphicClipLike[];
	getAllStickerClips(): GraphicClipLike[];
	/** Optional so an older/partial engine stand-in still satisfies this. */
	getAllLottieClips?(): EngineClipExt[];
	/** Clips drawn by a clip kind. Optional for the same reason. */
	getAllPluginClips?(): EngineClipExt[];
}

export interface SceneEngineLike {
	getAllSceneClips(): EngineClipExt[];
	getAllObjectClips(): EngineClipExt[];
}

export interface MaskEngineLike {
	getAllMasks(): MaskExt[];
}

export interface ParticleEngineLike {
	getAllEffects(): ParticleEffectExt[];
}

export interface SpeedEngineLike {
	getAllSpeedData(): ClipSpeedExt[];
}

export interface BackgroundRemovalEngineLike {
	getAllSettings(): Record<string, BackgroundRemovalExt>;
}

export interface AdjustmentLayerEngineLike {
	getAllLayers(): AdjustmentLayerExt[];
}

/**
 * Colour grading has no engine object of its own — the settings live in a core
 * module-level store, so the accessor is a plain function.
 */
export interface ColorGradingSourceLike {
	getAllColorGrading(): Record<string, ColorGradingExt>;
}

export interface NestedSequenceEngineLike {
	serializeState(): NestedSequencesExt;
}

export interface MotionTrackingEngineLike {
	serializeState(): MotionTrackingExt;
}

export interface PhotoEngineLike {
	serializeState(): PhotoProjectExt[];
}

export interface ProjectLike {
	timeline?: {
		tracks?: Array<{
			id?: string;
			type?: string;
			name?: string;
			muted?: boolean;
			hidden?: boolean;
			locked?: boolean;
			clips?: TimelineClipLike[];
		}>;
	};
	mediaLibrary?: {
		items?: Array<{
			id: string;
			originalUrl?: string;
			alphaPacking?: "vertical-matte";
			sourceLineage?: SourceLineageExt;
		}>;
	};
	masks?: MaskExt[];
	particles?: ParticleEffectExt[];
	speed?: ClipSpeedExt[];
	backgroundRemoval?: Record<string, BackgroundRemovalExt>;
	adjustmentLayers?: AdjustmentLayerExt[];
	nestedSequences?: NestedSequencesExt;
	colorGrading?: Record<string, ColorGradingExt>;
	motionTracking?: MotionTrackingExt;
	photoProjects?: PhotoProjectExt[];
	lottieClips?: EngineClipExt[];
	stickerClips?: EngineClipExt[];
	pluginClips?: EngineClipExt[];
	sceneClips?: EngineClipExt[];
	object3dClips?: EngineClipExt[];
	/** Motion graphics specs and settings; data on the project, no engine. */
	motion?: MotionExt;
	_shotstack?: {
		merge?: Array<{ find: string; replace: string }>;
		[k: string]: unknown;
	};
}

export interface BuildExtensionsOptions {
	titleEngine?: TitleEngineLike | null;
	graphicsEngine?: GraphicsEngineLike | null;
	sceneEngine?: SceneEngineLike | null;
	maskEngine?: MaskEngineLike | null;
	particleEngine?: ParticleEngineLike | null;
	speedEngine?: SpeedEngineLike | null;
	backgroundRemovalEngine?: BackgroundRemovalEngineLike | null;
	adjustmentLayerEngine?: AdjustmentLayerEngineLike | null;
	nestedSequenceEngine?: NestedSequenceEngineLike | null;
	motionTrackingEngine?: MotionTrackingEngineLike | null;
	photoEngine?: PhotoEngineLike | null;
	colorGradingSource?: ColorGradingSourceLike | null;
	project?: ProjectLike | null;
	/**
	 * Previously-persisted extensions whose non-engine-derived blocks (avatars,
	 * talkingObjects, SVG hand metadata) must be carried forward so a save that
	 * rebuilds from the live engines doesn't clobber them.
	 */
	existing?: OpenReelExtensions | null;
}

/** Read + parse the `__OPENREEL_EXT__` merge blob from a project (or null). */
export function readExtensionsFromProject(
	project: ProjectLike | null | undefined,
): OpenReelExtensions | null {
	try {
		const entry = project?._shotstack?.merge?.find(
			(m) => m && m.find === OPENREEL_EXT_MERGE_KEY,
		);
		if (!entry?.replace) return null;
		return parseExtensions(entry.replace);
	} catch {
		return null;
	}
}

// ─── Collectors ───────────────────────────────────────────────────────────────

function collectTextExt(tc: TextClipLike): ClipExtensions {
	const ext: ClipExtensions = {};
	if (tc.style.strokeColor) ext.strokeColor = tc.style.strokeColor;
	if (tc.style.strokeWidth) ext.strokeWidth = tc.style.strokeWidth;
	if (tc.style.shadowColor) ext.shadowColor = tc.style.shadowColor;
	if (tc.style.shadowBlur) ext.shadowBlur = tc.style.shadowBlur;
	if (tc.style.shadowOffsetX) ext.shadowOffsetX = tc.style.shadowOffsetX;
	if (tc.style.shadowOffsetY) ext.shadowOffsetY = tc.style.shadowOffsetY;
	if (tc.style.textDecoration && tc.style.textDecoration !== "none")
		ext.textDecoration = tc.style.textDecoration;
	if (tc.style.letterSpacing) ext.letterSpacing = tc.style.letterSpacing;
	if (tc.style.paragraphSpacing) ext.paragraphSpacing = tc.style.paragraphSpacing;
	if (tc.style.breakWords) ext.breakWords = true;
	if (tc.style.hangBullets) ext.hangBullets = true;
	if (tc.style.bulletTab) ext.bulletTab = tc.style.bulletTab;
	// Saved against the text as it is now, so a reload need not move them.
	if (tc.styledRuns && typeof tc.text === "string") {
		const runs = runsForText(tc.styledRuns, tc.text);
		if (runs.length) ext.styledRuns = { text: tc.text, runs: runs.map((r) => ({ ...r })) };
	}
	if (tc.transform.borderRadius) ext.borderRadius = tc.transform.borderRadius;
	if (tc.blendMode) ext.blendMode = tc.blendMode;
	if (tc.blendOpacity != null && tc.blendOpacity !== 1)
		ext.blendOpacity = tc.blendOpacity;
	if (tc.transform.rotate3d) ext.rotate3d = tc.transform.rotate3d;
	if (tc.transform.perspective) ext.perspective = tc.transform.perspective;
	if (tc.transform.crop) ext.crop = tc.transform.crop;
	return ext;
}

type ClipFill = Pick<ClipExtensions, "cropFillMode" | "backgroundFill" | "backgroundFillColor">;

/** What a media clip has behind it: read from its transform to be saved, and from the blob to be put back. */
export function fillOf({ cropFillMode, backgroundFill, backgroundFillColor }: ClipFill): ClipFill {
	return {
		...(cropFillMode ? { cropFillMode } : {}),
		...(backgroundFill ? { backgroundFill } : {}),
		...(backgroundFillColor ? { backgroundFillColor } : {}),
	};
}

function collectGraphicExt(gc: GraphicClipLike): ClipExtensions {
	const ext: ClipExtensions = {};
	if (gc.transform.borderRadius) ext.borderRadius = gc.transform.borderRadius;
	if (gc.blendMode) ext.blendMode = gc.blendMode;
	if (gc.blendOpacity != null && gc.blendOpacity !== 1)
		ext.blendOpacity = gc.blendOpacity;
	if (gc.transform.rotate3d) ext.rotate3d = gc.transform.rotate3d;
	if (gc.transform.perspective) ext.perspective = gc.transform.perspective;
	if (gc.transform.crop) ext.crop = gc.transform.crop;
	// An SVG's tint and fit, and a shape's dashes and even outline: none of them
	// has a ShotStack field, so without these a save dropped them. Only what
	// differs from what a load gives (no tint, white at full strength; centred
	// fit; a solid line, stretched with its shape).
	const cs = gc.colorStyle;
	if (cs && (cs.colorMode !== "none" || (cs.tintColor ?? "#ffffff") !== "#ffffff" || (cs.tintOpacity ?? 1) !== 1)) {
		ext.colorStyle = { ...cs };
	}
	if (gc.preserveAspectRatio && gc.preserveAspectRatio !== "xMidYMid") {
		ext.preserveAspectRatio = gc.preserveAspectRatio;
	}
	const dashes = gc.style?.stroke?.dashArray;
	if (Array.isArray(dashes) && dashes.length > 0) ext.dashArray = [...dashes];
	if (gc.style?.stroke?.even) ext.evenStroke = true;
	return ext;
}

/**
 * Drop a Lottie's inline animation document when the clip's URL fetches it
 * again on open, so the extension blob does not carry an animation stored
 * elsewhere. Otherwise the document is the only copy and is kept whole: a
 * pasted-in or imported animation, one at a URL that dies with the tab, and one
 * named by a media id. No media library item holds a Lottie (lib/media/lottie-source.ts),
 * so after an open the id names nothing: since 117085168 (2026-09-13) a clip
 * with a media id was saved without its document and opened drawing nothing.
 */
function withoutRedundantLottieJson(clip: EngineClipExt): EngineClipExt {
	// `EngineClipExt` names only the identity fields; the payload rides along
	// untyped, so reading it needs a widening here rather than in the schema.
	const loose = clip as EngineClipExt & {
		animationJson?: unknown;
		url?: string;
	};
	if (!loose.animationJson) return clip;
	if (!isLottieUrlThatLasts(loose.url)) return clip;
	const { animationJson: _dropped, ...rest } = loose;
	return rest;
}

/**
 * Read a bucket from its live engine, falling back to a copy already packed on
 * the project. `null` means neither source was available, which callers treat
 * as "carry the previous save forward" rather than "clear".
 */
function resolveBucket<E, T>(
	engine: E | null | undefined,
	read: (engine: E) => T,
	fallback: T | undefined,
): T | null {
	if (engine) {
		try {
			const value = read(engine);
			if (value != null) return value;
		} catch {
			/* engine not ready — fall through to the project copy */
		}
	}
	return fallback ?? null;
}

/**
 * True when a bucket holds something worth persisting. Arrays go by length,
 * records by key count, and the nested-sequence pair by either half.
 */
/** Drop motion entries whose clip is gone from the timeline and every engine. */
function pruneMotionClips(
	clips: Record<string, MotionClipExt>,
	opts: BuildExtensionsOptions,
): Record<string, MotionClipExt> {
	const live = new Set<string>();
	for (const track of opts.project?.timeline?.tracks ?? [])
		for (const clip of track.clips ?? []) live.add(clip.id);
	const collect = (list: unknown) => {
		if (!Array.isArray(list)) return;
		for (const c of list) {
			const id = (c as { id?: unknown })?.id;
			if (typeof id === "string") live.add(id);
		}
	};
	try {
		collect(opts.titleEngine?.getAllTextClips?.());
		collect(opts.graphicsEngine?.getAllShapeClips?.());
		collect(opts.graphicsEngine?.getAllSVGClips?.());
		collect(opts.graphicsEngine?.getAllStickerClips?.());
		collect(opts.graphicsEngine?.getAllLottieClips?.());
		collect(opts.graphicsEngine?.getAllPluginClips?.());
	} catch {
		// An engine that throws is not a reason to drop every spec.
		return clips;
	}
	// No engines at all (a server-side rebuild): keep everything.
	if (!opts.titleEngine && !opts.graphicsEngine) return clips;
	const out: Record<string, MotionClipExt> = {};
	for (const [id, entry] of Object.entries(clips)) if (live.has(id)) out[id] = entry;
	return out;
}

function isNonEmpty(value: unknown): boolean {
	if (value == null) return false;
	if (Array.isArray(value)) return value.length > 0;
	if (typeof value === "object") {
		const obj = value as Record<string, unknown>;
		if (Array.isArray(obj.compounds) && Array.isArray(obj.instances)) {
			return obj.compounds.length > 0 || obj.instances.length > 0;
		}
		// Motion tracking: an engine with nothing tracked still serialises both
		// keys, so key count would call an empty state non-empty.
		if (Array.isArray(obj.tracks) && Array.isArray(obj.attachments)) {
			return obj.tracks.length > 0 || obj.attachments.length > 0;
		}
		return Object.keys(obj).length > 0;
	}
	return false;
}

/**
 * Every clip id on the project's tracks, or `null` when the caller passed no
 * project at all — which is not the same as a project with no clips and must
 * not be read as "everything was deleted".
 */
function projectClipIds(
	project: ProjectLike | null | undefined,
): Set<string> | null {
	const tracks = project?.timeline?.tracks;
	if (!tracks) return null;
	const ids = new Set<string>();
	for (const track of tracks) {
		for (const clip of track.clips ?? []) ids.add(clip.id);
	}
	return ids;
}

/**
 * Drop hops whose clip was deleted from the timeline, and scenes left with no
 * hops. Deleting a clip is how a user removes a hop, so a recipe that kept it
 * would resurrect the segment on the next reload.
 */
function pruneAiScenes(
	scenes: Record<string, AiSceneExt>,
	project: ProjectLike | null | undefined,
): Record<string, AiSceneExt> {
	const live = projectClipIds(project);
	if (!live) return { ...scenes };
	const out: Record<string, AiSceneExt> = {};
	for (const [id, scene] of Object.entries(scenes)) {
		const clipIds = scene.clipIds.filter((clipId) => live.has(clipId));
		if (clipIds.length === 0) continue;
		out[id] = {
			...scene,
			clipIds,
			segments: scene.segments.filter((seg) => live.has(seg.clipId)),
		};
	}
	return out;
}

/** Same idea as {@link pruneAiScenes}: an image recipe outlives nothing. */
function pruneAiImages(
	images: Record<string, AiImageExt>,
	project: ProjectLike | null | undefined,
): Record<string, AiImageExt> {
	const live = projectClipIds(project);
	if (!live) return { ...images };
	return Object.fromEntries(
		Object.entries(images).filter(([clipId]) => live.has(clipId)),
	);
}

/** Same idea again, for talking-portrait recipes. */
function pruneTalkingPortraits(
	portraits: Record<string, TalkingPortraitExt>,
	project: ProjectLike | null | undefined,
): Record<string, TalkingPortraitExt> {
	const live = projectClipIds(project);
	if (!live) return { ...portraits };
	return Object.fromEntries(
		Object.entries(portraits).filter(([clipId]) => live.has(clipId)),
	);
}

/** Entries keyed by clip id whose clip is still on the timeline (all of them without a project). */
function pruneByClip<T>(byClip: Record<string, T>, project: ProjectLike | null | undefined): Record<string, T> {
	const live = projectClipIds(project);
	if (!live) return { ...byClip };
	return Object.fromEntries(Object.entries(byClip).filter(([clipId]) => live.has(clipId)));
}

/**
 * Collect all OpenReel-only extension data from the live engines + project.
 * Returns a possibly-empty {@link OpenReelExtensions}; callers should use
 * {@link hasAnyExtensions} before persisting if they want to no-op on empty.
 */
export function buildExtensionsFromEngines(
	opts: BuildExtensionsOptions,
): OpenReelExtensions {
	const extensions: OpenReelExtensions = {
		v: EXT_SCHEMA_VERSION,
		clips: {},
		textAnimations: {},
		emphasisAnimations: {},
		svgAnimations: {},
	};

	// A blob written by a newer build carries buckets this one has no engine for.
	// Rebuilding from the engines alone would drop them, so an older editor opening
	// the project and saving would erase features it cannot even see.
	if (opts.existing) {
		extensions.v = opts.existing.v ?? EXT_SCHEMA_VERSION;
		const writable = extensions as unknown as Record<string, unknown>;
		const source = opts.existing as unknown as Record<string, unknown>;
		for (const key of unknownBuckets(opts.existing)) {
			writable[key] = source[key];
		}
	}

	// ── Title (text) clips ──
	if (opts.titleEngine) {
		let textClips: TextClipLike[] = [];
		try {
			textClips = opts.titleEngine.getAllTextClips() ?? [];
		} catch {
			textClips = [];
		}
		for (const tc of textClips) {
			const ext = collectTextExt(tc);
			if (hasExtensions(ext)) extensions.clips![tc.id] = ext;

			if (tc.animation && tc.animation.preset !== "none") {
				extensions.textAnimations![tc.id] = {
					preset: tc.animation.preset,
					inDuration: tc.animation.inDuration,
					outDuration: tc.animation.outDuration,
					stagger: tc.animation.stagger,
					unit: tc.animation.unit,
					params: {
						...((tc.animation.params ?? {}) as Record<string, unknown>),
					},
				};
			}

			if (tc.emphasisAnimation && tc.emphasisAnimation.type !== "none") {
				extensions.emphasisAnimations![tc.id] = { ...tc.emphasisAnimation };
			}
		}
	}

	// ── Timeline clips (video/image) ──
	const tracks = opts.project?.timeline?.tracks ?? [];
	for (const track of tracks) {
		for (const clip of track.clips ?? []) {
			const ext: ClipExtensions = {};
			const t = (clip.transform ?? {}) as Record<string, unknown>;
			if (t.borderRadius) ext.borderRadius = t.borderRadius as number;
			if (t.rotate3d)
				ext.rotate3d = t.rotate3d as { x: number; y: number; z: number };
			if (t.perspective) ext.perspective = t.perspective as number;
			if (t.crop)
				ext.crop = t.crop as {
					x: number;
					y: number;
					width: number;
					height: number;
				};
			Object.assign(ext, fillOf(t as ClipFill));
			if (hasExtensions(ext)) extensions.clips![clip.id] = ext;
		}
	}

	// ── Media flags a template's asset.src cannot carry ──
	// A presenter overlay's transparency lives in its pixels, and a decoder that
	// does not know that draws the matte as picture. The URL says nothing about it,
	// so the flag has to be saved here or it is gone on reload.
	// `sourceLineage` rides here for the same reason: a prepared 4K child is
	// just another `asset.src`, and losing the link back to the hour-long parent
	// means re-upscaling it every session and never finding its transcript.
	// `src` and `parentUrl` are what reload matches on, because the template
	// gives every asset a new id.
	const libraryItems = opts.project?.mediaLibrary?.items ?? [];
	for (const media of libraryItems) {
		if (media.alphaPacking || media.sourceLineage) {
			const parentUrl = media.sourceLineage
				? libraryItems.find((m) => m.id === media.sourceLineage?.parentMediaId)
						?.originalUrl
				: undefined;
			extensions.mediaItems ??= {};
			extensions.mediaItems[media.id] = {
				...(media.alphaPacking ? { alphaPacking: media.alphaPacking } : {}),
				...(media.originalUrl ? { src: media.originalUrl } : {}),
				...(media.sourceLineage
					? {
							sourceLineage: {
								...media.sourceLineage,
								...(parentUrl ? { parentUrl } : {}),
							},
						}
					: {}),
			};
		}
	}

	// ── Graphics clips (shapes, SVGs, stickers) ──
	if (opts.graphicsEngine) {
		let shapes: GraphicClipLike[] = [];
		let svgs: GraphicClipLike[] = [];
		let stickers: GraphicClipLike[] = [];
		try {
			shapes = opts.graphicsEngine.getAllShapeClips() ?? [];
			svgs = opts.graphicsEngine.getAllSVGClips() ?? [];
			stickers = opts.graphicsEngine.getAllStickerClips() ?? [];
		} catch {
			/* engine not ready — leave empty */
		}
		for (const gc of [...shapes, ...svgs, ...stickers]) {
			const ext = collectGraphicExt(gc);
			if (hasExtensions(ext)) extensions.clips![gc.id] = ext;
			if (gc.emphasisAnimation && gc.emphasisAnimation.type !== "none") {
				extensions.emphasisAnimations![gc.id] = { ...gc.emphasisAnimation };
			}
		}
		// SVG entry/exit animations (e.g. the whiteboard `draw` reveal)
		for (const sv of svgs) {
			const entry =
				sv.entryAnimation && sv.entryAnimation.type !== "none"
					? { ...sv.entryAnimation }
					: undefined;
			const exit =
				sv.exitAnimation && sv.exitAnimation.type !== "none"
					? { ...sv.exitAnimation }
					: undefined;
			const hand = sv.hand
				? { enabled: !!sv.hand.enabled, style: sv.hand.style }
				: undefined;
			if (entry || exit || hand) {
				extensions.svgAnimations![sv.id] = {
					...(entry ? { entryAnimation: entry } : {}),
					...(exit ? { exitAnimation: exit } : {}),
					...(hand ? { hand } : {}),
				};
			}
		}
	}

	// ── Engine-owned state with no ShotStack primitive ──
	//
	// Each of these lives in a runtime singleton. The rule for all of them:
	// prefer the live engine, fall back to a project that already has the data
	// packed (pipeline saves pass the raw store project), and treat "no source
	// at all" as distinct from "a source that reports nothing" — the first
	// carries the previous save forward, the second is a genuine clear.
	const engineBuckets = [
		resolveBucket(opts.maskEngine, (e) => e.getAllMasks(), opts.project?.masks),
		resolveBucket(
			opts.particleEngine,
			(e) => e.getAllEffects(),
			opts.project?.particles,
		),
		resolveBucket(
			opts.speedEngine,
			(e) => e.getAllSpeedData(),
			opts.project?.speed,
		),
		resolveBucket(
			opts.backgroundRemovalEngine,
			(e) => e.getAllSettings(),
			opts.project?.backgroundRemoval,
		),
		resolveBucket(
			opts.adjustmentLayerEngine,
			(e) => e.getAllLayers(),
			opts.project?.adjustmentLayers,
		),
		resolveBucket(
			opts.nestedSequenceEngine,
			(e) => e.serializeState(),
			opts.project?.nestedSequences,
		),
		resolveBucket(
			opts.colorGradingSource,
			(e) => e.getAllColorGrading(),
			opts.project?.colorGrading,
		),
		resolveBucket(
			opts.motionTrackingEngine,
			(e) => e.serializeState(),
			opts.project?.motionTracking,
		),
		resolveBucket(
			opts.photoEngine,
			(e) => e.serializeState(),
			opts.project?.photoProjects,
		),
		// A Lottie document can be large, so it is only carried whole when it is
		// the only copy: one at a lasting `url` is refetched from it on load, and
		// re-embedding it here would spend the extension budget on bytes already
		// stored elsewhere (withoutRedundantLottieJson).
		resolveBucket(
			opts.graphicsEngine,
			(e) => (e.getAllLottieClips?.() ?? []).map(withoutRedundantLottieJson),
			opts.project?.lottieClips,
		),
		resolveBucket(
			opts.graphicsEngine,
			(e) => e.getAllStickerClips() as unknown as EngineClipExt[],
			opts.project?.stickerClips,
		),
		// The envelope and the kind's data as they are: a clip whose kind this
		// build does not have is written back byte for byte.
		resolveBucket(
			opts.graphicsEngine,
			(e) => e.getAllPluginClips?.() ?? [],
			opts.project?.pluginClips,
		),
		resolveBucket(
			opts.sceneEngine,
			(e) => e.getAllSceneClips(),
			opts.project?.sceneClips,
		),
		resolveBucket(
			opts.sceneEngine,
			(e) => e.getAllObjectClips(),
			opts.project?.object3dClips,
		),
	] as const;

	const [
		masks,
		particles,
		speed,
		backgroundRemoval,
		adjustmentLayers,
		nested,
		colorGrading,
		motionTracking,
		photoProjects,
		lottieClips,
		stickerClips,
		pluginClips,
		sceneClips,
		object3dClips,
	] = engineBuckets;

	if (isNonEmpty(masks)) extensions.masks = masks as MaskExt[];
	if (isNonEmpty(particles))
		extensions.particles = particles as ParticleEffectExt[];
	if (isNonEmpty(speed)) extensions.speed = speed as ClipSpeedExt[];
	if (isNonEmpty(backgroundRemoval))
		extensions.backgroundRemoval = backgroundRemoval as Record<
			string,
			BackgroundRemovalExt
		>;
	if (isNonEmpty(adjustmentLayers))
		extensions.adjustmentLayers = adjustmentLayers as AdjustmentLayerExt[];
	if (isNonEmpty(nested))
		extensions.nestedSequences = nested as NestedSequencesExt;
	if (isNonEmpty(lottieClips))
		extensions.lottieClips = lottieClips as EngineClipExt[];
	if (isNonEmpty(stickerClips))
		extensions.stickerClips = stickerClips as EngineClipExt[];
	if (isNonEmpty(pluginClips))
		extensions.pluginClips = pluginClips as EngineClipExt[];
	if (isNonEmpty(sceneClips))
		extensions.sceneClips = sceneClips as EngineClipExt[];
	// An object drawn from a library model file names the item by id, and no
	// asset names that item: the file's address goes with the object, or an
	// open has no model to give it (lib/editor/engine-clips-reopen.ts).
	if (isNonEmpty(object3dClips))
		extensions.object3dClips = withModelSources(
			object3dClips as EngineClipExt[],
			opts.project?.mediaLibrary?.items,
		);
	if (isNonEmpty(colorGrading))
		extensions.colorGrading = colorGrading as Record<string, ColorGradingExt>;
	if (isNonEmpty(motionTracking))
		extensions.motionTracking = motionTracking as MotionTrackingExt;
	if (isNonEmpty(photoProjects))
		extensions.photoProjects = photoProjects as PhotoProjectExt[];

	// ── Motion graphics ──
	// Specs and the project Look ride on `project.motion`; prune clips that are
	// no longer on the timeline or in an engine so a deleted graphic does not
	// keep its spec around forever.
	if (opts.project?.motion) {
		const m = opts.project.motion;
		const clips = pruneMotionClips(m.clips ?? {}, opts);
		if (m.settings || Object.keys(clips).length > 0)
			extensions.motion = { ...(m.settings ? { settings: m.settings } : {}), clips };
	}

	// Carry forward non-engine-derived blocks (avatars / talking objects) plus
	// any hand metadata previously stored alongside an SVG animation.
	const existing = opts.existing;
	if (existing) {
		// Only when this save had no source at all — an engine that legitimately
		// reports nothing must be able to clear what was there.
		if (masks === null && isNonEmpty(existing.masks))
			extensions.masks = existing.masks;
		if (particles === null && isNonEmpty(existing.particles))
			extensions.particles = existing.particles;
		if (speed === null && isNonEmpty(existing.speed))
			extensions.speed = existing.speed;
		if (backgroundRemoval === null && isNonEmpty(existing.backgroundRemoval))
			extensions.backgroundRemoval = existing.backgroundRemoval;
		if (adjustmentLayers === null && isNonEmpty(existing.adjustmentLayers))
			extensions.adjustmentLayers = existing.adjustmentLayers;
		if (nested === null && isNonEmpty(existing.nestedSequences))
			extensions.nestedSequences = existing.nestedSequences;
		if (colorGrading === null && isNonEmpty(existing.colorGrading))
			extensions.colorGrading = existing.colorGrading;
		if (motionTracking === null && isNonEmpty(existing.motionTracking))
			extensions.motionTracking = existing.motionTracking;
		if (photoProjects === null && isNonEmpty(existing.photoProjects))
			extensions.photoProjects = existing.photoProjects;
		if (lottieClips === null && isNonEmpty(existing.lottieClips))
			extensions.lottieClips = existing.lottieClips;
		if (stickerClips === null && isNonEmpty(existing.stickerClips))
			extensions.stickerClips = existing.stickerClips;
		if (pluginClips === null && isNonEmpty(existing.pluginClips))
			extensions.pluginClips = existing.pluginClips;
		if (sceneClips === null && isNonEmpty(existing.sceneClips))
			extensions.sceneClips = existing.sceneClips;
		if (object3dClips === null && isNonEmpty(existing.object3dClips))
			extensions.object3dClips = existing.object3dClips;
		// Motion specs live on the project itself (no engine), so a project that
		// carries them wins; one that was never touched keeps what was saved.
		if (!opts.project?.motion && existing.motion && isNonEmpty(existing.motion.clips))
			extensions.motion = existing.motion;
		if (existing.avatars && Object.keys(existing.avatars).length > 0) {
			extensions.avatars = { ...existing.avatars };
		}
		if (
			existing.talkingObjects &&
			Object.keys(existing.talkingObjects).length > 0
		) {
			extensions.talkingObjects = { ...existing.talkingObjects };
		}
		// AI Scene / AI Image recipes have no engine — the inspector and the MCP
		// ops write them straight into the merge blob, so a save that rebuilds
		// from the engines has to carry them or every hop loses its prompt,
		// stills and narration while keeping the MP4 that can no longer be redone.
		if (existing.aiScenes && isNonEmpty(existing.aiScenes)) {
			extensions.aiScenes = pruneAiScenes(existing.aiScenes, opts.project);
		}
		if (existing.aiImages && isNonEmpty(existing.aiImages)) {
			extensions.aiImages = pruneAiImages(existing.aiImages, opts.project);
		}
		if (existing.talkingPortraits && isNonEmpty(existing.talkingPortraits)) {
			extensions.talkingPortraits = pruneTalkingPortraits(
				existing.talkingPortraits,
				opts.project,
			);
		}
		// A voiceover's script, voice and translation have no engine either: a
		// save without them left the spoken clip with nothing to edit or redo
		// ("Turn into AI voiceover" on a clip that was one).
		if (existing.voiceovers && isNonEmpty(existing.voiceovers)) {
			const voiceovers = pruneByClip(existing.voiceovers, opts.project);
			if (isNonEmpty(voiceovers)) extensions.voiceovers = voiceovers;
		}
		if (existing.deckSpec && existing.deckSpec.slides?.length > 0) {
			extensions.deckSpec = existing.deckSpec;
		}
		// Carried forward whenever the project in hand no longer has the media row —
		// a save from a session that never loaded the blobs must not drop the flag
		// that makes the presenter decode correctly.
		if (isNonEmpty(existing.mediaItems)) {
			extensions.mediaItems = {
				...existing.mediaItems,
				...(extensions.mediaItems ?? {}),
			};
		}
		if (existing.svgAnimations) {
			for (const [id, prev] of Object.entries(existing.svgAnimations)) {
				if (prev?.hand && extensions.svgAnimations![id]?.hand === undefined) {
					extensions.svgAnimations![id] = {
						...(extensions.svgAnimations![id] ?? {}),
						hand: prev.hand,
					};
				}
			}
		}
	}

	// The rows the Lottie, sticker and 3D clips above sit on: the edit writes a
	// track only for a ShotStack clip, so without them an open had no row to
	// put these clips back on (lib/editor/engine-clips-reopen.ts).
	const engineTracks = engineRowsForSave(opts.project?.timeline?.tracks, extensions, existing?.engineTracks);
	if (engineTracks) extensions.engineTracks = engineTracks;

	return extensions;
}

type FlaggedMediaItem = {
	id: string;
	name?: string;
	type?: string;
	originalUrl?: string;
	alphaPacking?: "vertical-matte";
	sourceLineage?: SourceLineageExt;
	metadata?: {
		width: number;
		height: number;
		duration?: number;
		frameRate?: number;
		codec?: string;
		sampleRate?: number;
		channels?: number;
		fileSize?: number;
	};
	blob?: Blob | null;
	fileHandle?: null;
	isPlaceholder?: boolean;
};

/**
 * Put saved media flags back onto a freshly loaded library.
 *
 * Load mints a new id per URL, so a flag stored under last session's id misses.
 * `MediaItemExt.src` is the match. A prepared child's `parentUrl` is re-imported
 * when no clip still uses the long original — otherwise the child points at an
 * id that does not exist and the next open treats the footage as missing.
 */
export function applyPersistedMediaFlags<T extends FlaggedMediaItem>(
	items: T[],
	mediaFlags: Record<string, MediaItemExt> | undefined,
): Array<T & FlaggedMediaItem> {
	if (!mediaFlags || Object.keys(mediaFlags).length === 0) return items;

	const bySrc = new Map<string, MediaItemExt>();
	for (const flags of Object.values(mediaFlags)) {
		if (flags.src) bySrc.set(flags.src, flags);
	}

	const parentUrlById = new Map<string, string>();
	const mapped = items.map((item) => {
		const flags =
			mediaFlags[item.id] ??
			(item.originalUrl ? bySrc.get(item.originalUrl) : undefined);
		if (!flags?.alphaPacking && !flags?.sourceLineage) return item;

		const lineage = flags.sourceLineage;
		if (lineage?.parentUrl) parentUrlById.set(item.id, lineage.parentUrl);
		const { parentUrl: _parentUrl, ...lineageRest } = lineage ?? {};
		const upscaled = lineage?.upscaledTo;

		return {
			...item,
			...(flags.alphaPacking ? { alphaPacking: flags.alphaPacking } : {}),
			...(lineage
				? {
						sourceLineage: lineageRest,
					}
				: {}),
			...(upscaled && item.metadata
				? {
						metadata: {
							...item.metadata,
							width: upscaled.width,
							height: upscaled.height,
						},
					}
				: {}),
		};
	});

	const knownUrls = new Set(
		mapped.map((item) => item.originalUrl).filter((url): url is string => !!url),
	);
	const extras: T[] = [];
	for (const parentUrl of new Set(parentUrlById.values())) {
		if (knownUrls.has(parentUrl)) continue;
		const child = mapped.find(
			(item) => parentUrlById.get(item.id) === parentUrl,
		);
		if (!child) continue;
		const lineage = child.sourceLineage;
		extras.push({
			...child,
			id: crypto.randomUUID(),
			name: decodeURIComponent(parentUrl.split("/").pop() || "source"),
			originalUrl: parentUrl,
			sourceLineage: undefined,
			alphaPacking: undefined,
			blob: null,
			fileHandle: null,
			isPlaceholder: false,
			metadata: child.metadata
				? {
						...child.metadata,
						width: lineage?.parentWidth || child.metadata.width,
						height: lineage?.parentHeight || child.metadata.height,
					}
				: child.metadata,
		});
		knownUrls.add(parentUrl);
	}

	const withParents = extras.length > 0 ? [...mapped, ...extras] : mapped;
	if (parentUrlById.size === 0) return withParents;

	return withParents.map((item) => {
		const parentUrl = parentUrlById.get(item.id);
		if (!parentUrl || !item.sourceLineage) return item;
		const parent = withParents.find((m) => m.originalUrl === parentUrl);
		if (!parent || parent.id === item.sourceLineage.parentMediaId) return item;
		return {
			...item,
			sourceLineage: {
				...item.sourceLineage,
				parentMediaId: parent.id,
			},
		};
	});
}

// ─── Writer ───────────────────────────────────────────────────────────────────

/**
 * Upsert the serialized extensions into `project._shotstack.merge`.
 *
 * - No-ops when there is nothing to persist (so it never clobbers an existing
 *   `__OPENREEL_EXT__` entry written by another save path with empty engines).
 * - Otherwise replaces the existing entry in place, or appends a new one.
 *
 * Throws {@link ExtensionsTooLargeError} when the blob is big enough that the
 * template POST would come back a 413 — see `assertExtensionsWithinBudget`.
 */
export function writeExtensionsToProject(
	project: ProjectLike,
	ext: OpenReelExtensions,
): void {
	if (!project) return;
	if (!hasAnyExtensions(ext)) return;

	assertExtensionsWithinBudget(ext);
	upsertMergeField(project, OPENREEL_EXT_MERGE_KEY, serializeExtensions(ext));
}

/**
 * Set a ShotStack merge field on a project, replacing any existing entry with the
 * same `find` rather than appending a duplicate the reader would resolve
 * arbitrarily.
 */
export function upsertMergeField(
	project: ProjectLike,
	find: string,
	replace: string,
): void {
	if (!project) return;
	const shot = (project._shotstack ??= {});
	const merge = (shot.merge ??= []);
	const idx = merge.findIndex((m) => m && m.find === find);
	if (idx >= 0) {
		merge[idx] = { find, replace };
	} else {
		merge.push({ find, replace });
	}
}

/**
 * Convenience: build from engines and write into the project in one step.
 *
 * With the live Title and Graphics engines passed, what they hold is the truth
 * for their buckets, so a blob with nothing left in it is still written:
 * removing a template's only animation left the old blob in place, and the
 * animation came back on the next open. The editor's save writes its blob the
 * same way. Without those engines nothing here knows better than the blob, so
 * an empty result leaves it alone ({@link writeExtensionsToProject}).
 */
export function syncExtensionsIntoProject(
	project: ProjectLike,
	opts: BuildExtensionsOptions,
): OpenReelExtensions {
	const existing = opts.existing ?? readExtensionsFromProject(project);
	const ext = buildExtensionsFromEngines({ ...opts, project, existing });
	if (project && existing && opts.titleEngine && opts.graphicsEngine && !hasAnyExtensions(ext)) {
		upsertMergeField(project, OPENREEL_EXT_MERGE_KEY, serializeExtensions(ext));
		return ext;
	}
	writeExtensionsToProject(project, ext);
	return ext;
}

/**
 * Merge avatar/talking-object extension blocks into a project's merge without
 * disturbing engine-derived data. Used by the generation pipeline after baking
 * an avatar / assembling a talking object.
 */
export function mergeExtensionBlocksIntoProject(
	project: ProjectLike,
	blocks: Pick<
		OpenReelExtensions,
		| "avatars"
		| "talkingObjects"
		| "svgAnimations"
		| "deckSpec"
		| "aiScenes"
		| "aiImages"
	>,
): void {
	const existing = readExtensionsFromProject(project) ?? { v: 1 };
	const merged: OpenReelExtensions = { ...existing };
	if (blocks.aiScenes)
		merged.aiScenes = { ...(existing.aiScenes ?? {}), ...blocks.aiScenes };
	if (blocks.aiImages)
		merged.aiImages = { ...(existing.aiImages ?? {}), ...blocks.aiImages };
	if (blocks.avatars)
		merged.avatars = { ...(existing.avatars ?? {}), ...blocks.avatars };
	if (blocks.talkingObjects)
		merged.talkingObjects = {
			...(existing.talkingObjects ?? {}),
			...blocks.talkingObjects,
		};
	if (blocks.svgAnimations)
		merged.svgAnimations = {
			...(existing.svgAnimations ?? {}),
			...blocks.svgAnimations,
		};
	if (blocks.deckSpec) merged.deckSpec = blocks.deckSpec;
	writeExtensionsToProject(project, merged);
}
