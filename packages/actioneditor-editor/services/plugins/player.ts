/**
 * PLUGGABLE SEAM: players that draw plugin clips (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Plugins in a livestream player: the OBS Browser Source page
 * (app/(embeds)/live/obs/player) and the player window for a playlist kept in
 * this browser (components/guest-editor/guest-live-player.tsx).
 *
 * A player draws templates with the editor's engine, and a template may hold
 * clips a plugin draws: a text or picture laid over the stream, a clock, a
 * ticker. Those are drawn only where the plugin's page is running, so the
 * player runs the broker too, narrowed to drawing (`clipKindsOnly` in
 * ./broker.ts): a plugin there is handed a clip's settings, a time and a size
 * and answers with a picture, and every other call is refused.
 *
 * - In the desktop app's player window the plugins are the ones the person
 *   switched on in the app.
 * - In an OBS Browser Source there is nobody to switch anything on, and its
 *   storage starts empty. Where the site's owner switched plugins on for its
 *   pages, the plugins a template's clips need are added from the site's own
 *   directory (`installForClipKinds`, lib/desktop/browser-plugins.ts).
 * - Where the site asks that every clip render anywhere
 *   (./render-anywhere.ts) no plugin draws, here as in the editor.
 *
 * A clip whose plugin is not there is left out of the picture; the rest of
 * the template plays.
 *
 * A plugin also adds data from its plugin.json: caption looks, text and
 * caption animations, transitions, fonts (./contributions.ts). A player
 * registers those too, for a plugin that holds `editor.presets`, so a
 * playlist item that uses one draws as it does in the editor. That is not a
 * second thing a plugin may do here: the grant opens no call, the host reads
 * the JSON and draws with its own code, and a plugin that only adds data gets
 * no frame in a player at all (`clipKindsOnly`).
 *
 * What plugs in: a page that plays saved templates away from the editor.
 * Built-in code only, two today (the two named above). The clips it draws
 * for plugins are the clip kinds of editor plugins (`contributes.clipKinds`
 * in plugin.json, lib/desktop/plugin-manifest.ts).
 *
 * To add a player page:
 * - call `startPlayerPlugins()` once when the page starts, and the function
 *   it returns when the page goes;
 * - make each template with `buildPlayerTemplate` (../player-template.ts),
 *   which calls `readyPlayerClipKinds` for the kinds the template names;
 * - have its route put `<BrowserPluginsMeta on={…}>` in the page, from
 *   `browserPluginsForPage()` (lib/site/browser-plugins-page.tsx), as
 *   src/routes/live/obs/player.tsx and src/routes/guest.live.tsx do. Without
 *   the tag `browserPluginsOn()` is false on a site's page and no plugin
 *   runs there.
 *
 * Keep in step:
 * - `clipKindsOnly` in ./broker.ts and DRAWING_PLUGIN_PERMISSIONS in
 *   lib/desktop/plugin-permission-sets.ts (given by `playerGrants` in
 *   lib/desktop/browser-plugins.ts): both name `clips.kinds` as the one grant
 *   that lets a player's plugin do something, and `editor.presets` as the one
 *   that lets its plugin.json add data;
 * - PLAYER_DATA_CONTRIBUTIONS in ./contributions.ts, the `contributes` keys a
 *   player registers, with what `registeredIdsIn` (lib/template/requires.ts)
 *   reads from a template so the player can wait for them;
 * - `selectPlayerPluginStore` and `installForClipKinds` in
 *   lib/desktop/browser-plugins.ts, which keep a player's plugins in their
 *   own store and add them only from the site's own directory;
 * - the kind id's shape (`pluginClipKindId`, lib/desktop/plugin-manifest.ts),
 *   by which `installForClipKinds` finds a kind's plugin in the directory.
 *
 * Do not: start the full broker in a player, or give a plugin there any
 * grant but `clips.kinds` and `editor.presets`. Do not read a plugin store before
 * `selectPlayerPluginStore()` has run: it does nothing once the store is
 * open, and the page would then use the editor's. Do not name a plugin or a
 * kind here; what a template needs is read from its clips
 * (`pluginClipKindsIn`, ./player-kinds.ts).
 *
 * Not pluggable yet: a plugin's clip is drawn only in a page that runs the
 * plugin (the editor, these players, and a cloud editor for a plugin the
 * site's owner approved for cloud render: ./cloud-render.ts, which is not a
 * player). A ShotStack render refuses a template that has one
 * (lib/template/requires.ts). An OBS source adds
 * plugins from its own site's directory only, never from a file or another
 * site.
 *
 * Tests: test/player-plugins.test.ts.
 */
