/**
 * The requests the app makes for a plugin, the Electron side: it gives the
 * engine (lib/desktop/node/plugin-fetch.ts) the app's own list of plugins,
 * its secrets, its log and a folder for the files it holds.
 *
 *   <userData>/plugin-transfer/   a file on its way out as a request's body,
 *                                 or on its way in for `media.add({ url })`.
 *                                 Emptied at start and at quit.
 *
 * Who may ask is decided in desktop/src/plugins.ts (the bridge's `plugins.*`
 * calls answer the bundled editor's top frame only); what a plugin may reach
 * is decided by the engine from `plugin(id)`, never from the page.
 */
import path from "node:path";
import { app } from "electron";
import { PluginFetchEngine, type PluginFetchPlugin } from "../../lib/desktop/node/plugin-fetch";
import { assetPort } from "./assets";
import { log } from "./log";
import { llmPortIfRunning } from "./native/helpers";
import { readSecret } from "./secrets";

/** `AE_DESKTOP_OFFLINE=1`: only a program on this computer is reached (as main.ts). */
const OFFLINE_TEST = process.env.AE_DESKTOP_OFFLINE === "1";

/**
 * `AE_DESKTOP_PLUGIN_ONLINE=1`, a test switch: with `AE_DESKTOP_OFFLINE=1`
 * the editor's own page stays cut off, and requests the app makes for a
 * plugin or a tool server may still leave this computer, under every other
 * rule. For checking a plugin against a real outside host without letting the
 * page load anything from the network. Logged when it is on.
 */
const PLUGIN_ONLINE_TEST = process.env.AE_DESKTOP_PLUGIN_ONLINE === "1";

/** Whether requests the app makes about plugins must stay on this computer (the offline test, without its plugin switch). */
export function pluginsOffline(): boolean {
	return OFFLINE_TEST && !PLUGIN_ONLINE_TEST;
}

let engine: PluginFetchEngine | null = null;

/** The ports the app picked for itself in this launch: the asset server's, and the language model's while it runs. */
export function runtimePorts(): number[] {
	return [assetPort(), llmPortIfRunning() ?? 0].filter((port) => port > 0);
}

/**
 * Once the app is ready. `plugin` answers from the app's own list;
 * `secretOwner` is the name a plugin's secrets are kept under.
 */
export function initPluginFetch(d: { plugin: (id: string) => PluginFetchPlugin | null; secretOwner: (id: string) => string }): PluginFetchEngine {
	const made = new PluginFetchEngine({
		plugin: d.plugin,
		reservedPorts: runtimePorts,
		offline: () => OFFLINE_TEST && !PLUGIN_ONLINE_TEST,
		readSecret: (id, name) => readSecret(d.secretOwner(id), name),
		log: (line) => log("plugins", line),
		dir: path.join(app.getPath("userData"), "plugin-transfer"),
		userAgent: `ActionEditor/${app.getVersion()} (plugin)`,
	});
	if (OFFLINE_TEST && PLUGIN_ONLINE_TEST) log("plugins", "test switch: AE_DESKTOP_PLUGIN_ONLINE lets requests made for plugins leave this computer while the page stays offline");
	// A file left by a launch that crashed.
	made.clear();
	app.on("before-quit", () => made.clear());
	engine = made;
	return made;
}

export function pluginFetchEngine(): PluginFetchEngine | null {
	return engine;
}
