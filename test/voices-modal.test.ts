/**
 * Voices moved out of Sources and into a modal, beside Generate Image / Video.
 *
 * The picker under Sources was the only place to hear Kokoro, manage clones,
 * and tick which voices a pipeline draws from. Generate Image and Generate
 * Video already left that tab as a button that opens a modal; Voices still
 * sat inline, so the toolbar had no way to reach it and the Sources list
 * stayed long.
 *
 * What has to hold: Generate tabs Image, Video, Voice, then Links (Product Lab
 * lives under Monetization → Products), the modal
 * is the one mount of the picker, every entry point opens that modal rather
 * than keeping a second copy, and the pipeline extras still persist on
 * generation_settings.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const TOOLBAR = "packages/actioneditor-editor/editor/Toolbar.tsx";
const DRAWER = "packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx";
const MODAL = "packages/actioneditor-editor/editor/VoicesPanel.tsx";
const BUTTON = "packages/actioneditor-editor/editor/VoicesButton.tsx";
const STORE = "packages/actioneditor-editor/stores/voices-store.ts";
const SECTION = "packages/actioneditor-editor/editor/PipelineVoicesSection.tsx";

test("Generate tabs Voice after Video; Products sits under Monetization", () => {
	const toolbar = read(TOOLBAR);
	assert.match(toolbar, /title: t\("nav\.generate"\)/);
	assert.match(read("lib/i18n/messages/en/toolbar.json"), /"generate": "Generate"/);
	assert.doesNotMatch(toolbar, /title: "AI Models"/);

	const hub = read("packages/actioneditor-editor/editor/GenerateHubPanel.tsx");
	const image = hub.indexOf('id: "image"');
	const video = hub.indexOf('id: "video"');
	const voice = hub.indexOf('id: "voice"');
	const links = hub.indexOf('id: "links"');
	assert.ok(image > 0 && video > image && voice > video && links > voice);
	assert.equal(hub.indexOf('id: "product"'), -1);
	assert.match(hub, /t\(`tabs\.\$\{item\.label\}`\)/);
	const generateEn = JSON.parse(read("lib/i18n/messages/en/generate.json"));
	assert.deepEqual(generateEn.hub.tabs, { image: "Image", video: "Video", voice: "Voice", links: "Links" });

	const money = read("packages/actioneditor-editor/editor/MonetizationPanel.tsx");
	const clipping = money.indexOf('label: t("tabs.clipping")');
	const affiliate = money.indexOf('label: t("tabs.affiliate")');
	const products = money.indexOf('label: t("tabs.products")');
	assert.ok(affiliate > 0 && products > affiliate && clipping > products);
});

test("the modal is the one mount of the picker", () => {
	const modal = read(MODAL);
	assert.match(modal, /<PipelineVoicesSection/);
	assert.match(modal, /hideHeading/);
	assert.match(modal, /useVoicesStore/);

	assert.match(read(BUTTON), /useVoicesStore\(\(s\) => s\.open\)/);

	const drawer = read(DRAWER);
	assert.match(drawer, /<VoicesButton/);
	assert.doesNotMatch(
		drawer,
		/<PipelineVoicesSection/,
		"two pickers is how the ticks drift apart",
	);
});

test("the pipeline extras still persist on generation_settings", () => {
	const store = read(STORE);
	assert.match(store, /hydrateVoiceIds/);
	assert.match(store, /setVoiceIds/);

	const drawer = read(DRAWER);
	assert.match(
		drawer,
		/voiceIds: pipelineVoiceIds,/,
		"the drawer autosave still writes the extras so a sibling settings edit cannot drop them",
	);
	assert.match(drawer, /useVoicesStore\(\(s\) => s\.voiceIds\)/);

	const modal = read(MODAL);
	assert.match(modal, /generationSettings: \{ voiceIds \}/);
	assert.match(
		modal,
		/pendingSaveRef/,
		"closing the modal has to flush a tick that has not been sent yet",
	);

	assert.match(read(SECTION), /hideHeading/);
});

test("Choose from Sources stays inside Voices instead of a second overlay", () => {
	const clones = read(
		"packages/actioneditor-editor/editor/inspector/ClonedVoicesSection.tsx",
	);
	assert.match(clones, /embedded=\{layout === "library"\}/);
	assert.match(clones, /embedded[\s\S]{0,80}title=\{t\("addSamplesTo", \{ name: libraryForVoice\.name \}\)\}/);
	assert.equal(
		JSON.parse(read("lib/i18n/messages/en/generate.json")).voices.cloned.addSamplesTo,
		"Add samples to {name}",
	);

	const picker = read("packages/actioneditor-editor/editor/LibraryFilePicker.tsx");
	assert.match(picker, /embedded\?: boolean/);
	assert.match(
		picker,
		/if \(embedded\) return card/,
		"a Dialog's body pointer-events:none would freeze a portaled picker",
	);

	const portal = read(
		"packages/actioneditor-editor/editor/editor-modal-portal.tsx",
	);
	assert.match(
		portal,
		/EDITOR_PICKER_OVERLAY_CLASS[\s\S]*pointer-events-auto/,
		"leftover stacked pickers still have to receive clicks on body",
	);
});

test("the unit chain lists this file", () => {
	assert.match(
		read("package.json"),
		/test\/voices-modal\.test\.ts/,
		"the unit chain is enumerated by hand, so an unlisted test never runs",
	);
});

test("a line spoken under Say something can be saved to the Media Library or downloaded", () => {
	const section = read(SECTION);
	// The take is kept, so saving does not speak the line again.
	assert.match(section, /setTake\(\{ blob, url, voiceId: speakVoice, text: line, duration, mediaId: null \}\)/);
	// Saved like an imported file: into the project, and kept with it.
	assert.match(section, /await importMedia\(file\)/);
	assert.match(section, /persistImportedMedia\(result\.actionId, file\)/);
	assert.match(section, /t\("saveToLibrary"\)/);
	assert.equal(
		JSON.parse(read("lib/i18n/messages/en/generate.json")).voices.pipeline.saveToLibrary,
		"Save to library",
	);
	// A download is an <a download> click, which the desktop artifact saves to Downloads.
	assert.match(section, /a\.download = takeFileName\(take\)/);
	// Named by voice and line: "Heart - Test this.wav".
	assert.match(section, /return `\$\{voice\} - \$\{words \|\| "line"\}\.wav`;/);
});
