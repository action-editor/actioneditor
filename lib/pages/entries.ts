/**
 * Blocks visitors add to a page (table `page_entries`),
 * and what a page with sections is
 * drawn with. Server only.
 *
 * Promotion plans are the first: anyone with a plan's link may add a block of
 * a type the site's owner allows (none by default, decision D5), and, as
 * everything else on a plan, anyone with the link may take one away (D1).
 * Where the owner asks for it (`visitors.review`), a new block waits
 * (status 'pending') until they approve it in /admin → Pages; a plan's own
 * switches can turn visitors' blocks, comments or posts off on that plan.
 *
 * Since stage 7 a plan's platforms, posts and comments live in
 * page_entries too (lib/pages/plan-store.ts): visitor blocks are the rows of
 * entry_type 'block'.
 *
 * Member pages (/u/<handle>) take them too: only signed-in visitors, only the
 * types the site's owner allows for member pages, and only on a published
 * page whose member switched it on (Settings → My page). Such a block is
 * keyed by the page's id, so it stays when the member renames their page; the
 * member, or whoever added it, takes it away.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import { blockType } from "./blocks";
import { kindSettings } from "./kind-store";
import { MEMBER_KIND, PROMOTION_KIND, type PageKind, UGC_KIND } from "./kinds";
import { planAccess } from "./plan-access";
import { getPromotionPlan } from "./plan-store";
import { type PageEntryView, type PlanVisitorSwitches, planVisitorRules, type SectionPageView, sectionLayoutOf, defaultSectionLayout, type VisitorRules } from "./sections";
import { PageInputError } from "./types";

/** At most this many visitor blocks on one page. */
export const MAX_ENTRIES_PER_PAGE = 50;

const ENTRY_KINDS: Record<string, PageKind> = { promotion: PROMOTION_KIND, member: MEMBER_KIND };

/** The page a visitor's block goes on, and what may go there. */
interface EntryTarget {
	kind: PageKind;
	pageId: string;
	/** page_entries.page_key: a plan's name; a member page's id. */
	key: string;
	rules: VisitorRules;
	/** A member page's member, who may take any visitor block away. */
	ownerId: string | null;
	signInNeeded: boolean;
}

/** A member page's own visitor switch, kept in pages.data (Settings → My page). */
export function memberVisitorsOn(data: unknown): boolean {
	const d = (data && typeof data === "object" && !Array.isArray(data) ? data : {}) as { visitors?: { blocks?: unknown } };
	return d.visitors?.blocks === true;
}

/** A published member page, by its address: its id, its member and their visitor switch. Null for anything else. */
async function memberTarget(handle: string): Promise<EntryTarget | null> {
	const name = handle.toLowerCase();
	if (!/^[a-z0-9-]{1,30}$/.test(name)) return null;
	const db = getServiceSupabase();
	const { data: h } = await db.from("handles").select("user_id, status").eq("handle", name).maybeSingle();
	const row = h as { user_id: string | null; status: string } | null;
	if (!row?.user_id || row.status !== "active") return null;
	const { settings } = await import("./member");
	if (!(await settings()).memberPages) return null;
	const { data: p } = await db
		.from("pages")
		.select("id, status, data")
		.eq("kind", MEMBER_KIND.id)
		.eq("slug", row.user_id)
		.eq("language", "all")
		.maybeSingle();
	const page = p as { id: string; status: string; data: unknown } | null;
	if (!page || page.status !== "published") return null;
	const site = (await kindSettings(MEMBER_KIND)).permissions.visitors;
	return {
		kind: MEMBER_KIND,
		pageId: page.id,
		key: page.id,
		rules: { comments: false, contentRows: false, blocks: memberVisitorsOn(page.data) ? site.blocks : [], review: site.review === true },
		ownerId: row.user_id,
		signInNeeded: true,
	};
}

