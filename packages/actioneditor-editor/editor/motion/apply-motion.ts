/**
 * Apply a MotionSpec to any clip on any track: compile it against the canvas,
 * the face and the beat grid, then write keyframes, mask, props and SFX in one
 * undo step. Also the project-level Look and settings (persisted through the
 * `motion` extension bucket, see lib/editor/extensions.ts).
 *
 * How a compiled motion lands on an engine clip:
 * - media: the rest box becomes the clip's `fitBox` (cover-fitted), so the
 *   position keyframes are pixel offsets from rest and scale keyframes are
 *   plain multipliers. Rounded and circle frames are `borderRadius`, which
 *   moves with the clip; a feathered edge adds a mask on top.
 * - text, SVG, shape, sticker, lottie: position keyframes are canvas fractions
 *   (what those engines store) and scale multiplies the clip's own scale.
 * - a bezel frame is a stroke-only rectangle shape on a graphics track that
 *   carries the same x/y/scale/opacity keyframes.
 * - sounds go on the "SFX" audio track at the Look's gain; follow runs motion
 *   tracking on the footage underneath and pins the clip to it unless the
 *   track's confidence is poor, in which case the fixed rest stands.
 */

import type { TrackingAttachment } from "@actioneditor/core";
import type { MotionClipExt, MotionExt } from "@/lib/editor/extensions";
import { SHAPE_BASE_FRACTION } from "@/lib/editor/sideband/shape-clip";
import {
	compileMotion,
	type CompiledMotion,
	type FaceBox,
	DEFAULT_LOOK,
	isLook,
	LEAD_IN_SEC,
	maskSpec,
	type Look,
	type MotionClipKind,
	type MotionSpec,
	normalizeMotion,
	restZone,
} from "@/lib/template/components/motion";
import type { ZoneRect } from "@/lib/template/components/types";
import { getMotionTrackingBridge } from "../../bridges/motion-tracking-bridge";
import { usePipelineBrandGuideStore } from "../../stores/pipeline-brand-guide-store";
import { TIMELINE_LIST_ID } from "../../stores/project";
import { pushMotionEntry, useProjectStore } from "../../stores/project-store";
import { canvasRatioFromProject } from "../insert-template-component";
import {
	addTimelineClip,
	alignedEdge,
	dbToLinear,
	dropSfxTrackIfEmpty,
	type EditorClipInfo,
	engineEasing,
	ensureSfxTrack,
	ensureTrack,
	findEditorClip,
	findLottieClip,
	footageClipAt,
	type RawKF,
	readKeyframes,
	resolveMedia,
	saveKeyframes,
	setTimelineClipTiming,
} from "./editor-clips";
import { faceBoxAt } from "./face-box";
import { repaint } from "./look-paint";
import { type Followed, type PinOptions, pinClipToTrack, pinOf, unpinClip } from "./pin-to-track";
import {
	type ApplyMotionOptions,
	type ApplyMotionResult,
	MOTION_VERSION,
	type ProjectMotionSettings,
} from "./types";

/** Keyframe properties the compile owns; anything else on the clip is kept. */
const OWNED_PROPERTIES = new Set([
	"position.x",
	"position.y",
	"scale.x",
	"scale.y",
	"rotation",
	"opacity",
	"rotate3d.x",
	"rotate3d.y",
]);
const KF_PREFIX = "motion:";
/** Keyframes a graphic's recipe gave a part beside its motion (insert-graphic.ts applyPieceExtras). */
export const EXTRA_KF_PREFIX = "extra:";
/** Those of them that carry the part along a path. */
export const PATH_KF_PREFIX = `${EXTRA_KF_PREFIX}path:`;
/** Below this a tracked path is noise; the fixed rest is better than jitter. */
const FOLLOW_MIN_CONFIDENCE = 0.6;
const FOLLOW_MAX_SECONDS = 20;

// ── Project motion state ────────────────────────────────────────────────────

function readMotionExt(): MotionExt {
	const raw = useProjectStore.getState().project.motion as
		| MotionExt
		| undefined;
	return raw ? { ...raw, clips: { ...(raw.clips ?? {}) } } : { clips: {} };
}

function writeMotionExt(next: MotionExt): void {
	const project = useProjectStore.getState().project;
	useProjectStore.setState({
		project: { ...project, motion: next, modifiedAt: Date.now() },
	});
}

