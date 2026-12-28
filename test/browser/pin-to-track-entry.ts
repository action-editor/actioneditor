/**
 * Browser bundle entry for clips pinned to a tracked object: the real store, engines, tracking
 * bridge, AI app tool and Inspector section, and the two functions that draw a frame of footage
 * (preview and export).
 */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { getMotionTrackingEngine, pictureToCanvas, type CanvasFit, type Transform } from "@actioneditor/core";
import { waitForEditorReady } from "../../lib/editor/automation";
import { withVideoSize } from "../../lib/media/measure-video-size";
import editorPanelsA from "../../lib/i18n/messages/en/editorPanelsA.json";
import inspectorSections from "../../lib/i18n/messages/en/inspectorSections.json";
import { applyCanvasEdit, beginCanvasEdit, getMotionPath, setMotionPathPoints } from "../../packages/actioneditor-editor/bridges/motion-path-bridge";
import { getMotionTrackingBridge } from "../../packages/actioneditor-editor/bridges/motion-tracking-bridge";
import { applyMotionToClip, inPlaceOptions, setProjectLook } from "../../packages/actioneditor-editor/editor/motion/apply-motion";
import { findEditorClip } from "../../packages/actioneditor-editor/editor/motion/editor-clips";
import { MotionTrackingSection } from "../../packages/actioneditor-editor/editor/inspector/MotionTrackingSection";
import { drawFrameWithTransform } from "../../packages/actioneditor-editor/editor/preview/canvas-renderers";
import { editorTrackMotion } from "../../packages/actioneditor-editor/services/mcp-editor-ops";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

const store = () => useProjectStore.getState();
const TRACK = "track-car";
let footageId = "";

/** A media library item with a size and a length; nothing here decodes it. */
function addMedia(id: string, type: "video" | "image", width: number, height: number, duration: number) {
	const { project } = store();
	const item = { id, name: `${id}.${type === "video" ? "mp4" : "png"}`, type, metadata: { width, height, duration, frameRate: 30 }, blob: null, fileHandle: null };
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, item as never] } } });
}

function addMediaClip(trackType: "video" | "image", mediaId: string, startTime: number, duration: number, transform: Partial<Transform> = {}) {
	const { project } = store();
	const id = `clip-${mediaId}`;
	const trackId = `lane-${mediaId}`;
	const clip = {
		id, mediaId, trackId, startTime, duration, inPoint: 0, outPoint: duration, volume: 1, keyframes: [], effects: [], audioEffects: [],
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, ...transform },
	};
	const lane = { id: trackId, type: trackType, name: mediaId, clips: [clip], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, duration: 10, tracks: [lane as never, ...project.timeline.tracks] } } });
	return id;
}

/**
 * Ten seconds of 1920x1080 footage starting at second 1, with an object tracked over its first four
 * seconds: from (480, 270) to (1440, 810) in the video's pixels, growing to twice its size and
 * turning a quarter. `transform` and `speed` are the footage's own.
 */
async function open(width: number, height: number, transform: Partial<Transform> = {}, speed = 1) {
	await waitForEditorReady();
	store().createNewProject("Pins", { width, height, frameRate: 30 });
	addMedia("street", "video", 1920, 1080, 10);
	footageId = addMediaClip("video", "street", 1, 10, transform);
	if (speed !== 1) store().setClipSpeed(footageId, { speed });
	const keyframes = Array.from({ length: 121 }, (_, frame) => {
		const p = frame / 120;
		return { frame, x: 480 + 960 * p, y: 270 + 540 * p, scale: 1 + p, rotation: (Math.PI / 2) * p };
	});
	getMotionTrackingEngine().loadState({
		tracks: [{ trackId: TRACK, clipId: footageId, frameRate: 30, region: { x: 430, y: 220, width: 100, height: 100 }, algorithm: "optical-flow", keyframes, confidence: keyframes.map(() => 0.9), lostFrames: [] }],
		attachments: [],
	});
}

async function add(kind: "text" | "leftText" | "shape" | "picture", startTime = 1, duration = 5) {
	if (kind === "picture") {
		addMedia("logo", "image", 400, 400, 5);
		return addMediaClip("image", "logo", startTime, duration, { fitBox: { x: 0.7, y: 0.1, w: 0.2, h: 0.2 } } as never);
	}
	if (kind === "shape") {
		const trackId = await track("graphics");
		return store().createShapeClip(trackId, startTime, "rectangle", duration)?.id ?? "";
	}
	const trackId = await track("text");
	return store().createTextClip(trackId, startTime, "The car", duration, { fontSize: 48, textAlign: kind === "leftText" ? "left" : "center" })?.id ?? "";
}

