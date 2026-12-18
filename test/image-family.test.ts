/**
 * Image families: the table both ways, legacy tag mapping, and the box's
 * marker > env > tag precedence (lib/fleet/image-family.ts,
 * workers/ai-image-video/src/image-family.mjs).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn } from "./helpers/schema-sql";
import {
	IMAGE_FAMILIES,
	IMAGE_FAMILY_NAMES,
	familyFromTag,
	familyImageRef,
	familyShaTag,
	isFamilyShaTag,
	machineFamily,
	parseImageFamily,
} from "../lib/fleet/image-family";
import {
	detectImageFamily,
	detectImageTag,
	familyFromTag as boxFamilyFromTag,
	resolveImageFamily,
} from "../workers/ai-image-video/src/image-family.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("four families, each with its own package, floating tag, sha prefix and pin", () => {
	assert.deepEqual(IMAGE_FAMILY_NAMES, ["ai-image-video", "browser-editor", "vision", "transcribe"]);
	const pkgs = new Set(IMAGE_FAMILY_NAMES.map((f) => IMAGE_FAMILIES[f].pkg));
	assert.equal(pkgs.size, 4);
	for (const f of IMAGE_FAMILY_NAMES) {
		const spec = IMAGE_FAMILIES[f];
		assert.ok(spec.shaPrefix.startsWith(spec.floating), `${f} sha prefix starts with its floating tag`);
		assert.ok(spec.pin.endsWith("-image.json"), `${f} pin name`);
	}
	assert.equal(IMAGE_FAMILIES["ai-image-video"].provider, "clore");
	assert.equal(IMAGE_FAMILIES.vision.provider, "salad");
});

test("legacy tags map to families, sha suffixes included", () => {
	const cases: Array<[string, string | null]> = [
		["browser-editor", "browser-editor"],
		["browser-editor-sha-d0fdd00", "browser-editor"],
		["BROWSER-EDITOR-LIGHT", "browser-editor"],
		["browser-editor-light-sha-1234567", "browser-editor"],
		["browser-editor-vision", "vision"],
		["browser-editor-vision-sha-abcdef0", "vision"],
		["clore", "ai-image-video"],
		["clore-sha-aa60818", "ai-image-video"],
		["ai-image-video-sha-aa60818", "ai-image-video"],
		["transcribe", "transcribe"],
		["transcribe-sha-0000000", "transcribe"],
		["vision-sha-0000000", "vision"],
		["lightning-gpu", null],
		["", null],
	];
	for (const [tag, want] of cases) {
		assert.equal(familyFromTag(tag), want, tag);
		assert.equal(boxFamilyFromTag(tag), want, `box ${tag}`);
	}
	assert.equal(familyFromTag(null), null);
});

test("machineFamily reads the column first and the tag second", () => {
	assert.equal(machineFamily({ imageFamily: "vision", imageTag: "browser-editor" }), "vision");
	assert.equal(machineFamily({ imageFamily: null, imageTag: "clore-sha-1234567" }), "ai-image-video");
	assert.equal(machineFamily({ imageTag: "lightning-cpu" }), null);
	assert.equal(parseImageFamily(" Browser-Editor "), "browser-editor");
	assert.equal(parseImageFamily("comfy"), null);
});

test("image refs and sha tags follow the table", () => {
	assert.equal(
		familyImageRef("ghcr.io/contentrewardsai", "ai-image-video"),
		"ghcr.io/contentrewardsai/action-editor-ai-image-video:ai-image-video",
	);
	assert.equal(
		familyImageRef("ghcr.io/contentrewardsai/", "browser-editor", "browser-editor-sha-d0fdd00"),
		"ghcr.io/contentrewardsai/action-editor-browser-editor:browser-editor-sha-d0fdd00",
	);
	assert.equal(familyShaTag("vision", "ABCDEF0123456789"), "vision-sha-abcdef0");
	assert.ok(isFamilyShaTag("browser-editor", "browser-editor-sha-d0fdd00"));
	assert.ok(!isFamilyShaTag("browser-editor", "browser-editor"));
	assert.ok(!isFamilyShaTag("browser-editor", "browser-editor-light-sha-d0fdd00"));
	assert.ok(!isFamilyShaTag("ai-image-video", "clore-sha-d0fdd00"));
});

test("the box reads the marker file, then the order env, then the tag", () => {
	assert.equal(resolveImageFamily({ markerFamily: "vision", envFamily: "browser-editor", tag: "clore" }), "vision");
	assert.equal(resolveImageFamily({ markerFamily: "", envFamily: "browser-editor", tag: "clore-sha-1" }), "browser-editor");
	// The rental bug: a Comfy pin tag in the order env on a browser-editor image.
	assert.equal(resolveImageFamily({ markerFamily: "browser-editor", envFamily: undefined, tag: "clore-sha-aa60818" }), "browser-editor");
	assert.equal(resolveImageFamily({ markerFamily: undefined, envFamily: undefined, tag: "browser-editor-sha-d0fdd00" }), "browser-editor");
	assert.equal(resolveImageFamily({ markerFamily: "comfy", envFamily: "nope", tag: "" }), null);

	const dir = mkdtempSync(join(tmpdir(), "image-family-"));
	try {
		const familyFile = join(dir, "image-family");
		const tagFile = join(dir, "image-tag");
		const files = { familyFile, tagFile };
		assert.equal(detectImageFamily({ WORKER_IMAGE_TAG: "clore-sha-1234567" }, files), "ai-image-video");
		assert.equal(detectImageTag({ WORKER_IMAGE_TAG: "Clore-SHA-1234567" }, files), "clore-sha-1234567");
		writeFileSync(familyFile, "browser-editor\n");
		writeFileSync(tagFile, "browser-editor-sha-d0fdd00\n");
		assert.equal(detectImageFamily({ WORKER_IMAGE_TAG: "clore-sha-1234567", WORKER_IMAGE_FAMILY: "vision" }, files), "browser-editor");
		assert.equal(detectImageTag({ WORKER_IMAGE_TAG: "clore-sha-1234567" }, files), "browser-editor-sha-d0fdd00");
		writeFileSync(familyFile, "garbage\n");
		assert.equal(detectImageFamily({ WORKER_IMAGE_FAMILY: "transcribe" }, files), "transcribe");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("every image bakes its family marker and the sha tag file", () => {
	const want: Array<[string, string]> = [
		["workers/ai-image-video/Dockerfile", "ai-image-video"],
		["workers/browser-editor/Dockerfile", "browser-editor"],
	];
	for (const [file, family] of want) {
		const text = read(file);
		assert.match(text, new RegExp(`echo ${family} > /opt/ec/image-family`), `${file} family marker`);
		assert.match(text, /"\$WORKER_IMAGE_TAG" > \/opt\/ec\/image-tag/, `${file} tag file`);
	}
	for (const wf of ["build-browser-editor"]) {
		const text = read(`.github/workflows/${wf}.yml`);
		assert.match(text, /WORKER_IMAGE_TAG=[a-z-]+-sha-\$\{\{ steps\.pin\.outputs\.short \}\}/, `${wf} passes the sha tag`);
	}
	// The browser-editor image no longer hard-codes the floating tag as an env.
	assert.doesNotMatch(read("workers/browser-editor/Dockerfile"), /ENV[^\n]*WORKER_IMAGE_TAG=browser-editor/);
});

test("the heartbeat reports the family and the registry exposes it", () => {
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /params\.set\("family", config\.family\)/);
	// Written through heartbeatIdentityColumns, which keeps a user's own machine what it is.
	assert.match(read("lib/fleet/worker-heartbeat.ts"), /Object\.assign\(row, identity\.columns\)/);
	assert.match(read("lib/fleet/machine-owner.ts"), /columns\.image_family = reported\.family/);
	assert.match(read("lib/fleet/registry.ts"), /imageFamily:/);
	assert.equal(schemaColumn("worker_instances", "image_family"), '"image_family" "text"');
});
