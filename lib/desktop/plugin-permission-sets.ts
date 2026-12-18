/**
 * PERMISSION SETS: which plugin permissions a place that is not the desktop
 * app may give. One file, so the lists cannot drift apart or away from
 * PLUGIN_FIXED_PERMISSIONS (./plugin-manifest.ts), where every permission is
 * defined. Each list is typed by that one, so a name that is not a real
 * permission does not compile, and test/plugin-permission-sets.test.ts checks
 * the same at run time.
 *
 * What is listed here:
 * - BROWSER_PLUGIN_PERMISSIONS: what a plugin kept by a browser page may ask
 *   for (the editor published as an artifact, a site's web editor;
 *   ./browser-plugins.ts). A plugin that asks for anything else is refused
 *   there as needing the desktop app. A site's own editor adds the
 *   `account.*` family on top (`isPluginAccountPermission`).
 * - DRAWING_PLUGIN_PERMISSIONS: the grants a plugin is given where nobody is
 *   there to answer a prompt and its only job is to draw a saved template: a
 *   livestream player (packages/actioneditor-editor/services/plugins/player.ts)
 *   and a cloud render (.../plugins/cloud-render.ts). `clips.kinds` lets its
 *   page draw its own clips (it is handed a clip's settings, a time and a
 *   size, and answers with a picture). `editor.presets` opens no call: it is
 *   data in plugin.json the host reads and draws with.
 * - CLOUD_RENDER_PLUGIN_PERMISSIONS: the allow-list for a cloud render. The
 *   same two today. A plugin approved for cloud render is given those of
 *   them it declared (`cloudRenderGrants`), and nothing else it declared.
 *
 * To let a cloud render give one more permission: add it to
 * CLOUD_RENDER_PLUGIN_PERMISSIONS, and only when it reads or sends nothing
 * (see "Do not"). Then update the list in docs/PLUGINS.md ("Cloud rendering")
 * and the test named below, which names what must never be in it.
 * To add a permission to the browser list: add it to
 * BROWSER_PLUGIN_PERMISSIONS (./plugin-manifest.ts's header lists the rest).
 *
 * Keep in step:
 * - `clipKindsOnly` in packages/actioneditor-editor/services/plugins/broker.ts,
 *   which narrows a running list to the same two grants by what each one
 *   lets a plugin do (draw; add data);
 * - the warning on the owner's page
 *   (app/(workspace)/workspace/settings/site/site-client.tsx).
 *
 * Do not: add to the drawing or cloud lists anything that reaches an account
 * (`account.*`), the network (`network:*`), stored values or keys (`secrets`),
 * AI (`llm.local`, `ai.backend`), tool servers or the Director
 * (`director.tools`), the project or its media (`project.*`, `media.*`,
 * `export.receive`), or the interface (`ui.*`). A cloud render machine runs
 * for many accounts; a plugin there draws and does nothing else.
 *
 * Pure and browser-safe. Tests: test/plugin-permission-sets.test.ts.
 */
import type { PluginFixedPermission } from "./plugin-manifest";

/** What a plugin kept by a browser page may ask for. `ai.backend` is left out on purpose (./browser-plugins.ts says why). */
export const BROWSER_PLUGIN_PERMISSIONS: readonly PluginFixedPermission[] = [
	"project.read",
	"project.write",
	"media.read",
	"media.import",
	"ui.panel",
	"ui.builtins",
	"clips.kinds",
	"director.tools",
	"export.receive",
	"editor.presets",
];

/** Draw its own clips. */
export const PLUGIN_DRAW_PERMISSION = "clips.kinds" satisfies PluginFixedPermission;
/** Add data the host draws with. Opens no call. */
export const PLUGIN_DATA_PERMISSION = "editor.presets" satisfies PluginFixedPermission;

/** The grants of a plugin that only draws a saved template: a livestream player's, a cloud render's. */
export const DRAWING_PLUGIN_PERMISSIONS: readonly PluginFixedPermission[] = [PLUGIN_DRAW_PERMISSION, PLUGIN_DATA_PERMISSION];

/** The one allow-list for a cloud render: what a plugin may be given on a cloud render machine. */
export const CLOUD_RENDER_PLUGIN_PERMISSIONS: readonly PluginFixedPermission[] = DRAWING_PLUGIN_PERMISSIONS;

/** Of what a plugin declares, what a livestream player gives it. */
export function drawingGrants(declared: readonly string[]): PluginFixedPermission[] {
	return DRAWING_PLUGIN_PERMISSIONS.filter((permission) => declared.includes(permission));
}

/** Of what a plugin declares, what a cloud render gives it. Everything else it declared is dropped. */
export function cloudRenderGrants(declared: readonly string[]): PluginFixedPermission[] {
	return CLOUD_RENDER_PLUGIN_PERMISSIONS.filter((permission) => declared.includes(permission));
}

/** Whether a cloud render could run this plugin at all: it must be able to draw. */
export function cloudRenderCanDraw(declared: readonly string[]): boolean {
	return cloudRenderGrants(declared).includes(PLUGIN_DRAW_PERMISSION);
}
