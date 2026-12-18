# Editor plugins

An editor plugin is the one way to add to the editor without changing the app's code. This page is the reference for its manifest and for the machinery that runs it. To write one, start with [Create a plugin](/developers/create-a-plugin); the full guide, with every call and error sentence, is [Writing a plugin](/plugins/docs).

## The manifest

- **Seam:** editor plugins, the manifest
- **Defining file:** `lib/desktop/plugin-manifest.ts`
- **What plugs in:** An editor plugin, through its `plugin.json` and nothing else
- **Who can add one today:** Anyone. The person approves its permissions, and a site may narrow which plugins run (`lib/desktop/plugin-allow.ts`)

The app reads a manifest when a plugin is added and again on every start. Anything it does not recognise is refused. The file is pure (no imports), so the same validator runs in the app's main process, the package reader, the browser store and a tool server's entry. `plugin.json` is read nowhere else.

### Functions and types

```ts
export function parsePluginManifest(json: unknown, options: PluginManifestOptions = {}): PluginManifestResult
export function parsePluginManifestText(source: string, options: PluginManifestOptions = {}): PluginManifestResult
export type PluginManifestResult = { ok: true; manifest: PluginManifest } | { ok: false; error: string };

export interface PluginManifest {
	id: string;
	name: string;
	version: string;
	apiVersion: number;
	author: string;
	description?: string;
	icon?: string;
	main?: string;
	permissions: PluginPermission[];
	secrets: PluginSecretSpec[];
	contributes: PluginContributes;
}

export interface PluginContributes {
	exportDestinations?: PluginLabelledId[];
	commands?: PluginLabelledId[];
	panel?: { label: string; replaces?: string };
	hides?: string[];
	mcpServers?: PluginMcpServer[];
	clipKinds?: PluginClipKindSpec[];
	captionStyles?: PluginCaptionStyleSpec[];
	presets?: Record<string, unknown>;
	fonts?: PluginFontSpec[];
	streamDestinations?: PluginStreamDestinationSpec[];
	textAnimations?: PluginDeclaredSpec[];
	captionAnimations?: PluginDeclaredSpec[];
	transitions?: PluginDeclaredSpec[];
}

export function isPluginId(value: unknown): value is string
export function isPluginPermission(value: unknown): value is PluginPermission
export function describePermission(permission: string): PluginPermissionDescription | null
export function pluginClipKindId(pluginId: string, kind: string): string
export function pluginBuiltinParts(contributes: PluginContributes | null | undefined): { hides: string[]; replaces: string | null }
export function hostAllowed(
	manifest: Pick<PluginManifest, "permissions">,
	grants: readonly string[],
	url: string | URL,
	reservedPorts: readonly number[] = [],
): boolean
```

`PluginContributes` is the whole list of what a manifest can add or take away: export destinations, commands, one panel (which may replace a built-in one), hidden parts, tool servers and clip kinds. There is no key for a transition, a caption look, a font or any other registry.

### Permissions

`PLUGIN_FIXED_PERMISSIONS` is the list of permissions that take no parameter:

```ts
export const PLUGIN_FIXED_PERMISSIONS = [
	"project.read",
	"project.write",
	"media.read",
	"media.import",
	"export.receive",
	"director.tools",
	"ui.panel",
	"secrets",
	"llm.local",
	"clips.kinds",
	"ui.builtins",
	"editor.presets",
	"ai.backend",
	"account.files.read",
	"account.files.write",
	"account.credits",
	"account.post",
] as const;
```

A `network:` permission names one place a plugin may reach, written one way everywhere: `network:hooks.example.com` (https to one named host), `network:local:8188` (a program on this computer) or `network:lan:192.168.1.20:8188` (a device on the home network). A secret's `sendTo` is the same text without `network:` in front. `hostAllowed` is the question the app's main process asks before every request a plugin makes.

### Id rules and limits

