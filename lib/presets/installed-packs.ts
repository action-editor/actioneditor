/**
 * Which preset packs this browser has installed, kept the way the user's own
 * export presets are (localStorage, one JSON value): a pack is a device-level
 * add-on like those, not part of a project, and a project never needs it to
 * render because applying a preset copies its values into the clip.
 *
 * What is stored is each pack's own JSON, and loading parses it again, so a
 * pack saved by an older build is held to the current rules.
 *
 * Call `loadInstalledPresetPacks()` once when the editor starts.
 *
 * Who calls this: Settings → Preset packs
 * (packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx) adds,
 * replaces and removes packs through `addPresetPack`, `replacePresetPack` and
 * `removePresetPack`, never through the family registries. What that screen
 * shows before installing is built in ./pack-review.ts.
 *
 * A plugin's pack (`isPluginPresetPack`: owner `plugin-…`) is not this file's:
 * the plugin installs it with `installPresetPack` each time it is switched on.
 * Nothing here saves one, loads one or removes one, and a file a person opens
 * may not use that owner.
 */

import {
	type InstallPresetPackResult,
	getInstalledPresetPack,
	installPresetPack,
	isPluginPresetPack,
	listInstalledPresetPacks,
	parsePresetPack,
	uninstallPresetPack,
} from "./pack";

/** What a file is told when its id uses the owner kept for plugins. */
export const PLUGIN_OWNER_REFUSED = 'pack.id must not start with "plugin-"; that name is kept for packs a plugin adds.';

export const INSTALLED_PRESET_PACKS_KEY = "actioneditor-preset-packs";

type PackStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): PackStorage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		// Storage is blocked (a sandboxed frame, a privacy setting).
		return null;
	}
}

function readStored(storage: PackStorage | null): unknown[] {
	if (!storage) return [];
	try {
		const stored = storage.getItem(INSTALLED_PRESET_PACKS_KEY);
		const value: unknown = stored ? JSON.parse(stored) : [];
		return Array.isArray(value) ? value : [];
	} catch {
		return [];
	}
}

/** Write the installed packs. False when the browser refused (no storage, or its quota is full). */
function writeStored(storage: PackStorage | null): boolean {
	if (!storage) return false;
	try {
		// A plugin's pack is the plugin's to bring back, so it is never saved here.
		const packs = listInstalledPresetPacks().filter((pack) => !isPluginPresetPack(pack.id));
		if (packs.length === 0) storage.removeItem(INSTALLED_PRESET_PACKS_KEY);
		else storage.setItem(INSTALLED_PRESET_PACKS_KEY, JSON.stringify(packs));
		return true;
	} catch {
		return false;
	}
}

export interface LoadInstalledPresetPacksResult {
	/** Ids of the packs now installed from storage (including ones already in place). */
	installed: string[];
	/** Stored packs this build will not take, and why. They stay in storage until the next install or removal rewrites it. */
	failed: { id: string; error: string }[];
}

/**
 * Install every pack this browser saved. Safe to call more than once and on the
 * server (where there is nothing stored): a pack already installed is skipped.
 */
export function loadInstalledPresetPacks(storage: PackStorage | null = defaultStorage()): LoadInstalledPresetPacksResult {
	const result: LoadInstalledPresetPacksResult = { installed: [], failed: [] };
	const already = new Set(listInstalledPresetPacks().map((pack) => pack.id));
	for (const stored of readStored(storage)) {
		const parsed = parsePresetPack(stored);
		const id =
			stored && typeof stored === "object" && typeof (stored as { id?: unknown }).id === "string"
				? (stored as { id: string }).id.slice(0, 60)
				: "unknown";
		if (!parsed.ok) {
			result.failed.push({ id, error: parsed.error });
			continue;
		}
		if (isPluginPresetPack(parsed.pack.id)) {
			result.failed.push({ id, error: PLUGIN_OWNER_REFUSED });
			continue;
		}
		if (already.has(parsed.pack.id)) {
			result.installed.push(parsed.pack.id);
			continue;
		}
		const done = installPresetPack(parsed.pack);
		if (done.ok) {
			already.add(done.pack.id);
			result.installed.push(done.pack.id);
		} else {
			result.failed.push({ id: parsed.pack.id, error: done.error });
		}
	}
	return result;
}

export type AddPresetPackResult =
	| (Extract<InstallPresetPackResult, { ok: true }> & {
			/** False when the pack works now but the browser would not store it, so it is gone after a reload. */
			persisted: boolean;
	  })
	| { ok: false; error: string };

/**
 * Check a pack file, install it and remember it. `json` is the file's text or
 * its parsed value. Refused when a pack of that id is installed
 * (`replacePresetPack` swaps one) or the id uses a plugin's owner.
 */
export function addPresetPack(json: unknown, storage: PackStorage | null = defaultStorage()): AddPresetPackResult {
	const parsed = parsePresetPack(json);
	if (!parsed.ok) return parsed;
	if (isPluginPresetPack(parsed.pack.id)) return { ok: false, error: PLUGIN_OWNER_REFUSED };
	const done = installPresetPack(parsed.pack);
	if (!done.ok) return done;
	return { ...done, persisted: writeStored(storage) };
}

/**
 * Put a pack in the place of the installed one with the same id (or add it
 * when there is none). If the new one cannot be installed the old one is put
 * back, so a failed replace leaves things as they were.
 */
export function replacePresetPack(json: unknown, storage: PackStorage | null = defaultStorage()): AddPresetPackResult {
	const parsed = parsePresetPack(json);
	if (!parsed.ok) return parsed;
	if (isPluginPresetPack(parsed.pack.id)) return { ok: false, error: PLUGIN_OWNER_REFUSED };
	const old = getInstalledPresetPack(parsed.pack.id);
	if (old) uninstallPresetPack(old.id);
	const done = installPresetPack(parsed.pack);
	if (!done.ok) {
		if (old) installPresetPack(old);
		return done;
	}
	return { ...done, persisted: writeStored(storage) };
}

/**
 * Uninstall a pack and forget it. False when it was not installed, and for a
 * plugin's pack, which goes when its plugin is switched off.
 */
export function removePresetPack(id: string, storage: PackStorage | null = defaultStorage()): boolean {
	if (isPluginPresetPack(id)) return false;
	const gone = uninstallPresetPack(id);
	if (gone) writeStored(storage);
	return gone;
}
