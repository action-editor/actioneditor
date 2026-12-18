# Clips and tracks

Two seams decide what can sit on the timeline. Clip kinds are open: a kind is a clip on the graphics track that draws itself, and both built-in code and an editor plugin can add one. Track types are closed: a fixed table that the compiler checks.

## Clip kinds

- **Seam:** clip kinds
- **Defining file:** `packages/actioneditor-core/src/plugins/registry.ts`
- **What plugs in:** A kind of clip on the graphics track that draws itself as an image (`PluginClipKind`, in `packages/actioneditor-core/src/plugins/types.ts`)
- **Who can add one today:** Built-in code (`packages/actioneditor-editor/plugins/builtin/index.ts`: lottie, countdown), and an editor plugin, through `contributes.clipKinds` in its `plugin.json` and `clips.onRender` from its page

There is one registry per page. The preview, the editor's export, MCP renders and the render machines all read it. Nothing else lists kinds: the Graphics panel, the inspector, the MCP ops and both renderers read `listClipKinds` and `getClipKind`.

### Functions and types

```ts
export interface PluginClipKind<D = Record<string, unknown>> {
	readonly kind: ClipKindId;
	readonly version: number;
	readonly label: string;
	readonly listed?: boolean;
	readonly hostTrack: "graphics";
	readonly fields: ReadonlyArray<ClipKindField>;
	defaults(): D;
	migrate?(data: unknown, fromVersion: number): D;
	render(clip: PluginClip<D>, t: number, w: number, h: number, env: ClipRenderEnv): Promise<CanvasImageSource | null>;
	renderSync?(
		clip: PluginClip<D>,
		t: number,
		w: number,
		h: number,
		env: ClipRenderEnv,
		onReady: () => void,
	): CanvasImageSource | null;
	readonly defaultScale?: { readonly x: number; readonly y: number };
	naturalDuration?(data: D): number | undefined;
	readonly budgetBytes?: number;
	dispose?(clipId: string): void;
	readonly strict?: boolean;
}

export function isClipKindId(value: unknown): value is ClipKindId
export function registerClipKind<D>(kind: PluginClipKind<D>): void
export function unregisterClipKind(id: string): boolean
export function getClipKind<D = Record<string, unknown>>(id: string): PluginClipKind<D> | undefined
export function listClipKinds(): PluginClipKind<any>[]
export function onClipKindsChanged(fn: () => void): () => void
export function missingClipKinds(clips: ReadonlyArray<Pick<PluginClip, "kind">>): string[]
export function normalizeClipData<D>(kind: PluginClipKind<D>, data: unknown): D
export function upgradeClipData<D>(kind: PluginClipKind<D>, clip: PluginClip): PluginClip<D>
export function clipDataProblem(kind: PluginClipKind<any>, data: unknown): string | null
```

The data functions (`normalizeClipData`, `upgradeClipData`, `clipDataProblem`) are pure, so the save path and the server can use them without a kind being registered.

### Id rules

- A kind's id is `owner/name`, 80 characters at most (`isClipKindId`).
- A built-in kind is `builtin/<name>`.
- A plugin's kind is `plugin-<plugin id, dots as dashes>/<name>`, made by `pluginClipKindId` in `lib/desktop/plugin-manifest.ts`. For the plugin `com.example.text-overlay` and the kind `overlay`, that is `plugin-com-example-text-overlay/overlay`.
- `registerClipKind` also requires a whole `version` of 1 or more, `hostTrack: "graphics"`, and no field key twice.

### Add one from a plugin

No change to the app's code. List the kind under `contributes.clipKinds` in `plugin.json`, ask for the `clips.kinds` permission, and call `actionEditor.clips.onRender(id, fn)` from the plugin's page. [Create a plugin](/developers/create-a-plugin) has a worked example. `packages/actioneditor-editor/services/plugins/clip-kinds.ts` turns the manifest's entry into a `PluginClipKind` and asks the plugin's page for each frame: 3 seconds a frame in the preview, 20 seconds in an export, 8,192 pixels a side at most.

### Add a built-in kind

