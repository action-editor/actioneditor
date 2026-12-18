# Presets

- **Seam:** preset packs
- **Defining file:** `packages/actioneditor-core/src/presets/preset-registry.ts`
- **What plugs in:** A preset of one of nine families, as plain data
- **Who can add one today:** Built-in code (each family's own list), and a **preset pack**: one JSON file. A person adds a pack file in the editor's **Settings → Preset packs**, and an editor plugin can bring one pack in its `plugin.json` (`contributes.presets`, with the `editor.presets` permission)

A preset is a plain-data descriptor over parameters the engine already has: a filter look, a particle preset, a PiP layout. Nothing registered here runs, so a preset renders wherever the built-in parameters it sets render. Applying a preset copies its values into the clip.

## The families

Each family has a registry made with `createPresetRegistry` beside its built-ins, and a key in a pack.

| Registry | Defined in | Key in a pack | Most in one pack |
|---|---|---|---|
| `filterPresetRegistry` | `packages/actioneditor-core/src/video/filter-presets.ts` | `filterLooks` | 100 |
| `particlePresetRegistry` | `packages/actioneditor-core/src/effects/particle-presets.ts` | `particlePresets` | 100 |
| `svgAnimationPresetRegistry` | `packages/actioneditor-core/src/graphics/svg-animation-presets.ts` | `svgAnimations` | 100 |
| `pipPresetRegistry` | `packages/actioneditor-core/src/video/pip-presets.ts` | `pipPresets` | 100 |
| `lutPresetRegistry` | `packages/actioneditor-core/src/presets/lut-presets.ts` | `luts` | 16 |
| `stickerCatalogRegistry` | `packages/actioneditor-core/src/graphics/sticker-library.ts` | `stickers` | 64 |
| `soundCatalogRegistry` | `packages/actioneditor-core/src/audio/sound-library-engine.ts` | `sounds` | 32 |
| `motionPresetRegistry` | `packages/actioneditor-editor/services/motion-presets.ts` | `motionPresets` | 100 |
| `exportPresetRegistry` | `packages/actioneditor-editor/services/export-presets.ts` | `exportPresets` | 100 |

Caption looks, transitions and text animations are not pack families. Each has a registry of its own.

## Functions and types

The registry (`packages/actioneditor-core/src/presets/preset-registry.ts`):

```ts
export interface PresetRegistryOptions<T extends { id: string }> {
	family: string;
	builtins: readonly T[];
	validate?: (preset: T) => string | null;
}

export interface PresetRegistry<T extends { id: string }> {
	readonly family: string;
	readonly builtins: readonly T[];
	register(preset: T): void;
	unregister(id: string): boolean;
	get(id: string): T | undefined;
	has(id: string): boolean;
	isBuiltin(id: string): boolean;
	list(): readonly T[];
	registered(): readonly T[];
	onChanged(fn: () => void): () => void;
}

export function createPresetRegistry<T extends { id: string }>(options: PresetRegistryOptions<T>): PresetRegistry<T>
export const PRESET_ID_MAX_LENGTH = 80;
export function isNamespacedPresetId(value: unknown): value is string
export function presetIdOwner(id: string): string | null
```

The pack format and its parser (`lib/presets/pack.ts`):

```ts
export interface PresetPack {
	packVersion: 1;
	id: string;
	name: string;
	author: string;
	version: string;
	description?: string;
	filterLooks: FilterPreset[];
	motionPresets: MotionPreset[];
	particlePresets: ParticlePreset[];
	svgAnimations: PackSvgAnimation[];
	pipPresets: PipPreset[];
	exportPresets: PlatformExportPreset[];
	luts: LutPreset[];
	stickers: StickerItem[];
	sounds: PackSound[];
}

export type ParsePresetPackResult = { ok: true; pack: PresetPack } | { ok: false; error: string };
export function parsePresetPack(json: unknown): ParsePresetPackResult
export function installPresetPack(candidate: PresetPack): InstallPresetPackResult
export function uninstallPresetPack(id: string): boolean
export function listInstalledPresetPacks(): readonly PresetPack[]
```

Keeping packs installed (`lib/presets/installed-packs.ts`):

```ts
export const INSTALLED_PRESET_PACKS_KEY = "actioneditor-preset-packs";
export function loadInstalledPresetPacks(storage: PackStorage | null = defaultStorage()): LoadInstalledPresetPacksResult
export function addPresetPack(json: unknown, storage: PackStorage | null = defaultStorage()): AddPresetPackResult
export function replacePresetPack(json: unknown, storage: PackStorage | null = defaultStorage()): AddPresetPackResult
export function removePresetPack(id: string, storage: PackStorage | null = defaultStorage()): boolean
```

## Id rules

- A built-in keeps its bare id, such as `cinematic-noir`, and its order.
- Anything added at run time must be namespaced `owner/name` (80 characters at most), so it can never shadow a built-in. A taken id is refused rather than replaced.
- `parsePresetPack` turns each preset's id into `<pack owner>/<name>` and holds every value to the range the engine reads. The family's `validate` runs again at `register`.

## How a pack is installed today

`addPresetPack` is the entry point: it parses the JSON, installs the pack and keeps it in the browser's `localStorage` under `actioneditor-preset-packs`. The editor re-adds the kept packs when it starts (`loadInstalledPresetPacks`, called from `packages/actioneditor-editor/editor/EditorInterface.tsx`).

The screen is Settings → Preset packs (`packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx`). A `.json` file is read in the browser and reviewed before anything is installed (`lib/presets/pack-review.ts`): the screen lists the families in the pack with their counts and names. The pack is then added, replaced or removed through `addPresetPack`, `replacePresetPack` and `removePresetPack`. Nothing is uploaded, and it needs no account: a guest and the desktop app have the screen too. A pack is 2 MB at most (`PRESET_PACK_MAX_BYTES`).

What a person sees there:

- A file over the size cap is refused before it is read, and a file the parser refuses shows the parser's own sentence, which names the field that is wrong.
- A file with the id of an installed pack replaces it. The review shows the installed version and the file's version first; if the new one cannot be installed, the old one is put back.
- When the browser will not store the pack (its storage is full), the pack works until the editor is closed, and the screen says it will not be there next time.
- Removing a pack takes its presets out of the menus. Clips that already use one keep their look, because applying a preset copied its values into the clip.
- Open pickers follow an install or a removal without a reload.

A small pack to try is `public/samples/preset-pack-sample.json` (served at `/samples/preset-pack-sample.json`); the screen links to it.

A pack whose id starts with `plugin-` is refused in a file: that owner is kept for the pack a plugin brings. A plugin's pack is listed on the screen without a Remove button and goes when the plugin is switched off.

## Add one

**A built-in preset:** add it to its family's built-in list, with a bare id.

**A preset from outside:** put it in a pack that passes `parsePresetPack`.

The AI editing tools take a registered preset by its `owner/name` id where they take a built-in's: a PiP layout (`editor_set_props`), a particle preset (`editor_add_particle`) and an SVG animation preset (`editor_add_svg`, `editor_set_transition`). The editor the call runs in checks the id against the registry (`packages/actioneditor-editor/services/mcp-registered-ids.ts`) and refuses one it has not loaded.

**A family** (a change to the app's code):

1. Make its registry with `createPresetRegistry`.
2. Read the registry where the family is listed (`usePresetList` in the editor).
3. In `lib/presets/pack.ts`: add its key to `PRESET_PACK_MAX_COUNT`, its field to `PresetPack`, a checker and a `family(...)` line to `parsePresetPack`, and an `add(...)` line to `installPresetPack`.
4. Add it to `REVIEW_FAMILY_ORDER` in `lib/presets/pack-review.ts` (it does not compile until it is there), and give it a name under `presetPacks.families` in every `lib/i18n/messages/<language>/editorSettings.json`, or the screen lists it without a name.

Do not read a family's built-in array (`FILTER_PRESETS`, `PIP_PRESETS`, …) in a picker or a lookup: read its registry, or an installed preset is missing there. Do not put anything that runs in a preset.

## Not pluggable yet

- A pack is one file a person has: there is no catalogue to pick packs from, and a pack is kept per browser or app, not on the account.
- A plugin brings one pack, under `contributes.presets` in its `plugin.json` (the family lists alone: the pack's id, name and author are the plugin's). It is installed while the plugin is on and is not kept in the list of installed packs. A plugin cannot install a second pack or a pack file.
- Caption looks, transitions and text animations are not pack families.

## Tests

`test/preset-packs.test.ts` (the format, the registries, storage), `test/preset-packs-screen.test.ts` (the review, replacing, plugin packs), `test/plugin-contributions.test.ts`.
