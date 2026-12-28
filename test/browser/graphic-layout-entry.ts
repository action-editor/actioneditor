/**
 * Browser bundle entry for the layout of an inserted graphic or slide: the real store and engines,
 * the editor's own inserts, and the Look, Inspector and AI app paths that compile a graphic again.
 */
import { waitForEditorReady } from "../../lib/editor/automation";
import { GRAPHIC_KIND_DEFS } from "../../lib/template/components/graphics-catalog";
import { applyMotionToClip, inPlaceOptions, setProjectLook } from "../../packages/actioneditor-editor/editor/motion/apply-motion";
import { findEditorClip } from "../../packages/actioneditor-editor/editor/motion/editor-clips";
import { insertTemplateComponent } from "../../packages/actioneditor-editor/editor/insert-template-component";
import { insertGraphic } from "../../packages/actioneditor-editor/editor/motion/insert-graphic";
import { renderShapeClipToCanvas } from "../../packages/actioneditor-editor/editor/preview/canvas-renderers";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

const store = () => useProjectStore.getState();
let parts: string[] = [];

/** An empty project with this graphic on it; answers its parts' names in the order they were placed. */
async function insert(kind: string, values: Record<string, string>, width: number, height: number) {
	await waitForEditorReady();
	store().createNewProject("Graphics", { width, height, frameRate: 30 });
	const res = await insertGraphic({ kind, values, atTime: 1, face: null });
	if (!res.ok) throw new Error(res.error ?? "not inserted");
	parts = res.clipIds.filter((id) => ["text", "shape", "svg"].includes(findEditorClip(id)?.kind ?? ""));
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** Each part: what it is, where it rests, and where its keyframes hold it once it has come in. */
function layout() {
	return parts.map((id) => {
		const info = findEditorClip(id);
		const text = store().getTextClip(id);
		const keyframes = (text ?? store().getShapeClip(id) ?? store().getSVGClip(id))?.keyframes ?? [];
		const holds = (property: string) => {
			const at = keyframes.filter((k) => k.property === property && k.time <= (info?.duration ?? 0) / 2);
			return at.length ? round(at[at.length - 1].value as number) : null;
		};
		return { what: text?.text ?? info?.kind, x: round(info?.transform.position.x ?? -1), y: round(info?.transform.position.y ?? -1), heldAt: [holds("position.x"), holds("position.y")] };
	});
}

/** The same for a slide, whose parts are all text. */
async function insertSlide(kind: string, values: Record<string, string>, width: number, height: number) {
	await waitForEditorReady();
	store().createNewProject("Slides", { width, height, frameRate: 30 });
	const res = await insertTemplateComponent({ kind, values, atTime: 0 });
	if (!res.ok) throw new Error("not inserted");
	parts = store().getAllTextClips().map((clip) => clip.id);
}

/** Each text as the title engine draws it: the sides of its ink's box, as fractions of the frame, and its lines. */
function texts() {
	const { width: W, height: H } = store().project.settings;
	const engine = useEngineStore.getState().getTitleEngine();
	return parts.flatMap((id) => {
		const clip = store().getTextClip(id);
		if (!clip || !engine) return [];
		const { textAlign, maxWidth } = clip.style;
		const drawn = engine.measureText(clip.text, clip.style, maxWidth);
		const w = drawn.width / W;
		const h = drawn.height / H;
		const { x, y } = clip.transform.position;
		const left = x - (textAlign === "left" ? 0 : textAlign === "right" ? w : w / 2);
		return [{ text: clip.text, left: round(left), right: round(left + w), top: round(y - h / 2), bottom: round(y + h / 2), lines: drawn.lines.length, size: clip.style.fontSize, zone: store().project.motion?.clips[id]?.zone }];
	});
}

/** How wide each shape's outline is. */
const outlines = () => parts.flatMap((id) => store().getShapeClip(id)?.style.stroke.width ?? []);

/** The same of every shape on the timeline: a slide's empty picture slot is one. */
const allOutlines = () => (useEngineStore.getState().getGraphicsEngine()?.getAllShapeClips() ?? []).map((shape) => shape.style.stroke.width);
/**
 * The graphic's plate at rest, as the editor's preview and as the exported video draw it: how wide its outline
 * is at the left side and at the top, and how far its corner reaches along the top and down the side.
 */
async function plate(even: boolean) {
	const { width: W, height: H } = store().project.settings;
	const clip = store().getShapeClip(parts[0]);
	const engine = useEngineStore.getState().getGraphicsEngine();
	if (!clip || !engine) throw new Error("no plate");
	const { fill, stroke } = clip.style;
	// Colours that are nowhere near each other, so a pixel is one or the other.
	const still = { ...clip, keyframes: [], style: { ...clip.style, fill: { ...fill, color: "#0000ff", opacity: 1 }, stroke: { ...stroke, color: "#ff0000", even } } };
	const { scale, position } = clip.transform;
	const unit = Math.min(W, H) * 0.15;
	const left = Math.round(position.x * W - (scale.x * unit) / 2);
	const top = Math.round(position.y * H - (scale.y * unit) / 2);
	const measure = (picture: CanvasImageSource) => {
		const canvas = Object.assign(document.createElement("canvas"), { width: W, height: H });
		const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
		ctx.drawImage(picture, 0, 0);
		const row = ctx.getImageData(0, Math.round(position.y * H), W, 1).data;
		const column = ctx.getImageData(Math.round(position.x * W), 0, 1, H).data;
		const wide = (line: Uint8ClampedArray, to: number) => Array.from({ length: Math.round(to) }, (_, i) => line[i * 4] > 127 && line[i * 4 + 3] > 127).filter(Boolean).length;
		const reach = (line: Uint8ClampedArray, from: number) => {
			let n = 0;
			while (n < line.length / 4 - from && line[(from + n) * 4 + 3] < 128) n++;
			return n;
		};
		return {
			side: wide(row, position.x * W),
			top: wide(column, position.y * H),
			corner: [reach(ctx.getImageData(0, top, W, 1).data, left), reach(ctx.getImageData(left, 0, 1, H).data, top)],
		};
	};
	const preview = Object.assign(document.createElement("canvas"), { width: W, height: H });
	renderShapeClipToCanvas(preview.getContext("2d") as CanvasRenderingContext2D, still as never, W, H, clip.startTime + 1);
	const { canvas } = await engine.renderGraphic(still, 1, W, H);
	return { previewed: measure(preview), exported: measure(canvas) };
}

const sounds = () => store().project.timeline.tracks.filter((t) => t.type === "audio").flatMap((t) => t.clips).length;

/** Everything on the timeline: the Look, each sound, and each shape with its colour. */
function timeline() {
	const { project } = store();
	const played = project.timeline.tracks.filter((t) => t.type === "audio").flatMap((t) => t.clips);
	const shapes = useEngineStore.getState().getGraphicsEngine()?.getAllShapeClips() ?? [];
	return {
		look: project.motion?.settings?.look,
		sounds: played.map((c) => `${c.id} at ${round(c.startTime)}`).sort(),
		shapes: shapes.map((s) => `${s.id} ${s.style.fill.color}`).sort(),
	};
}

/** Every shape and drawing of the graphic, drawn at this second of its own. */
async function draw(second: number) {
	const { width, height } = store().project.settings;
	const engine = useEngineStore.getState().getGraphicsEngine();
	for (const id of parts) {
		const clip = store().getShapeClip(id) ?? store().getSVGClip(id);
		if (clip) await engine?.renderGraphic(clip, second, width, height);
	}
}

const shapes = () => parts.flatMap((id) => store().getShapeClip(id) ?? []);

/** The seconds at which this shape's keyframes put it somewhere. */
const stops = (index: number) => [...new Set((shapes().at(index)?.keyframes ?? []).filter((k) => k.property === "position.x").map((k) => k.time))];

/**
 * This shape at these seconds of its own, as the editor's preview and as the exported video draw it: the sides
 * of what is seen of it, as fractions of the frame, and how solid it is.
 */
async function drawn(index: number, seconds: number[]) {
	const { width: W, height: H } = store().project.settings;
	const clip = shapes().at(index);
	const engine = useEngineStore.getState().getGraphicsEngine();
	if (!clip || !engine) throw new Error("no such shape");
	const measure = (picture: CanvasImageSource) => {
		const ctx = Object.assign(document.createElement("canvas"), { width: W, height: H }).getContext("2d") as CanvasRenderingContext2D;
		ctx.drawImage(picture, 0, 0);
		const { data } = ctx.getImageData(0, 0, W, H);
		let solid = 0;
		for (let i = 3; i < data.length; i += 4) solid = Math.max(solid, data[i]);
		let [left, right, top, bottom] = [W, 0, H, 0];
		for (let i = 0; i < W * H; i++) {
			if (data[i * 4 + 3] * 2 <= solid) continue;
			const [x, y] = [i % W, Math.floor(i / W)];
			[left, right, top, bottom] = [Math.min(left, x), Math.max(right, x + 1), Math.min(top, y), Math.max(bottom, y + 1)];
		}
		return { left: round(left / W), right: round(right / W), top: round(top / H), bottom: round(bottom / H), solid: round(solid / 255) };
	};
	const seen = [];
	for (const second of seconds) {
		const preview = Object.assign(document.createElement("canvas"), { width: W, height: H });
		renderShapeClipToCanvas(preview.getContext("2d") as CanvasRenderingContext2D, clip, W, H, clip.startTime + second);
		const { canvas } = await engine.renderGraphic(clip, second, W, H);
		seen.push({ previewed: measure(preview), exported: measure(canvas) });
	}
	return seen;
}

const api = {
	insert,
	insertSlide,
	layout,
	texts,
	sounds,
	timeline,
	undo: () => store().undo(),
	redo: () => store().redo(),
	kinds: () => GRAPHIC_KIND_DEFS.filter((kind) => kind.group !== "particle").map((kind) => kind.slug),
	outlines,
	allOutlines,
	plate,
	stops,
	draw,
	drawn,
	look: (look: "clean" | "punchy" | "cinematic") => setProjectLook(look),
	knob: (index: number, motion: Record<string, string | boolean>) => applyMotionToClip(parts[index], motion, inPlaceOptions(parts[index], Object.keys(motion))),
	/** Forget the zone, as a project saved before it was kept has none. */
	forgetZones: () => {
		const { project } = store();
		const clips = Object.fromEntries(Object.entries(project.motion?.clips ?? {}).map(([id, { zone: _zone, ...entry }]) => [id, entry]));
		useProjectStore.setState({ project: { ...project, motion: { ...project.motion, clips } } });
	},
};

declare global {
	interface Window {
		__graphicLayout: typeof api;
	}
}

window.__graphicLayout = api;
