/**
 * template-converter.ts — Bidirectional converter between ShotStack template
 * format and OpenReel project format.
 *
 * ShotStack format (stored in DB as `shotstack_templates.edit`):
 *   { timeline: { tracks: [{ clips: [{ asset, start, length, ... }] }] }, output, merge }
 *
 * OpenReel format (used by the editor at runtime):
 *   Project { settings, mediaLibrary, timeline: { tracks, subtitles, duration } }
 */

import { v4 as uuidv4 } from "uuid";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import {
	CAPTION_SRT_PREFIX,
	captionMetaPosition,
	cuesFromWholeCueRows,
	readCaptionMeta,
	narrationMetaPosition,
	readNarrationMeta,
	savedCaptionCues,
	writeCaptionMeta,
	writeCaptionSrtFallback,
	writeNarrationMeta,
	type CaptionCueSpan,
	type CaptionWord,
	type NarrationMergeMeta,
} from "@/lib/caption/srt";
import { toTextBackground } from "@/lib/template/normalize";
import { registeredFamiliesNamedIn, templateFontsWithRegistered } from "@/lib/fonts/font-packs";
import {
	readBackgroundClipMeta,
	withBackgroundClipMeta,
} from "@/lib/editor/background-track";
import {
	readClipTiming,
	TIMING_CLIP_META_KEY,
	withClipTiming,
	type ClipTimingPolicy,
} from "@/lib/clip/timing";
import {
	isMetadataMergeKey,
	mergeKeysInString,
	restoreMergeTokens,
	mergeToken,
	mergeValueIsReal,
	normalizeMergeKey,
	wholeMergeKey,
} from "@/lib/bulk-generate/merge-keys";
import { MERGE_CLIP_META_KEY, readClipMergeKey, withClipMergeKey } from "@/lib/clip/merge";
import { fromPortableShotstack } from "@/lib/template/portable";
import {
	clipStateFor,
	liveTransitions,
	type PersistedClipState,
	readClipState,
	transitionsFromClipStates,
	withClipState,
} from "@/lib/clip/state-sideband";
import {
	createTrackClaims,
	isLegacyCaptionsTrack,
	type PersistedTrackMeta,
	readTrackMeta,
	TRACK_META_KEY,
	trackMetaFor,
	withTrackMeta,
} from "@/lib/editor/sideband/track-meta";
import { keyframesForSideband } from "@/lib/editor/sideband/keyframes";
import { modelItemsFromExtension } from "@/lib/editor/engine-clips-reopen";
import { clipHonorsCanvasFit } from "@/packages/actioneditor-core/src/video/fit-box";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "@/lib/editor/extensions";
import { type MediaKind, NON_MEDIA_TRACK_TYPES, whatTrackHolds } from "@/lib/media/drop-plan";
import { mediaKindForFile } from "@/lib/mcp/classify-media-link";
import { resolveClipTimings, type SmartClipTiming } from "@/lib/template/smart-timing";

/**
 * A clip the load or the save could not take as it stood, and what it did with
 * it instead of dropping it or making something up. The editor shows these
 * (editor-host.tsx); everywhere else they go to the console.
 */
export interface ClipNotice {
	/**
	 * - `title-without-text`: a title saved with no text, kept empty (it used to
	 *   be filled in with "Text").
	 * - `media-restored`: a file saved as a shape by the old graphics-row bug,
	 *   loaded as the file again.
	 * - `media-own-row`: a media clip on a row that cannot hold it, saved on a
	 *   row of its own kind (lib/media/drop-plan.ts).
	 */
	kind: "title-without-text" | "media-restored" | "media-own-row";
	clipId: string;
	/** One sentence for the person, naming the row. */
	message: string;
}

export type ClipNoticeSink = (notice: ClipNotice) => void;

const consoleClipNotice: ClipNoticeSink = (notice) => {
	console.warn(`[template-converter] ${notice.message}`, { clipId: notice.clipId, kind: notice.kind });
};

/** "an image", "a video", "a sound". */
function aMedia(kind: MediaKind): string {
	return kind === "image" ? "an image" : kind === "video" ? "a video" : "a sound";
}

/**
 * The marker of the row a media clip gets when the row it sat on cannot hold
 * it: derived from that row, so every save and load names the same one, and
 * the row it came from keeps its own id.
 */
function ownRowMeta(
	track: { id: string; name?: unknown; muted?: unknown; hidden?: unknown; locked?: unknown },
	rowType: string,
): { id: string; name: string; muted?: unknown; hidden?: unknown; locked?: unknown } {
	const name = typeof track.name === "string" && track.name ? track.name : "Track";
	return { ...track, id: `${track.id}-${rowType}`, name: `${name} (${rowType})` };
}

