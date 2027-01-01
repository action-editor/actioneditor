/**
 * A picture the person's own GPU drew goes on the open edit's timeline when the call says `add: true`
 * (services/mcp-editor-ops/own-machine.ts), placed as editor_add_media places one. It only reached the
 * media library, whatever the call asked (2026-12-26). Run on the real project store, with stand-ins
 * for the studio Space and for the browser's reading of a file.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { HF_STUDIO_ORIGIN } from "../lib/compute/hf-studio";
import { setEditorSessionMode } from "../lib/editor/session";
import { WORKFLOW_MACHINE_ARG } from "../lib/fleet/workflow-stamp";
import { enrichToolResult } from "../lib/mcp/workflow";
import { runToolOnMachine } from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";

type Result = Record<string, unknown> & { kept: Array<{ mediaId?: string; url: string }> };

const real = { fetch: globalThis.fetch, importMedia: useProjectStore.getState().importMedia, project: useProjectStore.getState().project };
let drawn = 0;

/** The studio behind our server's route: every call draws one picture. */
const studio = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
	const url = String(input);
	if (url === "/api/compute/huggingface/studio") {
		const body = JSON.parse(String(init?.body)) as { op: string };
		return Response.json(body.op === "call" ? { answerUrl: `${HF_STUDIO_ORIGIN}/answer/${++drawn}` } : { ok: true });
	}
	if (url.includes("/answer/")) {
		const answer = { job: `job${drawn}`, done: true, files: [`${HF_STUDIO_ORIGIN}/gradio_api/file=/tmp/${drawn}/image.png`] };
		return new Response(`event: complete\ndata: ${JSON.stringify([answer])}\n\n`);
	}
	if (url.startsWith(`${HF_STUDIO_ORIGIN}/gradio_api/file=`)) return new Response(new Blob([url], { type: "image/png" }));
	return Response.json({});
};

/** What an import leaves: the item in the library, 1024 × 1024. Node decodes no picture. */
const importStill = async (file: File) => {
	const { project } = useProjectStore.getState();
	const item = {
		id: `still-${project.mediaLibrary.items.length + 1}`,
		name: file.name,
		type: "image",
		fileHandle: null,
		blob: file,
		metadata: { duration: 0, width: 1024, height: 1024, frameRate: 0, codec: "png", sampleRate: 0, channels: 0, fileSize: file.size },
		thumbnailUrl: null,
		waveformData: null,
	};
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, item] } } as never });
	return { success: true, actionId: item.id };
};

const draw = async (args: Record<string, unknown>): Promise<Result> =>
	(await runToolOnMachine({} as never, "editor_generate_image", {
		prompt: "a red cup",
		[WORKFLOW_MACHINE_ARG]: { instance: "wf-hfspace-test" },
		...args,
	}, () => {})) as Result;

const timeline = () => useProjectStore.getState().project.timeline;
const clips = () => timeline().tracks.flatMap((track) => track.clips.map((clip) => ({ ...clip, on: track.type })));

before(() => {
	setEditorSessionMode("guest");
	globalThis.fetch = studio as typeof fetch;
	useProjectStore.setState({ importMedia: importStill as never });
	// The player needs a browser's sound; nothing here plays.
	useEngineStore.setState({ initialized: true });
});
beforeEach(() => {
	const { project } = real;
	useProjectStore.setState({
		project: {
			...project,
			settings: { ...project.settings, width: 1000, height: 2000 },
			mediaLibrary: { ...project.mediaLibrary, items: [] },
			timeline: { ...project.timeline, duration: 0, tracks: [] },
		} as never,
	});
	useProjectStore.getState().actionHistory.clear();
});
after(() => {
	globalThis.fetch = real.fetch;
	useProjectStore.setState({ importMedia: real.importMedia, project: real.project });
	useEngineStore.setState({ initialized: false });
	setEditorSessionMode("account");
});

test("add: true puts the first picture on the timeline, where and as long as asked", async () => {
	const made = await draw({ add: true, count: 2, start: 3, duration: 4, x: 0.25, y: 0.75, scale: 0.5, opacity: 0.8 });
	assert.equal(made.kept.length, 2);
	assert.equal(useProjectStore.getState().project.mediaLibrary.items.length, 2, "both are in the library");
	const placed = clips();
	assert.equal(placed.length, 1);
	assert.deepEqual(
		[placed[0].on, placed[0].id, placed[0].mediaId, placed[0].startTime, placed[0].duration],
		["image", made.clipId, made.mediaId, 3, 4],
	);
	assert.equal(made.mediaId, made.kept[0].mediaId);
	assert.deepEqual([placed[0].transform.position, placed[0].transform.scale, placed[0].transform.opacity], [{ x: -250, y: 500 }, { x: 0.5, y: 0.5 }, 0.8]);
	assert.deepEqual([made.ok, made.added, made.start, made.duration, made.trackId, made.url], [true, true, 3, 4, timeline().tracks[0].id, made.kept[0].url]);
	// One undo takes it off the timeline.
	await useProjectStore.getState().undo();
	assert.deepEqual(clips(), []);
});

test("without add it is in the library only, and the call says how to place it", async () => {
	for (const args of [{}, { add: false }]) {
		const made = await draw(args);
		assert.deepEqual([made.added, "clipId" in made, clips().length], [false, false, 0]);
		assert.match(String(made.note), /editor_add_media/);
	}
});

test("a picture that cannot be placed is still made, and says why", async () => {
	await useProjectStore.getState().addTrack("image");
	const [row] = timeline().tracks;
	useProjectStore.setState((state) => ({ project: { ...state.project, timeline: { ...state.project.timeline, tracks: [{ ...row, locked: true }] } } }));
	const made = await draw({ add: true, trackId: row.id });
	assert.deepEqual([made.ok, made.added, clips().length], [true, false, 0]);
	assert.ok(made.url);
	assert.match(String(made.note), /could not be put on the timeline: .+ Put one on the timeline with editor_add_media/);
});

test("what is on the timeline already is looked at next, not added a second time", () => {
	const next = (tool: string, result: Record<string, unknown>) => enrichToolResult(tool, { ok: true, url: "https://x.test/a", ...result }).nextStep as { tool?: string; args: unknown };
	for (const tool of ["editor_generate_image", "editor_compose_image", "editor_animate_scene"]) {
		const placed = next(tool, { added: true, clipId: "c1", start: 20, duration: 5 });
		assert.deepEqual([placed.tool, placed.args], ["editor_render_preview", { time: 21 }], tool);
		assert.deepEqual(next(tool, { added: true, clipId: "c1", start: 2, duration: 0.5 }).args, { time: 2.25 });
		for (const added of [false, undefined]) assert.equal(next(tool, { added }).tool, "editor_add_media", tool);
	}
});
