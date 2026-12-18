# Fonts

- **Seam:** font packs
- **Defining file:** `lib/fonts/font-packs.ts`
- **What plugs in:** A `FontPack`: an id, a name that becomes the font picker's category, and fonts with a family and a file URL
- **Who can add one today:** Built-in code, and a plugin: `contributes.fonts` in its `plugin.json`, with the `editor.presets` permission, is registered as one pack named `plugin-<plugin id, dots as dashes>/fonts`. No site or integration is wired to it yet

The built-in catalogue is `FONT_CATEGORIES` in `lib/fonts/categories.ts`. A registered family shows in the font picker under its pack's own category and is loaded from its file wherever the page loads fonts: the preview, the in-page export, a still.

## Where a registered font renders

The registry lives in one page. A render in that page draws the font. A render somewhere else does not know the pack:

- the render machines run the same editor in headless Chrome with the built-in catalogue installed as system fonts (`workers/ai-image-video/scripts/install-fonts.mjs`), and load whatever else the template lists in its `timeline.fonts`;
- ShotStack fetches the files in `timeline.fonts` and nothing else.

So a registered font renders everywhere only when it travels in the template: its file is an https URL any renderer can fetch, and the template lists it. `fontRendersAnywhere` answers exactly that, and `templateFontsWithRegistered` builds the list a save should write.

## Functions and types

```ts
export interface FontPack {
	id: string;
	name: string;
	fonts: CustomFont[];
}

export interface RegisteredFont {
	family: string;
	src: string;
	packId: string;
	packName: string;
}

export function registerFontPack(pack: FontPack): void
export function unregisterFontPack(id: string): boolean
export function listFontPacks(): FontPack[]
export function listRegisteredFonts(): RegisteredFont[]
export function registeredFont(family: string): RegisteredFont | undefined
export function onFontPacksChanged(fn: () => void): () => void
export function fontCategories(): Record<string, string[]>
export function allFonts(): string[]
export function isFetchableFontUrl(src: string | undefined | null): boolean
export function registeredFontIsPortable(family: string): boolean
export function fontRendersAnywhere(family: string, templateFonts?: ReadonlyArray<CustomFont> | null): boolean
export function isKnownFontFamily(family: unknown, knownFonts?: Iterable<string> | null): family is string
```

`CustomFont` is `{ family?: string; src?: string }`, from `lib/fonts/web-fonts.ts`.

## Id rules

A pack's id is `owner/name` by convention; only non-empty is checked. A family the catalogue or another pack already has is refused: a pack cannot replace a built-in family.

## Add one

**A built-in family:** add it to `FONT_CATEGORIES` in `lib/fonts/categories.ts`, not to a pack. The render machines install that catalogue as system fonts.

**From a plugin:** list `{ "family", "src" }` under `contributes.fonts`, each `src` an https address ([Create a plugin](/developers/create-a-plugin)). The fonts are in the font menus while the plugin is on.

**A pack** (from the app's own code): call `registerFontPack` in the page, with an id, a name, and for every font a family and a `src`. Give each font an https `src` and write the template's fonts with `templateFontsWithRegistered`, or it draws in that page only.

## Keep in step

Nothing else lists packs. A picker reads `fontCategories()` through the `useFontCategories` hook (`lib/fonts/use-font-categories.ts`), and a validator reads `isKnownFontFamily`. Do not read `FONT_CATEGORIES` or `ALL_FONTS` in a picker or a validator: a registered family is not in them.

On a site whose owner requires that every clip renders anywhere, a font that would not render anywhere is not offered (`fontBlockedByRenderAnywhere`, `offeredFontCategories`).

## Not pluggable yet

- No preset pack or site setting reaches `registerFontPack`. A plugin does, through `contributes.fonts`.
- Where a registered font renders is limited as described above.
- The caption inspector's font menu is its own list (`GOOGLE_FONT_GROUPS` in `packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx`) and shows no registered family.

## Tests

`test/font-packs.test.ts`, `test/font-packs-template.test.ts`, `test/web-fonts.test.ts`.
