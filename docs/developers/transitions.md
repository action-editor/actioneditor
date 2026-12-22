# Transitions

- **Seam:** cross-clip transitions
- **Defining file:** `packages/actioneditor-core/src/video/transition-registry.ts`
- **What plugs in:** A `TransitionDescriptor`: a label, a category, a default duration, optional settings and one `render` that blends the outgoing clip into the incoming one
- **Who can add one today:** Built-in code, and a plugin, as a description only: `contributes.transitions` in its `plugin.json`, with the `editor.presets` permission, is read by `parseTransitionSpec` and registered with `registerTransitionSpec` (`packages/actioneditor-core/src/video/declarative-transition.ts`). A plugin cannot register a transition written as code

There is one registry per page. `TransitionEngine` looks a transition's `type` up in it for every frame, and it is the only thing that draws a transition: the preview and the export both go through it, so a registered transition appears in both. There is one render path, Canvas 2D on an `OffscreenCanvas`.

The built-ins (`packages/actioneditor-core/src/video/transition-builtins.ts`) are registered when the module loads and cannot be removed.

## Functions and types

```ts
export type TransitionCategory = "basic" | "motion" | "blur" | "creative";

export interface TransitionRenderContext {
  readonly ctx: OffscreenCanvasRenderingContext2D;
  readonly from: ImageBitmap;
  readonly to: ImageBitmap;
  readonly progress: number;
  readonly width: number;
  readonly height: number;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface TransitionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly category: TransitionCategory;
  readonly defaultDuration: number;
  readonly params?: ReadonlyArray<ClipKindField>;
  defaults?(): Record<string, unknown>;
  render(rc: TransitionRenderContext): void | Promise<void>;
}

export function registerTransition(descriptor: TransitionDescriptor): void
export function unregisterTransition(id: string): boolean
export function getTransition(id: string): RegisteredTransition | undefined
export function listTransitions(): RegisteredTransition[]
export function onTransitionsChanged(fn: () => void): () => void
export function isBuiltInTransition(id: string): id is TransitionType
export function isPluginTransitionId(value: unknown): value is PluginTransitionId
export function isRegisteredTransition(id: unknown): id is TransitionId
export function missingTransitions(ids: Iterable<string>): string[]
export function defaultTransitionParams(id: string): Record<string, unknown>
```

## Id rules

- A built-in's id is a bare word, such as `crossfade`.
- Every other id is `owner/name`: lower case, digits and hyphens, 80 characters at most.
- `registerTransition` also requires a `render` function, a default duration above 0, and no setting key twice.

## Add one

**A built-in:**

1. Add its id to `TransitionType` in `packages/actioneditor-core/src/types/effects.ts`.
2. Add its descriptor to `BUILT_IN_TRANSITIONS` in the built-ins file, at the place the picker should show it.

**From a plugin:** list `{ "name", "label", "spec" }` under `contributes.transitions` ([Create a plugin](/developers/create-a-plugin)). Its id is `plugin-<plugin id, dots as dashes>/<name>`. The editor and a livestream player register it while the plugin is on; a cloud render does not.

## What a spec can say

A `TransitionSpec` is JSON: 1 to 8 layers drawn in order (the outgoing frame, the incoming frame, a flat colour), each with keyframed `opacity`, `x`, `y`, `scale` and a `clip`, and one easing. `parseTransitionSpec` refuses any field it does not know and pulls numbers into their ranges.

- **Clips.** `clip.edge` is `left`, `right`, `top` or `bottom` (a rectangle), or a corner, `top-left`, `top-right`, `bottom-left` or `bottom-right` (a 45-degree edge; `bottom-right` is the built-in diagonal wipe). `clip.inset` is the share that is hidden.
- **Soft edges.** `clip.feather`, 0 to 1, is the width of the soft band as a share of the distance the edge travels. 0, the default, draws exactly what a clip with no feather draws. Above 0 the layer is drawn on a scratch canvas and faded across the edge with a linear gradient and `destination-in`; no `ctx.filter`. The preview and the export use the same draw.
- **Settings.** `params` lists up to 8 settings: `number` (`min`, `max`, `default`, optional `step` and `unit`), `choice` (2 to 12 `options`), `boolean` and `color`, each with a `key` and a `label`. `registerTransitionSpec` turns them into the descriptor's `params` and `defaults()`, so the inspector draws them with no code for the id, and the user's values are the transition's stored `params`. `{ "param": key }` may replace a keyframe's value, an `origin` coordinate, a `feather` (number settings, with optional `times` and `plus`), a clip's `edge`, the spec's `easing` (choice settings), a colour layer's `color`, and gate a layer through `when`. Each frame checks the stored values: a number is pulled into the setting's range, anything else that does not fit is the default.

```json
{
  "params": [
    { "key": "soft", "label": "Softness", "type": "number", "min": 0, "max": 0.5, "default": 0.1, "step": 0.01 },
    { "key": "from", "label": "From", "type": "choice", "default": "bottom-right", "options": [
      { "value": "bottom-right", "label": "Top left" },
      { "value": "bottom-left", "label": "Top right" }
    ] }
  ],
  "layers": [
    { "source": "outgoing" },
    { "source": "incoming", "clip": { "edge": { "param": "from" }, "inset": [[0, 1], [1, 0]], "feather": { "param": "soft" } } }
  ]
}
```

**Any other** (from the app's own code): call `registerTransition` in every bundle that draws frames. Its settings are its `params`, which the inspector draws, and `defaults()`.

## Keep in step

When the built-in list changes:

- `TransitionType` in `packages/actioneditor-core/src/types/effects.ts`;
- the `type` enum and description of `editor_set_transition` in `lib/mcp/tools/editor/motion.ts`. A registered id needs no change there: the schema lets any `owner/name` through, and `requireCrossClipTransition` in `packages/actioneditor-editor/services/mcp-editor-ops.ts` checks it against the registry;
- `BUILT_IN_WITH_PARAMS` and `BUILT_IN_WITH_DIRECTION` in `packages/actioneditor-editor/bridges/transition-bridge.ts`;
- the card's CSS stand-in and `renderTypeParams` in `packages/actioneditor-editor/editor/inspector/TransitionInspector.tsx`;
- `inspectorSections.transitionInspector.types.<id>` in the i18n messages;
- `test/fixtures/transition-engine-draw-calls.json`, the recording the built-ins are compared with.

Do not add a `case` or an `if (type === ...)` to `TransitionEngine` or to a caller for a new transition. What it draws goes in its `render`, what it can be set to in its `params`.

The AI editing tool `editor_set_transition` takes a registered transition by its id as `type`, and `params` for the settings it declares: the descriptor's defaults, then the caller's values, with any key the descriptor does not declare left out (`crossClipTransitionParams` in `packages/actioneditor-editor/services/mcp-registered-ids.ts`).

## Not pluggable yet

- No pack or site setting reaches `registerTransition`, and a plugin reaches it only with a described transition (`contributes.transitions`), never with code.
- The built-ins carry no `params`: their settings are drawn by the inspector's own switch.
- The picker's hover card shows a registered transition as a crossfade.
- `render` is code, so a registered transition draws only where it was registered. Anywhere else (a render machine, a server) the cut draws as a crossfade.
- A spec has no blur or other filter, no blend mode, no rotation and no clip other than a rectangle or a 45-degree diagonal. A setting cannot move a keyframe's time or a `show` window.

## Tests

`test/transition-registry.test.ts` (cases in `test/transition-registry.cases.ts`), `test/cross-clip-transitions.test.ts`, `test/declarative-transition.test.ts` (specs against the built-ins' calls, diagonal and feathered clips, settings).
