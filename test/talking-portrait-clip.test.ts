/**
 * The local talking portrait is a clip, not a panel.
 *
 * Everything it needs to be re-rendered — the still, the script, the voice, the
 * render size — lives in a recipe keyed by the clip it fills, so the settings
 * belong in the Inspector next to that clip and the block can be dropped from
 * the timeline `+` before any of them are chosen. These tests pin the two halves
 * that silently rot: the recipe surviving a save, and the entry points that put
 * a user in front of it.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	buildExtensionsFromEngines,
	type ProjectLike,
	readExtensionsFromProject,
	writeExtensionsToProject,
} from "../lib/editor/ext-sync";
import {
	parseExtensions,
	serializeExtensions,
	type TalkingPortraitExt,
} from "../lib/editor/extensions";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** A project holding one clip per id, on a single video lane. */
function projectWith(clipIds: string[]): ProjectLike {
	return {
		timeline: {
			tracks: [
				{
					id: "t1",
					type: "video",
					clips: clipIds.map((id, i) => ({
						id,
						mediaId: `m-${id}`,
						startTime: i,
						duration: 1,
					})),
				},
			],
		},
	} as unknown as ProjectLike;
}

const FULL: TalkingPortraitExt = {
	stillMediaId: "media-1",
	stillUrl: "https://x/still.png",
	script: "Hello! Thanks for watching.",
	voiceId: "af_heart",
	speed: 1.15,
	exaggeration: 0.6,
	quality: "quality",
	fps: 24,
	modelBaseUrl: "https://models.example/pack",
	renderedMode: "neural",
	status: "done",
};

test("a portrait recipe survives the merge-field round trip", () => {
	// Losing a field here means Regenerate quietly renders something else: a
	// different voice, a different size, a different script.
	const round = parseExtensions(
		serializeExtensions({ v: 1, talkingPortraits: { "clip-a": FULL } }),
	);
	assert.deepEqual(round?.talkingPortraits?.["clip-a"], FULL);
});

test("no portraits means no bucket", () => {
	// Every project would otherwise carry an empty object in a blob that has a
	// size ceiling.
	const round = parseExtensions(
		serializeExtensions({ v: 1, talkingPortraits: {} }),
	);
	assert.equal(round?.talkingPortraits, undefined);
});

test("a recipe carries forward across a save with no engine behind it", () => {
	// Nothing in the engines knows about talking portraits — the recipe only
	// exists in the previous save, so carry-forward is the whole persistence
	// story for it.
	const project = projectWith(["clip-a"]);
	const ext = buildExtensionsFromEngines({
		project,
		existing: { v: 1, talkingPortraits: { "clip-a": FULL } },
	});
	writeExtensionsToProject(project, ext);

	const reloaded = readExtensionsFromProject(
		JSON.parse(JSON.stringify(project)) as ProjectLike,
	);
	assert.deepEqual(reloaded?.talkingPortraits?.["clip-a"], FULL);
});

test("a recipe whose clip was deleted is pruned", () => {
	const ext = buildExtensionsFromEngines({
		project: projectWith(["clip-a"]),
		existing: {
			v: 1,
			talkingPortraits: { "clip-a": FULL, "clip-gone": FULL },
		},
	});
	assert.deepEqual(Object.keys(ext.talkingPortraits ?? {}), ["clip-a"]);
});

test("deleting the last portrait is persisted rather than resurrected", () => {
	const project = projectWith([]);
	const ext = buildExtensionsFromEngines({
		project,
		existing: { v: 1, talkingPortraits: { "clip-gone": FULL } },
	});
	writeExtensionsToProject(project, ext);

	const reloaded = readExtensionsFromProject(
		JSON.parse(JSON.stringify(project)) as ProjectLike,
	);
	assert.equal(
		reloaded?.talkingPortraits,
		undefined,
		"an emptied bucket is dropped at write time, not written as {}",
	);
});

