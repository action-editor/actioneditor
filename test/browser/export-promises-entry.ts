/**
 * Browser bundle entry for the test of what an export promises: a short
 * timeline (one picture, one tone, or a part of wide footage) written with the
 * settings of a preset, and the file read back.
 */
import {
	ALL_FORMATS,
	AudioBufferSink,
	BlobSource,
	BufferTarget,
	CanvasSink,
	CanvasSource,
	canEncodeVideo,
	Input,
	Output,
	WebMOutputFormat,
} from "mediabunny";
import { getDeviceProfile } from "../../packages/actioneditor-core/src/device/device-capabilities";
import { ExportEngine } from "../../packages/actioneditor-core/src/export/export-engine";
import { createExportOutputFile } from "../../packages/actioneditor-core/src/export/export-output-file";
import { addMp4AudioEditList } from "../../packages/actioneditor-core/src/export/mp4-audio-edit-list";
import type { AudioExportSettings, VideoExportSettings } from "../../packages/actioneditor-core/src/export/types";
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type { MediaItem, Project } from "../../packages/actioneditor-core/src/types/project";
import { exportWithFallback, resetRun } from "../../lib/render/export-strategy";
import { ALL_EXPORT_PRESETS } from "../../packages/actioneditor-editor/services/export-presets";
import { exportQualityArgs, exportQualityFromArgs } from "../../packages/actioneditor-editor/services/export-quality-args";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

const RATE = 48000;
const SECONDS = 0.5;
const SAMPLES = RATE * SECONDS;

/** The tone on the timeline: louder on the left than on the right. */
function tone(channel: number, sample: number): number {
	return (channel === 0 ? 0.5 : 0.25) * Math.sin((2 * Math.PI * 440 * sample) / RATE);
}

function wavBlob(): Blob {
	const bytes = new DataView(new ArrayBuffer(44 + SAMPLES * 8));
	const text = (at: number, value: string) => {
		for (let i = 0; i < value.length; i++) bytes.setUint8(at + i, value.charCodeAt(i));
	};
	text(0, "RIFF");
	bytes.setUint32(4, bytes.byteLength - 8, true);
	text(8, "WAVEfmt ");
	bytes.setUint32(16, 16, true);
	bytes.setUint16(20, 3, true);
	bytes.setUint16(22, 2, true);
	bytes.setUint32(24, RATE, true);
	bytes.setUint32(28, RATE * 8, true);
	bytes.setUint16(32, 8, true);
	bytes.setUint16(34, 32, true);
	text(36, "data");
	bytes.setUint32(40, SAMPLES * 8, true);
	for (let i = 0; i < SAMPLES; i++) {
		for (let c = 0; c < 2; c++) bytes.setFloat32(44 + (i * 2 + c) * 4, tone(c, i), true);
	}
	return new Blob([bytes.buffer], { type: "audio/wav" });
}

function mediaItem(id: string, type: "image" | "audio", blob: Blob): MediaItem {
	return {
		id,
		name: id,
		type,
		fileHandle: null,
		blob,
		thumbnailUrl: null,
		waveformData: null,
		metadata: {
			duration: type === "audio" ? SECONDS : 0,
			width: type === "image" ? 320 : 0,
			height: type === "image" ? 180 : 0,
			frameRate: 0,
			codec: type === "audio" ? "pcm" : "png",
			sampleRate: type === "audio" ? RATE : 0,
			channels: type === "audio" ? 2 : 0,
			fileSize: blob.size,
		},
	} as MediaItem;
}

async function buildProject(): Promise<Project> {
	const canvas = new OffscreenCanvas(320, 180);
	const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	ctx.fillStyle = "#3070c0";
	ctx.fillRect(0, 0, 320, 180);
	const picture = mediaItem("picture", "image", await canvas.convertToBlob({ type: "image/png" }));
	const sound = mediaItem("sound", "audio", wavBlob());
	const pictures = createTrack("image", "Picture");
	const sounds = createTrack("audio", "Sound");
	return {
		id: "export-promises",
		name: "Export promises",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width: 320, height: 180, frameRate: 30, sampleRate: RATE, channels: 2 },
		mediaLibrary: { items: [picture, sound] },
		timeline: {
			tracks: [
				{ ...pictures, clips: [createClip(picture.id, pictures.id, 0, SECONDS)] },
				{ ...sounds, clips: [createClip(sound.id, sounds.id, 0, SECONDS)] },
			],
			subtitles: [],
			duration: SECONDS,
			markers: [],
		},
	};
}

