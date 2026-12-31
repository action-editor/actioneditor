/**
 * Member pages, /u/<handle>. Server only.
 *
 * A member's page is one `pages` row: kind 'member', slug = their user id,
 * language 'all', status 'draft' until they publish. Its address is their
 * current handle (table `handles`, claimed through the SQL function
 * claim_handle). The site's owner can switch member pages off for everyone
 * (site setting `memberPages`) or hide one page (the handle's status
 * 'hidden'), and reads "Report this page" reports in /admin → Pages.
 *
 * What a member page starts with, the blocks locked on every one, who may
 * make one and what its member may change are the owner's settings for the
 * member kind (lib/pages/kind-settings.ts, /admin → Pages → Page kinds).
 */

import { parsePlanId } from "@/lib/social/promotion-plan";
import { promotionPageId } from "./plan-store";
import { adminEmails } from "@/lib/auth/admin";
import { sendEmail } from "@/lib/email/send";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { handleProblem, normalizeHandle, suggestHandle } from "./handles";
import { applyEditRules, composeBlocks, type EditRules, editRulesFor, type KindSettings, type LapsedRule, lockedBlocks, startingBlocks } from "./kind-settings";
import { checkAppRefs, loadAppData } from "./app-blocks";
import { isAppBlock } from "./blocks";
import { kindSettings, mayCreate } from "./kind-store";
import { MEMBER_KIND, type PageKind, sanitizePageBlocks } from "./kinds";
import { NO_COUNTS, type PageCounts, pageCounts } from "./counts";
import { type AppBlockData, type PageBlock, PageInputError, type PageProps } from "./types";

export const MEMBER_LANGUAGE = "all";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface HandleRow {
	handle: string;
	/** null: a guest's name, naming its page by `page_id` (stage 6). */
	user_id: string | null;
	page_id: string | null;
	status: "active" | "old" | "hidden";
	points_to: string | null;
	hidden_reason: string | null;
	created_at: string;
	retired_at: string | null;
}

interface PageRow {
	id: string;
	blocks: unknown;
	data?: unknown;
	status: "draft" | "published" | "hidden";
	updated_at: string;
}

/** A missing table means the install's database predates member pages. */
export function dbError(message: string): Error {
	return /handles|pages|page_reports|claim_handle/.test(message) && /does not exist|schema cache|relation|function/i.test(message)
		? new Error("This site's database has no member pages yet. The site's owner runs Update database in /admin → Database.")
		: new Error(message);
}

export async function settings() {
	await refreshSiteSettings();
	return siteSettings();
}

export async function currentHandle(userId: string): Promise<HandleRow | null> {
	const { data, error } = await getServiceSupabase()
		.from("handles")
		.select("*")
		.eq("user_id", userId)
		.in("status", ["active", "hidden"])
		.maybeSingle();
	if (error) throw dbError(error.message);
	return (data as HandleRow | null) ?? null;
}

/** A guest's page by id (a handle with no member names it by page_id). */
async function guestPageRow(id: string): Promise<PageRow | null> {
	const { data, error } = await getServiceSupabase()
		.from("pages")
		.select("id, blocks, status, updated_at")
		.eq("id", id)
		.eq("kind", MEMBER_KIND.id)
		.is("owner_user_id", null)
		.maybeSingle();
	if (error) throw dbError(error.message);
	return (data as PageRow | null) ?? null;
}

/** The page a handle names: its member's page, or a guest's. */
async function pageOfHandle(row: Pick<HandleRow, "user_id" | "page_id">): Promise<PageRow | null> {
	if (row.user_id) return memberPageRow(row.user_id);
	return row.page_id ? guestPageRow(row.page_id) : null;
}

export async function memberPageRow(userId: string): Promise<PageRow | null> {
	const { data, error } = await getServiceSupabase()
		.from("pages")
		.select("id, blocks, status, updated_at, data")
		.eq("kind", MEMBER_KIND.id)
		.eq("slug", userId)
		.eq("language", MEMBER_LANGUAGE)
		.maybeSingle();
	if (error) throw dbError(error.message);
	return (data as PageRow | null) ?? null;
}

