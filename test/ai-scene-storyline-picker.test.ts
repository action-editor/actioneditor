/**
 * The AI Scene inspector can name, switch and open storylines.
 *
 * Generating a scene has always created a storyline server-side and stamped its
 * id into the recipe as `sourceStorylineId`, but no surface ever read that back.
 * So the editor quietly accumulated auto-named storylines that could not be
 * listed, told apart, or returned to — the saved unit of AI video work was
 * invisible in the one place you edit AI video.
 *
 * What has to hold: the picker reads the same list Generate Video reads, a pick
 * places that storyline's rendered takes on the timeline and binds the new
 * scene to it, placement is additive rather than a replacement, and a storyline
 * with nothing rendered yet does not reach the importer at all.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const FIELD = "packages/actioneditor-editor/editor/inspector/StorylineField.tsx";
const SECTION =
	"packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx";
const MODAL_BODY = "packages/actioneditor-editor/editor/PipelineAiContentSection.tsx";
const SCENE_ACTIONS = "packages/actioneditor-editor/services/ai-scene-actions.ts";

test("the picker lives in the AI Scene section", () => {
	// Placement is the whole point: a storyline is a property of the selected AI
	// scene, so a top-level Inspector slot would have nothing to bind to.
	assert.match(
		read(SECTION),
		/<StorylineField sceneId=\{sceneId\} scene=\{scene\}/,
	);
});

test("it reads the same list Generate Video reads", () => {
	// Two independent lists of the same user-scoped rows is how the modal and
	// the Inspector come to disagree about which storylines exist.
	for (const file of [FIELD, MODAL_BODY]) {
		assert.match(read(file), /"\/api\/storylines"/);
	}
	assert.match(
		read(FIELD),
		/\/api\/storylines\/\$\{encodeURIComponent\(id\)\}/,
	);
});

test("picking one places its takes and binds the new scene to it", () => {
	const field = read(FIELD);

	assert.match(field, /importAiSceneFromHops\(\{/);
	assert.match(
		field,
		/sourceStorylineId: id,/,
		"an unbound placement would generate back into the wrong storyline",
	);
	// Only rendered scenes are placeable; a queued one has no bytes to add.
	// The URL guard lives on hopFromStorylineScene so Generate Video and the
	// inspector cannot disagree about what counts as a take.
	assert.match(field, /\.map\(hopFromStorylineScene\)/);
	assert.match(
		read(SCENE_ACTIONS),
		/if \(typeof url !== "string" \|\| !url\) return null;/,
	);
	assert.match(field, /\.sort\(\(a, b\) => a\.sortOrder - b\.sortOrder\)/);
});

test("placement is additive, after the scene under the cursor", () => {
	const field = read(FIELD);

	// Selecting from a dropdown reads as navigation. Replacing the open scene
	// would make it destructive, so the takes land after it instead.
	assert.doesNotMatch(field, /deleteAiScene/);
	assert.doesNotMatch(field, /removeAiSceneHop/);

	assert.match(field, /const after = span\?\.end \?\? 0;/);
	assert.match(
		field,
		/placementTime\(trackId, after, new Set\(scene\.clipIds\)\)/,
	);
	assert.match(
		field,
		/select\(\{ type: "clip", id: clipIds\[0\] \}\)/,
		"the Inspector should follow the scene it just made",
	);
});

test("an empty storyline retargets instead of importing nothing", () => {
	const field = read(FIELD);

	// importAiSceneFromHops throws "Nothing to import" on an empty list, so a
	// never-generated storyline would surface as an error on a legal pick.
	assert.match(field, /if \(hops\.length === 0\) \{/);
	const emptyBranch = field.slice(field.indexOf("if (hops.length === 0) {"));
	assert.ok(
		emptyBranch.indexOf("patchAiSceneMeta") <
			emptyBranch.indexOf("importAiSceneFromHops"),
		"the empty branch must return before reaching the importer",
	);
});

test("renames commit on blur, not on a timer", () => {
	const field = read(FIELD);

	// This section unmounts on every selection change, so a debounced save would
	// routinely drop the last keystrokes rather than merely delay them.
	assert.match(field, /onBlur=\{\(\) => void commitName\(\)\}/);
	assert.match(field, /if \(e\.key === "Enter"\) e\.currentTarget\.blur\(\)/);
	assert.doesNotMatch(field, /setTimeout/);
});

test("only the owner is offered delete, only editors can rename", () => {
	const field = read(FIELD);
	assert.match(field, /current && role === "owner" \?/);
	assert.match(field, /if \(!currentId \|\| role !== "owner"\) return;/);
	assert.match(field, /const editable = canEditStoryline\(role\);/);
	assert.match(field, /disabled=\{!editable \|\| busy\}/);
});

test("a bound id missing from the list reads as missing", () => {
	const field = read(FIELD);

	// Without its own option the <select> falls back to whichever storyline
	// sorts first, so a deleted binding would display a real but wrong name.
	assert.match(field, /currentId && !current \?/);
	assert.match(field, /<option value=\{currentId\}>\{t\("unavailable"\)\}<\/option>/);
	assert.match(
		read("lib/i18n/messages/en/inspectorSections.json"),
		/"unavailable": "Unavailable storyline"/,
	);
	// Rename and delete both need a row to act on, so they key off `current`.
	assert.match(field, /\{current \? \(\n\t\t\t\t<input/);
});

test("Generate Video loads the selected storyline instead of keeping the last pack", () => {
	const body = read(MODAL_BODY);
	assert.match(body, /beginPackSwitch/);
	assert.match(body, /packEpochRef/);
	assert.match(body, /epoch !== packEpochRef\.current/);
	assert.match(body, /void loadStoryline\(s\.id\)/);
	assert.match(body, /deleteStorylineById/);
	assert.match(body, /removedSceneIdsRef/);
	assert.match(
		body,
		/beginPackSwitch\(\);\n\t\tconst wasCurrent/,
		"delete must cancel the pending save before DELETE, or the chip comes back",
	);
	const create = body.slice(body.indexOf("const createStoryline"));
	assert.doesNotMatch(
		create.slice(0, create.indexOf("const pinStoryline")),
		/scenes: scenes\.map\(scenePayload\)/,
		"+ must open a blank storyline; fork is the copy path",
	);
});

test("the Inspector's storyline field lists and opens storylines kept on this device (a guest's, or an account's on a device-only pipeline)", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync("packages/actioneditor-editor/editor/inspector/StorylineField.tsx", "utf8");
	assert.match(src, /localStorylineFetch\("\/api\/storylines"/, "the kept ones are listed");
	assert.match(src, /if \(getEditorHost\(\)\.libraries\.account\) \{\s*const res = await fetch\("\/api\/storylines"/, "an account's own are added");
	assert.equal((src.match(/storylineFetch\(\s*`\/api\/storylines\/\$\{encodeURIComponent/g) ?? []).length, 3, "open, delete and rename go where the storyline is kept");
	assert.match(src, /\(keptHere \? localStorylineFetch : fetch\)\("\/api\/storylines"/, "a new one is made next to a kept one");
	assert.equal((src.match(/[^.\w]fetch\(/g) ?? []).length, 1, "the account list is the only direct server call");
});
