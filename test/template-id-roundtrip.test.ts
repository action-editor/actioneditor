/**
 * Clip and track ids through save and load.
 *
 * A saved template's tracks are `{ clips }`, and a clip was written with its id
 * only when it carried a marker (keyframes, effects, a transition, non-default
 * timing, a merge binding). So after any reopen or idle wake every track had a
 * new id and so did every plain clip. Two things broke:
 *
 *   - an agent's cached ids were stale ("clips without keyframes got new ids
 *     while keyframed clips kept theirs");
 *   - `__OPENREEL_EXT__` keeps per-clip data by clip id (a crop, rounded
 *     corners, a 3D tilt, a mask, text stroke/shadow/letter spacing, text and
 *     SVG animations). After a reload that id named no clip, the data was not
 *     applied, and the next save pruned it: a styled title or a cropped clip
 *     lost its styling the first time the template was reopened.
 *
 * A track's name and its muted, hidden and locked switches were not saved at
 * all, and reset on every load.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { combineTemplatesForRow, type ShotstackEdit as GenEdit } from "../lib/bulk-generate/combine";
import { applyForkFallbacks } from "../lib/bulk-generate/fork-row";
import { expandBoundVideoToHops } from "../lib/bulk-generate/merge-ai-place";
import { normalizeMergeData } from "../lib/bulk-generate/merge-data";
import { placeFootageSpans, runMergeGenerate } from "../lib/bulk-generate/run-merge";
import type { PlannerSlide } from "../lib/bulk-generate/types";
import { createEditCopies } from "../lib/clip/copies";
import { withClipMergeKey } from "../lib/clip/merge";
import { CLIP_STATE_META_KEY } from "../lib/clip/state-sideband";
import { resolveEditTiming, withClipTiming } from "../lib/clip/timing";
import {
	buildExtensionsFromEngines,
	writeExtensionsToProject,
} from "../lib/editor/ext-sync";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "../lib/editor/extensions";
import { reconstructTemplateGraphics } from "../lib/editor/reconstruct-template-graphics";
import { normalizeEditForRender } from "../integrations/shotstack/normalize";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { compileScenes } from "../lib/template/components/recipes";
import {
	openReelToShotstack,
	type ShotstackEdit,
	shotstackToOpenReel,
} from "../lib/template/converter";
import { readTrackMeta, TRACK_META_KEY } from "../lib/editor/sideband/track-meta";

type Project = ReturnType<typeof shotstackToOpenReel>;
type Json = Record<string, unknown>;

// The importer logs every clip it reads.
const realLog = console.log;
function quiet<T>(fn: () => T): T {
	console.log = () => {};
	try {
		return fn();
	} finally {
		console.log = realLog;
	}
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>';

/** An old-style template: no ids, no track markers, one of every clip kind. */
function plainEdit(): ShotstackEdit {
	return {
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "title", text: "Plain title" }, start: 0, length: 3 },
						{ asset: { type: "title", text: "{{ HEADLINE }}" }, start: 3, length: 3 },
					],
				},
				{ clips: [{ asset: { type: "svg", src: SVG }, start: 0, length: 4 }] },
				{
					clips: [
						{
							asset: { type: "shape", shape: "rectangle", rectangle: { width: 200, height: 100 }, fill: { color: "#ff0000" } },
							start: 0,
							length: 4,
						},
					],
				},
				{ clips: [{ asset: { type: "html", html: "<p>Hi</p>", css: "p{color:red}", width: 400, height: 200 }, start: 0, length: 4 }] },
				{ clips: [{ asset: { type: "image", src: "https://example.com/c.png" }, start: 0, length: 10 }] },
				{
					clips: [
						{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 },
						{ asset: { type: "video", src: "https://example.com/b.mp4" }, start: 5, length: 5 },
					],
				},
				{ clips: [{ asset: { type: "audio", src: "https://example.com/m.mp3" }, start: 0, length: 10 }] },
				{
					clips: [
						{
							asset: { type: "image", src: "https://example.com/bg.png" },
							start: 0,
							length: 10,
							openreelBackground: { presetId: "paper" },
						},
					],
				},
			],
		},
		merge: [{ find: "HEADLINE", replace: "Bound title" }],
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	} as unknown as ShotstackEdit;
}

const load = (edit: ShotstackEdit): Project => quiet(() => shotstackToOpenReel(edit));
/** Save, push through JSON (what Postgres JSONB does). */
const save = (project: Project): ShotstackEdit =>
	JSON.parse(JSON.stringify(quiet(() => openReelToShotstack(project)))) as ShotstackEdit;

/** Every clip of a saved edit (the editor's type, or generate's). */
const savedClips = (edit: { timeline?: { tracks?: ReadonlyArray<{ clips?: unknown }> } }): Json[] =>
	(edit.timeline?.tracks ?? []).flatMap((t) => (t.clips ?? []) as Json[]);

function sideband(project: Project): Record<string, Record<string, Json>> {
	const st = (project as unknown as { _shotstack: Record<string, Record<string, Json>> })._shotstack;
	return {
		text: st.textClipData ?? {},
		svg: st.svgClipData ?? {},
		shape: st.shapeClipData ?? {},
		html: st.htmlClipData ?? {},
	};
}

