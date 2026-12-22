# Text animations

- **Seam:** text animations
- **Defining file:** `packages/actioneditor-core/src/text/text-animation-registry.ts`
- **What plugs in:** A `TextAnimationDefinition`: an id, a label, optional defaults and `apply`, which gives one unit's state at a progress
- **Who can add one today:** Built-in code, and a plugin, as a description only: `contributes.textAnimations` in its `plugin.json`, with the `editor.presets` permission, is read by `parseTextAnimationSpec` and registered with `registerTextAnimationSpec` (`packages/actioneditor-core/src/text/declarative-text-animation.ts`). A plugin cannot register an `apply` function

This is the one list of animations a text clip's `animation.preset` can name. The built-ins are in it from the first call. An id that is not registered draws as no animation, never an error, so a project that names an animation still opens where that animation is not registered.

## Functions and types

```ts
export type TextAnimationCategory = "entrance" | "emphasis" | "exit" | "continuous";

export interface TextAnimationDefaults {
  readonly params?: Partial<TextAnimationParams>;
  readonly unit?: "character" | "word" | "line";
  readonly stagger?: number;
  readonly inDuration?: number;
  readonly outDuration?: number;
}

export interface TextAnimationDefinition {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly category?: TextAnimationCategory;
  readonly defaults?: TextAnimationDefaults;
  readonly hidden?: boolean;
  readonly settings?: readonly TextAnimationSetting[]; // "unit" | "stagger" | "easing"
  readonly apply: (ctx: TextAnimationContext) => UnitAnimationState;
}

export function isTextAnimationId(value: unknown): value is string
export function isBuiltInTextAnimation(id: string): id is TextAnimationPreset
export function registerTextAnimation(def: TextAnimationDefinition): void
export function unregisterTextAnimation(id: string): boolean
export function getTextAnimation(id: string): TextAnimationDefinition | undefined
export function listTextAnimations(): TextAnimationDefinition[]
export function onTextAnimationsChanged(fn: () => void): () => void
export function missingTextAnimations(ids: Iterable<string | null | undefined>): string[]
export function applyTextAnimation(ctx: TextAnimationContext): UnitAnimationState
```

## Id rules

A built-in's id has no slash. Any other id is `owner/name` (lower case, digits and hyphens), 80 characters at most, so it can never be a built-in's.

## Add one

**A built-in:**

1. Add its id to `TextAnimationPreset` in `packages/actioneditor-core/src/text/types.ts`.
2. Add its function to `ANIMATION_MAP` and its description to `TEXT_ANIMATION_PRESETS`, both in `packages/actioneditor-core/src/text/text-animation-presets.ts`. `BUILT_IN_TEXT_ANIMATIONS`, which seeds the registry, is made from those two.

**From a plugin:** list `{ "name", "label", "spec" }` under `contributes.textAnimations` ([Create a plugin](/developers/create-a-plugin)). Its id is `plugin-<plugin id, dots as dashes>/<name>`. The editor and a livestream player register it while the plugin is on; a cloud render does not, and draws the text without the animation.

**Any other** (from the app's own code): call `registerTextAnimation` in every bundle that draws frames, with an `owner/name` id, a label and a pure `apply`.

The AI editing tools (`editor_add_text`, `editor_animate_text`, `editor_set_transition`) take a registered animation by its id. The editor the call runs in checks it against the registry and refuses an id it has not loaded.

## Keep in step

When the built-in list changes:

- `TextAnimationPreset` in the text types file;
- `TextAnimationEngine` in `packages/actioneditor-core/src/text/text-animation.ts`: `applyPreset` and `getDefaultParams` still have a case per built-in. A registered animation skips both;
- `TEXT_ANIMATION_NAMES` in `lib/mcp/tools/editor/shared.ts` (the names the AI editing tools' schemas list) and the preset names in those tools' descriptions. A registered id needs no change there: the schemas let any `owner/name` through, and `requireTextAnimation` in `packages/actioneditor-editor/services/mcp-registered-ids.ts` checks it against the registry when the call runs;
- the per-preset settings blocks in `packages/actioneditor-editor/editor/inspector/TextAnimationSection.tsx` (a registered animation needs none: see "Settings in the inspector");
- `inspectorSections.textAnimationSection.presets.<id in camelCase>` in the i18n messages.

Do not add a case for a registered id to `TextAnimationEngine`, or keep a second menu list. The inspector's menu is `listTextAnimations()` without the `hidden` ones.

## Settings in the inspector

A registered animation has no settings block written for it. The inspector gives it generic controls (`packages/actioneditor-editor/editor/inspector/text-animation-settings.ts`):

- **In and out duration**, as every animation has. When the animation is first picked the clip gets the definition's `defaults.inDuration` and `defaults.outDuration`.
- What the definition's `settings` names: `"unit"` (animate each letter, word or line), `"stagger"` (the delay from one unit to the next, 0 to 2 seconds) and `"easing"` (the clip's `params.easing`). With no `settings` it gets unit and stagger. Name only what `apply` reads.

A described animation (`contributes.textAnimations`) gets unit and stagger, or neither when its `unit` is `"all"`; its easings are in its keyframes, so it gets no easing control. A clip's stagger of 0 is read as "the animation's own" where it is drawn, so the control of an animation that has a stagger stops at 10 ms.

Changing one of these keeps the clip's other values. A built-in does not read `settings`: its block is its own.

## Not pluggable yet

- No pack or site setting reaches `registerTextAnimation`, and a plugin reaches it only with a described animation (`contributes.textAnimations`), never with code.
- A registered animation's settings in the inspector are the generic ones only: it cannot describe a control of its own, and a spec's numbers are fixed. A built-in's block is still written per built-in.
- A registered animation's `blur` is drawn with the canvas filter: a browser without it shows the letters sharp.
- `apply` is code, so a registered animation draws only in the bundles that registered it.

## Tests

`test/text-animation-registry.test.ts`.