export interface WrittenFile {
	/** Read from the file's first bytes, not from its name. */
	readonly container: "mov" | "mp4" | "webm";
	readonly videoCodec: string | null;
	readonly soundCodec: string | null;
	readonly sampleRate: number;
	readonly channels: number;
	/** The largest distance between a sample of the file and of the timeline. */
	readonly soundError: number;
	/** Seconds of sound in the file. */
	readonly soundSeconds: number;
	/** What the export says it wrote. */
	readonly says: { readonly codec: string; readonly format: string; readonly why: readonly string[] };
}

async function readBack(blob: Blob): Promise<Omit<WrittenFile, "says">> {
	const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
	const isMp4 = String.fromCharCode(...head.subarray(4, 8)) === "ftyp";
	const isMov = isMp4 && String.fromCharCode(...head.subarray(8, 12)) === "qt  ";
	const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
	const video = await input.getPrimaryVideoTrack();
	const audio = await input.getPrimaryAudioTrack();
	let soundError = 0;
	let soundSeconds = 0;
	if (audio && (await audio.canDecode())) {
		for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
			soundSeconds += buffer.duration;
			const from = Math.round(timestamp * RATE);
			for (let c = 0; c < buffer.numberOfChannels; c++) {
				const data = buffer.getChannelData(c);
				// The timeline's own samples, away from its ends. At another rate
				// there is no sample to compare with.
				if (buffer.sampleRate !== RATE) continue;
				for (let i = 0; i < data.length; i++) {
					if (from + i < 480 || from + i > SAMPLES - 480) continue;
					soundError = Math.max(soundError, Math.abs(data[i] - tone(c, from + i)));
				}
			}
		}
	}
	return {
		container: isMov ? "mov" : isMp4 ? "mp4" : "webm",
		videoCodec: video ? await video.getCodec() : null,
		soundCodec: audio ? await audio.getCodec() : null,
		sampleRate: audio ? audio.sampleRate : 0,
		channels: audio ? audio.numberOfChannels : 0,
		soundError,
		soundSeconds,
	};
}

/** The timeline exported with these settings, as the toolbar does it, and read back. */
async function exported(settings: Partial<VideoExportSettings>): Promise<WrittenFile> {
	const engine = new ExportEngine();
	await engine.initialize();
	const file = await createExportOutputFile("video/mp4", { disk: false });
	const run = engine.exportVideo(await buildProject(), settings, file.writable);
	let step = await run.next();
	while (!step.done) step = await run.next();
	const { success, error, output } = step.value;
	if (!success || !output) throw new Error(error?.message ?? "the export failed");
	return {
		...(await readBack((await addMp4AudioEditList(await file.blob())).blob)),
		says: { codec: output.codec, format: output.format, why: output.capReasons },
	};
}

/** The timeline exported the way another machine does it for the export window: what the job carries, then template_render_video's export. */
async function exportedElsewhere(settings: VideoExportSettings): Promise<WrittenFile & { bitrateKbps: number; gaveUp: string[] }> {
	const args = JSON.parse(JSON.stringify(exportQualityArgs(settings))) as Record<string, unknown>;
	useProjectStore.setState({ project: await buildProject() });
	resetRun();
	// A weak machine starts below the size asked, and a browser without a graphics card counts as one: this one does not.
	Object.assign(await getDeviceProfile(), { overallTier: "high", platform: { os: "Linux", browser: "Chrome", isMobile: false } });
	const { width, height, format, codec } = settings;
	const written = await exportWithFallback(width, height, { format, codec: codec as "h264", ...exportQualityFromArgs(args) });
	return {
		...(await readBack(written.blob)),
		says: { codec: written.output?.codec ?? "", format, why: written.capReasons },
		bitrateKbps: written.effectiveBitrateKbps,
		// An attempt that failed is made again smaller, at a lower bitrate: this says why.
		gaveUp: written.attempts.map((a) => `${a.width}×${a.height} after ${a.ms} ms: ${a.error}`),
	};
}

const WIDE = { width: 1280, height: 720 };

/** Black and white stripes four pixels wide: they run into each other when the picture is made small before a part of it is made large. */
function stripes(): OffscreenCanvas {
	const canvas = new OffscreenCanvas(WIDE.width, WIDE.height);
	const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	ctx.fillStyle = "#000000";
	ctx.fillRect(0, 0, WIDE.width, WIDE.height);
	ctx.fillStyle = "#ffffff";
	for (let x = 0; x < WIDE.width; x += 8) ctx.fillRect(x, 0, 4, WIDE.height);
	return canvas;
}