function readClipEntry(clipId: string): MotionClipExt | null {
	return readMotionExt().clips[clipId] ?? null;
}

function writeClipEntry(clipId: string, entry: MotionClipExt | null): void {
	const ext = readMotionExt();
	const before = ext.clips[clipId] ?? null;
	if (entry) ext.clips[clipId] = entry;
	else delete ext.clips[clipId];
	writeMotionExt(ext);
	pushMotionEntry(clipId, before, entry);
}

/** The spec stored on a clip, "custom" for hand-authored keyframes, or null when untouched. */
export function getClipMotion(clipId: string): MotionSpec | "custom" | null {
	return readClipEntry(clipId)?.spec ?? null;
}

/** The whole stored entry (spec plus the ids the compile created). */
export function getClipMotionEntry(clipId: string): MotionClipExt | null {
	return readClipEntry(clipId);
}

/** Mark the clip as hand-edited ("custom") without touching its keyframes. */
export function markClipMotionCustom(clipId: string): void {
	const existing = readClipEntry(clipId);
	writeClipEntry(clipId, { ...(existing ?? {}), spec: "custom" });
}

export function getProjectMotionSettings(): ProjectMotionSettings {
	const ext = readMotionExt();
	const s = ext.settings;
	if (s && isLook(s.look)) {
		return {
			look: s.look,
			soundsEnabled: Boolean(s.soundsEnabled),
			density:
				s.density === "light" || s.density === "heavy" ? s.density : "medium",
			snapToBeat: s.snapToBeat !== false,
			avoidFace: s.avoidFace !== false,
			motionVersion: s.motionVersion ?? 0,
		};
	}
	// No settings yet. A project that already has clips predates the feature
	// (legacy: sounds off); an empty one is new and gets the full defaults.
	const brandLook = usePipelineBrandGuideStore.getState().effective?.look;
	const project = useProjectStore.getState().project;
	const legacy = project.timeline.tracks.some((t) => t.clips.length > 0);
	return {
		look: brandLook && isLook(brandLook) ? brandLook : DEFAULT_LOOK,
		soundsEnabled: !legacy,
		density: "medium",
		snapToBeat: true,
		avoidFace: true,
		motionVersion: legacy ? 0 : MOTION_VERSION,
	};
}

export function setProjectMotionSettings(
	patch: Partial<ProjectMotionSettings>,
): ProjectMotionSettings {
	const next: ProjectMotionSettings = {
		...getProjectMotionSettings(),
		...patch,
		motionVersion: MOTION_VERSION,
	};
	const ext = readMotionExt();
	writeMotionExt({ ...ext, settings: next });
	return next;
}

/** Beat grid in timeline seconds from the beat-sync bridge (empty when no bed was analysed). */
export function timelineBeats(): number[] {
	const markers = useProjectStore.getState().project.timeline.beatMarkers ?? [];
	return markers.map((m) => m.time).sort((a, b) => a - b);
}

// ── Compile ─────────────────────────────────────────────────────────────────

function motionClipKind(info: EditorClipInfo): MotionClipKind {
	if (info.kind === "media")
		return info.mediaType === "video" ? "video" : "media";
	if (info.kind === "sticker") return "svg";
	return info.kind;
}

function hasCaptions(): boolean {
	const t = useProjectStore.getState().project.timeline;
	return (
		(t.subtitles?.length ?? 0) > 0 || t.tracks.some((tr) => tr.type === "captions")
	);
}

async function compileFor(
	info: EditorClipInfo,
	motion: Partial<MotionSpec>,
	opts: ApplyMotionOptions,
	settings: ProjectMotionSettings,
): Promise<CompiledMotion> {
	const { width, height } = useProjectStore.getState().project.settings;
	const look = opts.look ?? settings.look;
	const retime = opts.retime === true;
	// Not retiming: the clip's start is final, so the anchor sits one lead-in
	// after it and the compiled start lands back on the clip's own start.
	const anchor = retime ? info.startTime : info.startTime + LEAD_IN_SEC;
	const duration = retime
		? info.duration
		: Math.max(0.4, info.duration - LEAD_IN_SEC);
	let face = opts.face;
	if (face === undefined) {
		face =
			settings.avoidFace && (motion.avoidFace ?? true)
				? await faceBoxAt(anchor)
				: null;
	}
	const beats =
		opts.beats ?? (retime && settings.snapToBeat ? timelineBeats() : []);
	return compileMotion(motion, {
		ratio: canvasRatioFromProject(),
		canvasWidth: width,
		canvasHeight: height,
		clip: {
			kind: motionClipKind(info),
			start: anchor,
			duration,
			zone: opts.zone,
		},
		face,
		captionBand: hasCaptions(),
		beats,
		anchorWord: opts.anchorWord,
		kind: opts.kind,
		look,
		brand: usePipelineBrandGuideStore.getState().effective ?? null,
		soundsEnabled: opts.soundsEnabled ?? settings.soundsEnabled,
	});
}

