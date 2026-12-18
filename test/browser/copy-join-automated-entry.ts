/**
 * Browser bundle entry for the automated fast export.
 *
 * copy-join-entry.ts drives the engine directly. This goes in where the render
 * tools do: the project in the store, `exportWithFallback` with `copyJoin`
 * (what `fastExport` on editor_export_video and template_render_video becomes),
 * and `renderedVideoFields` for what the tool reports back.
 */
import { createClip } from "../../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../../packages/actioneditor-core/src/timeline/track-manager";
import type { MediaItem, Project } from "../../packages/actioneditor-core/src/types/project";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";
import { exportWithFallback, resetRun } from "../../lib/render/export-strategy";
import { renderedVideoFields, type RenderedVideoFields } from "../../lib/render/video-fields";

export interface AutomatedRunSpec {
	readonly url: string;
	readonly sourceWidth: number;
	readonly sourceHeight: number;
	readonly sourceDuration: number;
	readonly clips: readonly { startTime: number; inPoint: number; outPoint: number }[];
	/** The size the tool was asked for. */
	readonly width: number;
	readonly height: number;
	readonly copyJoin: "auto" | "source";
}

export interface AutomatedRunResult {
	readonly canEncodeAvc: boolean;
	readonly error?: string;
	readonly fields: RenderedVideoFields | null;
	readonly codec: string | null;
	readonly base64: string;
}

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

async function run(spec: AutomatedRunSpec): Promise<AutomatedRunResult> {
	let canEncodeAvc = false;
	try {
		canEncodeAvc =
			(
				await VideoEncoder.isConfigSupported({
					codec: "avc1.64001f",
					width: spec.sourceWidth,
					height: spec.sourceHeight,
					avc: { format: "avc" },
				})
			).supported === true;
	} catch {}
	if (!canEncodeAvc) return { canEncodeAvc, fields: null, codec: null, base64: "" };

	const blob = await (await fetch(spec.url)).blob();
	const item = {
		id: "source",
		name: "source.mp4",
		type: "video",
		fileHandle: null,
		blob,
		metadata: {
			duration: spec.sourceDuration,
			width: spec.sourceWidth,
			height: spec.sourceHeight,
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
	const clips = spec.clips.map((c) => ({
		...createClip(item.id, track.id, c.startTime, c.outPoint - c.inPoint),
		inPoint: c.inPoint,
		outPoint: c.outPoint,
	}));
	const duration = Math.max(...clips.map((c) => c.startTime + c.duration));
	const project: Project = {
		id: "copy-join-automated",
		name: "Copy join automated",
		createdAt: Date.now(),
		modifiedAt: Date.now(),
		settings: { width: spec.sourceWidth, height: spec.sourceHeight, frameRate: 30, sampleRate: 48000, channels: 2 },
		mediaLibrary: { items: [item] },
		timeline: { tracks: [{ ...track, clips }], subtitles: [], duration, markers: [] },
	};
	useProjectStore.setState({ project });

	try {
		resetRun();
		const exported = await exportWithFallback(spec.width, spec.height, { format: "mp4", codec: "h264", copyJoin: spec.copyJoin });
		return {
			canEncodeAvc,
			fields: renderedVideoFields(exported),
			codec: exported.output?.codec ?? null,
			base64: toBase64(new Uint8Array(await exported.blob.arrayBuffer())),
		};
	} catch (error) {
		return {
			canEncodeAvc,
			error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error),
			fields: null,
			codec: null,
			base64: "",
		};
	}
}

declare global {
	interface Window {
		__copyJoinAutomatedTest: { run: typeof run };
	}
}

window.__copyJoinAutomatedTest = { run };
