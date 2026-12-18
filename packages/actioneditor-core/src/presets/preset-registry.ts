/**
 * PLUGGABLE SEAM: preset packs (index: docs/PLUGGABLE-SEAMS.md)
 *
 * One small registry for the feature families that are lists of plain-data
 * descriptors over parameters the engine already has (filter looks, particle
 * presets, PiP layouts, ...). Modelled on the clip-kind registry
 * (plugins/registry.ts), but for data only: nothing registered here runs, so a
 * preset renders wherever the built-in parameters it sets render.
 *
 * Built-ins keep their bare ids ("cinematic-noir") and their order; anything
 * added at runtime must be namespaced `owner/name`, so it can never shadow a
 * built-in, and a taken id is refused rather than replaced.
 *
 * What plugs in: a preset of one of nine families, as plain data. Built-in
 * code adds one (each family's own list), and so does a preset pack: one JSON
 * file, checked by `parsePresetPack` and added by `installPresetPack`
 * (lib/presets/pack.ts). lib/presets/installed-packs.ts keeps installed packs
 * in localStorage, and the editor re-adds them when it starts
 * (`loadInstalledPresetPacks`, EditorInterface.tsx).
 *
 * Who adds a pack:
 *   - a person, in Settings → Preset packs
 *     (packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx):
 *     a .json file is read in the browser, reviewed (lib/presets/
 *     pack-review.ts), then added, replaced or removed through
 *     `addPresetPack` / `replacePresetPack` / `removePresetPack`
 *     (installed-packs.ts). It needs no account: a guest and the desktop app
 *     have it too.
 *   - a plugin, from plugin.json (`contributes.presets`,
 *     lib/desktop/plugin-manifest.ts): its pack is installed with
 *     `installPresetPack` under the owner `plugin-<plugin id>` and taken out
 *     when the plugin is switched off. That owner prefix is the plugins'
 *     (`isPluginPresetPack`, pack.ts): installed-packs.ts refuses it in a
 *     file, never saves such a pack and never removes one, and the screen
 *     lists it without a Remove button.
 *
 * The family registries, each made with `createPresetRegistry` beside its
 * built-ins, and its key in a pack:
 *   filterPresetRegistry        video/filter-presets.ts              filterLooks
 *   particlePresetRegistry      effects/particle-presets.ts          particlePresets
 *   svgAnimationPresetRegistry  graphics/svg-animation-presets.ts    svgAnimations
 *   pipPresetRegistry           video/pip-presets.ts                 pipPresets
 *   lutPresetRegistry           presets/lut-presets.ts               luts
 *   stickerCatalogRegistry      graphics/sticker-library.ts          stickers
 *   soundCatalogRegistry        audio/sound-library-engine.ts        sounds
 *   motionPresetRegistry   packages/actioneditor-editor/services/motion-presets.ts   motionPresets
 *   exportPresetRegistry   packages/actioneditor-editor/services/export-presets.ts   exportPresets
 *
 * To add a built-in preset: add it to its family's built-in list, with a bare
 * id.
 * To add one from outside: put it in a pack. `parsePresetPack` turns its id
 * into `<pack owner>/<name>` and holds every value to the range the engine
 * reads; the family's `validate` runs again at `register`.
 * To add a family: make its registry with `createPresetRegistry`, read it
 * where the family is listed (`usePresetList` in the editor), and in
 * lib/presets/pack.ts add its key to PRESET_PACK_MAX_COUNT, its field to
 * `PresetPack`, a checker and a `family(...)` line to `parsePresetPack`, and
 * an `add(...)` line to `installPresetPack`.
 * Keep in step: the family also goes into REVIEW_FAMILY_ORDER in
 * lib/presets/pack-review.ts (it does not compile until it does) and gets
 * its name under `presetPacks.families` in every
 * lib/i18n/messages/<language>/editorSettings.json, or the screen lists it
 * without a name.
 *
 * Do not: read a family's built-in array (FILTER_PRESETS, PIP_PRESETS, ...)
 * in a picker or a lookup; read its registry, or an installed preset is
 * missing there. Do not put anything that runs in a preset: a pack is data,
 * and applying a preset copies its values into the clip.
 *
 * Not pluggable yet:
 *   - a pack is one file a person has: there is no catalogue to pick packs
 *     from, and a pack is kept per browser or app, not on the account;
 *   - caption looks, transitions and text animations are not pack families;
 *     each has a registry of its own.
 *
 * Tests: test/preset-packs.test.ts (the format, the registries, storage),
 * test/preset-packs-screen.test.ts (the review, replacing, plugin packs).
 */

