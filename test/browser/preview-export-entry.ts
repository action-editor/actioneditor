/**
 * Browser bundle entry for the test that the preview shows what the export
 * writes: the editor's own Preview on the real stores, beside the frame the
 * export makes of the same project at the same moment.
 */
import { BufferTarget, CanvasSink, CanvasSource, Output, WebMOutputFormat } from "mediabunny";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import {
	type Clip,
	DEFAULT_PARTICLE_CONFIG,
	type EasingType,
	getAdjustmentLayerEngine,
	getMasterClock,
	getParticleEngine,
	type ParticleEffect,
	type ShapeClip,
	type StickerClip,
	type SVGClip,
	type TextClip,
	type Transform,
} from "@actioneditor/core";
import { waitForEditorReady } from "../../lib/editor/automation";
import messages from "../../lib/i18n/messages/en";
import { Preview } from "../../packages/actioneditor-editor/editor/Preview";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { useShotstackMetadataStore } from "../../packages/actioneditor-editor/stores/shotstack-metadata-store";
import { useTimelineStore } from "../../packages/actioneditor-editor/stores/timeline-store";

type Size = [number, number];
type Paint = OffscreenCanvasRenderingContext2D;
/** Seconds from the clip's start, a property and its value. */
type Keys = Array<[time: number, property: string, value: number, easing?: EasingType]>;

interface MediaSpec {
	/** A still on an image row, footage on a video row, or silence on a row of sound. */
	kind: "still" | "footage" | "sound";
	size: Size;
	/** One flat colour; without it a picture no part of which looks like another. */
	color?: string;
	/** Black and white stripes of so many pixels instead: detail that is gone when the picture is made small first. */
	stripes?: number;
	/** When footage's first picture begins, in seconds: 0 unless given. */
	late?: number;
	transform?: Partial<Transform>;
	keys?: Keys;
	clip?: Partial<Clip>;
}

const store = () => useProjectStore.getState();
const LENGTH = 8;
let count = 0;

async function open(width: number, height: number) {
	await waitForEditorReady();
	store().createNewProject("Same", { width, height, frameRate: 30 });
	if (document.getElementById("preview")) return;
	const host = document.createElement("div");
	host.id = "preview";
	host.style.cssText = "width:900px;height:700px;position:relative";
	document.body.append(host);
	createRoot(host).render(
		createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as never, createElement(Preview)),
	);
	await new Promise((r) => setTimeout(r, 100));
}

/** A ramp of colour under wide bars, with a mark off centre. */
function paintPicture(ctx: Paint, { size: [w, h], color, stripes }: Pick<MediaSpec, "size" | "color" | "stripes">) {
	if (color || stripes) {
		ctx.fillStyle = color ?? "#000000";
		ctx.fillRect(0, 0, w, h);
		ctx.fillStyle = "#ffffff";
		if (stripes) for (let x = 0; x < w; x += 2 * stripes) ctx.fillRect(x, 0, stripes, h);
		return;
	}
	const ramp = ctx.createLinearGradient(0, 0, w, h);
	ramp.addColorStop(0, "#d03020");
	ramp.addColorStop(0.5, "#30b040");
	ramp.addColorStop(1, "#2040d0");
	ctx.fillStyle = ramp;
	ctx.fillRect(0, 0, w, h);
	ctx.fillStyle = "rgba(255,255,255,0.45)";
	for (let i = 0; i < 4; i++) ctx.fillRect((w * (2 * i + 0.5)) / 8, 0, w / 16, h);
	ctx.fillStyle = "#ffe000";
	ctx.fillRect(w * 0.6, h * 0.2, w * 0.15, h * 0.25);
}