export interface MyPage {
	/** Member pages are on for this site. */
	on: boolean;
	handle: string | null;
	/** The site's owner hid the page; `hiddenReason` says why. */
	hidden: boolean;
	hiddenReason: string | null;
	/** When the handle can next be changed (one rename per 30 days); null: now. */
	renameFrom: string | null;
	/** A handle to offer when there is none yet. */
	suggested: string;
	/** The page's own blocks; for a page never saved, the kind's starting blocks. */
	blocks: PageBlock[];
	published: boolean;
	updatedAt: string | null;
	/** Names the site's owner reserved, for the live check. */
	reserved: string[];
	/** What the member may change (the owner's settings for member pages). */
	rules: EditRules;
	/** Blocks the site puts on every member page, above and below the member's own. */
	above: PageBlock[];
	below: PageBlock[];
	/** The member may make and change a page; false: `needs` names the products that would let them. */
	canEdit: boolean;
	needs: string[];
	/** When `canEdit` is false for a member who has a page: what the owner chose for it (kept as it is, or hidden). */
	lapsed: LapsedRule | null;
	/** Block types the site lets signed-in visitors add to member pages (empty: nothing to switch on). */
	visitorTypes: string[];
	/** This member lets visitors add them to their page. */
	visitorsOn: boolean;
	/** How often the page was seen and its templates copied (lib/pages/counts.ts). */
	counts: PageCounts;
}

/** Settings → My page: the member's handle and page. */
export async function myPage(userId: string): Promise<MyPage> {
	const s = await settings();
	const db = getServiceSupabase();
	const [handle, page, user] = await Promise.all([
		currentHandle(userId),
		memberPageRow(userId),
		db.from("users").select("name, email").eq("id", userId).maybeSingle(),
	]);
	const who = (user.data as { name?: string | null; email?: string | null } | null) ?? {};
	const kind = await kindSettings(MEMBER_KIND);
	const allowed = await pageAccess(kind, userId, who.email ?? null, Boolean(handle || page));
	const before = page ? sanitizeStored(page.blocks) : startingBlocks(kind);
	const { above, below } = lockedBlocks(kind);
	const renameAt = handle ? new Date(new Date(handle.created_at).getTime() + 30 * 86_400_000) : null;
	return {
		on: s.memberPages,
		handle: handle?.handle ?? null,
		hidden: handle?.status === "hidden",
		hiddenReason: handle?.status === "hidden" ? handle.hidden_reason : null,
		renameFrom: renameAt && renameAt.getTime() > Date.now() ? renameAt.toISOString() : null,
		suggested: suggestHandle(who.name, who.email, s.reservedHandles),
		blocks: before,
		published: page?.status === "published",
		updatedAt: page?.updated_at ?? null,
		reserved: s.reservedHandles,
		rules: editRulesFor(kind, before),
		above,
		below,
		canEdit: allowed.ok,
		needs: allowed.needs,
		lapsed: allowed.ok || !(handle || page) ? null : kind.permissions.lapsed,
		visitorTypes: kind.permissions.visitors.blocks,
		visitorsOn: page ? (await import("./entries")).memberVisitorsOn(page.data) : false,
		counts: page ? await pageCounts(page.id) : NO_COUNTS,
	};
}

/** Settings → My page: whether signed-in visitors may add blocks below the member's page. Needs a saved page. */
export async function setMemberVisitors(userId: string, on: boolean): Promise<boolean> {
	const page = await memberPageRow(userId);
	if (!page) throw new PageInputError("Save your page first.");
	const data = page.data && typeof page.data === "object" && !Array.isArray(page.data) ? (page.data as Record<string, unknown>) : {};
	const { error } = await getServiceSupabase()
		.from("pages")
		.update({ data: { ...data, visitors: { blocks: on } } })
		.eq("id", page.id);
	if (error) throw dbError(error.message);
	return on;
}

export type HandleCheck = { ok: true; handle: string } | { ok: false; handle: string; reason: "short" | "long" | "characters" | "reserved" | "taken" };

/** Whether `input` could be this member's handle: its shape, then whether someone else holds it. */
export async function checkHandle(userId: string, input: string): Promise<HandleCheck> {
	const handle = normalizeHandle(input);
	const problem = handleProblem(handle, (await settings()).reservedHandles);
	if (problem) return { ok: false, handle, reason: problem };
	const { data, error } = await getServiceSupabase().from("handles").select("user_id, status, retired_at").eq("handle", handle).maybeSingle();
	if (error) throw dbError(error.message);
	const row = data as Pick<HandleRow, "user_id" | "status" | "retired_at"> | null;
	const freeAgain = row?.status === "old" && row.retired_at && Date.parse(row.retired_at) < Date.now() - 183 * 86_400_000;
	if (row && row.user_id !== userId && !freeAgain) {
		// A guest's draft nobody touched for 30 days gives its name up.
		const stale = row.user_id === null ? await getServiceSupabase().rpc("stale_guest_handle", { p_handle: handle }) : null;
		if (stale?.data !== true) return { ok: false, handle, reason: "taken" };
	}
	return { ok: true, handle };
}

