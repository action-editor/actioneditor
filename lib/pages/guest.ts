/**
 * Guest pages. Server only.
 *
 * Where the site's owner lets anyone make a member page (`create: "anyone"`
 * in /admin → Pages → Page kinds, with member pages on), someone with no
 * account can make one from Settings → My page in the guest editor. It is a
 * `pages` row of kind 'member' with no owner (slug `guest-<uuid>`); whoever
 * holds its edit key may change it, and only a hash of the key is kept. The
 * key lives in an http-only cookie on this browser and in the page's edit
 * link, which the guest keeps to edit from elsewhere. Its name is a `handles`
 * row that names the page (page_id) instead of a member, so /u/<name>,
 * reports and hiding work as for a member's page.
 *
 * Guests never send media to our server: a guest page takes the member
 * kind's general blocks, never app blocks (clips, exports, templates,
 * storylines), until it has an account behind it.
 *
 * Signing up or in with the key on this browser moves the page and its name
 * to the account (adoptGuestPage), unless the account already has a page.
 *
 * One browser may keep up to GUEST_KEYS_PER_BROWSER guest pages: the cookie
 * holds their keys, the one being edited first (readGuestKeys). A guest may
 * delete their page. A draft nobody changed for 30 days is deleted the next
 * time a guest makes a page (sweepAbandonedGuestDrafts).
 */

import { NO_COUNTS } from "./counts";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isAppBlock } from "./blocks";
import { handleProblem, normalizeHandle } from "./handles";
import { applyEditRules, editRulesFor, type KindSettings, lockedBlocks, startingBlocks } from "./kind-settings";
import { kindSettings } from "./kind-store";
import { MEMBER_KIND, sanitizePageBlocks } from "./kinds";
import { currentHandle, dbError, HANDLE_PROBLEM_TEXT, MEMBER_LANGUAGE, type MyPage, memberPageRow, sanitizeStored, settings } from "./member";
import { type PageBlock, PageInputError } from "./types";

/** The cookie holding this browser's guest page key. Scoped to the pages API. */
export const GUEST_PAGE_COOKIE = "ae_guest_page";
export const GUEST_PAGE_COOKIE_PATH = "/api/pages";
/** Pages one visitor (one address) may make a day. */
export const GUEST_PAGES_PER_DAY = 3;
/** Guest pages the whole site takes a day, whatever the addresses: a flood stops here. */
export const GUEST_PAGES_PER_DAY_SITE = 300;
/** Guest pages one browser keeps the keys of. */
export const GUEST_KEYS_PER_BROWSER = 5;
/** A guest draft nobody changed for this long is deleted. */
export const GUEST_DRAFT_DAYS = 30;

/**
 * The keys this browser holds: `current` is the page being edited (null while
 * making a new one), `others` the rest, most recent first. In the cookie they
 * are joined with "." (never in a key), the current one first; a cookie that
 * starts with "." is making a new page.
 */
export interface GuestKeys {
	current: string | null;
	others: string[];
}

export function readGuestKeys(raw: string | null | undefined): GuestKeys {
	if (!raw) return { current: null, others: [] };
	const parts = raw.split(".");
	const current = isGuestKey(parts[0]) ? parts[0] : null;
	const others = [...new Set(parts.slice(1).filter(isGuestKey))].filter((k) => k !== current).slice(0, GUEST_KEYS_PER_BROWSER - 1);
	return { current, others };
}

/** The cookie value for `keys`; "" when there are none. */
export function writeGuestKeys(keys: GuestKeys): string {
	const others = keys.others.filter((k) => k !== keys.current);
	if (!keys.current && others.length === 0) return "";
	const room = GUEST_KEYS_PER_BROWSER - (keys.current ? 1 : 0);
	return [keys.current ?? "", ...others.slice(0, room)].join(".");
}

/** `key` becomes the page being edited; the one that was moves to the others. */
export function withCurrent(keys: GuestKeys, key: string | null): GuestKeys {
	const others = [keys.current, ...keys.others].filter((k): k is string => k !== null && k !== key);
	return { current: key, others: others.slice(0, GUEST_KEYS_PER_BROWSER - (key ? 1 : 0)) };
}

