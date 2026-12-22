/**
 * Text to Speech moved out of Assets and onto the audio clip it fills.
 *
 * The panel under Assets → AI Gen was a one-way door: it held a script in a
 * store, produced a WAV, dropped it on the timeline and forgot everything. A
 * typo meant writing the script again from scratch and re-fitting whatever had
 * been cut to the old take's timing. So the script and the voice are now a
 * recipe on the clip, and Generate is a re-press.
 *
 * The same change retires ElevenLabs, because the provider toggle was its only
 * remaining entry point — the choice a user makes now is between a Kokoro voice
 * and one of their own clones, which is a choice of voice, not of vendor. What
 * has to hold: the recipe persists, the job outlives the inspector that started
 * it, the clip re-snaps to the new take, and none of the deleted stack is
 * reachable.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const gone = (p: string) => !existsSync(join(ROOT, p));

const SECTION =
	"packages/actioneditor-editor/editor/inspector/VoiceoverInspectorSection.tsx";
const JOBS = "packages/actioneditor-editor/services/voiceover-jobs.ts";
const ACTIONS = "packages/actioneditor-editor/services/ai-scene-actions.ts";

test("the leftover Assets rail cannot carry Text to Speech", () => {
	assert.ok(
		gone("packages/actioneditor-editor/editor/AIGenTab.tsx"),
		"the rail that hosted the card is gone",
	);

	const packageJson = read("package.json");
	assert.match(
		packageJson,
		/test\/tts-inspector-move\.test\.ts/,
		"the unit chain is enumerated by hand, so an unlisted test never runs",
	);
});

test("the deleted stack is deleted, not merely unreferenced", () => {
	for (const path of [
		"packages/actioneditor-editor/editor/inspector/TextToSpeechPanel.tsx",
		"packages/actioneditor-editor/editor/inspector/VoiceBrowser.tsx",
		"packages/actioneditor-editor/editor/inspector/ModelSelector.tsx",
		"packages/actioneditor-editor/editor/inspector/hooks/useElevenLabsApi.ts",
		"packages/actioneditor-editor/editor/inspector/hooks/useTtsActions.ts",
		// The script and the generated blob live on the clip now; a module-level
		// store for "the current script" is the thing that made this global.
		"packages/actioneditor-editor/stores/tts-store.ts",
	]) {
		assert.ok(gone(path), `${path} should be gone`);
	}

	// The provider toggle and the v3 tagging prompt were the last two places
	// ElevenLabs was named in a code path a user could reach.
	const constants = read(
		"packages/actioneditor-editor/editor/inspector/tts-constants.ts",
	);
	assert.doesNotMatch(constants, /TTS_PROVIDERS/);
	assert.doesNotMatch(constants, /ENHANCE_SYSTEM_PROMPT/);
	assert.doesNotMatch(constants, /ElevenLabs/);
	assert.match(
		constants,
		/KOKORO_VOICES/,
		"the Kokoro catalogue is shared by the presenter, planner and MCP surfaces",
	);

	const types = read("packages/actioneditor-editor/editor/inspector/tts-types.ts");
	assert.doesNotMatch(types, /ElevenLabs/);
	assert.match(
		types,
		/ClonedVoiceOption/,
		"clones are the other half of the choice",
	);
});

test("the choice is Kokoro or a clone, made by the shared controls", () => {
	const section = read(SECTION);

	assert.match(section, /<VoiceSettingsControls/);
	assert.match(
		section,
		/hint=\{t\("voiceHint"\)\}/,
		"a control should say what a change applies to",
	);
	assert.doesNotMatch(
		section,
		/ElevenLabs|TTS_PROVIDERS|provider/i,
		"there is no vendor left to choose between",
	);
	assert.doesNotMatch(
		section,
		/KOKORO_LANGUAGES/,
		"the language picker belongs to the shared controls, not a copy here",
	);
});

test("the script and the voice persist on the clip", () => {
	const ext = read("lib/editor/extensions.ts");
	const voiceover = ext.slice(ext.indexOf("export interface VoiceoverExt"));
	for (const field of [
		/script: string;/,
		/voiceId\?: string;/,
		/speed\?: number;/,
		/exaggeration\?: number;/,
		/captions\?: boolean;/,
	]) {
		assert.match(
			voiceover,
			field,
			"a field that is not persisted cannot be re-read",
		);
	}
	assert.match(
		ext,
		/voiceovers: \(v\) => Object\.keys\(v\)\.length > 0,/,
		"an un-bucketed block is dropped on save",
	);

	const section = read(SECTION);
	assert.match(section, /useVoiceoverForClip\(clipId\)/);
	assert.match(
		section,
		/patchVoiceover\(clipId, \{ script: e\.target\.value, translation: "" \}\)/,
	);
	assert.doesNotMatch(
		section,
		/useSettingsStore/,
		"a per-clip voice read from a global would show the wrong one",
	);
});

test("a take that finishes replaces the clip and re-snaps its length", () => {
	const actions = read(ACTIONS);
	const land = actions.slice(
		actions.indexOf("export async function landVoiceoverMedia"),
		actions.indexOf("export async function deleteVoiceover"),
	);

	assert.match(land, /replacePlaceholderMedia/);
	assert.match(
		land,
		/setClipTiming\(opts\.clipId, clip\.startTime, durationSec\)/,
		"speech that runs long would otherwise be cut off by the old duration",
	);
	assert.match(
		land,
		/patchVoiceover\(opts\.clipId, \{ status: "done" \}\)/,
		"the recipe stays so the script can be edited and re-read",
	);

	// A WAV's duration is decoded, not assumed: a clip left at the placeholder
	// length plays silence or truncates the voice.
	const projectStore = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(projectStore, /decodeAudioData/);
});

test("the job survives the inspector that started it", () => {
	const jobs = read(JOBS);

	// Kokoro's weights and a clone's model are both downloaded on first use, so
	// selecting another clip mid-generate must not abandon a pending clip.
	assert.match(jobs, /const jobs = new Map<string, VoiceoverJob>\(\)/);
	assert.match(jobs, /useSyncExternalStore/);
	assert.match(
		jobs,
		/onModelProgress/,
		"a minutes-long download needs progress",
	);
	assert.match(
		jobs,
		/isClonedVoiceId\(recipe\.voiceId\)/,
		"booting Kokoro for a clone downloads a model that never gets used",
	);

	// An abort is a decision, not a failure.
	assert.match(jobs, /err\.name === "AbortError"/);
	assert.match(jobs, /patchVoiceover\(clipId, \{ status: "idle" \}\)/);

	const section = read(SECTION);
	assert.match(section, /useVoiceoverJob\(clipId\)/);
	assert.match(section, /abortVoiceoverJob\(clipId\)/);
});

test("an audio lane can create one, and adopt one it already has", () => {
	const add = read("packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx");
	assert.match(add, /createVoiceover\(\{/);
	assert.doesNotMatch(
		add,
		/openAiTab\("voiceover"\)/,
		"the AI tab route it used to dispatch to no longer exists",
	);

	// Speech generated before the recipe existed is just a WAV on a lane; the
	// convert path is the only way to reach these settings for it.
	assert.match(read(SECTION), /TurnIntoVoiceoverButton/);
	assert.match(read(ACTIONS), /export function convertClipToVoiceover/);

	const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
	assert.match(inspector, /clipType === "audio" && voiceover/);
	assert.match(inspector, /clipType === "audio" && !voiceover/);
});

test("Inspector search can find the section that moved", () => {
	const registry = read("packages/actioneditor-editor/editor/search-registry.ts");
	const entry = registry
		.split("\n")
		.find((line) => line.includes('sectionId: "voiceover"'));

	assert.ok(entry, "a section nothing links to is only found by scrolling");
	assert.match(entry, /"tts"/);
	assert.match(entry, /"narration"/);
	assert.match(entry, /visibleFor: \["audio"\]/);
});
