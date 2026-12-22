# Captions

A caption's style comes from two registries. A **look** is data: colours, sizes, a background, the name of an animation. An **animation** is code: how the words move. Both registries are used by the app's own code, and a plugin can add to both from its `plugin.json`: a look as data, and an animation as a description (keyframes), not as code.

## Caption looks

- **Seam:** caption looks
- **Defining file:** `packages/actioneditor-core/src/text/caption-style-registry.ts`
- **What plugs in:** A `CaptionStyleDescriptor`: an id, a label, a `CaptionStyle` and an optional swatch
- **Who can add one today:** Built-in code, and a plugin: `contributes.captionStyles` in its `plugin.json`, with the `editor.presets` permission ([Create a plugin](/developers/create-a-plugin)). A preset pack does not carry looks

A look is data only. Registering one runs no code of the contributor's, and applying one writes its `style` into the caption's saved `captionStyle`. A caption does not remember its look, so a cloud render draws it without knowing the look ever existed.

### Functions and types

```ts
export interface CaptionStyleDescriptor {
	readonly id: string;
	readonly label: string;
	readonly style: CaptionStyle;
	readonly preview?: CaptionStylePreview;
}

export const CAPTION_STYLE_BUDGET_BYTES = 8 * 1024;
export function isCaptionStyleId(value: unknown): value is string
export function registerCaptionStyle(look: CaptionStyleDescriptor): void
export function unregisterCaptionStyle(id: string): boolean
export function getCaptionStyle(id: string): CaptionStyleDescriptor | undefined
export function listCaptionStyles(): CaptionStyleDescriptor[]
export function listRegisteredCaptionStyles(): CaptionStyleDescriptor[]
export function onCaptionStylesChanged(fn: () => void): () => void
```

### Id rules

A built-in look has a bare id. Any other is `owner/name`, 80 characters at most. Its `style` must be plain JSON data of at most `CAPTION_STYLE_BUDGET_BYTES` (8 KB).

### Add one

**A built-in look:** add a `look(...)` row with a bare id to `BUILTIN_CAPTION_STYLES` in `packages/actioneditor-core/src/text/caption-style-presets.ts`.

**From a plugin:** list `{ "name", "label", "style" }` under `contributes.captionStyles`. The look's id is `plugin-<plugin id, dots as dashes>/<name>`, and it is registered while the plugin is on and taken away when it is switched off.