// ── Engine writes ───────────────────────────────────────────────────────────

/** What a motion still keys beside a recipe's own keyframes: a property is the recipe's from its first one on. */
export function besideExtras(motion: RawKF[], extras: RawKF[]): RawKF[] {
	const from = new Map<string, number>();
	for (const { property, time } of extras) from.set(property, Math.min(time, from.get(property) ?? time));
	return motion.filter((k) => k.time < (from.get(k.property) ?? Number.POSITIVE_INFINITY));
}

/** `keepExtras`: a property the graphic's recipe keyed itself stays its own. */
function writeKeyframes(info: EditorClipInfo, incoming: RawKF[], keepExtras = false): void {
	const before = readKeyframes(info);
	const extras = keepExtras ? before.filter((k) => k.id.startsWith(EXTRA_KF_PREFIX)) : [];
	const kept = before.filter(
		(k) => extras.includes(k) || (!OWNED_PROPERTIES.has(k.property) && !k.id.startsWith(KF_PREFIX)),
	);
	saveKeyframes(info, [...kept, ...besideExtras(incoming, extras)]);
}

/** A clip on a path takes the frame round it along, from where the frame rests. */
export function moveFrameAlong(clipId: string): void {
	const clip = findEditorClip(clipId);
	const frame = findEditorClip(readClipEntry(clipId)?.frameClipId ?? "");
	const path = clip ? readKeyframes(clip).filter((k) => k.id.startsWith(PATH_KF_PREFIX)) : [];
	if (!clip || !frame || !path.length) return;
	const { width, height } = useProjectStore.getState().project.settings;
	const along = path.map((k) => {
		const axis = k.property === "position.x" ? "x" : "y";
		// A media clip keys pixels from where it rests, any other a place on the canvas.
		const moved = clip.kind === "media" ? k.value / (axis === "x" ? width : height) : k.value - clip.transform.position[axis];
		return { ...k, value: frame.transform.position[axis] + moved };
	});
	saveKeyframes(frame, [...besideExtras(readKeyframes(frame), along), ...along]);
}

/**
 * Engine keyframes for a compiled motion. `base` is the clip's rest scale for
 * non-media kinds (media rests at scale 1 inside its fit box).
 */
function engineKeyframes(
	c: CompiledMotion,
	info: EditorClipInfo,
	W: number,
	H: number,
	base: { x: number; y: number },
	idPrefix = KF_PREFIX,
): RawKF[] {
	const rect = c.props.rect;
	const cx = rect.x + rect.width / 2;
	const cy = rect.y + rect.height / 2;
	const pixel = info.kind === "media";
	const edge = alignedEdge(info, rect.width);
	const out: RawKF[] = [];
	let n = 0;
	const push = (property: string, time: number, value: number, easing: string) =>
		out.push({ id: `${idPrefix}${property}:${n++}`, time, property, value, easing });
	for (const k of c.keyframes) {
		const easing = engineEasing(k.easing);
		switch (k.property) {
			case "x":
				push("position.x", k.time, pixel ? k.value - cx : (k.value + edge) / W, easing);
				break;
			case "y":
				push("position.y", k.time, pixel ? k.value - cy : k.value / H, easing);
				break;
			case "scale":
				push("scale.x", k.time, k.value * base.x, easing);
				push("scale.y", k.time, k.value * base.y, easing);
				break;
			case "rotation":
				push("rotation", k.time, k.value, easing);
				break;
			case "opacity":
				push("opacity", k.time, Math.max(0, Math.min(1, k.value)), easing);
				break;
			case "rotateX":
				if (pixel) push("rotate3d.x", k.time, k.value, easing);
				break;
			case "rotateY":
				if (pixel) push("rotate3d.y", k.time, k.value, easing);
				break;
		}
	}
	return out;
}

