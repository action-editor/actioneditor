/**
 * The files the site's owner uploads for the site's pages (/admin → Pages).
 * Server only.
 *
 * They are kept in a folder of the site's shared HighLevel location
 * (integrations/highlevel/site-files.ts), never in the database's storage,
 * and a page holds a file's plain address, as it does a pasted one. Nothing
 * here is in a table: the folder is the list. A site without HighLevel has
 * none, and pastes addresses.
 */

import { deleteHighLevelSiteFile, highLevelSiteUpload, listHighLevelSiteFiles } from "@/integrations/highlevel";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";
import { LOCALE_NAMES, isLocale } from "@/lib/i18n/locales";
import { getServiceSupabase } from "@/lib/supabase/service";
import { HOMEPAGE_KIND, PAGE_KINDS, SITE_KIND } from "./kinds";
import { type SiteFile, siteFileType, storedName, uploadProblem } from "./site-file-types";
import { PageInputError } from "./types";

export class SiteFileInUseError extends Error {
	constructor(readonly usedOn: string[]) {
		super(`This file is shown on ${usedOn.join(", ")}.`);
	}
}

/** One saved page or layout, as text to look for addresses in. */
export interface SavedPlace {
	name: string;
	text: string;
}

/** The places that hold the file's address: the one it was listed with, or HighLevel's other form of it, which names its id. */
export function placesUsing(places: readonly SavedPlace[], file: { id: string; url: string }): string[] {
	return places.filter((p) => (file.url && p.text.includes(JSON.stringify(file.url).slice(1, -1))) || p.text.includes(`/file/${file.id}/`)).map((p) => p.name);
}

/** The owner's own pages and page layouts, published or not. Members' pages are their own and not read. */
async function savedPlaces(): Promise<SavedPlace[]> {
	const db = getServiceSupabase();
	const [pages, kinds] = await Promise.all([
		db.from("pages").select("kind, slug, language, status, blocks, data").in("kind", [HOMEPAGE_KIND.id, SITE_KIND.id]),
		db.from("page_kinds").select("id, layout"),
	]);
	const error = pages.error ?? kinds.error;
	if (error) throw new Error(error.message);
	const out: SavedPlace[] = [];
	for (const row of (pages.data ?? []) as { kind: string; slug: string; language: string; status: string; blocks: unknown; data: unknown }[]) {
		// A homepage set aside by "Go back to the starter page" still counts: Bring it back shows its files again.
		const home = `homepage (${isLocale(row.language) ? LOCALE_NAMES[row.language] : row.language})`;
		const name = row.kind === SITE_KIND.id ? `/${row.slug}` : row.status === "hidden" ? `the set-aside ${home}` : `the ${home}`;
		out.push({ name, text: JSON.stringify([row.blocks, row.data]) });
	}
	for (const row of (kinds.data ?? []) as { id: string; layout: unknown }[]) {
		out.push({ name: `the starting layout of ${PAGE_KINDS.find((k) => k.id === row.id)?.name ?? row.id}`, text: JSON.stringify(row.layout) });
	}
	return out;
}

/** `ready` false: this site has no shared HighLevel location, so nothing can be uploaded. */
export async function adminSiteFiles(): Promise<{ ready: boolean; files: SiteFile[] }> {
	if (!sharedGhlLocationId()) return { ready: false, files: [] };
	const [listed, places] = await Promise.all([listHighLevelSiteFiles(), savedPlaces()]);
	return {
		ready: true,
		files: listed
			.filter((f) => f.url)
			.map((f) => ({ id: f.id, name: f.name, url: f.url, size: f.size, type: siteFileType(f.name), usedOn: placesUsing(places, f) })),
	};
}

/** Where the owner's browser sends a file, and the name it is kept under. */
export async function siteFileUpload(raw: Record<string, unknown>, userId: string): Promise<{ upload_url: string; name: string }> {
	if (!sharedGhlLocationId()) throw new PageInputError("This site has no HighLevel location to keep files in. Paste an address instead.");
	const name = typeof raw.filename === "string" ? raw.filename : "";
	const size = typeof raw.sizeBytes === "number" && Number.isSafeInteger(raw.sizeBytes) ? raw.sizeBytes : 0;
	const problem = uploadProblem({ name: name || "The file", size }, "any");
	if (problem) throw new PageInputError(problem);
	return { ...(await highLevelSiteUpload(userId, size)), name: storedName(name) };
}

/** false: no such file of the site. Throws {@link SiteFileInUseError} when a saved page shows it and `anyway` is not set. */
export async function deleteSiteFile(id: string, anyway: boolean): Promise<boolean> {
	if (!id || !sharedGhlLocationId()) return false;
	const file = (await listHighLevelSiteFiles()).find((f) => f.id === id);
	if (!file) return false;
	if (!anyway) {
		const usedOn = placesUsing(await savedPlaces(), file);
		if (usedOn.length) throw new SiteFileInUseError(usedOn);
	}
	await deleteHighLevelSiteFile(id);
	return true;
}