/** Every clip id in the project, by kind, and every track id by type. */
function ids(project: Project) {
	const side = sideband(project);
	const htmlIds = new Set(Object.keys(side.html));
	return {
		media: project.timeline.tracks
			.flatMap((t) => t.clips.map((c) => `${t.type}:${c.id}`))
			.filter((entry) => !htmlIds.has(entry.split(":")[1]))
			.sort(),
		text: Object.keys(side.text).sort(),
		svg: Object.keys(side.svg).sort(),
		shape: Object.keys(side.shape).sort(),
		html: Object.keys(side.html).sort(),
		tracks: project.timeline.tracks.map((t) => `${t.type}:${t.id}`).sort(),
	};
}

test("every clip kind and every track keeps its id over two save/load cycles", () => {
	const p0 = load(plainEdit());
	const before = ids(p0);
	// The fixture really does hold one of everything.
	assert.equal(before.text.length, 2);
	assert.equal(before.svg.length, 1);
	assert.equal(before.shape.length, 1);
	assert.equal(before.html.length, 1);
	assert.equal(before.media.filter((m) => m.startsWith("video:")).length, 2);
	for (const type of ["image", "audio", "background", "text", "graphics"]) {
		assert.ok(before.tracks.some((t) => t.startsWith(`${type}:`)), `a ${type} track`);
	}

	const p1 = load(save(p0));
	assert.deepEqual(ids(p1), before, "first reload");
	const p2 = load(save(p1));
	assert.deepEqual(ids(p2), before, "second reload");
});

test("every saved clip carries its id and its track; a plain clip still has no state marker", () => {
	const p0 = load(plainEdit());
	const saved = save(p0);
	const all = new Set([
		...p0.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id)),
		...Object.values(sideband(p0)).flatMap((bucket) => Object.keys(bucket)),
	]);
	const trackIds = new Set(p0.timeline.tracks.map((t) => t.id));
	for (const clip of savedClips(saved)) {
		assert.ok(typeof clip.id === "string" && all.has(clip.id), `clip id ${String(clip.id)}`);
		assert.ok(trackIds.has(readTrackMeta(clip)?.id ?? ""), "track marker names a track");
		assert.equal(CLIP_STATE_META_KEY in clip, false);
	}
	// Clips of one saved track all name the same editor track.
	for (const track of saved.timeline.tracks) {
		const named = new Set((track.clips as unknown as Json[]).map((c) => readTrackMeta(c)?.id));
		assert.equal(named.size, 1);
	}
});

test("a text clip made in the editor (nothing to preserve) is saved with its id", () => {
	const p0 = load(plainEdit());
	const text = sideband(p0).text;
	const [existingId, existing] = Object.entries(text)[0];
	// What the editor writes for a title typed in the session: no original clip.
	text["made-in-editor"] = { ...existing, text: "New title", startTime: 6, originalClip: {} };
	const p1 = load(save(p0));
	const after = sideband(p1).text;
	assert.ok(after["made-in-editor"], "the new title keeps its id");
	assert.equal(after["made-in-editor"].text, "New title");
	assert.ok(after[existingId]);
	assert.equal(after["made-in-editor"].trackId, existing.trackId, "and stays on its track");
});

test("duplicate clip ids load as unique ids, and the first keeps its id", () => {
	const saved = save(load(plainEdit()));
	const video = saved.timeline.tracks.find((t) =>
		(t.clips as unknown as Json[]).every((c) => (c.asset as Json).type === "video"),
	);
	assert.ok(video);
	const clips = video.clips as unknown as Json[];
	const firstId = clips[0].id as string;
	clips[1].id = firstId;

	const p = load(saved);
	const track = p.timeline.tracks.find((t) => t.type === "video");
	assert.ok(track);
	assert.equal(track.clips.length, 2);
	assert.equal(track.clips[0].id, firstId);
	assert.notEqual(track.clips[1].id, firstId);
	const raw = (p as unknown as { _shotstack: { rawClipData: Json } })._shotstack.rawClipData;
	assert.ok(raw[track.clips[0].id] && raw[track.clips[1].id], "each has its own side-band entry");

	// And the next save writes the two ids it now has, not the duplicate.
	const again = save(p);
	const written = savedClips(again).map((c) => c.id);
	assert.equal(new Set(written).size, written.length);
});

test("duplicate track markers load as separate tracks, and the first keeps the id", () => {
	const saved = save(load(plainEdit()));
	const [a, b] = saved.timeline.tracks.filter((t) =>
		(t.clips as unknown as Json[]).every((c) => ["image", "video"].includes(String((c.asset as Json).type)) && !c.openreelBackground),
	);
	assert.ok(a && b);
	// The way a deck generated before lib/clip/copies.ts repeated a slide
	// (combine.ts cloneTrack): the same track, clips and marker, twice.
	const marker: Json = { ...((a.clips as unknown as Json[])[0][TRACK_META_KEY] as Json), name: "B-roll", muted: true };
	for (const clip of [...a.clips, ...b.clips] as unknown as Json[]) clip[TRACK_META_KEY] = { ...marker };

	const p = load(saved);
	const trackIds = p.timeline.tracks.map((t) => t.id);
	assert.equal(new Set(trackIds).size, trackIds.length, "no two tracks share an id");
	assert.equal(trackIds.filter((id) => id === marker.id).length, 1);
	const copies = p.timeline.tracks.filter((t) => t.name === "B-roll");
	assert.equal(copies.length, 2, "the copy keeps the saved name");
	assert.ok(copies.every((t) => t.muted === true), "and its switches: a muted slide stays muted in every repeat");
	assert.equal(copies[0].id, marker.id, "the first copy keeps the id");
});

