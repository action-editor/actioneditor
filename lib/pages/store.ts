/**
 * Saved pages (table `pages`). Server only.
 * Stage 1: the homepage, one row per language, read on every visit to the
 * front door and written from /admin → Pages (/api/pages/admin).
 */

import { getLocale } from "@/src/web/intl-server";
import { currentRequest } from "@/src/web/request";
import { requestPublicHost } from "@/lib/auth/request-host";
import { isDesktopBuild } from "@/lib/editor/session";
import { loadMessages } from "@/lib/i18n/load-messages";
import { DEFAULT_LOCALE, isLocale, type Locale, LOCALES } from "@/lib/i18n/locales";
import { appOrigin } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { guestEditorEnabled, isActionEditorSurface } from "@/sites";
import { NO_DETAILS, type PageDetails, pageDetailsOf, sanitizePageDetails } from "./details";
import { type HomepageIdentity, type HomepageSite, homepageIdentity, homepageSite } from "./homepage-identity";
import { homepageSeed } from "./homepage-seed";
import { HOMEPAGE_KIND, homepageBlocksUsable, sanitizePageBlocks } from "./kinds";
import { type PageBlock, PageInputError } from "./types";

/** How long one server keeps a language's homepage before reading it again. Saving clears it at once on the server that saved. */
const CACHE_MS = 60_000;

/** One language's saved homepage: its blocks (null: the starter) and its details (title, description, share picture; empty: the defaults). */
export interface SavedHomepage {
	blocks: PageBlock[] | null;
	details: PageDetails;
}

const NOTHING_SAVED: SavedHomepage = { blocks: null, details: NO_DETAILS };

const cache = new Map<Locale, { at: number; saved: SavedHomepage }>();

let warned = false;

/**
 * The homepage saved for `locale`, or nothing saved. Never throws. While the
 * database can't be read, the copy this server last read stays up; a server
 * that has none, or an install whose database has no `pages` table yet (Update
 * database not run), shows the starter.
 */
export async function savedHomepageEntry(locale: Locale): Promise<SavedHomepage> {
	if (isDesktopBuild()) return NOTHING_SAVED;
	const hit = cache.get(locale);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.saved;
	let saved = hit?.saved ?? NOTHING_SAVED;
	try {
		const { data, error } = await getServiceSupabase()
			.from("pages")
			.select("blocks, data")
			.eq("kind", HOMEPAGE_KIND.id)
			.eq("slug", "")
			.eq("language", locale)
			.eq("status", "published")
			.maybeSingle();
		if (error) throw new Error(error.message);
		const row = data as { blocks?: unknown; data?: unknown } | null;
		saved = !row ? NOTHING_SAVED : { blocks: homepageBlocksUsable(row.blocks) ? row.blocks : null, details: pageDetailsOf(row.data) };
	} catch (e) {
		if (!warned) console.warn("[pages] homepage not read; showing the last copy read, or the starter page:", e instanceof Error ? e.message : e);
		warned = true;
	}
	cache.set(locale, { at: Date.now(), saved });
	return saved;
}

/** The homepage's blocks saved for `locale`, or null for the starter. */
export async function savedHomepage(locale: Locale): Promise<PageBlock[] | null> {
	return (await savedHomepageEntry(locale)).blocks;
}

/** The request's language: English without one (a test, a build). */
export async function requestLocale(): Promise<Locale> {
	try {
		const own = await getLocale();
		if (isLocale(own)) return own;
	} catch {
		// No request locale (a test, a build): English.
	}
	return DEFAULT_LOCALE;
}

/** The saved homepage in the reader's language (the request's locale). */
export async function savedHomepageEntryForRequest(): Promise<SavedHomepage> {
	return savedHomepageEntry(await requestLocale());
}

/** The saved homepage's blocks in the reader's language, or null for the starter. */
export async function savedHomepageForRequest(): Promise<PageBlock[] | null> {
	return (await savedHomepageEntryForRequest()).blocks;
}

/**
 * The site this request is served on (lib/pages/homepage-identity.ts): its address
 * (`appOrigin`: the build first, then /admin → Site, then the request), name (`siteName`)
 * and support address (/admin → Site, else `SUPPORT_EMAIL`). `request`: the one
 * being answered, when the caller has it; else the one Start is answering, if any.
 */
export async function homepageSiteForRequest(request?: { url: string; headers: Headers } | null): Promise<HomepageSite> {
	const req = request ?? (await currentRequest());
	const host = req ? requestPublicHost(req) : "";
	return homepageSite({
		host,
		origin: appOrigin({ request: req }),
		name: siteName(),
		supportEmail: siteSettings().supportEmail ?? process.env.SUPPORT_EMAIL,
		// The guest editor where this host serves it (src/screens/guest.tsx loadGuestPage), else sign-in.
		editorHref: guestEditorEnabled() && isActionEditorSurface(host, req ? new URL(req.url).searchParams.get("site") : null) ? "/guest" : null,
		sharePicture: siteSettings().design?.sharePicture ?? null,
	});
}

/**
 * The starter in one language, with the site's name and support address
 * (null: no such link): what the homepage is with nothing saved, and what
 * "Go back to the starter page" returns to.
 */