test("the Inspector shows the settings whenever the clip has a recipe", () => {
	const panel = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
	assert.ok(
		/\{talkingPortrait && \(\s*<Section[\s\S]{0,200}sectionId="talking-portrait"/.test(
			panel,
		),
		"the section is gated on the recipe alone — a portrait on a presenter lane is not a video clip",
	);
	assert.ok(
		/<TalkingPortraitInspectorSection clipId=\{clipId\} \/>/.test(panel),
		"the section is mounted with the selected clip",
	);
	assert.ok(
		/!aiScene && !talkingPortrait/.test(panel),
		"the AI Scene convert button hides on a portrait clip, which is already a recipe",
	);
});

test("the timeline + drops a portrait on the lanes that can hold one", () => {
	const button = read(
		"packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx",
	);
	assert.ok(
		/createTalkingPortrait\(\{\s*trackId: track\.id,/.test(button),
		"the clip lands on the lane whose + was pressed, not on a resolved default",
	);
	const entries = button.match(/onClick=\{newTalkingPortrait\}/g) ?? [];
	assert.equal(entries.length, 2, "offered on video and presenter lanes");
	for (const lane of ["video", "presenter"]) {
		const section = button.slice(
			button.indexOf(`track.type === "${lane}"`),
			button.indexOf(`track.type === "${lane}"`) + 2000,
		);
		assert.ok(
			/t\("localTalkingPortrait"\)/.test(section),
			`the ${lane} menu offers it`,
		);
	}
});

test("the library Talk action goes through the clip", () => {
	// Used to open a standalone panel that owned its own state, so a
	// generation started there was invisible to the project.
	assert.equal(
		existsSync(
			join(
				ROOT,
				"packages/actioneditor-editor/editor/browser-talking-portrait/BrowserTalkingPortraitPanel.tsx",
			),
		),
		false,
		"the standalone panel is gone",
	);
	assert.equal(
		existsSync(join(ROOT, "packages/actioneditor-editor/editor/AIGenTab.tsx")),
		false,
		"talking portraits no longer start from a leftover Merge Fields rail",
	);
	const assets = read(
		"packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx",
	);
	assert.ok(
		/placeTalkingPortraitAtPlayhead\(\{[\s\S]{0,120}stillMediaId/.test(assets),
		"Talk on a library image seeds the recipe with that image",
	);
});

test("a render outlives the panel that started it", () => {
	// Selecting another clip unmounts the section. A job owned by it would be
	// aborted mid-render, leaving a pending block nothing would ever fill.
	const jobs = read("packages/actioneditor-editor/services/talking-portrait-jobs.ts");
	assert.ok(
		/^const jobs = new Map/m.test(jobs),
		"the job registry is module state, not component state",
	);
	const section = read(
		"packages/actioneditor-editor/editor/inspector/TalkingPortraitInspectorSection.tsx",
	);
	assert.ok(
		/startTalkingPortraitJob\(clipId/.test(section) &&
			/useTalkingPortraitJob\(clipId\)/.test(section),
		"the section starts jobs through the registry and re-attaches by clip id",
	);
	assert.ok(
		/status: "idle"/.test(jobs) && /abort/i.test(jobs),
		"an abort returns the recipe to editable rather than marking it broken",
	);
});

test("the section is reachable from Inspector search", () => {
	const registry = read("packages/actioneditor-editor/editor/search-registry.ts");
	assert.ok(
		/sectionId: "talking-portrait"/.test(registry),
		"the search entry points at the section id the Inspector renders",
	);
});

console.log("talking-portrait tests passed");

test("a voiceover's script, voice and translation survive a save that rebuilds from the engines", () => {
	// The spoken clip kept its WAV but lost the recipe at the first autosave, so the
	// Inspector offered "Turn into AI voiceover" on a clip that was one.
	const voiceover = {
		script: "Hi everyone.",
		voiceId: "ef_dora",
		translation: "Hola a todos.",
		status: "done",
	} as never;
	const project = projectWith(["clip-vo"]);
	const ext = buildExtensionsFromEngines({
		project,
		existing: { v: 1, voiceovers: { "clip-vo": voiceover, "clip-gone": voiceover } },
	});
	writeExtensionsToProject(project, ext);
	const reloaded = readExtensionsFromProject(JSON.parse(JSON.stringify(project)) as ProjectLike);
	assert.deepEqual(reloaded?.voiceovers?.["clip-vo"], voiceover);
	assert.deepEqual(Object.keys(reloaded?.voiceovers ?? {}), ["clip-vo"]);
});