/** A new edit key: 32 random bytes, url-safe. */
export function newGuestKey(): string {
	return randomBytes(32).toString("base64url");
}

/** The shape of a key we made; anything else is not looked up. */
export function isGuestKey(key: unknown): key is string {
	return typeof key === "string" && /^[A-Za-z0-9_-]{43}$/.test(key);
}

/** What is stored for a key. */
export function guestKeyHash(key: string): string {
	return createHash("sha256").update(`ae-guest-page:${key}`).digest("hex");
}

/** A visitor's address, keyed so the stored value can't be turned back into it. */
export function guestOrigin(ip: string): string {
	return createHmac("sha256", process.env.GHL_SHARED_SECRET || "ae-guest-origin").update(`guest-page:${ip}`).digest("hex").slice(0, 40);
}

/** The guest's own blocks may be any of the kind's addable ones but app blocks. */
export function guestRules(settings: KindSettings, before: PageBlock[]) {
	const rules = editRulesFor(settings, before);
	return { ...rules, add: rules.add.filter((t) => !isAppBlock(t)) };
}

/** Refuses app blocks on a guest page: they show the owner's own files, which a guest keeps on their computer. */
export function refuseAppBlocks(blocks: PageBlock[]): void {
	if (blocks.some((b) => isAppBlock(b.type))) {
		throw new PageInputError("Clips, finished videos, templates and storylines need an account. Sign up, then add them.");
	}
}

interface GuestRow {
	id: string;
	blocks: unknown;
	status: "draft" | "published" | "hidden";
	updated_at: string;
}

async function guestPageByKey(key: string | null): Promise<GuestRow | null> {
	if (!isGuestKey(key)) return null;
	const { data, error } = await getServiceSupabase()
		.from("pages")
		.select("id, blocks, status, updated_at")
		.eq("kind", MEMBER_KIND.id)
		.eq("guest_key_hash", guestKeyHash(key))
		.is("owner_user_id", null)
		.maybeSingle();
	if (error) throw dbError(error.message);
	return (data as GuestRow | null) ?? null;
}

interface GuestHandleRow {
	handle: string;
	status: "active" | "old" | "hidden";
	hidden_reason: string | null;
}

async function guestHandle(pageId: string): Promise<GuestHandleRow | null> {
	const { data, error } = await getServiceSupabase().from("handles").select("handle, status, hidden_reason").eq("page_id", pageId).maybeSingle();
	if (error) throw dbError(error.message);
	return (data as GuestHandleRow | null) ?? null;
}

/** Whether guests may make (and change) member pages on this site now. */
export async function guestPagesAllowed(): Promise<{ on: boolean; allowed: boolean; kind: KindSettings }> {
	const s = await settings();
	const kind = await kindSettings(MEMBER_KIND);
	return { on: s.memberPages, allowed: s.memberPages && kind.permissions.create === "anyone", kind };
}

/** Another guest page this browser keeps, to switch to. `slot` is its place in GuestKeys.others. */
export interface GuestOtherPage {
	slot: number;
	handle: string | null;
	published: boolean;
}

export interface GuestMyPage extends MyPage {
	guest: true;
	/** This browser holds the key of a page that exists. */
	hasPage: boolean;
	/** The key, for the edit link; null before the page exists. */
	editKey: string | null;
	/** The browser's other guest pages. */
	others: GuestOtherPage[];
	/** Whether "Make another page" is offered. */
	canMakeAnother: boolean;
}