async function track(type: "text" | "graphics") {
	const before = new Set(store().project.timeline.tracks.map((t) => t.id));
	await store().addTrack(type);
	return store().project.timeline.tracks.find((t) => !before.has(t.id))?.id ?? "";
}

const round = (n: number, digits = 1) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Where the editor draws a clip's centre at a second of the timeline, in canvas pixels, with its size and turn. */
function drawnAt(clipId: string, time: number) {
	const info = findEditorClip(clipId);
	const engines = useEngineStore.getState();
	const video = engines.getVideoEngine();
	if (!info || !video) return null;
	const { width: W, height: H } = store().project.settings;
	const lane = store().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === clipId));
	const clip = lane?.clips.find((c) => c.id === clipId) ?? store().getTextClip(clipId) ?? store().getShapeClip(clipId);
	if (!clip) return null;
	const { transform } = video.createClipRenderInfo(clip as never, time);
	const box = transform.fitBox ?? { x: 0, y: 0, w: 1, h: 1 };
	let x = info.kind === "media" ? (box.x + box.w / 2) * W + transform.position.x : transform.position.x * W;
	const y = info.kind === "media" ? (box.y + box.h / 2) * H + transform.position.y : transform.position.y * H;
	const text = store().getTextClip(clipId);
	if (text?.style.textAlign === "left") x += ((engines.getTitleEngine()?.measureText(text.text, text.style, text.style.maxWidth).width ?? 0) * transform.scale.x) / 2;
	return { x: round(x), y: round(y), scale: round(transform.scale.x, 2), rotation: round(transform.rotation) };
}

/** The middle of the one red dot on a canvas, in its pixels. */
function dot(ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, width: number, height: number) {
	const { data } = ctx.getImageData(0, 0, width, height);
	let [x, y, n] = [0, 0, 0];
	for (let i = 0; i < data.length; i += 4) {
		if (data[i] < 200 || data[i + 1] > 60) continue;
		x += (i / 4) % width;
		y += Math.floor(i / 4 / width);
		n++;
	}
	return n ? { x: x / n + 0.5, y: y / n + 0.5 } : null;
}

/** Where a point of a picture lands: as the mapping has it, as the export draws it, as the preview draws it. */
async function lands(transform: Partial<Transform>, canvasFit: CanvasFit, source: [number, number], canvas: [number, number], point: { x: number; y: number }) {
	const picture = new OffscreenCanvas(...source);
	const p = picture.getContext("2d");
	if (!p) return null;
	p.fillStyle = "#0000ff";
	p.fillRect(0, 0, ...source);
	p.fillStyle = "#ff0000";
	p.fillRect(point.x - 10, point.y - 10, 20, 20);
	const frame = await createImageBitmap(picture);
	const full = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, ...transform } as Transform;
	const drawn = (draw: (ctx: never) => void) => {
		const ctx = new OffscreenCanvas(...canvas).getContext("2d");
		if (!ctx) return null;
		draw(ctx as never);
		return dot(ctx, ...canvas);
	};
	const engine = useEngineStore.getState().getVideoEngine() as unknown as { drawFrameToContext(...args: unknown[]): void };
	const { x, y } = pictureToCanvas(full, { width: source[0], height: source[1] }, { width: canvas[0], height: canvas[1] }, canvasFit, point);
	return {
		mapped: { x, y },
		exported: drawn((ctx) => engine.drawFrameToContext(ctx, frame, full, 1, ...canvas, canvasFit)),
		previewed: drawn((ctx) => drawFrameWithTransform(ctx, frame, full as never, ...canvas, canvasFit)),
	};
}

/** Move a clip by canvas pixels, or make it larger, the way a drag on the preview does with the playhead at a second. */
function drag(clipId: string, by: { x?: number; y?: number; size?: number }, time: number) {
	const info = findEditorClip(clipId);
	const video = useEngineStore.getState().getVideoEngine();
	const s = store();
	const clip = s.project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId) ?? s.getTextClip(clipId) ?? s.getShapeClip(clipId);
	if (!info || !video || !clip) return;
	const unit = info.kind === "media" ? { x: 1, y: 1 } : { x: s.project.settings.width, y: s.project.settings.height };
	const { position, scale } = video.createClipRenderInfo(clip as never, time).transform;
	const from = { x: position.x, y: position.y, scaleX: scale.x, scaleY: scale.y };
	const edit = beginCanvasEdit(clipId);
	s.actionHistory.beginGroup("Move or resize");
	// The pointer moves twice.
	for (const part of [0.5, 1]) {
		const size = 1 + ((by.size ?? 1) - 1) * part;
		const next = {
			...(by.x || by.y ? { position: { x: from.x + ((by.x ?? 0) * part) / unit.x, y: from.y + ((by.y ?? 0) * part) / unit.y } } : {}),
			...(by.size ? { scale: { x: from.scaleX * size, y: from.scaleY * size } } : {}),
		};
		const rest = edit ? applyCanvasEdit(clipId, edit, from, next) : next;
		if (!rest) continue;
		if (info.kind === "text") s.updateTextTransform(clipId, rest as never);
		else if (info.kind === "media") s.updateClipTransform(clipId, rest as never);
		else s.updateShapeTransform(clipId, rest as never);
	}
	s.actionHistory.endGroup();
}