/** The picture standing still for as long as a clip lasts. */
async function footageBlob(spec: MediaSpec): Promise<Blob> {
	const canvas = new OffscreenCanvas(...spec.size);
	const ctx = canvas.getContext("2d") as Paint;
	const target = new BufferTarget();
	const output = new Output({ format: new WebMOutputFormat(), target });
	const source = new CanvasSource(canvas, { codec: "vp8", bitrate: 4_000_000 });
	output.addVideoTrack(source, { frameRate: 10 });
	await output.start();
	for (let i = 0; i < LENGTH * 10; i++) {
		paintPicture(ctx, spec);
		await source.add((spec.late ?? 0) + i / 10, 1 / 10);
	}
	await output.finalize();
	return new Blob([target.buffer as ArrayBuffer], { type: "video/webm" });
}

/** A WAV of 8,000 samples a second that is silent for as long as a clip lasts. */
function silence(): Blob {
	const bytes = new DataView(new ArrayBuffer(44 + LENGTH * 16_000));
	const text = (at: number, value: string) => [...value].forEach((c, i) => bytes.setUint8(at + i, c.charCodeAt(0)));
	text(0, "RIFF");
	bytes.setUint32(4, bytes.byteLength - 8, true);
	text(8, "WAVEfmt ");
	bytes.setUint32(16, 16, true);
	bytes.setUint16(20, 1, true);
	bytes.setUint16(22, 1, true);
	bytes.setUint32(24, 8_000, true);
	bytes.setUint32(28, 16_000, true);
	bytes.setUint16(32, 2, true);
	bytes.setUint16(34, 16, true);
	text(36, "data");
	bytes.setUint32(40, LENGTH * 16_000, true);
	return new Blob([bytes.buffer], { type: "audio/wav" });
}

const keyframes = (keys: Keys = []) =>
	keys.map(([time, property, value, easing = "linear"], i) => ({ id: `k${i}`, time, property, value, easing }));

/** Put a picture on a row of its own, in front of what is there. */
async function media(spec: MediaSpec): Promise<string> {
	const { kind, size, transform, keys, clip } = spec;
	const n = ++count;
	let blob: Blob;
	if (kind === "footage") {
		blob = await footageBlob(spec);
	} else if (kind === "sound") {
		blob = silence();
	} else {
		const canvas = new OffscreenCanvas(...size);
		paintPicture(canvas.getContext("2d") as Paint, spec);
		blob = await canvas.convertToBlob({ type: "image/png" });
	}
	const type = { footage: "video", still: "image", sound: "audio" }[kind];
	const item = {
		id: `media-${n}`,
		name: `media-${n}`,
		type,
		blob,
		fileHandle: null,
		thumbnailUrl: null,
		waveformData: null,
		metadata: { width: size[0], height: size[1], duration: kind === "still" ? 0 : LENGTH, frameRate: 10, codec: "", sampleRate: 0, channels: 0, fileSize: blob.size },
	};
	const made = {
		id: `clip-${n}`,
		mediaId: item.id,
		trackId: `row-${n}`,
		startTime: 0,
		duration: LENGTH,
		inPoint: 0,
		outPoint: LENGTH,
		volume: 1,
		effects: [],
		audioEffects: [],
		keyframes: keyframes(keys),
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, ...transform },
		...clip,
	};
	const row = { id: made.trackId, type, name: made.trackId, clips: [made], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	const { project } = store();
	useProjectStore.setState({
		project: {
			...project,
			modifiedAt: Date.now() + n,
			mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, item as never] },
			timeline: { ...project.timeline, duration: LENGTH, tracks: [row as never, ...project.timeline.tracks] },
		},
	});
	return made.id;
}

type Graphic =
	| { kind: "shape"; shape?: ShapeClip["shapeType"]; with: Partial<ShapeClip> }
	| { kind: "svg"; svg: string; with: Partial<SVGClip> }
	| { kind: "sticker"; size: Size; with: Partial<StickerClip> }
	| { kind: "text"; text: string; with: Partial<TextClip> };

