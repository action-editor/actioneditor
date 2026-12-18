/**
 * A plugin's own saved values (lib/desktop/plugin-storage.ts): what may be
 * saved, under what name, and the 5 MB limit.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	isPluginStorageKey,
	PLUGIN_STORAGE_MAX_KEYS,
	parsePluginStorage,
	pluginStorageDelete,
	pluginStorageGet,
	pluginStorageSet,
	serializePluginStorage,
} from "../lib/desktop/plugin-storage";

test("a name is 1 to 200 characters and never one that reaches the object's own workings", () => {
	assert.equal(isPluginStorageKey("runs"), true);
	assert.equal(isPluginStorageKey("a".repeat(200)), true);
	assert.equal(isPluginStorageKey("a".repeat(201)), false);
	assert.equal(isPluginStorageKey(""), false);
	assert.equal(isPluginStorageKey(7), false);
	for (const name of ["__proto__", "constructor", "prototype"]) assert.equal(isPluginStorageKey(name), false);
});

test("a missing, damaged or wrong-shaped file is an empty store", () => {
	for (const text of [null, undefined, "", "{", "[1,2]", '"text"', "7"]) assert.deepEqual({ ...parsePluginStorage(text) }, {});
	assert.deepEqual({ ...parsePluginStorage('{"runs":3,"__proto__":{"x":1}}') }, { runs: 3 });
});

test("set, get and delete round-trip through the file's text", () => {
	const empty = parsePluginStorage(null);
	const set = pluginStorageSet(empty, "runs", 3);
	assert.ok(set.ok);
	const read = parsePluginStorage(set.text);
	assert.deepEqual(pluginStorageGet(read, "runs"), { ok: true, value: 3 });
	assert.deepEqual(pluginStorageGet(read, "never"), { ok: true, value: null });
	// The store handed in is not changed.
	assert.deepEqual({ ...empty }, {});
	const gone = pluginStorageDelete(read, "runs");
	assert.ok(gone.ok && gone.changed);
	assert.equal(gone.text, "{}");
	const again = pluginStorageDelete(gone.values, "runs");
	assert.ok(again.ok && !again.changed);
});

test("a value is what JSON can hold, and comes back as JSON made it", () => {
	const empty = parsePluginStorage(null);
	const set = pluginStorageSet(empty, "v", { when: new Date(0), list: [1, undefined], skip: undefined });
	assert.ok(set.ok);
	assert.deepEqual(set.values.v, { when: "1970-01-01T00:00:00.000Z", list: [1, null] });
	for (const value of [undefined, () => 1, Symbol("x"), 10n]) assert.equal(pluginStorageSet(empty, "v", value).ok, false);
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	assert.equal(pluginStorageSet(empty, "v", loop).ok, false);
	assert.deepEqual(pluginStorageSet(empty, "v", null).ok, true);
});

test("a bad name is refused by every call", () => {
	const empty = parsePluginStorage(null);
	assert.equal(pluginStorageGet(empty, "").ok, false);
	assert.equal(pluginStorageSet(empty, "__proto__", 1).ok, false);
	assert.equal(pluginStorageDelete(empty, 5).ok, false);
});

test("the size limit is on everything the plugin has saved, in bytes", () => {
	const empty = parsePluginStorage(null);
	const first = pluginStorageSet(empty, "a", "x".repeat(60), 100);
	assert.ok(first.ok);
	const second = pluginStorageSet(first.values, "b", "y".repeat(60), 100);
	assert.equal(second.ok, false);
	assert.match(second.ok ? "" : second.error, /Delete something first/);
	// Replacing a value frees what it held.
	assert.equal(pluginStorageSet(first.values, "a", "z".repeat(70), 100).ok, true);
	// Three bytes each in UTF-8: 40 of them do not fit in 100 bytes though they are 40 characters.
	assert.equal(pluginStorageSet(empty, "a", "€".repeat(40), 100).ok, false);
	assert.equal(pluginStorageSet(empty, "a", "€".repeat(20), 100).ok, true);
});

test("there is a limit on how many values", () => {
	let values = parsePluginStorage(null);
	const all: Record<string, number> = {};
	for (let i = 0; i < PLUGIN_STORAGE_MAX_KEYS; i++) all[`k${i}`] = i;
	values = parsePluginStorage(serializePluginStorage(all));
	assert.equal(pluginStorageSet(values, "one-more", 1).ok, false);
	assert.equal(pluginStorageSet(values, "k0", 99).ok, true);
});