test("a template saved before ids were written loads, and its first save writes them", () => {
	const old = plainEdit();
	for (const clip of savedClips(old)) {
		assert.equal("id" in clip, false);
		assert.equal(TRACK_META_KEY in clip, false);
	}
	const p0 = load(old);
	// Default names, default switches.
	assert.ok(p0.timeline.tracks.every((t) => !t.muted && !t.hidden && !t.locked));
	const saved = save(p0);
	assert.ok(savedClips(saved).every((c) => typeof c.id === "string" && readTrackMeta(c)));
	assert.deepEqual(ids(load(saved)), ids(p0));
});

test("a clip moved to another track is saved on that track", () => {
	const edit = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "video", src: "https://example.com/top.mp4" }, start: 0, length: 5 }] },
				{
					clips: [
						{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 },
						{ asset: { type: "video", src: "https://example.com/b.mp4" }, start: 5, length: 5 },
					],
				},
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	} as unknown as ShotstackEdit;
	// One load and save first, so the clip's preserved original names the old track.
	const p1 = load(save(load(edit)));
	const [to, from] = p1.timeline.tracks;
	const moved = from.clips.pop();
	assert.ok(moved);
	moved.trackId = to.id;
	moved.startTime = 20;
	to.clips.push(moved);

	const saved = save(p1);
	const written = savedClips(saved).find((c) => c.id === moved.id);
	assert.equal(readTrackMeta(written ?? {})?.id, to.id, "the marker follows the clip");
	const p2 = load(saved);
	const home = p2.timeline.tracks.find((t) => t.clips.some((c) => c.id === moved.id));
	assert.equal(home?.id, to.id);
	assert.deepEqual(p2.timeline.tracks.map((t) => t.id), [to.id, from.id]);
});

test("a track's name and its muted, hidden and locked switches survive", () => {
	const p0 = load(plainEdit());
	const set = new Map<string, { name: string; muted: boolean; hidden: boolean; locked: boolean }>();
	p0.timeline.tracks.forEach((t, i) => {
		t.name = `My ${t.type} ${i}`;
		t.muted = i % 2 === 0;
		t.hidden = i % 3 === 0;
		t.locked = i % 2 === 1;
		set.set(t.id, { name: t.name, muted: t.muted, hidden: t.hidden, locked: t.locked });
	});
	const saved = save(p0);
	// Switches that are off are not written.
	for (const clip of savedClips(saved)) {
		const meta = clip[TRACK_META_KEY] as Json;
		for (const flag of ["muted", "hidden", "locked"]) {
			assert.ok(!(flag in meta) || meta[flag] === true);
		}
	}
	const p1 = load(saved);
	assert.equal(p1.timeline.tracks.length, p0.timeline.tracks.length);
	for (const t of p1.timeline.tracks) {
		assert.deepEqual(
			{ name: t.name, muted: t.muted, hidden: t.hidden, locked: t.locked },
			set.get(t.id),
			`${t.type} track`,
		);
	}
});

/** The editor's own store, loaded the way the editor and an agent's reopen load a template. */
async function intoStore(project: unknown): Promise<Project> {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const real = { log: console.log, warn: console.warn, error: console.error };
	// No canvas or IndexedDB here: the store says so and carries on.
	console.log = console.warn = console.error = () => {};
	try {
		useProjectStore.getState().loadProject(project as never);
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		Object.assign(console, real);
	}
	return useProjectStore.getState().project as unknown as Project;
}

test('a text track the user named "Captions" stays a text track under that name', async () => {
	// loadProject turns a text track named "Captions" into a captions track:
	// subtitles sat on one before captions had a track type. A captions track
	// draws and saves no titles, so the user's titles were dropped on the next
	// save; the track that carries a saved marker is now left alone.
	const p0 = load(plainEdit());
	const text = p0.timeline.tracks.find((t) => t.type === "text");
	assert.ok(text);
	text.name = "Captions";
	const p1 = await intoStore(load(save(p0)));
	const back = p1.timeline.tracks.find((t) => t.id === text.id);
	assert.equal(back?.type, "text");
	assert.equal(back?.name, "Captions");
	const again = savedClips(save(p1));
	const titles = again.map((c) => (c.asset as Json).text);
	assert.ok(titles.includes("Plain title"), "the titles on it are saved again");
	assert.ok(titles.includes("{{ HEADLINE }}"));
	const title = again.find((c) => (c.asset as Json).text === "Plain title");
	assert.equal(readTrackMeta(title ?? {})?.name, "Captions", "under its name");

	// A project from before captions had a track type: no marker, so it still moves over.
	const old = {
		...p1,
		timeline: {
			...p1.timeline,
			tracks: p1.timeline.tracks.map((t) => {
				if (t.id !== text.id) return t;
				const { fromSavedMarker: _saved, ...rest } = t;
				return rest;
			}),
		},
	};
	const p2 = await intoStore(old);
	assert.equal(p2.timeline.tracks.find((t) => t.id === text.id)?.type, "captions");
});

