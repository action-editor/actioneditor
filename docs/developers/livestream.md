# Livestream

Two seams shape a livestream: where it can be sent, and what a playlist can hold. A plugin can add a destination from its `plugin.json`; what a playlist can hold is built-in code. A plugin can also add a clip kind that a player draws: see [Players and rendering](/developers/players-and-rendering).

## Livestream destinations

- **Seam:** livestream destinations
- **Defining file:** `lib/livestream/destinations.ts`
- **What plugs in:** A preset (a `StreamDestinationProvider`): the server address a platform gives everyone, where to find the stream key, and what the platform asks of the stream
- **Who can add one today:** Built-in code, and a plugin. There are five built in: `youtube`, `twitch`, `facebook`, `kick` and `custom` (any other RTMP server). A plugin lists its own under `contributes.streamDestinations` in its `plugin.json`, with the `editor.presets` permission ([Create a plugin](/developers/create-a-plugin)); each is registered with `registerStreamDestination` under the id `plugin-<plugin id, dots as dashes>/<name>` while the plugin is on. A destination picker that is already open is not told of the change

A preset is data. Choosing one only fills in the address: what is saved and what FFmpeg is given stay the `{ url, key }` they always were. Nothing here signs in to a platform or calls one. A stream key is typed by the person, kept on their computer, and never put in a message the file makes.

### Functions and types

```ts
export type StreamProtocol = "rtmp" | "rtmps";

export interface StreamDestinationProvider {
	id: string;
	label: string;
	ingest: {
		url: string | ((opts: StreamIngestOptions) => string);
		protocol: StreamProtocol;
		requiresTls: boolean;
	};
	keyHelp: {
		label: string;
		whereToFindUrl: string;
		placeholder: string;
	};
	limits?: {
		maxBitrateKbps?: number;
		maxResolution?: string;
		keyframeSeconds?: number;
	};
	validateKey?(key: string): string | null;
}

export const CUSTOM_STREAM_DESTINATION_ID = "custom";
export const ALL_STREAM_DESTINATIONS: StreamDestinationProvider[]
export function isStreamDestinationId(value: unknown): value is string
export function registerStreamDestination(provider: StreamDestinationProvider): () => void
export function streamDestination(id: unknown): StreamDestinationProvider
export function fixedIngestUrl(provider: StreamDestinationProvider): string | null
export function destinationNeedsTls(provider: StreamDestinationProvider, url: string): boolean
export function streamKeyAdvice(provider: StreamDestinationProvider, key: string): string | null
export function streamLimitsText(provider: StreamDestinationProvider): string
```

`registerStreamDestination` returns the call that takes the preset away again. A built-in preset cannot be replaced, and a descriptor that could not work throws.

### Id rules

The id is lower-case letters, digits, `-` and `_`, 40 at most, starting with a letter or digit. It is saved with the destination, so it is never renamed. A registered preset must have an `rtmp` or `rtmps` address (or none, for one the person pastes), `requiresTls` for `rtmps`, and an https key page.

### Add one

From the app's own code: a descriptor in `BUILT_IN`, or a call to `registerStreamDestination`.

Nothing else lists presets: the picker (`packages/actioneditor-editor/editor/LocalLivestreamParts.tsx`) draws `ALL_STREAM_DESTINATIONS`. What is saved and sent stays `{ url, key }` (`lib/livestream/local-playlist.ts`; `parseStreamTargets` in `lib/desktop/node/live-stream.ts` checks the address again). The first test in `test/stream-destinations.test.ts` pins the built-in ids, in order.

Do not branch on a preset's id where a destination is typed, saved or sent; the one id code may name is `CUSTOM_STREAM_DESTINATION_ID`. What differs between platforms is a field of the descriptor. Do not put a stream key in any text a descriptor returns.

### Not pluggable yet

- No pack or site setting reaches `registerStreamDestination`. A plugin does, through `contributes.streamDestinations`, in the editor only: a livestream player does not register destinations.
- A preset only fills in an address. It cannot sign in to a platform, fetch a key, or change how the stream is encoded (`limits` is told to the person, not applied).
- Labels and advice are English text in the descriptor, not i18n messages.

### Tests

`test/stream-destinations.test.ts`.

## Playlist item kinds

