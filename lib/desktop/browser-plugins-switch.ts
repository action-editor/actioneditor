/**
 * Where a browser page keeps its own plugins (lib/desktop/browser-plugins.ts):
 * the editor published as a Claude artifact (`__AE_BROWSER_PLUGINS__`, set by
 * desktop/src/artifact/page-bridge.ts), and a site's web editor whose owner
 * switched them on (the page carries `<meta name="ae-browser-plugins">`,
 * lib/site/browser-plugins-page.tsx). Never where the desktop app's bridge is:
 * the app keeps that editor's plugins. Browser-safe, no imports.
 *
 * A third page: the one a cloud render machine opens (/worker,
 * app/(embeds)/worker/worker-boot.tsx sets `__AE_CLOUD_RENDER_PLUGINS__`).
 * It may keep plugins too, but only the ones the site's owner approved for
 * cloud render, which it reads from the site's manifest each time
 * (`installForCloudRender`, ./browser-plugins.ts). The flag alone lets no
 * plugin run: with the owner's switch off the page's store stays empty.
 */
export const BROWSER_PLUGINS_META = "ae-browser-plugins";

export function browserPluginsOn(): boolean {
	if (typeof window === "undefined") return false;
	if ((globalThis as { __AE_BROWSER_PLUGINS__?: unknown }).__AE_BROWSER_PLUGINS__ === true) return true;
	if ((globalThis as { actionEditorDesktop?: unknown }).actionEditorDesktop) return false;
	if (cloudRenderPluginsPage()) return true;
	return document.querySelector(`meta[name="${BROWSER_PLUGINS_META}"][content="on"]`) !== null;
}

/** Which kind of browser page: the artifact keeps plugins to itself; a site's page also reads its directory and policy. */
export function browserPluginsOnSite(): boolean {
	return browserPluginsOn() && (globalThis as { __AE_BROWSER_PLUGINS__?: unknown }).__AE_BROWSER_PLUGINS__ !== true;
}

/** A cloud render machine's page (/worker): it keeps the plugins the owner approved for cloud render, and no others. */
export function cloudRenderPluginsPage(): boolean {
	if (typeof window === "undefined") return false;
	if ((globalThis as { actionEditorDesktop?: unknown }).actionEditorDesktop) return false;
	return (globalThis as { __AE_CLOUD_RENDER_PLUGINS__?: unknown }).__AE_CLOUD_RENDER_PLUGINS__ === true;
}

/** Called once by the page a cloud render machine opens, before anything reads a plugin store. */
export function markCloudRenderPluginsPage(): void {
	if (typeof window === "undefined") return;
	(globalThis as { __AE_CLOUD_RENDER_PLUGINS__?: boolean }).__AE_CLOUD_RENDER_PLUGINS__ = true;
}