/** Open the project as one saved before its tracks said what they were measured on, with the video's file still to be read. */
async function reopenOlder() {
	const project = structuredClone(store().getFullProject());
	const { width, height } = project.settings;
	for (const track of project.motionTracking?.tracks ?? []) delete (track as { source?: unknown }).source;
	const items = project.mediaLibrary.items.map((m) => ({ ...m, metadata: { ...m.metadata, width, height, sizeAssumed: true } }));
	await store().loadProject({ ...project, mediaLibrary: { ...project.mediaLibrary, items } } as never);
}

/** The video's file has been read. */
function readFile() {
	const { project } = store();
	const items = project.mediaLibrary.items.map((m) => withVideoSize(m, { width: 1920, height: 1080 }));
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items } } });
}

/** The Inspector's Motion Tracking section, for the footage. */
function inspect() {
	const host = document.createElement("div");
	document.body.append(host);
	createRoot(host).render(
		createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages: { editorPanelsA, inspectorSections } } as never, createElement(MotionTrackingSection, { clipId: footageId })),
	);
}

/** The tracking runs a person starts, instead of running them. */
const runs: Array<{ region: unknown; algorithm?: string }> = [];
function recordRuns() {
	getMotionTrackingBridge().trackClip = async (_clipId, region, options) => {
		runs.push({ region, algorithm: options?.algorithm });
		return null as never;
	};
}

const api = {
	open,
	inspect,
	recordRuns,
	runs: () => runs,
	add,
	drawnAt,
	lands,
	tool: (args: Record<string, unknown>) => editorTrackMotion(args).then((r) => r as Record<string, unknown>, (e: Error) => ({ error: e.message })),
	motion: (clipId: string, motion: Record<string, string>) => applyMotionToClip(clipId, motion, inPlaceOptions(clipId, Object.keys(motion))),
	look: (look: "clean" | "punchy" | "cinematic") => setProjectLook(look),
	undo: () => store().undo(),
	redo: () => store().redo(),
	canvas: (width: number, height: number) => store().updateSettings({ width, height }),
	/** Crop, zoom, move or fit the footage. */
	frame: (transform: Partial<Transform>) => store().updateClipTransform(footageId, transform),
	/** The footage's own animation: seconds from its start, a property and its value. */
	animate: (keys: Array<[number, string, number]>) =>
		store().updateClipKeyframes(footageId, keys.map(([time, property, value]) => ({ id: `${property}@${time}`, time, property, value, easing: "linear" }) as never)),
	cut: (time: number) => store().splitClip(footageId, time),
	/** Trim seconds off the footage's start with its left handle: what is on screen at a moment stays. */
	trimStart: async (seconds: number) => {
		const clip = findEditorClip(footageId);
		await store().trimClip(footageId, seconds, clip?.duration);
		await store().moveClip(footageId, (clip?.startTime ?? 0) + seconds);
	},
	drag,
	/** Draw the clip's path anew by hand: every point of it a little lower. */
	drawPath: (clipId: string) => setMotionPathPoints(clipId, (getMotionPath(clipId)?.points ?? []).map((p) => ({ ...p, y: p.y + 0.1 }))),
	volume: (volume: number) => store().setClipVolume(footageId, volume),
	reopenOlder,
	readFile,
	/** Save and open again. */
	reopen: () => store().loadProject(structuredClone(store().getFullProject())),
	frameOf: (clipId: string) => store().project.motion?.clips[clipId]?.frameClipId ?? "",
	/** A clip's keyframes, as they would be saved. */
	keysOf: (clipId: string) => JSON.stringify((store().getTextClip(clipId) ?? store().getShapeClip(clipId))?.keyframes),
	footage: () => footageId,
};

declare global {
	interface Window {
		__pins: typeof api;
	}
}

window.__pins = api;
