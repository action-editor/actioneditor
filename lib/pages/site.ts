/**
 * The site owner's own pages at any free address, such as /press.
 * Server only.
 *
 * A site page is one `pages` row: kind 'site', slug = its path without the
 * first slash, language 'all', no owner (it is the install's), `data` = its
 * title, description and share picture. Made and edited in /admin → Pages
 * (/api/pages/admin, the site's owners only) and drawn by src/routes/$.tsx.
 * A draft is shown to the site's owners alone.
 */

import { isInstallOwner } from "@/lib/auth/admin";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { Locale } from "@/lib/i18n/locales";
import { type PageDetails, pageDetailsOf, sanitizePageDetails } from "./details";
import { type HomepageSite, siteMcpUrl } from "./homepage-identity";
import { homepageHasEditor, SITE_KIND, sanitizePageBlocks } from "./kinds";
import { MEMBER_LANGUAGE, sanitizeStored } from "./member";
import type { PlanStage } from "./plan-stage";
import { normalizeSitePath, PLAN_LAYOUT_PATHS, RESERVED_PATHS, sitePathProblem } from "./site-paths";
import { homepageSeedFor, homepageSiteForRequest, requestLocale, savedHomepage } from "./store";
import { type PageBlock, PageInputError } from "./types";

/** One version for every language, as member pages have. */
const LANGUAGE = MEMBER_LANGUAGE;

/** What a page has besides its blocks: the heading, and what search results and link previews show (shared with the homepage). */
export type SitePageDetails = PageDetails;

interface Row {
	id: string;
	slug: string;
	blocks: unknown;
	data: unknown;
	status: "draft" | "published" | "hidden";
	updated_at: string;
}

const COLUMNS = "id, slug, blocks, data, status, updated_at";

const detailsOf = pageDetailsOf;

/** The header and footer a site page has when it holds none of its own: the homepage's, in one language. */
export interface SiteChrome {
	header: PageBlock | null;
	footer: PageBlock | null;
}

/**
 * Where a site page's links lead, which depends on the homepage: `openHref`
 * for "Open the editor" (the front door "/" while the homepage runs the
 * editor; the editor on its own, or null for sign-in, when the homepage is an
 * ordinary page), and the MCP address a features card shows. The logo always
 * leads home ("/").
 */
export interface SiteLinks {
	openHref: string | null;
	mcpUrl: string;
}

/** The homepage's header and footer (its seed's, with this site's support address), and where the page's links lead. */
export async function siteChrome(locale: Locale, site: HomepageSite): Promise<SiteChrome & { links: SiteLinks }> {
	const [saved, seed] = [await savedHomepage(locale), await homepageSeedFor(locale, site)];
	const of = (type: string) => {
		const block = saved?.find((b) => b.type === type) ?? seed.find((b) => b.type === type);
		return block && !block.hidden ? block : null;
	};
	return {
		header: of("header"),
		footer: of("footer"),
		links: {
			openHref: homepageHasEditor(saved) ? "/" : site.editorHref,
			mcpUrl: siteMcpUrl(site),
		},
	};
}

async function isOwner(userId: string | null): Promise<boolean> {
	if (!userId) return false;
	const { data } = await getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle();
	return isInstallOwner(data as { email?: string | null } | null);
}

let warned = false;

/** The page at `path` when this visitor may see it. Never throws: a database that can't be read has no pages. */
async function visibleRow(path: string, viewerId: string | null): Promise<Row | null> {
	if (sitePathProblem(path)) return null;
	try {
		const { data, error } = await getServiceSupabase()
			.from("pages")
			.select(COLUMNS)
			.eq("kind", SITE_KIND.id)
			.eq("slug", path)
			.eq("language", LANGUAGE)
			.maybeSingle();
		if (error) throw new Error(error.message);
		const row = data as Row | null;
		if (!row || row.status === "hidden") return null;
		return row.status === "published" || (await isOwner(viewerId)) ? row : null;
	} catch (e) {
		if (!warned) console.warn("[pages] site page not read:", e instanceof Error ? e.message : e);
		warned = true;
		return null;
	}
}

