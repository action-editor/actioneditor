/**
 * Browser bundle entry for the render-audit pixel tests.
 *
 * Builds a real `Project` out of painted plates and renders it through
 * `ExportEngine.exportFrame` — the same call `editor_render_preview` makes and
 * the same per-frame render the MP4 encoder consumes. Nothing here is a stub:
 * the audit's three open pixel questions (does a 9:16 preview come back at
 * 9:16 with footage in it, does a multiply clip darken a mid-tone plate, do
 * particles reach the composited frame) can only be answered by reading pixels
 * out of a real Chromium.
 */
import { getParticleEngine } from "../../packages/actioneditor-core/src/effects/particle-engine";
import {
	DEFAULT_PARTICLE_CONFIG,
	type ParticleConfig,
	type ParticleEffectType,
} from "../../packages/actioneditor-core/src/effects/particle-types";
import { ExportEngine } from "../../packages/actioneditor-core/src/export/export-engine";
import { graphicsEngine } from "../../packages/actioneditor-core/src/graphics/graphics-engine";
import {
	DEFAULT_GRAPHIC_TRANSFORM,
	DEFAULT_SHAPE_STYLE,
	type LottieClip,
	type ShapeClip,
	type StickerClip,
	type SVGClip,
} from "../../packages/actioneditor-core/src/graphics/types";
import { sceneEngine } from "../../packages/actioneditor-core/src/scene3d/scene-engine";
import {
	DEFAULT_OBJECT_TRANSFORM_3D,
	DEFAULT_SCENE_CAMERA,
	DEFAULT_SCENE_LIGHTS,
	type Object3DClip,
	type SceneClip,
} from "../../packages/actioneditor-core/src/scene3d/types";
import { titleEngine } from "../../packages/actioneditor-core/src/text/title-engine";
import {
	DEFAULT_TEXT_STYLE,
	type TextClip,
} from "../../packages/actioneditor-core/src/text/types";
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type {
	MediaItem,
	Project,
} from "../../packages/actioneditor-core/src/types/project";
import type {
	Subtitle,
	Track,
} from "../../packages/actioneditor-core/src/types/timeline";
import { MaskEngine, shapeToPath } from "../../packages/actioneditor-core/src/video/mask-engine";
import type { BlendMode } from "../../packages/actioneditor-core/src/video/types";
import { getVideoEngine } from "../../packages/actioneditor-core/src/video/video-engine";

/** A still image on its own track, described by the spec rather than by bytes. */
export interface PlateSpec {
	/** Flat fill, or two horizontal bands to prove the frame is the footage. */
	readonly fill: string;
	readonly bands?: readonly [string, string];
	readonly blendMode?: BlendMode;
	/** Percent, 0..100, matching `Clip.blendOpacity`. */
	readonly blendOpacity?: number;
	/** The clip's effect chain, as `editor_set_effects` saves it. */
	readonly effects?: readonly {
		readonly id: string;
		readonly type: string;
		readonly params: Record<string, unknown>;
		readonly enabled: boolean;
	}[];
	/**
	 * Which kind of track carries the plate. A `background` plate is the same
	 * image draw as an `image` one, and the point of rendering it is that a
	 * renderer which only knows about `image` silently drops it.
	 */
	readonly trackType?: "image" | "background";
}

export interface RenderSpec {
	readonly width: number;
	readonly height: number;
	/** Bottom plate first, the way a compositor stacks them. */
	readonly plates: readonly PlateSpec[];
	readonly time?: number;
	/** Preview downscale; defaults to the project size. */
	readonly outWidth?: number;
	readonly outHeight?: number;
	readonly particles?: boolean;
	readonly particleType?: ParticleEffectType;
	/** Pulls the particles from the canvas centre, in project pixels a second squared; more than zero is down. */
	readonly particleGravity?: number;
	/** A white square drawing in the middle that grows from nothing to 200 of the project's pixels in its first second. */
	readonly growingDrawing?: boolean;
	/** The top plate comes in at this second and is uncovered from the left in the second after it. */
	readonly uncoveredFrom?: number;
	readonly samples?: readonly { readonly x: number; readonly y: number }[];
}

export interface Pixel {
	readonly r: number;
	readonly g: number;
	readonly b: number;
	readonly a: number;
}

export interface RenderResult {
	readonly width: number;
	readonly height: number;
	readonly mime: string;
	readonly bytes: number;
	readonly pixels: readonly Pixel[];
	/** Mean luma over the whole frame, so "all black" is one assertion. */
	readonly meanLuma: number;
}