export type ClaimResult = "ok" | "same" | "taken" | "too_soon" | "hidden";

/** Claims a handle, a first one or a rename. Throws PageInputError for one that can never be anyone's. */
export async function claimHandle(userId: string, input: string): Promise<{ result: ClaimResult; handle: string }> {
	const s = await settings();
	if (!s.memberPages) throw new PageInputError("Member pages are off on this site.");
	const handle = normalizeHandle(input);
	const problem = handleProblem(handle, s.reservedHandles);
	if (problem) throw new PageInputError(HANDLE_PROBLEM_TEXT[problem]);
	const hasPage = Boolean(await currentHandle(userId)) || (await memberPageRow(userId)) !== null;
	await requireMayCreate(userId, hasPage);
	const { data, error } = await getServiceSupabase().rpc("claim_handle", { p_user: userId, p_handle: handle });
	if (error) throw dbError(error.message);
	return { result: data as ClaimResult, handle };
}

/**
 * Whether the member may make or change their page: the kind's create rule,
 * or, for a member who already has one and no longer holds a product, the
 * owner's choice for such pages (`lapsed: "edit"` lets them carry on).
 */
async function pageAccess(kind: KindSettings, userId: string, email: string | null, hasPage: boolean): Promise<{ ok: boolean; needs: string[] }> {
	const allowed = await mayCreate(kind, userId, email);
	if (allowed.ok || !hasPage || kind.permissions.lapsed !== "edit") return allowed;
	return { ok: true, needs: [] };
}

/** Throws PageInputError when the owner's settings keep this member from making or changing a page. */
async function requireMayCreate(userId: string, hasPage: boolean): Promise<void> {
	const { data } = await getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle();
	const allowed = await pageAccess(await kindSettings(MEMBER_KIND), userId, (data as { email?: string | null } | null)?.email ?? null, hasPage);
	if (!allowed.ok) {
		throw new PageInputError(
			allowed.needs.length ? `Making a page on this site needs ${allowed.needs.join(" or ")}.` : "This site does not let your account make a page.",
		);
	}
}

export const HANDLE_PROBLEM_TEXT: Record<"short" | "long" | "characters" | "reserved", string> = {
	short: "A page name has at least 3 characters.",
	long: "A page name has at most 30 characters.",
	characters: "Use lowercase letters, numbers and single hyphens, not at the start or end.",
	reserved: "That name is kept for the site. Choose another.",
};

/** Saves the member's page; `publish` true shows it at /u/<handle>, false keeps it a draft. Needs a handle to publish. */
export async function saveMyPage(userId: string, raw: unknown, publish: boolean): Promise<PageBlock[]> {
	const s = await settings();
	if (!s.memberPages) throw new PageInputError("Member pages are off on this site.");
	const kind = await kindSettings(MEMBER_KIND);
	const stored = await memberPageRow(userId);
	const before = stored ? sanitizeStored(stored.blocks) : startingBlocks(kind);
	const blocks = applyEditRules(kind, before, sanitizePageBlocks(MEMBER_KIND, raw));
	await checkAppRefs(userId, blocks, before);
	// A member who may no longer make pages can still take theirs down, unchanged.
	const unpublishOnly = stored !== null && !publish && JSON.stringify(blocks) === JSON.stringify(before);
	if (!unpublishOnly) await requireMayCreate(userId, stored !== null || Boolean(await currentHandle(userId)));
	if (publish) {
		const handle = await currentHandle(userId);
		if (!handle) throw new PageInputError("Choose your page name before you publish.");
		if (blocks.filter((b) => !b.hidden).length === 0) throw new PageInputError("Add at least one block before you publish.");
	}
	const { error } = await getServiceSupabase()
		.from("pages")
		.upsert(
			{
				kind: MEMBER_KIND.id,
				slug: userId,
				language: MEMBER_LANGUAGE,
				owner_user_id: userId,
				blocks,
				status: publish ? "published" : "draft",
				updated_by: userId,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "kind,slug,language" },
		);
	if (error) throw dbError(error.message);
	return blocks;
}