test("a crop on a plain video clip survives save and load", () => {
	const p0 = load(plainEdit());
	const clip = p0.timeline.tracks.find((t) => t.type === "video")?.clips[0];
	assert.ok(clip);
	(clip.transform as unknown as Json).crop = { x: 0.1, y: 0, width: 0.8, height: 1 };
	writeExtensionsToProject(p0 as never, buildExtensionsFromEngines({ project: p0 as never }));

	const saved = save(p0);
	const raw = (saved.merge ?? []).find((m) => m.find === OPENREEL_EXT_MERGE_KEY)?.replace ?? "";
	const ext = parseExtensions(String(raw));
	assert.deepEqual(ext?.clips?.[clip.id]?.crop, { x: 0.1, y: 0, width: 0.8, height: 1 });

	const p1 = load(saved);
	const loaded = p1.timeline.tracks.flatMap((t) => t.clips.map((c) => c.id));
	assert.ok(loaded.includes(clip.id), "the crop's key still names a clip after the reload");
});

test("an agent's reopen puts the crop back on the clip, and its next save keeps it", async () => {
	// editor_open, an idle wake and switching template in a tab all load through
	// loadTemplateIntoStore: the converter, then reconstructTemplateGraphics. An
	// agent's save rebuilds the blob from the clips (syncExtensionsIntoProject),
	// so a crop that was not put back on its clip was gone after that save.
	const crop = { x: 0.1, y: 0, width: 0.8, height: 1 };
	const p0 = load(plainEdit());
	const clip = p0.timeline.tracks.find((t) => t.type === "video")?.clips[0];
	assert.ok(clip);
	(clip.transform as unknown as Json).crop = crop;
	(clip.transform as unknown as Json).borderRadius = 24;
	writeExtensionsToProject(p0 as never, buildExtensionsFromEngines({ project: p0 as never }));

	const p1 = (await reconstructTemplateGraphics(load(save(p0)) as never)) as unknown as Project;
	const back = p1.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id);
	assert.ok(back);
	assert.deepEqual((back.transform as unknown as Json).crop, crop);
	assert.equal((back.transform as unknown as Json).borderRadius, 24);
	const other = p1.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id !== clip.id);
	assert.equal((other?.transform as unknown as Json | undefined)?.crop, undefined, "no other clip is cropped");

	// With other extension data in the project (an empty blob is not written).
	const titleEngine = {
		getAllTextClips: () => [{ id: "a-title", style: { letterSpacing: 2 }, transform: {} }],
	};
	writeExtensionsToProject(
		p1 as never,
		buildExtensionsFromEngines({ project: p1 as never, titleEngine: titleEngine as never }),
	);
	const raw = (save(p1).merge ?? []).find((m) => m.find === OPENREEL_EXT_MERGE_KEY)?.replace ?? "";
	assert.deepEqual(parseExtensions(String(raw))?.clips?.[clip.id]?.crop, crop);
});

test("a ShotStack render gets none of the editor's clip keys; the saved edit keeps them", () => {
	const saved = save(load(plainEdit()));
	const body = normalizeEditForRender(saved as unknown as Json) as unknown as ShotstackEdit;
	const sent = savedClips(body);
	const kept = savedClips(saved);
	assert.equal(sent.length, kept.length);
	sent.forEach((clip, i) => {
		const editorKeys = Object.keys(clip).filter((k) => k === "id" || k.startsWith("openreel"));
		assert.deepEqual(editorKeys, []);
		// The rest of the clip goes as saved.
		const { asset: _sentAsset, ...sentRest } = clip;
		const { asset: _keptAsset, ...keptRest } = kept[i];
		const expected = Object.fromEntries(
			Object.entries(keptRest).filter(([k]) => k !== "id" && !k.startsWith("openreel")),
		);
		assert.deepEqual(sentRest, expected);
		assert.equal((clip.asset as Json).type, (kept[i].asset as Json).type);
	});
	assert.ok(kept.every((c) => typeof c.id === "string" && TRACK_META_KEY in c), "the caller's edit is not changed");
});

