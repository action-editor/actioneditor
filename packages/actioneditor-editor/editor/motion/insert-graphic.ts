/**
 * Insert a graphic kind from the catalog onto the open timeline at the
 * playhead (or `atTime`), compile its motion against the face and beats, and
 * put its sounds on the SFX track. One undo step for the whole graphic.
 *
 * The recipe (lib/template/components/graphics-recipes.ts) decides the pieces
 * and their layout; this file turns each piece into an engine clip and hands
 * its motion to `applyMotionToClip` with the piece's zone pinned, so the
 * recipe's layout wins over the rest knob while enter/idle/exit, the frame and
 * the shadow still come from the compile.
 */

import { shapeToPath, type TextStyle } from "@actioneditor/core";
import { SHAPE_BASE_FRACTION } from "@/lib/editor/sideband/shape-clip";
import { getEditorHost } from "@/packages/editor-host";
import { getGraphicKind } from "@/lib/template/components/graphics-catalog";
import { compileGraphic, svgInZone } from "@/lib/template/components/graphics-recipes";
import { LEAD_IN_SEC, restZone, snapToBeat } from "@/lib/template/components/motion";
import type { CompiledClip } from "@/lib/template/components/types";
import {
	isUserKindSlug,
	parseUserGraphicKind,
	type UserGraphicKind,
} from "@/lib/template/components/user-kinds";
import { usePipelineBrandGuideStore } from "../../stores/pipeline-brand-guide-store";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import {
	canvasRatioFromProject,
	placeholderValues,
	textBox,
} from "../insert-template-component";
import {
	applyMotionToClip,
	besideExtras,
	EXTRA_KF_PREFIX,
	getProjectMotionSettings,
	moveFrameAlong,
	PATH_KF_PREFIX,
	setProjectMotionSettings,
	timelineBeats,
} from "./apply-motion";
import {
	addTimelineClip,
	bumpTimelineDuration,
	dbToLinear,
	dropSfxTrackIfEmpty,
	ensureSfxTrack,
	ensureTrack,
	findEditorClip,
	footageClipAt,
	type RawKF,
	readKeyframes,
	resolveMedia,
	saveKeyframes,
	setTimelineClipTiming,
} from "./editor-clips";
import { faceBoxAt } from "./face-box";
import { paintIn } from "./look-paint";
import type { InsertGraphicOptions, InsertGraphicResult } from "./types";

let lastInserted: string[] = [];

/** The clip ids a graphic insert produced, newest first (for "Save as my graphic"). */
export function lastInsertedGraphicClipIds(): string[] {
	return [...lastInserted];
}

function zOrder(kind: CompiledClip["kind"]): number {
	switch (kind) {
		case "background":
			return 0;
		case "media":
		case "video":
			return 1;
		case "shape":
		case "svg":
		case "lottie":
			return 2;
		case "text":
			return 3;
		case "particle":
			return 4;
		default:
			return 5;
	}
}

/** What the square a shape is drawn in is stretched by to fill its zone. */
export function shapeInZone(zone: { w: number; h: number }, W: number, H: number): { x: number; y: number } {
	const unit = Math.min(W, H) * SHAPE_BASE_FRACTION;
	return { x: (zone.w * W) / unit, y: (zone.h * H) / unit };
}

interface Placed {
	clipId: string;
	piece: CompiledClip;
}

/** A shape made without a word about its outline gets the default shape's blue one. */
const NO_OUTLINE = { width: 0 };

