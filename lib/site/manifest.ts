/**
 * What a site says about itself to anyone: `/.well-known/action-editor`.
 * Read by other sites' pages, the
 * desktop app and agents to sign in here and to know what this site runs.
 * Only public facts: the Supabase address and publishable key are already
 * in every page this site serves.
 */

import { PLUGIN_MIN_DESKTOP_VERSION } from "@/lib/desktop/plugin-account";
import { LANES } from "@/lib/mcp/job-lanes";
import { activePaymentMethods } from "@/lib/payments/methods";
import { DEFAULT_RAIL_SECTIONS, type RailSectionId } from "@/lib/rail/sections";
import { type SiteLinks } from "@/lib/site/links";
import { siteName } from "@/lib/site/name";
import { PLUGIN_DIRECTORY_PAGE, PLUGIN_DIRECTORY_PATH, PLUGIN_SUBMIT_PAGE, type PluginAllowPolicy, type PluginSubmissions } from "@/lib/site/plugin-directory";
import { PLUGIN_BLOCKLIST_SITE_PATH } from "@/lib/site/plugin-review";
import type { CloudRenderPlugin } from "@/lib/site/plugin-cloud-render";
import { cloudRenderRule, type SiteSettings, siteCloudOffersNow, siteGpuOfferNow, siteSettings } from "@/lib/site/settings";
import type { SiteCloudOffers, SiteGpuOffer } from "@/lib/site/site-gpu";

export const SITE_MANIFEST_PATH = "/.well-known/action-editor";
export const SITE_MANIFEST_VERSION = 1;

export interface SiteManifest {
	manifestVersion: number;
	name: string;
	api: string;
	supabase: { url: string; anonKey: string } | null;
	oauth: { authorize: string; token: string; register: string };
	signIn: { newAccounts: boolean; fromOtherSites: SiteSettings["signInFromOtherSites"] };
	guests: boolean;
	/** `siteGpu`: who sees this site's cloud GPU as a place AI images and video can run (lib/site/site-gpu.ts). */
	backend: { on: boolean; lanes: string[]; siteGpu: SiteGpuOffer; cloud: SiteCloudOffers };
	payments: string[];
	/** Compute connections this site signs people in to itself. */
	connections: { huggingFace: { clientId: string } | null };
	/**
	 * This site's plugin directory: where it is, its own block list, who may submit, and which
	 * plugins may run while this site holds the open work. Set on the owner page.
	 * `renderAnywhere`: every clip must render anywhere, so no plugin draws clips
	 * here (the owner's `pluginRenderAnywhere`); a manifest without it asks nothing.
	 * `cloudRender`: whether plugins run on this site's cloud render machines and
	 * which ones the owner approved, each one version fixed by its file's sha256
	 * (`pluginCloudRender`, `pluginCloudRenderPlugins`). A cloud editor loads
	 * exactly these; in the editor an approved plugin keeps drawing under
	 * `renderAnywhere`. Read back by `cloudRenderRuleFromManifest`
	 * (lib/site/plugin-cloud-render.ts). Public like the directory it names.
	 *
	 * This block is how the site settings that gate plugin seams
	 * (`pluginSubmissions`, `pluginAllow`, `pluginsInBrowser`,
	 * `pluginRenderAnywhere`, `pluginCloudRender`; lib/site/settings.ts) are told to the desktop
	 * app and to pages of other sites, which cannot read the settings. A new
	 * one the editor must obey is added here and given a reader beside
	 * `pluginAllowFromManifest` / `pluginRenderAnywhereFromManifest`
	 * (lib/desktop/plugin-allow.ts).
	 */
	plugins: { directory: string; page: string; blocklist: string; submit: string | null; submissions: PluginSubmissions; allow: PluginAllowPolicy; inBrowser: boolean; browserWebRtc: "allow" | "remove"; renderAnywhere: boolean; cloudRender: { on: boolean; plugins: CloudRenderPlugin[] }; accountConfirm: "once" | "spend-post" | "every"; desktopMinVersion: string };
	/** The editor rail's sections the owner turned on, in order (lib/rail/sections.ts); the rail also drops unbuilt ones. */
	rail: { sections: RailSectionId[] };
	/** Download and "other places to run it" links the owner set in /admin → Links (lib/site/links.ts); only the set ones. */
	links: SiteLinks;
}

/** The site's Hugging Face OAuth client id: the HF_OAUTH_CLIENT_ID variable wins over the setting (D2). */
export function huggingFaceClientId(settings: Readonly<SiteSettings> = siteSettings(), env: Record<string, string | undefined> = process.env): string | null {
	return env.HF_OAUTH_CLIENT_ID?.trim() || settings.huggingFaceOAuthClientId || null;
}

export function buildSiteManifest(opts: {
	origin: string;
	env?: Record<string, string | undefined>;
	settings?: Readonly<SiteSettings>;
	payments?: string[];
}): SiteManifest {
	const env = opts.env ?? process.env;
	const settings = opts.settings ?? siteSettings();
	const url = env.PUBLIC_SUPABASE_URL?.trim() || env.SUPABASE_URL?.trim() || "";
	const anonKey = env.PUBLIC_SUPABASE_ANON_KEY?.trim() || "";
	const lanes = settings.backend ? (settings.backendLanes ?? [...LANES]) : [];
	return {
		manifestVersion: SITE_MANIFEST_VERSION,
		name: settings.name || siteName(env),
		api: opts.origin,
		supabase: url && anonKey ? { url, anonKey } : null,
		oauth: {
			authorize: `${opts.origin}/api/oauth/authorize`,
			token: `${opts.origin}/api/oauth/token`,
			register: `${opts.origin}/api/oauth/register`,
		},
		signIn: { newAccounts: settings.signups === "open", fromOtherSites: settings.signInFromOtherSites },
		guests: env.PUBLIC_GUEST_EDITOR !== "0" && settings.guests,
		backend: { on: lanes.length > 0, lanes, siteGpu: siteGpuOfferNow(settings), cloud: siteCloudOffersNow(settings) },
		payments: opts.payments ?? activePaymentMethods(env).map((m) => m.id),
		connections: { huggingFace: huggingFaceClientId(settings, env) ? { clientId: huggingFaceClientId(settings, env) as string } : null },
		plugins: {
			directory: `${opts.origin}${PLUGIN_DIRECTORY_PATH}`,
			page: `${opts.origin}${PLUGIN_DIRECTORY_PAGE}`,
			blocklist: `${opts.origin}${PLUGIN_BLOCKLIST_SITE_PATH}`,
			submit: settings.pluginSubmissions === "off" ? null : `${opts.origin}${PLUGIN_SUBMIT_PAGE}`,
			submissions: settings.pluginSubmissions,
			allow: settings.pluginAllow,
			inBrowser: settings.pluginsInBrowser,
			browserWebRtc: settings.pluginBrowserWebRtc,
			renderAnywhere: settings.pluginRenderAnywhere,
			cloudRender: { on: cloudRenderRule(settings).on, plugins: cloudRenderRule(settings).plugins.map((p) => ({ id: p.id, version: p.version, sha256: p.sha256 })) },
			accountConfirm: settings.pluginAccountConfirm,
			desktopMinVersion: PLUGIN_MIN_DESKTOP_VERSION,
		},
		rail: { sections: [...(settings.railSections ?? DEFAULT_RAIL_SECTIONS)] },
		links: { ...(settings.links ?? {}) },
	};
}