test("generate measures only the source-length clip of a template saved with ids", async () => {
	// Every saved clip has an id now, and generate measured every clip that had
	// one: each image, sound and video was probed in turn for a length nothing read.
	const authored = {
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "image", src: "https://cdn.test/intro.png" }, start: 0, length: 5 },
						withClipMergeKey(
							withClipTiming(
								{ asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 5, length: 4 },
								{ length: "source", anchor: "start" },
								"footage",
							),
							"CLIP_SRC",
							"footage",
						),
					],
				},
				{ clips: [{ asset: { type: "audio", src: "https://cdn.test/music.mp3" }, start: 0, length: 9 }] },
				{ clips: [{ asset: { type: "video", src: "https://cdn.test/broll.mp4" }, start: 0, length: 3 }] },
			],
		},
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.test/fallback.mp4" }],
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	} as unknown as ShotstackEdit;
	const template = save(load(authored));
	assert.ok(savedClips(template).every((c) => typeof c.id === "string"));

	const created: Json[] = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async (_input: string, init?: RequestInit) => {
		if (init?.method !== "POST") {
			return { ok: true, status: 200, json: async () => ({ edit: JSON.parse(JSON.stringify(template)) }) } as never;
		}
		created.push(JSON.parse(String(init.body)).edit);
		return { ok: true, status: 200, json: async () => ({ id: `out${created.length}` }) } as never;
	}) as typeof fetch;
	const probed: string[] = [];
	try {
		const result = await runMergeGenerate({
			context: { templatesApiBase: "/api/t", templatesApiQuery: "e=1" },
			templatesByRatio: { "9:16": "t" },
			ratios: [{ id: "9:16", width: 1080, height: 1920 }],
			mergeData: normalizeMergeData({ rows: [{ id: "a", values: { CLIP_SRC: "https://cdn.test/row.mp4" } }] }),
			baseName: "Camp",
			measureDuration: async (url) => {
				probed.push(url);
				return 30;
			},
		});
		assert.deepEqual(result.errors, []);
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.deepEqual([...new Set(probed)], ["https://cdn.test/row.mp4"]);
	// And the footage still took the row's length.
	const footage = savedClips(created[0] as unknown as ShotstackEdit).find(
		(c) => (c.asset as Json).src === "{{ CLIP_SRC }}",
	);
	assert.equal(footage?.length, 30);
});

test("a title's letter spacing, stroke and animation come back after a reload", async () => {
	const p0 = load(plainEdit());
	const [titleId] = Object.entries(sideband(p0).text).find(([, d]) => d.text === "Plain title") ?? [];
	assert.ok(titleId);
	// The title engine's view of the clip after editor_set_text / editor_animate_text.
	const titleEngine = {
		getAllTextClips: () => [
			{
				id: titleId,
				style: { letterSpacing: 6, strokeColor: "#000000", strokeWidth: 3 },
				transform: {},
				animation: { preset: "typewriter", inDuration: 0.8, outDuration: 0.4, params: {} },
			},
		],
	};
	writeExtensionsToProject(
		p0 as never,
		buildExtensionsFromEngines({ project: p0 as never, titleEngine: titleEngine as never }),
	);

	const p1 = await reconstructTemplateGraphics(load(save(p0)) as never);
	type RebuiltTitle = { id: string; style: Json; animation?: { preset?: string; inDuration?: number } };
	const textClips = (p1 as unknown as { textClips?: RebuiltTitle[] }).textClips ?? [];
	const title = textClips.find((c) => c.id === titleId);
	assert.ok(title, "the title is rebuilt under the id its styling is kept by");
	assert.equal(title.style.letterSpacing, 6);
	assert.equal(title.style.strokeWidth, 3);
	assert.equal(title.animation?.preset, "typewriter");
	assert.equal(title.animation?.inDuration, 0.8);
});

// ── Copies inside one edit (lib/clip/copies.ts) ──────────────────────────────
//
// The importer gives a second clip under one id a new id, but only when the
// edit is opened. Before that, everything keyed by id saw one clip: the timing
// pass gave the copies one start, and a crop or a text animation reached the
// first copy only.

const CROP = { x: 0.1, y: 0, width: 0.8, height: 1 };

const extOf = (edit: { merge?: unknown }) =>
	parseExtensions(
		String(
			((edit.merge ?? []) as Array<{ find?: string; replace?: string }>).find((m) =>
				String(m.find).includes(OPENREEL_EXT_MERGE_KEY),
			)?.replace ?? "",
		),
	);

/** A slide: an animated title over a cropped, masked video in a frame, then a second video crossfading from it. */
function slideTemplate(): GenEdit {
	const ext = {
		v: 1,
		clips: { v1: { crop: CROP } },
		textAnimations: { t1: { preset: "typewriter", inDuration: 0.8, outDuration: 0.4, params: {} } },
		masks: [
			{
				id: "m1",
				clipId: "v1",
				type: "shape",
				path: { points: [], closed: true },
				feathering: 0,
				inverted: false,
				expansion: 0,
				opacity: 1,
			},
		],
		motion: { clips: { v1: { spec: "custom", frameClipId: "frame1", maskIds: ["m1"] } } },
	};
	const broll = { id: "trk-broll", name: "B-roll", muted: true };
	return {
		timeline: {
			tracks: [
				{
					clips: [
						{ id: "t1", asset: { type: "title", text: "Hello" }, start: 0, length: 4, [TRACK_META_KEY]: { id: "trk-titles" } },
					],
				},
				{
					clips: [
						{
							id: "frame1",
							asset: { type: "image", src: "https://cdn.test/frame.png" },
							start: 0,
							length: 2,
							[TRACK_META_KEY]: { id: "trk-frame" },
						},
					],
				},
				{
					clips: [
						{ id: "v1", asset: { type: "video", src: "https://cdn.test/v1.mp4" }, start: 0, length: 2, [TRACK_META_KEY]: broll },
						{
							id: "v2",
							asset: { type: "video", src: "https://cdn.test/v2.mp4" },
							start: 2,
							length: 2,
							[TRACK_META_KEY]: broll,
							[CLIP_STATE_META_KEY]: { transitionFrom: { clipId: "v1", type: "crossfade", duration: 0.5, params: {} } },
						},
					],
				},
			],
		},
		merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify(ext) }],
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	} as unknown as GenEdit;
}

