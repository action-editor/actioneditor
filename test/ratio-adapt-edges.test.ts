import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sizeKeyFromPixels } from "../lib/bulk-generate/row-templates";
import {
	effectiveOutputQuality,
	ratioDimensions,
	resolveGenerateRatios,
} from "../packages/actioneditor-editor/editor/generate/ratio-dimensions";
import {
	persistDrawerTab,
	readPersistedDrawerTab,
} from "../packages/actioneditor-editor/editor/pipeline-drawer-tab";

const memory = new Map<string, string>();
(globalThis as { sessionStorage?: Storage }).sessionStorage = {
	getItem: (key: string) => memory.get(key) ?? null,
	setItem: (key: string, value: string) => {
		memory.set(key, value);
	},
	removeItem: (key: string) => {
		memory.delete(key);
	},
	clear: () => memory.clear(),
	key: (i: number) => [...memory.keys()][i] ?? null,
	get length() {
		return memory.size;
	},
} as Storage;

test("sizeKeyFromPixels reduces pixels to a slot id", () => {
	assert.equal(sizeKeyFromPixels(1000, 1500), "2:3");
	assert.equal(sizeKeyFromPixels(800, 1200), "2:3");
	assert.equal(sizeKeyFromPixels(1920, 1080), "16:9");
	assert.equal(sizeKeyFromPixels(1080, 1920), "9:16");
});

test("ratioDimensions quality-scales custom ids and never emits 0×0", () => {
	const custom = ratioDimensions("2:3", "1080p");
	assert.ok(custom);
	assert.equal(custom.width > 0, true);
	assert.equal(custom.height > 0, true);
	assert.equal(Math.abs(custom.width / custom.height - 2 / 3) < 0.02, true);

	const portrait = ratioDimensions("9:16", "1080p");
	assert.ok(portrait);
	assert.equal(portrait.width, 1080);
	assert.equal(portrait.height, 1920);

	const auto = ratioDimensions("2:3", "auto");
	assert.ok(auto && auto.width > 0 && auto.height > 0);
	assert.equal(effectiveOutputQuality("auto"), "1080p");

	const resolved = resolveGenerateRatios(["2:3", "not-a-ratio"], "auto");
	assert.equal(resolved.every((r) => r.width > 0 && r.height > 0), true);
});

test("persist drawer tab round-trips", () => {
	persistDrawerTab("pipe_test", "generate");
	assert.equal(readPersistedDrawerTab("pipe_test"), "generate");
	persistDrawerTab("pipe_test", "sources");
	assert.equal(readPersistedDrawerTab("pipe_test"), "sources");
});

test("host opens existing templates in place", () => {
	const src = readFileSync(
		join(
			process.cwd(),
			"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
		),
		"utf8",
	);
	assert.match(src, /openExistingInPlace/);
	assert.match(src, /loadTemplateIntoStore/);
	assert.match(src, /showInAddress\(context, meta\.id, guest \? "replaceState" : "pushState"\)/);
	const openFn = src.match(
		/const handleOpenTemplate = useCallback[\s\S]*?\[saveBeforeLeaving, openExistingInPlace\]/,
	);
	assert.ok(openFn);
	assert.match(openFn[0], /openExistingInPlace/);
	assert.doesNotMatch(openFn[0], /window\.location\.href/);
});
