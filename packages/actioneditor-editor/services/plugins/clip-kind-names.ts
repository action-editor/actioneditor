/**
 * The names of the clip kinds that installed desktop plugins declare, whether
 * or not the plugin is running.
 *
 * A kind is only registered while its plugin's page is open, so a clip whose
 * plugin is off is a missing kind. Its box and its timeline row would show the
 * bare kind id; with this list they show the kind's own label and the plugin to
 * switch on. Filled from the app's plugin list each time the broker reads it.
 * Imports nothing, so the preview and the timeline can read it.
 */

export interface PluginClipKindName {
	/** The kind's label from the plugin's plugin.json, e.g. "Progress bar". */
	label: string;
	/** The plugin's name, e.g. "Progress bar". */
	plugin: string;
}

/** What the app lists for each plugin: only the parts read here. */
export interface PluginClipKindNameSource {
	id: string;
	name: string;
	contributes: { clipKinds?: ReadonlyArray<{ id: string; label: string }> };
}

const names = new Map<string, PluginClipKindName>();

/** The project's kind id for a plugin's kind (lib/desktop/plugin-manifest.ts pluginClipKindId). */
const kindId = (pluginId: string, kind: string) => `plugin-${pluginId.replace(/\./g, "-")}/${kind}`;

/** Replace the list with what the app lists now. A plugin that was removed is forgotten. */
export function rememberPluginClipKindNames(list: ReadonlyArray<PluginClipKindNameSource>): void {
	names.clear();
	for (const plugin of list) {
		for (const kind of plugin.contributes.clipKinds ?? []) {
			names.set(kindId(plugin.id, kind.id), { label: kind.label, plugin: plugin.name });
		}
	}
}

/** The kind's label and plugin, when an installed plugin declares it; null otherwise. */
export function pluginClipKindName(kind: string): PluginClipKindName | null {
	return names.get(kind) ?? null;
}