**Any other** (from the app's own code): call `registerCaptionStyle` with an `owner/name` id, a label and a `style`.

### Keep in step

When the built-in looks change:

- `PRESET_NAME_KEY` in `packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx` and `inspectorSections.captionStyleSection.presetNames.<key>` in the i18n messages;
- `editorDialogs.subtitleControls.presets.<id>` in the i18n messages (a look with no entry there shows its own label);
- `test/caption-style-registry.test.ts` pins the built-in ids and styles.

Nothing else lists looks: the caption inspector reads `listCaptionStyles`, and the pipeline's settings read it through `listCaptionPresets` in `lib/caption/subtitle-builder.ts`. Do not keep a second list of looks, or test for a look's id when a caption is drawn.

### Not pluggable yet

- No pack or site setting reaches `registerCaptionStyle`. A plugin does, through `contributes.captionStyles`.
- The `engine-...` rows (the subtitle engine's basic styles) are built-in only: `listCaptionStyles` leaves them out and nothing can add one.
- A look can only name an animation by `style.animation.style`. The animation itself is code, and a seam of its own.

### Tests

`test/caption-style-registry.test.ts`.

## Caption animations

- **Seam:** caption animations
- **Defining file:** `packages/actioneditor-core/src/text/caption-animation-renderer.ts`
- **What plugs in:** A `CaptionAnimation`: an id, a label and a `render` that takes a subtitle and a time and returns the words with their opacity, scale, offset and colour
- **Who can add one today:** Built-in code, and a plugin, as a description only: `contributes.captionAnimations` in its `plugin.json`, with the `editor.presets` permission, is read by `parseCaptionAnimationSpec` and registered with `registerCaptionAnimationSpec` (`packages/actioneditor-core/src/text/declarative-caption-animation.ts`). A plugin cannot register a `render` function

The registry is the second half of the defining file; the first half is the built-ins' `render` functions. Both the export and the preview ask `getCaptionAnimation`. An id nothing is registered under draws as static text.

### Functions and types

```ts
export interface CaptionAnimation {
  readonly id: string;
  readonly label: string;
  readonly render: (subtitle: Subtitle, currentTime: number) => AnimatedCaptionFrame;
  readonly draw?: (ctx: Parameters<typeof drawKaraokeCaption>[0], args: CaptionDrawArgs) => void;
}

export function isCaptionAnimationId(value: unknown): value is string
export function isBuiltinCaptionAnimation(id: string): boolean
export function registerCaptionAnimation(animation: CaptionAnimation): void
export function unregisterCaptionAnimation(id: string): boolean
export function captionAnimationIdFor(name: string | undefined | null): string | undefined
export function captionAnimationStyleName(id: string): string
export function getCaptionAnimation(id: string): CaptionAnimation | undefined
export function listCaptionAnimations(): CaptionAnimation[]
export function onCaptionAnimationsChanged(fn: () => void): () => void
```

### Id rules

A registered animation's id is `owner/name`, 80 characters at most. A `draw` on a registered animation is refused: only built-ins carry one, and the export draws the frame `render` returns, as the preview does.

### Add one

**A built-in:** write its `render` above the registry and add a row to `BUILTIN_CAPTION_ANIMATIONS`, with no `draw`.

**From a plugin:** list `{ "name", "label", "spec" }` under `contributes.captionAnimations` ([Create a plugin](/developers/create-a-plugin)). The editor and a livestream player register it; a cloud render does not, and draws the captions without the animation.

**Any other** (from the app's own code): call `registerCaptionAnimation` in every bundle that draws frames, with an `owner/name` id, a label and a `render`.

The AI editing tools (`editor_add_captions`, `editor_add_voiceover`) take a registered animation by its id as `animationStyle`. The editor the call runs in checks it against the registry and refuses an id it has not loaded.

### Keep in step

When the built-in list changes:

- `CaptionAnimationStyle` in `packages/actioneditor-core/src/types/timeline.ts`;
- `OPENREEL_CAPTION_ANIMATIONS` and `shotstackCaptionStyleToOpenReel` in `lib/template/converter.ts`, which decide what a saved style name reopens as;
- the two lists that offer animations by ShotStack's style name: `PIPELINE_ANIMATION_STYLES` in `lib/caption/subtitle-builder.ts` and `ANIM_STYLES` in `packages/actioneditor-editor/editor/inspector/CaptionStyleSection.tsx` (each appends the registered animations itself);
- `CAPTION_ANIMATION_ALIASES` in the defining file, when ShotStack's name for the animation is not its id;
- `CAPTION_ANIMATION_NAMES` in `lib/mcp/tools/editor/shared.ts`, the names the AI editing tools' schemas list (a registered id needs no change there);
- the labels `inspectorSections.captionStyleSection.animStyles.<name>` and `editorDialogs.subtitleControls.animations.<name>` in the i18n messages.

Do not add a `switch` on `animationStyle` where a caption is drawn.

### Not pluggable yet

- No pack or site setting reaches `registerCaptionAnimation`, and a plugin reaches it only with a described animation (`contributes.captionAnimations`), never with code.
- `render` is code, so a registered animation draws only in the bundles that registered it.
- `shotstackCaptionStyleToOpenReel` returns "karaoke" for a name it does not list, an `owner/name` id included.
- The subtitle inspector's own Style menu (`packages/actioneditor-editor/editor/InspectorPanel.tsx`) lists `CAPTION_ANIMATION_STYLES`, the built-ins only.

### Tests

`test/caption-style-registry.test.ts`, `test/caption-export-draw.test.ts` (cases in `test/caption-export-draw.cases.ts`).
