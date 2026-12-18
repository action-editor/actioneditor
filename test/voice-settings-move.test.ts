/**
 * Voice Settings moved out of Assets and onto the presenter itself.
 *
 * The card under Assets → AI Gen set one voice for the whole project, which is
 * wrong twice over: a project can hold several presenters, and the voice a
 * presenter already speaks with is part of that clip, not of the editor. So the
 * same controls now live on the presenter's Inspector section and write back to
 * the clip's ext block, and the card is gone.
 *
 * What has to hold for that to be a move rather than a loss: the controls are
 * one component rather than three near-copies, every surface offers the whole
 * of it — clone manager included, since creating a clone was only ever reachable
 * from the card that is gone — choosing a voice on a clip persists (a
 * re-generate has to speak the chosen voice, including a clone's
 * expressiveness), and the AI Presenter panel can still pick the voice for the
 * presenter it is about to add.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const CONTROLS = "packages/actioneditor-editor/editor/inspector/VoiceSettingsControls.tsx";
const PRESENTER_SECTION =
	"packages/actioneditor-editor/editor/inspector/PresenterInspectorSection.tsx";
const PRESENTER_PANEL =
	"packages/actioneditor-editor/editor/inspector/PresenterPanel.tsx";

test("the leftover Assets rail cannot carry Voice Settings", () => {
	assert.throws(
		() => read("packages/actioneditor-editor/editor/AIGenTab.tsx"),
		"the rail that hosted the card is gone",
	);
	assert.throws(
		() => read("packages/actioneditor-editor/editor/inspector/VoiceSettingsPanel.tsx"),
		"the panel itself should be gone, not just unreachable",
	);

	const packageJson = read("package.json");
	assert.match(
		packageJson,
		/test\/voice-settings-move\.test\.ts/,
		"the unit chain is enumerated by hand, so an unlisted test never runs",
	);
});

test("every surface that generates speech shows the identical block", () => {
	const controls = read(CONTROLS);

	// The heading, the clone manager, the language, the voice and a clone's
	// expressiveness — the whole of what the removed panel offered.
	assert.match(controls, /\{t\("title"\)\}\s*<\/h3>/);
	assert.match(read("lib/i18n/messages/en/inspector.json"), /"title": "Voice Settings"/);
	assert.match(controls, /<ClonedVoicesSection/);
	assert.match(controls, /KOKORO_LANGUAGES/);
	assert.match(controls, /VoicePreviewButton/);
	assert.match(controls, /ClonedVoiceExaggerationControl/);

	// The clone manager is not behind a flag: it is the only way to record a new
	// clone now that the card is gone.
	assert.doesNotMatch(
		controls,
		/showClones/,
		"a surface offering less than the others is the split this move undid",
	);

	for (const surface of [
		PRESENTER_SECTION,
		PRESENTER_PANEL,
		"packages/actioneditor-editor/editor/inspector/TalkingPortraitInspectorSection.tsx",
	]) {
		const src = read(surface);
		assert.match(src, /<VoiceSettingsControls/, `${surface} should reuse them`);
		assert.match(
			src,
			/hint=["{]/,
			`${surface} should say what a change there applies to`,
		);
		assert.doesNotMatch(
			src,
			/KOKORO_LANGUAGES/,
			`${surface} should not keep its own language picker`,
		);
		assert.doesNotMatch(
			src,
			/ClonedVoiceSelectOptions/,
			`${surface} should not fall back to a clone-less picker`,
		);
	}
});

test("the language follows the voice instead of being stored beside it", () => {
	const controls = read(CONTROLS);
	assert.match(
		controls,
		/KOKORO_VOICES\.find\(\(v\) => v\.id === voiceId\)\?\.language/,
		"a Kokoro voice id names its language; two sources of truth would drift",
	);

	const settings = read("packages/actioneditor-editor/stores/settings-store.ts");
	assert.doesNotMatch(
		settings,
		/presenterVoiceLang/,
		"derived state has no business being persisted",
	);
	assert.match(
		settings,
		/presenterVoiceId: string;/,
		"the voice for the next presenter added is still remembered",
	);
});

test("choosing a voice on a presenter writes it to that clip", () => {
	const section = read(PRESENTER_SECTION);

	assert.match(section, /usePresenterForClip\(clipId\)/);
	assert.match(
		section,
		/patchPresenter\(clipId, \{ voiceId: next, translation: "" \}\)/,
		"a new voice drops the line baked for the previous language",
	);
	assert.match(section, /patchPresenter\(clipId, \{ exaggeration: next \}\)/);
	assert.doesNotMatch(
		section,
		/useSettingsStore/,
		"a per-clip voice read from a global would show the wrong one",
	);

	const ext = read("packages/actioneditor-editor/editor/ai-scene-ext.ts");
	const patch = ext.slice(
		ext.indexOf("export function patchPresenter"),
		ext.indexOf("export function patchAiScene"),
	);
	assert.match(patch, /draft\.avatars\?\.\[clipId\]/);
	assert.match(patch, /draft\.talkingObjects\?\.\[clipId\]/);
	assert.match(
		patch,
		/draft\.avatars = \{ \.\.\.draft\.avatars,/,
		"the draft's buckets are the persisted ones; mutating them in place edits history",
	);
});

test("a clone's expressiveness survives the bake it was chosen for", () => {
	const ext = read("lib/editor/extensions.ts");
	const avatar = ext.slice(
		ext.indexOf("export interface AvatarExt"),
		ext.indexOf("export interface TalkingObjectExt"),
	);
	assert.match(avatar, /exaggeration\?: number;/);
	assert.match(
		ext.slice(ext.indexOf("export interface TalkingObjectExt")),
		/exaggeration\?: number;/,
	);

	for (const path of [
		"lib/video-template/avatar.ts",
		"lib/video-template/talking-object.ts",
	]) {
		assert.match(
			read(path),
			/exaggeration: args\.settings\.voiceExaggeration,/,
			`${path} bakes with it, so it has to persist it to be re-generated`,
		);
	}
});

test("Inspector search can find the section that moved", () => {
	const registry = read("packages/actioneditor-editor/editor/search-registry.ts");
	const entry = registry
		.split("\n")
		.find((line) => line.includes('sectionId: "presenter"'));

	assert.ok(entry, "a section nothing links to is only found by scrolling");
	assert.match(entry, /"voice"/);
	assert.match(entry, /"clone"/);
});
