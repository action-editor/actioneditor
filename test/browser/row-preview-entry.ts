/**
 * Browser bundle entry for a table row shown in the editor: the real store and the editor's own
 * `loadRowIntoEditor`, over footage made here.
 */
import { BufferTarget, CanvasSource, Output, WebMOutputFormat } from "mediabunny";
import { waitForEditorReady } from "../../lib/editor/automation";
import { loadRowIntoEditor } from "../../packages/actioneditor-editor/editor/generate/row-preview";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../../packages/actioneditor-editor/stores/project-store";

async function video(seconds: number): Promise<Blob> {
	const canvas = new OffscreenCanvas(320, 180);
	const g = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	const target = new BufferTarget();
	const output = new Output({ format: new WebMOutputFormat(), target });
	const source = new CanvasSource(canvas, { codec: "vp8", bitrate: 300_000 });
	output.addVideoTrack(source, { frameRate: 10 });
	await output.start();
	for (let i = 0; i < seconds * 10; i++) {
		g.fillStyle = `hsl(${i * 9} 80% 50%)`;
		g.fillRect(0, 0, 320, 180);
		await source.add(i / 10, 1 / 10);
	}
	await output.finalize();
	return new Blob([target.buffer as ArrayBuffer], { type: "video/webm" });
}

/** The bytes of a clip of that length, for the spec to serve. */
async function clipBytes(seconds: number): Promise<number[]> {
	return [...new Uint8Array(await (await video(seconds)).arrayBuffer())];
}

const ids = { footage: "", title: "", mark: "", card: "" };

/**
 * The template: 4 s of an 8 s clip from its 2nd second on, bound to CLIP_SRC and as long as its footage
 * (or always 4 s), a title over the first second, a mark over its last, and a card after it (or neither).
 */
async function template(length: "source" | "fixed" = "source", nothingAfter = false) {
	await waitForEditorReady();
	const s = () => useProjectStore.getState();
	s().createNewProject("Rows", { width: 1080, height: 1920, frameRate: 30 });
	const imported = await s().importMedia(new File([await video(8)], "own.webm", { type: "video/webm" }));
	if (!imported.success) throw new Error(imported.error?.message ?? "not imported");
	const media = s().project.mediaLibrary.items[0];
	await s().addTrack("video");
	const track = s().project.timeline.tracks[0];
	const added = await s().addClip(track.id, media.id, 0);
	if (!added.success) throw new Error(added.error?.message ?? "not added");
	ids.footage = s().project.timeline.tracks.flatMap((t) => t.clips)[0].id;
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((t) => ({
					...t,
					clips: t.clips.map((c) => (c.id === ids.footage ? { ...c, startTime: 0, inPoint: 2, outPoint: 6, duration: 4, mergeKey: "CLIP_SRC" } : c)),
				})),
			},
		},
	}));
	if (length === "source") s().updateClipTiming(ids.footage, { length: "source", anchor: "start" });
	await s().addTrack("text");
	await s().addTrack("graphics");
	const trackOf = (type: string) => s().project.timeline.tracks.find((t) => t.type === type)?.id ?? "";
	ids.title = s().createTextClip(trackOf("text"), 0, "Over the opening", 1)?.id ?? "";
	ids.mark = nothingAfter ? "" : (s().createShapeClip(trackOf("graphics"), 3, "rectangle", 1)?.id ?? "");
	ids.card = nothingAfter ? "" : (s().createTextClip(trackOf("text"), 4, "After it", 1)?.id ?? "");
	// As a template opened from its file has it: up to the last clip, texts and shapes too.
	useProjectStore.setState((state) => ({ project: { ...state.project, timeline: { ...state.project.timeline, duration: nothingAfter ? 4 : 5 } } }));
}

function layout() {
	const engines = useEngineStore.getState();
	const footage = useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === ids.footage);
	const round = (n: number | undefined) => (n === undefined ? null : Math.round(n * 10) / 10);
	const of = (c: { startTime: number; duration: number } | undefined | null) => [round(c?.startTime), round(c?.duration)];
	return {
		footage: [...of(footage), round(footage?.inPoint)],
		title: of(engines.getTitleEngine()?.getTextClip(ids.title)),
		mark: of(engines.getGraphicsEngine()?.getShapeClip(ids.mark)),
		card: of(engines.getTitleEngine()?.getTextClip(ids.card)),
		seconds: round(useProjectStore.getState().project.timeline.duration),
	};
}

const api = {
	clipBytes,
	template,
	layout,
	row: async (url: string | null) => {
		await loadRowIntoEditor(url ? { CLIP_SRC: url } : null);
		return layout();
	},
	speed: (speed: number) => useProjectStore.getState().setClipSpeed(ids.footage, { speed }),
	/** The footage's place on the timeline and the seconds of its file it plays. */
	footage: () => {
		const clip = useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === ids.footage);
		return [clip?.startTime, clip?.duration, clip?.inPoint, clip?.outPoint].map((n) => Math.round((n ?? -1) * 10) / 10);
	},
	moveTitle: (start: number) => useProjectStore.getState().updateEngineClipTiming(ids.title, { startTime: start }),
};

declare global {
	interface Window {
		__rowPreview: typeof api;
	}
}

window.__rowPreview = api;
