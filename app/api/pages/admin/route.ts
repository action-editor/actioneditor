import type { AppRequest } from "@/src/web/http";
import { isLocale } from "@/lib/i18n/locales";
import { pendingEntries, reviewEntry } from "@/lib/pages/entries";
import { adminKinds, resetKindSettings, saveKindSettings } from "@/lib/pages/kind-store";
import { adminMemberPages, deleteGuestPageByHandle, dismissReport, hideMemberPage, releaseMemberHandle, unhideMemberPage } from "@/lib/pages/member";
import { adminShared, answerSharedItem, buildSharedFeed, checkFollowedFeed, importSharedFile } from "@/lib/pages/shared-feed";
import { adminSiteFiles, deleteSiteFile, SiteFileInUseError, siteFileUpload } from "@/lib/pages/site-files";
import { adminSitePage, adminSitePages, deleteSitePage, saveSitePage } from "@/lib/pages/site";
import { adminHomepage, homepageSiteForRequest, PageInputError, resetHomepage, restoreHomepage, saveHomepage } from "@/lib/pages/store";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { refreshSiteSettings, saveSiteSettings, SiteSettingError } from "@/lib/site/settings";

/**
 * The site owner's page editor (/admin → Pages).
 * The homepage, one per language (stage 1), and members' pages (stage 2).
 *
 * GET ?language=xx — { language, saved, details, updatedAt, seed, savedLanguages, setAside, site, defaults }:
 *   the saved blocks (null: the language shows the seed), the seed itself, and a set-aside homepage (reset) if any.
 * GET ?section=site — { pages, chrome }: the owner's own pages (/press), and the homepage's header and footer they show and where their links lead.
 * GET ?section=site-page&id= — { page }: one of them with its blocks.
 * GET ?section=files — { ready, files }: the site's uploaded files, each with the pages that show it (lib/pages/site-files.ts).
 * GET ?section=members — { pages, reports }: every member page and the open reports.
 * GET ?section=kinds — { kinds, products }: each kind's settings (stage 3) and this site's products.
 * GET ?section=pending — { entries }: visitors' blocks waiting for approval.
 * GET ?section=shared — shared page kinds (lib/pages/shared-feed.ts): what this
 *   install follows and shares, and the items waiting; fetches the followed
 *   feed first when the last fetch is over an hour old.
 * GET ?section=shared-export — this install's page kinds as a file.
 * POST { action, … } — one change:
 *   save { language, blocks, details } → { blocks } (checked and published at once; details: title, description, share picture)
 *   reset { language } → back to the seed; the saved homepage is set aside, not deleted
 *   restore { language } → the set-aside homepage published again (404 when there is none)
 *   site-save { id?, path, title, description, image, blocks, publish } → { page } (no id: a new page; publish false: a draft)
 *   site-delete { id } — one of the owner's own pages
 *   file-upload { filename, contentType, sizeBytes } → { upload_url, name }: where the browser sends one file
 *   file-delete { id, anyway? } — a file; 409 with { usedOn } when a page shows it, unless `anyway`
 *   hide { handle, reason } / unhide { handle } — a member's page
 *   dismiss { id } — a report, without acting on the page
 *   release { handle } — frees the member's names; they choose again, no 30-day wait
 *   delete-guest { handle } — deletes a guest's page and its name (never a member's)
 *   approve-entry { id } / reject-entry { id } — a visitor's block waiting for approval
 *   kind { kind, settings: { layout, permissions } } → { settings } — a kind's settings
 *   kind-reset { kind } — a kind back to its defaults
 *   shared-check — fetch the followed install's page kinds now
 *   shared-answer { id, accept } — Accept or Skip a shared page kind
 *   shared-import { file } — an exported file's page kinds, to Accept or Skip
 *   shared-settings { follow, share, security } — whom to follow, whether to share, which kinds are security fixes
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const section = request.nextUrl.searchParams.get("section");
	if (section === "pending") {
		try {
			return Response.json({ entries: await pendingEntries() }, { headers: { "Cache-Control": "private, no-store" } });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
		}
	}
	if (section === "site" || section === "site-page" || section === "files") {
		try {
			const headers = { "Cache-Control": "private, no-store" };
			if (section === "files") return Response.json(await adminSiteFiles(), { headers });
			if (section === "site") return Response.json(await adminSitePages(await homepageSiteForRequest(request)), { headers });
			const page = await adminSitePage(request.nextUrl.searchParams.get("id") ?? "");
			return page ? Response.json({ page }, { headers }) : Response.json({ error: "That page is gone." }, { status: 404 });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
		}
	}
	if (section === "shared" || section === "shared-export") {
		try {
			// This server's copy of the site settings may predate a save made on another one.
			await refreshSiteSettings({ force: true });
			const host = request.nextUrl.host;
			if (section === "shared-export") {
				const feed = await buildSharedFeed(host, true);
				return new Response(JSON.stringify(feed, null, 2), {
					headers: {
						"Content-Type": "application/json",
						"Content-Disposition": `attachment; filename="page-kinds-${host.replace(/[^a-z0-9.-]/gi, "")}.json"`,
						"Cache-Control": "private, no-store",
					},
				});
			}
			await checkFollowedFeed(host);
			return Response.json(await adminShared(host), { headers: { "Cache-Control": "private, no-store" } });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
		}
	}
	if (section === "members" || section === "kinds") {
		try {
			return Response.json(section === "kinds" ? await adminKinds() : await adminMemberPages(), { headers: { "Cache-Control": "private, no-store" } });
		} catch (e) {
			return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
		}
	}
	const language = request.nextUrl.searchParams.get("language") ?? "en";
	if (!isLocale(language)) return Response.json({ error: "Unknown language." }, { status: 400 });
	try {
		return Response.json(await adminHomepage(language, await homepageSiteForRequest(request)), { headers: { "Cache-Control": "private, no-store" } });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return Response.json({ error: "Send an action." }, { status: 400 });
	const handle = typeof body.handle === "string" ? body.handle : "";
	const found = (ok: boolean) => (ok ? Response.json({ ok: true }) : Response.json({ error: "Not found." }, { status: 404 }));
	try {
		switch (body.action) {
			case "site-save": {
				const page = await saveSitePage(body, owner.userId);
				return page ? Response.json({ page }) : Response.json({ error: "That page is gone." }, { status: 404 });
			}
			case "site-delete":
				return found(await deleteSitePage(typeof body.id === "string" ? body.id : ""));
			case "file-upload":
				return Response.json(await siteFileUpload(body, owner.userId));
			case "file-delete":
				return found(await deleteSiteFile(typeof body.id === "string" ? body.id : "", body.anyway === true));
			case "hide":
				return found(await hideMemberPage(handle, body.reason));
			case "unhide":
				return found(await unhideMemberPage(handle));
			case "release":
				return found(await releaseMemberHandle(handle));
			case "delete-guest":
				return found(await deleteGuestPageByHandle(handle));
			case "approve-entry":
			case "reject-entry":
				return found(await reviewEntry(typeof body.id === "string" ? body.id : "", body.action === "approve-entry"));
			case "dismiss":
				return found(await dismissReport(typeof body.id === "string" ? body.id : ""));
			case "kind":
				return Response.json({ settings: await saveKindSettings(body.kind, body.settings, owner.userId) });
			case "kind-reset":
				await resetKindSettings(body.kind);
				return Response.json({ ok: true });
			case "shared-check":
				await refreshSiteSettings({ force: true });
				return Response.json({ result: await checkFollowedFeed(request.nextUrl.host, true), shared: await adminShared(request.nextUrl.host) });
			case "shared-answer":
				await refreshSiteSettings({ force: true });
				return found(await answerSharedItem(typeof body.id === "string" ? body.id : "", body.accept === true, owner.userId));
			case "shared-import":
				return Response.json(await importSharedFile(body.file));
			case "shared-settings": {
				const changes: Record<string, unknown> = {};
				if ("follow" in body) changes.followSite = body.follow === "" ? null : body.follow;
				if ("share" in body) changes.sharePageKinds = body.share;
				if ("security" in body) changes.securityPageKinds = body.security;
				await saveSiteSettings(changes, { userId: owner.userId });
				return Response.json(await adminShared(request.nextUrl.host));
			}
		}
		if (!isLocale(body.language)) return Response.json({ error: "Unknown language." }, { status: 400 });
		switch (body.action) {
			case "save":
				return Response.json({ blocks: await saveHomepage(body.language, body.blocks, owner.userId, body.details) });
			case "reset":
				await resetHomepage(body.language);
				return Response.json({ ok: true });
			case "restore":
				if (!(await restoreHomepage(body.language))) return Response.json({ error: "There is no set-aside homepage in this language." }, { status: 404 });
				return Response.json({ ok: true });
			default:
				return Response.json({ error: "Unknown action." }, { status: 400 });
		}
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		if (e instanceof SiteFileInUseError) return Response.json({ error: message, usedOn: e.usedOn }, { status: 409 });
		const status = e instanceof PageInputError ? 400 : e instanceof SiteSettingError ? e.status : 500;
		return Response.json({ error: message }, { status });
	}
}