async function placeMedia(
	piece: CompiledClip,
	trackId: string,
	start: number,
	W: number,
	H: number,
): Promise<string | null> {
	const s = useProjectStore.getState();
	if (piece.src) {
		const mediaId = await resolveMedia(piece.src, piece.kind === "video" ? "video" : "image");
		if (mediaId) {
			const clipId = await addTimelineClip(trackId, mediaId, start);
			if (clipId) {
				setTimelineClipTiming(clipId, start, piece.duration, Math.max(0, piece.trimStart ?? 0));
				useProjectStore.getState().updateClipTransform(clipId, {
					fitBox: { x: piece.zone.x, y: piece.zone.y, w: piece.zone.w, h: piece.zone.h },
					fitMode: piece.mediaFit === "contain" ? "contain" : "cover",
					position: { x: 0, y: 0 },
					scale: { x: 1, y: 1 },
					opacity: 1,
				} as never);
				const volume = piece.muted ? 0 : piece.volume;
				if (volume !== undefined) useProjectStore.getState().setClipVolume(clipId, volume);
				if (piece.rotate3d) useProjectStore.getState().updateClipRotate3D(clipId, piece.rotate3d);
				return clipId;
			}
		}
	}
	// No source (a placeholder slot): a plate in the zone, so the layout shows.
	const plate = s.createShapeClip(trackId, start, "rectangle", piece.duration, {
		fill: { type: "solid", color: piece.plateColor ?? "#2a2a2a", opacity: 1 },
		stroke: NO_OUTLINE,
		...(piece.shape?.cornerRadius ? { cornerRadius: piece.shape.cornerRadius } : {}),
	} as never);
	if (!plate) return null;
	useProjectStore.getState().updateShapeTransform(plate.id, {
		position: { x: piece.zone.x + piece.zone.w / 2, y: piece.zone.y + piece.zone.h / 2 },
		scale: shapeInZone(piece.zone, W, H),
		opacity: 1,
	});
	return plate.id;
}

function placeShape(piece: CompiledClip, trackId: string, start: number, W: number, H: number): string | null {
	const s = useProjectStore.getState();
	const shape = piece.shape ?? { type: "rectangle" as const, fill: piece.color ?? "#ffffff" };
	const clip = s.createShapeClip(trackId, start, shape.type === "circle" ? "circle" : "rectangle", piece.duration, {
		// The fill holds the piece's see-through, as in a composed deck: its motion keys the clip's own opacity.
		fill: shape.fill === "none" || !shape.fill ? { type: "none", opacity: 1 } : { type: "solid", color: shape.fill, opacity: piece.opacity ?? 1 },
		stroke: shape.stroke ? { color: shape.stroke, width: shape.strokeWidth ?? 2, even: true } : NO_OUTLINE,
		...(shape.cornerRadius != null ? { cornerRadius: shape.cornerRadius } : {}),
	} as never);
	if (!clip) return null;
	useProjectStore.getState().updateShapeTransform(clip.id, {
		position: { x: piece.zone.x + piece.zone.w / 2, y: piece.zone.y + piece.zone.h / 2 },
		scale: shapeInZone(piece.zone, W, H),
		opacity: 1,
	});
	return clip.id;
}

function placeSvg(piece: CompiledClip, trackId: string, start: number, W: number, H: number): string | null {
	if (!piece.svg) return null;
	const s = useProjectStore.getState();
	const clip = s.importSVG(piece.svg, trackId, start, piece.duration);
	if (!clip) return null;
	const { scale } = svgInZone(piece.svg, piece.zone, W, H);
	s.updateSVGClip(clip.id, {
		transform: {
			...clip.transform,
			position: { x: piece.zone.x + piece.zone.w / 2, y: piece.zone.y + piece.zone.h / 2 },
			scale: { x: scale, y: scale },
		},
	} as never);
	return clip.id;
}

async function placeLottie(piece: CompiledClip, trackId: string, start: number, W: number, H: number): Promise<string | null> {
	const src = piece.lottie ?? (piece.src ? { url: piece.src } : undefined);
	// No animation yet (the panel's placeholder, or an empty value): a plate in
	// the zone, the same as an empty media slot, rather than a Lottie clip the
	// store refuses with a console error.
	if (!src || (!src.json && !src.url && !src.mediaId)) return placeMedia(piece, trackId, start, W, H);
	const clip = await useProjectStore.getState().createLottieClip({
		url: src.url,
		mediaId: src.mediaId,
		animationJson: src.json,
		startTime: start,
		duration: piece.duration,
		trackId,
		transform: {
			position: { x: piece.zone.x + piece.zone.w / 2, y: piece.zone.y + piece.zone.h / 2 },
			scale: { x: Math.max(0.05, piece.zone.w), y: Math.max(0.05, piece.zone.w) },
			rotation: 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 1,
		},
		loop: true,
	});
	// A value that names no Lottie document (a media id no library item holds):
	// the same plate, rather than a clip that draws nothing.
	return clip ? clip.id : placeMedia(piece, trackId, start, W, H);
}