/** Put a graphic or a title on a row of its own, in front of what is there. */
async function graphic(spec: Graphic, keys?: Keys): Promise<string> {
	const n = ++count;
	const { project } = store();
	const engines = useEngineStore.getState();
	const graphics = engines.getGraphicsEngine();
	const titles = engines.getTitleEngine();
	if (!graphics || !titles) throw new Error("no engines");
	const trackId = `row-${n}`;
	const base = {
		id: `graphic-${n}`,
		trackId,
		startTime: 0,
		duration: LENGTH,
		keyframes: keyframes(keys),
		transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, ...spec.with.transform },
	};
	if (spec.kind === "shape") {
		const shape = {
			...base,
			type: "shape",
			shapeType: spec.shape ?? "rectangle",
			style: { fill: { type: "solid", color: "#ff8800", opacity: 1 }, stroke: { color: "#ffffff", width: 0, opacity: 1 }, ...spec.with.style },
			...withoutTransform(spec.with),
		} as ShapeClip;
		graphics.loadShapeClips([...graphics.getAllShapeClips(), shape]);
	} else if (spec.kind === "svg") {
		const svg = { ...base, type: "svg", svgContent: spec.svg, viewBox: { minX: 0, minY: 0, width: 200, height: 200 }, preserveAspectRatio: "xMidYMid", ...withoutTransform(spec.with) } as SVGClip;
		graphics.loadSVGClips([...graphics.getAllSVGClips(), svg]);
	} else if (spec.kind === "sticker") {
		const canvas = document.createElement("canvas");
		[canvas.width, canvas.height] = spec.size;
		paintPicture(canvas.getContext("2d") as unknown as Paint, spec);
		graphics.addStickerClip({ ...base, type: "sticker", imageUrl: canvas.toDataURL("image/png"), ...withoutTransform(spec.with) } as StickerClip);
	} else {
		const made = titles.createTextClip({ trackId, startTime: 0, duration: LENGTH, text: spec.text, style: { fontFamily: "Arial", fontSize: 90, color: "#ffee00", ...spec.with.style } } as never);
		titles.updateTextClip(made.id, { transform: base.transform, keyframes: base.keyframes, ...withoutTransform(spec.with), style: made.style } as never);
		base.id = made.id;
	}
	const row = { id: trackId, type: spec.kind === "text" ? "text" : "graphics", name: trackId, clips: [], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	useProjectStore.setState({
		project: { ...project, modifiedAt: Date.now() + n, timeline: { ...project.timeline, duration: LENGTH, tracks: [row as never, ...project.timeline.tracks] } },
	});
	return base.id;
}

/** A particle effect that leaves nothing to chance: what is not set stands still at the middle of the canvas. */
function particles(config: Partial<ParticleEffect["config"]>) {
	getParticleEngine().loadEffects([
		{
			id: "particles",
			clipId: "clip-1",
			type: "implode",
			startTime: 0,
			duration: LENGTH,
			enabled: true,
			config: {
				...DEFAULT_PARTICLE_CONFIG,
				speedVariance: 0,
				gravity: 0,
				turbulence: 0,
				// No whole number of the simulation's steps apart, where rounding would choose the step.
				emissionRate: 4.7,
				emissionShape: "point",
				lifetime: { min: 2, max: 2 },
				opacity: { start: 1, end: 1 },
				fadeIn: 0,
				fadeOut: 0,
				...config,
			},
		},
	]);
}

/** A caption over the middle of the canvas, on a box that nothing shows through. */
function caption(text: string, padding: number | undefined = 12) {
	const { project } = store();
	const made = {
		id: "caption",
		text,
		startTime: 0,
		endTime: LENGTH,
		style: { fontFamily: "Arial", fontSize: 40, color: "#ffffff", backgroundColor: "#004080", position: "center" },
		captionStyle: { font: { family: "Arial", size: 40, color: "#ffffff" }, background: { color: "#004080", opacity: 1, padding } },
	};
	useProjectStore.setState({
		project: { ...project, modifiedAt: Date.now() + ++count, timeline: { ...project.timeline, subtitles: [made as never] } },
	});
}

