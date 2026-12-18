/**
 * Plugins in a cloud render: the page side.
 *
 * A cloud render machine opens our editor in Chrome at /worker
 * (app/(embeds)/worker/worker-boot.tsx) and renders templates there. A
 * template may hold clips a plugin draws, and those are drawn only where the
 * plugin's page runs. Where the site's owner switched cloud plugin render on
 * and approved the plugin (lib/site/plugin-cloud-render.ts has the rule), this
 * file starts it before the render:
 *
 * - the broker runs narrowed to drawing, exactly as in a livestream player
 *   (`clipKindsOnly`, ./broker.ts): the plugin's page is the same sandboxed
 *   frame, it is handed a clip's settings, a time and a size and answers with
 *   a picture, and every other call it makes is refused;
 * - the plugins are added by `installForCloudRender`
 *   (lib/desktop/browser-plugins.ts): only the approved ones, at the approved
 *   version, with the approved file, from this site's own directory, with the
 *   grants of CLOUD_RENDER_PLUGIN_PERMISSIONS
 *   (lib/desktop/plugin-permission-sets.ts) and no others.
 *
 * It does nothing anywhere else: a person's own tab or desktop app renders
 * with the plugins that person switched on.
 *
 * Who calls it: `exportProjectToBlob` (lib/editor/automation.ts), the one
 * function every video export goes through, and `loadTemplateForRender`
 * (../mcp-relay-handlers.ts), which the template render tools load a saved
 * template with. A new render path on a cloud machine calls
 * `readyCloudRenderPlugins()` after its project is loaded and before it draws.
 *
 * It never refuses a render itself. What could not be started is still a
 * kind nothing draws, and the export engine refuses such a project
 * (MISSING_CLIP_KIND) rather than encode a hole; the reason is logged here
 * and kept in `lastCloudRenderNote()`.
 *
 * Not covered: a template that names only a plugin's data (a transition, an
 * animation, a font) and none of its clips. Such a template renders without
 * that data in the cloud, as it did before.
 *
 * Tests: test/plugin-cloud-render.test.ts (the rule, and that these calls are
 * in place) and test/plugin-permission-sets.test.ts (the grants).
 */
import { cloudRenderPluginsPage } from "@/lib/desktop/browser-plugins-switch";
import { registerBuiltinClipKinds } from "../../plugins/builtin";
import { pluginClipKindsIn, unregisteredClipKinds, waitForClipKinds } from "./player-kinds";

/** How long a render waits for the approved plugins' pages to start. */
export const CLOUD_RENDER_PLUGINS_WAIT_MS = 15_000;

export interface CloudRenderReady {
	/** True when every kind the project's clips name is drawn here now. */
	ok: boolean;
	/** The kinds still not drawn. */
	missing: string[];
	/** Why, in a sentence, when `ok` is false on a cloud render page. */
	note?: string;
}

let stopBroker: (() => void) | null = null;
let lastNote: string | null = null;

/** Why the last cloud render could not start a plugin, or null. For a job's error text. */
export function lastCloudRenderNote(): string | null {
	return lastNote;
}

/** The kinds the open project's plugin clips name. */
async function openProjectKinds(): Promise<string[]> {
	const { useEngineStore } = await import("../../stores/engine-store");
	const graphics = useEngineStore.getState().getGraphicsEngine();
	return pluginClipKindsIn(graphics?.getAllPluginClips() ?? []);
}

/**
 * Before a cloud render draws: start the approved plugins the open project's
 * clips need, and wait for their kinds. Resolves at once, with `ok: true`,
 * anywhere but a cloud render page, and where nothing is missing. Never
 * rejects.
 */
export async function readyCloudRenderPlugins(kinds?: readonly string[], timeoutMs = CLOUD_RENDER_PLUGINS_WAIT_MS): Promise<CloudRenderReady> {
	if (!cloudRenderPluginsPage()) return { ok: true, missing: [] };
	try {
		registerBuiltinClipKinds();
		const needed = kinds ?? (await openProjectKinds());
		// Asked even when nothing is missing: what is no longer approved is switched off first.
		const { installForCloudRender } = await import("@/lib/desktop/browser-plugins");
		const missingBefore = unregisteredClipKinds(needed);
		const installed = await installForCloudRender(missingBefore.length > 0 ? needed : []);
		if (missingBefore.length === 0 && unregisteredClipKinds(needed).length === 0) {
			lastNote = null;
			return { ok: true, missing: [] };
		}
		if (installed.started.length > 0 && !stopBroker) {
			const { startPluginBroker } = await import("./broker");
			stopBroker = startPluginBroker({ clipKindsOnly: true, cloudRender: true });
		}
		const ok = installed.started.length > 0 ? await waitForClipKinds(needed, timeoutMs) : false;
		const missing = unregisteredClipKinds(needed);
		if (ok) {
			lastNote = null;
			return { ok: true, missing: [] };
		}
		const why = !installed.on
			? "Cloud plugin render is off on this site."
			: installed.skipped.length > 0
				? installed.skipped.map((s) => `${s.id || "a plugin"}: ${s.why}`).join(" ")
				: installed.started.length > 0
					? "The approved plugin did not start drawing in time."
					: "No plugin approved for cloud render on this site draws them.";
		lastNote = `This template has clips a plugin draws (${missing.join(", ")}) that this cloud render cannot draw. ${why}`;
		console.warn(`[cloud render] ${lastNote}`);
		return { ok: false, missing, note: lastNote };
	} catch (err) {
		lastNote = `Plugins for this cloud render could not be started: ${err instanceof Error ? err.message : String(err)}`;
		console.warn(`[cloud render] ${lastNote}`);
		return { ok: false, missing: [], note: lastNote };
	}
}

/** Tests, and a page that is going away. */
export function stopCloudRenderPlugins(): void {
	stopBroker?.();
	stopBroker = null;
	lastNote = null;
}