function repeatedSlide(times: number): PlannerSlide {
	return {
		id: "s1",
		templateId: "slide",
		title: "Slide",
		track: 0,
		repeats: true,
		minRepeats: 1,
		maxRepeats: times,
		mergeFields: "",
		timingMode: "absolute",
		startTime: 0,
		minDuration: 0,
		maxDuration: 0,
		placement: "sequence",
	};
}

test("a slide repeated in a generated deck gets ids, track ids and extension data of its own", async () => {
	const template = slideTemplate();
	const untouched = JSON.stringify(template);
	const combined = combineTemplatesForRow([repeatedSlide(3)], new Map([["slide", template]]), {});
	assert.equal(JSON.stringify(template), untouched, "the template is not changed");

	const clips = savedClips(combined);
	const clipIds = clips.map((c) => c.id as string);
	assert.equal(new Set(clipIds).size, clipIds.length, "no two clips share an id");
	assert.deepEqual(
		clipIds.filter((id) => id.startsWith("v1")),
		["v1", "v1-2", "v1-3"],
		"the first repeat keeps its ids",
	);
	// The two clips of one saved track share one new track id in each repeat, and keep its name and switches.
	const broll = (combined.timeline?.tracks ?? [])
		.map((t) => (t.clips as unknown as Json[]).map((c) => readTrackMeta(c)))
		.filter((metas) => metas.some((m) => m?.name === "B-roll"));
	assert.deepEqual(
		broll.map((metas) => metas.map((m) => m?.id)),
		[
			["trk-broll", "trk-broll"],
			["trk-broll-2", "trk-broll-2"],
			["trk-broll-3", "trk-broll-3"],
		],
	);
	assert.ok(broll.flat().every((m) => m?.muted === true));
	const v2Copy = clips.find((c) => c.id === "v2-2");
	assert.equal(
		((v2Copy?.[CLIP_STATE_META_KEY] as Json).transitionFrom as Json).clipId,
		"v1-2",
		"a repeat crossfades from its own clip",
	);

	const ext = extOf(combined);
	for (const id of ["v1", "v1-2", "v1-3"]) assert.deepEqual(ext?.clips?.[id]?.crop, CROP, `${id} keeps the crop`);
	for (const id of ["t1", "t1-2", "t1-3"]) assert.equal(ext?.textAnimations?.[id]?.preset, "typewriter");
	const masks = ext?.masks ?? [];
	assert.deepEqual(
		masks.map((m) => m.clipId),
		["v1", "v1-2", "v1-3"],
	);
	assert.equal(new Set(masks.map((m) => m.id)).size, 3, "each repeat's mask has an id of its own");
	assert.deepEqual(ext?.motion?.clips?.["v1-2"], { spec: "custom", frameClipId: "frame1-2", maskIds: [masks[1].id] });

	// Opened in the editor: every id as saved, and every repeat cropped and animated.
	const p = (await reconstructTemplateGraphics(load(combined as unknown as ShotstackEdit) as never)) as unknown as Project;
	const videos = p.timeline.tracks.flatMap((t) => t.clips).filter((c) => c.id.startsWith("v1"));
	assert.deepEqual(videos.map((c) => c.id).sort(), ["v1", "v1-2", "v1-3"]);
	for (const clip of videos) assert.deepEqual((clip.transform as unknown as Json).crop, CROP, `${clip.id} is cropped`);
	type RebuiltTitle = { id: string; animation?: { preset?: string } };
	const titles = (p as unknown as { textClips?: RebuiltTitle[] }).textClips ?? [];
	for (const id of ["t1", "t1-2", "t1-3"]) {
		assert.equal(titles.find((c) => c.id === id)?.animation?.preset, "typewriter", `${id} animates`);
	}
	const trackIds = p.timeline.tracks.map((t) => t.id);
	assert.ok(["trk-broll", "trk-broll-2", "trk-broll-3"].every((id) => trackIds.includes(id)));
});