/** A layer over the whole video that turns what is beneath it grey. */
function adjustment(startTime = 0) {
	const engine = getAdjustmentLayerEngine();
	const layer = engine.createAdjustmentLayer("adjust", startTime, {
		duration: LENGTH,
		effects: [
			{ id: "grey", type: "saturation", params: { value: 0 }, enabled: true },
		],
	});
	return layer.id;
}

function withoutTransform<T extends { transform?: unknown; style?: unknown }>({ transform: _t, style: _s, ...rest }: T) {
	return rest;
}

/** What is on the preview's canvas, at the project's size. */
function previewed(): ImageData {
	const { width, height } = store().project.settings;
	const at = document.querySelector<HTMLCanvasElement>("#preview canvas");
	const ctx = new OffscreenCanvas(width, height).getContext("2d") as Paint;
	if (at) ctx.drawImage(at, 0, 0, width, height);
	return ctx.getImageData(0, 0, width, height);
}

/** The export's frame of the same project, made at `scale` times its size and brought back to it. */
async function exported(time: number, scale = 1): Promise<ImageData> {
	const project = store().project;
	const { width, height } = project.settings;
	const engine = useEngineStore.getState().getVideoEngine();
	if (!engine) throw new Error("no video engine");
	const { image } = await engine.renderFrame(project, time, width * scale, height * scale);
	const ctx = new OffscreenCanvas(width, height).getContext("2d") as Paint;
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(image, 0, 0, width, height);
	image.close();
	const frame = ctx.getImageData(0, 0, width, height);
	const pixels = new Uint32Array(frame.data.buffer);
	if (pixels.every((p) => p === pixels[0])) throw new Error("the export's frame is empty: there is nothing to compare");
	return frame;
}

const BLOCK = 12;
const CELL = 3;

/**
 * The largest difference between two frames: 0 to 255, the mean over a block of
 * 12 by 12 pixels. Three by three pixels are taken together first, so that an
 * edge drawn a little softer on one side does not count and a moved one does.
 */
function difference(a: ImageData, b: ImageData) {
	const cell = (x0: number, y0: number, channel: number) => {
		let sum = 0;
		for (let y = y0; y < y0 + CELL; y++) {
			for (let x = x0; x < x0 + CELL; x++) {
				const i = (y * a.width + x) * 4 + channel;
				sum += a.data[i] - b.data[i];
			}
		}
		return Math.abs(sum) / (CELL * CELL);
	};
	const cells = 3 * (BLOCK / CELL) ** 2;
	let worst = 0;
	let at: Size = [0, 0];
	for (let by = 0; by + BLOCK <= a.height; by += BLOCK) {
		for (let bx = 0; bx + BLOCK <= a.width; bx += BLOCK) {
			let sum = 0;
			for (let y = by; y < by + BLOCK; y += CELL) {
				for (let x = bx; x < bx + BLOCK; x += CELL) sum += cell(x, y, 0) + cell(x, y, 1) + cell(x, y, 2);
			}
			if (sum / cells > worst) {
				worst = sum / cells;
				at = [bx, by];
			}
		}
	}
	return { worst: Math.round(worst * 10) / 10, at };
}