function borderRadiusFor(c: CompiledMotion): number | undefined {
	const m = c.mask;
	if (!m) return undefined;
	const r = c.props.rect;
	if (m.shape === "circle" || m.shape === "pill")
		return Math.round(Math.min(r.width, r.height) / 2);
	if (m.shape === "rounded") return Math.round(m.cornerRadius);
	return undefined;
}

/** The corners of a frame's line and of the plate it goes round, in pixels or as round as they get; none without a frame. */
function shapeCorners(c: CompiledMotion): { cornerRadius: number } | undefined {
	const cut = maskSpec(c.spec.frame, c.props.rect);
	// In pixels, a small ring came out as a square with round corners.
	return cut && { cornerRadius: cut.shape === "rounded" ? cut.cornerRadius : 999 };
}

/** A shape of scale 1 is a square of this many pixels. */
const shapeUnit = (W: number, H: number) => Math.min(W, H) * SHAPE_BASE_FRACTION;

/** The box the clip rests in now, wherever its layout or a person put it; undefined when it was never given one. */
function restingZone(info: EditorClipInfo, entry: MotionClipExt): ZoneRect | undefined {
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const { position, scale } = info.transform;
	if (info.kind === "media") {
		const box = (info.transform as { fitBox?: ZoneRect }).fitBox;
		if (!box) return undefined;
		const w = box.w * scale.x;
		const h = box.h * scale.y;
		return { x: box.x + box.w / 2 + position.x / W - w / 2, y: box.y + box.h / 2 + position.y / H - h / 2, w, h };
	}
	const unit = shapeUnit(W, H);
	const { w, h } =
		info.kind === "shape" && entry.zone && entry.frameClipId
			? // A plate in a frame is as large as somebody made it.
				{ w: (scale.x * unit) / W, h: (scale.y * unit) / H }
			: (entry.zone ?? restZone(entry.spec === "custom" ? "center" : entry.spec.rest, canvasRatioFromProject(), hasCaptions()));
	return { x: position.x - alignedEdge(info, w) - w / 2, y: position.y - h / 2, w, h };
}

/**
 * Place the clip at rest and write its props; returns the base scale the keyframes multiply.
 * `tilted`: the angle on the clip is the last motion's own, so one without a tilt takes it off.
 * `laidOut`: a graphic gave the clip its box. Its plate for a picture still to come takes the frame's
 * size and corners, as the picture will.
 */
async function placeAtRest(
	info: EditorClipInfo,
	c: CompiledMotion,
	W: number,
	H: number,
	{ tilted, laidOut }: { tilted: boolean; laidOut: boolean },
): Promise<{ x: number; y: number }> {
	const s = useProjectStore.getState();
	const rect = c.props.rect;
	const cx = (rect.x + rect.width / 2) / W;
	const cy = (rect.y + rect.height / 2) / H;
	if (info.kind === "media") {
		s.updateClipTransform(info.id, {
			fitBox: { x: rect.x / W, y: rect.y / H, w: rect.width / W, h: rect.height / H },
			fitMode: "cover",
			position: { x: 0, y: 0 },
			scale: { x: 1, y: 1 },
			rotation: 0,
			opacity: 1,
			borderRadius: borderRadiusFor(c) ?? 0,
			...(c.props.rotateX || c.props.rotateY
				? { rotate3d: { x: c.props.rotateX ?? 0, y: c.props.rotateY ?? 0, z: 0 } }
				: tilted
					? { rotate3d: undefined }
					: {}),
			...(c.props.perspective ? { perspective: c.props.perspective } : {}),
		} as never);
		return { x: 1, y: 1 };
	}
	if (info.kind === "text") {
		s.updateTextTransform(info.id, { position: { x: cx + alignedEdge(info, rect.width) / W, y: cy } });
		if (c.props.shadow) {
			s.updateTextStyle(info.id, {
				shadowColor: c.props.shadow.color,
				shadowBlur: c.props.shadow.blur,
				shadowOffsetX: c.props.shadow.offsetX,
				shadowOffsetY: c.props.shadow.offsetY,
			} as never);
		}
		return { x: info.transform.scale.x || 1, y: info.transform.scale.y || 1 };
	}
	if (info.kind === "lottie") {
		s.updateLottieClip(info.id, {
			transform: { ...info.transform, position: { x: cx, y: cy } },
		});
		return { x: info.transform.scale.x || 1, y: info.transform.scale.y || 1 };
	}
	const unit = shapeUnit(W, H);
	const framed = info.kind === "shape" && laidOut && c.props.frame ? { x: rect.width / unit, y: rect.height / unit } : undefined;
	s.updateShapeTransform(info.id, { position: { x: cx, y: cy }, ...(framed ? { scale: framed } : {}) });
	if (framed) s.updateShapeStyle(info.id, shapeCorners(c) ?? {});
	if (info.kind === "shape" && c.props.shadow) {
		s.updateShapeStyle(info.id, {
			shadow: {
				color: c.props.shadow.color,
				blur: c.props.shadow.blur,
				offsetX: c.props.shadow.offsetX,
				offsetY: c.props.shadow.offsetY,
			},
		});
	}
	try {
		const { syncGraphicsSideband } = await import("../../services/mcp-editor-ops");
		syncGraphicsSideband(useProjectStore, info.id, info.kind);
	} catch {
		// The sideband is a save-time nicety; a missing export is not a failed apply.
	}
	return framed ?? { x: info.transform.scale.x || 1, y: info.transform.scale.y || 1 };
}

