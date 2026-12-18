/**
 * Account Data import and the settings it must combine, not overwrite
 * (importedLocalStorageValue in services/account-data/catalog.ts). An import
 * once replaced the local template list with the file's, so every template
 * the file did not have dropped out of the menu.
 *
 * Run with: tsx test/account-data-import-settings.test.ts
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	exportableLocalStorageKey,
	importedLocalStorageValue,
	LAST_OWN_TEMPLATE_KEY,
	LOCAL_TEMPLATE_INDEX_KEY,
} from "../packages/actioneditor-editor/services/account-data/catalog";

const root = path.resolve(import.meta.dirname, "..");

test("the key names match the files that own them", () => {
	assert.match(readFileSync(path.join(root, "lib/editor/session.ts"), "utf8"), new RegExp(`GUEST_PROJECTS_KEY = "${LOCAL_TEMPLATE_INDEX_KEY}"`));
	assert.match(
		readFileSync(path.join(root, "packages/actioneditor-editor/services/local-projects.ts"), "utf8"),
		new RegExp(`LAST_OWN_SAVE_KEY = "${LAST_OWN_TEMPLATE_KEY}"`),
	);
});

test("the template list keeps this browser's templates and adds the file's", () => {
	const here = JSON.stringify([
		{ id: "local_a", name: "Rutland", updatedAt: 300, savedToAccountId: null },
		{ id: "local_shared", name: "Old name", updatedAt: 100, savedToAccountId: null },
	]);
	const file = JSON.stringify([
		{ id: "local_b", name: "Untitled template", updatedAt: 200, savedToAccountId: null },
		{ id: "local_shared", name: "New name", updatedAt: 400, savedToAccountId: null },
	]);
	const merged = JSON.parse(importedLocalStorageValue(LOCAL_TEMPLATE_INDEX_KEY, here, file)) as { id: string; name: string }[];
	assert.deepEqual(
		merged.map((r) => `${r.id}:${r.name}`),
		["local_shared:New name", "local_a:Rutland", "local_b:Untitled template"],
	);
});

test("a newer entry here is not replaced by an older one in the file", () => {
	const here = JSON.stringify([{ id: "local_x", name: "Edited since", updatedAt: 900 }]);
	const file = JSON.stringify([{ id: "local_x", name: "At export", updatedAt: 500 }]);
	const [only] = JSON.parse(importedLocalStorageValue(LOCAL_TEMPLATE_INDEX_KEY, here, file));
	assert.equal(only.name, "Edited since");
});

test("a broken list on either side does not lose the other", () => {
	const file = JSON.stringify([{ id: "local_b", updatedAt: 1 }]);
	assert.deepEqual(JSON.parse(importedLocalStorageValue(LOCAL_TEMPLATE_INDEX_KEY, "{not json", file)), [{ id: "local_b", updatedAt: 1 }]);
	assert.deepEqual(JSON.parse(importedLocalStorageValue(LOCAL_TEMPLATE_INDEX_KEY, null, file)), [{ id: "local_b", updatedAt: 1 }]);
	const here = JSON.stringify([{ id: "local_a", updatedAt: 1 }]);
	assert.deepEqual(JSON.parse(importedLocalStorageValue(LOCAL_TEMPLATE_INDEX_KEY, here, "[]")), [{ id: "local_a", updatedAt: 1 }]);
});

test("the next visit keeps opening this browser's template", () => {
	assert.equal(importedLocalStorageValue(LAST_OWN_TEMPLATE_KEY, "local_here", "local_file"), "local_here");
	assert.equal(importedLocalStorageValue(LAST_OWN_TEMPLATE_KEY, null, "local_file"), "local_file");
});

test("a tab's browser AI report never goes in the file", () => {
	assert.match(readFileSync(path.join(root, "lib/browser-ai/realm-sync.ts"), "utf8"), /REALM_REPORT_KEY = "ec-ai:v1:report:"/);
	assert.equal(exportableLocalStorageKey("ec-ai:v1:report:r_mxst41pd_gzpz9l"), false);
	assert.equal(exportableLocalStorageKey("ec-ai:shared-worker"), true);
	assert.equal(exportableLocalStorageKey("openreel-ui-preferences"), true);
});

test("other settings take the file's value", () => {
	assert.equal(importedLocalStorageValue("openreel-ui-preferences", '{"a":1}', '{"a":2}'), '{"a":2}');
});