test("the timing pass gives every repeat of a slide its own start", () => {
	const template = {
		timeline: {
			tracks: [
				{
					clips: [
						withClipTiming(
							{ id: "talk", asset: { type: "video", src: "https://cdn.test/talk.mp4" }, start: 0, length: 4 },
							{ length: "source", anchor: "start" },
							"talk",
						),
						withClipTiming(
							{ id: "cta", asset: { type: "title", text: "Subscribe" }, start: 0, length: 2 },
							{ length: "fixed", anchor: "after", afterClipId: "talk" },
							"cta",
						),
					],
				},
			],
		},
	} as unknown as GenEdit;
	const combined = combineTemplatesForRow([repeatedSlide(2)], new Map([["slide", template]]), {});
	const startsOf = (edit: GenEdit) => {
		resolveEditTiming(edit as never, { durationForSrc: () => 4 });
		return savedClips(edit).map((c) => [c.id, c.start]);
	};
	// The second repeat's call to action follows the second talk.
	assert.equal((savedClips(combined)[3].openreelTiming as Json).afterClipId, "talk-2");
	const own = startsOf(structuredClone(combined));
	assert.deepEqual(own.slice(0, 3), [
		["talk", 0],
		["cta", 4],
		["talk-2", 6],
	]);
	assert.ok(Number(own[3][1]) > 6, "and its call to action comes after it");

	// Under one id, as cloneTrack left them, the repeats were laid on one start.
	const shared = structuredClone(combined);
	for (const clip of savedClips(shared)) {
		clip.id = String(clip.id).replace(/-2$/, "");
		const timing = clip.openreelTiming as Json | undefined;
		if (timing?.afterClipId) timing.afterClipId = String(timing.afterClipId).replace(/-2$/, "");
	}
	const starts = startsOf(shared);
	assert.equal(starts[0][1], starts[2][1], "both talks on one start");
	assert.notEqual(starts[0][1], 0);
});

test("every stretch of a joined clip gets the footage clip's extension data, under an id no clip has", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						withClipMergeKey(
							{ id: "footage", asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 0, length: 4 },
							"CLIP_SRC",
							"footage",
						),
					],
				},
				// Already holds the id the second stretch would have taken.
				{ clips: [{ id: "footage-span-1", asset: { type: "title", text: "Hi" }, start: 0, length: 4 }] },
			],
		},
		merge: [
			{ find: "CLIP_SRC", replace: "" },
			{
				find: OPENREEL_EXT_MERGE_KEY,
				replace: JSON.stringify({
					v: 1,
					clips: { footage: { crop: CROP } },
					masks: [{ id: "m1", clipId: "footage", type: "shape", path: { points: [], closed: true } }],
				}),
			},
		],
	} as unknown as GenEdit;
	const durations = placeFootageSpans(edit, [
		{ url: "https://cdn.test/s1.mp4", durationSec: 3 },
		{ url: "https://cdn.test/s2.mp4", durationSec: 5 },
		{ url: "https://cdn.test/s3.mp4", durationSec: 2 },
	]);
	assert.deepEqual(Object.keys(durations ?? {}), ["footage", "footage-span-1-2", "footage-span-2"]);
	const clipIds = savedClips(edit).map((c) => c.id);
	assert.equal(new Set(clipIds).size, clipIds.length);
	const ext = extOf(edit);
	for (const id of Object.keys(durations ?? {})) assert.deepEqual(ext?.clips?.[id]?.crop, CROP, `${id} keeps the crop`);
	assert.deepEqual(
		ext?.masks?.map((m) => m.clipId),
		["footage", "footage-span-1-2", "footage-span-2"],
	);
	assert.equal(new Set(ext?.masks?.map((m) => m.id)).size, 3);
});

test("every AI hop gets the bound clip's extension data, and follows the hop before it", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						withClipMergeKey(
							{ id: "slot", asset: { type: "video", src: "{{ AI_SHOT }}" }, start: 0, length: 4 },
							"AI_SHOT",
							"slot",
						),
					],
				},
			],
		},
		merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify({ v: 1, clips: { slot: { crop: CROP } } }) }],
	} as unknown as GenEdit;
	const hops = [0, 1, 2].map((i) => ({ url: `https://cdn.test/h${i}.mp4`, durationSec: 3, status: "done" as const }));
	assert.equal(expandBoundVideoToHops(edit, "AI_SHOT", hops, 3), null);
	const clips = savedClips(edit);
	assert.deepEqual(
		clips.map((c) => [c.id, (c.openreelTiming as Json).afterClipId ?? null]),
		[
			["slot", null],
			["slot-hop-1", "slot"],
			["slot-hop-2", "slot-hop-1"],
		],
	);
	const ext = extOf(edit);
	for (const clip of clips) assert.deepEqual(ext?.clips?.[clip.id as string]?.crop, CROP, `${clip.id} keeps the crop`);
});

