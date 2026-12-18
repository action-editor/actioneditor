/**
 * Browser bundle entry for the copy-join export test.
 *
 * Builds a project around one real H.264 file and exports it through
 * `ExportEngine.exportVideo` with `copyJoin` on, in a real Chromium: the
 * packet copy, the WebCodecs encoder for the drawn spans, and the timeline's
 * sound mix all run as they do in the editor.
 */
import { openExportChunkStore } from "../../packages/actioneditor-core/src/export/export-chunk-store";
import { ExportEngine } from "../../packages/actioneditor-core/src/export/export-engine";
import { createExportOutputFile } from "../../packages/actioneditor-core/src/export/export-output-file";
import { addMp4AudioEditList } from "../../packages/actioneditor-core/src/export/mp4-audio-edit-list";
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type { MediaItem, Project } from "../../packages/actioneditor-core/src/types/project";

export interface CopyJoinClipSpec {
	readonly startTime: number;
	readonly inPoint: number;
	readonly outPoint: number;
	/** Below 1 the clip has to be drawn; its sound is untouched. */
	readonly opacity?: number;
}

export interface CopyJoinRunSpec {
	readonly url: string;
	readonly width: number;
	readonly height: number;
	readonly sourceDuration: number;
	readonly clips: readonly CopyJoinClipSpec[];
	readonly copyJoin: "off" | "auto" | "source";
	/** A second sound on its own track, over part of the timeline. */
	readonly music?: { url: string; startTime: number; duration: number };
	/** Keep encoded chunks in the browser's own store between runs. */
	readonly saveChunks?: boolean;
	/** Give the file its audio edit list, as the editor does after an export. */
	readonly editList?: boolean;
}

export interface CopyJoinRunResult {
	readonly ok: boolean;
	readonly error?: string;
	readonly canEncodeAvc: boolean;
	readonly ms: number;
	readonly bytes: number;
	readonly base64: string;
	readonly copyJoin: {
		copiedSec: number;
		renderedSec: number;
		joins: number;
		reusedSec?: number;
		audio?: { copiedSec: number; mixedSec: number; reusedSec: number };
	} | null;
	/** What the plan said beforehand: drawn seconds already saved, sound seconds copied. */
	readonly planned: { savedRenderSeconds: number; audioCopySeconds: number } | null;
	readonly plan: string;
	readonly progressSteps: number;
	/** The export was written to a file on disk, not held in memory. */
	readonly onDisk?: boolean;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

async function run(spec: CopyJoinRunSpec): Promise<CopyJoinRunResult> {
	const blob = await (await fetch(spec.url)).blob();
	const item = {
		id: "source",
		name: "source.mp4",
		type: "video",
		fileHandle: null,
		blob,
		metadata: {
			duration: spec.sourceDuration,
			width: spec.width,
			height: spec.height,
			frameRate: 30,
			codec: "avc",
			sampleRate: 48000,
			channels: 2,
			fileSize: blob.size,
		},
		thumbnailUrl: null,
		waveformData: null,
	} as MediaItem;
	const track = createTrack("video", "Video");
	const clips = spec.clips.map((c) => {
		const made = createClip(item.id, track.id, c.startTime, c.outPoint - c.inPoint);
		return {
			...made,
			inPoint: c.inPoint,
			outPoint: c.outPoint,
			transform: c.opacity === undefined ? made.transform : { ...made.transform, opacity: c.opacity },
		};
	});
	const items = [item];
	const tracks = [{ ...track, clips }];
	if (spec.music) {
		const musicBlob = await (await fetch(spec.music.url)).blob();
		items.push({
			id: "music",
			name: "music.m4a",
			type: "audio",
			fileHandle: null,
			blob: musicBlob,
			metadata: { duration: spec.music.duration, sampleRate: 48000, channels: 2, fileSize: musicBlob.size },
			thumbnailUrl: null,
			waveformData: null,
		} as unknown as MediaItem);
		const musicTrack = createTrack("audio", "Music");
		tracks.push({
			...musicTrack,
			clips: [createClip("music", musicTrack.id, spec.music.startTime, spec.music.duration)],
		});
	}
	const duration = Math.max(...clips.map((c) => c.startTime + c.duration));
	const project: Project = {
		id: "copy-join",
		name: "Copy join",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width: spec.width, height: spec.height, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: { items },
		timeline: { tracks, subtitles: [], duration, markers: [] },
	};

	let canEncodeAvc = false;
	try {
		canEncodeAvc =
			(
				await VideoEncoder.isConfigSupported({
					codec: "avc1.64001f",
					width: spec.width,
					height: spec.height,
					avc: { format: "avc" },
				})
			).supported === true;
	} catch {}

	if (!canEncodeAvc) {
		// No H.264 in this build: the spec skips rather than time out decoding.
		return { ok: false, canEncodeAvc, ms: 0, bytes: 0, base64: "", copyJoin: null, planned: null, plan: "", progressSteps: 0 };
	}

	const engine = new ExportEngine();
	await engine.initialize();
	engine.setExportChunkStore(spec.saveChunks ? await openExportChunkStore() : null);
	const audioSettings = { format: "aac" as const, sampleRate: 48000 as const, bitDepth: 16 as const, bitrate: 192, channels: 2 as const };
	const settings = {
		audioSettings,
		width: spec.width,
		height: spec.height,
		frameRate: 30,
		format: "mp4" as const,
		codec: "h264" as const,
		bitrate: 4000,
		copyJoin: spec.copyJoin,
	};
	const planned = await engine.planVideoCopyJoin(project, settings);
	const plan = planned.ok
		? planned.spans.map((s) => `${s.kind}:${s.start.toFixed(2)}-${s.end.toFixed(2)}`).join(" ")
		: `refused: ${planned.reason}`;

	// The same file the app writes into: on disk where the browser allows it.
	const sink = await createExportOutputFile("video/mp4");
	const started = performance.now();
	const generator = engine.exportVideo(project, settings, sink.writable);
	let steps = 0;
	let next = await generator.next();
	while (!next.done) {
		steps++;
		next = await generator.next();
	}
	const result = next.value;
	const ms = performance.now() - started;
	let bytes = new Uint8Array(0);
	if (result.success) {
		let file = await sink.blob();
		if (spec.editList) file = (await addMp4AudioEditList(file)).blob;
		bytes = new Uint8Array(await file.arrayBuffer());
	}
	await sink.discard();
	return {
		onDisk: sink.onDisk,
		ok: result.success,
		error: result.error?.message,
		canEncodeAvc,
		ms,
		bytes: bytes.byteLength,
		base64: toBase64(bytes),
		copyJoin: result.output?.copyJoin ?? null,
		planned: planned.ok
			? { savedRenderSeconds: planned.savedRenderSeconds ?? 0, audioCopySeconds: planned.audioCopySeconds ?? 0 }
			: null,
		plan,
		progressSteps: steps,
	};
}

declare global {
	interface Window {
		__copyJoinTest: { run: typeof run };
	}
}

window.__copyJoinTest = { run };
