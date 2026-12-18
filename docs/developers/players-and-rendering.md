# Players and rendering

A clip that a plugin draws exists only where that plugin is running. Two seams carry that rule: one says what a saved template needs that not every place has, and the other lets a livestream player draw plugin clips.

## Render anywhere, in short

| Where | What happens to a plugin's clip |
|---|---|
| The editor, with the plugin switched on | Drawn in the preview and in the editor's own export |
| The editor, without the plugin | The clip stays in the project unchanged, shows as a locked, labelled box, and export refuses the project |
| A cloud render on ShotStack | Refused before it is sent: HTTP 422, code `TEMPLATE_NEEDS_PLUGIN`. ShotStack never runs plugins |
| A cloud render on a cloud editor (our editor on the site's render machine) | Drawn when the site's owner switched cloud plugin render on and approved that plugin at that version. Otherwise the export refuses the project, as in an editor without the plugin |
| A livestream player with the plugin | Drawn. The plugin holds the `clips.kinds` grant, and `editor.presets` when it asks for it, and no other |
| A livestream player without the plugin | The clip is left out of the picture; the rest of the template plays |
| A site whose owner requires render anywhere | No plugin draws clips while that site holds the open work, except one the owner approved for cloud render |

Clip kinds built into the editor (`builtin/<name>`) are not plugins: they are drawn wherever the editor's bundle runs, and none of the rows above applies to them.

## What a template requires

- **Seam:** what a template requires, render anywhere
- **Defining file:** `lib/template/requires.ts`
- **What plugs in:** A renderer that runs away from the editor (a render machine, a cloud service) calls the check before it sends or draws an edit. Also: another thing a template may need that not every place has
- **Who can add one today:** Built-in code only. `renderShotStack` in `integrations/shotstack/render.ts` is the one caller today

A plugin clip is saved in the edit, each with its own `kind`. The file reads the clip kinds seam by the shape of the id alone and names no kind: `builtin/<name>` needs nothing, anything else is a requirement. Nothing is stored: the answer is read from the edit each time, so it cannot go stale.

### Functions and types

```ts
export interface TemplateRequirements {
	clipKinds: string[];
	plugins: string[];
}

export function isBuiltinClipKind(kind: string): boolean
export function shortPluginIdOfKind(kind: string): string | null
export function pluginClipKindsIn(edit: unknown): string[]
export function templateRequirements(edit: unknown): TemplateRequirements
export function templateRendersAnywhere(edit: unknown): boolean
export function requirementsMessage(requires: TemplateRequirements): string

export const TEMPLATE_NEEDS_PLUGIN = "TEMPLATE_NEEDS_PLUGIN";
export class TemplateNeedsPluginError extends Error {
	readonly code = TEMPLATE_NEEDS_PLUGIN;
	readonly status = 422;
}
export function assertTemplateRendersAnywhere(edit: unknown): void
export function withTemplateRequirements<T extends { edit?: unknown }>(row: T): T & { requires: TemplateRequirements }
```

### Who reads it

- `integrations/shotstack/render.ts` asks `siteRenderRoute` (`lib/site/plugin-cloud-render-server.ts`) and then calls `assertTemplateRendersAnywhere` before every ShotStack render. Its callers `integrations/shotstack/queue.ts` and `integrations/agentcash/shotstack-routes.ts` turn the error into a 422.
- `lib/editor/template-routes.ts` adds `requires` to each template row, so a client can see what a template needs before it asks for a render.
- Template packs and template sources describe what they offer with it ([Templates](/developers/templates)).

- `lib/site/plugin-cloud-render.ts` decides from `requires` whether a cloud editor may render the template, and what the site's render-anywhere rule says of it (below).

A ShotStack render refuses a plugin's clip whatever the site says. No setting sends such an edit to ShotStack.

### The site setting

A site's owner can ask that every clip renders anywhere: the setting `pluginRenderAnywhere` in `lib/site/settings.ts`, off by default, published in the site's manifest as `plugins.renderAnywhere`. In the editor it acts through `packages/actioneditor-editor/services/plugins/render-anywhere.ts`:

- while that site holds the open work, `clips.onRender` is refused with a sentence that says so, so a plugin's kinds are never offered;
- clips made before become the same labelled boxes as for any missing kind;
- a livestream player on that site runs no plugin;
- a registered font that would not render anywhere is not offered.

The site is the one the desktop app is signed in to, or the page's own in a site's web editor.

A plugin the owner approved for cloud render (next section) is the exception: its clips render in the editor and on the site's cloud machines, so on that site it keeps drawing, at the approved version only.

On the server the rule is `renderAnywhereCheck` in `lib/site/plugin-cloud-render.ts`, read with the site's settings by `lib/site/plugin-cloud-render-server.ts`. When the owner asks for render anywhere and a template has a clip whose plugin is not approved for cloud render:

- a template that is opened, created or saved (`lib/editor/template-routes.ts`) carries `renderAnywhere` in the reply: `{ code: "RENDER_ANYWHERE_REQUIRED", missing, clipKinds, message }`. The save itself is not refused, because a refused save loses work and clips made before the rule are still in templates;
- a template pack sent to the site (`app/api/site/template-packs/route.ts`) is refused with HTTP 422.

### Plugins in cloud renders

Two site settings, both off or empty by default (`lib/site/settings.ts`), published in the manifest as `plugins.cloudRender`:

- `pluginCloudRender`: whether plugins run on the site's cloud render machines at all;
- `pluginCloudRenderPlugins`: the plugins that may. Each entry is `{ id, version, sha256 }`: one version of one plugin of the site's own directory, fixed by its file. A new version is a new approval.

The owner sets both on the Site page (`app/(workspace)/workspace/settings/site/site-client.tsx`). The rule and every decision made from it are pure functions in `lib/site/plugin-cloud-render.ts`:

```ts
export interface CloudRenderPlugin { id: string; version: string; sha256: string }
export interface CloudRenderRule { on: boolean; plugins: readonly CloudRenderPlugin[] }

export function parseCloudRenderPlugins(raw: unknown): CloudRenderPlugin[] | undefined
export function cloudRenderRuleFromManifest(text: string): CloudRenderRule | null
export function isApprovedForCloudRender(rule: CloudRenderRule, plugin: { id: string; version: string; sha256?: string | null }): boolean
export function cloudPluginDecision(requires: Pick<TemplateRequirements, "clipKinds">, rule: CloudRenderRule): CloudPluginDecision
export function renderRoute(requires, rule, request: { target: "shotstack" | "cloud-editor"; cloudEditorPath: boolean }): RenderRoute
export function renderAnywhereCheck(requires, site: { renderAnywhere: boolean; cloudRender: CloudRenderRule })
```

`renderRoute` says where a render request goes:

| The template | The setting | Answer |
|---|---|---|
| Needs no plugin | any | Where it was asked to go |
| Needs a plugin | off | Refused: 422 `TEMPLATE_NEEDS_PLUGIN`, "cloud plugin render is off" |
| Needs a plugin | on, a needed plugin not approved | Refused: 422, naming the plugin |
| Needs a plugin | on, all approved | A cloud editor, with the approved plugins to load. A ShotStack request has no cloud editor path, so it is refused with a sentence that says to use the editor's own render |

A cloud editor is our editor in Chrome on a render machine: the page at `/worker` (`app/(embeds)/worker/worker-boot.tsx`). Before a render draws, `readyCloudRenderPlugins` (`packages/actioneditor-editor/services/plugins/cloud-render.ts`) starts the approved plugins the open project's clips need. It is called from `exportProjectToBlob` (`lib/editor/automation.ts`), which every video export goes through, and from the loader the template render tools use (`packages/actioneditor-editor/services/mcp-relay-handlers.ts`). On that page:

- the plugins are added by `installForCloudRender` in `lib/desktop/browser-plugins.ts`: only approved ones, fetched from the site's own directory route for the approved version, and the file must have the approved sha256;
- the broker runs narrowed to drawing, as in a livestream player, in the same sandboxed frame;
- a plugin is given the grants of `CLOUD_RENDER_PLUGIN_PERMISSIONS` (`lib/desktop/plugin-permission-sets.ts`) that it declared: `clips.kinds` and `editor.presets`. Nothing else it declared is given, and it keeps no stored values there;
- what is no longer approved is switched off before the next render.

It does nothing in a person's own tab or desktop app, which render with the plugins that person switched on.

### Add a renderer

For a renderer that cannot run plugins:

1. Call `assertTemplateRendersAnywhere(edit)` before the renderer sends or draws the edit.
2. Pass `TemplateNeedsPluginError` on with its `code` and `status`.

For a render path that runs our editor on a cloud machine: call `readyCloudRenderPlugins()` after the project is loaded and before it draws. Do not name a kind or a plugin in the path.

To add another thing a template may need: a field of `TemplateRequirements`, filled in `templateRequirements`, named by `requirementsMessage` and refused by `assertTemplateRendersAnywhere`.

### Keep in step

- The id rule, written twice: `pluginClipKindId` in `lib/desktop/plugin-manifest.ts` makes `plugin-<id, dots as dashes>/<kind>`, and `PLUGIN_OWNER_PREFIX` and `BUILTIN_OWNER` in the defining file read it back.
- The bucket name `pluginClips`, with the side-band's own in `lib/editor/extensions.ts`.
- The editor's half of the rule, in the render-anywhere file named above, whose header lists the files the setting passes through.

Do not add a list of kinds here. A new built-in kind changes nothing as long as its id starts with `builtin/`.

### Not pluggable yet

A plugin's clip is drawn only where that plugin's page runs: the editor, its own export, a livestream player, and a cloud editor for a plugin the site's owner approved for cloud render. A renderer that is not our editor (ShotStack) runs no plugin, and a plugin cannot mark a kind of its own as one that renders there. A template that names only a plugin's data (a transition, an animation, a font) and none of its clips does not load that plugin in a cloud render.

### Tests

`test/template-requires.test.ts`, `test/site-render-anywhere.test.ts`.

## Players that draw plugin clips

- **Seam:** players that draw plugin clips
- **Defining file:** `packages/actioneditor-editor/services/plugins/player.ts`
- **What plugs in:** A page that plays saved templates away from the editor
- **Who can add one today:** Built-in code only. There are two: the OBS Browser Source page (`src/routes/live/obs/player.tsx`) and the player window for a playlist kept in the browser (`src/routes/guest.live.tsx`, `components/guest-editor/guest-live-player.tsx`)

A player draws templates with the editor's engine, and a template may hold clips a plugin draws: a text or picture laid over the stream, a clock, a ticker. The player runs the plugin broker narrowed to drawing (`clipKindsOnly`): a plugin there is handed a clip's settings, a time and a size and answers with a picture, and every other call is refused.

- **In the desktop app's player window** the plugins are the ones the person switched on in the app.
- **In an OBS Browser Source** there is nobody to switch anything on, and its storage starts empty. Where the site's owner switched plugins on for the site's pages, the plugins a template's clips need are added from the site's own directory (`installForClipKinds` in `lib/desktop/browser-plugins.ts`).
- **Where the site requires render anywhere**, an OBS source adds no plugin for clips, and in the desktop app's player window only a plugin approved for cloud render draws, as in the editor.

The clips a player draws for plugins are the clip kinds of editor plugins. To make one, see [Create a plugin](/developers/create-a-plugin).

### Functions and types

```ts
export const PLAYER_CLIP_KINDS_WAIT_MS = 8_000;
export function startPlayerPlugins(): () => void
export async function readyPlayerClipKinds(kinds: readonly string[], timeoutMs = PLAYER_CLIP_KINDS_WAIT_MS): Promise<boolean>
```

### Add a player page

1. Call `startPlayerPlugins()` once when the page starts, and the function it returns when the page goes.
2. Make each template with `buildPlayerTemplate` (`packages/actioneditor-editor/services/player-template.ts`), which calls `readyPlayerClipKinds` for the kinds the template names.
3. Have the page's route put `<BrowserPluginsMeta on={…}>` in the page, from `browserPluginsForPage()` (`lib/site/browser-plugins-page.tsx`), as the two existing routes do. Without the tag no plugin runs on a site's page.

### Keep in step

- `clipKindsOnly` in `packages/actioneditor-editor/services/plugins/broker.ts` and `PLAYER_GRANT` in `lib/desktop/browser-plugins.ts`: both name what a player's plugin may hold: `clips.kinds` to draw, and `editor.presets` (`PLAYER_DATA_GRANT`) for the looks, fonts, described animations and transitions in `PLAYER_DATA_CONTRIBUTIONS` (`packages/actioneditor-editor/services/plugins/contributions.ts`). Those are data, so no code of the plugin runs for them and no prompt is needed.
- `selectPlayerPluginStore` and `installForClipKinds` in the browser plugins file, which keep a player's plugins in their own store and add them only from the site's own directory.
- The kind id's shape (`pluginClipKindId`), by which `installForClipKinds` finds a kind's plugin in the directory.

Do not start the full broker in a player, or give a plugin there any grant but `clips.kinds` and `editor.presets`. Do not name a plugin or a kind in the player: what a template needs is read from its clips (`pluginClipKindsIn`).

### Not pluggable yet

- No plugin, pack or site setting adds a player page.
- An OBS source adds plugins from its own site's directory only, never from a file or another site.
- A server-side render refuses a template that has a plugin's clip, as described above.

### Tests

`test/player-plugins.test.ts`.
