/**
 * A plugin's own saved data: a small set of named values, kept by the main
 * process as one JSON file in `<userData>/plugin-data/<id>/`.
 * The decisions are
 * here; reading and writing the file is desktop/src/plugins.ts.
 *
 * Pure, and safe in the page and in Node: no imports.
 * Tested in test/plugin-storage.test.ts.
 */

/** All of one plugin's saved values together, as the JSON text of the file. */
export const PLUGIN_STORAGE_MAX_BYTES = 5 * 1024 * 1024;
export const PLUGIN_STORAGE_KEY_MAX = 200;
export const PLUGIN_STORAGE_MAX_KEYS = 1000;
export const PLUGIN_STORAGE_FILE = "storage.json";

export type PluginStorageValues = Record<string, unknown>;

export type PluginStorageGet = { ok: true; value: unknown } | { ok: false; error: string };
export type PluginStorageDone = { ok: true } | { ok: false; error: string };

/** A name a plugin may save under. `__proto__` and its kin are refused: the values live in a plain object. */
export function isPluginStorageKey(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= PLUGIN_STORAGE_KEY_MAX &&
		value !== "__proto__" &&
		value !== "constructor" &&
		value !== "prototype"
	);
}

/** The file's text as values. A file that is missing, damaged or not an object is an empty store. */
export function parsePluginStorage(text: string | null | undefined): PluginStorageValues {
	const out: PluginStorageValues = Object.create(null);
	if (!text) return out;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
		for (const [key, value] of Object.entries(parsed)) {
			if (isPluginStorageKey(key)) out[key] = value;
		}
	} catch {
		/* a damaged file is an empty store */
	}
	return out;
}

export function serializePluginStorage(values: PluginStorageValues): string {
	return JSON.stringify(values);
}

function byteLength(text: string): number {
	// UTF-8 length without TextEncoder or Buffer, so the same code runs anywhere.
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < 0x80) bytes += 1;
		else if (code < 0x800) bytes += 2;
		else if (code >= 0xd800 && code <= 0xdbff) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

export function pluginStorageGet(values: PluginStorageValues, key: unknown): PluginStorageGet {
	if (!isPluginStorageKey(key)) return { ok: false, error: "A saved value's name must be 1 to 200 characters." };
	return { ok: true, value: Object.hasOwn(values, key) ? values[key] : null };
}

/**
 * The store with one value set, as the text to write. The value must be
 * something JSON can hold; `undefined` is refused (delete says that).
 */
export function pluginStorageSet(
	values: PluginStorageValues,
	key: unknown,
	value: unknown,
	maxBytes = PLUGIN_STORAGE_MAX_BYTES,
): { ok: true; values: PluginStorageValues; text: string } | { ok: false; error: string } {
	if (!isPluginStorageKey(key)) return { ok: false, error: "A saved value's name must be 1 to 200 characters." };
	let clean: unknown;
	try {
		const text = JSON.stringify(value);
		if (text === undefined) return { ok: false, error: "That value cannot be saved: it must be text, a number, true or false, null, a list or an object." };
		clean = JSON.parse(text);
	} catch {
		return { ok: false, error: "That value cannot be saved: it must be text, a number, true or false, null, a list or an object." };
	}
	const next: PluginStorageValues = Object.assign(Object.create(null), values, { [key]: clean });
	if (Object.keys(next).length > PLUGIN_STORAGE_MAX_KEYS) return { ok: false, error: `A plugin can save ${PLUGIN_STORAGE_MAX_KEYS} values at most.` };
	const text = serializePluginStorage(next);
	if (byteLength(text) > maxBytes) {
		return { ok: false, error: `The plugin's saved data would pass ${Math.round(maxBytes / (1024 * 1024))} MB. Delete something first.` };
	}
	return { ok: true, values: next, text };
}

export function pluginStorageDelete(
	values: PluginStorageValues,
	key: unknown,
): { ok: true; values: PluginStorageValues; text: string; changed: boolean } | { ok: false; error: string } {
	if (!isPluginStorageKey(key)) return { ok: false, error: "A saved value's name must be 1 to 200 characters." };
	const changed = Object.hasOwn(values, key);
	const next: PluginStorageValues = Object.assign(Object.create(null), values);
	delete next[key];
	return { ok: true, values: next, text: serializePluginStorage(next), changed };
}