/** Footage of those stripes. */
async function striped(id: string, seconds: number): Promise<MediaItem> {
	const target = new BufferTarget();
	const output = new Output({ format: new WebMOutputFormat(), target });
	const source = new CanvasSource(stripes(), { codec: "vp8", bitrate: 12_000_000 });
	output.addVideoTrack(source, { frameRate: 5 });
	await output.start();
	for (let i = 0; i < seconds * 5; i++) await source.add(i / 5, 1 / 5);
	await output.finalize();
	const item = mediaItem(id, "image", new Blob([target.buffer as ArrayBuffer], { type: "video/webm" }));
	return { ...item, type: "video", metadata: { ...item.metadata, ...WIDE, duration: seconds, frameRate: 5, codec: "vp8" } };
}

/**
 * The upright middle of wide footage, exported to a file: a short clip of one video, then `seconds` of another. How far
 * the file's frame at each of these times is from that part of the footage itself, along its middle row, of 255 on average.
 */
async function reframed(seconds: number, times: number[]): Promise<number[]> {
	const project = await buildProject();
	const items = [await striped("first", 1), await striped("second", seconds)];
	const row = createTrack("video", "Footage");
	const left = (WIDE.width - 405) / 2;
	const crop = { x: left / WIDE.width, y: 0, width: 405 / WIDE.width, height: 1 };
	const clip = (id: string, from: number, length: number) => {
		const made = createClip(id, row.id, from, length);
		return { ...made, transform: { ...made.transform, crop } };
	};
	const engine = new ExportEngine();
	await engine.initialize();
	const file = await createExportOutputFile("video/mp4", { disk: false });
	const run = engine.exportVideo(
		{
			...project,
			settings: { ...project.settings, width: 540, height: 960, frameRate: 5 },
			mediaLibrary: { items },
			timeline: { ...project.timeline, duration: 1 + seconds, tracks: [{ ...row, clips: [clip("first", 0, 1), clip("second", 1, seconds)] }] },
		},
		{ format: "mp4", codec: "h264", width: 540, height: 960, frameRate: 5, bitrate: 20_000 },
		file.writable,
	);
	let step = await run.next();
	while (!step.done) step = await run.next();
	if (!step.value.success) throw new Error(step.value.error?.message ?? "the export failed");
	const track = await new Input({ source: new BlobSource(await file.blob()), formats: ALL_FORMATS }).getPrimaryVideoTrack();
	if (!track) throw new Error("the file has no picture");
	const middleRow = (draw: (ctx: OffscreenCanvasRenderingContext2D) => void) => {
		const ctx = new OffscreenCanvas(540, 960).getContext("2d") as OffscreenCanvasRenderingContext2D;
		draw(ctx);
		return ctx.getImageData(0, 480, 540, 1).data.filter((_, i) => i % 4 === 0);
	};
	const itself = middleRow((ctx) => ctx.drawImage(stripes(), left, 0, 405, WIDE.height, 0, 0, 540, 960));
	const sink = new CanvasSink(track);
	const read: number[] = [];
	for (const time of times) {
		const frame = await sink.getCanvas(time);
		if (!frame) throw new Error(`no frame at ${time} s`);
		const row = middleRow((ctx) => ctx.drawImage(frame.canvas, 0, 0));
		read.push(row.reduce((sum, value, x) => sum + Math.abs(value - itself[x]), 0) / row.length);
	}
	return read;
}

/** The timeline's sound alone, and read back. */
async function exportedSound(settings: Partial<AudioExportSettings>): Promise<Omit<WrittenFile, "says">> {
	const engine = new ExportEngine();
	await engine.initialize();
	const run = engine.exportAudio(await buildProject(), settings);
	let step = await run.next();
	while (!step.done) step = await run.next();
	if (!step.value.blob) throw new Error(step.value.error?.message ?? "the export failed");
	return readBack(step.value.blob);
}

/** Every video preset of the app and of the engine's own list. */
function videoPresets(): { id: string; settings: VideoExportSettings }[] {
	return [...ALL_EXPORT_PRESETS, ...new ExportEngine().getPresets().map((p) => ({ ...p, id: `engine:${p.id}` }))].flatMap(
		({ id, settings }) => ("audioSettings" in settings ? [{ id, settings }] : []),
	);
}

/** Whether this browser has any encoder for the codec at the size, software or not. */
async function encodes(codec: "avc" | "hevc" | "vp9" | "av1", width: number, height: number): Promise<boolean> {
	return canEncodeVideo(codec, { width, height, bitrate: 1_000_000 });
}

declare global {
	interface Window {
		__exportPromises: {
			exported: typeof exported;
			exportedElsewhere: typeof exportedElsewhere;
			exportedSound: typeof exportedSound;
			reframed: typeof reframed;
			videoPresets: typeof videoPresets;
			encodes: typeof encodes;
		};
	}
}
window.__exportPromises = { exported, exportedElsewhere, exportedSound, reframed, videoPresets, encodes };