async function applyMask(
	info: EditorClipInfo,
	c: CompiledMotion,
	previous: string[] | undefined,
	W: number,
	H: number,
): Promise<string[]> {
	if (info.kind !== "media") return [];
	const { useEngineStore } = await import("../../stores/engine-store");
	const engine = await useEngineStore.getState().getMaskEngine();
	engine.resize(W, H);
	for (const id of previous ?? []) if (engine.getMask(id)) engine.deleteMask(id);
	// Corners ride on borderRadius and move with the clip; only a soft edge
	// needs the mask engine.
	if (!c.mask || c.mask.feather <= 0) return [];
	const r = c.props.rect;
	const mask =
		c.mask.shape === "circle"
			? engine.createShapeMask(info.id, {
					type: "ellipse",
					cx: (r.x + r.width / 2) / W,
					cy: (r.y + r.height / 2) / H,
					rx: r.width / 2 / W,
					ry: r.height / 2 / H,
				})
			: engine.createShapeMask(info.id, {
					type: "rectangle",
					x: r.x / W,
					y: r.y / H,
					width: r.width / W,
					height: r.height / H,
					cornerRadius: Math.min(0.5, c.mask.cornerRadius / Math.max(1, Math.min(r.width, r.height))),
				});
	engine.setFeathering(mask.id, c.mask.feather);
	return [mask.id];
}

async function applyFrame(
	c: CompiledMotion,
	previous: string | undefined,
	W: number,
	H: number,
	start: number,
	duration: number,
): Promise<string | undefined> {
	const s = useProjectStore.getState();
	if (previous && s.getShapeClip(previous)) s.deleteShapeClip(previous);
	const f = c.props.frame;
	if (!f) return undefined;
	const r = c.props.rect;
	const box = {
		x: r.x - f.padding,
		y: r.y - f.padding,
		w: r.width + f.padding * 2,
		h: r.height + f.padding * 2 + f.paddingBottom,
	};
	const trackId = await ensureTrack("graphics", start, duration);
	if (!trackId) return undefined;
	const clip = s.createShapeClip(trackId, start, "rectangle", duration, {
		fill: { type: "none", opacity: 1 },
		stroke: { color: f.strokeColor, width: Math.max(1, f.strokeWidth) },
		...shapeCorners(c),
	} as never);
	if (!clip) return undefined;
	const unit = shapeUnit(W, H);
	const base = { x: box.w / unit, y: box.h / unit };
	useProjectStore.getState().updateShapeTransform(clip.id, {
		position: { x: (box.x + box.w / 2) / W, y: (box.y + box.h / 2) / H },
		scale: base,
		opacity: 1,
	});
	const frameInfo = findEditorClip(clip.id);
	if (frameInfo) {
		const kfs = engineKeyframes(c, frameInfo, W, H, base, `${KF_PREFIX}frame:`);
		useProjectStore.getState().updateGraphicClipKeyframes(clip.id, kfs as never);
	}
	return clip.id;
}