/** `pass`: that a plan's password was given (plan-passes.ts). */
async function entryTarget(kindId: string, key: string, viewer: string | null, pass?: string): Promise<EntryTarget | null> {
	if (kindId === MEMBER_KIND.id) return memberTarget(key);
	if (kindId !== PROMOTION_KIND.id) return null;
	const db = getServiceSupabase();
	const access = await planAccess(db, key, viewer, pass);
	if (!access?.edit) return null;
	const rules = planVisitorRules((await kindSettings(PROMOTION_KIND)).permissions.visitors, access.plan.visitors);
	return { kind: PROMOTION_KIND, pageId: access.page.id, key, rules, ownerId: null, signInNeeded: false };
}

let warned = false;

/** The visitor blocks shown on one page (approved ones), oldest first; none when the table is missing. */
export async function listEntries(kind: string, key: string, viewerId: string | null = null): Promise<PageEntryView[]> {
	try {
		const { data, error } = await getServiceSupabase()
			.from("page_entries")
			.select("id, block, author_name, author_user_id, created_at")
			.eq("page_kind", kind)
			.eq("page_key", key)
			.eq("entry_type", "block")
			.eq("status", "shown")
			.order("created_at")
			.limit(MAX_ENTRIES_PER_PAGE);
		if (error) throw new Error(error.message);
		return ((data ?? []) as { id: string; block: PageEntryView["block"]; author_name: string; author_user_id: string | null; created_at: string }[])
			.filter((r) => r.block && typeof r.block.type === "string" && blockType(r.block.type))
			.map((r) => ({
				id: r.id,
				block: { ...r.block, id: `entry-${r.id.slice(0, 8)}` },
				authorName: r.author_name,
				createdAt: r.created_at,
				...(viewerId && r.author_user_id === viewerId ? { mine: true } : {}),
			}));
	} catch (e) {
		if (!warned) console.warn("[pages] visitor blocks not read:", e instanceof Error ? e.message : e);
		warned = true;
		return [];
	}
}

/**
 * Adds a visitor's block to a page, checked: a kind that takes them, a page
 * that exists, a type the owner and the page allow, its props through the
 * block's own checks, room left. Throws PageInputError. `pending`: it waits
 * for the owner's approval before it shows.
 */
export async function addEntry(
	kindId: string,
	key: string,
	raw: unknown,
	author: { userId: string | null; name: string; pass?: string },
): Promise<PageEntryView & { pending: boolean }> {
	if (!ENTRY_KINDS[kindId]) throw new PageInputError("Visitors can't add blocks to this kind of page.");
	const db = getServiceSupabase();
	const target = await entryTarget(kindId, key, author.userId, author.pass);
	if (!target) throw new PageInputError(kindId === MEMBER_KIND.id ? "This page isn't available." : "This page doesn't exist.");
	if (target.signInNeeded && !author.userId) throw new PageInputError("Sign in to add a block to this page.");
	const rules = target.rules;
	const given = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
	const type = typeof given.type === "string" ? given.type : "";
	const definition = blockType(type);
	if (!definition || !rules.blocks.includes(type)) throw new PageInputError("This site does not let visitors add that kind of block.");
	const props = definition.sanitize(given.props && typeof given.props === "object" && !Array.isArray(given.props) ? (given.props as Record<string, unknown>) : {});
	if (JSON.stringify(props).length > 20_000) throw new PageInputError("This block is too large.");
	const { kind, pageId } = target;
	const { count, error: countError } = await db
		.from("page_entries")
		.select("id", { count: "exact", head: true })
		.eq("page_id", pageId)
		.eq("entry_type", "block");
	if (countError) throw new Error(tableMessage(countError.message));
	if ((count ?? 0) >= MAX_ENTRIES_PER_PAGE) throw new PageInputError(`A page holds at most ${MAX_ENTRIES_PER_PAGE} blocks from visitors.`);
	const { data, error } = await db
		.from("page_entries")
		.insert({
			page_kind: kind.id,
			page_key: target.key,
			page_id: pageId,
			entry_type: "block",
			status: rules.review ? "pending" : "shown",
			block: { type, props },
			author_user_id: author.userId,
			author_name: author.name.slice(0, 80),
		})
		.select("id, block, author_name, created_at, status")
		.single();
	if (error || !data) throw new Error(tableMessage(error?.message ?? "Not saved."));
	const row = data as { id: string; block: PageEntryView["block"]; author_name: string; created_at: string; status: string };
	return { id: row.id, block: { ...row.block, id: `entry-${row.id.slice(0, 8)}` }, authorName: row.author_name, createdAt: row.created_at, pending: row.status === "pending" };
}