/** The pages the others' keys still open, in their order. */
async function otherGuestPages(keys: string[]): Promise<{ key: string; handle: string | null; published: boolean }[]> {
	if (keys.length === 0) return [];
	const db = getServiceSupabase();
	const hashes = keys.map(guestKeyHash);
	const { data, error } = await db
		.from("pages")
		.select("id, guest_key_hash, status")
		.eq("kind", MEMBER_KIND.id)
		.in("guest_key_hash", hashes)
		.is("owner_user_id", null);
	if (error) throw dbError(error.message);
	const rows = (data ?? []) as { id: string; guest_key_hash: string; status: string }[];
	const names = rows.length ? await db.from("handles").select("page_id, handle").in("page_id", rows.map((r) => r.id)) : { data: [], error: null };
	if (names.error) throw dbError(names.error.message);
	const nameOf = new Map(((names.data ?? []) as { page_id: string; handle: string }[]).map((n) => [n.page_id, n.handle]));
	const out: { key: string; handle: string | null; published: boolean }[] = [];
	keys.forEach((key, i) => {
		const row = rows.find((r) => r.guest_key_hash === hashes[i]);
		if (row) out.push({ key, handle: nameOf.get(row.id) ?? null, published: row.status === "published" });
	});
	return out;
}

/**
 * Settings → My page for a guest: their page (from the key being edited), or
 * a blank one to start. `keep` is the keys that still open a page, for the
 * cookie (a deleted page's key is dropped).
 */
export async function myGuestPage(keys: GuestKeys): Promise<{ page: GuestMyPage; keep: GuestKeys }> {
	const s = await settings();
	const { allowed, kind } = await guestPagesAllowed();
	const key = keys.current;
	const page = await guestPageByKey(key);
	const handle = page ? await guestHandle(page.id) : null;
	const others = await otherGuestPages(keys.others);
	const keep: GuestKeys = { current: page ? key : null, others: others.map((o) => o.key) };
	const before = page ? sanitizeStored(page.blocks) : startingBlocks(kind).filter((b) => !isAppBlock(b.type));
	const { above, below } = lockedBlocks(kind);
	const out: GuestMyPage = {
		on: s.memberPages,
		guest: true,
		// Guest pages take no visitor blocks.
		visitorTypes: [],
		visitorsOn: false,
		counts: NO_COUNTS,
		hasPage: page !== null,
		editKey: page ? key : null,
		others: others.map((o, slot) => ({ slot, handle: o.handle, published: o.published })),
		canMakeAnother: allowed && page !== null && others.length + 1 < GUEST_KEYS_PER_BROWSER,
		handle: handle?.handle ?? null,
		hidden: handle?.status === "hidden",
		hiddenReason: handle?.status === "hidden" ? handle.hidden_reason : null,
		renameFrom: null,
		suggested: "",
		blocks: before,
		published: page?.status === "published",
		updatedAt: page?.updated_at ?? null,
		reserved: s.reservedHandles,
		rules: guestRules(kind, before),
		above,
		below,
		canEdit: allowed,
		needs: [],
		lapsed: null,
	};
	return { page: out, keep };
}

/**
 * Deletes guest drafts nobody changed for GUEST_DRAFT_DAYS (their names go
 * with them). Run when a guest makes a page, so the sweep needs no schedule.
 * Published and hidden pages stay.
 */
export async function sweepAbandonedGuestDrafts(now = Date.now()): Promise<void> {
	const { error } = await getServiceSupabase()
		.from("pages")
		.delete()
		.eq("kind", MEMBER_KIND.id)
		.is("owner_user_id", null)
		.not("guest_key_hash", "is", null)
		.eq("status", "draft")
		.lt("updated_at", new Date(now - GUEST_DRAFT_DAYS * 86_400_000).toISOString());
	if (error) console.warn("[pages] abandoned guest drafts not swept:", error.message);
}

/** Deletes the guest page `key` opens, and its name. */
export async function deleteGuestPage(key: string | null): Promise<boolean> {
	const page = await guestPageByKey(key);
	if (!page || !key) return false;
	const { data, error } = await getServiceSupabase()
		.from("pages")
		.delete()
		.eq("id", page.id)
		.eq("guest_key_hash", guestKeyHash(key))
		.is("owner_user_id", null)
		.select("id");
	if (error) throw dbError(error.message);
	return (data ?? []).length > 0;
}