async function removeSounds(ids: string[] | undefined): Promise<void> {
	if (!ids?.length) return;
	const s = useProjectStore.getState();
	const live = new Set(s.project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)));
	for (const id of ids) if (live.has(id)) await s.removeClip(id);
	await dropSfxTrackIfEmpty();
}

async function addSounds(c: CompiledMotion, clipStart: number): Promise<string[]> {
	if (c.sounds.length === 0) return [];
	const trackId = await ensureSfxTrack();
	if (!trackId) return [];
	const out: string[] = [];
	for (const sound of c.sounds) {
		const mediaId = await resolveMedia(`/sfx/${sound.sfx}.wav`, "audio");
		if (!mediaId) continue;
		const at = Math.max(0, clipStart + sound.at);
		const clipId = await addTimelineClip(trackId, mediaId, at);
		if (!clipId) continue;
		useProjectStore.getState().setClipVolume(clipId, dbToLinear(sound.gainDb));
		out.push(clipId);
	}
	if (out.length === 0) await dropSfxTrackIfEmpty();
	return out;
}

/**
 * Run motion tracking for a `follow` spec and pin the clip to the result: the
 * enter/exit position keys give way to the path, the opacity, scale and
 * rotation keys stay. The region is seeded from the face box when one is
 * known; the "face" tracker re-finds the face each frame. A clip somebody
 * pinned to an object stays pinned (`pin`).
 */
async function applyFollow(
	info: EditorClipInfo,
	c: CompiledMotion,
	start: number,
	duration: number,
	W: number,
	H: number,
	face: FaceBox | null,
	frameClipId: string | undefined,
	pin: TrackingAttachment | undefined,
): Promise<ApplyMotionResult["tracking"]> {
	const bridge = getMotionTrackingBridge();
	bridge.removeAttachment(info.id);
	if (!c.follow) {
		// Where the two are no longer on screen together there is nothing to follow.
		if (pin) await pinClipToTrack(info.id, pin.trackId, { ...pin, frameClipId }).catch(() => {});
		return undefined;
	}
	const footage = footageClipAt(start + LEAD_IN_SEC, info.id);
	if (!footage || footage.mediaType !== "video") return { fellBack: true };
	const media = useProjectStore.getState().getMediaItem(footage.mediaId ?? "");
	const sw = media?.metadata.width || W;
	const sh = media?.metadata.height || H;
	const fps = media?.metadata.frameRate || 30;
	const onFace = c.follow.target === "face";
	const size = onFace ? 0.3 : 0.2;
	const region =
		onFace && face
			? {
					x: Math.round(sw * face.x),
					y: Math.round(sh * face.y),
					width: Math.max(8, Math.round(sw * face.w)),
					height: Math.max(8, Math.round(sh * face.h)),
				}
			: {
					x: Math.round(sw * (0.5 - size / 2)),
					y: Math.round(sh * (onFace ? 0.2 : 0.4)),
					width: Math.round(sw * size),
					height: Math.round(sh * size),
				};
	try {
		const data = await bridge.trackClip(footage.id, region, {
			algorithm: onFace ? "face" : "optical-flow",
			startFrame: Math.max(0, Math.round((start - footage.startTime) * fps)),
			maxSeconds: Math.min(FOLLOW_MAX_SECONDS, duration + 1),
			smoothing: 4,
			confidenceThreshold: FOLLOW_MIN_CONFIDENCE,
		});
		const avg =
			data.confidence.length > 0
				? data.confidence.reduce((a, b) => a + b, 0) / data.confidence.length
				: 0;
		if (avg < FOLLOW_MIN_CONFIDENCE || data.keyframes.length < 2) {
			return { trackId: data.trackId, averageConfidence: avg, fellBack: true };
		}
		const offset = { x: c.follow.offset.x * W, y: c.follow.offset.y * H };
		await pinClipToTrack(info.id, data.trackId, { offset, applyScale: false, applyRotation: false, frameClipId });
		return { trackId: data.trackId, averageConfidence: avg, fellBack: false };
	} catch {
		return { fellBack: true };
	}
}

// ── Public apply ────────────────────────────────────────────────────────────