test("a copy's references follow the clips copied with it; stale entries under a new id go", () => {
	let n = 0;
	const copies = createEditCopies(
		{
			timeline: {
				tracks: [{ clips: [{ id: "v1", [TRACK_META_KEY]: { id: "trk" } }, { id: "t1" }, { id: "hand" }, { id: "bed" }] }],
			},
		},
		() => `new${++n}`,
	);
	const tracks = [
		{
			clips: [
				{ id: "v1", [TRACK_META_KEY]: { id: "trk" } },
				{ id: "t1", [TRACK_META_KEY]: { id: "trk" }, openreelTiming: { length: "fixed", anchor: "after", afterClipId: "v1" } },
				{ id: "hand", openreelTiming: { length: "fixed", anchor: "after", afterClipId: "elsewhere" } },
			],
		},
	];
	const untouched = JSON.stringify(tracks);
	const [copy] = copies.copyTracks(tracks);
	assert.equal(JSON.stringify(tracks), untouched, "the originals are not changed");
	const clips = copy.clips as Json[];
	assert.deepEqual(
		clips.map((c) => [c.id, readTrackMeta(c)?.id ?? null, (c.openreelTiming as Json | undefined)?.afterClipId ?? null]),
		[
			["v1-2", "trk-2", null],
			["t1-2", "trk-2", "v1-2"],
			["hand-2", null, "elsewhere"],
		],
	);

	const path = { frameRate: 30, region: { x: 0, y: 0, width: 1, height: 1 }, keyframes: [], confidence: [], lostFrames: [] };
	const edit = {
		merge: [
			{
				// The braced spelling a component copy writes.
				find: `{{ ${OPENREEL_EXT_MERGE_KEY} }}`,
				replace: JSON.stringify({
					v: 1,
					clips: { "t1-2": { letterSpacing: 9 } },
					motion: { clips: { v1: { spec: "custom", frameClipId: "frame-elsewhere", soundClipIds: ["bed", "t1"] } } },
					svgAnimations: { t1: { hand: { enabled: true, style: "marker", overlayClipId: "hand" } } },
					motionTracking: {
						tracks: [{ trackId: "path1", clipId: "v1", ...path }],
						attachments: [{ elementId: "t1", trackId: "path1", offset: { x: 0, y: 0 }, applyScale: false, applyRotation: false }],
					},
				}),
			},
		],
	};
	assert.equal(copies.writeExtensions(edit), true);
	const ext = parseExtensions(edit.merge[0].replace);
	assert.equal(ext?.clips?.["t1-2"], undefined, "what sat under the new id named no clip, and goes");
	assert.deepEqual(
		ext?.motion?.clips?.["v1-2"],
		{ spec: "custom", soundClipIds: ["t1-2"] },
		"a sound copied with it follows; a frame and a sound left behind are not the copy's",
	);
	assert.equal(ext?.svgAnimations?.["t1-2"]?.hand?.overlayClipId, "hand-2");
	assert.deepEqual(
		ext?.motionTracking?.tracks.map((t) => [t.trackId, t.clipId]),
		[
			["path1", "v1"],
			["new1", "v1-2"],
		],
	);
	assert.deepEqual(
		ext?.motionTracking?.attachments.map((a) => [a.elementId, a.trackId]),
		[
			["t1", "path1"],
			["t1-2", "new1"],
		],
		"the pinned title's copy follows the copy of its path",
	);
	assert.equal(createEditCopies().writeExtensions({ merge: [] }), false);
});

test("a whole edit copied into a new row keeps every id, so its extension data still matches", async () => {
	const { cloneEditToRatio } = await import("../lib/template/components/adapt-ratio");
	const template = slideTemplate();
	const idsOf = (edit: GenEdit) => savedClips(edit).map((c) => [c.id, readTrackMeta(c)?.id ?? null]);
	const fork = applyForkFallbacks(template as never, { HEADLINE: "Row value" }) as unknown as GenEdit;
	const ratio = cloneEditToRatio(template as never, "16:9") as unknown as GenEdit;
	for (const [name, copy] of [
		["fork", fork],
		["ratio clone", ratio],
	] as const) {
		assert.deepEqual(idsOf(copy), idsOf(template), `${name}: ids and track ids as they were`);
		assert.deepEqual(extOf(copy), extOf(template), `${name}: extension data as it was`);
	}
	// template_clone, the editor's save-as-copy and every fork insert the source
	// row's edit as it is (lib/editor/template-routes.ts).
	const routes = readFileSync(new URL("../lib/editor/template-routes.ts", import.meta.url), "utf8");
	const clone = routes.slice(routes.indexOf("export async function cloneTemplateForUser"));
	assert.match(clone.slice(0, clone.indexOf("\n}\n")), /\bedit: source\.edit \?\? \{\},/);
});

test("a composed deck's slide clips and slide graphics never share an id or a text track", () => {
	// A slide's graphics compile into the slide's own scene; recipes.ts and
	// graphics-recipes.ts each count clip ids from 1 with the same prefixes.
	// Before the graphics took their own prefix the second slide held two
	// clips named tx_4, and compiledToEdit laid both on one track.
	const { scenes } = compileScenes(
		[1, 2, 3].map((n) => ({
			kind: "title",
			values: { TITLE: `Slide ${n}` },
			duration: 6,
			overlays: [{ kind: "keyword_pop", values: { TEXT: `Pop ${n}` }, atSec: 1 }],
		})) as never,
		"9:16",
	);
	const edit = compiledToEdit(scenes, "9:16") as unknown as GenEdit;
	const ids = savedClips(edit)
		.map((c) => c.id)
		.filter((id): id is string => typeof id === "string");
	assert.equal(ids.length, 6, "every slide title and every graphic's text is saved with its id");
	assert.equal(new Set(ids).size, ids.length, "no two clips share an id");
	for (const track of edit.timeline?.tracks ?? []) {
		const texts = (track.clips as unknown as Json[]).filter((c) => (c.asset as Json | undefined)?.type === "text");
		assert.ok(texts.length <= 1, `one text clip per track, not ${texts.map((c) => c.id).join(" and ")}`);
	}
});