function placeText(piece: CompiledClip, trackId: string, start: number): string | null {
	const s = useProjectStore.getState();
	const { width: W, height: H } = s.project.settings;
	const kept = (piece.textStyle ?? {}) as Partial<TextStyle>;
	const align = kept.textAlign ?? piece.textAlign ?? "center";
	const box = textBox(piece, align === "justify" ? "left" : align, W);
	const clip = s.createTextClip(trackId, start, piece.text || piece.slotKey, piece.duration, {
		fontFamily: piece.fontFamily ?? "Inter",
		fontSize: piece.fontSize ?? 48,
		fontWeight: (piece.fontWeight ?? 700) as never,
		color: piece.textColor ?? "#ffffff",
		textAlign: align,
		...kept,
		...(kept.fontSize ? { fontSize: Math.round((kept.fontSize * Math.min(W, H)) / 1080) } : {}),
		maxWidth: box.maxWidth,
	});
	if (!clip) return null;
	useProjectStore.getState().updateTextTransform(clip.id, { position: box.position });
	if (piece.textShadow) {
		useProjectStore.getState().updateTextStyle(clip.id, {
			shadowColor: "rgba(0,0,0,0.6)",
			shadowBlur: 8,
			shadowOffsetX: 0,
			shadowOffsetY: 3,
		} as never);
	}
	return clip.id;
}

