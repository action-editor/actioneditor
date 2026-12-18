/**
 * The sentences the desktop app and the plugin broker say about a plugin or
 * a tool server (why it stopped, why it is not connected), and where each
 * one's translation is: `statusText.<key>` in
 * `lib/i18n/messages/<locale>/plugins.json`.
 *
 * These sentences are made where there is no use-intl: in the app's main
 * process (desktop/src/plugins.ts, lib/desktop/node/tool-servers.ts), in the
 * plugin list on disk (`lastError` in `<userData>/plugins.json`) and in the
 * broker, which is not a React component. They travel and are stored in
 * English, and are put into the person's language where they are shown: the
 * Plugins tab looks the sentence up here and asks use-intl for the key.
 * That way a sentence saved last week is shown in the language picked today,
 * and the log and the diagnostics export stay in one language.
 *
 * A sentence with a value in it (a version, a size) is written here with a
 * `{name}` for the value: the code that says it fills it in with
 * `pluginStatusFill`, and the tab finds the key and the values again by the
 * words around them, so use-intl puts the same values into the translation.
 *
 * A sentence that is not in the table (a plugin's own error, an older app's
 * wording, a plugin.json mistake meant for the plugin's author) is shown as
 * it came.
 *
 * Pure, no imports. Tested in test/plugin-status-text.test.ts: every key has
 * the same English in `en/plugins.json`, every language has every key, and
 * the modules that say these sentences say them in these words.
 */

export const PLUGIN_STATUS_TEXT = {
	// The broker (packages/actioneditor-editor/services/plugins/broker.ts).
	pageDidNotStart: "Its page did not start. A plugin's page must load /sdk/v1.js.",
	hungRestarted: "It stopped answering and was started again.",
	hungTwice: "It stopped answering twice. Reload it when you are ready.",
	notRunning: "The plugin is not running.",
	// The app's list (lib/desktop/plugin-registry.ts).
	filesChanged: "Its files changed since you approved it. Switch it on again to approve them as they are now.",
	manifestChanged: "What it asks for changed since you approved it. Switch it on again to approve it as it is now.",
	// Tool servers (lib/desktop/node/tool-servers.ts, tool-server-client.ts).
	serverNotAllowed: "It is not allowed to add tools for the AI. Switch it off and on again to allow that.",
	serverNeedsKey: "Its key has not been entered yet. Enter it under Keys.",
	serverNotConnected: "The tool server is not connected. Press Reload in Settings → Plugins.",
	serverUnreachable: "The tool server could not be reached. Check that it is running and that its address is right.",
	serverTooSlow: "The tool server took too long to answer.",
	serverNotMcp: "The tool server did not answer the way an MCP server does.",
	serverKeyRefused: "The tool server did not accept the key. Enter it again under Keys.",
	serverWantsSignIn:
		"The tool server asks for a sign-in. If it gave you a key, remove it here and add it again with “It needs a key” ticked. Signing in through a browser is not supported yet.",
	offline: "This computer is offline.",
	// The block list (desktop/src/plugins.ts).
	blockedPluginRefused: "Action Editor has blocked this plugin. It cannot be switched on.",
	blockedServerRefused: "Action Editor has blocked this tool server. It cannot be switched on.",
	blockedBySiteRefused: "{site} has blocked this plugin. It cannot be switched on.",
	notAllowedRefused: "{site} does not allow plugins from outside its directory. It cannot be switched on while you use {site}.",
	// Adding or opening a plugin file (lib/desktop/node/plugin-package.ts, lib/desktop/plugin-registry.ts, desktop/src/plugins.ts).
	fileDamaged: "This file is damaged, or is not a plugin.",
	fileNotPlugin: "This file is not a plugin: it has no plugin.json at its top.",
	fileUnreadable: "The file could not be read.",
	fileLocked: "The plugin is locked with a password.",
	fileZipFormat: "The plugin is packed in a zip format the app does not read.",
	fileTooLarge: "The plugin file is larger than {size}.",
	// Installing from a link or a directory (desktop/src/plugins.ts, D38).
	downloadFailed: "The plugin could not be downloaded.",
	downloadMismatch: "The downloaded file is not the one the link names: its fingerprint does not match. Nothing was installed.",
	linkBroken: "This link does not name a plugin file the app can download.",
	unpackedTooLarge: "The plugin is larger than {size} once unpacked.",
	tooManyFiles: "The plugin has more than {count} files.",
	filesUnreadable: "The plugin's files could not be read or written ({code}).",
	versionInstalled: "Version {version} of this plugin is already installed.",
	newerInstalled: "A newer version of this plugin ({current}) is already installed. Remove it first to go back to {incoming}.",
	idClash: "This plugin cannot be added beside \"{other}\": the app would not be able to tell their tools apart. Remove that one first.",
	serverAlreadyAdded: "That tool server is already added.",
	loadedFromFolder: "This plugin is loaded from a developer folder. Remove that one first.",
	addedAsServer: "This plugin is already added as a tool server. Remove that one first.",
	installedFromFile: "This plugin is already installed from a file. Remove that one first.",
	loadedFromOtherFolder: "This plugin is already loaded from another folder. Remove that one first.",
	filesChangedWhileDeciding: "The plugin's files changed while you were deciding. Try again.",
} as const;