- **Seam:** livestream playlist item kinds
- **Defining file:** `lib/livestream/item-kinds.ts`
- **What plugs in:** A kind of playlist item, as one descriptor holding what differs between kinds
- **Who can add one today:** Built-in code only. There are two kinds, `source` and `template_group`. There is no register call: the table is fixed when the file loads

`lib/livestream/settings.ts` (stored rows, the play order), `lib/livestream/playlists.ts` (an account playlist) and `lib/livestream/local-playlist.ts` (one saved in the browser) look a kind up in the table instead of each branching on it.

### Functions and types

```ts
export type PlaylistItemKind = "source" | "template_group";

export interface PlaylistItemKindDescriptor<I extends PlaylistItem = PlaylistItem> {
	id: I["kind"];
	label: string;
	usesMergeRows: boolean;
	parseStored(o: Record<string, unknown>, base: ItemBase): I | null;
	expand(item: I, rows: readonly MergeRowHint[]): SlotSeed[];
	rename(item: I, patch: { name?: string; durationSec?: number }): I;
}

export function isPlaylistItemKind(value: unknown): value is PlaylistItemKind
export function itemKindOf<I extends PlaylistItem>(item: I): PlaylistItemKindDescriptor<I>
export function parseStoredItem(o: Record<string, unknown>, base: ItemBase): PlaylistItem | null
export function expandItem(item: PlaylistItem, rows: readonly MergeRowHint[]): SlotSeed[]
export function renameItem<I extends PlaylistItem>(item: I, patch: { name?: string; durationSec?: number }): I
```

### Add a kind

1. Add a member to `PlaylistItemKind` and `PlaylistItem` in `lib/livestream/settings.ts`.
2. Add its descriptor to the table. The table's type fails to compile until the descriptor exists.
3. Add an entry to `ACCOUNT_ITEM_KINDS` in `lib/livestream/playlists.ts` (an account playlist: what needs the account's pipelines, templates and queue) and to `LOCAL_ITEM_KINDS` in `lib/livestream/local-playlist.ts` (a playlist saved in the browser). Both fail to compile the same way.

The id is saved in every playlist, so it is never renamed.

The three tables are apart because of where they run: the descriptor is pure, an account playlist's entry is server code, and a browser playlist's entry reads that browser's pipelines and files.

```ts
// lib/livestream/playlists.ts: one entry per kind
interface AccountItemKind<I extends PlaylistItem> {
	parseIncoming(o: Record<string, unknown>, base: ItemBase, ctx: McpToolContext): Promise<I>;
	mergeRows(item: I, groups: PlaylistSettings["groups"], ctx: McpToolContext): Promise<MergeRowHint[]> | null;
	listRow(item: I, position: number, at: { … }): Promise<PlaylistItemRow>;
	playSlot(item: I, slot: ExpandedSlot, at: { ctx: McpToolContext; pl: PlaylistRecord }): Promise<ResolvedSlot>;
	convert(item: I, op: { ctx: McpToolContext; pl: PlaylistRecord; playlistId: string }): Promise<ConvertItemResult>;
	fork?(item: I, op: { … }): Promise<{ localGroupId: string; templatesByRatio: Record<string, string> }>;
}
```

`assertIncomingItems`, `loadGroupRows`, `listPlaylistItems`, `resolvePlaySlots`, `convertPlaylistItem` and `forkPlaylistGroup` look a kind up there and do not branch on it.

### Not on the seam yet

These still branch on `kind` and are found by hand. Keep them in step with the table:

- `packages/actioneditor-editor/editor/LivestreamDetailDrawer.tsx`: the rows it draws and the buttons it offers per kind;
- the tool descriptions in `lib/mcp/tools/livestream.ts`, which spell the two kinds out for an agent.

Do not add another `item.kind === …` where the answer could be a field of the descriptor, as `usesMergeRows` is.

### Not pluggable yet

No plugin, site or pack adds a kind. What else a new kind touches (the players, the MCP schemas, the drawer) is not reached from the table.

### Tests

`test/livestream-item-kinds.test.ts`, with `test/livestream-item-kinds.fixtures.ts`. `test/livestream-account-kinds.test.ts` (an account playlist's answers, against `test/livestream-account-kinds.expected.json`, printed before its branches became a table).