async function placeParticle(piece: CompiledClip, hostClipId: string | null, start: number): Promise<string | null> {
	const host = hostClipId ?? footageClipAt(start + LEAD_IN_SEC)?.id ?? null;
	if (!host) return null;
	const { getParticleEngine, PARTICLE_PRESETS, getParticlePresetById } = await import("@actioneditor/core");
	const type = piece.particle ?? "sparkle-magic";
	const preset =
		getParticlePresetById(type) ?? PARTICLE_PRESETS.find((p) => p.type === type) ?? PARTICLE_PRESETS[0];
	if (!preset) return null;
	const id = `particle-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	getParticleEngine().addEffect({
		id,
		clipId: host,
		type: preset.type,
		startTime: start,
		duration: piece.duration,
		config: preset.config,
		enabled: true,
	} as never);
	const project = useProjectStore.getState().project;
	useProjectStore.setState({ project: { ...project, modifiedAt: Date.now() } });
	return id;
}

async function placeSound(piece: CompiledClip, start: number, gainOffsetDb: number): Promise<string | null> {
	const src = piece.sfx ? `/sfx/${piece.sfx}.wav` : piece.src;
	if (!src) return null;
	const trackId = await ensureSfxTrack();
	if (!trackId) return null;
	const mediaId = await resolveMedia(src, "audio");
	if (!mediaId) return null;
	const clipId = await addTimelineClip(trackId, mediaId, start);
	if (!clipId) return null;
	// A saved graphic's sound: the part of its file it was.
	if (!piece.sfx) setTimelineClipTiming(clipId, start, piece.duration, piece.trimStart ?? 0);
	useProjectStore.getState().setClipVolume(clipId, piece.sfx ? dbToLinear((piece.gainDb ?? -12) + gainOffsetDb) : (piece.volume ?? 1));
	return clipId;
}

/** When a piece that fills or is uncovered starts to, and when it is done, in seconds of the clip. */
function growTimes({ duration, fillLength }: CompiledClip): { lead: number; end: number } {
	return { lead: Math.min(LEAD_IN_SEC, duration / 4), end: duration - (fillLength ? 0.2 : duration * 0.5) };
}

/** Path, zoom and fill keyframes a recipe piece carries beside its MotionSpec. */
export function applyPieceExtras(piece: CompiledClip, clipId: string, W: number, H: number): void {
	const info = findEditorClip(clipId);
	if (!info) return;
	const add = (keys: Array<Omit<RawKF, "id">>, prefix = EXTRA_KF_PREFIX) => {
		const extras = keys.map((k, i) => ({ id: `${prefix}${k.property}:${i}`, ...k }));
		saveKeyframes(info, [...besideExtras(readKeyframes(info), extras), ...extras]);
	};
	const pixel = info.kind === "media";
	const cx = piece.zone.x + piece.zone.w / 2;
	const cy = piece.zone.y + piece.zone.h / 2;
	/** A place on the canvas (0..1) as this clip keys it: a media clip in pixels from where it rests. */
	const atX = (x: number) => (pixel ? (x - cx) * W : x);
	const atY = (y: number) => (pixel ? (y - cy) * H : y);
	if (piece.pathPoints && piece.pathPoints.length >= 2) {
		add(
			piece.pathPoints.flatMap((p) => [
				{ time: p.t, property: "position.x", value: atX(p.x), easing: "ease-in-out" },
				{ time: p.t, property: "position.y", value: atY(p.y), easing: "ease-in-out" },
			]),
			PATH_KF_PREFIX,
		);
		moveFrameAlong(clipId);
	}
	// Zoomed by what it shows of the picture: a move takes the picture's box along, out of the frame round it.
	// A plate for a picture still to come has nothing to zoom.
	if (piece.zoomTo && pixel) {
		const { x, y, scale } = piece.zoomTo;
		const { crop = { x: 0, y: 0, width: 1, height: 1 } } = info.transform;
		/** What is cut off in front of the point that stays put, which lies at this share of the box. */
		const cutOff = (size: number, share: number) => size * (1 - 1 / scale) * Math.max(0, Math.min(1, share));
		const zoom = (property: string, from: number, to: number) => [
			{ time: 0, property, value: from, easing: "ease-in-out" },
			{ time: piece.duration, property, value: to, easing: "ease-in-out" },
		];
		useProjectStore.getState().updateClipTransform(clipId, { crop });
		add([
			...zoom("crop.x", crop.x, crop.x + cutOff(crop.width, (x - piece.zone.x) / piece.zone.w)),
			...zoom("crop.y", crop.y, crop.y + cutOff(crop.height, (y - piece.zone.y) / piece.zone.h)),
			...zoom("crop.width", crop.width, crop.width / scale),
			...zoom("crop.height", crop.height, crop.height / scale),
		]);
	}
	// A picture that is uncovered is cut, not grown (applyPieceMasks). The plate standing in for one grows, as a bar does.
	if (piece.fillLength || (piece.wipeReveal && !pixel)) {
		const full = pixel ? 1 : info.transform.scale.x || 1;
		const { lead, end } = growTimes(piece);
		/** One value until the lead-in is over, another at the end. */
		const grow = (property: string, from: number, to: number) => [
			{ time: 0, property, value: from, easing: "linear" },
			{ time: lead, property, value: from, easing: "linear" },
			{ time: end, property, value: to, easing: piece.fillLength ? "linear" : "ease-out" },
		];
		// A clip grows on both sides of its middle. A bar's middle moves along, so its left end stays put.
		const width = pixel ? piece.zone.w : (full * Math.min(W, H) * SHAPE_BASE_FRACTION) / W;
		add([...grow("scale.x", 0.001, full), ...grow("position.x", atX(cx - width / 2), atX(cx))]);
	}
}

/** The masks a recipe piece carries: a picture uncovered from the left (before_after), and a hole that everything around is dimmed by (highlight_box). */
export async function applyPieceMasks(piece: CompiledClip, clipId: string, W: number, H: number): Promise<void> {
	const { maskHole: hole, zone } = piece;
	const uncovered = piece.wipeReveal && findEditorClip(clipId)?.kind === "media";
	if (!hole && !uncovered) return;
	const { useEngineStore } = await import("../../stores/engine-store");
	const engine = await useEngineStore.getState().getMaskEngine();
	engine.resize(W, H);
	if (uncovered) {
		const upTo = (share: number) => ({ type: "rectangle", x: zone.x, y: zone.y, width: zone.w * share, height: zone.h }) as const;
		const mask = engine.createShapeMask(clipId, upTo(1));
		const { lead, end } = growTimes(piece);
		const from = engine.addMaskKeyframe(mask.id, lead, shapeToPath(upTo(0)));
		engine.addMaskKeyframe(mask.id, end, shapeToPath(upTo(1)));
		if (from) engine.setKeyframeEasing(mask.id, from.id, "ease-out");
	}
	if (!hole) return;
	const mask =
		hole.shape === "circle"
			? engine.createShapeMask(clipId, {
					type: "ellipse",
					cx: hole.x + hole.w / 2,
					cy: hole.y + hole.h / 2,
					rx: hole.w / 2,
					ry: hole.h / 2,
				})
			: engine.createShapeMask(clipId, { type: "rectangle", x: hole.x, y: hole.y, width: hole.w, height: hole.h, cornerRadius: 0.08 });
	engine.setInverted(mask.id, true);
	engine.setFeathering(mask.id, 6);
}

/** A saved kind with its pieces, from the guest store or the account's template_components; throws with the reason it could not be read. */
async function loadUserKind(slug: string): Promise<UserGraphicKind> {
	if (!getEditorHost().storage.account) {
		const { listGuestGraphicKinds } = await import("./save-user-kind");
		const kept = (await listGuestGraphicKinds()).find((k) => k.slug === slug);
		if (!kept) throw new Error(`No saved graphic "${slug}" in this browser.`);
		return kept;
	}
	// template_component_list names the kinds without what they are made of; this asks for the one.
	const { callComponentTool } = await import("./component-tools");
	const res = await callComponentTool("template_component_get", { id: slug });
	if (!res.ok) throw new Error(res.error || `The saved graphic "${slug}" could not be read.`);
	return parseUserGraphicKind((res.result as { kind?: unknown } | undefined)?.kind);
}

const PIECE_DRAWN_AS: Record<string, CompiledClip["kind"]> = {
	text: "text",
	video: "video",
	media: "media",
	image: "media",
	sound: "sound",
	svg: "svg",
	lottie: "lottie",
	shape: "shape",
};

/**
 * Replay a saved kind: its pieces are the clips it was made from, with slot
 * keys for the media and text the user swaps. Each piece becomes a compiled
 * piece and goes through the same placement as a catalog kind. A piece of a
 * kind nothing here draws is left out.
 */
function userKindPieces(
	kind: UserGraphicKind,
	{ values = {}, motion: asked, durationSec }: Pick<InsertGraphicOptions, "values" | "motion" | "durationSec">,
): CompiledClip[] {
	const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
	const saved = Math.max(0.5, ...kind.pieces.map((piece) => piece.offsetSec + piece.durationSec));
	// Another length on screen: every piece comes and goes at its own share of it.
	const pace = durationSec ? durationSec / saved : 1;
	return kind.pieces.flatMap((piece, i) => {
		const drawnAs = PIECE_DRAWN_AS[piece.kind];
		if (!drawnAs) return [];
		const isMedia = drawnAs === "media" || drawnAs === "video";
		const isText = drawnAs === "text";
		const isSound = drawnAs === "sound";
		const slotValue = piece.slot ? first(values[piece.slot]) : undefined;
		const own = piece.motion && piece.motion !== "custom" ? piece.motion : kind.defaultMotion;
		const motion = { ...own, ...asked };
		// Where it was; an older one, or a resting place asked for, goes where the motion rests.
		const rest = asked?.rest ?? (piece.zone ? undefined : own.rest);
		return {
			id: `${kind.slug}_${i}`,
			trackHint: isText ? "text" : isSound ? "sfx" : drawnAs === "video" ? "video" : isMedia ? "image" : "graphics",
			slotKey: piece.slot ?? `PIECE_${i + 1}`,
			mergeKey: "",
			start: piece.offsetSec * pace,
			// A sound keeps its own length.
			duration: Math.max(0.4, piece.durationSec * (isSound ? 1 : pace)),
			zone: rest ? restZone(rest, canvasRatioFromProject(), captionsShown()) : (piece.zone ?? { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }),
			kind: drawnAs,
			graphicKind: kind.slug,
			...(isText ? { text: slotValue ?? piece.text ?? "", textStyle: piece.style } : {}),
			// Another file in its place plays from its own start.
			...(isMedia ? { src: slotValue ?? piece.src, trimStart: slotValue ? 0 : piece.trimStart, volume: piece.volume } : {}),
			...(isSound ? { src: piece.src, trimStart: piece.trimStart, volume: piece.volume } : {}),
			...(!isMedia && !isText && !isSound && piece.src ? { src: piece.src, svg: piece.src.includes("<svg") ? piece.src : undefined } : {}),
			// Saved standing still, it comes back standing still.
			...(Object.keys(motion).length ? { motion } : {}),
		} satisfies CompiledClip;
	});
}

/** Captions on the timeline: a graphic keeps clear of their band. */
function captionsShown(): boolean {
	const { timeline } = useProjectStore.getState().project;
	return (timeline.subtitles?.length ?? 0) > 0 || timeline.tracks.some((t) => t.type === "captions");
}

export async function insertGraphic(opts: InsertGraphicOptions): Promise<InsertGraphicResult> {
	if (isUserKindSlug(opts.kind)) return insertUserKind(opts);
	const kind = getGraphicKind(opts.kind);
	if (!kind) {
		return { ok: false, kind: opts.kind, clipIds: [], clipCount: 0, trackCount: 0, error: `Unknown graphic kind "${opts.kind}".` };
	}
	const settings = getProjectMotionSettings();
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const ratio = canvasRatioFromProject();
	const anchor = Math.max(0, opts.atTime ?? useTimelineStore.getState().playheadPosition ?? 0);
	const face = opts.face !== undefined ? opts.face : settings.avoidFace ? await faceBoxAt(anchor) : null;
	const beats = settings.snapToBeat ? timelineBeats() : [];
	const brand = usePipelineBrandGuideStore.getState().effective ?? null;
	const values = opts.values && Object.keys(opts.values).length > 0 ? opts.values : placeholderValues(kind);

	let compiled: ReturnType<typeof compileGraphic>;
	try {
		compiled = compileGraphic(
			{ kind: opts.kind, values, motion: opts.motion, durationSec: opts.durationSec },
			ratio,
			{ canvasWidth: W, canvasHeight: H, face, captionBand: captionsShown(), look: settings.look, brand, soundsEnabled: settings.soundsEnabled },
		);
	} catch (err) {
		return { ok: false, kind: opts.kind, clipIds: [], clipCount: 0, trackCount: 0, error: err instanceof Error ? err.message : String(err) };
	}

	return placePieces(opts, kind.name ?? kind.slug, compiled.clips, compiled.duration, {
		anchor,
		beats,
		face,
		settings,
		W,
		H,
	});
}

async function insertUserKind(opts: InsertGraphicOptions): Promise<InsertGraphicResult> {
	const refused = (error: string): InsertGraphicResult => ({ ok: false, kind: opts.kind, clipIds: [], clipCount: 0, trackCount: 0, error });
	let kind: UserGraphicKind;
	try {
		kind = await loadUserKind(opts.kind);
	} catch (err) {
		return refused(err instanceof Error ? err.message : String(err));
	}
	const pieces = userKindPieces(kind, opts);
	if (pieces.length === 0) return refused(`The saved graphic "${kind.name}" holds no clip that can be placed. Save it again from the timeline.`);
	const settings = getProjectMotionSettings();
	const { width: W, height: H } = useProjectStore.getState().project.settings;
	const anchor = Math.max(0, opts.atTime ?? useTimelineStore.getState().playheadPosition ?? 0);
	const face = opts.face !== undefined ? opts.face : settings.avoidFace ? await faceBoxAt(anchor) : null;
	const beats = settings.snapToBeat ? timelineBeats() : [];
	const duration = Math.max(0.5, ...pieces.map((p) => p.start + p.duration));
	return placePieces(opts, kind.name, pieces, duration, { anchor, beats, face, settings, W, H });
}

async function placePieces(
	opts: InsertGraphicOptions,
	label: string,
	clips: CompiledClip[],
	totalDuration: number,
	ctx: {
		anchor: number;
		beats: number[];
		face: Awaited<ReturnType<typeof faceBoxAt>>;
		settings: ReturnType<typeof getProjectMotionSettings>;
		W: number;
		H: number;
	},
): Promise<InsertGraphicResult> {
	const { anchor, beats, face, settings, W, H } = ctx;
	// The graphic is up by its anchor: start a lead-in early, on a beat when one is close.
	const snapped = snapToBeat(Math.max(0, anchor - LEAD_IN_SEC), beats, opts.anchorWord);
	const base = Math.max(0, snapped.start);
	const ordered = [...clips].sort((a, b) => zOrder(a.kind) - zOrder(b.kind));
	const shareLanes = new Map<string, string>();
	const tracksBefore = new Set(useProjectStore.getState().project.timeline.tracks.map((t) => t.id));
	const history = useProjectStore.getState().actionHistory;
	const placed: Placed[] = [];
	const clipIds: string[] = [];
	const follow: NonNullable<InsertGraphicResult["follow"]> = [];
	let firstVisual: string | null = null;

	history.beginGroup(`Insert ${label}`);
	try {
		for (const piece of ordered) {
			const start = base + piece.start;
			if (piece.kind === "background" || piece.kind === "captions") continue;
			if (piece.kind === "sound") {
				// The switch is for the sounds a recipe adds; a saved graphic's own sound is part of it.
				if (piece.sfx && !settings.soundsEnabled) continue;
				const id = await placeSound(piece, start, 0);
				if (id) clipIds.push(id);
				continue;
			}
			if (piece.kind === "particle") {
				const id = await placeParticle(piece, firstVisual, start);
				if (id) clipIds.push(id);
				continue;
			}
			const trackType =
				piece.kind === "text"
					? "text"
					: piece.kind === "video" && piece.src
						? "video"
						: piece.kind === "media" && piece.src
							? "image"
							: "graphics";
			let trackId = piece.shareTrack ? shareLanes.get(piece.shareTrack) : undefined;
			if (!trackId) {
				trackId = await ensureTrack(trackType, start, piece.duration);
				if (piece.shareTrack && trackId) shareLanes.set(piece.shareTrack, trackId);
			}
			if (!trackId) continue;
			let clipId: string | null = null;
			if (piece.kind === "media" || piece.kind === "video") clipId = await placeMedia(piece, trackId, start, W, H);
			else if (piece.kind === "shape") clipId = placeShape(piece, trackId, start, W, H);
			else if (piece.kind === "svg") clipId = placeSvg(piece, trackId, start, W, H);
			else if (piece.kind === "lottie") clipId = await placeLottie(piece, trackId, start, W, H);
			else if (piece.kind === "text") clipId = placeText(piece, trackId, start);
			if (!clipId) continue;
			clipIds.push(clipId);
			placed.push({ clipId, piece });
			if (!firstVisual && piece.kind !== "text") firstVisual = clipId;
		}

		for (const { clipId, piece } of placed) {
			if (piece.motion) {
				const applied = await applyMotionToClip(clipId, piece.motion, {
					group: false,
					face,
					beats: [],
					zone: piece.zone,
					kind: opts.kind,
					look: settings.look,
					paint: piece.lookPaints && paintIn(settings.look, piece.lookPaints),
					// The recipe already placed this graphic's sounds.
					soundsEnabled: false,
				});
				if (applied.tracking) {
					const { averageConfidence, fellBack } = applied.tracking;
					follow.push({ clipId, ...(averageConfidence !== undefined ? { averageConfidence } : {}), fellBack });
				}
			}
			applyPieceExtras(piece, clipId, W, H);
			await applyPieceMasks(piece, clipId, W, H);
		}

		bumpTimelineDuration(base + totalDuration);
		if (!useProjectStore.getState().project.motion?.settings) setProjectMotionSettings({});
	} finally {
		// Within the step: after it, the first undo took back only this.
		await dropSfxTrackIfEmpty().finally(() => history.endGroup());
	}

	const trackCount = useProjectStore.getState().project.timeline.tracks.filter((t) => !tracksBefore.has(t.id)).length;
	lastInserted = [...clipIds].reverse();
	const error =
		clipIds.length > 0
			? undefined
			: ordered.some((p) => p.kind === "particle")
				? "Nothing could be placed: particles need a video or image clip under them at that time."
				: "Nothing could be placed — is the editor open (editor_begin)?";
	return {
		ok: clipIds.length > 0,
		kind: opts.kind,
		clipIds,
		clipCount: clipIds.length,
		trackCount,
		...(follow.length ? { follow } : {}),
		...(error ? { error } : {}),
	};
}