const PRESET_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** Longest id a registered preset may have. */
export const PRESET_ID_MAX_LENGTH = 80;

/** True for an id a pack or plugin may register: `owner/name`, lowercase. */
export function isNamespacedPresetId(value: unknown): value is string {
	return typeof value === "string" && value.length <= PRESET_ID_MAX_LENGTH && PRESET_ID.test(value);
}

/** The `owner` of `owner/name`, or null for a built-in (bare) id. */
export function presetIdOwner(id: string): string | null {
	return isNamespacedPresetId(id) ? id.slice(0, id.indexOf("/")) : null;
}

export interface PresetRegistryOptions<T extends { id: string }> {
	/** Names the family in error messages ("filter look"). */
	family: string;
	/** The presets that ship with the app. Read once; their order is `list()`'s order. */
	builtins: readonly T[];
	/** Why a preset cannot be registered, or null when it can. */
	validate?: (preset: T) => string | null;
}

export interface PresetRegistry<T extends { id: string }> {
	readonly family: string;
	/** The presets that ship with the app, in their own order. */
	readonly builtins: readonly T[];
	/**
	 * Add a preset. Its id must be `owner/name`. The same object again is a
	 * no-op; a different one under a taken id throws, as does one `validate`
	 * refuses.
	 */
	register(preset: T): void;
	/** Remove a registered preset. A built-in is never removed. */
	unregister(id: string): boolean;
	get(id: string): T | undefined;
	has(id: string): boolean;
	isBuiltin(id: string): boolean;
	/**
	 * Built-ins first, in their order, then registered presets in the order they
	 * were added. The same array until something changes, so it can be a
	 * `useSyncExternalStore` snapshot.
	 */
	list(): readonly T[];
	/** Only the presets added at runtime. */
	registered(): readonly T[];
	/** Called after a preset is added or removed. Returns the unsubscribe. */
	onChanged(fn: () => void): () => void;
}

export function createPresetRegistry<T extends { id: string }>(options: PresetRegistryOptions<T>): PresetRegistry<T> {
	const { family, validate } = options;
	const builtins: readonly T[] = [...options.builtins];
	const builtinById = new Map<string, T>();
	for (const preset of builtins) if (!builtinById.has(preset.id)) builtinById.set(preset.id, preset);
	const added = new Map<string, T>();
	const listeners = new Set<() => void>();
	let listCache: readonly T[] | null = builtins;
	let addedCache: readonly T[] | null = [];

	const changed = () => {
		listCache = null;
		addedCache = null;
		for (const fn of [...listeners]) fn();
	};

	return {
		family,
		builtins,
		register(preset) {
			if (!preset || typeof preset !== "object") throw new Error(`A ${family} must be an object.`);
			if (!isNamespacedPresetId(preset.id)) {
				throw new Error(`The ${family} id "${String(preset.id)}" must look like owner/name.`);
			}
			const existing = added.get(preset.id);
			if (existing === preset) return;
			if (existing || builtinById.has(preset.id)) throw new Error(`The ${family} "${preset.id}" is already registered.`);
			const problem = validate ? validate(preset) : null;
			if (problem) throw new Error(`The ${family} "${preset.id}" was refused: ${problem}`);
			added.set(preset.id, preset);
			changed();
		},
		unregister(id) {
			const gone = added.delete(id);
			if (gone) changed();
			return gone;
		},
		get: (id) => builtinById.get(id) ?? added.get(id),
		has: (id) => builtinById.has(id) || added.has(id),
		isBuiltin: (id) => builtinById.has(id),
		list() {
			if (!listCache) listCache = added.size ? [...builtins, ...added.values()] : builtins;
			return listCache;
		},
		registered() {
			if (!addedCache) addedCache = [...added.values()];
			return addedCache;
		},
		onChanged(fn) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
	};
}