/** A visitor's block waiting for the owner's approval, for /admin → Pages. */
export interface PendingEntry {
	id: string;
	kind: string;
	page: string;
	block: PageEntryView["block"];
	authorName: string;
	createdAt: string;
	/** Where the page is, for the owner to look: /plan/<name> or /u/<handle> (null: a member page without a name now). */
	href: string | null;
}

/** Every visitor block waiting for approval, oldest first. */
export async function pendingEntries(): Promise<PendingEntry[]> {
	const { data, error } = await getServiceSupabase()
		.from("page_entries")
		.select("id, page_kind, page_key, block, author_name, created_at")
		.eq("entry_type", "block")
		.eq("status", "pending")
		.order("created_at")
		.limit(200);
	if (error) throw new Error(tableMessage(error.message));
	const rows = (data ?? []) as { id: string; page_kind: string; page_key: string; block: PageEntryView["block"]; author_name: string; created_at: string }[];
	// A member page's entries name it by id: find its member's current address.
	const memberIds = [...new Set(rows.filter((r) => r.page_kind === MEMBER_KIND.id).map((r) => r.page_key))];
	const handleOf = new Map<string, string>();
	if (memberIds.length) {
		const { data: pages } = await getServiceSupabase().from("pages").select("id, slug").in("id", memberIds);
		const owners = ((pages ?? []) as { id: string; slug: string }[]).filter((p) => /^[0-9a-f-]{36}$/i.test(p.slug));
		if (owners.length) {
			const { data: handles } = await getServiceSupabase()
				.from("handles")
				.select("handle, user_id")
				.eq("status", "active")
				.in("user_id", owners.map((o) => o.slug));
			const byUser = new Map(((handles ?? []) as { handle: string; user_id: string }[]).map((h) => [h.user_id, h.handle]));
			for (const o of owners) {
				const handle = byUser.get(o.slug);
				if (handle) handleOf.set(o.id, handle);
			}
		}
	}
	return rows.map((r) => ({
		id: r.id,
		kind: r.page_kind,
		page: r.page_key,
		block: r.block,
		authorName: r.author_name,
		createdAt: r.created_at,
		href: r.page_kind === MEMBER_KIND.id ? (handleOf.has(r.page_key) ? `/u/${handleOf.get(r.page_key)}` : null) : `/plan/${r.page_key}`,
	}));
}

/** The owner's answer to a waiting block: approve shows it, reject deletes it. False when there was none waiting. */
export async function reviewEntry(id: string, approve: boolean): Promise<boolean> {
	if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
	const db = getServiceSupabase();
	const q = approve
		? db.from("page_entries").update({ status: "shown", updated_at: new Date().toISOString() })
		: db.from("page_entries").delete();
	const { data, error } = await q.eq("id", id).eq("entry_type", "block").eq("status", "pending").select("id");
	if (error) throw new Error(tableMessage(error.message));
	return (data ?? []).length > 0;
}

/**
 * Takes a visitor block off its page. Returns false when there was none (or,
 * on a member page, when `callerId` is neither its member nor who added it).
 */
