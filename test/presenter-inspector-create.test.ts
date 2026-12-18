/**
 * A presenter can be made, and remade, from the Inspector.
 *
 * The Inspector could edit a presenter's script and voice and nothing else. Who
 * the character was — avatar or talking object, which VRM, standing in the
 * scene or cut out over it, how big and where — could only be chosen once, in
 * the AI Gen tab, at the moment of creation. Getting any of it wrong meant
 * deleting the clip and starting again, and the timeline's own "Add presenter…"
 * sent you out of the Inspector to do it.
 *
 * What has to hold for that to be fixed: the setup controls are one component
 * both surfaces render rather than a copy each, the Inspector hosts the create
 * surface itself, editing the character writes to the clip, and the timeline
 * points at the Inspector instead of the AI Gen tab.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	avatarPatchFromSetup,
	DEFAULT_PRESENTER_SETUP,
	isPresenterInScene,
	presenterSetupFromRecipe,
	presenterSetupToSettings,
	talkingObjectPatchFromSetup,
} from "../lib/editor/presenter-setup";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const SETUP_FIELDS =
	"packages/actioneditor-editor/editor/inspector/PresenterSetupFields.tsx";
const SCRIPT_FIELD =
	"packages/actioneditor-editor/editor/inspector/PresenterScriptField.tsx";
const PANEL = "packages/actioneditor-editor/editor/inspector/PresenterPanel.tsx";
const SECTION =
	"packages/actioneditor-editor/editor/inspector/PresenterInspectorSection.tsx";
const INSPECTOR = "packages/actioneditor-editor/editor/InspectorPanel.tsx";
const TRACK_ADD = "packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx";

// ── The Inspector can create one ─────────────────────────────────────────────

test("the Inspector hosts the add-a-presenter surface itself", () => {
	const inspector = read(INSPECTOR);

	assert.match(
		inspector,
		/sectionId="presenter-add"/,
		"the create surface needs an id the timeline can point at",
	);
	assert.match(inspector, /<PresenterPanel \/>/);

	// A presenter that does not exist has no clip to select, so a create surface
	// gated on a selection could never be reached.
	const addSection = inspector.indexOf('sectionId="presenter-add"');
	const emptyState = inspector.indexOf("<EmptyState />");
	assert.ok(
		addSection > emptyState && emptyState !== -1,
		"the add section must sit outside the selection branch, like Background and Markers",
	);
});

test('the timeline\'s "Add presenter…" stays in the Inspector', () => {
	const trackAdd = read(TRACK_ADD);

	assert.doesNotMatch(
		trackAdd,
		/openAiTab\("presenter"\)/,
		"sending the user to another tab is the detour being removed",
	);
	assert.match(trackAdd, /openInspectorSection\("presenter-add"\)/);
});

test("a section can be opened from outside the panel", () => {
	const section = read("packages/actioneditor-editor/editor/inspector/Section.tsx");

	// Sections own their collapsed state, so scrolling to one is not enough:
	// a collapsed section brought into view looks like nothing happened.
	assert.match(section, /OPEN_INSPECTOR_SECTION_EVENT/);
	assert.match(section, /setIsOpen\(true\)/);
	assert.match(section, /scrollIntoView/);

	const opener = read("packages/actioneditor-editor/editor/inspector/open-section.ts");
	assert.match(
		opener,
		/focusInspector\(\)/,
		"a hidden Inspector cannot show the section it was asked for",
	);
	// It shows the panel, and the nonce opens the drawer a narrow window keeps it in.
	assert.match(
		read("packages/actioneditor-editor/stores/ui-store.ts"),
		/focusInspector: \(\) => \{[\s\S]{0,200}inspectorFocusNonce \+ 1[\s\S]{0,160}visible: true/,
	);
});

// ── Both surfaces ask the same questions ─────────────────────────────────────

test("the character controls are shared, not copied", () => {
	const panel = read(PANEL);
	const section = read(SECTION);

	for (const [name, src] of [
		["panel", panel],
		["section", section],
	] as const) {
		assert.match(
			src,
			/<PresenterSetupFields/,
			`the ${name} should render the shared setup controls`,
		);
		assert.match(
			src,
			/<PresenterScriptField/,
			`the ${name} should offer generating the script from a topic`,
		);
	}

	// The gaps the Inspector used to have, now in the one component both render.
	const fields = read(SETUP_FIELDS);
	for (const control of [
		/talking-object/,
		/t\("sourceCustom"\)/,
		/t\("uploadCharacter"\)/,
		/in-scene/,
		/t\("mouthKit"\)/,
	]) {
		assert.match(fields, control);
	}
	// The copy itself lives in the English messages.
	const copy = read("lib/i18n/messages/en/inspectorSections.json");
	for (const label of [/Upload custom VRM/, /Upload character image/, /Mouth kit/]) {
		assert.match(copy, label);
	}

	// A second copy of the same question is how the two surfaces drifted apart.
	for (const [name, src] of [
		["panel", panel],
		["section", section],
	] as const) {
		assert.doesNotMatch(
			src,
			/Upload custom VRM/,
			`the ${name} should not keep its own character picker`,
		);
	}

	// Through the shared LLM session, holding the content-writing model for the
	// whole generation (lib/browser-ai/llm-session.ts).
	assert.match(
		read(SCRIPT_FIELD),
		/withLlm\(\s*\{ task: "contentWriting"/,
		"writing a script from a topic is part of the shared field",
	);
});

test("selecting a presenter does not rewrite its character", () => {
	// A saved presenter with no preset id was baked against whatever the
	// manifest resolved then. Only a new one gets a default filled in.
	assert.match(read(PANEL), /autoSelectFirstPreset/);
	assert.doesNotMatch(read(SECTION), /autoSelectFirstPreset/);
	assert.match(
		read(SETUP_FIELDS),
		/if \(!autoSelectFirstPreset \|\| setup\.avatarPresetId\) return;/,
	);
});

test("editing the character writes it to the clip", () => {
	const section = read(SECTION);

	assert.match(section, /patchAvatar\(clipId, avatarPatchFromSetup\(next\)\)/);
	assert.match(
		section,
		/patchTalkingObject\(clipId, talkingObjectPatchFromSetup\(next\)\)/,
	);
	assert.match(
		section,
		/setPresenterKind\(clipId, patch\.mode\)/,
		"the two kinds are separate ext buckets, so changing mode is a move",
	);

	// The re-generate has to bake what the user just chose, not the defaults the
	// clip was first built with.
	assert.match(section, /presenterSetupToSettings\(\s*setup,/);
	assert.match(
		section,
		/startTime/,
		"a re-generated presenter belongs where the old one was",
	);
});

test("a re-generated presenter stays where it was", () => {
	const bake = read("lib/video-template/build-slides-into-editor.ts");
	const overlay = bake.slice(
		bake.indexOf("// Insert presenter track at position 0"),
		bake.indexOf("persistPresenterExt(store, clipId"),
	);

	// The inspector replaces the clip rather than editing it, so a bake that
	// always landed at zero would drag the presenter to the top of the timeline
	// every time its script or character changed.
	assert.match(overlay, /settings\.presenterStart \?\? 0/);
	assert.match(overlay, /addClipAndGet\(store, videoTrackId, mediaId, start\)/);
	assert.match(
		overlay,
		/setClipTiming\(store, clipId, start, overlayDuration\)/,
	);
	assert.match(
		overlay,
		/duration: overlayDuration,\s*start,/,
		"the narration and its captions have to move with the picture",
	);
});

test("a replaced clip does not leave its recipe behind", () => {
	const section = read(SECTION);
	assert.match(section, /removePresenter\(clipId\)/);

	const ext = read("packages/actioneditor-editor/editor/ai-scene-ext.ts");
	const remove = ext.slice(
		ext.indexOf("export function removePresenter"),
		ext.indexOf("export function patchAvatar"),
	);
	assert.match(remove, /delete next\[clipId\]/);
});

test("switching kind keeps the performance", () => {
	const ext = read("packages/actioneditor-editor/editor/ai-scene-ext.ts");
	const move = ext.slice(
		ext.indexOf("export function setPresenterKind"),
		ext.indexOf("export function patchAiScene"),
	);

	for (const field of [
		"script",
		"voiceId",
		"exaggeration",
		"position",
		"size",
	]) {
		assert.match(
			move,
			new RegExp(`${field}: current\\.${field}`),
			`${field} belongs to the performance, not to the character`,
		);
	}
	assert.match(
		move,
		/delete nextAvatars\[clipId\]/,
		"leaving the old entry behind would keep readPresenter on the old kind",
	);
	assert.match(move, /delete nextTalking\[clipId\]/);
});

// ── The recipe round-trips ───────────────────────────────────────────────────

test("an avatar recipe reads back as the setup that made it", () => {
	const setup = presenterSetupFromRecipe({
		kind: "avatar",
		ext: {
			source: "custom",
			customGlbUrl: "https://cdn/hero.vrm",
			position: "side",
			size: 0.65,
			script: "hello",
		},
	});

	assert.equal(setup.mode, "avatar");
	assert.equal(setup.avatarSource, "custom");
	assert.equal(setup.avatarCustomGlbUrl, "https://cdn/hero.vrm");
	assert.equal(setup.position, "side");
	assert.equal(setup.size, 0.65);

	const settings = presenterSetupToSettings(setup, {
		voiceId: "af_heart",
		exaggeration: 0.4,
	});
	assert.equal(settings.avatarEnabled, true);
	assert.equal(settings.talkingObjectEnabled, false);
	assert.equal(settings.avatarCustomGlbUrl, "https://cdn/hero.vrm");
	assert.equal(settings.avatarPosition, "side");
	assert.equal(settings.avatarSize, 0.65);
	assert.equal(settings.avatarVoiceId, "af_heart");
	assert.equal(settings.voiceExaggeration, 0.4);
});

test("a talking-object recipe reads back as the setup that made it", () => {
	const setup = presenterSetupFromRecipe({
		kind: "talking-object",
		ext: {
			mode: "2d",
			source: "upload",
			uploadedCharacterUrl: "https://cdn/coin.png",
			mouthSet: "default",
			size: 0.5,
		},
	});

	assert.equal(setup.mode, "talking-object");
	assert.equal(setup.talkingObjectSource, "upload");
	assert.equal(setup.uploadedCharacterUrl, "https://cdn/coin.png");

	const settings = presenterSetupToSettings(setup, {
		voiceId: "af_heart",
		exaggeration: 0.5,
	});
	assert.equal(settings.talkingObjectEnabled, true);
	assert.equal(settings.avatarEnabled, false);
	assert.equal(settings.uploadedCharacterUrl, "https://cdn/coin.png");
});

test("a flat puppet cannot stand in a scene", () => {
	// A 2.5D cut-out has no body to place, and the bake ignores the request. The
	// UI has to agree or it offers a placement that silently does nothing.
	const puppet = {
		...DEFAULT_PRESENTER_SETUP,
		mode: "talking-object" as const,
		placement: "in-scene" as const,
	};
	assert.equal(isPresenterInScene(puppet), false);
	assert.equal(
		presenterSetupToSettings(puppet, { voiceId: "af_heart", exaggeration: 0.5 })
			.presenterPlacement,
		"overlay",
	);

	const avatar = {
		...DEFAULT_PRESENTER_SETUP,
		placement: "in-scene" as const,
	};
	assert.equal(isPresenterInScene(avatar), true);
});

test("an unset field is left off the block rather than blanked", () => {
	// The bake fills these in; writing "" back over a baked value would erase
	// what the clip was built with every time an unrelated slider moved.
	const patch = avatarPatchFromSetup(DEFAULT_PRESENTER_SETUP);
	assert.equal(patch.customGlbUrl, undefined);
	assert.equal(patch.presetId, undefined);

	const objectPatch = talkingObjectPatchFromSetup(DEFAULT_PRESENTER_SETUP);
	assert.equal(objectPatch.uploadedCharacterUrl, undefined);
	assert.equal(objectPatch.subject, undefined);
});

test("a start time is only sent when the caller knows one", () => {
	const fresh = presenterSetupToSettings(DEFAULT_PRESENTER_SETUP, {
		voiceId: "af_heart",
		exaggeration: 0.5,
	});
	assert.equal(
		"presenterStart" in fresh,
		false,
		"a new presenter has no previous position to return to",
	);

	const replaced = presenterSetupToSettings(
		DEFAULT_PRESENTER_SETUP,
		{ voiceId: "af_heart", exaggeration: 0.5 },
		{ startTime: 12.5 },
	);
	assert.equal(replaced.presenterStart, 12.5);
});