/** A page's shown blocks between its own header and footer, or the homepage's where it has none. */
function shownParts(all: PageBlock[], chrome: SiteChrome): SiteChrome & { blocks: PageBlock[] } {
	const own = (type: "header" | "footer") => {
		const block = all.find((b) => b.type === type);
		return block ? (block.hidden ? null : block) : chrome[type];
	};
	return { blocks: all.filter((b) => !b.hidden && b.type !== "header" && b.type !== "footer"), header: own("header"), footer: own("footer") };
}

export type PublicSitePage =
	| ({ kind: "page"; path: string; blocks: PageBlock[]; draft: boolean; links: SiteLinks } & SitePageDetails & SiteChrome)
	| { kind: "redirect"; to: string }
	| { kind: "missing" };

/**
 * What the address shows, for src/routes/$.tsx: every address no route of the
 * app answers comes here, so anything that can't be a page is turned away
 * before the database is asked. `viewerId`: whoever is signed in; an owner of
 * the site also sees drafts. Hidden blocks are left out, never sent.
 */
export async function publicSitePage(input: string, viewerId: () => Promise<string | null>): Promise<PublicSitePage> {
	// One address per page: /Press and /press/ lead to /press. Other spellings (a dot, a space) are no page's.
	const path = input.toLowerCase().replace(/^\/+|\/+$/g, "");
	if (normalizeSitePath(path) !== path || RESERVED_PATHS.includes(path.split("/")[0]) || sitePathProblem(path)) return { kind: "missing" };
	const row = await visibleRow(path, await viewerId());
	if (!row) return { kind: "missing" };
	if (input !== path) return { kind: "redirect", to: `/${path}` };
	const all = sanitizeStored(row.blocks, SITE_KIND);
	const chrome = await siteChrome(await requestLocale(), await homepageSiteForRequest());
	return {
		kind: "page",
		path,
		...detailsOf(row.data),
		...shownParts(all, chrome),
		draft: row.status !== "published",
		links: chrome.links,
	};
}

export type ClientPlanLayout = SitePageDetails & SiteChrome & { links: SiteLinks; blocks: PageBlock[] | null; draft: boolean };

/**
 * How a plan of the site owner's looks (/plan/<name>) by whom it is for: the page they saved for that in
 * /admin → Pages (PLAN_LAYOUT_PATHS), and for a client without one the page for somebody new. `blocks` null:
 * neither is published, and the starter is shown (lib/pages/client-plan-seed.ts). An owner of the site sees
 * their draft.
 */
export async function clientPlanLayout(viewerId: string | null, stage: PlanStage): Promise<ClientPlanLayout> {
	const saved = async () => (stage === "client" ? await visibleRow(PLAN_LAYOUT_PATHS.client, viewerId) : null) ?? (await visibleRow(PLAN_LAYOUT_PATHS.new, viewerId));
	const [row, chrome] = [await saved(), await siteChrome(await requestLocale(), await homepageSiteForRequest())];
	return { ...detailsOf(row?.data), ...shownParts(row ? sanitizeStored(row.blocks, SITE_KIND) : [], chrome), ...(row ? {} : { blocks: null }), draft: row ? row.status !== "published" : false, links: chrome.links };
}