/**
 * The page for `key`, made now when there is none (the guest's first name
 * claim or save). Returns the page and the key to keep, a new one when made.
 * Throws PageInputError when guests may not make pages here, or this
 * visitor or the site has made as many today as allowed.
 */
async function pageForWrite(key: string | null, ip: string | null): Promise<{ page: GuestRow; key: string; created: boolean }> {
	const { allowed, kind } = await guestPagesAllowed();
	if (!allowed) throw new PageInputError("This site doesn't let guests make pages. Sign up to make yours.");
	const existing = await guestPageByKey(key);
	if (existing && key) return { page: existing, key, created: false };
	const db = getServiceSupabase();
	const since = new Date(Date.now() - 86_400_000).toISOString();
	const origin = guestOrigin(ip ?? "unknown");
	const [mine, all] = await Promise.all([
		db.from("pages").select("id", { count: "exact", head: true }).eq("guest_origin", origin).gte("created_at", since),
		db.from("pages").select("id", { count: "exact", head: true }).not("guest_origin", "is", null).gte("created_at", since),
	]);
	if (mine.error || all.error) throw dbError((mine.error ?? all.error)?.message ?? "");
	if ((mine.count ?? 0) >= GUEST_PAGES_PER_DAY) {
		throw new PageInputError(`You've made ${GUEST_PAGES_PER_DAY} pages from here today. Sign up to keep making them, or try again tomorrow.`);
	}
	if ((all.count ?? 0) >= GUEST_PAGES_PER_DAY_SITE) throw new PageInputError("Guests have made as many pages as this site takes today. Sign up, or try again tomorrow.");
	await sweepAbandonedGuestDrafts();
	const fresh = newGuestKey();
	const id = randomUUID();
	const blocks = startingBlocks(kind).filter((b) => !isAppBlock(b.type));
	const { data, error } = await db
		.from("pages")
		.insert({
			id,
			kind: MEMBER_KIND.id,
			slug: `guest-${id}`,
			language: MEMBER_LANGUAGE,
			owner_user_id: null,
			guest_key_hash: guestKeyHash(fresh),
			guest_origin: origin,
			blocks,
			status: "draft",
		})
		.select("id, blocks, status, updated_at")
		.single();
	if (error) throw dbError(error.message);
	return { page: data as GuestRow, key: fresh, created: true };
}

export type GuestHandleCheck = { ok: true; handle: string } | { ok: false; handle: string; reason: "short" | "long" | "characters" | "reserved" | "taken" };

/** Whether `input` could be this guest page's name. */
export async function checkGuestHandle(key: string | null, input: string): Promise<GuestHandleCheck> {
	const handle = normalizeHandle(input);
	const problem = handleProblem(handle, (await settings()).reservedHandles);
	if (problem) return { ok: false, handle, reason: problem };
	const db = getServiceSupabase();
	const { data, error } = await db.from("handles").select("page_id, status, retired_at").eq("handle", handle).maybeSingle();
	if (error) throw dbError(error.message);
	const row = data as { page_id: string | null; status: string; retired_at: string | null } | null;
	if (!row) return { ok: true, handle };
	const page = await guestPageByKey(key);
	if (page && row.page_id === page.id) return { ok: true, handle };
	if (row.status === "old" && row.retired_at && Date.parse(row.retired_at) < Date.now() - 183 * 86_400_000) return { ok: true, handle };
	const stale = await db.rpc("stale_guest_handle", { p_handle: handle });
	if (stale.data === true) return { ok: true, handle };
	return { ok: false, handle, reason: "taken" };
}