1. Write the `PluginClipKind` beside `packages/actioneditor-editor/plugins/builtin/countdown.ts`, with the id `builtin/<name>`.
2. Add it to `registerBuiltinClipKinds` in `packages/actioneditor-editor/plugins/builtin/index.ts`.
3. Add its words under `inspector.clipKinds.<name>` in the i18n messages (the English the kind carries is the fallback).

### Keep in step

- `packages/actioneditor-editor/services/plugins/clip-kind-names.ts` has its own copy of the format `pluginClipKindId` makes (it imports nothing).
- `CLIP_KIND_ID_MAX` in `lib/desktop/plugin-manifest.ts` is the 80 of `isClipKindId`.

Do not branch on a kind's id where a clip is drawn, listed or inspected. Put what differs in the kind (a field, `renderSync`, `strict`, `naturalDuration`) and read it from the registry.

### Not pluggable yet

- `hostTrack` must be `"graphics"`: a kind cannot bring a track type.
- A kind exists only in the bundles that registered it. A plugin's kind is there only while its page is open; without it the clip is a labelled box and export refuses the project. See [Players and rendering](/developers/players-and-rendering).
- A Lottie clip is still a clip type of its own, handed to the `builtin/lottie` kind by a method each renderer keeps for it.

### Tests

`test/clip-kinds.test.ts`, `test/plugin-clip-kinds.test.ts`, `test/lottie.test.ts`, `test/player-plugins.test.ts`.

## Track types

- **Seam:** track types
- **Defining file:** `packages/actioneditor-core/src/types/track-types.ts`
- **What plugs in:** Nothing at run time. The table is closed
- **Who can add one today:** Built-in code only, by hand, in many files

`TRACK_TYPES` describes the editor's ten track types once: `video`, `audio`, `image`, `text`, `graphics`, `captions`, `presenter`, `scene3d`, `object3d` and `background`. `Track.type` is `TrackTypeId`, a union derived from the table, so the compiler checks it. The lists and per-type switches that used to retype the names read the table instead.

### Functions and types

```ts
export type TrackMediaKind = "video" | "audio" | "image";

export interface TrackTypeDefinition {
  readonly id: string;
  readonly defaultName: string;
  readonly labelKey: string;
  readonly storage: "track-clips" | "engine" | "subtitles";
  readonly holdsMedia: readonly TrackMediaKind[];
  readonly takesVideoSound: boolean;
  readonly holdsNoun: string;
  readonly stillImage: boolean;
  readonly picture: boolean;
  readonly paintOrder: "stack" | "behind";
  readonly stacks: boolean;
  readonly singleton: boolean;
  readonly mcpAddable: boolean;
}

export type TrackTypeId = BuiltinTrackType["id"];
export const TRACK_TYPE_IDS: readonly TrackTypeId[]
export function isTrackTypeId(value: unknown): value is TrackTypeId
export function trackTypeDef(id: TrackTypeId): BuiltinTrackType;
export function trackTypeDef(id: string): BuiltinTrackType | undefined;
```

### Add a type

1. Add a row to `TRACK_TYPES`. Its place in the table is its place in every derived list.
2. Give it its look in `TRACK_TYPE_UI` in `packages/actioneditor-editor/editor/timeline/utils.ts`, which does not compile without it.
3. Add its name under `toolbar.trackTypes.<id>` in `lib/i18n/messages/<locale>/timeline.json`.
4. Write it into each layer the file's header lists under "NOT YET PLUGGABLE": the preview, the export, the audio engine, the converter that saves and reopens it, the stores that edit it, and the components that show it.

Do not retype the names, or add `type === "..."` for a fact that is a column of the table. For a new fact, add a column to `TrackTypeDefinition` and read it with `trackTypeDef`.

### Not pluggable yet

There is no `registerTrackType()`, on purpose. A type added only to the table would be listed, named, validated and given a lane header, and then not drawn, not heard and not saved. Until the drawing, mixing and saving layers read the table (or a per-type hook), a new track type has to be written into each of them by hand. The header of the defining file lists every function.

### Tests

`test/track-types.test.ts`, `test/track-paint-order.test.ts`, `test/media-drop.test.ts`.
