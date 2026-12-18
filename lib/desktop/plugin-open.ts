/**
 * Opening an `.aeplugin` file from outside the app:
 * a double-click in Finder or
 * Explorer, `open file.aeplugin`, or a file dropped on the window.
 *
 * - macOS hands the path to the app's `open-file` event.
 * - Windows and Linux start the app with the path among its arguments, and
 *   hand a second start's arguments to the one already running
 *   (`second-instance`).
 *
 * This file only finds the plugin files among those arguments. What happens
 * next is the same as "Add plugin…" (desktop/src/plugins.ts): the file is
 * checked, unpacked and added switched off, and the Plugins tab opens on it.
 * Nothing is switched on without the permission prompt.
 *
 * Pure, no imports but the suffix. Tested in test/plugin-open.test.ts.
 */
import { PLUGIN_PACKAGE_SUFFIX } from "./plugin-manifest";

/** Files taken from one start of the app. A person opens one or a few; more is not a person. */
export const PLUGIN_OPEN_MAX_FILES = 8;

/** Whether a path names a plugin file, by its ending. */
export function isPluginFilePath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\0")) return false;
	if (!value.toLowerCase().endsWith(PLUGIN_PACKAGE_SUFFIX)) return false;
	// More than the ending alone: ".aeplugin" is a hidden file with no name.
	const name = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
	return name.length > PLUGIN_PACKAGE_SUFFIX.length;
}

function isAbsolute(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/**
 * The plugin files among a start's arguments, as whole paths. A switch
 * (`--inspect=…`) is never one, nor is an address (`https://…/x.aeplugin`):
 * the app adds a file the person has, not one from a link (D28). A path that
 * is not whole is read from `cwd`, the folder the start was made in.
 */
export function pluginFilesFromArgv(argv: readonly unknown[], cwd: string, join: (...parts: string[]) => string = (...parts) => parts.join("/")): string[] {
	const found: string[] = [];
	for (const arg of argv) {
		if (!isPluginFilePath(arg)) continue;
		if (arg.startsWith("-") || /^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) continue;
		const whole = isAbsolute(arg) ? arg : cwd ? join(cwd, arg) : null;
		if (!whole || found.includes(whole)) continue;
		found.push(whole);
		if (found.length >= PLUGIN_OPEN_MAX_FILES) break;
	}
	return found;
}
