/**
 * Install from a link. A web page, a
 * site's plugin directory or a message can carry a link that opens the
 * desktop app and installs one plugin file:
 *
 *   actioneditor://plugin/install?url=<https address of the .aeplugin>&sha256=<hex>&site=<origin>
 *
 * - `url` is required and must be `https`. The app downloads it in its main
 *   process with the same size limit as a picked file.
 * - `sha256` is optional. When given, the download must match it, or nothing
 *   is installed. A site's directory always gives it.
 * - `site` is optional: the origin of the directory the link came from. The
 *   app believes it only when `url` is that site's own directory download
 *   (`/api/site/plugins/<id>/download`), which serves approved versions and
 *   nothing else; otherwise the link counts as from no directory.
 *
 * Whatever the link says, the plugin is added switched off and the
 * permission prompt comes when the person switches it on (D16).
 *
 * Pure, no imports. Tested in test/plugin-link.test.ts.
 */

import { isProjectHome } from "../site/project-home";
export const PLUGIN_LINK_SCHEME = "actioneditor";
export const PLUGIN_LINK_MAX = 4096;

export interface PluginInstallLink {
	url: string;
	sha256: string | null;
	site: string | null;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** A plain https address with a host, no user name or password in it. Null otherwise. */
export function pluginDownloadUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || value.length > PLUGIN_LINK_MAX) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return null;
	return url.toString();
}

/** A site origin (`https://host[:port]`), or null. */
export function pluginSiteOrigin(value: unknown): string | null {
	const url = pluginDownloadUrl(value);
	if (!url) return null;
	const parsed = new URL(url);
	return parsed.origin;
}

/** A sha256 written as 64 hex digits, in lower case; null when it is not one. */
export function pluginSha256(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const hex = value.trim().toLowerCase();
	return SHA256.test(hex) ? hex : null;
}

/** The path every site's directory serves its files from (lib/site/plugin-directory.ts). */
export const PLUGIN_DIRECTORY_DOWNLOAD = /^\/api\/site\/plugins\/[a-z0-9][a-z0-9.-]{0,99}\/download$/;

/** The site whose directory an address downloads from, or null when it is not a directory download. */
export function directorySiteOf(url: string): string | null {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" && PLUGIN_DIRECTORY_DOWNLOAD.test(parsed.pathname) ? parsed.origin : null;
	} catch {
		return null;
	}
}

/** Whether a start argument or an opened address looks like one of our links at all. */
export function isPluginLink(value: unknown): value is string {
	return typeof value === "string" && value.length <= PLUGIN_LINK_MAX && value.toLowerCase().startsWith(`${PLUGIN_LINK_SCHEME}://`);
}

/** Read a link. Null for anything that is not a well-formed install link. */
export function parsePluginLink(value: unknown): PluginInstallLink | null {
	if (!isPluginLink(value)) return null;
	let link: URL;
	try {
		link = new URL(value);
	} catch {
		return null;
	}
	if (link.protocol !== `${PLUGIN_LINK_SCHEME}:`) return null;
	// `actioneditor://plugin/install`: "plugin" is the host and "/install" the path.
	if (link.hostname.toLowerCase() !== "plugin" || link.pathname.replace(/\/+$/, "") !== "/install") return null;
	const url = pluginDownloadUrl(link.searchParams.get("url"));
	if (!url) return null;
	const rawHash = link.searchParams.get("sha256");
	const sha256 = rawHash === null || rawHash === "" ? null : pluginSha256(rawHash);
	// A hash that is there but malformed is a broken link, not a link without a hash.
	if (rawHash && !sha256) return null;
	const rawSite = link.searchParams.get("site");
	const named = rawSite ? pluginSiteOrigin(rawSite) : null;
	if (rawSite && !named) return null;
	return { url, sha256, site: named && directorySiteOf(url) === named ? named : null };
}

/** Write a link. The inverse of `parsePluginLink`. */
export function pluginInstallLink(link: { url: string; sha256?: string | null; site?: string | null }): string {
	const params = new URLSearchParams({ url: link.url });
	if (link.sha256) params.set("sha256", link.sha256);
	if (link.site) params.set("site", link.site);
	return `${PLUGIN_LINK_SCHEME}://plugin/install?${params}`;
}

/**
 * The app's question before it downloads what a link names. Any web page can
 * open an `actioneditor://` link, so nothing is fetched until the person says
 * yes to the address it comes from. English only for now: the app's other
 * native dialogs read lib/i18n/messages/<locale>/plugins.json, which this
 * question is not in yet.
 */
export function pluginLinkConfirmText(link: PluginInstallLink): { message: string; detail: string; buttons: [string, string] } {
	const host = new URL(link.url).host;
	const from = link.site ? `the plugin directory of ${new URL(link.site).host}` : host;
	return {
		message: `Download a plugin from ${host}?`,
		detail: [
			`A link asks Action Editor to download a plugin from ${from}${link.sha256 ? "" : " (the link does not name its checksum)"}.`,
			"It is added switched off. When you switch it on you are shown what it may do, and asked first.",
			"Download it only if you opened this link yourself and trust where it comes from.",
		].join("\n\n"),
		buttons: ["Cancel", "Download"],
	};
}

/** The install links among a start's arguments (Windows and Linux pass the opened link that way). */
export function pluginLinksFromArgv(argv: readonly unknown[]): string[] {
	const found: string[] = [];
	for (const arg of argv) {
		if (!isPluginLink(arg) || found.includes(arg)) continue;
		found.push(arg);
		if (found.length >= 4) break;
	}
	return found;
}

/** Whether a site origin is Action Editor's own, whose directory we review by hand (D31). */
export function isActionEditorSite(origin: string | null | undefined): boolean {
	return isProjectHome(origin);
}
