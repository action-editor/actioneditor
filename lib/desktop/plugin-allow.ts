/**
 * Which installed plugins may run while a site holds the open work.
 * The site states its policy in its manifest
 * (`plugins.allow`, lib/site/manifest.ts):
 *
 * - `directory`: only plugins installed from that site's own directory;
 * - `directory+actioneditor`: those, and plugins from actioneditor.com's;
 * - `any`: also plugins the person added from a file or a link.
 *
 * A developer folder (Settings → Plugins → Developer → Load a folder) always
 * runs: it is the person's own code, loaded on purpose (owner ruling,
 * 2026-12-07). A plugin the policy does not allow stays installed, off, and
 * says so. This is enforced by our app, not against a changed copy of it.
 *
 * Pure, no imports beyond the link helpers. Tested in test/plugin-review.test.ts.
 */

import { isActionEditorSite } from "./plugin-link";

// Not on the seam yet: the three policies are also spelled out in lib/site/settings.ts (the `pluginAllow`
// type and its parser) and in the owner's page (app/(workspace)/workspace/settings/site/site-client.tsx),
// keep in step with this list.
export type PluginAllowPolicy = "directory" | "directory+actioneditor" | "any";
export const PLUGIN_ALLOW_POLICIES: readonly PluginAllowPolicy[] = ["directory", "directory+actioneditor", "any"];
/** What the app assumes before it has ever read a site's manifest: nothing changes until the site says otherwise. */
export const PLUGIN_ALLOW_UNKNOWN: PluginAllowPolicy = "any";

export function asPluginAllowPolicy(value: unknown): PluginAllowPolicy | null {
	return PLUGIN_ALLOW_POLICIES.includes(value as PluginAllowPolicy) ? (value as PluginAllowPolicy) : null;
}

export interface PluginAllowSubject {
	source: "package" | "folder" | "tool-server";
	/** The site whose directory it was installed from; null or absent for a picked file, a plain link or a tool server. */
	site?: string | null;
}

/** Whether this plugin may run while `workSite` holds the open work under `policy`. */
export function pluginAllowedOn(policy: PluginAllowPolicy, workSite: string, plugin: PluginAllowSubject): boolean {
	if (plugin.source === "folder") return true;
	if (policy === "any") return true;
	const site = plugin.site ?? null;
	if (!site) return false;
	if (sameSite(site, workSite)) return true;
	return policy === "directory+actioneditor" && isActionEditorSite(site);
}

/** www and the bare name are one site. */
function sameSite(a: string, b: string): boolean {
	const host = (origin: string) => {
		try {
			const url = new URL(origin);
			return `${url.protocol}//${url.host.replace(/^www\./, "")}`;
		} catch {
			return origin;
		}
	};
	return host(a) === host(b);
}

/** The sentence a row the policy stopped carries as its last error. `site` is the site's host. */
export function pluginNotAllowedSentence(site: string): string {
	return `${site} does not allow this plugin.`;
}

export function isPluginNotAllowedSentence(sentence: string | null | undefined): boolean {
	return typeof sentence === "string" && /^[a-z0-9.:-]+ does not allow this plugin\.$/.test(sentence);
}

/** Whether a site manifest's text asks that WebRTC be taken out of plugin pages in its web editor. */
export function pluginWebRtcRemovedInManifest(text: string): boolean | null {
	try {
		const data = JSON.parse(text) as { plugins?: { browserWebRtc?: unknown } } | null;
		const value = data?.plugins?.browserWebRtc;
		return value === "remove" ? true : value === "allow" ? false : null;
	} catch {
		return null;
	}
}

/**
 * Whether a site manifest's text asks that every clip render anywhere
 * (`plugins.renderAnywhere`, the owner's `pluginRenderAnywhere`): a clip a
 * plugin draws exists only where that plugin runs, so on such a site no
 * plugin draws clips, except one the owner approved for cloud render
 * (`plugins.cloudRender`, read by `cloudRenderRuleFromManifest` in
 * lib/site/plugin-cloud-render.ts). Null when the manifest does not say.
 */
export function pluginRenderAnywhereFromManifest(text: string): boolean | null {
	try {
		const data = JSON.parse(text) as { plugins?: { renderAnywhere?: unknown } } | null;
		const value = data?.plugins?.renderAnywhere;
		return typeof value === "boolean" ? value : null;
	} catch {
		return null;
	}
}

/** The sentence a plugin's `clips.onRender` is refused with on such a site. `site` is the site's host. */
export function renderAnywhereSentence(site: string): string {
	return `${site} requires every clip to render anywhere, so plugins cannot draw clips here.`;
}

/** The policy in a site manifest's text (`/.well-known/action-editor`), or null when it states none. */
export function pluginAllowFromManifest(text: string): PluginAllowPolicy | null {
	try {
		const data = JSON.parse(text) as { plugins?: { allow?: unknown } } | null;
		return asPluginAllowPolicy(data?.plugins?.allow);
	} catch {
		return null;
	}
}