async function plateBlob(spec: PlateSpec, width: number, height: number) {
	const canvas = new OffscreenCanvas(width, height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	if (spec.bands) {
		ctx.fillStyle = spec.bands[0];
		ctx.fillRect(0, 0, width, Math.floor(height / 2));
		ctx.fillStyle = spec.bands[1];
		ctx.fillRect(
			0,
			Math.floor(height / 2),
			width,
			height - Math.floor(height / 2),
		);
	} else {
		ctx.fillStyle = spec.fill;
		ctx.fillRect(0, 0, width, height);
	}
	return canvas.convertToBlob({ type: "image/png" });
}

/**
 * A simulation that stands still, so a particle assertion is about compositing
 * rather than about where a random walk happened to land: zero speed with a
 * point emitter and no gravity, wind, or turbulence keeps every particle on the
 * canvas centre, and a lifetime longer than the render keeps them alive with
 * the fades switched off.
 */
const STATIC_PARTICLES: ParticleConfig = {
	...DEFAULT_PARTICLE_CONFIG,
	particleCount: 40,
	emissionRate: 120,
	speed: 0,
	speedVariance: 0,
	gravity: 0,
	wind: { x: 0, y: 0, z: 0 },
	turbulence: 0,
	colors: ["#ffffff"],
	size: { min: 240, max: 240 },
	opacity: { start: 1, end: 1 },
	lifetime: { min: 60, max: 60 },
	emissionShape: "point",
	emissionRadius: 0,
	rotationSpeed: 0,
	fadeIn: 0,
	fadeOut: 0,
	blendMode: "normal",
};

function buildProject(
	spec: RenderSpec,
	media: readonly { item: MediaItem; plate: PlateSpec }[],
): Project {
	// renderFrame draws the highest track index first, so tracks run top-first
	// and the bottom plate is the last track.
	const tracks: Track[] = media
		.map(({ item, plate }, index) => {
			const track = createTrack(plate.trackType ?? "image", `Plate ${index}`);
			const clip = {
				...createClip(item.id, track.id, index === media.length - 1 ? (spec.uncoveredFrom ?? 0) : 0, 10),
				blendMode: plate.blendMode,
				blendOpacity: plate.blendOpacity,
				...(plate.effects ? { effects: plate.effects.map((e) => ({ ...e })) } : {}),
			};
			return { ...track, clips: [clip] };
		})
		.reverse();

	return {
		id: "render-audit",
		name: "Render audit",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: {
			width: spec.width,
			height: spec.height,
			frameRate: 30,
			sampleRate: 48000,
			channels: 2,
		},
		mediaLibrary: { items: media.map(({ item }) => item) },
		timeline: { tracks, subtitles: [], duration: 10, markers: [] },
	};
}

async function renderAudit(spec: RenderSpec): Promise<RenderResult> {
	const media: { item: MediaItem; plate: PlateSpec }[] = [];
	for (const [index, plate] of spec.plates.entries()) {
		const blob = await plateBlob(plate, spec.width, spec.height);
		media.push({
			plate,
			item: {
				id: `plate-${index}`,
				name: `plate-${index}.png`,
				type: "image",
				fileHandle: null,
				blob,
				thumbnailUrl: null,
				waveformData: null,
				metadata: {
					duration: 0,
					width: spec.width,
					height: spec.height,
					frameRate: 0,
					codec: "png",
					sampleRate: 0,
					channels: 0,
					fileSize: blob.size,
				},
			},
		});
	}

	const project = buildProject(spec, media);
	const top = project.timeline.tracks[0].clips[0];

	if (spec.uncoveredFrom !== undefined) {
		const masks = new MaskEngine({ width: spec.width, height: spec.height });
		const upTo = (width: number) => ({ type: "rectangle", x: 0, y: 0, width, height: 1 }) as const;
		const { id } = masks.createShapeMask(top.id, upTo(1));
		for (const width of [0, 1]) masks.addMaskKeyframe(id, width, shapeToPath(upTo(width)));
		getVideoEngine().setMaskEngine(masks);
	}

	const graphics = createTrack("graphics", "Drawings");
	if (spec.growingDrawing) project.timeline.tracks.unshift(graphics);
	const drawing: SVGClip = {
		id: "drawing-1",
		trackId: graphics.id,
		startTime: 0,
		duration: 10,
		type: "svg",
		svgContent: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#ffffff"/></svg>`,
		viewBox: { minX: 0, minY: 0, width: 100, height: 100 },
		preserveAspectRatio: "xMidYMid",
		transform: { ...DEFAULT_GRAPHIC_TRANSFORM, scale: { x: 2, y: 2 } },
		keyframes: ["scale.x", "scale.y"].flatMap((property) => [0, 1].map((time) => ({ id: `${property}-${time}`, property, time, value: time * 2, easing: "linear" as const }))),
	};
	graphicsEngine.loadSVGClips(spec.growingDrawing ? [drawing] : []);

	const particleEngine = getParticleEngine();
	particleEngine.loadEffects(
		spec.particles
			? [
					{
						id: "particles-1",
						clipId: top.id,
						type: spec.particleType ?? "sparkle",
						startTime: 0,
						duration: 10,
						config: { ...STATIC_PARTICLES, gravity: spec.particleGravity ?? 0 },
						enabled: true,
					},
				]
			: [],
	);

	const engine = new ExportEngine();
	await engine.initialize();
	const result = await engine.exportFrame(project, spec.time ?? 1, {
		format: "png",
		quality: 100,
		width: spec.outWidth ?? spec.width,
		height: spec.outHeight ?? spec.height,
	});
	getVideoEngine().setMaskEngine(null);
	if (!result.success || !result.blob) {
		throw new Error(result.error?.message ?? "exportFrame failed");
	}

	const decoded = await createImageBitmap(result.blob);
	const canvas = new OffscreenCanvas(decoded.width, decoded.height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.drawImage(decoded, 0, 0);
	const read = ctx.getImageData(0, 0, decoded.width, decoded.height);

	let lumaSum = 0;
	for (let i = 0; i < read.data.length; i += 4) {
		lumaSum +=
			0.2126 * read.data[i] +
			0.7152 * read.data[i + 1] +
			0.0722 * read.data[i + 2];
	}

	const samples = spec.samples ?? [
		{ x: Math.floor(decoded.width / 2), y: Math.floor(decoded.height / 2) },
	];

	return {
		width: decoded.width,
		height: decoded.height,
		mime: result.blob.type,
		bytes: result.blob.size,
		meanLuma: lumaSum / (read.data.length / 4),
		pixels: samples.map(({ x, y }) => {
			const i = (y * decoded.width + x) * 4;
			return {
				r: read.data[i],
				g: read.data[i + 1],
				b: read.data[i + 2],
				a: read.data[i + 3],
			};
		}),
	};
}

// ── Every track type in one frame ───────────────────────────────────────
//
// `renderFrame` is the only compositor: video, still and GIF exports all go
// through it, so one frame answers "does this track type survive an export"
// for all three. What it cannot answer by itself is whether a layer holds its
// place at a size other than the project's, which is exactly what the new
// export dialog made reachable — so this renders the same timeline twice and
// the spec compares the two proportionally.
//
// The coupling being tested is easy to get wrong and fails silently: text,
// graphics and 3D clips live in module singletons, not on the Track, and each
// renderer getter cross-filters on the track's `type`. A text clip parked on a
// graphics track is registered, addressable, reported as added — and invisible.

/** Where a layer should have painted, in canvas fractions. */
interface Zone {
	readonly name: string;
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
	readonly expect: readonly [number, number, number];
}

/** The backdrop every other layer is measured against. */
const BACKDROP: readonly [number, number, number] = [20, 24, 72];

/**
 * Non-overlapping probes, one per track type, so a single frame reads them all.
 * Media sits in a row up top, graphics in a row beneath it, then text, the 3D
 * viewport, and captions along the bottom. `background` is probed in a column
 * no other layer reaches, where the backdrop should still be showing through.
 */
const ZONES: readonly Zone[] = [
	{ name: "video", x: 0.04, y: 0.04, w: 0.18, h: 0.15, expect: [220, 40, 40] },
	{ name: "image", x: 0.29, y: 0.04, w: 0.18, h: 0.15, expect: [40, 200, 80] },
	{
		name: "presenter",
		x: 0.54,
		y: 0.04,
		w: 0.18,
		h: 0.15,
		expect: [60, 120, 240],
	},
	{ name: "shape", x: 0.02, y: 0.27, w: 0.22, h: 0.14, expect: [240, 200, 40] },
	{
		name: "sticker",
		x: 0.27,
		y: 0.27,
		w: 0.22,
		h: 0.14,
		expect: [240, 90, 200],
	},
	{
		name: "lottie",
		x: 0.52,
		y: 0.27,
		w: 0.22,
		h: 0.14,
		expect: [90, 230, 230],
	},
	{ name: "svg", x: 0.77, y: 0.27, w: 0.22, h: 0.14, expect: [250, 140, 20] },
	{ name: "text", x: 0.2, y: 0.45, w: 0.6, h: 0.13, expect: [255, 255, 255] },
	{
		name: "scene3d",
		x: 0.42,
		y: 0.63,
		w: 0.16,
		h: 0.13,
		expect: [160, 80, 240],
	},
	{
		name: "captions",
		x: 0.15,
		y: 0.83,
		w: 0.7,
		h: 0.14,
		expect: [200, 30, 90],
	},
	{ name: "background", x: 0.02, y: 0.63, w: 0.1, h: 0.13, expect: BACKDROP },
];

export interface AllTracksSpec {
	readonly width: number;
	readonly height: number;
	/** Render size; defaults to the project size. */
	readonly outWidth?: number;
	readonly outHeight?: number;
	readonly time?: number;
	/** Track types to mark `hidden`, as a negative control. */
	readonly hide?: readonly string[];
	/**
	 * Move the background track to index 0 — the front of the draw order.
	 *
	 * This is the shape a backdrop ends up in whenever it is added before the
	 * layers it is meant to sit behind, which is what `editor_begin` does with
	 * its `background` colour. It must still render behind everything.
	 */
	readonly backgroundFirst?: boolean;
}

export interface ZoneReading {
	readonly name: string;
	/**
	 * Fraction of the zone that is not the backdrop. Robust where a centre
	 * pixel is not: glyphs cover part of their box, so text and captions can
	 * only be asserted by how much they cover.
	 */
	readonly ink: number;
	/** Mean colour of the inked pixels — the backdrop is excluded so partial
	 * coverage still reports the layer's own colour rather than a blend. */
	readonly mean: Pixel;
	readonly expect: readonly [number, number, number];
	/** Canvas fractions the layer was aimed at, so the spec can check placement
	 * without restating the layout. */
	readonly expectCentre: { readonly x: number; readonly y: number };
	/**
	 * Where this layer's own colour actually landed, over the whole frame, in
	 * canvas fractions — not just inside the zone it was aimed at.
	 *
	 * This is what distinguishes the two ways a layer can be wrong. Absent means
	 * the colour is nowhere in the frame, so the layer did not draw at all. A
	 * box that moves or resizes between two export sizes means it drew but did
	 * not scale with the canvas, which is the failure the probe zones alone
	 * would report as a vanished layer.
	 */
	readonly box: {
		readonly x: number;
		readonly y: number;
		readonly w: number;
		readonly h: number;
		/** Fraction of the whole frame carrying this colour. */
		readonly area: number;
	} | null;
}

export interface AllTracksResult {
	readonly width: number;
	readonly height: number;
	readonly zones: readonly ZoneReading[];
	/** Object3D clips handed to the scene provider: proves they reached it. */
	readonly sceneObjects: number;
	readonly lottieCalls: number;
	readonly sceneCalls: number;
}

/** A transparent plate with one filled rectangle, placed in canvas fractions. */
async function zoneBlob(
	color: string,
	zone: Zone,
	width: number,
	height: number,
): Promise<Blob> {
	const canvas = new OffscreenCanvas(width, height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.fillStyle = color;
	ctx.fillRect(
		zone.x * width,
		zone.y * height,
		zone.w * width,
		zone.h * height,
	);
	return canvas.convertToBlob({ type: "image/png" });
}

function rgb(c: readonly [number, number, number]): string {
	return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

function zoneByName(name: string): Zone {
	const zone = ZONES.find((z) => z.name === name);
	if (!zone) throw new Error(`no zone ${name}`);
	return zone;
}

/** Centre of a zone, as the normalized position a Transform wants. */
function centre(zone: Zone): { x: number; y: number } {
	return { x: zone.x + zone.w / 2, y: zone.y + zone.h / 2 };
}

function solidBitmap(
	color: string,
	width: number,
	height: number,
): Promise<ImageBitmap> {
	const canvas = new OffscreenCanvas(Math.max(1, width), Math.max(1, height));
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	return createImageBitmap(canvas);
}

async function stickerDataUrl(color: string): Promise<string> {
	const bitmap = new OffscreenCanvas(64, 64);
	const ctx = bitmap.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 64, 64);
	const blob = await bitmap.convertToBlob({ type: "image/png" });
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

function mediaItem(id: string, blob: Blob, width: number, height: number) {
	return {
		id,
		name: `${id}.png`,
		type: "image" as const,
		fileHandle: null,
		blob,
		thumbnailUrl: null,
		waveformData: null,
		metadata: {
			duration: 0,
			width,
			height,
			frameRate: 0,
			codec: "png",
			sampleRate: 0,
			channels: 0,
			fileSize: blob.size,
		},
	} satisfies MediaItem;
}

interface BuiltTimeline {
	readonly project: Project;
	readonly counters: () => {
		lottieCalls: number;
		sceneCalls: number;
		sceneObjects: number;
	};
	/** Empties the engine singletons again, so one test cannot leak into another. */
	readonly restore: () => void;
}

/**
 * The timeline under test, built once and reusable by every export kind.
 *
 * Registering the clips is half the point: they go into the module singletons
 * the way the editor puts them there, so a getter that cross-filters on the
 * wrong track type fails here exactly as it would in the app.
 */
async function buildAllTracks(spec: AllTracksSpec): Promise<BuiltTimeline> {
	const { width, height } = spec;
	const hidden = new Set(spec.hide ?? []);
	const hide = (type: string) => hidden.has(type);

	// ── Media tracks: one plate each, painting only its own zone ──────────
	const mediaSpecs = [
		{ type: "video" as const, zone: zoneByName("video") },
		{ type: "image" as const, zone: zoneByName("image") },
		{ type: "presenter" as const, zone: zoneByName("presenter") },
	];
	const items: MediaItem[] = [];
	const tracks: Track[] = [];

	for (const { type, zone } of mediaSpecs) {
		const blob = await zoneBlob(rgb(zone.expect), zone, width, height);
		const item = mediaItem(`media-${type}`, blob, width, height);
		items.push(item);
		const track = createTrack(type, `${type} track`);
		tracks.push({
			...track,
			hidden: hide(type),
			clips: [createClip(item.id, track.id, 0, 10)],
		});
	}

	// ── Graphics: shape, sticker, SVG and Lottie share one graphics track ──
	const graphicsTrack = createTrack("graphics", "graphics track");
	const shapeZone = zoneByName("shape");
	const stickerZone = zoneByName("sticker");
	const svgZone = zoneByName("svg");
	const lottieZone = zoneByName("lottie");

	const shapeClip: ShapeClip = {
		id: "shape-1",
		trackId: graphicsTrack.id,
		startTime: 0,
		duration: 10,
		type: "shape",
		shapeType: "rectangle",
		// Unlike a Lottie or 3D viewport, whose scale IS the canvas fraction, a
		// shape/sticker/SVG scale multiplies that graphic's own natural pixel
		// size — roughly 150px for a shape, the image's size for a sticker, the
		// viewBox for an SVG. These multipliers bring all three up to a
		// comparable, realistic size. Sizing matters to the result and not just
		// the framing: a nine-pixel layer does not survive H.264 well enough to
		// tell "the encoder dropped it" from "the encoder blurred it".
		transform: {
			...DEFAULT_GRAPHIC_TRANSFORM,
			position: centre(shapeZone),
			scale: { x: 1.2, y: 1.2 },
		},
		keyframes: [],
		style: {
			...DEFAULT_SHAPE_STYLE,
			fill: { type: "solid", color: rgb(shapeZone.expect), opacity: 1 },
			stroke: { color: rgb(shapeZone.expect), width: 0, opacity: 0 },
		},
	};

	const stickerClip: StickerClip = {
		id: "sticker-1",
		trackId: graphicsTrack.id,
		startTime: 0,
		duration: 10,
		type: "sticker",
		imageUrl: await stickerDataUrl(rgb(stickerZone.expect)),
		transform: {
			...DEFAULT_GRAPHIC_TRANSFORM,
			position: centre(stickerZone),
			scale: { x: 3, y: 3 },
		},
		keyframes: [],
	};

	const svgClip: SVGClip = {
		id: "svg-1",
		trackId: graphicsTrack.id,
		startTime: 0,
		duration: 10,
		type: "svg",
		svgContent: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="0" y="0" width="100" height="100" fill="${rgb(svgZone.expect)}"/></svg>`,
		viewBox: { minX: 0, minY: 0, width: 100, height: 100 },
		preserveAspectRatio: "none",
		transform: {
			...DEFAULT_GRAPHIC_TRANSFORM,
			position: centre(svgZone),
			scale: { x: 2, y: 2 },
		},
		keyframes: [],
	};

	const lottieClip: LottieClip = {
		id: "lottie-1",
		trackId: graphicsTrack.id,
		startTime: 0,
		duration: 10,
		type: "lottie",
		url: "stub://lottie",
		loop: true,
		playbackRate: 1,
		transform: {
			...DEFAULT_GRAPHIC_TRANSFORM,
			position: centre(lottieZone),
			scale: { x: lottieZone.w, y: lottieZone.h },
		},
		keyframes: [],
	};

	graphicsEngine.loadShapeClips([shapeClip]);
	graphicsEngine.loadStickerClips([stickerClip]);
	graphicsEngine.loadLottieClips([lottieClip]);
	graphicsEngine.loadSVGClips([svgClip]);
	tracks.push({ ...graphicsTrack, hidden: hide("graphics"), clips: [] });

	// ── Text ──────────────────────────────────────────────────────────────
	const textTrack = createTrack("text", "text track");
	const textZone = zoneByName("text");
	const textClip: TextClip = {
		id: "text-1",
		trackId: textTrack.id,
		startTime: 0,
		duration: 10,
		text: "EXPORT",
		style: {
			...DEFAULT_TEXT_STYLE,
			fontSize: Math.round(height * 0.06),
			color: rgb(textZone.expect),
		},
		transform: {
			position: centre(textZone),
			scale: { x: 1, y: 1 },
			rotation: 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 1,
		},
		keyframes: [],
	};
	titleEngine.loadTextClips([textClip]);
	tracks.push({ ...textTrack, hidden: hide("text"), clips: [] });

	// ── 3D: a stubbed provider, so this asserts compositing and placement
	// rather than Three.js. The object count it is handed is what proves an
	// object3d track reaches the renderer at all. ─────────────────────────
	const sceneTrack = createTrack("scene3d", "scene track");
	const objectTrack = createTrack("object3d", "object track");
	const sceneZone = zoneByName("scene3d");
	const sceneClip: SceneClip = {
		id: "scene-1",
		trackId: sceneTrack.id,
		startTime: 0,
		duration: 10,
		viewport: {
			position: centre(sceneZone),
			scale: { x: sceneZone.w, y: sceneZone.h },
			rotation: 0,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 1,
		},
		camera: DEFAULT_SCENE_CAMERA,
		background: { color: rgb(sceneZone.expect) },
		lights: DEFAULT_SCENE_LIGHTS,
		keyframes: [],
	};
	const objectClip: Object3DClip = {
		id: "object-1",
		trackId: objectTrack.id,
		sceneId: sceneClip.id,
		startTime: 0,
		duration: 10,
		source: { kind: "primitive", primitive: "box", color: "#ffffff" },
		transform: DEFAULT_OBJECT_TRANSFORM_3D,
		keyframes: [],
	};
	sceneEngine.loadSceneClips([sceneClip]);
	sceneEngine.loadObjectClips([objectClip]);
	tracks.push({ ...sceneTrack, hidden: hide("scene3d"), clips: [] });
	tracks.push({ ...objectTrack, hidden: hide("object3d"), clips: [] });

	// ── Audio: no visual, and must not disturb one ────────────────────────
	const audioTrack = createTrack("audio", "audio track");
	tracks.push({ ...audioTrack, hidden: hide("audio"), clips: [] });

	// ── Captions ──────────────────────────────────────────────────────────
	const captionsTrack = createTrack("captions", "captions track");
	const captionZone = zoneByName("captions");
	tracks.push({ ...captionsTrack, hidden: hide("captions"), clips: [] });
	const subtitle: Subtitle = {
		id: "sub-1",
		text: "CAPTION",
		startTime: 0,
		endTime: 10,
		trackId: captionsTrack.id,
		style: {
			fontFamily: "Inter",
			fontSize: Math.round(height * 0.035),
			// Distinct from the text clip's white, so the two layers' pixels can
			// be told apart when locating where each one landed.
			color: "#00ffb4",
			backgroundColor: rgb(captionZone.expect),
			position: "bottom",
		},
	};

	// ── Background last, so it is drawn first and sits behind everything ──
	const backgroundTrack = createTrack("background", "background track");
	const backdrop = new OffscreenCanvas(width, height);
	const backdropCtx = backdrop.getContext("2d");
	if (!backdropCtx) throw new Error("no 2d context");
	backdropCtx.fillStyle = rgb(BACKDROP);
	backdropCtx.fillRect(0, 0, width, height);
	const backdropItem = mediaItem(
		"media-background",
		await backdrop.convertToBlob({ type: "image/png" }),
		width,
		height,
	);
	items.push(backdropItem);
	const backdropLane = {
		...backgroundTrack,
		hidden: hide("background"),
		clips: [createClip(backdropItem.id, backgroundTrack.id, 0, 10)],
	};
	if (spec.backgroundFirst) tracks.unshift(backdropLane);
	else tracks.push(backdropLane);

	const project: Project = {
		id: "all-tracks",
		name: "All tracks",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: {
			width,
			height,
			frameRate: 30,
			sampleRate: 48000,
			channels: 2,
		},
		mediaLibrary: { items },
		timeline: { tracks, subtitles: [subtitle], duration: 10, markers: [] },
	};

	getParticleEngine().loadEffects([]);

	let lottieCalls = 0;
	let sceneCalls = 0;
	let sceneObjects = 0;
	const videoEngine = getVideoEngine();
	videoEngine.setLottieFrameProvider(async (_clip, _t, w, h) => {
		lottieCalls += 1;
		return solidBitmap(rgb(lottieZone.expect), w, h);
	});
	videoEngine.setScene3DFrameProvider(async (_scene, objects, _t, w, h) => {
		sceneCalls += 1;
		sceneObjects = objects.length;
		return solidBitmap(rgb(sceneZone.expect), w, h);
	});

	return {
		project,
		counters: () => ({ lottieCalls, sceneCalls, sceneObjects }),
		restore: () => {
			videoEngine.setLottieFrameProvider(null);
			videoEngine.setScene3DFrameProvider(null);
			titleEngine.loadTextClips([]);
			graphicsEngine.loadShapeClips([]);
			graphicsEngine.loadStickerClips([]);
			graphicsEngine.loadLottieClips([]);
			graphicsEngine.loadSVGClips([]);
			sceneEngine.loadSceneClips([]);
			sceneEngine.loadObjectClips([]);
		},
	};
}

/**
 * Reads every layer out of one decoded frame.
 *
 * `tolerance` is the squared colour distance within which a pixel counts as a
 * layer's own. A PNG is exact, so the default is tight; a GIF has been through
 * a 256-colour quantizer and an MP4 through chroma subsampling, and both move
 * flat colours by a few counts, so those callers widen it rather than pretend
 * the codec is lossless.
 */
function analyseFrame(
	source: CanvasImageSource & { width: number; height: number },
	tolerance = 2500,
): { width: number; height: number; zones: ZoneReading[] } {
	const canvas = new OffscreenCanvas(source.width, source.height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.drawImage(source, 0, 0);
	const decoded = { width: source.width, height: source.height };

	// One pass over the frame, attributing each pixel to whichever layer
	// colour it matches, so "where did this layer land" costs the same as
	// reading a single zone.
	//
	// Position is accumulated as a histogram per axis rather than a running
	// min/max. A bounding box is decided by its two most extreme pixels, so a
	// single stray one — a compression artefact, an antialiased edge that
	// happens to land nearest this layer — stretches it across the frame and
	// reports a correctly-placed layer as wildly misplaced. Percentiles of the
	// histogram ignore that handful of pixels and describe where the layer
	// actually is.
	const BINS = 512;
	const boxes = new Map<
		string,
		{ count: number; xs: Uint32Array; ys: Uint32Array }
	>();
	const full = ctx.getImageData(0, 0, decoded.width, decoded.height);
	for (let i = 0; i < full.data.length; i += 4) {
		// Nearest colour, not the first one within tolerance. A lossy codec
		// moves every flat fill a little, and the widened tolerance that then
		// needs would otherwise let one layer claim a neighbour's pixels and
		// report the neighbour as missing entirely.
		let best: Zone | null = null;
		let bestDist = tolerance;
		for (const zone of ZONES) {
			// The backdrop is the reference every other layer is measured
			// against, so matching it would just box the whole frame.
			if (zone.expect === BACKDROP) continue;
			const dr = full.data[i] - zone.expect[0];
			const dg = full.data[i + 1] - zone.expect[1];
			const db = full.data[i + 2] - zone.expect[2];
			const dist = dr * dr + dg * dg + db * db;
			if (dist <= bestDist) {
				bestDist = dist;
				best = zone;
			}
		}
		if (!best) continue;

		const px = (i / 4) % decoded.width;
		const py = Math.floor(i / 4 / decoded.width);
		let acc = boxes.get(best.name);
		if (!acc) {
			acc = {
				count: 0,
				xs: new Uint32Array(BINS),
				ys: new Uint32Array(BINS),
			};
			boxes.set(best.name, acc);
		}
		acc.count += 1;
		acc.xs[Math.min(BINS - 1, Math.floor((px / decoded.width) * BINS))] += 1;
		acc.ys[Math.min(BINS - 1, Math.floor((py / decoded.height) * BINS))] += 1;
	}

	/** Canvas fraction below which `p` of this layer's pixels fall. */
	const percentile = (hist: Uint32Array, total: number, p: number): number => {
		const target = total * p;
		let seen = 0;
		for (let i = 0; i < hist.length; i++) {
			seen += hist[i];
			if (seen >= target) return i / hist.length;
		}
		return 1;
	};

	const zones = ZONES.map((zone) => {
		const zx = Math.floor(zone.x * decoded.width);
		const zy = Math.floor(zone.y * decoded.height);
		const zw = Math.max(1, Math.floor(zone.w * decoded.width));
		const zh = Math.max(1, Math.floor(zone.h * decoded.height));
		const read = ctx.getImageData(zx, zy, zw, zh);

		let inked = 0;
		let r = 0;
		let g = 0;
		let b = 0;
		for (let i = 0; i < read.data.length; i += 4) {
			const dr = read.data[i] - BACKDROP[0];
			const dg = read.data[i + 1] - BACKDROP[1];
			const db = read.data[i + 2] - BACKDROP[2];
			// Anything meaningfully off the backdrop is a layer's own pixel.
			if (dr * dr + dg * dg + db * db > 900) {
				inked += 1;
				r += read.data[i];
				g += read.data[i + 1];
				b += read.data[i + 2];
			}
		}

		const total = read.data.length / 4;
		// With nothing drawn there is no inked pixel to average, so report the
		// backdrop rather than a divide-by-zero that reads as black.
		const mean: Pixel = inked
			? {
					r: Math.round(r / inked),
					g: Math.round(g / inked),
					b: Math.round(b / inked),
					a: 255,
				}
			: { r: BACKDROP[0], g: BACKDROP[1], b: BACKDROP[2], a: 255 };

		const found = boxes.get(zone.name);
		// A layer has to be more than a scattering of stray pixels to count as
		// present: a lossy codec leaves a few of almost every colour almost
		// anywhere. Every real layer here covers at least ~0.7% of the frame,
		// so this floor is well clear of them.
		const present =
			found && found.count > 0.0005 * decoded.width * decoded.height;
		let box = null;
		if (found && present) {
			const x0 = percentile(found.xs, found.count, 0.02);
			const x1 = percentile(found.xs, found.count, 0.98);
			const y0 = percentile(found.ys, found.count, 0.02);
			const y1 = percentile(found.ys, found.count, 0.98);
			box = {
				x: x0,
				y: y0,
				w: Math.max(1 / BINS, x1 - x0),
				h: Math.max(1 / BINS, y1 - y0),
				area: found.count / (decoded.width * decoded.height),
			};
		}

		return {
			name: zone.name,
			ink: inked / total,
			mean,
			expect: zone.expect,
			expectCentre: centre(zone),
			box,
		};
	});

	return { width: decoded.width, height: decoded.height, zones };
}

async function renderAllTracks(spec: AllTracksSpec): Promise<AllTracksResult> {
	const built = await buildAllTracks(spec);
	try {
		const engine = new ExportEngine();
		await engine.initialize();
		const result = await engine.exportFrame(built.project, spec.time ?? 1, {
			format: "png",
			quality: 100,
			width: spec.outWidth ?? spec.width,
			height: spec.outHeight ?? spec.height,
		});
		if (!result.success || !result.blob) {
			throw new Error(result.error?.message ?? "exportFrame failed");
		}
		const decoded = await createImageBitmap(result.blob);
		return { ...analyseFrame(decoded), ...built.counters() };
	} finally {
		built.restore();
	}
}

// ── The same timeline, through each real export ─────────────────────────
//
// `exportFrame` and the encoders share `renderFrame`, so in principle a layer
// in the still is a layer in the file. In principle is not a test: the
// encoders own their own sizing, their own frame loop, and a colour pipeline
// that a still never touches. These run the real generators and read the
// layers back out of the encoded bytes.

export type ExportKind = "gif" | "video" | "audio";

export interface ExportAllTracksResult {
	readonly kind: ExportKind;
	readonly ok: boolean;
	/** Populated when the browser cannot encode the format at all. */
	readonly error: string | null;
	readonly mime: string;
	readonly bytes: number;
	/** Absent for audio, which has no picture to read. */
	readonly frame: {
		readonly width: number;
		readonly height: number;
		readonly zones: ZoneReading[];
	} | null;
}

/**
 * A sparse in-memory stand-in for `FileSystemWritableFileStream`.
 *
 * `exportVideo` muxes straight to disk rather than returning a blob, so
 * without a destination it refuses to start. The muxer seeks backwards to
 * patch headers once it knows the final sizes, so this has to honour
 * `seek` and overwrite, not just append.
 */
class MemoryFile {
	private readonly writes: { pos: number; data: Uint8Array }[] = [];
	private cursor = 0;
	private end = 0;

	async seek(position: number): Promise<void> {
		this.cursor = position;
	}

	async write(data: unknown): Promise<void> {
		// The spec allows a bare buffer or a `{ type: "write" }` params object.
		let payload = data;
		if (data && typeof data === "object" && "type" in data) {
			const params = data as {
				type: string;
				position?: number;
				data?: unknown;
			};
			if (typeof params.position === "number") this.cursor = params.position;
			payload = params.data;
		}
		const bytes =
			payload instanceof ArrayBuffer
				? new Uint8Array(payload)
				: ArrayBuffer.isView(payload)
					? new Uint8Array(
							payload.buffer,
							payload.byteOffset,
							payload.byteLength,
						)
					: new Uint8Array(0);
		// Copy: the caller may reuse its buffer before this is assembled.
		this.writes.push({ pos: this.cursor, data: new Uint8Array(bytes) });
		this.cursor += bytes.byteLength;
		if (this.cursor > this.end) this.end = this.cursor;
	}

	async close(): Promise<void> {}
	async abort(): Promise<void> {}

	toBlob(type: string): Blob {
		const out = new Uint8Array(this.end);
		for (const w of this.writes) out.set(w.data, w.pos);
		return new Blob([out], { type });
	}
}

/** Runs a progress generator to its return value. */
async function drain(
	gen: AsyncGenerator<
		unknown,
		{ success: boolean; blob?: Blob | null; error?: { message: string } }
	>,
): Promise<{
	success: boolean;
	blob?: Blob | null;
	error?: { message: string };
}> {
	let next = await gen.next();
	while (!next.done) next = await gen.next();
	return next.value;
}

/** First frame of an encoded video, via the element decoder. */
async function firstVideoFrame(blob: Blob): Promise<ImageBitmap> {
	const url = URL.createObjectURL(blob);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	try {
		await new Promise<void>((resolve, reject) => {
			video.onloadeddata = () => resolve();
			video.onerror = () => reject(new Error("video failed to decode"));
			video.src = url;
		});
		// Seek a little way in rather than to 0: the first frame of an encoded
		// file is the one most likely to come back blank while the decoder
		// primes, which would read as "every layer is missing".
		await new Promise<void>((resolve, reject) => {
			video.onseeked = () => resolve();
			video.onerror = () => reject(new Error("video failed to seek"));
			video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
		});
		const canvas = new OffscreenCanvas(video.videoWidth, video.videoHeight);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("no 2d context");
		ctx.drawImage(video, 0, 0);
		return createImageBitmap(canvas);
	} finally {
		video.src = "";
		URL.revokeObjectURL(url);
	}
}

async function exportAllTracks(
	kind: ExportKind,
	spec: AllTracksSpec,
): Promise<ExportAllTracksResult> {
	const built = await buildAllTracks(spec);
	const width = spec.outWidth ?? spec.width;
	const height = spec.outHeight ?? spec.height;

	try {
		const engine = new ExportEngine();
		await engine.initialize();

		let result: Awaited<ReturnType<typeof drain>>;
		let sink: MemoryFile | null = null;
		if (kind === "gif") {
			result = await drain(
				engine.exportGif(built.project, {
					width,
					height,
					startTime: 0,
					endTime: 1,
					frameRate: 10,
				}) as Parameters<typeof drain>[0],
			);
		} else if (kind === "video") {
			sink = new MemoryFile();
			result = await drain(
				engine.exportVideo(
					built.project,
					{ width, height, frameRate: 30, format: "mp4", codec: "h264" },
					sink as unknown as FileSystemWritableFileStream,
				) as Parameters<typeof drain>[0],
			);
		} else {
			result = await drain(
				engine.exportAudio(built.project, {
					format: "wav",
				}) as Parameters<typeof drain>[0],
			);
		}

		// A video export muxes to the sink and returns stats rather than bytes.
		const produced = result.blob ?? sink?.toBlob("video/mp4") ?? null;

		if (!result.success || !produced) {
			return {
				kind,
				ok: false,
				error: result.error?.message ?? `${kind} export failed`,
				mime: "",
				bytes: 0,
				frame: null,
			};
		}

		const blob = produced;
		let frame: ExportAllTracksResult["frame"] = null;
		if (kind === "gif") {
			// A GIF has been through a 256-colour quantizer, so flat fills land
			// near but not on their authored value.
			frame = analyseFrame(await createImageBitmap(blob), 6000);
		} else if (kind === "video") {
			// 4:2:0 chroma subsampling plus a lossy quantizer moves colour
			// further still, and more on some hues than others.
			frame = analyseFrame(await firstVideoFrame(blob), 5000);
		}

		return {
			kind,
			ok: true,
			error: null,
			mime: blob.type,
			bytes: blob.size,
			frame,
		};
	} catch (error) {
		return {
			kind,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			mime: "",
			bytes: 0,
			frame: null,
		};
	} finally {
		built.restore();
	}
}

// ── A cross-clip transition between two contained clips ────────────────
//
// Two 9:16 stills side by side on one image track of a 16:9 project, blended
// by a cross-clip transition. Each side has to stay a contained centred column
// through the blend; the transition engine stretches its inputs over the whole
// canvas, so blending the bare decodes painted the pillarbox bars in colour.

export interface TransitionPairSpec {
	type: "crossfade" | "wipe";
	/** Seconds into the timeline; the cut is at 5 and the blend lasts 1. */
	time: number;
	samples: readonly { x: number; y: number }[];
}

async function renderTransitionPair(
	spec: TransitionPairSpec,
): Promise<{ width: number; height: number; pixels: Pixel[] }> {
	const width = 320;
	const height = 180;
	const plateW = 90;
	const plateH = 160;
	const colours = ["#ff0000", "#0000ff"];
	const items: MediaItem[] = [];
	for (const [index, fill] of colours.entries()) {
		const blob = await plateBlob({ fill }, plateW, plateH);
		items.push({
			id: `pair-${index}`,
			name: `pair-${index}.png`,
			type: "image",
			fileHandle: null,
			blob,
			thumbnailUrl: null,
			waveformData: null,
			metadata: {
				duration: 0,
				width: plateW,
				height: plateH,
				frameRate: 0,
				codec: "png",
				sampleRate: 0,
				channels: 0,
				fileSize: blob.size,
			},
		});
	}
	const track = createTrack("image", "Pair");
	const clipA = createClip(items[0].id, track.id, 0, 5);
	const clipB = createClip(items[1].id, track.id, 5, 5);
	const project: Project = {
		id: "transition-pair",
		name: "Transition pair",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width, height, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: { items },
		timeline: {
			tracks: [
				{
					...track,
					clips: [clipA, clipB],
					transitions: [
						{
							id: "pair-transition",
							clipAId: clipA.id,
							clipBId: clipB.id,
							type: spec.type,
							duration: 1,
							params: {},
						},
					],
				},
			],
			subtitles: [],
			duration: 10,
			markers: [],
		},
	};

	const engine = new ExportEngine();
	await engine.initialize();
	const result = await engine.exportFrame(project, spec.time, {
		format: "png",
		quality: 100,
		width,
		height,
	});
	if (!result.success || !result.blob) {
		throw new Error(result.error?.message ?? "exportFrame failed");
	}
	const decoded = await createImageBitmap(result.blob);
	const canvas = new OffscreenCanvas(decoded.width, decoded.height);
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("no 2d context");
	ctx.drawImage(decoded, 0, 0);
	const read = ctx.getImageData(0, 0, decoded.width, decoded.height);
	return {
		width: decoded.width,
		height: decoded.height,
		pixels: spec.samples.map(({ x, y }) => {
			const i = (y * decoded.width + x) * 4;
			return {
				r: read.data[i],
				g: read.data[i + 1],
				b: read.data[i + 2],
				a: read.data[i + 3],
			};
		}),
	};
}

declare global {
	interface Window {
		__renderTest: {
			renderAudit: typeof renderAudit;
			renderAllTracks: typeof renderAllTracks;
			exportAllTracks: typeof exportAllTracks;
			renderTransitionPair: typeof renderTransitionPair;
		};
	}
}

window.__renderTest = {
	renderAudit,
	renderAllTracks,
	exportAllTracks,
	renderTransitionPair,
};