/** A member page's visitor blocks (lib/pages/entries.ts memberVisitorView), as a type only: entries.ts imports this module. */
export interface MemberVisitorView {
	entries: { id: string; block: { id: string; type: string; props: PageProps }; authorName: string; createdAt: string; mine?: boolean }[];
	allowed: string[];
	review: boolean;
	owner: boolean;
}

const NO_VISITORS: MemberVisitorView = { entries: [], allowed: [], review: false, owner: false };

export type PublicMemberPage =
	| {
			kind: "page";
			handle: string;
			name: string;
			blocks: PageBlock[];
			draft: boolean;
			/** What each app block (clips, exports, a template, a storyline) shows, by block id. */
			app: Record<string, AppBlockData>;
			/** Someone is signed in (an app template's button opens a copy rather than asking to sign in). */
			signedIn: boolean;
			/** Only its member sees it: the site hides pages of members who no longer hold a product (`lapsed: "hide"`). */
			paused: boolean;
			/** Blocks visitors added below it, and what a signed-in visitor may add (lib/pages/entries.ts). */
			visitors: MemberVisitorView;
	  }
	| { kind: "redirect"; to: string }
	| { kind: "unavailable" }
	| { kind: "missing" };

/**
 * What /u/<handle> shows. `viewerId` is whoever is signed in: the page's own
 * member also sees their draft, marked as one. An old handle redirects to the
 * member's current one; a hidden page, or every page while member pages are
 * off, is "This page isn't available". Never throws for a missing table.
 */
export async function publicMemberPage(input: string, viewerId: string | null): Promise<PublicMemberPage> {
	const handle = input.toLowerCase();
	if (!/^[a-z0-9-]{1,30}$/.test(handle)) return { kind: "missing" };
	try {
		const s = await settings();
		const db = getServiceSupabase();
		const { data, error } = await db.from("handles").select("*").eq("handle", handle).maybeSingle();
		if (error) throw new Error(error.message);
		const row = data as HandleRow | null;
		if (!row) return { kind: "missing" };
		// One address per page: /u/Maria-Lopez leads to /u/maria-lopez.
		if (input !== handle && row.status !== "old") return { kind: "redirect", to: handle };
		if (row.status === "old") return row.points_to ? { kind: "redirect", to: row.points_to } : { kind: "missing" };
		if (row.status === "hidden" || !s.memberPages) return { kind: "unavailable" };
		const page = await pageOfHandle(row);
		const own = row.user_id !== null && viewerId === row.user_id;
		if (!page || page.status === "hidden" || (page.status === "draft" && !own)) return { kind: "missing" };
		const kind = await kindSettings(MEMBER_KIND);
		if (!row.user_id) {
			// A guest's page: its own blocks (never app blocks) under the site's locked ones, named by its address.
			const blocks = composeBlocks(kind, sanitizeStored(page.blocks).filter((b) => !isAppBlock(b.type)));
			return { kind: "page", handle, name: handle, blocks, draft: false, app: {}, signedIn: viewerId !== null, paused: false, visitors: NO_VISITORS };
		}
		const { data: user } = await db.from("users").select("name, email").eq("id", row.user_id).maybeSingle();
		const who = (user as { name?: string | null; email?: string | null } | null) ?? {};
		let paused = false;
		if (kind.permissions.create === "products" && kind.permissions.lapsed === "hide") {
			paused = !(await mayCreate(kind, row.user_id, who.email ?? null)).ok;
			if (paused && !own) return { kind: "unavailable" };
		}
		const ownBlocks = sanitizeStored(page.blocks);
		const blocks = composeBlocks(kind, ownBlocks);
		const app = await loadAppData(row.user_id, ownBlocks, own).catch((e) => {
			console.warn("[pages] app blocks not loaded:", e instanceof Error ? e.message : e);
			return {};
		});
		const name = (who.name ?? "").trim() || handle;
		// Imported here: lib/pages/entries.ts reads this module's settings.
		const visitors = page.status === "published" ? ((await (await import("./entries")).memberVisitorView(handle, viewerId)) as MemberVisitorView) : NO_VISITORS;
		return { kind: "page", handle, name, blocks, draft: page.status === "draft", app, signedIn: viewerId !== null, paused, visitors };
	} catch (e) {
		console.warn("[pages] member page not read:", e instanceof Error ? e.message : e);
		return { kind: "missing" };
	}
}