- A plugin's `id` is reverse-DNS in lower case, 100 characters at most (`PLUGIN_ID_MAX`). Ids that start with `com.actioneditor.` or `com.contentrewardsai.` are reserved (`PLUGIN_RESERVED_ID_PREFIXES`), and `toolserver.` is kept for tool servers added by their address (`TOOL_SERVER_ID_PREFIX`).
- `apiVersion` must be one of `PLUGIN_API_VERSIONS`, which is `[1]`.
- `plugin.json` is 64 KB at most (`PLUGIN_MANIFEST_MAX_BYTES`).
- At most 32 permissions, 8 secrets, 32 commands, 8 export destinations, 4 tool servers, 8 clip kinds with 24 fields each, 16 hidden parts, 16 each of caption looks, fonts, text animations, caption animations and transitions, 8 stream destinations, and 2 AI backends with 8 models each (the `PLUGIN_MAX_…` constants). One entry of data is 8,192 characters at most (`PLUGIN_CONTRIBUTION_MAX_CHARS`) and all of a manifest's data 49,152 (`PLUGIN_CONTRIBUTIONS_MAX_CHARS`).
- The id of a look, animation, transition or stream destination a plugin adds is `plugin-<plugin id, dots as dashes>/<name>` (`pluginContributionId`). An AI backend's id follows the same rule (`pluginLLMBackendId`).
- A hidden part is `panel.<id>`, `rail.<id>` or `settings.<id>` (`PLUGIN_BUILTIN_PART`). `settings.plugins` and `panel.plugin` can never be hidden (`PLUGIN_UNHIDEABLE_PARTS`).
- A clip kind's name in a project is `plugin-<plugin id, dots as dashes>/<kind id>` (`pluginClipKindId`), 80 characters at most.

### Add a permission

This is a change to the app's code.

1. Add it to `PLUGIN_FIXED_PERMISSIONS`.
2. Add its sentence to `PLUGIN_PERMISSION_MESSAGES` in `lib/desktop/plugin-permission-text.ts` (it does not compile without the entry), and under `permissions` in `lib/i18n/messages/<locale>/plugins.json` in all eight locales.
3. Add it to `FixedPermission` in `public/sdk/v1.d.ts`, then copy that file over `packages/plugin-sdk-types/v1.d.ts`: the two must be the same bytes.
4. Add it to the permissions table in `docs/PLUGINS.md`, section 3.
5. Add the rows it opens to the call table (below). A permission that opens no call, as `ui.builtins` and `editor.presets`, must be named as such in `test/plugin-call-table.test.ts`.
6. Add it to `BROWSER_PLUGIN_PERMISSIONS` in `lib/desktop/plugin-permission-sets.ts` when a plugin kept by a browser page may hold it. Left out, such a plugin is refused there as needing the desktop app. That file holds every list of what a place other than the desktop app may give (a browser page, a livestream player, a cloud render); `test/plugin-permission-sets.test.ts` fails until a new permission is either on the cloud render list or named there as one a cloud render never gives.

### Add a key under contributes

1. Add it to `PluginContributes` and to the field list `readContributes` checks, and read every value of it there: refuse what is not known, require the permission it needs.
2. Keep in step: the tool-server branch of the reader (what a manifest with no code cannot add); the manifest types in `public/sdk/v1.d.ts` and its copy; the `contributes` tables in `docs/PLUGINS.md` and the sample manifests in `test/plugin-docs.test.ts`; the "what it adds" list in `packages/actioneditor-editor/editor/settings/PluginsPanel.tsx`; and `clipKindsOnly` in `packages/actioneditor-editor/services/plugins/broker.ts`, which hands a livestream player `contributes.clipKinds` and the data keys in `PLAYER_DATA_CONTRIBUTIONS` alone.
3. A key that is data (no code of the plugin runs for it) is also added to `PLUGIN_DATA_CONTRIBUTIONS`, is registered and taken away in `packages/actioneditor-editor/services/plugins/contributions.ts`, and needs its count sentence under `adds` in `lib/i18n/messages/<locale>/plugins.json`. The manifest file imports nothing, so it checks shape, count and size only; the registry's own validator runs in `contributions.ts` when the plugin is switched on.

### Not pluggable yet

- A plugin has one side panel. It cannot add a rail section, a Settings tab or a toolbar button.
- The part ids `hides` names are not checked against a list by the validator: an id of the right shape that this editor has no part for is accepted and does nothing. The list is `packages/actioneditor-editor/editor/builtin-parts.ts` ([Editor interface](/developers/editor-interface)).
- No `contributes` key reaches the AI-provider registries. `contributes.llmBackends` reaches the LLM-backend registry, under its own permission `ai.backend`, registered by `packages/actioneditor-editor/services/plugins/llm-backends.ts` and never passed on to a livestream player ([AI](/developers/ai)). The transition, caption-animation and text-animation registries are reached with a description (keyframes) only, never with code.

### Tests

