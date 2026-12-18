/**
 * Plugin files that arrive from outside the Plugins tab:
 * an `.aeplugin` double-clicked in
 * Finder or Explorer, opened with `open`, or dropped on the editor's window.
 *
 * Each ends where "Add plugin…" ends: the app has checked the file and added
 * the plugin switched off, and this file opens Settings → Plugins with a
 * line saying so (or saying why the file could not be added). Switching it
 * on is still the person's, through the app's permission prompt.
 *
 * - Opened from outside: the app adds it and tells this page
 *   (`plugins.onOpened`); the result is taken with `plugins.takeOpened`,
 *   also once at start, for a file the app was started with.
 * - Dropped on the window: caught here before the editor's own drop zones
 *   see it, and handed to the app as the dropped `File` itself. The app
 *   reads the path off the file; this page never names one.
 *
 * Started and stopped with the broker (./broker.ts). The notice is read by
 * the Plugins tab with `useSyncExternalStore`.
 */
import type { DesktopPluginOpened, DesktopPlugins } from "@/lib/desktop/bridge";
import { PLUGIN_PACKAGE_SUFFIX } from "@/lib/desktop/plugin-manifest";

/** The line the Plugins tab shows above the list after a file was opened or dropped. */
export type PluginOpenedNotice = DesktopPluginOpened & { at: number };

let notice: PluginOpenedNotice | null = null;
const listeners = new Set<() => void>();

function announce(): void {
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

export function subscribePluginOpened(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function getPluginOpenedNotice(): PluginOpenedNotice | null {
	return notice;
}

export function clearPluginOpenedNotice(): void {
	if (!notice) return;
	notice = null;
	announce();
}

/** Whether a dropped file is a plugin file, by its name. */
export function isPluginFileName(name: unknown): boolean {
	return typeof name === "string" && name.length > PLUGIN_PACKAGE_SUFFIX.length && name.toLowerCase().endsWith(PLUGIN_PACKAGE_SUFFIX);
}

/** The plugin files among what was dropped; empty when the drop is something else (media for the timeline). */
export function pluginFilesInDrop(files: ArrayLike<{ name: string }> | null | undefined): number[] {
	const found: number[] = [];
	for (let i = 0; i < (files?.length ?? 0); i++) if (isPluginFileName(files?.[i]?.name)) found.push(i);
	return found;
}

async function show(result: DesktopPluginOpened): Promise<void> {
	notice = { ...result, at: Date.now() };
	announce();
	const { useSettingsStore } = await import("../../stores/settings-store");
	useSettingsStore.getState().openSettings("plugins");
}

/**
 * Listen for plugin files opened from outside and dropped on the window.
 * Returns the function that stops listening.
 */
export function startPluginOpening(plugins: DesktopPlugins): () => void {
	let stopped = false;

	const take = async (): Promise<void> => {
		try {
			const results = (await plugins.takeOpened?.()) ?? [];
			// One line is shown: the last file is the one the person is looking for.
			const last = results[results.length - 1];
			if (last && !stopped) await show(last);
		} catch {
			/* an older app: nothing to take */
		}
	};
	const stopListening = typeof plugins.onOpened === "function" ? plugins.onOpened(() => void take()) : () => undefined;
	void take();

	const hasFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes("Files");
	// A file dragged over a part of the window that takes no drops would otherwise never reach `drop`.
	// Nothing is stopped here: the editor's own drop zones see the same event.
	const onDragOver = (event: DragEvent): void => {
		if (plugins.addDropped && hasFiles(event)) event.preventDefault();
	};
	const onDrop = (event: DragEvent): void => {
		const files = event.dataTransfer?.files;
		const found = pluginFilesInDrop(files);
		if (!plugins.addDropped || !files || found.length === 0) return;
		// A plugin file is never media: the editor's drop zones do not get it.
		event.preventDefault();
		event.stopImmediatePropagation();
		const file = files[found[0]];
		void (async () => {
			let result: DesktopPluginOpened;
			try {
				const added = await plugins.addDropped?.(file);
				result = added?.ok ? { ok: true, id: added.plugin.id, name: added.plugin.name, file: file.name } : { ok: false, error: added?.error ?? "", file: file.name };
			} catch (err) {
				result = { ok: false, error: err instanceof Error ? err.message : String(err), file: file.name };
			}
			if (!stopped) await show(result);
		})();
	};
	window.addEventListener("dragover", onDragOver, true);
	window.addEventListener("drop", onDrop, true);

	return () => {
		stopped = true;
		stopListening();
		window.removeEventListener("dragover", onDragOver, true);
		window.removeEventListener("drop", onDrop, true);
	};
}