/**
 * The member's shown blocks as visitors may see them, or null when their page
 * isn't visible: member pages off, no active name, a hidden page, a draft
 * (unless `allowDraft`: the member's own view), or paused by the owner's
 * choice for members whose product ended. For a page's file links and copies.
 */
export async function visibleMemberBlocks(ownerId: string, allowDraft: boolean): Promise<PageBlock[] | null> {
	const s = await settings();
	if (!s.memberPages) return null;
	const handle = await currentHandle(ownerId);
	if (!handle || handle.status !== "active") return null;
	const page = await memberPageRow(ownerId);
	if (!page || page.status === "hidden" || (page.status === "draft" && !allowDraft)) return null;
	const kind = await kindSettings(MEMBER_KIND);
	if (!allowDraft && kind.permissions.create === "products" && kind.permissions.lapsed === "hide") {
		const { data } = await getServiceSupabase().from("users").select("email").eq("id", ownerId).maybeSingle();
		if (!(await mayCreate(kind, ownerId, (data as { email?: string | null } | null)?.email ?? null)).ok) return null;
	}
	return sanitizeStored(page.blocks).filter((b) => !b.hidden);
}

/** Whose page an address is: the member holding `handle` as their active name, else null. */
export async function ownerOfHandle(handle: string): Promise<string | null> {
	const name = handle.toLowerCase();
	if (!/^[a-z0-9-]{1,30}$/.test(name)) return null;
	const { data } = await getServiceSupabase().from("handles").select("user_id").eq("handle", name).eq("status", "active").maybeSingle();
	return (data as { user_id?: string } | null)?.user_id ?? null;
}

/** Stored blocks read back through their kind's checks, dropping any that no longer pass rather than failing the page. */
export function sanitizeStored(raw: unknown, kind: PageKind = MEMBER_KIND): PageBlock[] {
	if (!Array.isArray(raw)) return [];
	const out: PageBlock[] = [];
	for (const block of raw) {
		try {
			out.push(...sanitizePageBlocks(kind, [block]));
		} catch {
			// A block a later rule refuses is left out.
		}
	}
	return out;
}

/** "Report this page": recorded for the site's owner. */
export async function reportMemberPage(input: string, reason: unknown, reporterId: string | null, origin: string | null = null): Promise<void> {
	const handle = input.toLowerCase();
	if (typeof reason !== "string" || !reason.trim()) throw new PageInputError("Say what is wrong with this page.");
	const text = reason.trim().slice(0, 1000);
	const db = getServiceSupabase();
	const { data, error } = await db.from("handles").select("user_id, page_id, status").eq("handle", handle).maybeSingle();
	if (error) throw dbError(error.message);
	const row = data as Pick<HandleRow, "user_id" | "page_id" | "status"> | null;
	if (!row || row.status === "old") throw new PageInputError("There is no page at that address.");
	const page = await pageOfHandle(row);
	const { error: insertError } = await db
		.from("page_reports")
		.insert({ handle, page_id: page?.id ?? null, reporter_user_id: reporterId, reason: text });
	if (insertError) throw dbError(insertError.message);
	await emailOwnersAboutReport(handle, text, origin);
}

