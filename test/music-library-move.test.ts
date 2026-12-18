/**
 * Music & sound effects moved out of Assets and into the Inspector.
 *
 * The library used to be a card under Assets → AI Gen, which meant browsing it
 * was a detour: pick a sound there, get a fresh audio track, then go back to
 * the clip you were actually working on. On a selected audio clip the same
 * browser can swap that clip's sound in place, so it belongs next to the clip.
 *
 * Two things have to hold for that move to be a move rather than a loss. A
 * sound still has to be reachable when nothing is selected yet — hence the `+`
 * on an audio lane — and the catalogue, which the SoundLibraryEngine
 * synthesizes in full the first time it mounts, must not be generated just
 * because someone clicked an audio clip.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("the leftover Assets rail cannot carry the sound library", () => {
	assert.ok(
		!existsSync(join(ROOT, "packages/actioneditor-editor/editor/AIGenTab.tsx")),
		"the rail that hosted the card is gone",
	);

	const packageJson = read("package.json");
	assert.match(
		packageJson,
		/test\/music-library-move\.test\.ts/,
		"the unit chain is enumerated by hand, so an unlisted test never runs",
	);
});

test("the Inspector offers the library on the clip it would replace", () => {
	const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");

	assert.match(inspector, /<MusicLibraryPanel clipId=\{clipId\}/);
	assert.match(
		inspector,
		/clipType === "audio" && \(\s*<Section title=\{t\("sections\.musicLibrary"\)\}/,
		"video clips have Media Source; this is the audio answer to it",
	);
	assert.ok(
		inspector.indexOf('<Section title={t("sections.musicLibrary")}') <
			inspector.indexOf('<Section title={t("sections.autoCutSilence")}'),
		"what the clip is comes before what to do with it",
	);

	const section = inspector.slice(
		inspector.indexOf('<Section title={t("sections.musicLibrary")}'),
		inspector.indexOf("<MusicLibraryPanel"),
	);
	assert.doesNotMatch(
		section,
		/defaultOpen/,
		"open by default, selecting any audio clip would synthesize the catalogue",
	);
});

test("the panel can replace a clip or add a new one", () => {
	const panel = read(
		"packages/actioneditor-editor/editor/inspector/MusicLibraryPanel.tsx",
	);

	assert.match(panel, /swapClipMedia\(clipId, mediaId\)/);
	assert.match(
		panel,
		/Math\.min\(clip\.duration, sound\.duration\)/,
		"a clip longer than its new sound plays silence at the tail",
	);
	assert.match(
		panel,
		/trimClip\(clipId, 0, outPoint\)/,
		"and it should start at the beginning of the sound it was just given",
	);
	assert.match(
		panel,
		/onUse=\{clipId \? \(\) => handleUseForClip\(sound\) : undefined\}/,
		"without a clip to target there is nothing to replace",
	);

	assert.match(
		panel,
		/addClip\(trackId, mediaId, insertTime \?\? 0\)/,
		"the `+` menu lands the sound on the lane it was opened from",
	);
	assert.match(
		panel,
		/addClipToNewTrack\(mediaId\)/,
		"and with no target it still makes its own track, as Assets did",
	);
});

test("From library opens a picker instead of a dead submenu", () => {
	const add = read("packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx");
	assert.doesNotMatch(
		add,
		/LibrarySubmenu/,
		"the flyout did nothing when the project library was empty",
	);
	assert.doesNotMatch(add, /disabled=\{items\.length === 0\}/);
	assert.match(add, /openLibrary\("video"\)/);
	assert.match(add, /<TimelineLibraryDialog/);
	assert.match(
		add.slice(
			add.indexOf("const TimelineLibraryDialog"),
			add.indexOf("const TimelineLibraryDialog") + 200,
		),
		/React\.lazy\(/,
		"My Files should not ride along in the timeline bundle",
	);

	const dialog = read("packages/actioneditor-editor/editor/TimelineLibraryDialog.tsx");
	assert.match(dialog, /<LibraryFilePicker/);
	assert.doesNotMatch(
		dialog,
		/In this project/,
		"row footage is not in the project library, so that list is the wrong source",
	);
	assert.match(dialog, /used if a row/);
	assert.match(
		read("packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx"),
		/setClipLibraryFallback/,
		"the pick is the authored default, not a one-off import",
	);
});

test("dropdown submenus portal out of the overflow-clipped parent", () => {
	const menu = read("packages/actioneditor-ui/src/components/dropdown-menu.tsx");
	const sub = menu.slice(menu.indexOf("const DropdownMenuSubContent"));
	assert.match(
		sub.slice(0, 500),
		/DropdownMenuPrimitive\.Portal/,
		"Content has overflow-x-hidden, so an in-tree SubContent is clipped",
	);
	const trigger = menu.slice(
		menu.indexOf("const DropdownMenuSubTrigger"),
		menu.indexOf("const DropdownMenuSubContent"),
	);
	assert.match(
		trigger,
		/data-\[disabled\]:opacity-50/,
		"a disabled submenu used to look identical to a live one",
	);
});

test("an audio lane can still reach the library with nothing selected", () => {
	const addButton = read(
		"packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx",
	);

	assert.match(addButton, /t\("musicAndSounds"\)/);
	assert.match(read("lib/i18n/messages/en/timeline.json"), /"musicAndSounds": "Music & sound effects…"/);
	const dialogImport = addButton.indexOf('import("../MusicLibraryDialog")');
	assert.ok(dialogImport > 0, "the `+` has to open something");
	assert.match(
		addButton.slice(dialogImport - 60, dialogImport),
		/React\.lazy\(/,
		"the catalogue should not ride along in the timeline bundle",
	);
	assert.match(addButton, /<MusicLibraryDialog\s+trackId=\{track\.id\}/);

	const dialog = read("packages/actioneditor-editor/editor/MusicLibraryDialog.tsx");
	assert.match(dialog, /<MusicLibraryPanel/);
	assert.doesNotMatch(
		dialog,
		/clipId=\{/,
		"the `+` adds; replacing is what the Inspector is for",
	);
});

test("the Inspector search can find the section that moved", () => {
	const registry = read("packages/actioneditor-editor/editor/search-registry.ts");
	const entry = registry
		.split("\n")
		.find((line) => line.includes('sectionId: "music-library"'));

	assert.ok(entry, "a section nothing links to is only found by scrolling");
	assert.match(entry, /visibleFor: \["audio"\]/);
	assert.match(entry, /"sfx"/);
});