function picture(data: ImageData): Promise<string> {
	const canvas = document.createElement("canvas");
	canvas.width = data.width;
	canvas.height = data.height;
	canvas.getContext("2d")?.putImageData(data, 0, 0);
	return Promise.resolve(canvas.toDataURL("image/png"));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The preview and the export at a moment, and how far they are apart. The preview decodes when it
 * is asked, so it is read until it agrees or stops changing.
 */
async function compare(time: number, { scale = 1, pictures = false } = {}) {
	useTimelineStore.getState().setPlayheadPosition(time);
	const wanted = await exported(time, scale);
	let shown = previewed();
	let result = difference(shown, wanted);
	for (let tries = 0; tries < 30 && result.worst > 6; tries++) {
		await sleep(100);
		shown = previewed();
		result = difference(shown, wanted);
	}
	return { ...result, ...(pictures ? { shown: await picture(shown), wanted: await picture(wanted) } : {}) };
}

/** The same while it plays, started `lead` seconds before: the middle one of nine differences read over a second, or the largest (`always`). */
async function comparePlaying(time: number, { lead = 0, pictures = false, always = false } = {}) {
	const timeline = useTimelineStore.getState();
	timeline.setPlayheadPosition(time - lead);
	const wanted = await exported(time);
	timeline.play();
	const playhead = () => useTimelineStore.getState().playheadPosition;
	// It decodes before it starts, which takes seconds on a busy computer.
	for (let tries = 0; tries < 100 && playhead() <= time + 0.1; tries++) await sleep(100);
	const read: Array<{ worst: number; at: Size; shown: ImageData }> = [];
	for (let i = 0; i < 9; i++) {
		await sleep(80);
		const shown = previewed();
		read.push({ ...difference(shown, wanted), shown });
	}
	const moved = playhead() > time;
	timeline.pause();
	const { shown, ...frame } = read.sort((a, b) => a.worst - b.worst)[always ? 8 : 4];
	return { ...frame, moved, ...(pictures ? { shown: await picture(shown), wanted: await picture(wanted) } : {}) };
}

/** The pictures shown in the next `ms`: how many there are, and how many are black in the corner, where the footage is. */
async function watch(ms: number): Promise<{ shown: number; black: number }> {
	const small = new OffscreenCanvas(9, 16).getContext("2d", { willReadFrequently: true }) as Paint;
	const canvas = document.querySelector("#preview canvas") as HTMLCanvasElement;
	let shown = 0;
	let black = 0;
	for (const until = performance.now() + ms; performance.now() < until; ) {
		await new Promise(requestAnimationFrame);
		small.clearRect(0, 0, 9, 16);
		small.drawImage(canvas, 0, 0, 9, 16);
		shown++;
		if (small.getImageData(0, 0, 1, 1).data.slice(0, 3).every((value) => value < 12)) black++;
	}
	return { shown, black };
}

/** Plays from second 0, and counts the pictures from the moment it is told to. */
async function fromTheStart() {
	const { setPlayheadPosition, play, pause } = useTimelineStore.getState();
	const playhead = () => useTimelineStore.getState().playheadPosition;
	setPlayheadPosition(0);
	for (let tries = 0; tries < 100 && (await watch(50)).black > 0; tries++) await sleep(50);
	const seen = { shown: 0, black: 0 };
	play();
	for (let tries = 0; tries < 200 && playhead() <= 0.8; tries++) {
		const { shown, black } = await watch(50);
		seen.shown += shown;
		seen.black += black;
	}
	const at = playhead();
	pause();
	return { ...seen, at };
}

/** Plays from second 1, and waits until it does. */
async function playOn() {
	const playhead = () => useTimelineStore.getState().playheadPosition;
	useTimelineStore.getState().setPlayheadPosition(1);
	await sleep(300);
	useTimelineStore.getState().play();
	for (let tries = 0; tries < 100 && playhead() <= 1.3; tries++) await sleep(100);
	return { playhead, pause: useTimelineStore.getState().pause };
}

const played = new Set<HTMLMediaElement>();
const play = HTMLMediaElement.prototype.play;
HTMLMediaElement.prototype.play = function () {
	played.add(this);
	return play.call(this);
};

/** One clip plays through a video element, which is put 0.4 s off, as a busy computer does, and catches up. */
async function catchUp() {
	played.clear();
	const { playhead, pause } = await playOn();
	for (const element of played) if (element instanceof HTMLVideoElement) element.currentTime += 0.4;
	const seen = await watch(1000);
	const at = playhead();
	pause();
	return { ...seen, at };
}

/** Playback is stopped while its next picture is decoded, which takes a while here. How far the playhead goes on after that: `movedOn`. */
async function stopWhileDecoding() {
	const decode = CanvasSink.prototype.getCanvas;
	CanvasSink.prototype.getCanvas = async function (...args) {
		const picture = await decode.apply(this, args);
		await sleep(60);
		return picture;
	};
	try {
		const { playhead, pause } = await playOn();
		pause();
		const at = playhead();
		return { ...(await watch(600)), at, movedOn: playhead() - at };
	} finally {
		CanvasSink.prototype.getCanvas = decode;
	}
}

/** Playback is stopped while it is still getting ready. Whether it runs a second later, and how many sounds it started. */
async function stopWhileStarting() {
	const start = AudioBufferSourceNode.prototype.start;
	let sounds = 0;
	AudioBufferSourceNode.prototype.start = function (...args) {
		sounds++;
		return start.apply(this, args);
	};
	try {
		useTimelineStore.getState().play();
		await new Promise(requestAnimationFrame);
		useTimelineStore.getState().pause();
		await sleep(1000);
		return { running: getMasterClock().isPlaying, sounds };
	} finally {
		AudioBufferSourceNode.prototype.start = start;
	}
}

/** The template is saved during playback, which writes the undo steps and the app's own settings into its fields. How often that starts the playback anew. */
async function saveWhilePlaying() {
	const fields = useShotstackMetadataStore.getState();
	const own = ["EDIT_HISTORY", "__OPENREEL_EXT__"];
	fields.setMetadata({ merge: [...own, "TITLE"].map((find) => ({ find, replace: "" })) });
	const { pause } = await playOn();
	const clock = getMasterClock();
	const start = clock.play;
	let restarts = 0;
	clock.play = () => {
		restarts++;
		return start.call(clock);
	};
	try {
		for (const find of own) fields.updateMergeValue(find, "saved");
		return { ...(await watch(800)), restarts };
	} finally {
		clock.play = start;
		pause();
	}
}

/** How many pictures the GPU was given since it was spoiled. */
let given = 0;
let spoiled = 0;

/** One in `every` pictures the GPU is given goes amiss from now on. WebGPU tells only those who ask, and draws on without it. */
function spoilGpu(every: number) {
	const first = spoiled === 0;
	[given, spoiled] = [0, every];
	if (!first) return;
	const queue = (globalThis as unknown as { GPUQueue: { prototype: GPUQueue } }).GPUQueue.prototype;
	const copy = queue.copyExternalImageToTexture;
	queue.copyExternalImageToTexture = function (this: GPUQueue, source, destination, size) {
		// No texture here has a tenth level.
		copy.call(this, source, ++given % spoiled === 0 ? { ...destination, mipLevel: 9 } : destination, size);
	};
}

/**
 * Along the middle row, of 255 on average: how far apart neighbours are in the preview (`steps`, how much fine detail it
 * has), and how far each pixel of the export is from the preview's (`off`, which a softer picture makes large).
 */
async function detail(time: number): Promise<{ steps: number; off: number }> {
	await compare(time);
	const middleRow = ({ data, width, height }: ImageData) => {
		const row = Math.floor(height / 2) * width;
		return Array.from({ length: width }, (_, x) => data[(row + x) * 4]);
	};
	const shown = middleRow(previewed());
	const written = middleRow(await exported(time));
	const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
	return {
		steps: mean(shown.slice(1).map((value, x) => Math.abs(value - shown[x]))),
		off: mean(shown.map((value, x) => Math.abs(value - written[x]))),
	};
}

/** One pixel of the preview's canvas. */
function pixel(x: number, y: number): number[] {
	const shown = previewed();
	return [...shown.data.slice((y * shown.width + x) * 4, (y * shown.width + x) * 4 + 3)];
}

/** How many pixels of the preview's canvas are not black. */
function drawn(): number {
	return new Uint32Array(previewed().data.buffer).reduce((n, p) => n + ((p & 0xffffff) === 0 ? 0 : 1), 0);
}

const api = { open, drawn, media, graphic, particles, adjustment, caption, compare, comparePlaying, fromTheStart, catchUp, stopWhileDecoding, stopWhileStarting, saveWhilePlaying, spoilGpu, given: () => given, detail, pixel };

declare global {
	interface Window {
		__same: typeof api;
	}
}

window.__same = api;