/** Compile and apply; replaces the clip's keyframes/mask/props in one undo step. */
export async function applyMotionToClip(
	clipId: string,
	motion: Partial<MotionSpec> | "custom",
	opts: ApplyMotionOptions = {},
): Promise<ApplyMotionResult> {
	const info = findEditorClip(clipId) ?? (await findLottieClip(clipId));
	if (!info) {
		return { ok: false, clipId, applied: "custom", soundClipIds: [], error: `No clip "${clipId}".` };
	}
	if (motion === "custom") {
		markClipMotionCustom(clipId);
		return { ok: true, clipId, applied: "custom", soundClipIds: readClipEntry(clipId)?.soundClipIds ?? [] };
	}
	const settings = getProjectMotionSettings();
	const previous = readClipEntry(clipId);
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const history = useProjectStore.getState().actionHistory;
	const group = opts.group !== false;
	if (group) history.beginGroup(opts.label ?? "Motion");
	try {
		const zone = opts.zone ?? (opts.keepPlace && previous ? restingZone(info, previous) : undefined);
		const compiled = await compileFor(info, motion, { ...opts, zone }, settings);
		const start = opts.retime ? compiled.clipStart : info.startTime;
		const duration = opts.retime ? compiled.clipDuration : info.duration;
		if (opts.retime && (start !== info.startTime || duration !== info.duration)) {
			if (info.kind === "media") setTimelineClipTiming(clipId, start, duration);
			else if (info.kind === "text") {
				const { useEngineStore } = await import("../../stores/engine-store");
				useEngineStore.getState().getTitleEngine()?.updateTextClip(clipId, { startTime: start, duration });
			}
		}
		const was = previous && previous.spec !== "custom" ? previous.spec : null;
		const tilted = was?.emphasis === "tilt3d";
		const pin = opts.keepPlace && !was?.follow ? pinOf(info) : undefined;
		const base = await placeAtRest(info, compiled, W, H, { tilted, laidOut: Boolean(opts.zone ?? previous?.zone) });
		writeKeyframes(info, engineKeyframes(compiled, info, W, H, base), opts.keepPlace === true);
		const maskIds = await applyMask(info, compiled, previous?.maskIds, W, H);
		const frameClipId = await applyFrame(compiled, previous?.frameClipId, W, H, start, duration);
		await removeSounds(previous?.soundClipIds);
		const soundClipIds = await addSounds(compiled, start);
		const tracking = await applyFollow(
			info,
			compiled,
			start,
			duration,
			W,
			H,
			compiled.follow?.target === "face" ? (opts.face ?? (await faceBoxAt(start + LEAD_IN_SEC))) : null,
			frameClipId,
			pin,
		);
		const laidOut = opts.zone ?? (opts.keepPlace ? previous?.zone : undefined);
		const paint = opts.paint ?? previous?.paint;
		const entry: MotionClipExt = {
			spec: compiled.spec,
			...(frameClipId ? { frameClipId } : {}),
			...(soundClipIds.length ? { soundClipIds } : {}),
			...(maskIds.length ? { maskIds } : {}),
			...(opts.kind ?? previous?.kind ? { kind: opts.kind ?? previous?.kind } : {}),
			...(laidOut ? { zone: { x: laidOut.x, y: laidOut.y, w: laidOut.w, h: laidOut.h } } : {}),
			...(paint ? { paint } : {}),
		};
		writeClipEntry(clipId, entry);
		moveFrameAlong(clipId);
		if (!readMotionExt().settings) setProjectMotionSettings({});
		return {
			ok: true,
			clipId,
			applied: compiled.spec,
			soundClipIds,
			...(tracking ? { tracking } : {}),
			compiled,
		};
	} catch (err) {
		return {
			ok: false,
			clipId,
			applied: normalizeMotion(motion),
			soundClipIds: [],
			error: err instanceof Error ? err.message : String(err),
		};
	} finally {
		if (group) history.endGroup();
	}
}

/**
 * How to change a clip's motion and nothing else about it. `asked` names the knobs being set: a new
 * `rest` moves the clip there; any other leaves it in place. The sounds of a graphic were put on the
 * SFX lane by its recipe, so its parts get no second set unless `sound` itself is asked for.
 */
export function inPlaceOptions(clipId: string, asked: readonly string[] = []): ApplyMotionOptions {
	const entry = readClipEntry(clipId);
	return {
		...(entry?.kind ? { kind: entry.kind } : {}),
		...(asked.includes("rest") ? {} : { keepPlace: true }),
		...(entry?.kind && !entry.soundClipIds?.length && !asked.includes("sound") ? { soundsEnabled: false } : {}),
	};
}

