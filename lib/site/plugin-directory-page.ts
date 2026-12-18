/**
 * What the public `/plugins` page shows (src/routes/plugins/index.tsx): this site's directory, each permission in the
 * words of the app's own prompt, in the page's language. Server only.
 */
import { headers } from "@/src/web/request";
import { getLocale, getTranslations } from "@/src/web/intl-server";
import { DEFAULT_LOCALE, type Locale, LOCALES } from "@/lib/i18n/locales";
import { isActionEditorSite } from "@/lib/desktop/plugin-link";
import { pluginPermissionSentence } from "@/lib/desktop/plugin-prompt";
import { siteName } from "@/lib/site/name";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { getSessionOwner, requireSessionActionUser } from "@/lib/auth/session";
import { readPluginDirectory } from "./plugin-directory-server";
import { submissionRefusal } from "./plugin-review";

export interface PluginDirectoryPageData {
	title: string;
	description: string;
	text: Record<string, string>;
	siteName: string;
	reviewedByUs: boolean;
	/** Whether the page links to /plugins/submit: anyone but the owner may send plugins here. */
	submissionsOpen: boolean;
	failed: boolean;
	plugins: {
		id: string;
		name: string;
		author: string;
		description: string;
		version: string;
		sha256: string;
		sizeKb: number;
		asks: string[];
		download: string;
		installLink: string;
	}[];
}

async function requestOrigin(): Promise<string> {
	const h = await headers();
	const host = h.get("x-forwarded-host")?.split(",")[0]?.trim() || h.get("host") || "localhost:3000";
	const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim() || (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
	return `${proto}://${host}`;
}

const TEXT_KEYS = ["title", "intro", "warning", "empty", "failed", "byline", "install", "download", "asks", "asksNothing", "hash", "writeOne", "developers", "submitLink"] as const;

export async function loadPluginDirectoryPage(): Promise<PluginDirectoryPageData> {
	const t = await getTranslations("appPages.pluginDirectory");
	const raw = await getLocale();
	const locale: Locale = (LOCALES as readonly string[]).includes(raw) ? (raw as Locale) : DEFAULT_LOCALE;
	await refreshSiteSettings();
	const origin = await requestOrigin();
	const name = siteSettings().name || siteName();
	const text: Record<string, string> = {};
	// The warning names who approved the plugins: the site's own name, or its address when it has none (it would otherwise read "Action Editor approved… Action Editor has not reviewed").
	const approver = siteSettings().name || new URL(origin).host;
	for (const key of TEXT_KEYS) text[key] = key === "warning" ? t(key, { site: approver }) : key === "byline" ? "" : t(key);
	let failed = false;
	let plugins: PluginDirectoryPageData["plugins"] = [];
	try {
		const directory = await readPluginDirectory({ name, origin });
		plugins = directory.plugins.map((p) => ({
			id: p.id,
			name: p.name,
			author: p.author,
			description: p.description,
			version: p.version,
			sha256: p.sha256,
			sizeKb: Math.max(1, Math.round(p.sizeBytes / 1024)),
			asks: p.permissions.map((permission) => pluginPermissionSentence(locale, permission)),
			download: p.download,
			installLink: p.installLink,
		}));
	} catch (err) {
		console.error("[plugins page]", err instanceof Error ? err.message : err);
		failed = true;
	}
	const byline: Record<string, string> = {};
	for (const p of plugins) byline[p.id] = t("byline", { author: p.author, version: p.version });
	return {
		title: t("metaTitle"),
		description: t("metaDescription"),
		text: { ...text, ...Object.fromEntries(Object.entries(byline).map(([id, s]) => [`byline:${id}`, s])) },
		siteName: name,
		reviewedByUs: isActionEditorSite(origin),
		submissionsOpen: siteSettings().pluginSubmissions !== "off",
		failed,
		plugins,
	};
}

export interface PluginSubmitPageData {
	title: string;
	description: string;
	text: Record<string, string>;
	/** May this person send a plugin here: "owner" (listed at once), "yes" (reviewed first), "signIn" or "closed". */
	access: "owner" | "yes" | "signIn" | "closed";
}

const SUBMIT_KEYS = ["title", "intro", "introOwner", "closed", "signIn", "signInLink", "file", "note", "send", "sending", "sent", "listed", "failed", "back", "how"] as const;

/** What `/plugins/submit` shows. `sent` and `listed` keep {name} and {version} for the page to fill. */
export async function loadPluginSubmitPage(): Promise<PluginSubmitPageData> {
	const t = await getTranslations("appPages.pluginSubmit");
	await refreshSiteSettings();
	const name = siteSettings().name || siteName();
	const text: Record<string, string> = {};
	for (const key of SUBMIT_KEYS) text[key] = key === "sent" || key === "listed" ? t.raw(key) : t(key, { site: name });
	let signedIn = false;
	try {
		await requireSessionActionUser();
		signedIn = true;
	} catch {}
	const owner = signedIn && Boolean(await getSessionOwner());
	const refusal = submissionRefusal(siteSettings().pluginSubmissions, { userId: signedIn ? "signed-in" : null, owner });
	return { title: t("metaTitle"), description: t("metaDescription"), text, access: owner ? "owner" : (refusal ?? "yes") };
}
