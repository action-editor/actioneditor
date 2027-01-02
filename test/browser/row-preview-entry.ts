/**
 * Browser bundle entry for a table row shown in the editor: the real store and the editor's own
 * `loadRowIntoEditor`, over footage made here.
 */
import { BufferTarget, CanvasSource, Output, WebMOutputFormat } from "mediabunny";
import { waitForEditorReady } from "../../lib/editor/automation";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "../../lib/editor/extensions";
import { readAiRecipes } from "../../packages/actioneditor-editor/editor/ai-scene-ext";
import { leaveRowPreview, loadRowIntoEditor, withoutRow } from "../../packages/actioneditor-editor/editor/generate/row-preview";
import { previewMergeRow } from "../../packages/actioneditor-editor/editor/merge-row-actions";
import { setOpenTemplateLineage } from "../../packages/actioneditor-editor/editor/open-template-lineage";
import { rippleDeleteClipsAllTracks } from "../../packages/actioneditor-editor/services/ripple-range";
import { useEngineStore } from "../../packages/actioneditor-editor/stores/engine-store";
import { useMergeDataStore } from "../../packages/actioneditor-editor/stores/merge-data-store";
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

const ids = { footage: "", title: "", mark: "", card: "", intro: "" };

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

function layout(project = useProjectStore.getState().project) {
	const engines = useEngineStore.getState();
	const footage = project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === ids.footage);
	const round = (n: number | undefined) => (n === undefined ? null : Math.round(n * 10) / 10);
	const of = (c: { startTime: number; duration: number } | undefined | null) => [round(c?.startTime), round(c?.duration)];
	return {
		footage: [...of(footage), round(footage?.inPoint)],
		title: of(engines.getTitleEngine()?.getTextClip(ids.title)),
		mark: of(engines.getGraphicsEngine()?.getShapeClip(ids.mark)),
		card: of(engines.getTitleEngine()?.getTextClip(ids.card)),
		seconds: round(project.timeline.duration),
	};
}

/** The clips on the video row: start, length, and where in which file each plays. */
const pieces = (project = useProjectStore.getState().project) =>
	project.timeline.tracks
		.filter((t) => t.type === "video")
		.flatMap((t) => t.clips)
		.map((c) => [
			...[c.startTime, c.duration, c.inPoint].map((n) => Math.round(n * 10) / 10),
			project.mediaLibrary.items.find((m) => m.id === c.mediaId)?.name,
		]);

/** How many shots each AI scene has. */
const shotsOf = (scenes: Record<string, { clipIds: string[] }> = {}) => Object.values(scenes).map((scene) => scene.clipIds.length);

/** Clips of the timeline are given another place, length or column. */
const setClips = (ids: readonly string[], to: { startTime?: number; duration?: number; outPoint?: number; mergeKey?: string }) =>
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (ids.includes(c.id) ? { ...c, ...to } : c)) })),
			},
		},
	}));

/** The clip on the video rows that plays at this second. */
const clipAt = (at: number) =>
	useProjectStore
		.getState()
		.project.timeline.tracks.flatMap((t) => (t.type === "video" ? t.clips : []))
		.find((c) => c.startTime < at && at < c.startTime + c.duration)?.id ?? "";

/** What `make` adds to the timeline, by its id. */
async function addedBy(make: () => Promise<unknown>): Promise<string[]> {
	const clipIds = () => useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id));
	const before = clipIds();
	await make();
	return clipIds().filter((id) => !before.includes(id));
}

/** As the pointer leaves the footage: `by` seconds cut off at its front, or the whole clip so much later. */
const dragFootage = (by: number, cut: boolean) =>
	useProjectStore.setState((state) => ({
		project: {
			...state.project,
			timeline: {
				...state.project.timeline,
				tracks: state.project.timeline.tracks.map((t) => ({
					...t,
					clips: t.clips.map((c) =>
						c.id === ids.footage ? { ...c, startTime: c.startTime + by, ...(cut ? { inPoint: c.inPoint + by, duration: c.duration - by } : {}) } : c,
					),
				})),
			},
		},
	}));

let coming: Promise<unknown> = Promise.resolve();