/** The media kind a file's name or URL says, ignoring a query or fragment. */
function kindByName(...names: Array<string | undefined>): MediaKind | undefined {
	for (const name of names) {
		const kind = name ? mediaKindForFile(name.split(/[?#]/)[0] ?? "") : undefined;
		if (kind) return kind;
	}
	return undefined;
}

/**
 * A picture, video or sound dropped on a graphics row was saved as a shape
 * with the file's `src` and no `shape` (the row's asset type, before
 * lib/media/drop-plan.ts), and came back as a grey rectangle. No shape the
 * editor writes has a `src`, so this is that clip: the kind its file name
 * says, or an image.
 */
function misSavedMediaKind(asset: ShotstackAsset): MediaKind | undefined {
	if (String(asset.type ?? "").toLowerCase() !== "shape" || asset.shape) return undefined;
	const src = typeof asset.src === "string" ? asset.src.trim() : "";
	if (!src || src.includes("{{")) return undefined;
	return kindByName(src) ?? "image";
}

// ─── ShotStack Types ─────────────────────────────────────────────────────────

export interface ShotstackAsset {
	type: string;
	src?: string;
	text?: string;
	html?: string;
	trim?: number;
	speed?: number;
	volume?: number;
	words?: Array<{ text: string; start: number; end: number }>;
	display?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ShotstackClip {
	asset: ShotstackAsset;
	start: number | string;
	length: number | string;
	fit?: string;
	position?: string;
	offset?: { x: number; y: number };
	scale?: number;
	opacity?: number;
	transition?: Record<string, unknown>;
	effect?: string;
	filter?: string;
	transform?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ShotstackTrack {
	clips: ShotstackClip[];
}

export interface ShotstackTimeline {
	tracks: ShotstackTrack[];
	background?: string;
	fonts?: Array<{ family: string; src: string }>;
	soundtrack?: { src: string; volume?: number; effect?: string };
}

export interface ShotstackOutput {
	format?: string;
	resolution?: string;
	fps?: number;
	size?: { width: number; height: number };
}

export interface ShotstackEdit {
	timeline: ShotstackTimeline;
	output?: ShotstackOutput;
	merge?: Array<{ find: string; replace: string }>;
	/** CFS metadata preserved during round-trip */
	__cfs_metadata?: Record<string, unknown>;
	[key: string]: unknown;
}

// ─── OpenReel Types (simplified for converter — full types from @actioneditor/core) ──

export interface ORMediaItem {
	id: string;
	name: string;
	/** "model": a 3D object's model file, which no asset names (lib/editor/engine-clips-reopen.ts). */
	type: "video" | "audio" | "image" | "model";
	fileHandle: null;
	/** Aligns with OpenReel MediaItem: hydrated in editor host after fetch/TTS */
	blob: Blob | null;
	metadata: {
		duration: number;
		width: number;
		height: number;
		sizeAssumed?: boolean;
		frameRate: number;
		codec: string;
		sampleRate: number;
		channels: number;
		fileSize: number;
	};
	thumbnailUrl: string | null;
	waveformData: null;
	originalUrl?: string;
	isPlaceholder?: boolean;
	/**
	 * Present when this item is a short upscaled cut of another library item.
	 * Save uses it to keep the clip on a real file when the cut itself has no
	 * URL yet — see `openReelToShotstack`.
	 */
	sourceLineage?: {
		parentMediaId: string;
		windowStartSec: number;
		windowEndSec: number;
		parentWidth: number;
		parentHeight: number;
		parentRevision: string;
		upscaledTo?: { width: number; height: number };
	};
}

export interface ORTransform {
	position: { x: number; y: number };
	scale: { x: number; y: number };
	rotation: number;
	anchor: { x: number; y: number };
	opacity: number;
	fitMode?: "contain" | "cover" | "stretch" | "none";
	/** The box the media is fitted into (canvas fractions); see core Transform.fitBox. */
	fitBox?: { x: number; y: number; w: number; h: number };
}

export interface ORClip {
	id: string;
	mediaId: string;
	trackId: string;
	startTime: number;
	duration: number;
	inPoint: number;
	outPoint: number;
	effects: Array<{ id: string; type: string; params: Record<string, unknown>; enabled: boolean }>;
	audioEffects: Array<{ id: string; type: string; params: Record<string, unknown>; enabled: boolean }>;
	transform: ORTransform;
	volume: number;
	keyframes: Array<{ id: string; time: number; property: string; value: unknown; easing: EasingType }>;
	speed?: number;
	/**
	 * Variable-length policy. `startTime`/`duration` above stay the resolved
	 * numbers this template was last previewed at; this is what re-derives them.
	 */
	timing?: ClipTimingPolicy;
	/** Merge field this clip fills from. The media item holds the fallback. */
	mergeKey?: string;
}

export interface ORTrack {
	id: string;
	type: "video" | "audio" | "image" | "text" | "graphics" | "captions" | "background";
	name: string;
	clips: ORClip[];
	transitions: Array<{ id: string; clipAId: string; clipBId: string; type: string; duration: number; params: Record<string, unknown> }>;
	locked: boolean;
	hidden: boolean;
	muted: boolean;
	solo: boolean;
	/**
	 * Rebuilt from the track's saved `openreelTrack` marker. Not saved; it keeps
	 * a text track named "Captions" a text track on load (isLegacyCaptionsTrack).
	 */
	fromSavedMarker?: true;
}

export interface ORSubtitle {
	id: string;
	text: string;
	startTime: number;
	endTime: number;
	style?: {
		fontFamily: string;
		fontSize: number;
		color: string;
		backgroundColor: string;
		position: "top" | "center" | "bottom";
		highlightColor?: string;
		upcomingColor?: string;
		wordsPerLine?: number;
		linesToShow?: number;
	};
	words?: Array<{ text: string; startTime: number; endTime: number }>;
	/** Matches @actioneditor/core CaptionAnimationStyle */
	animationStyle?: string;
	/** Full ShotStack rich-caption styling for Inspector editing and round-trip export */
	captionStyle?: {
		font?: { family?: string; size?: number; color?: string; weight?: number; opacity?: number; background?: string; backgroundOpacity?: number };
		active?: { font?: { color?: string; background?: string; backgroundOpacity?: number }; stroke?: { color?: string; width?: number } };
		stroke?: { color?: string; width?: number; opacity?: number };
		shadow?: { color?: string; blur?: number; x?: number; y?: number };
		background?: { color?: string; padding?: number; borderRadius?: number; opacity?: number };
		padding?: { top?: number; right?: number; bottom?: number; left?: number };
		animation?: { style?: string; direction?: string };
		display?: { wordsPerLine?: number; lines?: number };
		align?: { vertical?: string; horizontal?: string; offsetX?: number; offsetY?: number };
		border?: { width?: number; radius?: number; color?: string; opacity?: number };
		textTransform?: string;
	};
	/**
	 * All chunks emitted from one ShotStack rich-caption clip share this id so block-level
	 * placement (offset) can move them together and they regroup into a single clip on export.
	 */
	captionGroupId?: string;
}

export interface ORProject {
	id: string;
	name: string;
	createdAt: number;
	modifiedAt: number;
	settings: {
		width: number;
		height: number;
		frameRate: number;
		sampleRate: number;
		channels: number;
	};
	mediaLibrary: { items: ORMediaItem[] };
	timeline: {
		tracks: ORTrack[];
		subtitles: ORSubtitle[];
		duration: number;
		markers: Array<{ id: string; time: number; label: string; color: string }>;
	};
	/** Preserved ShotStack data for lossless round-trip */
	_shotstack?: {
		merge?: Array<{ find: string; replace: string }>;
		background?: string;
		fonts?: Array<{ family: string; src: string }>;
		soundtrack?: { src: string; volume?: number; effect?: string };
		outputOverrides?: Record<string, unknown>;
		rawClipData?: Record<string, Record<string, unknown>>;
		svgClipData?: Record<string, any>;
		textClipData?: Record<string, any>;
		htmlClipData?: Record<string, any>;
		shapeClipData?: Record<string, any>;
		/** Motion graphics compiled server-side, by OpenReel clip id, waiting for the editor to key them (see {@link PendingClipMotion}). */
		motionByClipId?: Record<string, PendingClipMotion>;
		/** Which preset each background clip was generated from, by OpenReel clip id. */
		backgroundClipData?: Record<string, { presetId?: string }>;
		/** A clip's `"auto"` / `"end"` start and length as the template wrote them, by OpenReel clip id (see {@link SmartClipTiming}). */
		smartTimingByClipId?: Record<string, SmartClipTiming>;
		/** Full ShotStack clip per OpenReel subtitle id (caption / rich-caption round-trip) */
		captionSourceBySubtitleId?: Record<
			string,
			{ originalClip: ShotstackClip; srtUrl?: string; srtHash?: string; sourceOnly?: CaptionSourceOnly }
		>;
	};
}

/**
 * A caption read from its `src` alone, with no words saved to show: one
 * sourced from another clip (`alias://narration`, ShotStack transcribes that
 * clip at render) or from a subtitle file. The editor shows one caption for it
 * (the narration's script when the alias is a text-to-speech clip, else a
 * label) and the save writes the clip back as it came, source and type
 * included, with its own start and length while the caption has not moved.
 */
interface CaptionSourceOnly {
	start: number;
	end: number;
}

export type EasingType =
	| "linear"
	| "ease-in"
	| "ease-out"
	| "ease-in-out"
	| "bezier"
	| "easeInQuad"
	| "easeOutQuad"
	| "easeInOutQuad"
	| "easeInCubic"
	| "easeOutCubic"
	| "easeInOutCubic"
	| "easeInQuart"
	| "easeOutQuart"
	| "easeInOutQuart"
	| "easeInQuint"
	| "easeOutQuint"
	| "easeInOutQuint"
	| "easeInSine"
	| "easeOutSine"
	| "easeInOutSine"
	| "easeInExpo"
	| "easeOutExpo"
	| "easeInOutExpo"
	| "easeInCirc"
	| "easeOutCirc"
	| "easeInOutCirc"
	| "easeInBack"
	| "easeOutBack"
	| "easeInOutBack"
	| "easeInElastic"
	| "easeOutElastic"
	| "easeInOutElastic"
	| "easeInBounce"
	| "easeOutBounce"
	| "easeInOutBounce";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function defaultTransform(overrides?: Partial<ORTransform>): ORTransform {
	return {
		position: { x: 0, y: 0 },
		scale: { x: 1, y: 1 },
		rotation: 0,
		anchor: { x: 0.5, y: 0.5 },
		opacity: 1,
		...overrides,
	};
}

function readZoneRect(
	zone: unknown,
): { x: number; y: number; w: number; h: number } | undefined {
	if (!zone || typeof zone !== "object") return undefined;
	const z = zone as Record<string, unknown>;
	const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number.NaN);
	const x = n(z.x);
	const y = n(z.y);
	const w = n(z.w);
	const h = n(z.h);
	if ([x, y, w, h].some((v) => Number.isNaN(v)) || w <= 0 || h <= 0) return undefined;
	return { x, y, w, h };
}

/**
 * A media clip's fit as it was drawn when saved. Footage on the canvas with no
 * fit draws contained, whole and centred, and in a box covers it
 * (packages/actioneditor-core/src/video/fit-box.ts, since ec5f60ebb, 2026-11-06).
 * The editor's save wrote no fit for it, and a missing fit read as "cover"
 * brought footage that was dropped in and drawn contained back filling the
 * frame. A save now writes the fit (unsetFitAsDrawn); for a row saved before
 * that, see savedFootageWithNoFit. Anything else with no fit (a picture, a
 * template written anywhere else) keeps ShotStack's default, "crop", read as
 * "cover", which is how it has drawn.
 */
function importedFit(stClip: ShotstackClip): { fitMode?: ORTransform["fitMode"] } {
	if (stClip.fit) return { fitMode: stClip.fit as ORTransform["fitMode"] };
	return savedFootageWithNoFit(stClip as unknown as Record<string, unknown>) ? {} : { fitMode: "cover" };
}

/**
 * Footage the editor's save wrote with its fit unset, known by what that save
 * stamps on every clip: the row marker (since 212d1c357, 2026-11-19), or the
 * clip's id (since a4507bd97, 2026-11-06, hours before the fit was honoured)
 * with no timing or merge marker beside it. The composer and the bulk
 * generator stamp an id only with one of those (lib/clip/timing.ts,
 * lib/clip/merge.ts), the bulk generator's footage slot also onto a clip from
 * a template written elsewhere, and a fit on the asset is theirs too; such a
 * clip keeps "cover".
 */
function savedFootageWithNoFit(clip: Record<string, unknown>): boolean {
	const asset = clip.asset as Record<string, unknown> | undefined;
	if (asset?.type !== "video" || asset.fit !== undefined) return false;
	if (clip[TRACK_META_KEY]) return true;
	return (
		typeof clip.id === "string" &&
		clip.id !== "" &&
		!(MERGE_CLIP_META_KEY in clip) &&
		!(TIMING_CLIP_META_KEY in clip)
	);
}

/**
 * The fit a save writes for a media clip whose own is unset: the one it was
 * drawn with, where the editor's fit decides its size. Footage on a video track
 * with no fit contains (normalizeCanvasFit), and an edit with no fit says crop
 * to a ShotStack render. Anything else draws the same with or without one: a
 * still contains whatever its fit, and a picture in a box covers when its fit
 * is unset, as crop does.
 */
function unsetFitAsDrawn(
	trackType: string,
	mediaType: string | undefined,
	transform: ORTransform,
): string | undefined {
	if (transform.fitBox) return undefined;
	return clipHonorsCanvasFit(trackType, mediaType) ? "contain" : undefined;
}

/** A composer-placed clip's zone: `openreelZone` on the ShotStack clip. */
function readClipZone(
	stClip: Record<string, unknown>,
): { x: number; y: number; w: number; h: number } | undefined {
	return readZoneRect(stClip.openreelZone);
}

/**
 * A motion graphic the composer compiled server-side, waiting for the editor
 * to turn it into keyframes: the `openreelMotion` sideband
 * lib/template/components/build-edit.ts writes. The edit JSON has no keyframe
 * channel, so a template that was never opened carries the recipe, not the
 * result. Applied by packages/actioneditor-editor/editor/motion/pending-motion.ts.
 */
export interface PendingClipMotion {
	/** Graphic kind slug, when the clip came from the graphics catalog. */
	kind?: string;
	/** Which of the graphics over its slide the clip is part of, from 1; 0 when the scene is the graphic. A deck composed before 2026-12-28 does not say. */
	over?: number;
	/** The MotionSpec knobs; absent for a static piece that only has extras. */
	spec?: Record<string, unknown>;
	/** The recipe's layout zone in canvas fractions (pins the rest). */
	zone?: { x: number; y: number; w: number; h: number };
	pathPoints?: Array<{ x: number; y: number; t: number }>;
	zoomTo?: { x: number; y: number; scale: number };
	fillLength?: boolean;
	wipeReveal?: "lr";
	maskHole?: { x: number; y: number; w: number; h: number; shape?: "rect" | "circle" };
	rotate3d?: { x: number; y: number; z: number };
	muted?: boolean;
}

/** The `openreelMotion` sideband on a ShotStack clip, validated field by field. */
export function readClipMotion(stClip: Record<string, unknown>): PendingClipMotion | undefined {
	const raw = stClip.openreelMotion;
	if (!raw || typeof raw !== "object") return undefined;
	const m = raw as Record<string, unknown>;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const out: PendingClipMotion = {};
	if (typeof m.kind === "string" && m.kind) out.kind = m.kind;
	const over = num(m.over);
	if (over !== undefined) out.over = over;
	if (m.spec && typeof m.spec === "object" && !Array.isArray(m.spec)) out.spec = { ...(m.spec as Record<string, unknown>) };
	const zone = readZoneRect(m.zone);
	if (zone) out.zone = zone;
	if (Array.isArray(m.pathPoints)) {
		const pts = m.pathPoints
			.map((p) => {
				const q = (p ?? {}) as Record<string, unknown>;
				const x = num(q.x);
				const y = num(q.y);
				const t = num(q.t);
				return x === undefined || y === undefined || t === undefined ? null : { x, y, t };
			})
			.filter((p): p is { x: number; y: number; t: number } => p !== null);
		if (pts.length >= 2) out.pathPoints = pts;
	}
	if (m.zoomTo && typeof m.zoomTo === "object") {
		const z = m.zoomTo as Record<string, unknown>;
		const x = num(z.x);
		const y = num(z.y);
		const scale = num(z.scale);
		if (x !== undefined && y !== undefined && scale !== undefined) out.zoomTo = { x, y, scale };
	}
	if (m.fillLength === true) out.fillLength = true;
	if (m.wipeReveal === "lr") out.wipeReveal = "lr";
	const hole = readZoneRect(m.maskHole);
	if (hole) {
		const shape = (m.maskHole as Record<string, unknown>).shape;
		out.maskHole = { ...hole, ...(shape === "circle" || shape === "rect" ? { shape } : {}) };
	}
	if (m.rotate3d && typeof m.rotate3d === "object") {
		const r = m.rotate3d as Record<string, unknown>;
		out.rotate3d = { x: num(r.x) ?? 0, y: num(r.y) ?? 0, z: num(r.z) ?? 0 };
	}
	if (m.muted === true) out.muted = true;
	return Object.keys(out).length > 0 ? out : undefined;
}

function resolveNumber(val: number | string | undefined, fallback: number): number {
	if (typeof val === "number") return val;
	if (typeof val === "string") {
		const n = Number.parseFloat(val);
		return Number.isFinite(n) ? n : fallback;
	}
	return fallback;
}

function assetTypeToTrackType(assetType: string): ORTrack["type"] {
	switch (assetType) {
		case "video":
			return "video";
		case "audio":
		case "text-to-speech":
			return "audio";
		case "image":
		case "luma":
			return "image";
		case "text":
		case "rich-text":
		case "title":
		case "html":
		case "caption":
		case "rich-caption":
			return "text";
		case "shape":
		case "svg":
			return "graphics";
		default:
			return "video";
	}
}

function assetTypeToMediaType(assetType: string): "video" | "audio" | "image" {
	switch (assetType) {
		case "audio":
		case "text-to-speech":
			return "audio";
		case "image":
		case "svg":
		case "luma":
			return "image";
		default:
			return "video";
	}
}

function positionToXY(
	position: string | undefined,
	offset?: { x: number; y: number },
): { x: number; y: number } {
	let x = 0;
	let y = 0;
	// Case-insensitive: `topRight` is the top row and the right column at once.
	// This matched lowercase only, while the writer of the time put the column
	// into the anchor, so a corner clip lost its column on the next load and
	// showed at the centre of its row. Reading the column again puts those clips
	// back where they were authored. The one corner anchor the text drift had
	// made, and the authored lower third's text, were rewritten in row form on
	// 2026-11-02 so this change does not move them.
	const p = (position ?? "").toLowerCase();
	if (p.includes("left")) x = -0.5;
	if (p.includes("right")) x = 0.5;
	if (p.includes("top")) y = -0.5;
	if (p.includes("bottom")) y = 0.5;
	if (offset) {
		x += offset.x || 0;
		y -= offset.y || 0;
	}
	return { x, y };
}

/**
 * Given a normalized {x, y} position and a known ShotStack position anchor
 * name, compute the ShotStack offset that reproduces the same position.
 * This is the inverse of positionToXY for a specific anchor.
 */
function xyToOffset(x: number, y: number, anchor: string): { x: number; y: number } {
	let anchorX = 0;
	let anchorY = 0;
	const a = anchor.toLowerCase();
	if (a.includes("left")) anchorX = -0.5;
	if (a.includes("right")) anchorX = 0.5;
	if (a.includes("top")) anchorY = -0.5;
	if (a.includes("bottom")) anchorY = 0.5;
	const offX = x - anchorX;
	const offY = -(y - anchorY);
	return {
		x: Math.abs(offX) < 0.001 ? 0 : offX,
		y: Math.abs(offY) < 0.001 ? 0 : offY,
	};
}

/**
 * A graphics clip's ShotStack `transform` with the editor's rotation written in.
 * Skew and flip from the authored clip are kept; its `rotate` is replaced, and
 * dropped when the clip has been turned back to 0, where it used to ride along
 * in the spread of the original clip.
 */
function transformWithRotation(
	original: unknown,
	angle: number | undefined,
): Record<string, unknown> | undefined {
	const { rotate: _stale, ...rest } =
		original && typeof original === "object" ? (original as Record<string, unknown>) : {};
	const out = angle ? { ...rest, rotate: { angle } } : rest;
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The top and bottom rows stay `top` / `bottom` plus an x offset, however far out
 * x is. A corner anchor reads the same now, but a row anchor with an offset is
 * what every other writer in this app produces, and what ShotStack itself reads
 * the same way.
 */
function xyToPosition(x: number, y: number): { position: string; offset: { x: number; y: number } } {
	if (Math.abs(x) < 0.01 && Math.abs(y) < 0.01) {
		return { position: "center", offset: { x: 0, y: 0 } };
	}

	let pos = "center";
	let anchorX = 0;
	let anchorY = 0;

	if (y < -0.25) {
		anchorY = -0.5;
		pos = "top";
	} else if (y > 0.25) {
		anchorY = 0.5;
		pos = "bottom";
	} else {
		if (x < -0.25) { pos = "left"; anchorX = -0.5; }
		else if (x > 0.25) { pos = "right"; anchorX = 0.5; }
		else { pos = "center"; }
	}

	const residualX = x - anchorX;
	const residualY = -(y - anchorY);
	return {
		position: pos,
		offset: {
			x: Math.abs(residualX) < 0.001 ? 0 : residualX,
			y: Math.abs(residualY) < 0.001 ? 0 : residualY,
		},
	};
}

// Not on the seam yet: a second list of the built-in caption animations'
// ids, keep in step with BUILTIN_CAPTION_ANIMATIONS in
// packages/actioneditor-core/src/text/caption-animation-renderer.ts. The
// function below does not ask that registry (it may not be filled when a
// template is read); an `owner/name` id is kept as written.
const OPENREEL_CAPTION_ANIMATIONS = new Set([
	"none",
	"word-highlight",
	"word-by-word",
	"karaoke",
	"bounce",
	"typewriter",
]);

/** Map ShotStack / legacy generator caption animation names to OpenReel CaptionAnimationStyle */
function shotstackCaptionStyleToOpenReel(raw?: string): string {
	const s = String(raw ?? "")
		.toLowerCase()
		.trim();
	if (OPENREEL_CAPTION_ANIMATIONS.has(s)) return s;
	// A registered animation (`owner/name`): keep the id, so it is drawn when its
	// owner is loaded and the choice survives a save when it is not.
	const registered = String(raw ?? "").trim();
	if (/^[a-z0-9][a-z0-9._-]{0,39}\/[a-z0-9][a-z0-9._-]{0,39}$/i.test(registered)) return registered;
	switch (s) {
		case "highlight":
			return "word-highlight";
		// The editor draws these three itself (caption-draw-builtins.ts): keep the name.
		case "pop":
		case "fade":
		case "slide":
			return s;
		default:
			return "karaoke";
	}
}

function shotstackClipPositionToSubtitleVertical(position?: string): "top" | "center" | "bottom" {
	if (!position) return "bottom";
	if (position.includes("top")) return "top";
	if (position.includes("bottom")) return "bottom";
	return "center";
}

/**
 * Vertical placement of a caption expressed as a ShotStack clip `offset.y`
 * (a fraction of the viewport HEIGHT; positive = up, negative = down).
 *
 * For a rich-caption clip that fills the viewport, the clip `position` string is
 * effectively a no-op and `align.vertical` only distributes lines *within* the
 * text block — the only lever that actually moves the caption vertically is
 * `offset.y`. Because the value is a height fraction it is aspect-ratio
 * independent: the same constant lands the caption at the same relative height
 * in 16:9, 9:16, 1:1, etc.
 */
const CAPTION_OFFSET_Y_BY_POSITION: Record<"top" | "center" | "bottom", number> = {
	top: 0.35,
	center: 0,
	bottom: -0.35,
};

/** Map an OpenReel caption position (or align.vertical) to a ShotStack offset.y. */
function captionVerticalToOffsetY(position?: string): number {
	const p = String(position || "").toLowerCase();
	if (p === "top") return CAPTION_OFFSET_Y_BY_POSITION.top;
	if (p === "center" || p === "middle") return CAPTION_OFFSET_Y_BY_POSITION.center;
	return CAPTION_OFFSET_Y_BY_POSITION.bottom;
}

/** Map a ShotStack offset.y (height fraction) back to the OpenReel position enum. */
function offsetYToSubtitleVertical(offsetY?: number, fallbackPosition?: string): "top" | "center" | "bottom" {
	if (typeof offsetY === "number" && Number.isFinite(offsetY)) {
		if (offsetY >= 0.18) return "top";
		if (offsetY <= -0.18) return "bottom";
		return "center";
	}
	return shotstackClipPositionToSubtitleVertical(fallbackPosition);
}

/**
 * Coordinate bridge for free-drag caption placement.
 *
 * OpenReel `captionStyle.align.offsetX/offsetY` are a 0..1 viewport fraction from
 * the top-left (0.5 = center, +y = down, +x = right). ShotStack clip `offset` is
 * measured from the center (+y = up, +x = right). The conversions are:
 *   offsetX = shotstack.x + 0.5      shotstack.x = offsetX - 0.5
 *   offsetY = 0.5 - shotstack.y      shotstack.y = 0.5 - offsetY
 */
function shotstackOffsetToCaptionAlign(offset?: { x?: number; y?: number }): {
	offsetX?: number;
	offsetY?: number;
} {
	const out: { offsetX?: number; offsetY?: number } = {};
	if (offset && typeof offset.x === "number" && Number.isFinite(offset.x)) {
		out.offsetX = offset.x + 0.5;
	}
	if (offset && typeof offset.y === "number" && Number.isFinite(offset.y)) {
		out.offsetY = 0.5 - offset.y;
	}
	return out;
}

/**
 * True when a clip offset corresponds to one of the coarse preset positions
 * (top/center/bottom, horizontally centered). Preset offsets stay on the enum
 * path so existing templates keep clean top/center/bottom semantics; only truly
 * custom (free-dragged) offsets are imported as numeric captionStyle.align values.
 */
function isPresetCaptionOffset(offset?: { x?: number; y?: number }): boolean {
	const EPS = 0.02;
	const x = typeof offset?.x === "number" ? offset.x : 0;
	const y = typeof offset?.y === "number" ? offset.y : 0;
	const xIsCenter = Math.abs(x) <= EPS;
	const yIsPreset = [
		CAPTION_OFFSET_Y_BY_POSITION.top,
		CAPTION_OFFSET_Y_BY_POSITION.center,
		CAPTION_OFFSET_Y_BY_POSITION.bottom,
	].some((p) => Math.abs(y - p) <= EPS);
	return xIsCenter && yIsPreset;
}

/** Inverse of {@link shotstackOffsetToCaptionAlign}; returns undefined when neither axis is set. */
function captionAlignToShotstackOffset(align?: {
	offsetX?: number;
	offsetY?: number;
}): { x: number; y: number } | undefined {
	const hasX = typeof align?.offsetX === "number" && Number.isFinite(align.offsetX);
	const hasY = typeof align?.offsetY === "number" && Number.isFinite(align.offsetY);
	if (!hasX && !hasY) return undefined;
	return {
		x: hasX ? (align!.offsetX as number) - 0.5 : 0,
		y: hasY ? 0.5 - (align!.offsetY as number) : 0,
	};
}

// ── ShotStack transition → OpenReel keyframes ──

interface ORKeyframe {
	id: string;
	time: number;
	property: string;
	value: number;
	easing: EasingType;
}

/**
 * Parse speed suffix from ShotStack transition/effect names.
 * "fadeSlow" → { base: "fade", duration: 2 }
 * "fadeFast" → { base: "fade", duration: 0.5 }
 * "fade"     → { base: "fade", duration: 1 }
 */
function parseSpeedSuffix(name: string): { base: string; duration: number } {
	if (name.endsWith("Slow")) return { base: name.slice(0, -4), duration: 2 };
	if (name.endsWith("Fast")) return { base: name.slice(0, -4), duration: 0.5 };
	return { base: name, duration: 1 };
}

/**
 * Convert ShotStack `clip.transition.in` / `clip.transition.out`
 * to OpenReel keyframes.
 */
function shotstackTransitionToKeyframes(
	transition: { in?: string; out?: string } | undefined,
	clipDuration: number,
	baseOpacity: number,
): ORKeyframe[] {
	if (!transition) return [];
	const kfs: ORKeyframe[] = [];

	if (transition.in) {
		const { base, duration } = parseSpeedSuffix(transition.in);
		const d = Math.min(duration, clipDuration / 2);
		switch (base) {
			case "fade":
				kfs.push(
					{ id: "st-tr-in-op-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
					{ id: "st-tr-in-op-1", time: d, property: "opacity", value: baseOpacity, easing: "ease-out" },
				);
				break;
			case "slideLeft":
				kfs.push(
					{ id: "st-tr-in-px-0", time: 0, property: "position.x", value: -1.5, easing: "ease-out" },
					{ id: "st-tr-in-px-1", time: d, property: "position.x", value: 0, easing: "ease-out" },
				);
				break;
			case "slideRight":
				kfs.push(
					{ id: "st-tr-in-px-0", time: 0, property: "position.x", value: 1.5, easing: "ease-out" },
					{ id: "st-tr-in-px-1", time: d, property: "position.x", value: 0, easing: "ease-out" },
				);
				break;
			case "slideUp":
				kfs.push(
					{ id: "st-tr-in-py-0", time: 0, property: "position.y", value: -1.5, easing: "ease-out" },
					{ id: "st-tr-in-py-1", time: d, property: "position.y", value: 0, easing: "ease-out" },
				);
				break;
			case "slideDown":
				kfs.push(
					{ id: "st-tr-in-py-0", time: 0, property: "position.y", value: 1.5, easing: "ease-out" },
					{ id: "st-tr-in-py-1", time: d, property: "position.y", value: 0, easing: "ease-out" },
				);
				break;
			case "reveal":
			case "wipeLeft":
			case "wipeRight":
			case "wipeUp":
			case "wipeDown":
			case "carouselLeft":
			case "carouselRight":
			case "carouselUp":
			case "carouselDown":
				// Wipe/carousel transitions don't have a direct OpenReel
				// equivalent — approximate with a fade.
				kfs.push(
					{ id: "st-tr-in-op-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
					{ id: "st-tr-in-op-1", time: d, property: "opacity", value: baseOpacity, easing: "ease-out" },
				);
				break;
			case "zoom":
				kfs.push(
					{ id: "st-tr-in-sx-0", time: 0, property: "scale.x", value: 0.01, easing: "ease-out" },
					{ id: "st-tr-in-sy-0", time: 0, property: "scale.y", value: 0.01, easing: "ease-out" },
					{ id: "st-tr-in-sx-1", time: d, property: "scale.x", value: 1, easing: "ease-out" },
					{ id: "st-tr-in-sy-1", time: d, property: "scale.y", value: 1, easing: "ease-out" },
					{ id: "st-tr-in-op-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
					{ id: "st-tr-in-op-1", time: d, property: "opacity", value: baseOpacity, easing: "ease-out" },
				);
				break;
		}
	}

	if (transition.out) {
		const { base, duration } = parseSpeedSuffix(transition.out);
		const d = Math.min(duration, clipDuration / 2);
		const outStart = clipDuration - d;
		switch (base) {
			case "fade":
				kfs.push(
					{ id: "st-tr-out-op-0", time: outStart, property: "opacity", value: baseOpacity, easing: "ease-in" },
					{ id: "st-tr-out-op-1", time: clipDuration, property: "opacity", value: 0, easing: "ease-in" },
				);
				break;
			case "slideLeft":
				kfs.push(
					{ id: "st-tr-out-px-0", time: outStart, property: "position.x", value: 0, easing: "ease-in" },
					{ id: "st-tr-out-px-1", time: clipDuration, property: "position.x", value: -1.5, easing: "ease-in" },
				);
				break;
			case "slideRight":
				kfs.push(
					{ id: "st-tr-out-px-0", time: outStart, property: "position.x", value: 0, easing: "ease-in" },
					{ id: "st-tr-out-px-1", time: clipDuration, property: "position.x", value: 1.5, easing: "ease-in" },
				);
				break;
			case "slideUp":
				kfs.push(
					{ id: "st-tr-out-py-0", time: outStart, property: "position.y", value: 0, easing: "ease-in" },
					{ id: "st-tr-out-py-1", time: clipDuration, property: "position.y", value: -1.5, easing: "ease-in" },
				);
				break;
			case "slideDown":
				kfs.push(
					{ id: "st-tr-out-py-0", time: outStart, property: "position.y", value: 0, easing: "ease-in" },
					{ id: "st-tr-out-py-1", time: clipDuration, property: "position.y", value: 1.5, easing: "ease-in" },
				);
				break;
			case "reveal":
			case "wipeLeft":
			case "wipeRight":
			case "wipeUp":
			case "wipeDown":
			case "carouselLeft":
			case "carouselRight":
			case "carouselUp":
			case "carouselDown":
				kfs.push(
					{ id: "st-tr-out-op-0", time: outStart, property: "opacity", value: baseOpacity, easing: "ease-in" },
					{ id: "st-tr-out-op-1", time: clipDuration, property: "opacity", value: 0, easing: "ease-in" },
				);
				break;
			case "zoom":
				kfs.push(
					{ id: "st-tr-out-sx-0", time: outStart, property: "scale.x", value: 1, easing: "ease-in" },
					{ id: "st-tr-out-sy-0", time: outStart, property: "scale.y", value: 1, easing: "ease-in" },
					{ id: "st-tr-out-sx-1", time: clipDuration, property: "scale.x", value: 0.01, easing: "ease-in" },
					{ id: "st-tr-out-sy-1", time: clipDuration, property: "scale.y", value: 0.01, easing: "ease-in" },
					{ id: "st-tr-out-op-0", time: outStart, property: "opacity", value: baseOpacity, easing: "ease-in" },
					{ id: "st-tr-out-op-1", time: clipDuration, property: "opacity", value: 0, easing: "ease-in" },
				);
				break;
		}
	}

	return kfs;
}

/**
 * Convert ShotStack `clip.effect` (motion effect) to OpenReel keyframes.
 * These are continuous animations over the clip's entire duration.
 */
function shotstackEffectToKeyframes(
	effect: string | undefined,
	clipDuration: number,
): ORKeyframe[] {
	if (!effect) return [];
	const { base, duration: _dur } = parseSpeedSuffix(effect);
	const kfs: ORKeyframe[] = [];

	switch (base) {
		case "kenBurnsIn":
		case "kenBurnsOut": {
			// A gentle push, the slideshow still's motion: 1 → 1.12 or back.
			const from = base === "kenBurnsIn" ? 1 : 1.12;
			const to = base === "kenBurnsIn" ? 1.12 : 1;
			kfs.push(
				{ id: "st-fx-sx-0", time: 0, property: "scale.x", value: from, easing: "linear" },
				{ id: "st-fx-sy-0", time: 0, property: "scale.y", value: from, easing: "linear" },
				{ id: "st-fx-sx-1", time: clipDuration, property: "scale.x", value: to, easing: "linear" },
				{ id: "st-fx-sy-1", time: clipDuration, property: "scale.y", value: to, easing: "linear" },
			);
			break;
		}
		case "zoomIn":
			kfs.push(
				{ id: "st-fx-sx-0", time: 0, property: "scale.x", value: 1, easing: "linear" },
				{ id: "st-fx-sy-0", time: 0, property: "scale.y", value: 1, easing: "linear" },
				{ id: "st-fx-sx-1", time: clipDuration, property: "scale.x", value: 1.3, easing: "linear" },
				{ id: "st-fx-sy-1", time: clipDuration, property: "scale.y", value: 1.3, easing: "linear" },
			);
			break;
		case "zoomOut":
			kfs.push(
				{ id: "st-fx-sx-0", time: 0, property: "scale.x", value: 1.3, easing: "linear" },
				{ id: "st-fx-sy-0", time: 0, property: "scale.y", value: 1.3, easing: "linear" },
				{ id: "st-fx-sx-1", time: clipDuration, property: "scale.x", value: 1, easing: "linear" },
				{ id: "st-fx-sy-1", time: clipDuration, property: "scale.y", value: 1, easing: "linear" },
			);
			break;
		case "slideLeft":
			kfs.push(
				{ id: "st-fx-px-0", time: 0, property: "position.x", value: 0, easing: "linear" },
				{ id: "st-fx-px-1", time: clipDuration, property: "position.x", value: -0.15, easing: "linear" },
			);
			break;
		case "slideRight":
			kfs.push(
				{ id: "st-fx-px-0", time: 0, property: "position.x", value: 0, easing: "linear" },
				{ id: "st-fx-px-1", time: clipDuration, property: "position.x", value: 0.15, easing: "linear" },
			);
			break;
		case "slideUp":
			kfs.push(
				{ id: "st-fx-py-0", time: 0, property: "position.y", value: 0, easing: "linear" },
				{ id: "st-fx-py-1", time: clipDuration, property: "position.y", value: -0.15, easing: "linear" },
			);
			break;
		case "slideDown":
			kfs.push(
				{ id: "st-fx-py-0", time: 0, property: "position.y", value: 0, easing: "linear" },
				{ id: "st-fx-py-1", time: clipDuration, property: "position.y", value: 0.15, easing: "linear" },
			);
			break;
	}

	return kfs;
}

/**
 * Convert ShotStack `clip.filter` to OpenReel video effect entries.
 */
function shotstackFilterToEffects(
	filter: string | undefined,
): Array<{ id: string; type: string; enabled: boolean; params: Record<string, number> }> {
	if (!filter) return [];
	switch (filter.toLowerCase()) {
		case "greyscale":
		case "grayscale":
			return [{ id: "st-filter-bw", type: "grayscale", enabled: true, params: { intensity: 100 } }];
		case "sepia":
			return [{ id: "st-filter-sepia", type: "sepia", enabled: true, params: { intensity: 80 } }];
		case "invert":
			return [{ id: "st-filter-invert", type: "invert", enabled: true, params: { intensity: 100 } }];
		case "boost":
			return [{ id: "st-filter-boost", type: "saturate", enabled: true, params: { intensity: 150 } }];
		case "contrast":
			return [{ id: "st-filter-contrast", type: "contrast", enabled: true, params: { intensity: 130 } }];
		case "muted":
			return [{ id: "st-filter-muted", type: "saturate", enabled: true, params: { intensity: 50 } }];
		case "negative":
			return [{ id: "st-filter-neg", type: "invert", enabled: true, params: { intensity: 100 } }];
		default:
			return [];
	}
}


function subtitleStyleFromCaptionAsset(asset: ShotstackAsset, stClipPosition?: string): NonNullable<ORSubtitle["style"]> {
	const font = (asset.font || {}) as Record<string, unknown>;
	const bg = (asset.background || {}) as Record<string, unknown>;
	const active = (asset.active || {}) as Record<string, unknown>;
	const activeFont = (active.font || {}) as Record<string, unknown>;

	const fontFamily = String(font.family || font.fontFamily || "Inter");
	const fontSizeRaw = font.size ?? font.fontSize ?? 48;
	const fontSize = typeof fontSizeRaw === "number" ? fontSizeRaw : Number(fontSizeRaw);
	const color = String(font.color || "#ffffff");

	let backgroundColor = "rgba(0, 0, 0, 0.7)";
	if (typeof bg.color === "string" && bg.color.length > 0) {
		backgroundColor = bg.color;
	} else if (typeof font.background === "string") {
		backgroundColor = font.background;
	}

	const position = shotstackClipPositionToSubtitleVertical(stClipPosition);
	const highlightColor =
		activeFont.color != null && String(activeFont.color) !== ""
			? String(activeFont.color)
			: "#efbf04";

	return {
		fontFamily,
		fontSize: Number.isFinite(fontSize) ? fontSize : 48,
		color,
		backgroundColor,
		position,
		highlightColor,
		upcomingColor: color,
	};
}

function openReelCaptionStyleToShotstack(raw?: string): string {
	const s = String(raw || "karaoke").toLowerCase();
	if (s === "word-highlight") return "highlight";
	return s;
}

function deepCloneShotstackClip(clip: ShotstackClip): ShotstackClip {
	return JSON.parse(JSON.stringify(clip)) as ShotstackClip;
}

/**
 * Narration metadata (`__CFS_NARRATION_<track>_<clip>`) written at the place
 * each narration clip has in this save. The import keeps it on the clip's
 * record (`rawClipData[id].narration`); a record made before it did is matched
 * to last save's entries by its script and voice. The narration step after
 * the save finds it there, so an unchanged script reuses its hosted audio.
 */
function writeNarrationAtFinalPlaces(
	edit: ShotstackEdit,
	tracks: ShotstackTrack[],
	rawClipData: Record<string, any>,
	previousMerge: unknown,
): void {
	const previous: NarrationMergeMeta[] = [];
	if (Array.isArray(previousMerge)) {
		for (const entry of previousMerge as Array<{ find?: unknown }>) {
			const at = narrationMetaPosition(entry?.find);
			const meta = at ? readNarrationMeta({ merge: [entry] }, at.trackIndex, at.clipIndex) : null;
			if (meta) previous.push(meta);
		}
	}
	tracks.forEach((track, ti) => {
		(track.clips ?? []).forEach((clip, ci) => {
			const id = (clip as Record<string, unknown>).id;
			const raw = typeof id === "string" ? rawClipData[id] : undefined;
			if (!raw) return;
			let meta = raw.narration as NarrationMergeMeta | undefined;
			if (!meta && typeof raw.ttsText === "string" && raw.ttsText) {
				meta = previous.find(
					(m) => m.text === raw.ttsText && (raw.voiceId === undefined || m.localVoice === raw.voiceId || m.voice === raw.voiceId),
				);
			}
			if (meta) writeNarrationMeta(edit as never, ti, ci, meta);
		});
	});
}

/**
 * What the editor shows for a caption with no words of its own
 * (CaptionSourceOnly): the script of the text-to-speech clip its
 * `alias://` source names, else a label saying where it comes from.
 */
function sourceOnlyCaptionText(edit: ShotstackEdit, src: string, resolve: (v: unknown) => string): string {
	const alias = /^alias:\/\/(.+)$/i.exec(src.trim())?.[1];
	if (alias) {
		for (const track of edit.timeline?.tracks ?? []) {
			for (const clip of track.clips ?? []) {
				if ((clip as Record<string, unknown>).alias !== alias) continue;
				const text = clip.asset?.type === "text-to-speech" ? resolve(clip.asset.text).trim() : "";
				if (text) return text;
			}
		}
		return `Captions from ${alias}`;
	}
	return "Captions from a subtitle file";
}

/** Infer merge field types (text, image, video) from how tokens are used in ShotStack assets. */
function inferMergeTypes(
	merge: Array<{ find: string; replace: string }> | undefined,
	stTracks: ShotstackTrack[],
): Array<{ find: string; replace: string; type?: "text" | "image" | "video" }> | undefined {
	if (!merge || merge.length === 0) return merge;

	// Build a map: MERGE_KEY → "text" | "image" | "video"
	const keyUsage = new Map<string, "text" | "image" | "video">();

	for (const track of stTracks) {
		for (const clip of track.clips) {
			const asset = clip.asset;
			if (!asset) continue;
			const assetType = (asset.type || "").toLowerCase();

			const checkField = (val: unknown, fieldContext: "src" | "text") => {
				if (typeof val !== "string") return;
				const regex = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
				let m: RegExpExecArray | null;
				while ((m = regex.exec(val)) !== null) {
					const key = m[1].toUpperCase();
					if (keyUsage.has(key)) continue;
					if (fieldContext === "src") {
						keyUsage.set(key, assetType === "image" || assetType === "svg" || assetType === "luma" ? "image" : "video");
					} else {
						keyUsage.set(key, "text");
					}
				}
			};

			checkField(asset.src, "src");
			checkField(asset.text, "text");
			checkField(asset.html, "text");
		}
	}

	return merge.map((m) => ({
		...m,
		type: keyUsage.get(m.find.toUpperCase()) ?? "text",
	}));
}

/**
 * Apply programmatic style overrides from merge entries to ShotStack assets.
 *
 * ShotStack templates embed a __CFS_INPUT_SCHEMA in their merge array that
 * defines UI inputs (font family, size, color, background, inset, etc.).
 * Each input has an `id` (e.g. "nameFontFamily") whose value is stored in the
 * merge array, and a `mergeField` (e.g. "AD_APPLE_NOTES_TITLE_FONT_FAMILY")
 * that names the template variable.
 *
 * Unlike text content (which uses {{ KEY }} tokens), style fields are applied
 * programmatically: the generator reads the merge values and patches asset
 * properties by matching clip aliases.  We replicate that logic here so the
 * OpenReel editor sees the correct styles at conversion time.
 */
function applyStyleMergeOverrides(
	edit: ShotstackEdit,
	mergeMap: Map<string, string>,
): void {
	if (!edit.merge || !edit.timeline?.tracks) return;

	// Build a case-insensitive values map from all merge entries
	const vals = new Map<string, string>();
	for (const m of edit.merge) {
		if (m.find && m.replace != null) {
			vals.set(m.find, m.replace);
			vals.set(m.find.toUpperCase(), m.replace);
		}
	}

	// Helper: look up a value by multiple key variants
	function v(primary: string, ...fallbacks: string[]): string | undefined {
		const keys = [primary, ...fallbacks];
		for (const k of keys) {
			const val = vals.get(k) ?? vals.get(k.toUpperCase());
			if (val !== undefined && val !== "") return val;
		}
		return undefined;
	}

	function numV(primary: string, ...fallbacks: string[]): number | undefined {
		const raw = v(primary, ...fallbacks);
		if (raw === undefined) return undefined;
		const n = Number(raw);
		return Number.isFinite(n) ? n : undefined;
	}

	// Parse __CFS_INPUT_SCHEMA for field→property mappings
	interface InputField {
		id: string;
		type: string;
		mergeField?: string;
		default?: unknown;
	}
	let inputSchema: InputField[] = [];
	for (const m of edit.merge) {
		if (m.find === "__CFS_INPUT_SCHEMA" && m.replace) {
			try {
				inputSchema = JSON.parse(m.replace);
			} catch {
				/* ignore parse failures */
			}
			break;
		}
	}

	// Build alias→clip lookup from all tracks
	// Check both clip-level alias and asset-level alias (social media
	// templates like ad-twitter/ad-facebook put aliases on the asset).
	const clipsByAlias = new Map<string, ShotstackClip[]>();
	for (const track of edit.timeline.tracks) {
		for (const clip of track.clips) {
			const clipAlias = (clip as Record<string, unknown>).alias as string | undefined;
			const assetAlias = clip.asset ? (clip.asset as Record<string, unknown>).alias as string | undefined : undefined;
			const a = clipAlias || assetAlias;
			if (a) {
				const arr = clipsByAlias.get(a) || [];
				arr.push(clip);
				clipsByAlias.set(a, arr);
			}
		}
	}

	// Build a map: mergeField → { property, inputId, value }
	// Property is inferred from the input field's id suffix.
	interface StyleOverride {
		property: "fontFamily" | "fontSize" | "fontColor" | "fontWeight" | "fontStyle" | "insetX" | "background";
		value: string;
		mergeField?: string;
	}

	const overridesByMergePrefix = new Map<string, StyleOverride[]>();

	for (const field of inputSchema) {
		const value = v(field.id, field.mergeField || "");
		if (value === undefined) continue;

		const idLower = field.id.toLowerCase();
		let property: StyleOverride["property"] | undefined;

		if (idLower.endsWith("fontfamily")) property = "fontFamily";
		else if (idLower.endsWith("fontsize")) property = "fontSize";
		else if (idLower.endsWith("color") && idLower !== "backgroundcolor") property = "fontColor";
		else if (idLower.endsWith("fontstyle")) property = "fontStyle";
		else if (idLower.endsWith("fontweight")) property = "fontWeight";
		else if (idLower.endsWith("insetx")) property = "insetX";
		else if (idLower === "backgroundcolor" || idLower === "background") property = "background";

		if (!property) continue;

		// If the field has a mergeField, use its prefix to find the target clip alias.
		// Convention: mergeField like "AD_APPLE_NOTES_TITLE_FONT_FAMILY" → strip the
		// suffix to get a prefix, then find clips whose alias shares that base.
		if (field.mergeField) {
			const mf = field.mergeField.toUpperCase();
			const arr = overridesByMergePrefix.get(mf) || [];
			arr.push({ property, value, mergeField: mf });
			overridesByMergePrefix.set(mf, arr);
		}

		// Also store by input id prefix (e.g. "name" from "nameFontFamily")
		const prefixMatch = field.id.match(/^([a-z]+?)(?:FontFamily|FontSize|FontWeight|FontStyle|Color|InsetX)$/i);
		if (prefixMatch) {
			const prefix = prefixMatch[1].toLowerCase();
			const key = `__prefix:${prefix}`;
			const arr = overridesByMergePrefix.get(key) || [];
			arr.push({ property, value });
			overridesByMergePrefix.set(key, arr);
		}
	}

	// Apply background color to timeline
	const bg = v("backgroundColor", "background");
	if (bg && edit.timeline.background) {
		edit.timeline.background = bg;
	} else if (bg && !edit.timeline.background) {
		edit.timeline.background = bg;
	}

	// For each clip, determine which overrides apply based on alias matching.
	// The input schema links input IDs to merge fields via naming conventions.
	// We use two strategies to match clips to overrides:
	// 1. The clip alias itself appears as a text content mergeField in the schema
	//    (e.g. "nameInput" has mergeField "AD_APPLE_NOTES_NAME_1" → this links
	//    "name*" prefix overrides to clips with alias "AD_APPLE_NOTES_NAME_1")
	// 2. Direct matching by merge field prefix similarity to alias

	// Build prefix→alias mapping from text/textarea input fields
	const prefixToAliases = new Map<string, string[]>();
	for (const field of inputSchema) {
		if ((field.type === "text" || field.type === "textarea") && field.mergeField) {
			const prefixMatch = field.id.match(/^([a-z]+?)(?:Input|Text)$/i);
			if (prefixMatch) {
				const prefix = prefixMatch[1].toLowerCase();
				const aliases = prefixToAliases.get(prefix) || [];
				aliases.push(field.mergeField.toUpperCase());
				prefixToAliases.set(prefix, aliases);
			}
		}
	}

	// Apply overrides to matching clips
	for (const [prefix, aliases] of prefixToAliases) {
		const overrides = overridesByMergePrefix.get(`__prefix:${prefix}`);
		if (!overrides || overrides.length === 0) continue;

		for (const alias of aliases) {
			const clips = clipsByAlias.get(alias);
			if (!clips) continue;

			for (const clip of clips) {
				const asset = clip.asset;
				if (!asset) continue;
				const font = (asset.font || {}) as Record<string, unknown>;
				let fontModified = false;

				for (const ov of overrides) {
					switch (ov.property) {
						case "fontFamily":
							font.family = ov.value;
							fontModified = true;
							break;
						case "fontSize": {
							const n = Number(ov.value);
							if (Number.isFinite(n) && n > 0) {
								font.size = n;
								fontModified = true;
							}
							break;
						}
						case "fontColor":
							font.color = ov.value;
							fontModified = true;
							break;
						case "fontWeight":
							font.weight = ov.value;
							fontModified = true;
							break;
						case "fontStyle":
							font.style = ov.value;
							fontModified = true;
							break;
						case "insetX": {
							const n = Number(ov.value);
							if (Number.isFinite(n) && n >= 0) {
								const pad = (asset.padding || {}) as Record<string, unknown>;
								pad.left = n;
								pad.right = n;
								asset.padding = pad;
								(asset as Record<string, unknown>).left = n;
								(asset as Record<string, unknown>).right = n;
							}
							break;
						}
					}
				}

				if (fontModified) {
					asset.font = font;
				}
			}
		}
	}

	// Also apply inset to all rich-text clips if a global inset is defined
	const globalInset = numV("textInsetX", "AD_APPLE_NOTES_TEXT_INSET_X");
	if (globalInset !== undefined && globalInset >= 0) {
		for (const track of edit.timeline.tracks) {
			for (const clip of track.clips) {
				const asset = clip.asset;
				if (!asset) continue;
				const type = (asset.type as string || "").toLowerCase();
				if (type === "rich-text" || type === "text") {
					const a = (clip as Record<string, unknown>).alias as string | undefined;
					if (a) {
						const pad = (asset.padding || {}) as Record<string, unknown>;
						if (pad.left === undefined) pad.left = globalInset;
						if (pad.right === undefined) pad.right = globalInset;
						asset.padding = pad;
					}
				}
			}
		}
	}
}

// ─── ShotStack → OpenReel ────────────────────────────────────────────────────

export function shotstackToOpenReel(
	edit: ShotstackEdit,
	options?: { projectName?: string; projectId?: string; onClipNotice?: ClipNoticeSink },
): ORProject {
	// A copy made for ShotStack (lib/template/portable.ts) carries the editor's
	// own fields in one merge entry: put them back before anything reads them.
	edit = fromPortableShotstack(edit);
	const notice = options?.onClipNotice ?? consoleClipNotice;
	const projectId = options?.projectId || uuidv4();
	const now = Date.now();
	const output = edit.output || {};
	const size = (output as Record<string, unknown>).size as { width?: number; height?: number } | undefined;
	const width = size?.width || 1920;
	const height = size?.height || 1080;
	const fps = (output as Record<string, unknown>).fps as number | undefined || 25;

	const mergeMap = new Map<string, string>();
	if (edit.merge) {
		for (const m of edit.merge) {
			// Only resolve tokens that have a real (non-empty) default. Entries with
			// an empty default are authoring placeholders (e.g. Bulk Generate merge
			// fields filled per CSV row), so we keep `{{ TOKEN }}` intact in the
			// editor and let it round-trip back out on save.
			if (m.find && typeof m.replace === "string" && m.replace !== "") {
				mergeMap.set(m.find.toUpperCase(), m.replace);
			}
		}
	}
	function resolveMerge(val: unknown): string {
		if (typeof val !== "string") return String(val ?? "");
		if (!val.includes("{{")) return val;
		return val.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (match, key) => {
			const resolved = mergeMap.get(key.toUpperCase());
			return resolved !== undefined ? resolved : match;
		});
	}
	function parseMergeNumber(val: unknown, fallback: number): number {
		if (typeof val === "number" && Number.isFinite(val)) return val;
		if (typeof val === "string") {
			const resolved = resolveMerge(val);
			const n = Number(resolved);
			if (Number.isFinite(n)) return n;
		}
		return fallback;
	}
	/**
	 * Resolve a text/html `background` that may be either a legacy string
	 * (e.g. "rgba(0,0,0,0.5)") or a ShotStack TextBackground object
	 * ({ color, opacity, ... }) into a CSS color string for the OpenReel side.
	 * Returns undefined when there is no usable background.
	 */
	function resolveBackground(val: unknown): string | undefined {
		if (val == null) return undefined;
		if (typeof val === "string") {
			const resolved = resolveMerge(val);
			return resolved || undefined;
		}
		if (typeof val === "object") {
			const o = val as Record<string, unknown>;
			const color = typeof o.color === "string" ? resolveMerge(o.color) : undefined;
			if (!color) return undefined;
			const opacity = typeof o.opacity === "number" ? o.opacity : undefined;
			if (opacity != null && opacity < 1) {
				// Preserve opacity as rgba so it round-trips back to a TextBackground.
				const hex = color.replace("#", "");
				if (/^[0-9a-fA-F]{6}$/.test(hex)) {
					const r = parseInt(hex.slice(0, 2), 16);
					const g = parseInt(hex.slice(2, 4), 16);
					const b = parseInt(hex.slice(4, 6), 16);
					return `rgba(${r}, ${g}, ${b}, ${opacity})`;
				}
			}
			return color;
		}
		return undefined;
	}

	// ── Pre-process: apply style merge overrides to ShotStack assets ──
	// The generator has two mechanisms:
	// 1. {{ KEY }} token substitution (handled above by resolveMerge)
	// 2. Programmatic style overrides: merge entries like nameFontFamily,
	//    nameFontSize, textColor etc. override hardcoded asset properties.
	//    These are NOT {{ }} tokens; the generator applies them by matching
	//    clip aliases to input schema fields.
	applyStyleMergeOverrides(edit, mergeMap);

	const mediaItems: ORMediaItem[] = [];
	const mediaUrlMap = new Map<string, string>();

	function getOrCreateMediaItem(src: string, assetType: string, name?: string): string {
		const existing = mediaUrlMap.get(src);
		if (existing) return existing;

		const mediaId = uuidv4();
		mediaUrlMap.set(src, mediaId);

		mediaItems.push({
			id: mediaId,
			name: name || src.split("/").pop() || "media",
			type: assetTypeToMediaType(assetType),
			fileHandle: null,
			blob: null,
			metadata: { duration: 0, width, height, sizeAssumed: true, frameRate: fps, codec: "", sampleRate: 44100, channels: 2, fileSize: 0 },
			thumbnailUrl: null,
			waveformData: null,
			originalUrl: src,
		});

		return mediaId;
	}

	const orTracks: ORTrack[] = [];
	const subtitles: ORSubtitle[] = [];
	const rawClipData: Record<string, Record<string, unknown>> = {};
	const svgClipData: Record<string, any> = {};
	const textClipData: Record<string, any> = {};
	const htmlClipData: Record<string, any> = {};
	const shapeClipData: Record<string, any> = {};
	const motionByClipId: Record<string, PendingClipMotion> = {};
	/** Editor-only clip state saved on media clips (see lib/clip/state-sideband.ts), by clip id. */
	const clipStates = new Map<string, PersistedClipState>();
	const backgroundClipData: Record<string, { presetId?: string }> = {};
	const captionSourceBySubtitleId: Record<
		string,
		{ originalClip: ShotstackClip; srtUrl?: string; srtHash?: string; sourceOnly?: CaptionSourceOnly }
	> = {};
	let maxTime = 0;
	// A background clip spanning >= 1h is the full-canvas sentinel, not content.
	const BACKGROUND_SENTINEL_SEC = 3600;

	// Saved ids are reused once each. A second clip or track carrying the same
	// one (a hand-edited file, clips copied between templates by a server-side
	// builder) gets a new id, so two clips never share the by-id side-bands.
	const usedClipIds = new Set<string>();
	const trackClaims = createTrackClaims(uuidv4);
	/** The saved name and switches of a track, over the defaults a load gives it. */
	const trackFlags = (meta: PersistedTrackMeta | undefined, defaultName: string) => ({
		name: meta?.name ?? defaultName,
		locked: meta?.locked === true,
		hidden: meta?.hidden === true,
		muted: meta?.muted === true,
		solo: false,
		...(meta ? { fromSavedMarker: true as const } : {}),
	});

	const stTracks = edit.timeline?.tracks || [];
	const clipTimings = resolveClipTimings(stTracks);
	const smartTimingByClipId: Record<string, SmartClipTiming> = {};
	for (let ti = 0; ti < stTracks.length; ti++) {
		const stTrack = stTracks[ti];

		// ShotStack allows mixed asset types on one track, but OpenReel
		// tracks are typed (video, audio, text, image, graphics).  Group
		// the clips by their resolved track type so each OpenReel track
		// contains only homogeneous clip types.
		const clipsByTrackType = new Map<
			ORTrack["type"],
			{ trackId: string; clips: ORClip[]; meta?: PersistedTrackMeta }
		>();

		// Per-ShotStack-track IDs for special clip types (text, graphics, HTML).
		// Each ShotStack track gets its own OpenReel track(s) to preserve z-ordering.
		let perTrackTextId: string | undefined;
		let perTrackGraphicsId: string | undefined;
		let perTrackHtmlId: string | undefined;
		let textTrackMeta: PersistedTrackMeta | undefined;
		let graphicsTrackMeta: PersistedTrackMeta | undefined;
		let htmlTrackMeta: PersistedTrackMeta | undefined;
		let hasTextInTrack = false;
		let hasGraphicsInTrack = false;
		let hasHtmlInTrack = false;

		for (let ci = 0; ci < stTrack.clips.length; ci++) {
			const stClip = stTrack.clips[ci];
			const savedAsset = stClip.asset || { type: "video" };
			// A file saved as a shape on a graphics row is the file again, on a row
			// of its own (claimed below under the derived marker).
			const restoredKind = misSavedMediaKind(savedAsset);
			const asset = restoredKind ? { ...savedAsset, type: restoredKind } : savedAsset;
			const assetType = (asset.type || "video").toLowerCase();
			// Re-hydrate narration: an `audio` clip carrying __CFS_NARRATION_*
			// metadata was a ShotStack text-to-speech clip swapped to hosted audio
			// at save time. Restore an editable TTS representation in the editor
			// (the persisted edit keeps the audio asset; narration-sync re-applies
			// it on the next save and de-dupes via the stored hash).
			const narrationMeta = assetType === "audio" ? readNarrationMeta(edit, ti, ci) : null;
			const timing = clipTimings[ti]?.[ci] ?? { start: resolveNumber(stClip.start, 0), length: resolveNumber(stClip.length, 5) };
			const start = timing.start;
			const length = timing.length;
			const clipEnd = start + length;
			// Exclude the full-canvas background sentinel (an SVG inserted spanning
			// 3600s so it always covers content) from the timeline length — otherwise
			// it inflates timeline.duration to 1h and forces the export path to warn
			// and clamp. Mirrors the sentinel exclusion in editorState().
			if (length < BACKGROUND_SENTINEL_SEC && clipEnd > maxTime) maxTime = clipEnd;

			if (assetType === "caption" || assetType === "rich-caption") {
				const animObj = asset.animation as Record<string, unknown> | undefined;
				const animRaw = typeof animObj?.style === "string" ? animObj.style : undefined;
				// Words now live in an inert `__CFS_CAPTION_<ti>_<ci>` merge field
				// (rich-caption assets are schema-clean). Fall back to legacy
				// inline `asset.words` for templates saved before the migration.
				const captionMetaEntry = readCaptionMeta(edit, ti, ci);
				const wordRows: Array<{ text: string; start: number; end: number }> =
					Array.isArray(captionMetaEntry?.words) && captionMetaEntry!.words!.length > 0
						? (captionMetaEntry!.words as Array<{ text: string; start: number; end: number }>)
						: Array.isArray(asset.words)
							? (asset.words as Array<{ text: string; start: number; end: number }>)
							: [];
				const animationStyle =
					wordRows.length > 0
						? shotstackCaptionStyleToOpenReel(animRaw ?? "karaoke")
						: "none";

				const style = subtitleStyleFromCaptionAsset(asset, stClip.position);
				// `offset.y` is the authoritative vertical lever for rich-caption
				// clips (the `position` string is usually absent / a no-op), so
				// derive the OpenReel position from it when present. This keeps the
				// editor's vertical selector in sync with where the caption renders.
				const clipOffsetY =
					stClip.offset && typeof stClip.offset.y === "number" ? stClip.offset.y : undefined;
				style.position = offsetYToSubtitleVertical(clipOffsetY, stClip.position);

				// Build full captionStyle from ShotStack asset for Inspector editing
				const fontObj = (asset.font || {}) as Record<string, unknown>;
				const activeObj = (asset.active || {}) as Record<string, unknown>;
				const activeFontObj = (activeObj.font || {}) as Record<string, unknown>;
				const activeStrokeObj = (activeObj.stroke || {}) as Record<string, unknown>;
				const strokeObj = (asset.stroke || {}) as Record<string, unknown>;
				const shadowObj = (asset.shadow || {}) as Record<string, unknown>;
				const bgObj = (asset.background || {}) as Record<string, unknown>;
				const padObj = (asset.padding || {}) as Record<string, unknown>;
				const displayObj = (asset.display || {}) as Record<string, unknown>;
				const alignObj = (asset.align || {}) as Record<string, unknown>;
				const borderObj = (asset.border || {}) as Record<string, unknown>;
				const styleObj = (asset.style || {}) as Record<string, unknown>;

				const captionStyle: NonNullable<ORSubtitle["captionStyle"]> = {
					font: {
						family: fontObj.family as string || fontObj.fontFamily as string || undefined,
						size: typeof fontObj.size === "number" ? fontObj.size : undefined,
						color: fontObj.color as string || undefined,
						weight: typeof fontObj.weight === "number" ? fontObj.weight : undefined,
						opacity: typeof fontObj.opacity === "number" ? fontObj.opacity : undefined,
						background: fontObj.background as string || undefined,
						backgroundOpacity: typeof fontObj.backgroundOpacity === "number" ? fontObj.backgroundOpacity : undefined,
					},
					active: {
						font: {
							color: activeFontObj.color as string || undefined,
							background: activeFontObj.background as string || undefined,
							backgroundOpacity: typeof activeFontObj.backgroundOpacity === "number" ? activeFontObj.backgroundOpacity : undefined,
						},
						stroke: {
							color: activeStrokeObj.color as string || undefined,
							width: typeof activeStrokeObj.width === "number" ? activeStrokeObj.width : undefined,
						},
					},
					stroke: {
						color: strokeObj.color as string || undefined,
						width: typeof strokeObj.width === "number" ? strokeObj.width : undefined,
						opacity: typeof strokeObj.opacity === "number" ? strokeObj.opacity : undefined,
					},
					shadow: {
						color: shadowObj.color as string || undefined,
						blur: typeof shadowObj.blur === "number" ? shadowObj.blur : undefined,
						x: typeof shadowObj.x === "number" ? shadowObj.x : undefined,
						y: typeof shadowObj.y === "number" ? shadowObj.y : undefined,
					},
					background: {
						color: bgObj.color as string || undefined,
						padding: typeof bgObj.padding === "number" ? bgObj.padding : undefined,
						borderRadius: typeof bgObj.borderRadius === "number" ? bgObj.borderRadius : undefined,
						opacity: typeof bgObj.opacity === "number" ? bgObj.opacity : undefined,
					},
					padding: {
						top: typeof padObj.top === "number" ? padObj.top : undefined,
						right: typeof padObj.right === "number" ? padObj.right : undefined,
						bottom: typeof padObj.bottom === "number" ? padObj.bottom : undefined,
						left: typeof padObj.left === "number" ? padObj.left : undefined,
					},
					animation: {
						style: animRaw || (animObj?.style as string) || undefined,
						direction: (animObj?.direction as string) || undefined,
					},
					display: {
						wordsPerLine: typeof displayObj.wordsPerLine === "number" ? displayObj.wordsPerLine : undefined,
						lines: typeof displayObj.lines === "number" ? displayObj.lines : undefined,
					},
					align: {
						vertical:
							(alignObj.vertical as string) ||
							(style.position === "center" ? "middle" : style.position) ||
							undefined,
						horizontal: alignObj.horizontal as string || undefined,
						// Free-drag placement: import a CUSTOM clip offset as a 0..1 fraction so
						// the editor shows/drags the exact position. Clean preset offsets stay on
						// the position-enum path (keeps top/center/bottom semantics intact for
						// existing templates). Block-level: shared across all chunks below.
						...(isPresetCaptionOffset(stClip.offset)
							? {}
							: shotstackOffsetToCaptionAlign(stClip.offset)),
					},
					border: {
						width: typeof borderObj.width === "number" ? borderObj.width : undefined,
						radius: typeof borderObj.radius === "number" ? borderObj.radius : undefined,
						color: borderObj.color as string || undefined,
						opacity: typeof borderObj.opacity === "number" ? borderObj.opacity : undefined,
					},
					textTransform: styleObj.textTransform as string || undefined,
				};

				// Chunking config: split words into groups for readable multi-line display
				const wordsPerLine = (captionStyle.display?.wordsPerLine) || 4;
				const linesToShow = (captionStyle.display?.lines) || 2;
				const chunkSize = wordsPerLine * linesToShow; // words per subtitle segment

				// All chunks from this one ShotStack clip belong to one caption "block"
				// so block-level placement can move them together and they regroup into
				// a single clip on export.
				const captionGroupId = uuidv4();

				// Preserve the SRT URL/hash so export can re-emit a schema-valid
				// `src` even if the async SRT-upload save step is skipped or the
				// caption's track/clip index drifts (which would orphan the
				// index-keyed `__CFS_CAPTION_*` / `CAPTION_SRT_*` merge fields).
				const capturedSrtUrl =
					(typeof captionMetaEntry?.srtUrl === "string" && captionMetaEntry.srtUrl) ||
					(typeof asset.src === "string" && /^https?:\/\//i.test(asset.src)
						? asset.src
						: "") ||
					"";
				const capturedSrtHash =
					typeof captionMetaEntry?.srtHash === "string" ? captionMetaEntry.srtHash : "";
				const captionSource = {
					originalClip: deepCloneShotstackClip(stClip),
					...(capturedSrtUrl ? { srtUrl: capturedSrtUrl } : {}),
					...(capturedSrtHash ? { srtHash: capturedSrtHash } : {}),
				};

				if (wordRows.length > 0) {
					const wordsAbsolute = wordRows.map((w) => ({
						text: w.text,
						startTime: start + (w.start ?? 0),
						endTime: start + (w.end ?? 0),
					}));

					// The subtitles the editor saved, each with its own words and span;
					// otherwise (a template from elsewhere, or saved before the save
					// wrote them) whole cues one by one, or else groups of chunkSize words.
					const savedCues =
						savedCaptionCues(captionMetaEntry, wordsAbsolute.length) ??
						cuesFromWholeCueRows(captionMetaEntry, wordRows);
					const chunks: Array<{ words: typeof wordsAbsolute; start: number; end: number }> = [];
					if (savedCues) {
						let next = 0;
						for (const cue of savedCues) {
							chunks.push({
								words: wordsAbsolute.slice(next, next + cue.words),
								start: start + cue.start,
								end: start + cue.end,
							});
							next += cue.words;
						}
					} else {
						for (let ci = 0; ci < wordsAbsolute.length; ci += chunkSize) {
							const words = wordsAbsolute.slice(ci, ci + chunkSize);
							if (words.length === 0) continue;
							chunks.push({ words, start: words[0].startTime, end: words[words.length - 1].endTime });
						}
					}

					for (const { words: chunk, start: chunkStart, end: chunkEnd } of chunks) {
						const subtitleId = uuidv4();

						subtitles.push({
							id: subtitleId,
							text: joinCaptionWords(chunk.map((w) => w.text)),
							startTime: chunkStart,
							endTime: chunkEnd,
							style: { ...style, wordsPerLine, linesToShow },
							words: chunk,
							animationStyle,
							captionStyle,
							captionGroupId,
						});
						captionSourceBySubtitleId[subtitleId] = captionSource;
					}
				} else if (asset.text) {
					const fullText = String(asset.text);
					if (fullText.trim().length > 0) {
						const subtitleId = uuidv4();
						subtitles.push({
							id: subtitleId,
							text: fullText,
							startTime: start,
							endTime: clipEnd,
							style: { ...style, wordsPerLine, linesToShow },
							animationStyle,
							captionStyle,
							captionGroupId,
						});
						captionSourceBySubtitleId[subtitleId] = captionSource;
					}
				} else if (typeof asset.src === "string" && asset.src.trim() !== "") {
					// Sourced from another clip or a subtitle file, with no words here:
					// it used to make no caption at all, and the save dropped it.
					const subtitleId = uuidv4();
					subtitles.push({
						id: subtitleId,
						text: sourceOnlyCaptionText(edit, asset.src, resolveMerge),
						startTime: start,
						endTime: clipEnd,
						style: { ...style, wordsPerLine, linesToShow },
						animationStyle,
						captionStyle,
						captionGroupId,
					});
					captionSourceBySubtitleId[subtitleId] = { ...captionSource, sourceOnly: { start, end: clipEnd } };
				}
				continue;
			}

			// Honor a stable clip id when the ShotStack clip carries one (e.g. Bulk
			// Generate stamps SVG clips with an id so its `__OPENREEL_EXT__`
			// svgAnimations entry maps back to the imported clip). Falls back to a
			// fresh uuid for the common case where clips have no id.
			const stClipId = (stClip as Record<string, unknown>).id;
			const clipId =
				typeof stClipId === "string" && stClipId && !usedClipIds.has(stClipId)
					? stClipId
					: uuidv4();
			usedClipIds.add(clipId);
			if (timing.smart) smartTimingByClipId[clipId] = { ...timing.smart, at: start, len: length };
			const pendingMotion = readClipMotion(stClip as unknown as Record<string, unknown>);
			if (pendingMotion) motionByClipId[clipId] = pendingMotion;
			const persistedState = readClipState(stClip as unknown as Record<string, unknown>);
			if (persistedState) clipStates.set(clipId, persistedState);

			console.log(`[ShotStack→OR] Track ${ti}, clip: type="${assetType}", src="${(asset.src as string || "").slice(0, 80)}", text="${(asset.text as string || "").slice(0, 40)}", html="${(asset.html as string || "").slice(0, 40)}", position="${stClip.position || ""}", offset=${JSON.stringify(stClip.offset || {})}, w=${stClip.width ?? asset.width ?? "?"}, h=${stClip.height ?? asset.height ?? "?"}, scale=${stClip.scale ?? 1}`);

			if (assetType === "svg") {
				if (!perTrackGraphicsId) {
					const claimed = trackClaims.claim(stClip as Record<string, unknown>);
					perTrackGraphicsId = claimed.id;
					graphicsTrackMeta = claimed.meta;
				}
				svgClipData[clipId] = {
					svgSrc: asset.src,
					startTime: start,
					duration: length,
					trackId: perTrackGraphicsId,
					position: positionToXY(stClip.position, stClip.offset),
					positionAnchor: (stClip.position as string) || "center",
					scale: stClip.scale || 1,
					opacity: stClip.opacity ?? 1,
					rotation: ((stClip.transform as any)?.rotate?.angle as number) ?? 0,
					keyframes: persistedState?.keyframes,
					// Store clip dimensions so the host can compute proper
					// non-uniform scaling (e.g., a 1000×40 viewBox SVG that
					// should render at 900×50 on screen).
					clipWidth: resolveNumber(stClip.width as number, 0),
					clipHeight: resolveNumber(stClip.height as number, 0),
					canvasWidth: width,
					canvasHeight: height,
					originalAsset: { ...asset },
					originalClip: { ...stClip, asset: undefined },
					originalTrackIndex: ti,
				};
				hasGraphicsInTrack = true;
				continue;
			}

			if (assetType === "shape") {
				const shapeType = (asset.shape as string) || "rectangle";
				const fillColor = resolveMerge((asset.fill as any)?.color) || "#cccccc";
				// The fill's own see-through (a PowerPoint darkening layer at 53 %), apart from the clip's opacity.
				const rawFillOpacity = (asset.fill as any)?.opacity;
				const fillOpacity = typeof rawFillOpacity === "number" && rawFillOpacity >= 0 && rawFillOpacity < 1 ? rawFillOpacity : undefined;
				const strokeColor = (asset.stroke as any)?.color ? resolveMerge((asset.stroke as any).color) : undefined;
				const strokeWidth = (asset.stroke as any)?.width || 0;
				const cornerRadius = (asset.rectangle as any)?.cornerRadius ?? (asset.circle as any)?.radius ?? 0;
				if (!perTrackGraphicsId) {
					const claimed = trackClaims.claim(stClip as Record<string, unknown>);
					perTrackGraphicsId = claimed.id;
					graphicsTrackMeta = claimed.meta;
				}

				// The anchor as written. This used to turn `top` or `bottom` plus a
				// small x offset into `topLeft` and friends, which the reader then
				// matched in lowercase only, so the editor saw no change while the
				// saved file gained a corner anchor.
				const correctedPosition = (stClip.position as string) || "center";

				const rectMeta = asset.rectangle as Record<string, any> | undefined;
				const circleMeta = asset.circle as Record<string, any> | undefined;
				const shapeW = resolveNumber(
					stClip.width as number,
					resolveNumber(asset.width as number,
						resolveNumber(rectMeta?.width, resolveNumber(circleMeta?.radius, 100)))
				);
				const shapeH = resolveNumber(
					stClip.height as number,
					resolveNumber(asset.height as number,
						resolveNumber(rectMeta?.height, resolveNumber(circleMeta?.radius, 100)))
				);

				shapeClipData[clipId] = {
					shapeType,
					fillColor,
					...(fillOpacity != null ? { fillOpacity } : {}),
					strokeColor,
					strokeWidth,
					cornerRadius,
					width: shapeW,
					height: shapeH,
					startTime: start,
					duration: length,
					trackId: perTrackGraphicsId,
					position: positionToXY(correctedPosition, stClip.offset),
					positionAnchor: correctedPosition,
					originalShotStackPosition: (stClip.position as string) || "center",
					originalShotStackOffset: stClip.offset ? { ...stClip.offset as Record<string, number> } : undefined,
					canvasWidth: width,
					canvasHeight: height,
					scale: stClip.scale || 1,
					opacity: stClip.opacity ?? 1,
					rotation: ((stClip.transform as any)?.rotate?.angle as number) ?? 0,
					keyframes: persistedState?.keyframes,
					originalAsset: { ...asset },
					originalClip: { ...stClip, asset: undefined },
					originalTrackIndex: ti,
				};
				hasGraphicsInTrack = true;
				continue;
			}

			if (assetType === "html") {
				if (!perTrackHtmlId) {
					const claimed = trackClaims.claim(stClip as Record<string, unknown>);
					perTrackHtmlId = claimed.id;
					htmlTrackMeta = claimed.meta;
				}
				const htmlMediaId = uuidv4();
				const htmlW = resolveNumber(asset.width as number, 800);
				const htmlH = resolveNumber(asset.height as number, 200);
				htmlClipData[clipId] = {
					html: resolveMerge(asset.html) || "",
					css: resolveMerge(asset.css) || "",
					width: htmlW,
					height: htmlH,
					background: resolveBackground(asset.background) || "transparent",
					startTime: start,
					duration: length,
					trackId: perTrackHtmlId,
					mediaId: htmlMediaId,
					position: positionToXY(stClip.position, stClip.offset),
					scale: stClip.scale || 1,
					opacity: stClip.opacity ?? 1,
					originalAsset: { ...asset },
					originalClip: { ...stClip, asset: undefined },
					originalTrackIndex: ti,
				};
				mediaItems.push({
					id: htmlMediaId,
					name: `HTML Clip`,
					type: "image",
					fileHandle: null,
					blob: null,
					isPlaceholder: true,
					metadata: { duration: 0, width: htmlW, height: htmlH, frameRate: 0, codec: "", sampleRate: 0, channels: 0, fileSize: 0 },
					thumbnailUrl: null,
					waveformData: null,
				});
				hasHtmlInTrack = true;
				continue;
			}

			if (assetType === "title" || assetType === "text" || assetType === "rich-text") {
				if (!perTrackTextId) {
					const claimed = trackClaims.claim(stClip as Record<string, unknown>);
					perTrackTextId = claimed.id;
					textTrackMeta = claimed.meta;
				}

				let textPosition = positionToXY(stClip.position, stClip.offset);
				let textMaxWidth: number | undefined;
				let textAlign: string = "center";
				let verticalAlign: string = "middle";
				let absolutePosition = false;
				const stLineHeight = (asset.style as any)?.lineHeight;

				// Extract clip-level width for text wrapping
				const clipW = resolveNumber(stClip.width as number, asset.width as number || 0);

				if (assetType === "rich-text" || assetType === "title") {
					const padding = asset.padding as { left?: number; top?: number; right?: number } | number | undefined;
					const assetLeft = asset.left as number | undefined;
					const assetTop = asset.top as number | undefined;
					const assetRight = asset.right as number | undefined;
					const clipH = resolveNumber(stClip.height as number, asset.height as number || 0);

					let pixelLeft: number | undefined;
					let pixelTop: number | undefined;

					// Check explicit left/top first (these are written by our
					// save path and represent the user's saved position).
					if (assetLeft != null && assetTop != null) {
						pixelLeft = assetLeft;
						pixelTop = assetTop;
						if (assetRight != null) {
							textMaxWidth = Math.max(50, width - assetLeft - assetRight);
						} else if (clipW > 0) {
							textMaxWidth = clipW;
						}
					} else if (typeof padding === "number") {
						// Fallback: uniform padding (original template format)
						pixelLeft = padding;
						pixelTop = padding;
						textMaxWidth = Math.max(50, width - padding * 2);
					} else if (padding && typeof padding === "object") {
						// Fallback: object padding (original template format)
						pixelLeft = padding.left ?? 0;
						pixelTop = padding.top ?? 0;
						const padRight = padding.right ?? padding.left ?? 0;
						textMaxWidth = Math.max(50, width - (pixelLeft ?? 0) - padRight);
					}

					if (pixelLeft != null && pixelTop != null) {
						textPosition = { x: pixelLeft / width, y: pixelTop / height };
						absolutePosition = true;
						console.log(`[DEBUG Import] ${assetType} clip: pixelLeft=${pixelLeft} pixelTop=${pixelTop} width=${width} height=${height} padding=`, padding, `assetLeft=${assetLeft} assetTop=${assetTop} → textPosition=`, textPosition);
					}

					// Absolute-positioned text defaults: use 'left' alignment,
					// 'center' for relative-positioned clips
					if (absolutePosition) {
						textAlign = "left";
						verticalAlign = "top";
					} else if (assetType === "rich-text") {
						verticalAlign = "top";
					}
				}

				// If no maxWidth set yet, use clip width if available
				if (!textMaxWidth && clipW > 0) {
					textMaxWidth = clipW;
				}

				// Read alignment from asset for all text types:
				// - TextAsset: asset.align (string), asset.verticalAlign (string)
				// - RichTextAsset: asset.align (string | {horizontal, vertical})
				// - TitleAsset: no alignment properties (stays center/middle default)
				const assetAlign = asset.align as string | { horizontal?: string; vertical?: string } | undefined;
				if (typeof assetAlign === "string") {
					textAlign = assetAlign;
				} else if (assetAlign && typeof assetAlign === "object") {
					if (assetAlign.horizontal) textAlign = assetAlign.horizontal;
					if (assetAlign.vertical) verticalAlign = assetAlign.vertical === "center" ? "middle" : assetAlign.vertical;
				}
				// TextAsset has verticalAlign at the root level
				const assetVerticalAlign = asset.verticalAlign as string | undefined;
				if (assetVerticalAlign) {
					// ShotStack uses "center", OpenReel uses "middle"
					verticalAlign = assetVerticalAlign === "center" ? "middle" : assetVerticalAlign;
				}
				// Also check asset.alignment (alternative ShotStack property)
				if (typeof asset.alignment === "string" && (asset.alignment as string).length > 0) {
					textAlign = asset.alignment as string;
				}
				// Check asset.style.textAlign
				const assetStyle = asset.style as Record<string, unknown> | undefined;
				if (typeof assetStyle?.textAlign === "string") {
					textAlign = assetStyle.textAlign as string;
				}
				// Also check font.alignment for legacy templates
				const fontObj = asset.font as Record<string, unknown> | undefined;
				if (fontObj?.alignment && typeof fontObj.alignment === "string") {
					textAlign = fontObj.alignment as string;
				}

				const font = asset.font as Record<string, unknown> | undefined;

				// Extract rotation from ShotStack transform (same logic as regular clips)
				const textStTransform = stClip.transform as { rotate?: { angle?: number } } | undefined;
				const textRotation = textStTransform?.rotate?.angle || 0;

				// Extract background color from asset (string or TextBackground object)
				const textBgColor = resolveBackground(asset.background);

				// Resolve font properties with fallbacks for title assets
				// that store fontFamily/fontSize/fontWeight/fill directly
				// on the asset instead of in a nested font object.
				const resolvedFontFamily =
					resolveMerge(font?.family ?? font?.fontFamily) ||
					resolveMerge(asset.fontFamily) ||
					"Inter";
				const resolvedFontSize = parseMergeNumber(
					font?.size ?? font?.fontSize ?? asset.fontSize,
					48,
				);
				const resolvedFontWeight =
					resolveMerge(font?.weight ?? asset.fontWeight) || "normal";
				const resolvedFontStyle =
					resolveMerge(font?.style ?? asset.fontStyle) || "normal";
				// Color: try font.color, then asset.fill (used by title assets
				// as a string like "#000000" — not the object form used by shapes),
				// then fall back to black (most readable default).
				const fillAsColor = typeof asset.fill === "string" ? asset.fill : undefined;
				const resolvedColor =
					resolveMerge(font?.color) ||
					(fillAsColor ? resolveMerge(fillAsColor) : "") ||
					"#000000";

				// Import text animation from ShotStack asset (e.g. typewriter)
				const stTextAnim = asset.animation as {
					preset?: string;
					duration?: number;
					style?: string;
					unit?: "character" | "word" | "line";
					stagger?: number;
					inDuration?: number;
					outDuration?: number;
				} | undefined;
				let textAnimationData: Record<string, unknown> | undefined;
				if (stTextAnim?.preset) {
					const animDuration = typeof stTextAnim.duration === "number"
						? stTextAnim.duration
						: typeof stTextAnim.inDuration === "number"
							? stTextAnim.inDuration
							: length * 0.8;
					textAnimationData = {
						preset: stTextAnim.preset,
						inDuration: Math.min(animDuration, length),
						outDuration:
							typeof stTextAnim.outDuration === "number" ? stTextAnim.outDuration : 0,
						params: { easing: "linear" as const },
						...(stTextAnim.unit ? { unit: stTextAnim.unit } : {}),
						...(typeof stTextAnim.stagger === "number"
							? { stagger: stTextAnim.stagger }
							: {}),
					};
				}

				// A title saved with no text at all is kept empty and said, not
				// filled in with "Text": an image dropped on a text row was saved
				// this way (lib/media/drop-plan.ts), and the made-up word then
				// saved over it and looked like a title someone wrote.
				if (typeof asset.text !== "string" && !(typeof asset.html === "string" && asset.html !== "")) {
					const row = readTrackMeta(stClip as unknown as Record<string, unknown>)?.name ?? `row ${ti + 1}`;
					notice({
						kind: "title-without-text",
						clipId,
						message: `A title on "${row}" at ${start}s was saved with no text. It is kept empty instead of being filled in with "Text". If something else belonged there (an image dropped on a text row was saved this way until 2026-11-20), it was not saved with the template.`,
					});
				}
				textClipData[clipId] = {
					// The resolved value, not the token: that is the fallback, and it is
					// what the canvas has to render. `mergeKey` carries the binding.
					text: resolveMerge(asset.text || asset.html || ""),
					mergeKey:
						readClipMergeKey(stClip as unknown as Record<string, unknown>) ??
						wholeMergeKey(asset.text || asset.html) ??
						undefined,
					// A title is a prime `fill` / end-anchored clip (lower-third across
					// the whole video, CTA on the last five seconds), so its policy has
					// to survive the round-trip just like a media clip's.
					timing:
						readClipTiming(stClip as unknown as Record<string, unknown>) ?? undefined,
					startTime: start,
					duration: length,
					trackId: perTrackTextId,
					position: textPosition,
					absolutePosition,
					// Placed by the composer's layout: the reflow leaves it alone.
					pinned: (stClip as unknown as Record<string, unknown>).openreelLayout === "zone",
					scale: stClip.scale || 1,
					opacity: stClip.opacity ?? 1,
					rotation: textRotation,
					fontFamily: resolvedFontFamily,
					fontSize: resolvedFontSize,
					fontWeight: resolvedFontWeight,
					fontStyle: resolvedFontStyle,
					color: resolvedColor,
					backgroundColor: textBgColor,
					textAlign,
					verticalAlign,
					lineHeight: typeof stLineHeight === "number" ? stLineHeight : undefined,
					maxWidth: textMaxWidth,
					animation: textAnimationData,
					keyframes: persistedState?.keyframes,
					originalAsset: { ...asset },
					originalClip: { ...stClip, asset: undefined },
					originalTrackIndex: ti,
				};
				hasTextInTrack = true;
				continue;
			}

			// Resolve track type per-clip so mixed tracks get split properly. A
			// background is written as an ordinary image, so only its marker
			// distinguishes it from footage stills.
			const backgroundMeta = readBackgroundClipMeta(
				stClip as unknown as Record<string, unknown>,
			);
			const resolvedTrackType: ORTrack["type"] = backgroundMeta
				? "background"
				: assetTypeToTrackType(assetType);
			// The restored file takes the row the save would have given it, so
			// the graphics row it was on keeps its id.
			const savedRow = restoredKind ? readTrackMeta(stClip as unknown as Record<string, unknown>) : undefined;
			const claimFrom: Record<string, unknown> = savedRow
				? { ...stClip, [TRACK_META_KEY]: trackMetaFor(ownRowMeta(savedRow, resolvedTrackType)) }
				: (stClip as Record<string, unknown>);
			if (restoredKind) {
				notice({
					kind: "media-restored",
					clipId,
					message: `${aMedia(restoredKind).replace(/^a/, "A")} on "${savedRow?.name ?? `row ${ti + 1}`}" had been saved as a shape (it was dropped on a graphics row before 2026-11-20). It is ${aMedia(restoredKind)} again, on a row of its own.`,
				});
			}
			if (!clipsByTrackType.has(resolvedTrackType)) {
				const claimed = trackClaims.claim(claimFrom);
				clipsByTrackType.set(resolvedTrackType, {
					trackId: claimed.id,
					clips: [],
					meta: claimed.meta,
				});
			}
			const bucket = clipsByTrackType.get(resolvedTrackType)!;

			const rawSrc = asset.src as string | undefined;
			const resolvedSrc = rawSrc ? resolveMerge(rawSrc) : undefined;
			// A src still holding a `{{ merge }}` token (empty/unknown default) has no
			// real URL yet — treat it as a placeholder rather than trying to load the
			// token as a URL. The raw token stays in originalAsset for export.
			const srcIsMergeToken =
				typeof resolvedSrc === "string" && resolvedSrc.includes("{{");
			const src = srcIsMergeToken ? undefined : resolvedSrc;
			const mediaId = src
				? getOrCreateMediaItem(src, assetType)
				: uuidv4();

			if (!src && (assetType === "text-to-speech")) {
				mediaItems.push({
					id: mediaId,
					name: String(asset.text || "TTS Audio").slice(0, 50),
					type: "audio",
					fileHandle: null,
					blob: null,
					isPlaceholder: true,
					metadata: { duration: length, width: 0, height: 0, frameRate: 0, codec: "", sampleRate: 44100, channels: 2, fileSize: 0 },
					thumbnailUrl: null,
					waveformData: null,
				});
			}

			// Create placeholder media for image/video clips with empty or
			// merge-token src (e.g. an image/video merge field with no default value).
			if (!src && (assetType === "image" || assetType === "luma" || assetType === "video")) {
				const placeholderW = typeof asset.width === "number" ? asset.width : width;
				const placeholderH = typeof asset.height === "number" ? asset.height : height;
				const isVideo = assetType === "video";
				mediaItems.push({
					id: mediaId,
					name:
						(asset.alias as string) ||
						(isVideo ? "Placeholder Video" : "Placeholder Image"),
					type: isVideo ? "video" : "image",
					fileHandle: null,
					blob: null,
					isPlaceholder: true,
					metadata: { duration: isVideo ? length : 0, width: placeholderW, height: placeholderH, frameRate: 0, codec: "", sampleRate: 0, channels: 0, fileSize: 0 },
					thumbnailUrl: null,
					waveformData: null,
				});
			}

			const pos = positionToXY(stClip.position, stClip.offset);

			// Extract ShotStack transform properties (rotate, flip)
			const stTransform = stClip.transform as { rotate?: { angle?: number }; flip?: { horizontal?: boolean; vertical?: boolean }; skew?: unknown } | undefined;
			const stRotation = stTransform?.rotate?.angle || 0;
			const flipH = stTransform?.flip?.horizontal ? -1 : 1;
			const flipV = stTransform?.flip?.vertical ? -1 : 1;
			const baseScaleX = (stClip.scale || 1) * flipH;
			const baseScaleY = (stClip.scale || 1) * flipV;

			// For image assets with asset-level left/top positioning (e.g. profile
			// images in social media templates), compute absolute position and scale
			// from the pixel coordinates and dimensions on the asset.
			// OpenReel uses center-origin coordinates: (0,0) = canvas center.
			// ShotStack asset left/top are from the canvas top-left corner.
			let clipPos = { x: pos.x * width, y: pos.y * height };
			let clipScaleX = baseScaleX;
			let clipScaleY = baseScaleY;
			let clipAnchor = { x: 0.5, y: 0.5 };
			if (
				assetType === "image" &&
				!stClip.position &&
				typeof asset.left === "number" &&
				typeof asset.top === "number"
			) {
				const imgW = typeof asset.width === "number" ? asset.width : 0;
				const imgH = typeof asset.height === "number" ? asset.height : 0;
				// Convert top-left-origin pixel coords to center-origin coords
				// and place the image center at the correct position.
				const pixelLeft = asset.left as number;
				const pixelTop = asset.top as number;
				if (imgW > 0 && imgH > 0) {
					// Position the image center at the correct location
					clipPos = {
						x: pixelLeft + imgW / 2 - width / 2,
						y: pixelTop + imgH / 2 - height / 2,
					};
					clipAnchor = { x: 0.5, y: 0.5 };
					clipScaleX = (imgW / width) * flipH;
					clipScaleY = (imgH / height) * flipV;
				} else {
					// No dimensions — just offset from center, anchor at top-left
					clipPos = {
						x: pixelLeft - width / 2,
						y: pixelTop - height / 2,
					};
					clipAnchor = { x: 0, y: 0 };
				}
			}

			const orClip: ORClip = {
				id: clipId,
				mediaId,
				trackId: bucket.trackId,
				startTime: start,
				duration: length,
				inPoint: resolveNumber(asset.trim, 0),
				outPoint: resolveNumber(asset.trim, 0) + length,
				// The saved chain is the editor's own and already includes what the
				// ShotStack filter maps to, so it replaces rather than adds.
				effects: (persistedState?.effects as ORClip["effects"] | undefined) ??
					shotstackFilterToEffects(stClip.filter as string | undefined),
				audioEffects: (persistedState?.audioEffects as ORClip["audioEffects"] | undefined) ?? [],
				transform: defaultTransform({
					position: clipPos,
					scale: { x: clipScaleX, y: clipScaleY },
					rotation: stRotation,
					anchor: clipAnchor,
					opacity: stClip.opacity ?? 1,
					...importedFit(stClip),
					...(() => {
						const zone = readClipZone(stClip as unknown as Record<string, unknown>);
						return zone ? { fitBox: zone } : {};
					})(),
				}),
				volume: typeof asset.volume === "number" ? asset.volume : 1,
				// Saved keyframes already hold the ones the ShotStack transition and
				// effect strings map to (they were derived on an earlier load).
				keyframes: (persistedState?.keyframes as ORClip["keyframes"] | undefined) ?? [
					...shotstackTransitionToKeyframes(
						stClip.transition as { in?: string; out?: string } | undefined,
						length,
						stClip.opacity ?? 1,
					),
					...shotstackEffectToKeyframes(stClip.effect as string | undefined, length),
				],
				speed: typeof asset.speed === "number" ? asset.speed : undefined,
				// `start`/`length` above are the resolved numbers this template was
				// last saved with; the policy is what re-derives them once a merge
				// row supplies a real duration.
				timing: readClipTiming(stClip as unknown as Record<string, unknown>) ?? undefined,
				// The media item keeps the resolved URL (the fallback) so preview has
				// something to show; the binding rides here.
				mergeKey:
					readClipMergeKey(stClip as unknown as Record<string, unknown>) ??
					wholeMergeKey(rawSrc) ??
					undefined,
			};

			if (persistedState) {
				const extra = orClip as ORClip & Record<string, unknown>;
				if (persistedState.fade) extra.fade = persistedState.fade;
				if (persistedState.automation) extra.automation = persistedState.automation;
				if (persistedState.blendMode) extra.blendMode = persistedState.blendMode;
				if (persistedState.blendOpacity !== undefined) extra.blendOpacity = persistedState.blendOpacity;
				if (persistedState.reversed) extra.reversed = true;
			}

			rawClipData[clipId] = {
				originalAsset: narrationMeta
					? {
							...asset,
							type: "text-to-speech",
							text: narrationMeta.text,
							...(narrationMeta.voice !== undefined ? { voice: narrationMeta.voice } : {}),
							...(narrationMeta.localVoice !== undefined ? { localVoice: narrationMeta.localVoice } : {}),
						}
					: { ...asset },
				originalClip: { ...stClip, asset: undefined },
				originalTrackIndex: ti,
				// Kept by clip, not by place: the save writes it back at wherever the
				// clip ends up (caption tracks go first, so places shift).
				...(narrationMeta ? { narration: narrationMeta } : {}),
				...(assetType === "text-to-speech" || narrationMeta ? {
					voiceId: narrationMeta?.localVoice ?? narrationMeta?.voice ?? asset.voice ?? asset.localVoice ?? undefined,
					ttsText: narrationMeta?.text ?? asset.text ?? undefined,
				} : {}),
			};

			if (backgroundMeta) {
				backgroundClipData[clipId] = { presetId: backgroundMeta.presetId };
			}

			bucket.clips.push(orClip);
		}

		// Emit one OpenReel track per resolved track type
		for (const [tType, bucket] of clipsByTrackType) {
			const suffix = clipsByTrackType.size > 1 ? ` (${tType})` : "";
			orTracks.push({
				id: bucket.trackId,
				type: tType,
				clips: bucket.clips,
				transitions: transitionsFromClipStates(bucket.clips, clipStates, uuidv4),
				...trackFlags(
					bucket.meta,
					tType === "background" ? "Background" : `Track ${ti + 1}${suffix}`,
				),
			});
		}

		// Emit per-ShotStack-track special tracks inline to preserve z-ordering.
		// Each ShotStack track that contains text/graphics/html clips gets its
		// own dedicated OpenReel track at the correct z-position.
		if (hasTextInTrack) {
			orTracks.push({
				id: perTrackTextId!,
				type: "text",
				clips: [],
				transitions: [],
				// A saved name "Captions" stays: the marker keeps it a text track
				// (isLegacyCaptionsTrack).
				...trackFlags(textTrackMeta, "Text Track"),
			});
		}
		if (hasGraphicsInTrack) {
			orTracks.push({
				id: perTrackGraphicsId!,
				type: "graphics",
				clips: [],
				transitions: [],
				...trackFlags(graphicsTrackMeta, "Graphics Track"),
			});
		}
		if (hasHtmlInTrack) {
			const htmlImageClips: ORClip[] = [];
			for (const [cid, hd] of Object.entries(htmlClipData)) {
				if (hd.trackId !== perTrackHtmlId) continue;
				htmlImageClips.push({
					id: cid,
					mediaId: hd.mediaId,
					trackId: perTrackHtmlId!,
					startTime: hd.startTime,
					duration: hd.duration,
					inPoint: 0,
					outPoint: hd.duration,
					effects: [],
					audioEffects: [],
					transform: defaultTransform({
						position: { x: hd.position.x * width, y: hd.position.y * height },
						scale: { x: hd.scale, y: hd.scale },
						opacity: hd.opacity,
						fitMode: "contain",
					}),
					volume: 1,
					keyframes: [],
				});
			}
			orTracks.push({
				id: perTrackHtmlId!,
				type: "image",
				clips: htmlImageClips,
				transitions: [],
				...trackFlags(htmlTrackMeta, "HTML Track"),
			});
		}
	}

	// A 3D object's model file: no asset names it, so its item comes from the
	// address the save wrote on the object, under the id the object names.
	const extEntry = edit.merge?.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY);
	if (typeof extEntry?.replace === "string" && extEntry.replace.includes('"object3dClips"')) {
		for (const item of modelItemsFromExtension(parseExtensions(extEntry.replace), projectId)) {
			if (!mediaItems.some((m) => m.id === item.id)) mediaItems.push(item);
		}
	}

	const result: ORProject = {
		id: projectId,
		name: options?.projectName || "Untitled",
		createdAt: now,
		modifiedAt: now,
		settings: {
			width,
			height,
			frameRate: fps,
			sampleRate: 44100,
			channels: 2,
		},
		mediaLibrary: { items: mediaItems },
		timeline: {
			tracks: orTracks,
			subtitles,
			duration: maxTime || 10,
			markers: [],
		},
		_shotstack: {
			merge: inferMergeTypes(edit.merge, stTracks),
			background: edit.timeline?.background ? resolveMerge(edit.timeline.background) : undefined,
			fonts: edit.timeline?.fonts,
			soundtrack: edit.timeline?.soundtrack,
			outputOverrides: edit.output as Record<string, unknown>,
			rawClipData,
			svgClipData,
			textClipData,
			htmlClipData,
			shapeClipData,
			backgroundClipData,
			captionSourceBySubtitleId,
			...(Object.keys(smartTimingByClipId).length ? { smartTimingByClipId } : {}),
			...(Object.keys(motionByClipId).length ? { motionByClipId } : {}),
		},
	};

	// ── Soundtrack → audio track ─────────────────────────────────────────────
	if (edit.timeline?.soundtrack?.src) {
		const stSrc = edit.timeline.soundtrack.src;
		const stVol = edit.timeline.soundtrack.volume ?? 1;
		const soundtrackMediaId = getOrCreateMediaItem(stSrc, "audio", "Soundtrack");
		const soundtrackTrackId = uuidv4();
		const soundtrackClipId = uuidv4();
		const soundtrackClip: ORClip = {
			id: soundtrackClipId,
			mediaId: soundtrackMediaId,
			trackId: soundtrackTrackId,
			startTime: 0,
			duration: maxTime || 10,
			inPoint: 0,
			outPoint: maxTime || 10,
			effects: [],
			audioEffects: [],
			transform: defaultTransform(),
			volume: typeof stVol === "number" ? stVol : 1,
			keyframes: [],
		};
		rawClipData[soundtrackClipId] = {
			_isSoundtrack: true,
			// The effect (a `fadeOut`, say) too: the save writes it back from here,
			// and without it the music stopped dead at the end.
			originalAsset: {
				type: "audio",
				src: stSrc,
				volume: stVol,
				...(edit.timeline.soundtrack.effect ? { effect: edit.timeline.soundtrack.effect } : {}),
			},
			originalClip: {},
		};
		result.timeline.tracks.push({
			id: soundtrackTrackId,
			type: "audio",
			name: "Soundtrack",
			clips: [soundtrackClip],
			transitions: [],
			locked: false,
			hidden: false,
			muted: false,
			solo: false,
		});
		result.mediaLibrary.items = mediaItems;
	}

	// ── Auto-create captions track when subtitles exist ────────────────────
	// Ensures imported templates have a proper captions track for the timeline
	if (subtitles.length > 0) {
		const hasCaptionsTrack = result.timeline.tracks.some(
			(t) => t.type === "captions"
		);
		if (!hasCaptionsTrack) {
			result.timeline.tracks.push({
				id: uuidv4(),
				type: "captions",
				name: "Captions 1",
				clips: [],
				transitions: [],
				locked: false,
				hidden: false,
				muted: false,
				solo: false,
			});
		}
	}

	// ── Migrate old-style text tracks named "Captions" → proper captions tracks ──
	// Not one rebuilt from a saved marker: that is a text track somebody named.
	for (const track of result.timeline.tracks) {
		if (isLegacyCaptionsTrack(track)) {
			(track as { type: string }).type = "captions";
		}
	}

	return result;
}

/**
 * Apply an OpenReel subtitle's styling onto a ShotStack caption asset.
 *
 * Used for BOTH caption export paths so that font size, colors, alignment, etc.
 * always round-trip. Previously the "remaining subtitles" path emitted captions
 * with no font info, so re-import defaulted them to 48px — making pipeline
 * captions look much larger in the editor than in the generated video.
 *
 * Prefers the rich `captionStyle` (Inspector / generation), falling back to the
 * basic `style` for legacy subtitles.
 */
function applySubtitleStyleToCaptionAsset(
	asset: ShotstackAsset,
	baseAsset: ShotstackAsset,
	sub: ORSubtitle,
): void {
	// Recursively drop undefined values (and any object that becomes empty) so
	// we never emit `"stroke": {}`, `"padding": {}` etc. — ShotStack rejects
	// empty style objects with "expected object, received {}" style errors.
	const compact = (obj: Record<string, unknown>): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(obj)) {
			if (v === undefined || v === null) continue;
			if (typeof v === "object" && !Array.isArray(v)) {
				const nested = compact(v as Record<string, unknown>);
				if (Object.keys(nested).length > 0) out[k] = nested;
			} else {
				out[k] = v;
			}
		}
		return out;
	};
	// Assign a compacted style object, or remove the key entirely if empty.
	const setStyle = (key: string, merged: Record<string, unknown>): void => {
		const c = compact(merged);
		if (Object.keys(c).length > 0) (asset as Record<string, unknown>)[key] = c;
		else delete (asset as Record<string, unknown>)[key];
	};

	const capStyle = sub.captionStyle;
	if (capStyle) {
		// Font
		if (capStyle.font) {
			const prevFont = (baseAsset.font || {}) as Record<string, unknown>;
			setStyle("font", {
				...prevFont,
				family: capStyle.font.family,
				size: capStyle.font.size,
				color: capStyle.font.color,
				weight: capStyle.font.weight,
				opacity: capStyle.font.opacity,
				background: capStyle.font.background,
				backgroundOpacity: capStyle.font.backgroundOpacity,
			});
		}
		// Active word
		if (capStyle.active) {
			const prevActive = (baseAsset.active || {}) as Record<string, unknown>;
			const prevActiveFont = (prevActive.font || {}) as Record<string, unknown>;
			const prevActiveStroke = (prevActive.stroke || {}) as Record<string, unknown>;
			setStyle("active", {
				...prevActive,
				font: { ...prevActiveFont, ...(capStyle.active.font || {}) },
				stroke: { ...prevActiveStroke, ...(capStyle.active.stroke || {}) },
			});
		}
		// Stroke
		if (capStyle.stroke) {
			const prevStroke = (baseAsset.stroke || {}) as Record<string, unknown>;
			setStyle("stroke", { ...prevStroke, ...capStyle.stroke });
		}
		// Shadow
		if (capStyle.shadow) {
			const prevShadow = (baseAsset.shadow || {}) as Record<string, unknown>;
			setStyle("shadow", { ...prevShadow, ...capStyle.shadow });
		}
		// Background
		if (capStyle.background) {
			const prevBg = (baseAsset.background || {}) as Record<string, unknown>;
			setStyle("background", { ...prevBg, ...capStyle.background });
		}
		// Padding
		if (capStyle.padding) {
			const prevPad = (baseAsset.padding || {}) as Record<string, unknown>;
			setStyle("padding", { ...prevPad, ...capStyle.padding });
		}
		// Animation
		if (capStyle.animation) {
			const prevAnim = (baseAsset.animation || {}) as Record<string, unknown>;
			setStyle("animation", { ...prevAnim, ...capStyle.animation });
		}
		// Display
		if (capStyle.display) {
			const prevDisplay = (baseAsset.display || {}) as Record<string, unknown>;
			setStyle("display", { ...prevDisplay, ...capStyle.display });
		}
		// Alignment. `offsetX/offsetY` are an OpenReel-only free-drag placement
		// stored on captionStyle.align; they map to the clip `offset` (handled by
		// the caller) and are NOT valid ShotStack RichTextAlignment keys, so omit them.
		if (capStyle.align) {
			const prevAlign = (baseAsset.align || {}) as Record<string, unknown>;
			const { offsetX: _ox, offsetY: _oy, ...alignRest } = capStyle.align as Record<string, unknown>;
			setStyle("align", { ...prevAlign, ...alignRest });
		}
		// Border
		if (capStyle.border) {
			const prevBorder = (baseAsset.border || {}) as Record<string, unknown>;
			setStyle("border", { ...prevBorder, ...capStyle.border });
		}
		// Text transform
		if (capStyle.textTransform) {
			const prevStyle = (baseAsset.style || {}) as Record<string, unknown>;
			setStyle("style", { ...prevStyle, textTransform: capStyle.textTransform });
		}
	} else {
		// Fallback: use basic subtitle.style for legacy subtitles without captionStyle
		const stAnim = openReelCaptionStyleToShotstack(sub.animationStyle);
		const prevAnim = (baseAsset.animation || {}) as Record<string, unknown>;
		setStyle("animation", { ...prevAnim, style: stAnim });

		if (sub.style?.highlightColor) {
			const prevActive = (baseAsset.active || {}) as Record<string, unknown>;
			const prevActiveFont = (prevActive.font || {}) as Record<string, unknown>;
			setStyle("active", {
				...prevActive,
				font: { ...prevActiveFont, color: sub.style.highlightColor },
			});
		}

		if (sub.style) {
			const prevFont = (baseAsset.font || {}) as Record<string, unknown>;
			setStyle("font", {
				...prevFont,
				family: sub.style.fontFamily,
				size: sub.style.fontSize,
				color: sub.style.color,
			});
		}

		if (sub.style?.backgroundColor) {
			const prevBg = (baseAsset.background || {}) as Record<string, unknown>;
			setStyle("background", { ...prevBg, color: sub.style.backgroundColor });
		}
	}
}

// ─── OpenReel → ShotStack ────────────────────────────────────────────────────

/** A URL a reopened template can fetch. `blob:` dies with the tab. */
function persistableMediaUrl(url: string | undefined): string {
	if (!url) return "";
	if (url.startsWith("blob:")) return "";
	return url;
}

/**
 * The src a timeline clip should be saved as.
 *
 * A prepared upscale points the clip at a short child. That child only survives
 * a reload when it carries the worker's lasting URL. If it doesn't — the job
 * errored after the swap, or the URL was never recorded — saving an empty src
 * turns the clip into a placeholder and the next open asks the user to relink
 * files that are still in the library. Fall back to the long parent and shift
 * the trim by the window that was cut out of it.
 */
function resolveClipSrc(
	project: ORProject,
	mediaItem: ORMediaItem | undefined,
	originalAsset: Record<string, unknown>,
): { src: string; trimShift: number } {
	const own = persistableMediaUrl(mediaItem?.originalUrl);
	if (own) return { src: own, trimShift: 0 };

	const lineage = mediaItem?.sourceLineage;
	if (lineage) {
		const parent = project.mediaLibrary.items.find(
			(m) => m.id === lineage.parentMediaId,
		);
		const parentUrl = persistableMediaUrl(parent?.originalUrl);
		if (parentUrl) {
			return { src: parentUrl, trimShift: lineage.windowStartSec || 0 };
		}
	}

	const fallback = originalAsset.src;
	return {
		src: typeof fallback === "string" ? persistableMediaUrl(fallback) : "",
		trimShift: 0,
	};
}

/** Drop SVG path data so a brace inside `d=""` cannot become a merge column. */
export function maskSvgPathData(src: string): string {
	return src.replace(/\sd=(["'])[\s\S]*?\1/g, " d=$1$1");
}

function addWholeToken(found: Set<string>, value: unknown) {
	const key = wholeMergeKey(value);
	if (key) found.add(key);
}

/** Fill, stroke, and font tokens count only when the whole field is `{{ KEY }}`. */
function styleMergeKeys(asset: ShotstackAsset | undefined): string[] {
	if (!asset) return [];
	const found = new Set<string>();
	const fill = asset.fill as { color?: unknown } | string | undefined;
	addWholeToken(found, typeof fill === "string" ? fill : fill?.color);
	const stroke = asset.stroke as { color?: unknown } | undefined;
	addWholeToken(found, stroke?.color);
	const font = asset.font as { family?: unknown; color?: unknown } | undefined;
	addWholeToken(found, font?.family);
	addWholeToken(found, font?.color);
	return [...found];
}

/**
 * Keep `{{ KEY }}` on save when the live value is still the authored fallback.
 * A real edit (a different family or color) replaces the token.
 */
function keepUntouchedToken(
	merge: Array<{ find?: string; replace?: string }> | undefined,
	original: unknown,
	live: string | undefined,
): string | undefined {
	const key = wholeMergeKey(original);
	if (!key || !live) return live;
	const fallback =
		merge?.find((entry) => normalizeMergeKey(entry.find) === key)?.replace ?? "";
	const token = mergeToken(key);
	if (!fallback || live === fallback || live === token) return token;
	return live;
}

/**
 * Writes a clip's `"auto"` / `"end"` back where it still holds: a start the
 * clip has not been moved from, a length it still has (or, for `"auto"`
 * media, the whole untrimmed file), an `"end"` it still ends at. A clip moved
 * or trimmed in the editor keeps the numbers it was given there.
 */
function restoreSmartTimings(
	tracks: ShotstackTrack[],
	byId: Record<string, SmartClipTiming> | undefined,
	project: ORProject,
): void {
	if (!byId || Object.keys(byId).length === 0) return;
	const same = (a: unknown, b: number) => typeof a === "number" && Math.abs(a - b) < 1e-6;
	const mediaSeconds = (clipId: string): number | undefined => {
		for (const t of project.timeline.tracks) {
			const c = t.clips.find((x) => x.id === clipId);
			if (!c) continue;
			const d = project.mediaLibrary.items.find((m) => m.id === c.mediaId)?.metadata?.duration;
			return typeof d === "number" && d > 0 ? d : undefined;
		}
		return undefined;
	};
	for (const track of tracks) {
		for (const clip of track.clips) {
			const id = (clip as { id?: unknown }).id;
			const smart = typeof id === "string" ? byId[id] : undefined;
			if (!smart || typeof id !== "string") continue;
			const start = clip.start as number;
			const length = clip.length as number;
			if (smart.start === "auto" && same(start, smart.at)) clip.start = "auto";
			if (smart.length === "end" && same(start + length, smart.at + smart.len)) clip.length = "end";
			else if (smart.length === "auto") {
				const whole = mediaSeconds(id);
				const untrimmed = !(clip.asset as { trim?: unknown } | undefined)?.trim;
				if (same(length, smart.len) || (untrimmed && whole !== undefined && Math.abs(length - whole) < 1e-3)) clip.length = "auto";
			}
		}
	}
}

/**
 * A luma matte back on the row of the clips it mattes. ShotStack applies a
 * luma to the other clips of its own track, but the editor's rows hold one
 * kind each, so opening a track of an svg (graphics) and its luma (image)
 * made two rows, and the save wrote two tracks: the matte then masked
 * nothing and the reveal was lost. A track of mattes only rejoins the track
 * next to it whose clips came from the same ShotStack track; one moved
 * elsewhere in the editor stays where it was put.
 */
function rejoinLumaMattes(tracks: ShotstackTrack[], preserved: NonNullable<ORProject["_shotstack"]>): void {
	const origin = new Map<string, number>();
	const sources = [
		preserved.rawClipData,
		preserved.svgClipData,
		preserved.shapeClipData,
		preserved.htmlClipData,
		preserved.textClipData,
	] as Array<Record<string, { originalTrackIndex?: unknown }> | undefined>;
	for (const bag of sources) {
		for (const [id, rec] of Object.entries(bag ?? {})) {
			if (typeof rec?.originalTrackIndex === "number") origin.set(id, rec.originalTrackIndex);
		}
	}
	if (origin.size === 0) return;
	const originOf = (clip: ShotstackClip): number | undefined => {
		const id = (clip as { id?: unknown }).id;
		return typeof id === "string" ? origin.get(id) : undefined;
	};
	const isLuma = (clip: ShotstackClip) => (clip.asset as { type?: unknown } | undefined)?.type === "luma";
	for (let t = 0; t < tracks.length; t++) {
		const clips = tracks[t]?.clips ?? [];
		if (clips.length === 0 || !clips.every(isLuma)) continue;
		const from = originOf(clips[0]!);
		if (from === undefined || !clips.every((c) => originOf(c) === from)) continue;
		const target = [t + 1, t - 1].find((n) => {
			const other = tracks[n]?.clips ?? [];
			return other.length > 0 && !other.every(isLuma) && other.some((c) => originOf(c) === from);
		});
		if (target === undefined) continue;
		tracks[target]!.clips.push(...clips);
		tracks.splice(t, 1);
		t -= 1;
	}
}

export function openReelToShotstack(
	project: ORProject,
	options?: { onClipNotice?: ClipNoticeSink },
): ShotstackEdit {
	const notice = options?.onClipNotice ?? consoleClipNotice;
	const preserved = project._shotstack || {};
	const rawClipData = preserved.rawClipData || {};

	const stTracks: ShotstackTrack[] = [];

	/**
	 * The media clips a row could not hold (ownRowFor), each kind written as a
	 * row of its own directly behind it: a picture stays under the title it
	 * was dropped on, and the row keeps its own id.
	 */
	const pushOwnRows = (
		orTrack: ORTrack,
		rows: Map<string, ShotstackClip[]>,
	): void => {
		for (const [rowType, rowClips] of rows) {
			const meta = ownRowMeta(orTrack, rowType);
			stTracks.push({
				clips: rowClips.map(
					(c) => withTrackMeta(c as unknown as Record<string, unknown>, meta) as unknown as ShotstackClip,
				),
			});
		}
	};

	/**
	 * Fallback per bound merge key, collected as clips are written.
	 *
	 * A bound clip's authored content only reaches the saved template through
	 * `edit.merge[].replace`, because the clip's own `src`/`text` becomes the
	 * token. Collect here and reconcile once at the end so the last writer for a
	 * key does not clobber a sibling's fallback with an empty string.
	 */
	const mergeFallbacks = new Map<string, string>();

	// The defaults the editor filled tokens with when it opened the template, so
	// a title like `Hi {{ NAME }}` that shows `Hi Ada` saves its token again
	// (restoreMergeTokens).
	const mergeDefaults = new Map<string, string>();
	for (const entry of (preserved.merge ?? []) as Array<{ find?: unknown; replace?: unknown }>) {
		const key = normalizeMergeKey(entry?.find);
		if (key && typeof entry.replace === "string" && !mergeDefaults.has(key)) mergeDefaults.set(key, entry.replace);
	}

	const svgClipDataRt = preserved.svgClipData || {};
	const textClipDataRt = preserved.textClipData || {};
	const htmlClipDataRt = preserved.htmlClipData || {};
	const shapeClipDataRt = preserved.shapeClipData || {};
	const backgroundClipDataRt = preserved.backgroundClipData || {};
	const canvasW = project.settings.width || 1920;
	const canvasH = project.settings.height || 1080;

	for (const orTrack of project.timeline.tracks) {
		// Captions tracks have no clips of their own — subtitles are exported
		// separately below. A media clip that landed on one is written on a row
		// of its own (below) rather than dropped.
		if (orTrack.type === "captions" && orTrack.clips.length === 0) continue;

		const clips: ShotstackClip[] = [];
		const ownRows = new Map<string, ShotstackClip[]>();
		// Only transitions between two clips still on this track are written; one
		// left behind by a removed or replaced clip would save a dangling id.
		const trackTransitions = liveTransitions(orTrack.clips, orTrack.transitions);

		// ── Regular clips from the OR track's clips array ──
		for (const orClip of orTrack.clips) {
			const raw = rawClipData[orClip.id];
			const originalAsset = (raw?.originalAsset || {}) as Record<string, unknown>;
			const originalClipData = (raw?.originalClip || {}) as Record<string, unknown>;

			if (raw?._isSoundtrack) {
				const mediaItem = project.mediaLibrary.items.find((m) => m.id === orClip.mediaId);
				const soundtrackSrc = mediaItem?.originalUrl || (originalAsset.src as string) || "";
				if (soundtrackSrc) {
					(preserved as Record<string, unknown>)._reconstructedSoundtrack = {
						src: soundtrackSrc,
						volume: orClip.volume !== 1 ? orClip.volume : undefined,
						effect: (originalAsset.effect as string) || undefined,
					};
				}
				continue;
			}

			// An HTML clip sits on its track as a stand-in image clip and is written
			// from `htmlClipData` below. Writing the stand-in too saved it a second
			// time as a source-less image, which came back as an extra placeholder
			// clip on every reload (and, now that clips carry ids, under the HTML
			// clip's own id).
			const htmlTwin = htmlClipDataRt[orClip.id] as Record<string, unknown> | undefined;
			if (htmlTwin && htmlTwin.trackId === orTrack.id && htmlTwin.originalAsset) continue;

			const mediaItem = project.mediaLibrary.items.find((m) => m.id === orClip.mediaId);
			const { src, trimShift } = resolveClipSrc(project, mediaItem, originalAsset);

			// A clip added in the editor has no saved asset type and took its
			// row's, so an image on a text row was written as a title with no
			// text. One its row cannot hold is written as the file it is, on a row
			// of its own (pushOwnRows). A loaded clip keeps its saved type: a luma
			// matte, say, has to stay on the row of the clip it mattes.
			const savedType =
				typeof originalAsset.type === "string" && originalAsset.type ? originalAsset.type : undefined;
			const ownRow = savedType ? undefined : ownRowFor(orTrack.type, mediaItem, src);
			let assetType = savedType || ownRow || trackTypeToAssetType(orTrack.type);
			// A video clip whose media was replaced with a still: the loaded
			// asset's type no longer describes the file, and saving it wrote an
			// image src as a video asset. Only this direction, and only for a file
			// named as a still: a video the probe could not read also comes out
			// typed "image", and an animated image can probe as video. The name or
			// the URL: the MCP's replaceMedia keeps the item's old name.
			if (
				assetType === "video" &&
				mediaItem &&
				!mediaItem.isPlaceholder &&
				mediaItem.type === "image" &&
				[mediaItem.name, src].some((n) =>
					/\.(jpe?g|png|webp|avif|bmp|heic|heif)$/i.test(
						(n || "").split(/[?#]/)[0] ?? "",
					),
				)
			) {
				assetType = "image";
			}

			const asset: ShotstackAsset = {
				...originalAsset,
				type: assetType,
			};

			if (assetType !== "title" && assetType !== "html") {
				if (src) {
					asset.src = src;
				} else if (
					typeof asset.src === "string" &&
					asset.src.startsWith("blob:")
				) {
					// A tab-local URL cannot be relinked after reload. Drop it so
					// the clip is an honest placeholder rather than a dead link.
					delete asset.src;
				}
			}

			// A bound clip ships the token as its src and its authored media as the
			// merge entry's default, so an empty cell renders what the author laid out
			// rather than nothing. `src` is that authored media (never the token — the
			// editor keeps real content on the clip).
			if (orClip.mergeKey) {
				const key = normalizeMergeKey(orClip.mergeKey);
				if (key) {
					mergeFallbacks.set(key, src && !src.startsWith("blob:") ? src : "");
					if (assetType !== "title" && assetType !== "html") {
						asset.src = mergeToken(key);
					}
				}
			}

			// An image has no source time, so it has no trim. And a trim that is
			// back at zero must go: the loaded asset is spread into this one above,
			// so without the delete a clip loaded with trim 5 saved trim 5 again
			// after its in point was reset.
			const trim = (orClip.inPoint || 0) + trimShift;
			if (trim > 0 && assetType !== "image") {
				asset.trim = trim;
			} else {
				delete asset.trim;
			}
			if (orClip.speed && orClip.speed !== 1) {
				asset.speed = orClip.speed;
			}
			if (orClip.volume !== 1) {
				asset.volume = orClip.volume;
			}

			const { position, offset } = xyToPosition(
				orClip.transform.position.x / canvasW,
				orClip.transform.position.y / canvasH,
			);

			const stClip: ShotstackClip = {
				...originalClipData,
				asset,
				start: orClip.startTime,
				length: orClip.duration,
				position,
				offset: offset.x !== 0 || offset.y !== 0 ? offset : undefined,
				scale: Math.abs(orClip.transform.scale.x) !== 1 ? Math.abs(orClip.transform.scale.x) : undefined,
				opacity: orClip.transform.opacity !== 1 ? orClip.transform.opacity : undefined,
				fit:
					orClip.transform.fitMode ||
					unsetFitAsDrawn(orTrack.type, mediaItem?.type, orClip.transform),
			};
			// A loaded clip whose fit is still the one the open read from it keeps
			// the file's own value. An unset fit is ShotStack's "crop" and opens as
			// the editor's "cover"; written back, it said "cover", which ShotStack
			// draws stretched out of its aspect ratio (a gallery template's shapes).
			// Footage with no fit keeps the written one: the next open reads an
			// unset fit on footage this editor saved as contained (savedFootageWithNoFit).
			if (raw?.originalClip) {
				const openedAs = importedFit(originalClipData as unknown as ShotstackClip).fitMode;
				const ownFit = originalClipData.fit as ShotstackClip["fit"] | undefined;
				if (openedAs !== undefined && orClip.transform.fitMode === openedAs) {
					if (ownFit !== undefined) stClip.fit = ownFit;
					else if (asset.type !== "video") delete stClip.fit;
				}
			}

			// The box a picture is fitted into rides on the clip (`openreelZone`);
			// the loader makes the transform's fit box of it. One set in the editor
			// (a motion graphic's rest box, an inserted graphic's zone) was never
			// written, so it was gone on reopen, and one taken off there came back
			// with `originalClipData`.
			if (assetType === "video" || assetType === "image") {
				const box = readZoneRect(orClip.transform.fitBox);
				if (box) stClip.openreelZone = box;
				else delete stClip.openreelZone;
			}

			// Write rotation and flip back to ShotStack transform
			const hasRotation = orClip.transform.rotation !== 0;
			const hasFlipH = orClip.transform.scale.x < 0;
			const hasFlipV = orClip.transform.scale.y < 0;
			if (hasRotation || hasFlipH || hasFlipV) {
				const stTransformObj: Record<string, unknown> = (stClip.transform as Record<string, unknown>) || {};
				if (hasRotation) stTransformObj.rotate = { angle: orClip.transform.rotation };
				if (hasFlipH || hasFlipV) stTransformObj.flip = { horizontal: hasFlipH, vertical: hasFlipV };
				stClip.transform = stTransformObj;
			}

			// Variable-length policy and merge binding: the `start`/`length` and `src`
			// written above stay the resolved preview values, and these markers are
			// what survive so a reopened template still knows which spans are elastic
			// and which clips are merge fields.
			const timedClip = withClipState(
				withClipMergeKey(
					withClipTiming(
						stClip as unknown as Record<string, unknown>,
						orClip.timing,
						orClip.id,
					),
					orClip.mergeKey,
					orClip.id,
				),
				orClip.id,
				// Effects, keyframes, fades and the transition into this clip have no
				// ShotStack field; without this a save drops them all.
				clipStateFor(orClip, trackTransitions),
			) as unknown as ShotstackClip;

			if (ownRow) {
				const row = ownRows.get(ownRow) ?? [];
				row.push(timedClip);
				ownRows.set(ownRow, row);
				const what = mediaItem
					? aMedia(ownRow)
					: `a clip whose file is missing (saved as an empty ${ownRow})`;
				notice({
					kind: "media-own-row",
					clipId: orClip.id,
					message: `${what.replace(/^a/, "A")} on "${orTrack.name}" was saved on a row of its own: ${orTrack.name} holds ${whatTrackHolds(orTrack.type)} only.`,
				});
				continue;
			}

			if (orTrack.type === "background") {
				// Re-stamp rather than rely on originalClip: a background added in the
				// editor has never been through an import and so has nothing to
				// preserve, and the preset may have been swapped since.
				clips.push(
					withBackgroundClipMeta(timedClip as unknown as Record<string, unknown>, {
						presetId: backgroundClipDataRt[orClip.id]?.presetId,
					}) as unknown as ShotstackClip,
				);
				continue;
			}

			clips.push(timedClip);
		}

		if (orTrack.type === "captions") {
			// Its words are written as subtitles below; only the media clips that
			// landed on it are written here, on rows of their own.
			pushOwnRows(orTrack, ownRows);
			continue;
		}

		// ── Reconstruct side-band clips that belong to this OR track ──
		// Text, SVG, shape, and HTML clips are stored in engine-side data
		// structures; match them back to this track by trackId.

		// Every side-band clip below is written with its own `id`, after the
		// spread of `originalClip` (which may carry another clip's): without it
		// the clip came back under a new id on every load, and what
		// `__OPENREEL_EXT__` keeps by clip id (text styling, SVG animations) no
		// longer named it.
		for (const [svgClipId, data] of Object.entries(svgClipDataRt)) {
			if (data.trackId !== orTrack.id) continue;
			const origAsset = (data as Record<string, unknown>).originalAsset as ShotstackAsset | undefined;
			if (!origAsset) continue;
			const pos = data.position as { x: number; y: number } | undefined;
			// The anchor the record names, as shapes do. Both loads read an SVG's
			// anchor as the edge its box sits against, so picking `top` or `left`
			// here for a centre-anchored record (which is what `xyToPosition` does
			// once the centre is far enough out) moved the graphic by half its size
			// on every save and reopen.
			const svgAnchor = data.positionAnchor as string | undefined;
			let stPos: string | undefined;
			let stOff: { x: number; y: number } | undefined;
			if (svgAnchor && pos) {
				stPos = svgAnchor;
				stOff = xyToOffset(pos.x, pos.y, svgAnchor);
			} else if (pos) {
				const result = xyToPosition(pos.x, pos.y);
				stPos = result.position;
				stOff = result.offset;
			}
			const origClipSvg = ((data as Record<string, unknown>).originalClip || {}) as Record<string, unknown>;
			// The size on screen is the record's clipWidth/clipHeight. `originalClip`
			// held the viewBox size for an SVG added in the editor, and that is what
			// was written, so a 324 px graphic reopened at its viewBox's 100 px.
			const svgClipW = Number((data as Record<string, unknown>).clipWidth) || 0;
			const svgClipH = Number((data as Record<string, unknown>).clipHeight) || 0;
			const svgKeyframes = keyframesForSideband((data as Record<string, unknown>).keyframes);
			const svgRotation = (data as Record<string, unknown>).rotation as number | undefined;
			const svgTransform = transformWithRotation(origClipSvg.transform, svgRotation);
			clips.push(
				withClipState(
					{
						...origClipSvg,
						id: svgClipId,
						asset: origAsset,
						start: data.startTime as number,
						length: data.duration as number,
						...(svgClipW > 0 && svgClipH > 0 ? { width: svgClipW, height: svgClipH } : {}),
						position: stPos,
						offset: stOff && (stOff.x !== 0 || stOff.y !== 0) ? stOff : undefined,
						scale: data.scale !== 1 ? data.scale : undefined,
						opacity: data.opacity !== 1 ? data.opacity : undefined,
						transform: svgTransform,
					} as Record<string, unknown>,
					svgClipId,
					svgKeyframes ? { keyframes: svgKeyframes } : undefined,
				) as unknown as ShotstackClip,
			);
		}

		for (const [shapeClipId, data] of Object.entries(shapeClipDataRt)) {
			if (data.trackId !== orTrack.id) continue;
			const origAsset = (data as Record<string, unknown>).originalAsset as ShotstackAsset | undefined;
			if (!origAsset) continue;
			// Prefer the corrected position anchor + recomputed offset to
			// preserve any auto-correction applied during load, while
			// falling back to xyToPosition for user-moved shapes.
			const correctedAnchor = data.positionAnchor as string | undefined;
			const pos = data.position as { x: number; y: number } | undefined;
			let stPos: string | undefined;
			let stOff: { x: number; y: number } | undefined;
			if (correctedAnchor && pos) {
				stPos = correctedAnchor;
				stOff = xyToOffset(pos.x, pos.y, correctedAnchor);
			} else if (pos) {
				const result = xyToPosition(pos.x, pos.y);
				stPos = result.position;
				stOff = result.offset;
			}
			const origClipShape = ((data as Record<string, unknown>).originalClip || {}) as Record<string, unknown>;
			// Rotation and keyframes, as SVG and text clips carry them: a shape's
			// were on its record and never reached the file.
			const shapeRotation = (data as Record<string, unknown>).rotation as number | undefined;
			const shapeTransform = transformWithRotation(origClipShape.transform, shapeRotation);
			const { transform: _staleShapeTransform, ...origClipShapeRest } = origClipShape;
			const shapeKeyframes = keyframesForSideband((data as Record<string, unknown>).keyframes);
			clips.push(
				withClipState(
					{
						...origClipShapeRest,
						id: shapeClipId,
						asset: origAsset,
						start: data.startTime as number,
						length: data.duration as number,
						position: stPos,
						offset: stOff && (stOff.x !== 0 || stOff.y !== 0) ? stOff : undefined,
						scale: data.scale !== 1 ? data.scale : undefined,
						opacity: data.opacity !== 1 ? data.opacity : undefined,
						...(shapeTransform ? { transform: shapeTransform } : {}),
					} as Record<string, unknown>,
					shapeClipId,
					shapeKeyframes ? { keyframes: shapeKeyframes } : undefined,
				) as unknown as ShotstackClip,
			);
		}

		for (const [textClipId, data] of Object.entries(textClipDataRt)) {
			if (data.trackId !== orTrack.id) continue;
			const origAsset = (data as Record<string, unknown>).originalAsset as ShotstackAsset | undefined;
			if (!origAsset) continue;
			const pos = data.position as { x: number; y: number } | undefined;
			const isAbsolute = data.absolutePosition as boolean;
			const origClipText = ((data as Record<string, unknown>).originalClip || {}) as Record<string, unknown>;

			let stPos: string | undefined;
			let stOff: { x: number; y: number } | undefined;
			const updatedAsset: ShotstackAsset = { ...origAsset, text: data.text as string };

			if (isAbsolute && pos) {
				// For absolute-positioned rich-text, write back to asset.left/top
				// and preserve the original clip-level position/offset (if any).
				// IMPORTANT: Remove `padding` from the asset — on re-import, the
				// padding path is checked BEFORE left/top, so stale padding values
				// would override our saved position.
				updatedAsset.left = Math.round(pos.x * canvasW);
				updatedAsset.top = Math.round(pos.y * canvasH);
				delete (updatedAsset as Record<string, unknown>).padding;
				stPos = origClipText.position as string | undefined;
				stOff = origClipText.offset as { x: number; y: number } | undefined;
			} else if (pos) {
				const result = xyToPosition(pos.x, pos.y);
				stPos = result.position;
				stOff = result.offset;
			}

			// The box the text wraps in. The import reads the clip's width before
			// the asset's, so it goes wherever the original kept it; a clip that
			// never had one gets it on the asset, which is where ShotStack's text
			// asset holds it. Without this a resized box was lost on open, and the
			// saved centre had been computed for a box the file did not carry.
			let clipWidth: number | undefined;
			const boxWidth = data.maxWidth;
			if (!isAbsolute && typeof boxWidth === "number" && boxWidth > 0) {
				if (typeof origClipText.width === "number") clipWidth = boxWidth;
				else updatedAsset.width = boxWidth;
			}

			// Sync font properties back to the ShotStack asset
			const fontFamily = data.fontFamily as string | undefined;
			const fontSize = data.fontSize as number | undefined;
			const fontWeight = data.fontWeight as string | undefined;
			const fontStyle = data.fontStyle as string | undefined;
			const fontColor = data.color as string | undefined;
			const savedFamily = keepUntouchedToken(preserved.merge, origAsset.font && (origAsset.font as { family?: unknown }).family, fontFamily);
			const savedColor = keepUntouchedToken(preserved.merge, origAsset.font && (origAsset.font as { color?: unknown }).color, fontColor);
			// The editor holds the weight as a string; ShotStack's font.weight is a
			// number, and a file authored with 700 keeps 700 rather than "700".
			const fontWeightOut = fontWeight && /^\d+$/.test(fontWeight) ? Number(fontWeight) : fontWeight;
			if (savedFamily || fontSize || fontWeight || fontStyle || savedColor) {
				const existingFont = (updatedAsset.font ?? {}) as Record<string, unknown>;
				updatedAsset.font = {
					...existingFont,
					...(savedFamily ? { family: savedFamily } : {}),
					...(fontSize ? { size: fontSize } : {}),
					...(fontWeight && fontWeight !== "normal" ? { weight: fontWeightOut } : {}),
					...(fontStyle && fontStyle !== "normal" ? { style: fontStyle } : {}),
					...(savedColor ? { color: savedColor } : {}),
				};
				// Also sync to asset-level properties used by title assets
				// so ShotStack picks up the updated values.
				if (fontColor && origAsset.fill != null) {
					updatedAsset.fill =
						typeof origAsset.fill === "string"
							? (keepUntouchedToken(preserved.merge, origAsset.fill, fontColor) ??
								fontColor)
							: fontColor;
				}
				if (savedFamily && origAsset.fontFamily != null) {
					(updatedAsset as Record<string, unknown>).fontFamily = savedFamily;
				}
				if (fontSize && origAsset.fontSize != null) {
					(updatedAsset as Record<string, unknown>).fontSize = fontSize;
				}
				if (fontWeight && origAsset.fontWeight != null) {
					(updatedAsset as Record<string, unknown>).fontWeight =
						typeof origAsset.fontWeight === "number" ? fontWeightOut : fontWeight;
				}
			}

			// Sync alignment back to the ShotStack asset
			const tAlign = data.textAlign as string | undefined;
			// The load gives a clip with no vertical alignment one (rich-text reads
			// as top, the rest as middle). Writing that back would add a value the
			// author never set, so a save leaves it out unless the editor's value
			// differs from what the load assumed.
			const origVertical = ((origAsset.align as { vertical?: unknown } | undefined)?.vertical ??
				(origAsset as Record<string, unknown>).verticalAlign) as string | undefined;
			const assumedVertical = origAsset.type === "rich-text" ? "top" : "middle";
			const liveVertical = data.verticalAlign as string | undefined;
			const vAlign = !origVertical && liveVertical === assumedVertical ? undefined : liveVertical;
			if (tAlign || vAlign) {
				// Write to asset.align (the canonical ShotStack property)
				const existingAlign = updatedAsset.align as Record<string, unknown> | undefined;
				if (typeof existingAlign === "object" && existingAlign) {
					updatedAsset.align = {
						...existingAlign,
						...(tAlign ? { horizontal: tAlign } : {}),
						...(vAlign ? { vertical: vAlign === "middle" ? "center" : vAlign } : {}),
					};
				} else if (tAlign) {
					updatedAsset.align = {
						horizontal: tAlign,
						...(vAlign ? { vertical: vAlign === "middle" ? "center" : vAlign } : {}),
					};
				}
			}

			// Sync lineHeight back to asset.style
			const lineHeight = data.lineHeight as number | undefined;
			if (lineHeight && lineHeight !== 1.2) {
				const existingStyle = (updatedAsset.style ?? {}) as Record<string, unknown>;
				updatedAsset.style = { ...existingStyle, lineHeight };
			}

			// Sync backgroundColor back to asset.background as a ShotStack
			// TextBackground object. The asset may also carry a stale string
			// background inherited from origAsset, so normalize whatever is
			// present (string → object, transparent → omitted).
			const bgColor = data.backgroundColor as string | undefined;
			const textBackground = toTextBackground(bgColor ?? (updatedAsset.background as unknown));
			if (textBackground) {
				updatedAsset.background = textBackground;
			} else {
				delete (updatedAsset as Record<string, unknown>).background;
			}

			const textAnim = data.animation as
				| {
						preset?: string;
						inDuration?: number;
						outDuration?: number;
						unit?: string;
						stagger?: number;
				  }
				| undefined;
			if (textAnim?.preset) {
				// An animation with no length of its own reads as 80% of the clip on
				// open. Written back, that number became the animation's length in
				// ShotStack, whose default is far shorter (a template's word-by-word
				// fade-in took 7 s): kept out unless the author set one or changed it.
				const origAnim = origAsset.animation as { duration?: unknown; inDuration?: unknown; outDuration?: unknown } | undefined;
				const clipLength = data.duration as number;
				const assumedIn = Math.min(clipLength * 0.8, clipLength);
				const ownLength =
					typeof origAnim?.duration === "number" ||
					typeof origAnim?.inDuration === "number" ||
					typeof textAnim.inDuration !== "number" ||
					!Number.isFinite(assumedIn) ||
					Math.abs(textAnim.inDuration - assumedIn) > 0.01;
				const ownOut = typeof origAnim?.outDuration === "number" || (textAnim.outDuration ?? 0) !== 0;
				updatedAsset.animation = {
					...((updatedAsset.animation as Record<string, unknown>) ?? {}),
					preset: textAnim.preset,
					...(ownLength ? { duration: textAnim.inDuration, inDuration: textAnim.inDuration } : {}),
					...(ownOut ? { outDuration: textAnim.outDuration } : {}),
					...(textAnim.unit ? { unit: textAnim.unit } : {}),
					...(typeof textAnim.stagger === "number" ? { stagger: textAnim.stagger } : {}),
				};
			} else if ((origAsset.animation as { preset?: unknown } | undefined)?.preset) {
				// The import read this preset into the record, so a record without one
				// is a save that removed it (textClipSidebandRecord). Left on the asset,
				// it was read back on the next open and the animation returned.
				delete (updatedAsset as Record<string, unknown>).animation;
			}

			const textKeyframes = keyframesForSideband((data as Record<string, unknown>).keyframes);

			// The rotation over the transform the clip was imported with, as SVGs and
			// shapes do. The spread of `originalClip` kept its `rotate` when the
			// rotation went back to 0, so the clip reopened turned.
			const textRotation = data.rotation as number | undefined;
			const clipTransform = transformWithRotation(origClipText.transform, textRotation);
			const { transform: _staleTextTransform, ...origClipTextRest } = origClipText;

			// A bound title ships the token as its text; the copy the author typed
			// becomes the merge entry's default, so an empty cell still reads.
			const textMergeKey = normalizeMergeKey(data.mergeKey);
			if (textMergeKey) {
				mergeFallbacks.set(textMergeKey, String(data.text ?? ""));
				updatedAsset.text = mergeToken(textMergeKey);
			} else {
				// Tokens inside longer text (`Hi {{ NAME }}`) were shown filled in;
				// the saved asset still has them.
				if (typeof data.text === "string") updatedAsset.text = restoreMergeTokens(origAsset.text, data.text, mergeDefaults);
			}

			clips.push(
				withClipMergeKey(
					withClipTiming(
						withClipState(
						{
							...origClipTextRest,
							id: textClipId,
							asset: updatedAsset,
							start: data.startTime as number,
							length: data.duration as number,
							...(clipWidth !== undefined ? { width: clipWidth } : {}),
							position: stPos,
							offset: stOff && (stOff.x !== 0 || stOff.y !== 0) ? stOff : undefined,
							scale: data.scale !== 1 ? data.scale : undefined,
							opacity: data.opacity !== 1 ? data.opacity : undefined,
							...(clipTransform ? { transform: clipTransform } : {}),
						} as Record<string, unknown>,
							textClipId,
							// Opacity fades, motion paths and transitions baked to
							// keyframes: on the `openreelClip` marker, where a video
							// clip's go, and read back into the record on import.
							textKeyframes ? { keyframes: textKeyframes } : undefined,
						),
						data.timing as ClipTimingPolicy | undefined,
						textClipId,
					),
					textMergeKey,
					textClipId,
				) as unknown as ShotstackClip,
			);
		}

		for (const [htmlClipId, data] of Object.entries(htmlClipDataRt)) {
			if (data.trackId !== orTrack.id) continue;
			const origAsset = (data as Record<string, unknown>).originalAsset as ShotstackAsset | undefined;
			if (!origAsset) continue;
			const pos = data.position as { x: number; y: number } | undefined;
			const { position: stPos, offset: stOff } = pos
				? xyToPosition(pos.x, pos.y)
				: { position: undefined, offset: undefined };
			const origClipHtml = ((data as Record<string, unknown>).originalClip || {}) as Record<string, unknown>;
			clips.push({
				...origClipHtml,
				id: htmlClipId,
				// Tokens in the markup were shown filled in; the saved asset has them.
				asset: {
					...origAsset,
					html: typeof data.html === "string" ? restoreMergeTokens(origAsset.html, data.html, mergeDefaults) : data.html,
					css: typeof data.css === "string" ? restoreMergeTokens(origAsset.css, data.css, mergeDefaults) : data.css,
				},
				start: data.startTime as number,
				length: data.duration as number,
				position: stPos,
				offset: stOff && (stOff.x !== 0 || stOff.y !== 0) ? stOff : undefined,
				scale: data.scale !== 1 ? data.scale : undefined,
				opacity: data.opacity !== 1 ? data.opacity : undefined,
			});
		}

		if (clips.length > 0) {
			// Each clip says which editor track it is on (lib/editor/sideband/track-meta.ts),
			// so the track keeps its id, name and switches through a reload.
			stTracks.push({
				clips: clips.map(
					(c) =>
						withTrackMeta(c as unknown as Record<string, unknown>, orTrack) as unknown as ShotstackClip,
				),
			});
		}
		pushOwnRows(orTrack, ownRows);
	}

	const captionMeta = preserved.captionSourceBySubtitleId || {};
	const consumedSubtitleIds = new Set<string>();

	// Caption word/timing data is stashed in inert `__CFS_CAPTION_*` merge
	// fields (keyed by the final track/clip index) rather than on the asset, so
	// the emitted rich-caption asset stays schema-valid for ShotStack. Collected
	// here and written to `edit.merge` once the merge array exists.
	// The caption tracks, which go in front of every other track once all are
	// written: ShotStack draws the first track on top, and a caption under a
	// full-frame video was hidden. Our own preview draws captions last anyway.
	const captionTracks = new Set<ShotstackTrack>();
	const captionMetaEntries: Array<{
		/** The caption's track; its index is read once caption tracks are moved to the front. */
		track: ShotstackTrack;
		trackIndex: number;
		clipIndex: number;
		words: CaptionWord[];
		/** The subtitles `words` came from, so the open brings each back as it was. */
		cues: CaptionCueSpan[];
		/** Index of this caption among all emitted caption clips (CAPTION_SRT_<n>). */
		srtIndex: number;
		/** Known SRT URL (round-tripped) to seed the human-visible fallback merge. */
		srtUrl?: string;
		srtHash?: string;
	}> = [];

	// Counter shared by both caption emit paths so the `{{ CAPTION_SRT_<n> }}`
	// placeholder / fallback merge index matches the save-time SRT upload order.
	let captionSrtIndex = 0;

	// A rich-caption is sourced from a subtitle file (`src`); it has no inline
	// text/words. The async save step uploads the per-word SRT and rewrites `src`
	// to the hosted URL, but the export must still be self-sufficient: emit a
	// real URL when we know one (round-trip) else a `{{ CAPTION_SRT_<n> }}`
	// placeholder that the merge array resolves at render. Either way `src` is a
	// string, so the edit never fails ShotStack validation.
	const resolveCaptionSrc = (knownUrl: string | undefined): string =>
		knownUrl && knownUrl.trim().length > 0
			? knownUrl
			: `{{ ${CAPTION_SRT_PREFIX}${captionSrtIndex} }}`;

	// Group subtitles by their original ShotStack clip so chunked segments
	// get merged back into a single caption asset on export.
	const groupedByOriginal = new Map<string, { subs: typeof project.timeline.subtitles; originalClip: ShotstackClip }>();

	for (const sub of project.timeline.subtitles) {
		const meta = captionMeta[sub.id];
		if (!meta) continue;
		consumedSubtitleIds.add(sub.id);

		// Use the stringified original clip as a grouping key
		const key = JSON.stringify(meta.originalClip);
		const existing = groupedByOriginal.get(key);
		if (existing) {
			existing.subs.push(sub);
		} else {
			groupedByOriginal.set(key, { subs: [sub], originalClip: meta.originalClip });
		}
	}

	for (const [, group] of groupedByOriginal) {
		// Sort segments by startTime
		const subs = [...group.subs].sort((a, b) => a.startTime - b.startTime);
		const oc = group.originalClip;
		const baseAsset = (oc.asset || { type: "caption" }) as ShotstackAsset;

		const clipStart = subs[0].startTime;
		const clipEnd = subs[subs.length - 1].endTime;
		const clipLen = Math.max(0.001, clipEnd - clipStart);

		// Merge all words from all segments. The caption line text is NOT placed
		// on the asset (rich-caption is sourced from the SRT `src`); words are
		// carried in the inert `__CFS_CAPTION_*` merge field for round-trip.
		const allWords: Array<{ text: string; start: number; end: number }> = [];
		const cues: CaptionCueSpan[] = [];
		for (const sub of subs) {
			if (sub.words && sub.words.length > 0) {
				for (const w of sub.words) {
					allWords.push({
						text: w.text,
						start: w.startTime - clipStart,
						end: w.endTime - clipStart,
					});
				}
				cues.push({ start: sub.startTime - clipStart, end: sub.endTime - clipStart, words: sub.words.length });
			}
		}

		const firstSub = subs[0];
		const sourceOnly = captionMeta[firstSub.id]?.sourceOnly;
		if (sourceOnly && allWords.length === 0) {
			// Written back as it came: its own source (an alias or a file) and type,
			// and its own start and length (`"end"`, `"auto"`) unless it was moved.
			const unmoved =
				Math.abs(clipStart - sourceOnly.start) < 1e-6 && Math.abs(clipEnd - sourceOnly.end) < 1e-6;
			const asset: ShotstackAsset = { ...baseAsset };
			if (asset.type === "rich-caption") applySubtitleStyleToCaptionAsset(asset, baseAsset, firstSub);
			const sourceOnlyTrack: ShotstackTrack = {
				clips: [
					{
						...oc,
						asset,
						start: unmoved ? oc.start : clipStart,
						length: unmoved ? oc.length : clipLen,
					},
				],
			};
			stTracks.push(sourceOnlyTrack);
			captionTracks.add(sourceOnlyTrack);
			continue;
		}
		// Prefer a round-tripped SRT URL (meta or the original clip's src) so the
		// exported edit renders even without the async upload step; fall back to a
		// `{{ CAPTION_SRT_<n> }}` merge placeholder otherwise.
		const groupMeta = captionMeta[firstSub.id];
		const knownSrtUrl =
			(typeof groupMeta?.srtUrl === "string" && groupMeta.srtUrl) ||
			(typeof baseAsset.src === "string" && /^https?:\/\//i.test(baseAsset.src)
				? baseAsset.src
				: "") ||
			"";
		const asset: ShotstackAsset = {
			...baseAsset,
			// rich-caption is sourced from a `src` (SRT); `text`/`words` are NOT
			// schema properties (carried in inert merge metadata for round-trip).
			type: "rich-caption",
			src: resolveCaptionSrc(knownSrtUrl),
		};
		delete asset.words;
		delete asset.text;

		// Sync caption styling (font size, colors, alignment, …) back onto the
		// ShotStack asset so it survives the round-trip.
		applySubtitleStyleToCaptionAsset(asset, baseAsset, firstSub);

		const stClip: ShotstackClip = {
			...oc,
			asset,
			start: clipStart,
			length: clipLen,
		};

		// Placement round-trip. Free-drag numeric offsets (captionStyle.align.offsetX/offsetY)
		// win when present: they encode an exact viewport position the user dragged/typed.
		// Otherwise fall back to the coarse position enum, only recomputing when the user
		// actually changed it so any custom designer offset on the original clip is preserved.
		const alignOffset = captionAlignToShotstackOffset(firstSub.captionStyle?.align);
		if (alignOffset) {
			stClip.offset = alignOffset;
			delete (stClip as Record<string, unknown>).position;
		} else {
			const originalVertical = offsetYToSubtitleVertical(oc.offset?.y, oc.position);
			const currentVertical = offsetYToSubtitleVertical(
				captionVerticalToOffsetY(
					firstSub.style?.position ?? (firstSub.captionStyle?.align?.vertical as string | undefined),
				),
			);
			if (currentVertical !== originalVertical) {
				stClip.offset = { x: oc.offset?.x ?? 0, y: captionVerticalToOffsetY(currentVertical) };
				delete (stClip as Record<string, unknown>).position;
			}
		}
		// A `width` on a rich-caption clip scales/stretches the text to fill the
		// box; `offset.y` is the vertical lever and `align` handles wrapping.
		delete (stClip as Record<string, unknown>).width;

		const track: ShotstackTrack = { clips: [stClip] };
		stTracks.push(track);
		captionTracks.add(track);
		captionMetaEntries.push({
			track,
			trackIndex: -1,
			clipIndex: 0,
			words: allWords,
			cues,
			srtIndex: captionSrtIndex,
			...(knownSrtUrl ? { srtUrl: knownSrtUrl } : {}),
			...(groupMeta?.srtHash ? { srtHash: groupMeta.srtHash } : {}),
		});
		captionSrtIndex += 1;
	}

	const remainingSubs = project.timeline.subtitles.filter((s) => !consumedSubtitleIds.has(s.id));
	if (remainingSubs.length > 0) {
		// Group OpenReel-created captions by their block id so independent caption
		// blocks each emit their own clip (and keep their own placement). Subtitles
		// without an id collapse into a single legacy group.
		const remainingGroups = new Map<string, typeof remainingSubs>();
		for (const sub of remainingSubs) {
			const key = sub.captionGroupId || "__nogroup__";
			const existing = remainingGroups.get(key);
			if (existing) existing.push(sub);
			else remainingGroups.set(key, [sub]);
		}

		for (const [, groupSubs] of remainingGroups) {
			const subs = [...groupSubs].sort((a, b) => a.startTime - b.startTime);
			const clipStart = Math.min(...subs.map((s) => s.startTime));
			const clipEnd = Math.max(...subs.map((s) => s.endTime));

			const mergedWords = subs.flatMap((s) =>
				s.words && s.words.length > 0
					? s.words.map((w) => ({
							text: w.text,
							start: w.startTime - clipStart,
							end: w.endTime - clipStart,
						}))
					: [
							{
								text: s.text,
								start: s.startTime - clipStart,
								end: s.endTime - clipStart,
							},
						],
			);
			const cues: CaptionCueSpan[] = subs.map((s) => ({
				start: s.startTime - clipStart,
				end: s.endTime - clipStart,
				words: s.words && s.words.length > 0 ? s.words.length : 1,
			}));

			const firstSub = subs[0];
			const asset: ShotstackAsset = {
				// rich-caption sourced from a `src` (SRT). OpenReel-created captions
				// have no prior URL, so emit a `{{ CAPTION_SRT_<n> }}` placeholder the
				// merge array / save step resolves — never a bare (undefined) src.
				type: "rich-caption",
				src: resolveCaptionSrc(undefined),
				animation: {
					style: openReelCaptionStyleToShotstack(firstSub?.animationStyle),
				},
			};

			// Apply full caption styling so font size, colors, etc. round-trip.
			// Without this, re-import defaults the font size to 48px and pipeline
			// captions appear much larger in the editor than in the generated video.
			if (firstSub) {
				applySubtitleStyleToCaptionAsset(asset, {} as ShotstackAsset, firstSub);
			}
			delete asset.words;

			// Free-drag numeric offsets win; otherwise derive from the position enum.
			const offset =
				captionAlignToShotstackOffset(firstSub?.captionStyle?.align) ?? {
					x: 0,
					y: captionVerticalToOffsetY(
						firstSub?.style?.position ?? (firstSub?.captionStyle?.align?.vertical as string | undefined),
					),
				};

			const captionClip: ShotstackClip = {
				asset,
				start: clipStart,
				length: clipEnd - clipStart,
				offset,
			};
			const track: ShotstackTrack = { clips: [captionClip] };
			stTracks.push(track);
			captionTracks.add(track);
			captionMetaEntries.push({
				track,
				trackIndex: -1,
				clipIndex: 0,
				words: mergedWords,
				cues,
				srtIndex: captionSrtIndex,
			});
			captionSrtIndex += 1;
		}
	}

	restoreSmartTimings(stTracks, preserved.smartTimingByClipId, project);
	rejoinLumaMattes(stTracks, preserved);

	// Captions on top: their tracks first, in the order they were written (the
	// `CAPTION_SRT_<n>` count goes by that order), then every other track as it
	// was. Index-keyed metadata is written below, from these final places.
	if (captionTracks.size > 0) {
		const layered = [...stTracks.filter((t) => captionTracks.has(t)), ...stTracks.filter((t) => !captionTracks.has(t))];
		stTracks.splice(0, stTracks.length, ...layered);
		for (const entry of captionMetaEntries) entry.trackIndex = stTracks.indexOf(entry.track);
	}

	const timeline: ShotstackTimeline = {
		tracks: stTracks,
	};
	if (preserved.background) timeline.background = preserved.background;
	// A font pack's family (lib/fonts/font-packs.ts) is known to one page. The
	// render boxes and ShotStack load only what the template lists, so the
	// https file of each registered family this edit names is listed here, as
	// the `{ src }` entry ShotStack's schema takes. On the server no pack is
	// registered and the list is the template's own, unchanged: what a browser
	// save listed is in `preserved.fonts` from then on, so the files travel
	// with the template and no server needs the registry.
	const fonts = templateFontsWithRegistered(
		preserved.fonts,
		registeredFamiliesNamedIn(() => JSON.stringify([stTracks, preserved.merge ?? null, project.timeline.subtitles ?? null])),
	) as ShotstackTimeline["fonts"];
	if (preserved.fonts || (fonts && fonts.length > 0)) timeline.fonts = fonts;
	// Use reconstructed soundtrack (from edited audio track) if available, else preserved
	const reconstructed = (preserved as Record<string, unknown>)._reconstructedSoundtrack as { src: string; volume?: number; effect?: string } | undefined;
	if (reconstructed) {
		timeline.soundtrack = reconstructed;
	} else if (preserved.soundtrack) {
		timeline.soundtrack = preserved.soundtrack;
	}

	const edit: ShotstackEdit = {
		timeline,
	};

	if (preserved.outputOverrides) {
		edit.output = {
			...(preserved.outputOverrides as ShotstackOutput),
			size: { width: project.settings.width, height: project.settings.height },
			fps: project.settings.frameRate,
		};
	} else {
		edit.output = {
			format: "mp4",
			size: { width: project.settings.width, height: project.settings.height },
			fps: project.settings.frameRate,
		};
	}

	// A copy, entries included: the host passes the metadata store's own array
	// here, and the caption writes below would otherwise land in the store and be
	// saved into whichever template opens next.
	if (preserved.merge) {
		edit.merge = (preserved.merge as Array<{ find: string; replace: string }>).map((entry) => ({ ...entry }));
	}

	// Stash caption words/timings in inert `__CFS_CAPTION_<ti>_<ci>` merge fields
	// so the editor can rebuild word-level captions on re-import while the
	// rich-caption asset itself stays schema-clean. These keys are never used as
	// `{{placeholder}}` tokens, so ShotStack ignores them at render.
	//
	// Both kinds of index-keyed metadata are rewritten whole from this save's
	// places. The entries carried from the last save name the places of then,
	// which moved when caption tracks went to the front: left in, a caption's
	// words landed on another caption, and narration on another audio clip.
	if (edit.merge) {
		edit.merge = edit.merge.filter(
			(entry) =>
				!(typeof entry?.find === "string" &&
					(captionMetaPosition(entry.find) || narrationMetaPosition(entry.find))),
		);
	}
	writeNarrationAtFinalPlaces(edit, stTracks, rawClipData, preserved.merge);
	for (const entry of captionMetaEntries) {
		writeCaptionMeta(edit, entry.trackIndex, entry.clipIndex, {
			words: entry.words,
			...(entry.cues.length > 0 ? { cues: entry.cues } : {}),
			...(entry.srtUrl ? { srtUrl: entry.srtUrl } : {}),
			...(entry.srtHash ? { srtHash: entry.srtHash } : {}),
		});
		// Seed the human-visible `CAPTION_SRT_<n>` fallback with the known URL so a
		// `{{ CAPTION_SRT_<n> }}` placeholder src resolves at render. When unknown
		// the save-time SRT upload fills it (and overwrites the placeholder src).
		if (entry.srtUrl) {
			writeCaptionSrtFallback(edit, entry.srtIndex, entry.srtUrl);
		}
	}

	// ── Reconcile the merge schema with the tokens actually in the edit ──
	//
	// This single scan is how both bind and unbind are recognised. A token the
	// author typed by hand (or that MCP wrote) registers itself; an entry whose
	// token is gone — the user toggled the merge field off, or deleted the `{{ }}`
	// from the copy — stops being advertised, so the template no longer claims a
	// column it does not use. Fallbacks on surviving entries are left alone.
	const foundKeys = new Set<string>();
	for (const stTrack of stTracks) {
		for (const stClip of stTrack.clips) {
			const asset = stClip.asset;
			for (const field of [asset?.text, asset?.html, (asset as Record<string, unknown> | undefined)?.css]) {
				if (!field) continue;
				for (const key of mergeKeysInString(String(field))) foundKeys.add(key);
			}
			if (typeof asset?.src === "string" && asset.src) {
				const src =
					asset.type === "svg" ? maskSvgPathData(asset.src) : asset.src;
				for (const key of mergeKeysInString(src)) foundKeys.add(key);
			}
			for (const key of styleMergeKeys(asset)) foundKeys.add(key);
		}
	}

	const existing = edit.merge ?? [];
	const kept: Array<{ find: string; replace: string }> = [];
	const seen = new Set<string>();
	// Where a plumbing key's entry sits in `kept`, so a duplicate can improve it.
	const keptAt = new Map<string, number>();
	for (const entry of existing) {
		const key = normalizeMergeKey(entry.find);
		// Plumbing entries are not tokens, so a token scan cannot vouch for them.
		const isPlumbing = isMetadataMergeKey(entry.find);
		if (!isPlumbing && !foundKeys.has(key)) continue;
		if (isPlumbing) {
			// Words are matched to a clip by position, so words with no caption clip
			// at theirs would be adopted by a caption clip added there later.
			const captionAt = captionMetaPosition(entry.find);
			if (captionAt) {
				const type = stTracks[captionAt.trackIndex]?.clips?.[captionAt.clipIndex]?.asset?.type;
				if (type !== "caption" && type !== "rich-caption") continue;
			}
			// One entry per key. Plumbing keys whose token is in the edit
			// (PRESENTER_OVERLAY, CLIP_SRC, CAPTION_SRT_n) were never marked seen
			// here, so the token scan below added another entry on every save. Of
			// the duplicates already saved, the last real value wins, which is the
			// one the load resolves, so the file keeps rendering as the editor shows it.
			const at = keptAt.get(key);
			if (at !== undefined) {
				if (mergeValueIsReal(key, entry.replace)) {
					kept[at] = { ...kept[at], replace: String(entry.replace) };
				}
				continue;
			}
			seen.add(key);
			keptAt.set(key, kept.length);
			kept.push(entry);
			continue;
		}
		if (seen.has(key)) continue;
		seen.add(key);
		// A bound clip's live content wins: editing the title updates the fallback
		// without anyone having to retype it. Only a real value may replace one,
		// and a clip still showing its own token (the entry had no default to
		// resolve it) has none to offer.
		const authored = mergeFallbacks.get(key);
		kept.push({
			...entry,
			find: key,
			replace: authored && mergeValueIsReal(key, authored) ? authored : String(entry.replace ?? ""),
		});
	}
	for (const key of foundKeys) {
		if (seen.has(key)) continue;
		seen.add(key);
		// Plumbing keys get an entry too when their token is really in the edit: a
		// `{{ CAPTION_SRT_0 }}` src with no entry to resolve it renders a broken
		// caption track. They are kept out of the user's column list downstream by
		// `publicMergeKeys`, not by being absent here.
		const authored = mergeFallbacks.get(key) ?? "";
		kept.push({ find: key, replace: mergeValueIsReal(key, authored) ? authored : "" });
	}
	// A merge entry is `find` and `replace` alone, as ShotStack's schema has it.
	// The `type` the open infers from where a token sits (inferMergeTypes) is a
	// hint for this session: nothing reads it from a saved template, and saved,
	// every open-and-save added it back to a template that had none.
	if (kept.length > 0 || existing.length > 0) edit.merge = kept.map((entry) => {
			const { type: _type, ...rest } = entry as typeof entry & { type?: unknown };
			return rest;
		});

	return edit;
}

/**
 * The row of its own a media clip added in the editor is saved on, when the
 * row it sits on cannot hold it (lib/media/drop-plan.ts): any file on a title,
 * graphics, captions or 3D row, which was written as the row's own asset type
 * (a title with no text, a grey rectangle) or, on captions, not at all; a
 * sound on a picture row, written as a video or image of an audio file; a
 * still named as one on a sound row; a video named as one on a still row.
 * Undefined: written on its row, as before. A picture on a video row stays (a
 * video the probe could not read is typed image, and the still correction in
 * openReelToShotstack goes by its name), as does a GIF that probed as video.
 */
function ownRowFor(
	trackType: string,
	mediaItem: ORMediaItem | undefined,
	src: string | undefined,
): MediaKind | undefined {
	const fileType = mediaItem?.type;
	if (NON_MEDIA_TRACK_TYPES.has(trackType)) {
		return fileType === "video" || fileType === "audio" ? fileType : "image";
	}
	if ((trackType === "video" || trackType === "image") && fileType === "audio") return "audio";
	if (trackType === "audio" && fileType === "image" && kindByName(mediaItem?.name, src) === "image") {
		return "image";
	}
	if (trackType === "image" && fileType === "video" && kindByName(mediaItem?.name, src) === "video") {
		return "video";
	}
	return undefined;
}

function trackTypeToAssetType(trackType: string): string {
	switch (trackType) {
		case "audio":
			return "audio";
		case "text":
			return "title";
		case "image":
		// A background is a full-canvas raster, so it leaves as a plain image and
		// is recognised on the way back in by its clip marker.
		case "background":
			return "image";
		case "graphics":
			return "shape";
		default:
			return "video";
	}
}