export async function removeEntry(kindId: string, key: string, id: string, callerId: string | null = null, pass?: string): Promise<boolean> {
	if (!ENTRY_KINDS[kindId] || !/^[0-9a-f-]{36}$/i.test(id)) return false;
	let pageKey = key;
	let author: string | null = null;
	if (kindId === MEMBER_KIND.id) {
		const target = await memberTarget(key);
		if (!target || !callerId) return false;
		pageKey = target.key;
		if (callerId !== target.ownerId) author = callerId;
	} else if (!(await entryTarget(kindId, key, callerId, pass))) return false;
	let q = getServiceSupabase()
		.from("page_entries")
		.delete()
		.eq("id", id)
		.eq("page_kind", kindId)
		.eq("page_key", pageKey)
		.eq("entry_type", "block");
	if (author) q = q.eq("author_user_id", author);
	const { data, error } = await q.select("id");
	if (error) throw new Error(tableMessage(error.message));
	return (data ?? []).length > 0;
}

function tableMessage(message: string): string {
	return /page_entries/.test(message) && /does not exist|schema cache|relation/i.test(message)
		? "This site's database is not ready for visitors' blocks yet. Its owner runs Update database in /admin → Database."
		: message;
}

/** What a promotion plan is drawn with: the owner's order of its sections, what visitors may add, and their blocks. Never throws. */
export async function promotionPageView(planId: string): Promise<SectionPageView> {
	try {
		const settings = await kindSettings(PROMOTION_KIND);
		const site = settings.permissions.visitors;
		const plan = await getPromotionPlan(getServiceSupabase(), planId).catch(() => null);
		const planVisitors: PlanVisitorSwitches = plan?.visitors ?? {};
		return {
			layout: sectionLayoutOf(PROMOTION_KIND.sections ?? [], settings.layout),
			visitors: planVisitorRules(site, planVisitors),
			siteVisitors: site,
			planVisitors,
			// Blocks added while a type was allowed stay shown after it is switched off.
			entries: await listEntries(PROMOTION_KIND.id, planId),
		};
	} catch {
		return { layout: defaultSectionLayout(PROMOTION_KIND.sections ?? []), visitors: { comments: true, contentRows: true, blocks: [] }, entries: [] };
	}
}

/** What a member page's visitors see of its visitor blocks: the shown ones, what they may add, and whether they may take blocks away. */
export interface MemberVisitorView {
	entries: PageEntryView[];
	/** Types a signed-in visitor may add now (empty: the box is not offered). */
	allowed: string[];
	review: boolean;
	/** The viewer is the page's member: they may take any block away. */
	owner: boolean;
}

/** Never throws: a page without visitor blocks shows none. */
export async function memberVisitorView(handle: string, viewerId: string | null): Promise<MemberVisitorView> {
	try {
		const target = await memberTarget(handle);
		if (!target) return { entries: [], allowed: [], review: false, owner: false };
		return {
			entries: await listEntries(MEMBER_KIND.id, target.key, viewerId),
			allowed: target.rules.blocks,
			review: target.rules.review === true,
			owner: viewerId !== null && viewerId === target.ownerId,
		};
	} catch {
		return { entries: [], allowed: [], review: false, owner: false };
	}
}

/** What a UGC plan is drawn with: the owner's order of its sections. Never throws. */
export async function ugcPageView(): Promise<SectionPageView> {
	try {
		const settings = await kindSettings(UGC_KIND);
		return { layout: sectionLayoutOf(UGC_KIND.sections ?? [], settings.layout), visitors: null, entries: [] };
	} catch {
		return { layout: defaultSectionLayout(UGC_KIND.sections ?? []), visitors: null, entries: [] };
	}
}

/** What visitors may add to one promotion plan: the owner's rules narrowed by the plan's own switches (the plan API's checks). */
export async function promotionVisitorRules(plan?: PlanVisitorSwitches | null) {
	return planVisitorRules((await kindSettings(PROMOTION_KIND)).permissions.visitors, plan);
}