/** Pin a clip, and its motion's frame, to a tracked object in one undo step. Answers what of the object it follows. */
export async function pinClip(clipId: string, trackId: string, opts: PinOptions = {}): Promise<Followed[]> {
	const history = useProjectStore.getState().actionHistory;
	history.beginGroup("Pin to tracked object");
	try {
		return await pinClipToTrack(clipId, trackId, { ...opts, frameClipId: readClipEntry(clipId)?.frameClipId });
	} finally {
		history.endGroup();
	}
}

/** Unpin a clip from the object it follows, in one undo step; its own motion brings it in again. */
export async function releaseClip(clipId: string): Promise<void> {
	const entry = readClipEntry(clipId);
	const history = useProjectStore.getState().actionHistory;
	history.beginGroup("Unpin from tracked object");
	try {
		await unpinClip(clipId, entry?.frameClipId);
		if (!entry || entry.spec === "custom") return;
		const { follow: _follow, ...spec } = entry.spec;
		await applyMotionToClip(clipId, spec, { ...inPlaceOptions(clipId), group: false });
	} finally {
		history.endGroup();
	}
}

/** Remove what a compile added (frame, sounds, masks, attachment) and forget the spec. */
export async function clearClipMotion(clipId: string): Promise<void> {
	const entry = readClipEntry(clipId);
	if (!entry) return;
	const s = useProjectStore.getState();
	if (entry.frameClipId && s.getShapeClip(entry.frameClipId)) s.deleteShapeClip(entry.frameClipId);
	await removeSounds(entry.soundClipIds);
	if (entry.maskIds?.length) {
		const { useEngineStore } = await import("../../stores/engine-store");
		const engine = await useEngineStore.getState().getMaskEngine();
		for (const id of entry.maskIds) if (engine.getMask(id)) engine.deleteMask(id);
	}
	writeClipEntry(clipId, null);
}

/** The frames these kinds gave their own words and plate until 2026-12-27: white boxes over them. */
const BOXED: Record<string, MotionSpec["frame"]> = {
	callout_box: "rounded",
	quote_card: "rounded",
	url_bar: "pill",
	split_vs: "circle",
	cycle: "circle",
	flow: "rounded",
};

/** The motion of a part made back then, without that box. Its outline becomes as wide on every side. */
export function withoutBox<S extends Partial<MotionSpec>>(clipId: string, kind: string | undefined, spec: S): S {
	const s = useProjectStore.getState();
	const plate = s.getShapeClip(clipId);
	if (!kind || !(plate || s.getTextClip(clipId))) return spec;
	if (plate?.style.stroke.width) s.updateShapeStyle(clipId, { stroke: { even: true } } as never);
	return spec.frame === BOXED[kind] ? { ...spec, frame: "none" } : spec;
}

/**
 * Set the project Look in one undo step. With `recompile` (default true) every non-custom clip moves as
 * it does in that Look, and every graphic takes its colours and font (look-paint.ts).
 */
export async function setProjectLook(
	look: Look,
	opts: { recompile?: boolean } = {},
): Promise<{ ok: true; look: Look; recompiled: number }> {
	const history = useProjectStore.getState().actionHistory;
	let recompiled = 0;
	history.beginGroup(`Look: ${look}`);
	try {
		const before = getProjectMotionSettings().look;
		setProjectMotionSettings({ look });
		pushMotionEntry(TIMELINE_LIST_ID, before, look);
		if (opts.recompile === false) return { ok: true, look, recompiled };
		for (const [clipId, entry] of Object.entries(readMotionExt().clips)) {
			const paint = repaint(clipId, entry, look);
			if (entry.spec !== "custom") {
				// A part with its paints kept was made since: a frame it has was picked by a person.
				const spec = entry.paint ? entry.spec : withoutBox(clipId, entry.kind, entry.spec);
				const res = await applyMotionToClip(clipId, spec, { ...inPlaceOptions(clipId), group: false, look, paint });
				if (res.ok) {
					recompiled += 1;
					continue;
				}
			}
			// Motion made by hand stays; the colours are the new Look's all the same.
			if (paint) writeClipEntry(clipId, { ...entry, paint });
		}
	} finally {
		history.endGroup();
	}
	return { ok: true, look, recompiled };
}