/** A plan at /plan/<name> was reported. Plans are not listed in /admin, so the email is the report: throws when none could be sent. */
export async function reportPlan(input: string, reason: unknown, origin: string | null): Promise<void> {
	if (typeof reason !== "string" || !reason.trim()) throw new PageInputError("Say what is wrong with this page.");
	const parsed = parsePlanId(input);
	if (!parsed.ok || !(await promotionPageId(getServiceSupabase(), parsed.id))) throw new PageInputError("There is no page at that address.");
	const path = `/plan/${parsed.id}`;
	const page = `${origin ?? ""}${path}`;
	const text = `Someone reported ${page}:\n\n${reason.trim().slice(0, 1000)}\n\nOpen it signed in as this site's owner to change or empty it.\n`;
	const sent = await Promise.all(
		[...adminEmails()].map((to) =>
			sendEmail({ to, subject: `A plan was reported: ${path}`, text, html: `<p>${escapeHtml(text).replace(/\n/g, "<br>")}</p>`, idempotencyKey: `plan-report:${parsed.id}:${new Date().toISOString().slice(0, 10)}:${to}`, tags: { kind: "page-report" } }).catch(() => false),
		),
	);
	if (!sent.some(Boolean)) throw new Error("The report could not be sent.");
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Tells the site's owners (ADMIN_EMAILS) that a page was reported, at most
 * once a day for each page however many reports come (the transport drops a
 * repeated key). Sends nothing when the site sends no email; never throws.
 */
async function emailOwnersAboutReport(handle: string, reason: string, origin: string | null): Promise<void> {
	const day = new Date().toISOString().slice(0, 10);
	const page = `${origin ?? ""}/u/${handle}`;
	const admin = `${origin ?? ""}/admin?tab=pages`;
	// Without an address that is surely the site's (lib/site/app-origin.ts) the email names the pages and links none.
	const linked = (url: string, words: string) => (origin ? `<a href="${escapeHtml(url)}">${escapeHtml(words)}</a>` : escapeHtml(words));
	const quoted = reason.length > 300 ? `${reason.slice(0, 300)}…` : reason;
	for (const to of adminEmails()) {
		await sendEmail({
			to,
			subject: `A member page was reported: /u/${handle}`,
			text: `Someone reported ${page}:\n\n${quoted}\n\nDismiss the report or hide the page in Admin → Pages: ${admin}\n`,
			html: `<p>Someone reported ${linked(page, `/u/${handle}`)}:</p><blockquote>${escapeHtml(quoted).replace(/\n/g, "<br>")}</blockquote><p>Dismiss the report or hide the page in ${linked(admin, "Admin → Pages")}.</p>`,
			idempotencyKey: `page-report:${handle}:${day}:${to}`,
			tags: { kind: "page-report" },
		}).catch(() => false);
	}
}

export interface AdminMemberPage {
	handle: string;
	/** "" for a guest's page (stage 6). */
	userId: string;
	/** Made by a guest: no account behind it yet. */
	guest: boolean;
	name: string;
	email: string;
	status: "active" | "hidden";
	hiddenReason: string | null;
	published: boolean;
	updatedAt: string | null;
}

export interface AdminReport {
	id: string;
	handle: string;
	reason: string;
	createdAt: string;
	reporter: string;
}

/** /admin → Pages: every member's current handle and page, and the open reports. */
export async function adminMemberPages(): Promise<{ pages: AdminMemberPage[]; reports: AdminReport[] }> {
	const db = getServiceSupabase();
	const [{ data: handles, error: e1 }, { data: reports, error: e2 }] = await Promise.all([
		db.from("handles").select("handle, user_id, page_id, status, hidden_reason").in("status", ["active", "hidden"]).order("created_at", { ascending: false }).limit(500),
		db.from("page_reports").select("id, handle, reason, created_at, reporter_user_id").eq("status", "open").order("created_at", { ascending: false }).limit(200),
	]);
	if (e1 || e2) throw dbError((e1 ?? e2)?.message ?? "");
	const handleRows = (handles ?? []) as Pick<HandleRow, "handle" | "user_id" | "page_id" | "status" | "hidden_reason">[];
	const reportRows = (reports ?? []) as { id: string; handle: string; reason: string; created_at: string; reporter_user_id: string | null }[];
	const userIds = [...new Set([...handleRows.map((h) => h.user_id).filter((id): id is string => Boolean(id)), ...reportRows.map((r) => r.reporter_user_id).filter((id): id is string => Boolean(id))])];
	const [{ data: users }, { data: pages }] = await Promise.all([
		userIds.length ? db.from("users").select("id, name, email").in("id", userIds) : Promise.resolve({ data: [] }),
		handleRows.length
			? db
					.from("pages")
					.select("slug, status, updated_at")
					.eq("kind", MEMBER_KIND.id)
					.in("slug", handleRows.map((h) => h.user_id ?? `guest-${h.page_id}`))
			: Promise.resolve({ data: [] }),
	]);
	const byId = new Map(((users ?? []) as { id: string; name: string | null; email: string | null }[]).map((u) => [u.id, u]));
	const pageBy = new Map(((pages ?? []) as { slug: string; status: string; updated_at: string }[]).map((p) => [p.slug, p]));
	return {
		pages: handleRows.map((h) => {
			const slug = h.user_id ?? `guest-${h.page_id}`;
			const user = h.user_id ? byId.get(h.user_id) : undefined;
			return {
				handle: h.handle,
				userId: h.user_id ?? "",
				guest: h.user_id === null,
				name: h.user_id ? (user?.name ?? "") : "A guest",
				email: user?.email ?? "",
				status: h.status === "hidden" ? "hidden" : "active",
				hiddenReason: h.hidden_reason,
				published: pageBy.get(slug)?.status === "published",
				updatedAt: pageBy.get(slug)?.updated_at ?? null,
			};
		}),
		reports: reportRows.map((r) => ({
			id: r.id,
			handle: r.handle,
			reason: r.reason,
			createdAt: r.created_at,
			reporter: (r.reporter_user_id && (byId.get(r.reporter_user_id)?.email || byId.get(r.reporter_user_id)?.name)) || "A visitor",
		})),
	};
}

/** Hides a member's page ("This page isn't available"); the member sees `reason`. Its open reports are closed as acted on. */
export async function hideMemberPage(handle: string, reason: unknown): Promise<boolean> {
	const why = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
	if (!why) throw new PageInputError("Say why, so the member knows.");
	const db = getServiceSupabase();
	const { data, error } = await db.from("handles").update({ status: "hidden", hidden_reason: why }).eq("handle", handle).eq("status", "active").select("handle");
	if (error) throw dbError(error.message);
	if ((data ?? []).length === 0) return false;
	await db.from("page_reports").update({ status: "hidden", closed_at: new Date().toISOString() }).eq("handle", handle).eq("status", "open");
	return true;
}

/** Shows a hidden page again. */
export async function unhideMemberPage(handle: string): Promise<boolean> {
	const { data, error } = await getServiceSupabase()
		.from("handles")
		.update({ status: "active", hidden_reason: null })
		.eq("handle", handle)
		.eq("status", "hidden")
		.select("handle");
	if (error) throw dbError(error.message);
	return (data ?? []).length > 0;
}

/**
 * Gives a member's page names up: the current one and every old one are
 * deleted, so anyone may take them at once and the member picks a new name
 * with no 30-day wait. Their page stays, as it was, until they have a name
 * again. For support: a name chosen by mistake, a test, or one that must go.
 */
export async function releaseMemberHandle(handle: string): Promise<boolean> {
	const db = getServiceSupabase();
	const { data, error } = await db.from("handles").select("user_id, page_id").eq("handle", handle).in("status", ["active", "hidden"]).maybeSingle();
	if (error) throw dbError(error.message);
	const row = data as { user_id: string | null; page_id: string | null } | null;
	if (!row || (!row.user_id && !row.page_id)) return false;
	// A guest's page keeps its page and loses only its name, like a member's.
	const gone = row.user_id ? await db.from("handles").delete().eq("user_id", row.user_id) : await db.from("handles").delete().eq("handle", handle);
	if (gone.error) throw dbError(gone.error.message);
	await db.from("page_reports").update({ status: "dismissed", closed_at: new Date().toISOString() }).eq("handle", handle).eq("status", "open");
	return true;
}

/** Deletes a guest's page named `handle`, and its name (the site owner's Delete). Member pages are never deleted here. */
export async function deleteGuestPageByHandle(handle: string): Promise<boolean> {
	const db = getServiceSupabase();
	const { data, error } = await db.from("handles").select("page_id").eq("handle", handle).maybeSingle();
	if (error) throw dbError(error.message);
	const pageId = (data as { page_id: string | null } | null)?.page_id;
	if (!pageId) return false;
	const gone = await db.from("pages").delete().eq("id", pageId).is("owner_user_id", null).not("guest_key_hash", "is", null).select("id");
	if (gone.error) throw dbError(gone.error.message);
	if ((gone.data ?? []).length === 0) return false;
	await db.from("page_reports").update({ status: "dismissed", closed_at: new Date().toISOString() }).eq("handle", handle).eq("status", "open");
	return true;
}

/** Closes a report without acting on the page. */
export async function dismissReport(id: string): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const { data, error } = await getServiceSupabase()
		.from("page_reports")
		.update({ status: "dismissed", closed_at: new Date().toISOString() })
		.eq("id", id)
		.eq("status", "open")
		.select("id");
	if (error) throw dbError(error.message);
	return (data ?? []).length > 0;
}
