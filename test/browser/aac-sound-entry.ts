/**
 * Browser bundle entry for the AAC sound test: a clip cut out of its source and
 * a whole export, in a browser that says it cannot encode AAC.
 */
import {
	ALL_FORMATS,
	AudioBufferSink,
	AudioBufferSource,
	BlobSource,
	BufferTarget,
	CanvasSource,
	Input,
	Output,
	WebMOutputFormat,
} from "mediabunny";
import { ExportEngine } from "../../packages/actioneditor-core/src/export/export-engine";
import { createExportOutputFile } from "../../packages/actioneditor-core/src/export/export-output-file";
import { addMp4AudioEditList } from "../../packages/actioneditor-core/src/export/mp4-audio-edit-list";
import { initializeMediaEngine } from "../../packages/actioneditor-core/src/media/mediabunny-engine";
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type { MediaItem, Project } from "../../packages/actioneditor-core/src/types/project";

export interface SoundOfFile {
	readonly codec: string | null;
	readonly videoCodec: string | null;
	readonly duration: number;
	/** Loudest sample, or null where this browser cannot decode the codec. */
	readonly peak: number | null;
	/** Second at which the sound starts, or null as above. */
	readonly starts: number | null;
	readonly base64: string;
}

const RATE = 48000;
const SOURCE_SECONDS = 3;
/** The source is silent up to here, so the start of its sound can be found again. */
const TONE_FROM = 1;

/** Chrome on Linux: every codec but AAC. */
function withoutAac(): void {
	const ask = AudioEncoder.isConfigSupported.bind(AudioEncoder);
	AudioEncoder.isConfigSupported = async (config) =>
		config.codec.startsWith("mp4a") ? { supported: false, config } : ask(config);
}

/** Three seconds of picture and Opus sound, which any Chromium can make and read. */
async function makeSource(): Promise<Blob> {
	const canvas = new OffscreenCanvas(320, 180);
	const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
	const video = new CanvasSource(canvas, { codec: "vp8", bitrate: 500_000 });
	const audio = new AudioBufferSource({ codec: "opus", bitrate: 128_000 });
	output.addVideoTrack(video, { frameRate: 30 });
	output.addAudioTrack(audio);
	await output.start();
	const sound = new AudioBuffer({ numberOfChannels: 2, length: SOURCE_SECONDS * RATE, sampleRate: RATE });
	for (let c = 0; c < 2; c++) {
		const data = sound.getChannelData(c);
		for (let i = TONE_FROM * RATE; i < data.length; i++) data[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / RATE);
	}
	await audio.add(sound);
	for (let i = 0; i < SOURCE_SECONDS * 30; i++) {
		ctx.fillStyle = `hsl(${i * 4} 80% 50%)`;
		ctx.fillRect(0, 0, 320, 180);
		await video.add(i / 30, 1 / 30);
	}
	await output.finalize();
	return new Blob([output.target.buffer as ArrayBuffer], { type: "video/webm" });
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

async function listen(file: Blob): Promise<SoundOfFile> {
	const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
	const audio = await input.getPrimaryAudioTrack();
	const video = await input.getPrimaryVideoTrack();
	let peak: number | null = null;
	let starts: number | null = null;
	if (audio && (await audio.canDecode())) {
		peak = 0;
		for await (const { buffer, timestamp } of new AudioBufferSink(audio).buffers()) {
			const data = buffer.getChannelData(0);
			for (let i = 0; i < data.length; i++) {
				const level = Math.abs(data[i]);
				if (level > peak) peak = level;
				if (starts === null && level > 0.2) starts = timestamp + i / buffer.sampleRate;
			}
		}
	}
	return {
		codec: audio ? await audio.getCodec() : null,
		videoCodec: video ? await video.getCodec() : null,
		duration: await input.computeDuration(),
		peak,
		starts,
		base64: toBase64(new Uint8Array(await file.arrayBuffer())),
	};
}

async function cut(): Promise<SoundOfFile> {
	const engine = await initializeMediaEngine();
	return listen(await engine.trimToMp4(await makeSource(), 0.5, 2.5));
}

async function exported(): Promise<SoundOfFile> {
	const blob = await makeSource();
	const item = {
		id: "source",
		name: "source.webm",
		type: "video",
		fileHandle: null,
		blob,
		metadata: { duration: SOURCE_SECONDS, width: 320, height: 180, frameRate: 30, codec: "vp8", sampleRate: RATE, channels: 2, fileSize: blob.size },
		thumbnailUrl: null,
		waveformData: null,
	} as MediaItem;
	const track = createTrack("video", "Video");
	const project: Project = {
		id: "aac-sound",
		name: "AAC sound",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width: 320, height: 180, frameRate: 30, sampleRate: RATE, channels: 2 },
		mediaLibrary: { items: [item] },
		timeline: { tracks: [{ ...track, clips: [createClip(item.id, track.id, 0, SOURCE_SECONDS)] }], subtitles: [], duration: SOURCE_SECONDS, markers: [] },
	};
	const engine = new ExportEngine();
	await engine.initialize();
	const file = await createExportOutputFile("video/mp4", { disk: false });
	const run = engine.exportVideo(
		project,
		{
			audioSettings: { format: "aac", sampleRate: RATE, bitDepth: 16, bitrate: 192, channels: 2 },
			width: 320,
			height: 180,
			frameRate: 30,
			format: "mp4",
			codec: "h264",
			bitrate: 1000,
			copyJoin: "off",
		},
		file.writable,
	);
	let step = await run.next();
	while (!step.done) step = await run.next();
	if (!step.value.success) throw new Error(step.value.error?.message ?? "the export failed");
	return listen((await addMp4AudioEditList(await file.blob())).blob);
}

declare global {
	interface Window {
		__aacSound: { withoutAac: typeof withoutAac; cut: typeof cut; exported: typeof exported };
	}
}
window.__aacSound = { withoutAac, cut, exported };