/** Claims a name for the guest's page, making the page first when there is none. */
export async function claimGuestHandle(
	key: string | null,
	input: string,
	ip: string | null,
): Promise<{ result: "ok" | "same" | "taken" | "hidden"; handle: string; key: string }> {
	const s = await settings();
	const handle = normalizeHandle(input);
	const problem = handleProblem(handle, s.reservedHandles);
	if (problem) throw new PageInputError(HANDLE_PROBLEM_TEXT[problem]);
	// Before making a page: a name someone holds would leave an empty page behind.
	const free = await checkGuestHandle(key, handle);
	if (!free.ok) return { result: "taken", handle, key: key ?? "" };
	const { page, key: kept } = await pageForWrite(key, ip);
	const { data, error } = await getServiceSupabase().rpc("claim_guest_handle", { p_page: page.id, p_handle: handle });
	if (error) throw dbError(error.message);
	return { result: data as "ok" | "same" | "taken" | "hidden", handle, key: kept };
}

/** Saves the guest's page; `publish` shows it at /u/<name> (needs a name). Returns the blocks and the key to keep. */
export async function saveGuestPage(key: string | null, raw: unknown, publish: boolean, ip: string | null): Promise<{ blocks: PageBlock[]; key: string }> {
	const { on, allowed, kind } = await guestPagesAllowed();
	if (!on) throw new PageInputError("Member pages are off on this site.");
	const existing = await guestPageByKey(key);
	const sent = sanitizePageBlocks(MEMBER_KIND, raw);
	refuseAppBlocks(sent);
	const before = existing ? sanitizeStored(existing.blocks) : startingBlocks(kind).filter((b) => !isAppBlock(b.type));
	const blocks = applyEditRules(kind, before, sent);
	// With guest pages switched off, a guest may still take theirs down, unchanged.
	const unpublishOnly = existing !== null && !publish && JSON.stringify(blocks) === JSON.stringify(before);
	if (!allowed && !unpublishOnly) throw new PageInputError("This site doesn't let guests make or change pages now. Sign up to keep yours.");
	if (publish) {
		if (!existing) throw new PageInputError("Choose your page name before you publish.");
		const handle = await guestHandle(existing.id);
		if (!handle) throw new PageInputError("Choose your page name before you publish.");
		if (blocks.filter((b) => !b.hidden).length === 0) throw new PageInputError("Add at least one block before you publish.");
	}
	const { page, key: kept } = existing && key ? { page: existing, key } : await pageForWrite(key, ip);
	const { error } = await getServiceSupabase()
		.from("pages")
		.update({ blocks, status: publish ? "published" : "draft", updated_at: new Date().toISOString() })
		.eq("id", page.id)
		.is("owner_user_id", null);
	if (error) throw dbError(error.message);
	return { blocks, key: kept };
}

/** Whether `key` opens a guest page here (an edit link being opened). */
export async function guestKeyOpensPage(key: unknown): Promise<boolean> {
	return isGuestKey(key) && (await guestPageByKey(key)) !== null;
}

export type AdoptResult = "moved" | "has-page" | "missing";

/**
 * Moves the guest page for `key` to the account: the page becomes the
 * member's page and its name their name. An account that already has a page
 * or a name keeps it, and the guest page stays as it is ("has-page").
 */
export async function adoptGuestPage(userId: string, key: string | null): Promise<AdoptResult> {
	const page = await guestPageByKey(key);
	if (!page || !key) return "missing";
	if ((await currentHandle(userId)) || (await memberPageRow(userId))) return "has-page";
	const db = getServiceSupabase();
	const moved = await db
		.from("pages")
		.update({ slug: userId, owner_user_id: userId, guest_key_hash: null, guest_origin: null, updated_by: userId, updated_at: new Date().toISOString() })
		.eq("id", page.id)
		.eq("guest_key_hash", guestKeyHash(key))
		.is("owner_user_id", null)
		.select("id");
	if (moved.error) {
		// Another page of this account landed meanwhile (the slug is taken).
		if (/duplicate key|unique/i.test(moved.error.message)) return "has-page";
		throw dbError(moved.error.message);
	}
	if ((moved.data ?? []).length === 0) return "missing";
	const name = await db.from("handles").update({ user_id: userId, page_id: null }).eq("page_id", page.id);
	if (name.error) console.warn("[pages] guest page moved without its name:", name.error.message);
	return "moved";
}