`test/plugin-manifest.test.ts`, `test/plugin-builtins.test.ts` (hides and replaces), `test/plugin-clip-kinds.test.ts`, `test/plugin-permission-text.test.ts` (a sentence per permission, per locale), `test/plugin-call-table.test.ts`, `test/plugin-contributions.test.ts` (the data keys: what is refused, what is registered and taken away), `test/plugin-llm-contribution.test.ts` (`llmBackends` and `ai.onComplete`) and `test/plugin-docs.test.ts` (the guide and the types against the manifest file).

## The broker and the call table

These files run a plugin. They read the manifest seam and own no seam of their own.

| File | What it does |
|---|---|
| `packages/actioneditor-editor/services/plugins/broker.ts` | The editor's side of plugins. For every plugin that is switched on and has a page it keeps one hidden sandboxed frame and gives it one `MessagePort`. That port is the plugin's identity. |
| `packages/actioneditor-editor/services/plugins/line.ts` | One plugin's message line. Every call is checked here before anything runs: it must be a row of the call table, the person must have approved that row's permission, and it must be within the size, rate and time limits. |
| `packages/actioneditor-editor/services/plugins/call-table.ts` | Every call a plugin can make, and the permission each needs. The broker answers nothing that is not in it. |
| `packages/actioneditor-editor/services/plugins/handlers.ts` | What each call does (with `handlers-network.ts`, `handlers-ai.ts` and `handlers-account.ts` beside it). |
| `packages/actioneditor-editor/services/plugins/clip-kinds.ts` | Registers a plugin's clip kinds with the clip-kind registry and asks the plugin's page for each frame. |
| `packages/actioneditor-editor/services/plugins/builtins.ts` | The set of built-in parts that plugins hide now. |
| `packages/actioneditor-editor/services/plugins/render-anywhere.ts` | Whether the open site requires that every clip renders anywhere. |
| `packages/actioneditor-editor/services/plugins/player.ts` | Plugins in a livestream player, narrowed to drawing clips. |

```ts
export function startPluginBroker(options: { clipKindsOnly?: boolean } = {}): () => void

export type PluginCallPermission = PluginFixedPermission | "network" | "account" | null;
export interface PluginCallSpec {
	permission: PluginCallPermission;
	stage: 2 | 3 | 4 | 5;
	timeoutMs?: number;
	blobs?: boolean;
}
export function pluginCallSpec(method: PluginMethod): PluginCallSpec
export function isCallGranted(permission: PluginCallPermission, grants: readonly string[]): boolean
```

What travels on a plugin's line:

```
plugin → editor   { id, method, params }            a call
editor → plugin   { id, result } | { id, error }    its answer
editor → plugin   { req, event, params }            the editor asks (a ping, "run this command")
plugin → editor   { res, result } | { res, error }  the answer to that
editor → plugin   { event, params }                 news, no answer wanted
plugin → editor   { ready: 1 }                      the plugin's script has the port
```

A refused call is answered with one of the `PluginCallErrorCode` values: `refused`, `unknown`, `unavailable`, `too_large`, `rate`, `timeout` or `failed`. The limits are `PLUGIN_CALL_LIMITS`: 1 MB of parameters a call, 30 seconds a call unless its row names a time of its own, 120 calls in a burst given back at 60 a second, and 32 calls being answered at once.

### Add a call

1. Add a row to `PLUGIN_CALL_TABLE`. Its permission is one of `PLUGIN_FIXED_PERMISSIONS`, `"network"`, `"account"` or `null`.
2. Add its handler under the same name in `handlers.ts` or one of the three files beside it.
3. Add the method to `public/sdk/v1.js` and its type to `public/sdk/v1.d.ts`, copied over `packages/plugin-sdk-types/v1.d.ts`.
4. Add its entry to `docs/PLUGINS.md`.

`test/plugin-call-table.test.ts` holds the rows, the handlers and the SDK to one list, and `test/plugin-docs.test.ts` holds the guide to it. Do not answer a method in the broker or the line that has no row, and do not check a grant in a handler in place of the row's `permission`: the line checks it before any handler runs.

## Which plugins may run

A site states a policy in its manifest (`plugins.allow`), read by `lib/desktop/plugin-allow.ts`:

```ts
export type PluginAllowPolicy = "directory" | "directory+actioneditor" | "any";
export function pluginAllowedOn(policy: PluginAllowPolicy, workSite: string, plugin: PluginAllowSubject): boolean
```

`directory` allows only plugins installed from that site's own directory, `directory+actioneditor` adds actioneditor.com's, and `any` also allows plugins the person added from a file or a link. A developer folder always runs. A plugin the policy does not allow stays installed, switched off, and says so. This is enforced by the app, not against a changed copy of it.