/** The shown blocks of the page at `path` ("/press"), as this visitor may see it, for its file links; null when there is none. */
export async function visibleSiteBlocks(path: string, viewerId: string | null): Promise<PageBlock[] | null> {
	const row = await visibleRow(path.replace(/^\//, ""), viewerId);
	return row ? sanitizeStored(row.blocks, SITE_KIND).filter((b) => !b.hidden) : null;
}

// ── /admin → Pages → Site pages ──────────────────────────────────────────────

export interface AdminSitePage extends SitePageDetails {
	id: string;
	/** "/press" */
	path: string;
	published: boolean;
	updatedAt: string;
}

const adminRow = (row: Omit<Row, "blocks">): AdminSitePage => ({
	id: row.id,
	path: `/${row.slug}`,
	...detailsOf(row.data),
	published: row.status === "published",
	updatedAt: row.updated_at,
});

function dbProblem(error: { code?: string; message: string }, path = ""): Error {
	if (error.code === "23505") return new PageInputError(`There is already a page at /${path}.`);
	return /pages/.test(error.message) && /does not exist|schema cache|relation|column/i.test(error.message)
		? new Error("This site's database is older than site pages. Run Update database in /admin → Database, then try again.")
		: new Error(error.message);
}

/** Every site page, by address, and the homepage's header and footer and the page's links for the editor's preview. */
export async function adminSitePages(site: HomepageSite): Promise<{ pages: AdminSitePage[]; chrome: SiteChrome & { links: SiteLinks } }> {
	const { data, error } = await getServiceSupabase().from("pages").select("id, slug, data, status, updated_at").eq("kind", SITE_KIND.id).order("slug");
	if (error) throw dbProblem(error);
	return { pages: ((data ?? []) as Omit<Row, "blocks">[]).map(adminRow), chrome: await siteChrome(await requestLocale(), site) };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One page with its blocks, or null. */
export async function adminSitePage(id: string): Promise<(AdminSitePage & { blocks: PageBlock[] }) | null> {
	if (!UUID.test(id)) return null;
	const { data, error } = await getServiceSupabase().from("pages").select(COLUMNS).eq("kind", SITE_KIND.id).eq("id", id).maybeSingle();
	if (error) throw dbProblem(error);
	const row = data as Row | null;
	return row ? { ...adminRow(row), blocks: sanitizeStored(row.blocks, SITE_KIND) } : null;
}

/** A page as sent, checked. Throws PageInputError. */
export function sanitizeSitePage(raw: Record<string, unknown>): { path: string; details: SitePageDetails; blocks: PageBlock[] } {
	const path = normalizeSitePath(typeof raw.path === "string" ? raw.path : "");
	const problem = sitePathProblem(path);
	if (problem) throw new PageInputError(problem);
	const details = sanitizePageDetails(raw);
	if (!details.title) throw new PageInputError("Give the page a title.");
	return { path, details, blocks: sanitizePageBlocks(SITE_KIND, raw.blocks) };
}

/**
 * Saves a page: a new one without `id`, else that page, whose address may
 * change with it. `publish` false keeps or makes it a draft. null: the page
 * was deleted meanwhile. Throws PageInputError for what it cannot keep.
 */
export async function saveSitePage(raw: Record<string, unknown>, userId: string): Promise<AdminSitePage | null> {
	const { path, details, blocks } = sanitizeSitePage(raw);
	const values = {
		slug: path,
		data: details,
		blocks,
		status: raw.publish === true ? "published" : "draft",
		updated_by: userId,
		updated_at: new Date().toISOString(),
	};
	const table = getServiceSupabase().from("pages");
	const isNew = raw.id === undefined || raw.id === null || raw.id === "";
	if (!isNew && (typeof raw.id !== "string" || !UUID.test(raw.id))) return null;
	const query = isNew
		? table.insert({ ...values, kind: SITE_KIND.id, language: LANGUAGE, owner_user_id: null, created_by: userId })
		: table.update(values).eq("kind", SITE_KIND.id).eq("id", raw.id as string);
	const { data, error } = await query.select("id, slug, data, status, updated_at").maybeSingle();
	if (error) throw dbProblem(error, path);
	return data ? adminRow(data as Omit<Row, "blocks">) : null;
}

export async function deleteSitePage(id: string): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const { data, error } = await getServiceSupabase().from("pages").delete().eq("kind", SITE_KIND.id).eq("id", id).select("id");
	if (error) throw dbProblem(error);
	return (data ?? []).length > 0;
}