import { desktopBridge } from "@/lib/desktop/bridge";
import { installForClipKinds, selectPlayerPluginStore } from "@/lib/desktop/browser-plugins";
import { browserPluginsOn } from "@/lib/desktop/browser-plugins-switch";
import { registerBuiltinClipKinds } from "../../plugins/builtin";
import { type PlayerRegisteredIds, pluginClipKindsIn, unregisteredClipKinds, unregisteredIds, waitForClipKinds, waitForRegisteredIds } from "./player-kinds";
import { renderAnywhere } from "./render-anywhere";

export { pluginClipKindsIn };

/** How long a template waits for its plugins' pages to start before it plays without them. */
export const PLAYER_CLIP_KINDS_WAIT_MS = 8_000;

/**
 * Start drawing plugins' clips in this page. Returns the function that stops it.
 * The broker is fetched when asked for, so a page that only imports this file
 * does not carry the editor's plugin code until a player starts.
 */
export function startPlayerPlugins(): () => void {
	if (typeof window === "undefined") return () => undefined;
	registerBuiltinClipKinds();
	// Before the first read, here and in `readyPlayerClipKinds`: the broker may start after a template asks.
	selectPlayerPluginStore();
	let stopped = false;
	let stop: (() => void) | null = null;
	void import("./broker")
		.then(({ startPluginBroker }) => {
			if (!stopped) stop = startPluginBroker({ clipKindsOnly: true });
		})
		.catch((err) => console.warn("[live player] plugins could not be started", err));
	return () => {
		stopped = true;
		stop?.();
		stop = null;
	};
}

/** True where a plugin could come to draw: the desktop app's plugins, or a page that keeps its own. */
function pluginsMayRun(): boolean {
	return browserPluginsOn() || !!desktopBridge()?.plugins;
}

/**
 * Before a template plays: have the kinds its clips need registered, and the
 * transitions and animations it names that a plugin adds as data (`data`),
 * adding their plugins where a player may. Resolves when they all are, or
 * after `timeoutMs`; never rejects. True when nothing is missing.
 *
 * What is still missing after the wait is left out, each in its own way: a
 * clip is not drawn, a transition is a plain cut, an animation is none.
 */
export async function readyPlayerClipKinds(kinds: readonly string[], timeoutMs = PLAYER_CLIP_KINDS_WAIT_MS, data: PlayerRegisteredIds = {}): Promise<boolean> {
	registerBuiltinClipKinds();
	if (unregisteredClipKinds(kinds).length === 0 && unregisteredIds(data).length === 0) return true;
	// A page with no plugins (an OBS source on a site that keeps them off) has nothing to wait for.
	if (!pluginsMayRun()) return false;
	try {
		// The rule is about clips a plugin draws. Data the host draws with needs no plugin to be running.
		const anywhere = (await renderAnywhere()).required;
		if (anywhere && unregisteredIds(data).length === 0) return false;
		selectPlayerPluginStore();
		// One prefix, `plugin-<id>/`, starts a plugin's clip kinds and everything else it adds.
		await installForClipKinds([...(anywhere ? [] : unregisteredClipKinds(kinds)), ...unregisteredIds(data)]);
		if (anywhere) return (await waitForRegisteredIds(data, timeoutMs)) && unregisteredClipKinds(kinds).length === 0;
	} catch (err) {
		console.warn("[live player] a plugin for this template could not be added", err);
	}
	const [drawn, added] = await Promise.all([waitForClipKinds(kinds, timeoutMs), waitForRegisteredIds(data, timeoutMs)]);
	return drawn && added;
}
