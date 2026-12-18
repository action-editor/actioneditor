/**
 * Local motion moved into Generate Video, beside the cloud path.
 *
 * The browser I2V panel was mounted in exactly one place — an Assets → AI Gen
 * card — which made the only local video generator in the product the one
 * capability you could not reach from the modal named Generate Video. The
 * library's own "Local motion" button could not even hand it the image: it
 * opened the tab and told the user to find the file again in a dropdown.
 *
 * What has to hold: the modal offers both paths, the panel is mounted once,
 * every entry point opens the modal rather than the old tab, and an entry point
 * that started from a still passes that still through.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const gone = (p: string) => !existsSync(join(ROOT, p));

const MODAL = "packages/actioneditor-editor/editor/GenerateVideoPanel.tsx";
const PANEL = "packages/actioneditor-editor/editor/browser-i2v/BrowserI2VPanel.tsx";
const STORE = "packages/actioneditor-editor/stores/generate-video-store.ts";
const ASSETS =
	"packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx";

test("Generate Video offers Storyline and Local", () => {
	const modal = read(MODAL);

	assert.match(modal, /id: "storyline"[\s\S]*id: "interview"[\s\S]*id: "local"/);
	assert.match(modal, /id: "storyline"/);
	assert.match(modal, /id: "local"/);
	assert.match(modal, /<StreetInterviewPanel/);
	assert.match(modal, /<BrowserI2VPanel/);
	assert.match(modal, /<PipelineAiContentSection/);

	// The tab is never hidden by what the machine can run. Since SD-Turbo left
	// (2026-11-21) Local is a camera drift drawn with no model, so there is
	// nothing a machine could lack: no WebGPU check, no probe for weights, no
	// download to consent to.
	assert.doesNotMatch(modal, /localSupported/, "Local is offered on every machine");
	const panel = read(PANEL);
	assert.match(panel, /type Status = "ready" \| "running" \| "error";/);
	assert.match(panel, /useState<Status>\("ready"\)/, "ready on open: nothing to check or load first");
	const panelCopy = read("lib/i18n/messages/en/editorMisc.json");
	assert.match(panelCopy, /drawn in this tab with no model/);
	assert.doesNotMatch(
		panel,
		/WebGPU|navigator\.gpu|consent|resolveI2VBase|neural|unsupported|SD-Turbo/i,
		"the panel has no WebGPU check, model probe or download consent left",
	);
	assert.match(panel, /await generateI2V\(/);
	assert.match(panel, /toast\.success\(t\("readyTitle"\), t\("readyBody"\)\)/);
	assert.match(panelCopy, /Added a camera-drift WebM/);
});

test("the panel is mounted once, in the modal", () => {
	// Two mounts would be two places to fix anything wrong with it, and two
	// library slots for one result.
	assert.ok(
		gone("packages/actioneditor-editor/editor/AIGenTab.tsx"),
		"the leftover AI Gen rail is gone, so it cannot remount the panel",
	);
	assert.doesNotMatch(read(ASSETS), /motion-i2v/);
});

test("every local-motion entry point opens the modal", () => {
	const assets = read(ASSETS);
	assert.match(assets, /mode: "local", localStillMediaId: item\.id/);
	// The old flow could not hand the image over, so it asked the user to find
	// it a second time.
	assert.doesNotMatch(assets, /from the library dropdown/);
});

test("a still handed to the modal is the one the panel starts on", () => {
	const modal = read(MODAL);
	assert.match(modal, /initialMediaId=\{localStillMediaId \?\? undefined\}/);

	const panel = read(PANEL);
	assert.match(panel, /initialMediaId\?: string/);
	assert.match(panel, /void pickRef\.current\(initialMediaId\)/);
	assert.match(
		panel,
		/\}, \[initialMediaId\]\);/,
		"re-running on a new library array would drag the pick back to this still",
	);
});

test("the library picker reads bytes that are not in memory", () => {
	const panel = read(PANEL);

	// `item.blob` is null for everything a reopened project loaded from storage,
	// which is most of the library — the old filter hid those rows entirely.
	assert.match(panel, /item\.blob \?\? \(await loadMediaBlob\(mediaId\)\)/);
	assert.doesNotMatch(
		panel,
		/m\.type === "image" && m\.blob/,
		"filtering on an in-memory blob is what made the list look empty",
	);
});

test("Generate Video hosts pickers and Generate Image in the same modal", () => {
	const modal = read(MODAL);
	const body = read(
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
	);
	const compose = read(
		"packages/actioneditor-editor/editor/ComposeStillSection.tsx",
	);
	const image = read(
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
	);
	const share = read(
		"packages/actioneditor-editor/editor/StorylineShareModal.tsx",
	);
	const local = read(PANEL);

	assert.match(
		modal,
		/GENERATE_VIDEO_IMAGE_HOST_ID/,
		"Generate start/end must land in this card, not a second Dialog",
	);
	// Generate Image writes from text or from references; its Local tab went
	// with the in-tab picture model (2026-11-21).
	assert.match(image, /type GenMode = "text" \| "refs";/);
	assert.match(image, /createPortal/);
	assert.match(image, /videoOpen && !embedHost/);
	assert.doesNotMatch(
		body,
		/EDITOR_PICKER_OVERLAY_CLASS/,
		"Choose from Sources must not open a second overlay",
	);
	assert.match(body, /embedded/);
	assert.match(compose, /embedded/);
	assert.match(
		compose,
		/const \[open, setOpen\] = useState\(false\)/,
		"Compose still starts collapsed so the scene builder is the first thing you see",
	);
	assert.match(compose, /aria-expanded=\{open\}/);
	assert.match(share, /embedded/);
	assert.doesNotMatch(
		body,
		/fixed inset-0 z-50/,
		"still preview must stay in the card",
	);
	const attachBlocks = body.split("<LibraryFileAttachButtons");
	assert.ok(attachBlocks.length >= 2);
	for (const block of attachBlocks.slice(1)) {
		assert.match(block, /embedded/, "Choose from Sources expands in Generate Video");
	}

	// Local used to be a raw <input type="file">. Sources (and upload) have to
	// live in this card the same way Storyline hops do — a second overlay
	// cannot be clicked inside the Dialog.
	assert.match(modal, /sourceFiles=\{sourceFiles\}/);
	assert.match(local, /<LibraryFileAttachButtons/);
	assert.match(local, /embedded/);
	assert.match(local, /fileFromStillUrl/);
	assert.doesNotMatch(local, /EDITOR_PICKER_OVERLAY_CLASS/);
	assert.doesNotMatch(
		local,
		/<input[\s\S]*type="file"/,
		"the file input is inside LibraryFileAttachButtons, not a second picker",
	);
});

test("a plain open lands on Storyline", () => {
	const store = read(STORE);

	// The toolbar button means "make a video", not "carry on where I was".
	// Storyline for an account; a guest's videos are made on this device, or
	// on their own GPU machine when one is connected for it.
	assert.match(store, /mode: opts\?\.mode \?\? \(!getEditorHost\(\)\.compute\.cloud \? \(machineForJobs\(\) \? "machine" : "local"\) : "storyline"\)/);
	assert.match(store, /localStillMediaId: opts\?\.localStillMediaId \?\? null/);

	// Every existing caller passes nothing, so the option has to be optional.
	assert.match(store, /open: \(opts\?: OpenOptions\) => void;/);
	for (const caller of [
		"packages/actioneditor-editor/editor/GenerateHubPanel.tsx",
		"packages/actioneditor-editor/editor/GenerateVideoButton.tsx",
	]) {
		assert.match(read(caller), /open(GenerateVideo)?\(\)/);
	}
});

test("the left rail is gone; leftover AI Gen buttons were retargeted", () => {
	for (const path of [
		"packages/actioneditor-editor/editor/AIGenTab.tsx",
		"packages/actioneditor-editor/editor/AssetsPanel.tsx",
		"packages/actioneditor-editor/editor/inspector/MergeFieldsPanel.tsx",
	]) {
		assert.ok(gone(path), `${path} should be gone`);
	}

	const trackAdd = read(
		"packages/actioneditor-editor/editor/timeline/TrackAddButton.tsx",
	);
	assert.match(trackAdd, /openInspectorSection\("scene3d-properties"\)/);
	assert.doesNotMatch(trackAdd, /openreel:navigate-ai-tab/);

	const captionsLane = read(
		"packages/actioneditor-editor/editor/timeline/CaptionsLane.tsx",
	);
	assert.doesNotMatch(captionsLane, /openreel:navigate-ai-tab/);

	// Captions do not go to the Inspector from the timeline at all — the source
	// picker is right there. See test/auto-captions-audio.test.ts.
	assert.match(captionsLane, /<TrackCaptionButton track=\{track\}/);

	// Generate SVG went with OmniSVG (2026-11-20).
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/Toolbar.tsx"), /GenerateSvgPanel/);
});