export type PluginStatusTextKey = keyof typeof PLUGIN_STATUS_TEXT;

/** The values a sentence carries, by the name in its `{name}`. */
export type PluginStatusValues = Record<string, string>;

const PLACEHOLDER = /\{(\w+)\}/g;

const BY_SENTENCE = new Map<string, PluginStatusTextKey>(
	(Object.entries(PLUGIN_STATUS_TEXT) as [PluginStatusTextKey, string][]).filter(([, sentence]) => !sentence.includes("{")).map(([key, sentence]) => [sentence, key]),
);

/** The sentences with values, each as a pattern that finds the values again. */
const WITH_VALUES = (Object.entries(PLUGIN_STATUS_TEXT) as [PluginStatusTextKey, string][])
	.filter(([, sentence]) => sentence.includes("{"))
	.map(([key, sentence]) => {
		const names: string[] = [];
		const source = sentence
			.split(/(\{\w+\})/)
			.map((part) => {
				const name = /^\{(\w+)\}$/.exec(part)?.[1];
				if (name) {
					names.push(name);
					return "(.+?)";
				}
				return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			})
			.join("");
		return { key, names, pattern: new RegExp(`^${source}$`, "s") };
	});

/** The sentence the code says, with its values filled in. */
export function pluginStatusFill(key: PluginStatusTextKey, values: PluginStatusValues = {}): string {
	return PLUGIN_STATUS_TEXT[key].replace(PLACEHOLDER, (whole, name: string) => (name in values ? values[name] : whole));
}

/** The key a sentence is translated under and the values it carries, or null when it is not one of the app's own. */
export function pluginStatusMatch(sentence: unknown): { key: PluginStatusTextKey; values: PluginStatusValues } | null {
	if (typeof sentence !== "string") return null;
	const text = sentence.trim();
	const key = BY_SENTENCE.get(text);
	if (key) return { key, values: {} };
	for (const entry of WITH_VALUES) {
		const found = entry.pattern.exec(text);
		if (found) return { key: entry.key, values: Object.fromEntries(entry.names.map((name, i) => [name, found[i + 1]])) };
	}
	return null;
}

/** The key a sentence is translated under, or null when it is not one of the app's own. */
export function pluginStatusTextKey(sentence: unknown): PluginStatusTextKey | null {
	return pluginStatusMatch(sentence)?.key ?? null;
}

/**
 * A sentence in the person's language. `translate` is use-intl's `t` for
 * the `plugins.statusText` group (or anything that answers a key, with the
 * sentence's values); a sentence the table does not have comes back unchanged.
 */
export function pluginStatusSentence(sentence: string, translate: (key: PluginStatusTextKey, values: PluginStatusValues) => string): string {
	const found = pluginStatusMatch(sentence);
	if (!found) return sentence;
	try {
		return translate(found.key, found.values) || sentence;
	} catch {
		return sentence;
	}
}