export async function homepageSeedFor(locale: Locale, site: Pick<HomepageSite, "name" | "supportEmail">): Promise<PageBlock[]> {
	const landing = ((await loadMessages(locale)).guest as Record<string, unknown> | undefined)?.landing;
	const read = (key: string): string => {
		let value: unknown = landing;
		for (const part of key.split(".")) value = value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined;
		return typeof value === "string" ? value : "";
	};
	return homepageSeed(read, { name: site.name, supportEmail: site.supportEmail });
}

export interface AdminHomepage {
	language: Locale;
	/** The saved blocks, or null when this language shows the starter. */
	saved: PageBlock[] | null;
	/** The saved title, description and share picture (empty: the defaults). */
	details: PageDetails;
	updatedAt: string | null;
	seed: PageBlock[];
	/** Languages that have a saved homepage. */
	savedLanguages: Locale[];
	/**
	 * The homepage "Go back to the starter page" set aside in this language
	 * (kept, not shown, until Bring it back or the next save replaces it), or null.
	 */
	setAside: { updatedAt: string } | null;
	/** The site the owner is on, for the preview's links and MCP address. */
	site: HomepageSite;
	/** What the head says with no details saved, for the fields' placeholders. */
	defaults: HomepageIdentity;
}

/** Everything /admin → Pages needs for one language. Throws when the table cannot be read. */
export async function adminHomepage(locale: Locale, site: HomepageSite): Promise<AdminHomepage> {
	const db = getServiceSupabase();
	const { data, error } = await db.from("pages").select("language, blocks, data, status, updated_at").eq("kind", HOMEPAGE_KIND.id).eq("slug", "");
	if (error) throw new Error(tableMessage(error.message));
	const all = (data ?? []) as { language: string; blocks: unknown; data: unknown; status: string; updated_at: string }[];
	const rows = all.filter((r) => r.status === "published");
	const own = rows.find((r) => r.language === locale);
	const aside = all.find((r) => r.language === locale && r.status === SET_ASIDE);
	return {
		language: locale,
		saved: own && homepageBlocksUsable(own.blocks) ? own.blocks : null,
		details: pageDetailsOf(own?.data),
		updatedAt: own?.updated_at ?? null,
		seed: await homepageSeedFor(locale, site),
		savedLanguages: LOCALES.filter((l) => rows.some((r) => r.language === l)),
		setAside: aside && homepageBlocksUsable(aside.blocks) ? { updatedAt: aside.updated_at } : null,
		site,
		defaults: homepageIdentity(site, NO_DETAILS),
	};
}

/**
 * Saves the homepage for one language, published at once: its blocks and its
 * details (title, description, share picture). With no `rawDetails` at all (an
 * /admin tab from before there were any) the saved details stay. Throws
 * PageInputError for what it cannot keep.
 */
export async function saveHomepage(locale: Locale, raw: unknown, userId: string, rawDetails?: unknown): Promise<PageBlock[]> {
	const blocks = sanitizePageBlocks(HOMEPAGE_KIND, raw);
	const given = rawDetails && typeof rawDetails === "object" && !Array.isArray(rawDetails) ? (rawDetails as Record<string, unknown>) : {};
	const details = rawDetails === undefined ? null : sanitizePageDetails(given);
	const { error } = await getServiceSupabase()
		.from("pages")
		.upsert(
			{
				kind: HOMEPAGE_KIND.id,
				slug: "",
				language: locale,
				owner_user_id: null,
				blocks,
				...(details ? { data: details } : {}),
				status: "published",
				updated_by: userId,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "kind,slug,language" },
		);
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(locale);
	return blocks;
}

/**
 * A homepage row "Go back to the starter page" set aside: kept with its blocks
 * and details, never shown (the reader above takes only published rows), so
 * restoreHomepage can bring it back. The next save replaces it.
 */
const SET_ASIDE = "hidden";

/** Sets one language's saved homepage aside: it shows the starter again, and restoreHomepage brings the saved one back. */
export async function resetHomepage(locale: Locale): Promise<void> {
	const { error } = await getServiceSupabase()
		.from("pages")
		.update({ status: SET_ASIDE })
		.eq("kind", HOMEPAGE_KIND.id)
		.eq("slug", "")
		.eq("language", locale)
		.eq("status", "published");
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(locale);
}

/** Brings back the homepage resetHomepage set aside in one language, published again as it was. False: none set aside. */
export async function restoreHomepage(locale: Locale): Promise<boolean> {
	const { data, error } = await getServiceSupabase()
		.from("pages")
		.update({ status: "published" })
		.eq("kind", HOMEPAGE_KIND.id)
		.eq("slug", "")
		.eq("language", locale)
		.eq("status", SET_ASIDE)
		.select("language");
	if (error) throw new Error(tableMessage(error.message));
	cache.delete(locale);
	return (data ?? []).length > 0;
}

/** A missing table means the install's database predates pages. */
function tableMessage(message: string): string {
	return /pages/.test(message) && /does not exist|schema cache|relation/i.test(message)
		? "This site's database has no pages table yet. Run Update database in /admin → Database, then try again."
		: message;
}

export { PageInputError };
