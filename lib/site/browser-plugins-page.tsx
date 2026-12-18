import { isDesktopBuild } from "@/lib/editor/session";
import { BROWSER_PLUGINS_META } from "@/lib/desktop/browser-plugins-switch";
import { refreshSiteSettings, siteSettings, siteSettingsLoaded } from "@/lib/site/settings";

/**
 * Plugins in this site's web editor: whether the owner switched them on. Never in the desktop app's
 * own copy of the editor, whose plugins the app keeps. Server only.
 */
export async function browserPluginsForPage(): Promise<boolean> {
	if (isDesktopBuild()) return false;
	if (!siteSettingsLoaded()) await refreshSiteSettings().catch(() => undefined);
	return siteSettings().pluginsInBrowser === true;
}

/** Put in an editor page's HTML when `on`: `browserPluginsOn()` reads it (lib/desktop/browser-plugins-switch.ts). */
export function BrowserPluginsMeta({ on }: { on: boolean }) {
	return on ? <meta name={BROWSER_PLUGINS_META} content="on" /> : null;
}