const api = {
	clipBytes,
	template,
	layout: () => layout(),
	/** As a save reads it while a row is shown, and one for this row's own template. */
	saved: (forRow?: string) => withoutRow((project) => layout(project), forRow),
	savedPieces: () => withoutRow((project) => pieces(project)),
	savedScenes: () =>
		withoutRow((project) => {
			const { merge } = (project as unknown as { _shotstack: { merge: Array<{ find: string; replace: string }> } })._shotstack;
			return shotsOf(parseExtensions(merge.find((m) => m.find === OPENREEL_EXT_MERGE_KEY)?.replace ?? "{}")?.aiScenes);
		}),
	row: async (url: string | null, more: Record<string, string> = {}) => {
		await loadRowIntoEditor(url ? { CLIP_SRC: url, ...more } : null, { rowId: "row-1" });
		return layout();
	},
	/** A row of AI shots, one after the other, where the template has its one clip. */
	shots: async (urls: string[], rowId = "row-1") => {
		await loadRowIntoEditor({ CLIP_SRC: urls[0] }, { rowId, hops: urls.map((url) => ({ url, durationSec: 5 })) });
		return layout();
	},
	/** The card comes after the footage by name, whatever its own time. */
	cardAfterFootage: () => useProjectStore.getState().updateClipTiming(ids.card, { length: "fixed", anchor: "after", afterClipId: ids.footage }),
	/** The clip on the video row that plays at this second is cut or moved, and the one that plays at the other is deleted. */
	workOn: async (at: number, to: { startTime?: number; duration?: number }, gone: number) => {
		setClips([clipAt(at)], to);
		await useProjectStore.getState().removeClip(clipAt(gone));
	},
	/** The template is the first row's own: it is saved as that row is shown on it. */
	ownTemplate: () => setOpenTemplateLineage({ templateId: useProjectStore.getState().project.id, kind: "fork", mergeRowId: "row-1" }),
	/** It is left, or opened again: nothing is known here of a row that was shown on it. */
	leave: () => leaveRowPreview(),
	scenes: () => shotsOf(readAiRecipes().aiScenes),
	/** A second clip for the table to fill, B_ROLL: 2 s over the footage from the 1st second on, whatever its file's length. */
	addBroll: async () => {
		const s = () => useProjectStore.getState();
		const over = await addedBy(async () => {
			await s().addTrack("video");
			const row = s().project.timeline.tracks.find((t) => t.type === "video" && t.clips.length === 0);
			await s().addClip(row?.id ?? "", s().project.mediaLibrary.items[0].id, 1);
		});
		setClips(over, { startTime: 1, duration: 2, outPoint: 2, mergeKey: "B_ROLL" });
	},
	/** Everything later, after a title that lasts until then. */
	addIntro(seconds: number) {
		const s = useProjectStore.getState();
		const text = s.project.timeline.tracks.find((t) => t.type === "text")?.id ?? "";
		const { title, mark, card } = layout();
		for (const [id, [start]] of [[ids.title, title], [ids.mark, mark], [ids.card, card]] as const) s.updateEngineClipTiming(id, { startTime: (start ?? 0) + seconds });
		dragFootage(seconds, false);
		ids.intro = s.createTextClip(text, 0, "Intro", seconds)?.id ?? "";
	},
	/** It is deleted, and everything after it closes up. */
	deleteIntro: async () => void (await rippleDeleteClipsAllTracks([ids.intro])),
	speed: (speed: number) => useProjectStore.getState().setClipSpeed(ids.footage, { speed }),
	/** The footage's place on the timeline and the seconds of its file it plays. */
	footage: () => {
		const clip = useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === ids.footage);
		return [clip?.startTime, clip?.duration, clip?.inPoint, clip?.outPoint].map((n) => Math.round((n ?? -1) * 10) / 10);
	},
	moveTitle: (start: number) => useProjectStore.getState().updateEngineClipTiming(ids.title, { startTime: start }),
	/** Three steps: the footage is as loud as that, the mark gets round corners, and the card larger letters. */
	touch(volume: number) {
		const s = useProjectStore.getState();
		s.setClipVolume(ids.footage, volume);
		s.updateShapeStyle(ids.mark, { cornerRadius: 30 });
		s.updateTextStyle(ids.card, { fontSize: 99 });
	},
	volume: () => useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === ids.footage)?.volume,
	undo: () => useProjectStore.getState().undo(),
	/** A row whose file, or whose AI shots, are still on their way, and the moment they are there. */
	rowComes(url: string) {
		coming = loadRowIntoEditor({ CLIP_SRC: url });
	},
	shotsCome(urls: string[]) {
		coming = api.shots(urls);
	},
	/** As the table's picker puts a row there, or takes it off, and the row it names. */
	pick(url: string | null) {
		const row = url === null ? null : { id: url, values: { CLIP_SRC: url } };
		const { data, setData } = useMergeDataStore.getState();
		if (row) setData({ rows: [...data.rows, row] });
		coming = Promise.all([coming, previewMergeRow(row)]);
	},
	picked: () => useMergeDataStore.getState().loadedRowId,
	/** The template's own file is at an address, and its length is read there. */
	ownFileAt: (url: string) =>
		useProjectStore.setState(({ project }) => ({
			project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: project.mediaLibrary.items.map((m, i) => (i === 0 ? { ...m, originalUrl: url } : m)) } },
		})),
	arrived: async () => void (await coming),
	dragFootage,
	pieces: () => pieces(),
	/** The card after the footage is given another place or length. */
	setCard: (times: { startTime?: number; duration?: number }) => useProjectStore.getState().updateEngineClipTiming(ids.card, times),
	/** So is the mark over its last second. */
	setMark: (times: { startTime?: number; duration?: number }) => useProjectStore.getState().updateEngineClipTiming(ids.mark, times),
	/** Another title, and where it is. */
	addTitle: (start: number) =>
		useProjectStore.getState().createTextClip(useProjectStore.getState().project.timeline.tracks.find((t) => t.type === "text")?.id ?? "", start, "Made since", 1)?.id ?? "",
	startOf: (id: string) => Math.round((useEngineStore.getState().getTitleEngine()?.getTextClip(id)?.startTime ?? -1) * 10) / 10,
	/** The clip on the video row that plays at this second is cut in two there. */
	splitFootage: async (at: number) => void (await useProjectStore.getState().splitClip(clipAt(at), at)),
	deleteFootage: async () => void (await useProjectStore.getState().removeClip(ids.footage)),
	/** A copy of it (or of the clip that plays at this second), over it, or beside it at this second. */
	copyFootage: async (to?: number, at?: number) => {
		const original = at === undefined ? ids.footage : clipAt(at);
		const row = useProjectStore.getState().project.timeline.tracks.find((t) => t.clips.some((c) => c.id === original));
		const [copy] = await addedBy(() => useProjectStore.getState().duplicateClip(original));
		if (to !== undefined) await useProjectStore.getState().moveClip(copy, to, row?.id);
	},
};

declare global {
	interface Window {
		__rowPreview: typeof api;
	}
}

window.__rowPreview = api;
