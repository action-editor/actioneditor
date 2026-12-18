/**
 * Settings → Preset packs: what the screen works out before it draws
 * (lib/presets/pack-review.ts) and what it asks of storage
 * (lib/presets/installed-packs.ts): the review of a file, replacing a pack of
 * the same id, and a plugin's pack, which is listed but never saved or removed
 * from here.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { filterPresetRegistry } from "@actioneditor/core/video/filter-presets";
import {
	addPresetPack,
	INSTALLED_PRESET_PACKS_KEY,
	loadInstalledPresetPacks,
	removePresetPack,
	replacePresetPack,
} from "../lib/presets/installed-packs";
import {
	installPresetPack,
	isPluginPresetPack,
	listInstalledPresetPacks,
	onPresetPacksChanged,
	parsePresetPack,
	PRESET_PACK_FAMILIES,
	PRESET_PACK_MAX_BYTES,
	type PresetPack,
	presetPackOwner,
	uninstallPresetPack,
} from "../lib/presets/pack";
import {
	findReplacedPresetPack,
	PRESET_PACK_MAX_MEGABYTES,
	PRESET_PACK_REVIEW_FAMILIES,
	presetPackFileTooLarge,
	reviewPresetPackFile,
	summarizePresetPack,
} from "../lib/presets/pack-review";
import { SETTINGS_TAB_IDS } from "../packages/actioneditor-editor/editor/builtin-parts";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

const look = (id: string, name: string) => ({
	id,
	name,
	category: "vintage",
	effects: [{ type: "contrast", params: { value: 1.1 } }],
});
const pip = (id: string, name: string) => ({ id, name, kind: "corner", position: { x: 0, y: 0.3 }, scale: { x: 0.25, y: 0.25 } });

const file = (over: Record<string, unknown> = {}) => ({
	packVersion: 1,
	id: "acme.looks",
	name: "Acme Looks",
	author: "Acme",
	version: "1.0.0",
	description: "Looks by Acme",
	filterLooks: [look("one", "One"), look("two", "Two"), look("three", "Three"), look("four", "Four"), look("five", "Five")],
	pipPresets: [pip("low", "Low")],
	...over,
});

const parsed = (json: unknown): PresetPack => {
	const result = parsePresetPack(json);
	assert.ok(result.ok, result.ok ? "" : result.error);
	return result.pack;
};

const memory = () => {
	const kept = new Map<string, string>();
	return {
		kept,
		getItem: (k: string) => kept.get(k) ?? null,
		setItem: (k: string, v: string) => void kept.set(k, v),
		removeItem: (k: string) => void kept.delete(k),
	};
};
const savedIds = (storage: ReturnType<typeof memory>): string[] =>
	(JSON.parse(storage.kept.get(INSTALLED_PRESET_PACKS_KEY) ?? "[]") as { id: string }[]).map((p) => p.id);

// ── the review ──────────────────────────────────────────────────────────────

{
	assert.deepEqual([...PRESET_PACK_REVIEW_FAMILIES].sort(), [...PRESET_PACK_FAMILIES].sort(), "the screen lists every family of a pack");

	const summary = summarizePresetPack(parsed(file()));
	assert.equal(summary.id, "acme.looks");
	assert.equal(summary.name, "Acme Looks");
	assert.equal(summary.version, "1.0.0");
	assert.equal(summary.author, "Acme");
	assert.equal(summary.description, "Looks by Acme");
	assert.equal(summary.owner, "acme");
	assert.equal(summary.fromPlugin, false);
	assert.equal(summary.total, 6);
	// Only the families that have something, in the screen's order.
	assert.deepEqual(summary.families.map((f) => [f.family, f.count]), [["filterLooks", 5], ["pipPresets", 1]]);
	const looks = summary.families[0];
	assert.deepEqual(looks.sample, ["One", "Two", "Three"], "the first few names");
	assert.equal(looks.more, 2);
	assert.deepEqual(looks.names, ["One", "Two", "Three", "Four", "Five"], "all of them for the expanded list");
	assert.deepEqual(summary.families[1].sample, ["Low"]);
	assert.equal(summary.families[1].more, 0);
	assert.equal(summarizePresetPack(parsed(file({ description: undefined }))).description, "");
}

// The sample pack the screen links to is a pack this build takes, with every family in it.
{
	const sample = reviewPresetPackFile(read("public/samples/preset-pack-sample.json"), []);
	assert.ok(sample.ok, sample.ok ? "" : JSON.stringify(sample));
	assert.equal(sample.summary.families.length, PRESET_PACK_FAMILIES.length);
	assert.equal(sample.replaces, null);
	assert.match(read("packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx"), /"\/samples\/preset-pack-sample\.json"/);
}

// ── a file that is refused ──────────────────────────────────────────────────

{
	assert.equal(PRESET_PACK_MAX_MEGABYTES, 2);
	assert.equal(presetPackFileTooLarge(PRESET_PACK_MAX_BYTES), false);
	assert.equal(presetPackFileTooLarge(PRESET_PACK_MAX_BYTES + 1), true);
	assert.deepEqual(reviewPresetPackFile(" ".repeat(PRESET_PACK_MAX_BYTES + 1), []), { ok: false, reason: "too-large" });

	// The parser's own sentence comes through unchanged.
	assert.deepEqual(reviewPresetPackFile("{ not json", []), { ok: false, reason: "invalid", error: "The pack is not valid JSON." });
	const unknown = reviewPresetPackFile(JSON.stringify(file({ scripts: [] })), []);
	assert.deepEqual(unknown, { ok: false, reason: "invalid", error: 'pack has an unknown field "scripts".' });

	// A file may not pass itself off as a plugin's pack.
	assert.deepEqual(reviewPresetPackFile(JSON.stringify(file({ id: "plugin-acme-tools.presets" })), []), { ok: false, reason: "plugin-owner" });
}

// ── whose pack it is ────────────────────────────────────────────────────────

{
	assert.equal(presetPackOwner("acme.looks"), "acme");
	assert.equal(presetPackOwner("plugin-com-example-looks.presets"), "plugin-com-example-looks");
	assert.equal(isPluginPresetPack("plugin-com-example-looks.presets"), true);
	assert.equal(isPluginPresetPack("acme.looks"), false);
	// The prefix is on the owner, not anywhere in the id.
	assert.equal(isPluginPresetPack("acme.plugin-looks"), false);
	assert.equal(isPluginPresetPack("plugins.looks"), false);
	assert.equal(summarizePresetPack(parsed(file({ id: "plugin-com-example-looks.presets" }))).fromPlugin, true);
}

// ── replacing ───────────────────────────────────────────────────────────────

{
	const storage = memory();
	let changes = 0;
	const off = onPresetPacksChanged(() => changes++);

	const first = addPresetPack(JSON.stringify(file()), storage);
	assert.ok(first.ok && first.persisted);
	assert.equal(changes, 1, "the installed list is told");
	assert.deepEqual(savedIds(storage), ["acme.looks"]);

	// The same id again: the review says what it takes the place of.
	const next = file({ version: "1.2.0", name: "Acme Looks 2", filterLooks: [look("six", "Six")] });
	const review = reviewPresetPackFile(JSON.stringify(next), listInstalledPresetPacks());
	assert.ok(review.ok);
	assert.deepEqual(review.replaces, { from: "1.0.0", to: "1.2.0", name: "Acme Looks" });
	assert.equal(findReplacedPresetPack({ id: "other.pack", version: "1.0.0" }, listInstalledPresetPacks()), null);

	// Adding does not replace; replacing does, and the old presets go.
	const again = addPresetPack(JSON.stringify(next), storage);
	assert.ok(!again.ok && /already installed/.test(again.error));
	const replaced = replacePresetPack(JSON.stringify(next), storage);
	assert.ok(replaced.ok && replaced.persisted);
	assert.equal(listInstalledPresetPacks().length, 1);
	assert.equal(listInstalledPresetPacks()[0].version, "1.2.0");
	assert.ok(filterPresetRegistry.has("acme/six"));
	assert.ok(!filterPresetRegistry.has("acme/one"));
	assert.equal((JSON.parse(storage.kept.get(INSTALLED_PRESET_PACKS_KEY) ?? "[]") as { version: string }[])[0].version, "1.2.0");

	// A replacement that cannot be installed leaves the old pack in place. Another
	// pack of the same owner already has "taken", so the new version is refused.
	const other = addPresetPack(JSON.stringify(file({ id: "acme.more", filterLooks: [look("taken", "Taken")], pipPresets: undefined })), storage);
	assert.ok(other.ok);
	const clash = replacePresetPack(JSON.stringify(file({ version: "2.0.0", filterLooks: [look("taken", "Mine")] })), storage);
	assert.ok(!clash.ok && /already registered/.test(clash.error));
	assert.equal(listInstalledPresetPacks().find((p) => p.id === "acme.looks")?.version, "1.2.0", "the old one is back");
	assert.ok(filterPresetRegistry.has("acme/six"));

	// Replacing a pack that is not installed is just adding it.
	const fresh = replacePresetPack(JSON.stringify(file({ id: "zed.pack" })), storage);
	assert.ok(fresh.ok);
	// A replaced pack goes to the end of the list, as a newly installed one does.
	assert.deepEqual(savedIds(storage), ["acme.more", "acme.looks", "zed.pack"]);

	// Storage that is full: the pack works now and the answer says it was not kept.
	const full = { ...storage, setItem: () => { throw new Error("QuotaExceededError"); } };
	removePresetPack("zed.pack", storage);
	const unsaved = addPresetPack(JSON.stringify(file({ id: "zed.pack" })), full);
	assert.ok(unsaved.ok && unsaved.persisted === false);
	assert.ok(filterPresetRegistry.has("zed/one"));

	for (const id of ["acme.looks", "acme.more", "zed.pack"]) assert.equal(removePresetPack(id, storage), true);
	assert.equal(storage.kept.has(INSTALLED_PRESET_PACKS_KEY), false);
	assert.equal(listInstalledPresetPacks().length, 0);
	off();
}

// ── a plugin's pack is listed, and is never saved or removed from here ──────

{
	const storage = memory();
	const pluginFile = file({ id: "plugin-com-example-looks.presets", name: "Example Looks" });

	// A file with that owner is not taken, by add or by replace.
	const byFile = addPresetPack(JSON.stringify(pluginFile), storage);
	assert.ok(!byFile.ok && /kept for packs a plugin adds/.test(byFile.error));
	const byReplace = replacePresetPack(JSON.stringify(pluginFile), storage);
	assert.ok(!byReplace.ok && /kept for packs a plugin adds/.test(byReplace.error));
	assert.equal(listInstalledPresetPacks().length, 0);

	// The plugin installs its own, the way the broker does.
	const byPlugin = installPresetPack(parsed(pluginFile));
	assert.ok(byPlugin.ok);
	assert.ok(filterPresetRegistry.has("plugin-com-example-looks/one"));
	const listed = listInstalledPresetPacks().map((p) => summarizePresetPack(p));
	assert.deepEqual(listed.map((p) => [p.id, p.fromPlugin]), [["plugin-com-example-looks.presets", true]]);

	// A person's pack beside it: only theirs is written.
	assert.ok(addPresetPack(JSON.stringify(file()), storage).ok);
	assert.deepEqual(savedIds(storage), ["acme.looks"]);

	// Remove is refused for the plugin's pack and leaves it working.
	assert.equal(removePresetPack("plugin-com-example-looks.presets", storage), false);
	assert.ok(filterPresetRegistry.has("plugin-com-example-looks/one"));
	assert.deepEqual(savedIds(storage), ["acme.looks"]);

	// Removing the person's last pack clears the saved list, plugin pack or not.
	assert.equal(removePresetPack("acme.looks", storage), true);
	assert.equal(storage.kept.has(INSTALLED_PRESET_PACKS_KEY), false);
	assert.equal(listInstalledPresetPacks().length, 1);

	// A saved list that somehow holds one (an older build, a hand edit) does not bring it back.
	assert.equal(uninstallPresetPack("plugin-com-example-looks.presets"), true);
	storage.kept.set(INSTALLED_PRESET_PACKS_KEY, JSON.stringify([parsed(pluginFile), parsed(file())]));
	const loaded = loadInstalledPresetPacks(storage);
	assert.deepEqual(loaded.installed, ["acme.looks"]);
	assert.equal(loaded.failed.length, 1);
	assert.equal(loaded.failed[0].id, "plugin-com-example-looks.presets");
	assert.ok(!filterPresetRegistry.has("plugin-com-example-looks/one"));
	removePresetPack("acme.looks", storage);
	assert.equal(listInstalledPresetPacks().length, 0);
}

// ── the tab and its words ───────────────────────────────────────────────────

{
	assert.ok((SETTINGS_TAB_IDS as readonly string[]).includes("preset-packs"));
	const dialog = read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx");
	assert.match(dialog, /\{ id: "preset-packs", label: "presetPacks", icon: Package, render: \(\) => <PresetPacksPanel \/> \}/);

	// Every family has a name in every language, or the screen lists a key.
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const words = JSON.parse(read(`lib/i18n/messages/${lang}/editorSettings.json`)) as {
			tabs: Record<string, string>;
			presetPacks: { families: Record<string, string> };
		};
		assert.ok(words.tabs.presetPacks, lang);
		assert.deepEqual(Object.keys(words.presetPacks.families).sort(), [...PRESET_PACK_FAMILIES].sort(), lang);
	}

	// The panel goes through installed-packs.ts, never the registries or the bare install.
	const panel = read("packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx");
	assert.match(panel, /addPresetPack\(/);
	assert.match(panel, /replacePresetPack\(/);
	assert.match(panel, /removePresetPack\(/);
	assert.doesNotMatch(panel, /\binstallPresetPack\b|\buninstallPresetPack\b|PresetRegistry\b/);
	assert.match(panel, /onPresetPacksChanged/);
}

console.log("preset-packs-screen: ok");
