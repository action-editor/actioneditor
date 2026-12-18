import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isStaleDeployError, reloadOnceForStaleDeploy } from "../lib/util/stale-deploy-reload";

const memory = () => {
	const m = new Map<string, string>();
	return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

test("stale-deploy errors are recognised, ordinary errors are not", () => {
	assert.ok(isStaleDeployError({ name: "ChunkLoadError", message: "Loading chunk 123 failed." }));
	assert.ok(isStaleDeployError(new TypeError("Failed to fetch dynamically imported module: https://x/ae/a.js")));
	assert.ok(!isStaleDeployError(new Error("Cannot read properties of undefined (reading 'id')")));
});

test("reloads once, then shows the error page if the reload did not help", () => {
	const storage = memory();
	let reloads = 0;
	const err = { name: "ChunkLoadError", message: "Loading chunk 9 failed." };
	assert.equal(reloadOnceForStaleDeploy(err, storage, () => reloads++, 1_000), true);
	assert.equal(reloadOnceForStaleDeploy(err, storage, () => reloads++, 5_000), false);
	assert.equal(reloadOnceForStaleDeploy(err, storage, () => reloads++, 120_000), true);
	assert.equal(reloads, 2);
	assert.equal(reloadOnceForStaleDeploy(new Error("boom"), storage, () => reloads++, 999_999), false);
});

test("an editor panel whose code is gone after a publish says so and offers Reload, never reloading by itself", () => {
	const src = readFileSync("packages/actioneditor-editor/ErrorBoundary.tsx", "utf8");
	const panel = src.slice(src.indexOf("const PanelLoadFailed"));
	assert.match(panel, /isStaleDeployError\(error\) \? t\("updated"/);
	assert.match(panel, /onClick=\{\(\) => window\.location\.reload\(\)\}/);
	assert.doesNotMatch(panel, /reloadOnceForStaleDeploy/, "a reload could drop unsaved edits and lock the keys");
	assert.doesNotMatch(src, /Please refresh the page/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const m = JSON.parse(readFileSync(`lib/i18n/messages/${lang}/editorMisc.json`, "utf8")).panelBoundary;
		for (const key of ["updated", "failed", "reload"]) assert.ok(m?.[key], `${lang} panelBoundary.${key}`);
		assert.match(m.updated, /\{name\}/, `${lang} names the panel`);
	}
});
