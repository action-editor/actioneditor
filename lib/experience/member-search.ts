import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail, sameEmail } from "@/lib/auth/app-user";

/**
 * Who the share dialog offers while someone types.
 *
 * The search runs on our own accounts, so it finds a person however they
 * signed in (Google, an email code, PayPal checkout).
 *
 * Two rules decide who may be found:
 *   - A complete email address or an account id finds that one account. Typing it into Add already tells the caller whether it exists.
 *   - An address is shown only when it was typed, or for the caller's team and
 *     people who shared something with them (emailVisibleIds).
 *   - Anything shorter (part of a name or address) searches only the people
 *     the caller already works with: their team, and anyone on the other side
 *     of a share. A few letters must not list strangers' names and addresses.
 */

export type ShareSearchHit = {
	/** What Add takes: the account id. */
	id: string;
	name: string;
	username: string | null;
	email: string | null;
};

export const SHARE_SEARCH_LIMIT = 25;
/** A partial search starts at this many characters. */
export const SHARE_SEARCH_MIN_CHARS = 2;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FULL_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export type ShareSearchQuery =
	| { kind: "empty" }
	| { kind: "email"; email: string }
	| { kind: "accountId"; id: string }
	| { kind: "partial"; text: string };

/** Pure: what a typed value asks for. */
export function classifyShareSearch(raw: string): ShareSearchQuery {
	const q = raw.trim();
	if (!q) return { kind: "empty" };
	if (UUID.test(q)) return { kind: "accountId", id: q.toLowerCase() };
	if (FULL_EMAIL.test(q)) return { kind: "email", email: q.toLowerCase() };
	const text = (q.startsWith("@") ? q.slice(1) : q).trim().toLowerCase();
	if (text.length < SHARE_SEARCH_MIN_CHARS) return { kind: "empty" };
	return { kind: "partial", text };
}

type UserRow = { id: string; name: string | null; email: string | null };

function shownEmail(email: string | null): string | null {
	return email && !isPlaceholderAuthEmail(email) ? email : null;
}

function toHit(row: UserRow, showEmail: boolean): ShareSearchHit {
	const email = showEmail ? shownEmail(row.email) : null;
	const name = row.name?.trim() || email || "Unnamed account";
	return { id: row.id, name, username: null, email };
}

/** Pure: whether a person's name or real address contains the typed text. */
export function personMatches(row: { name: string | null; email: string | null }, text: string): boolean {
	const t = text.toLowerCase();
	const name = (row.name ?? "").toLowerCase().replace(/^@/, "");
	if (name.includes(t)) return true;
	const email = shownEmail(row.email);
	return !!email && email.toLowerCase().includes(t);
}

const SHARE_TABLES = ["pipeline_shares", "media_shares", "product_lab_offer_shares", "inspiration_library_shares"] as const;

/**
 * The accounts the caller already works with: everyone on a team they own or
 * belong to, and whoever is on the other side of a share (they shared with the
 * caller, or the caller shared with them). Never includes the caller.
 */
export async function knownCollaboratorIds(supabase: SupabaseClient, callerId: string): Promise<Set<string>> {
	const ids = new Set<string>();

	const [{ data: owned }, { data: joined }] = await Promise.all([
		supabase.from("teams").select("id, owner_user_id").eq("owner_user_id", callerId),
		supabase.from("team_members").select("team_id").eq("user_id", callerId),
	]);
	const teamIds = new Set<string>();
	for (const t of owned ?? []) teamIds.add(t.id as string);
	for (const m of joined ?? []) teamIds.add(m.team_id as string);
	if (teamIds.size > 0) {
		const list = [...teamIds];
		const [{ data: teams }, { data: members }] = await Promise.all([
			supabase.from("teams").select("owner_user_id").in("id", list),
			supabase.from("team_members").select("user_id").in("team_id", list),
		]);
		for (const t of teams ?? []) if (t.owner_user_id) ids.add(t.owner_user_id as string);
		for (const m of members ?? []) if (m.user_id) ids.add(m.user_id as string);
	}

	const shares = await Promise.all(
		SHARE_TABLES.map((table) =>
			supabase
				.from(table)
				.select("user_id, added_by")
				.or(`user_id.eq.${callerId},added_by.eq.${callerId}`)
				.limit(500),
		),
	);
	for (const { data } of shares) {
		for (const row of data ?? []) {
			if (row.user_id) ids.add(row.user_id as string);
			if (row.added_by) ids.add(row.added_by as string);
		}
	}

	ids.delete(callerId);
	return ids;
}

/**
 * The accounts whose email the caller may see without typing it: their team,
 * and whoever shared something with them. A share the caller made does not
 * count: they can make one to anyone, by id or name, just to read the address.
 */
export async function emailVisibleIds(supabase: SupabaseClient, callerId: string): Promise<Set<string>> {
	const ids = new Set<string>();
	const [{ data: owned }, { data: joined }] = await Promise.all([
		supabase.from("teams").select("id").eq("owner_user_id", callerId),
		supabase.from("team_members").select("team_id").eq("user_id", callerId),
	]);
	const teamIds = [...new Set([...(owned ?? []).map((t) => t.id as string), ...(joined ?? []).map((m) => m.team_id as string)])];
	if (teamIds.length > 0) {
		const [{ data: teams }, { data: members }] = await Promise.all([
			supabase.from("teams").select("owner_user_id").in("id", teamIds),
			supabase.from("team_members").select("user_id").in("team_id", teamIds),
		]);
		for (const t of teams ?? []) if (t.owner_user_id) ids.add(t.owner_user_id as string);
		for (const m of members ?? []) if (m.user_id) ids.add(m.user_id as string);
	}
	const shares = await Promise.all(
		SHARE_TABLES.map((table) => supabase.from(table).select("added_by").eq("user_id", callerId).limit(500)),
	);
	for (const { data } of shares) {
		for (const row of data ?? []) if (row.added_by) ids.add(row.added_by as string);
	}
	ids.delete(callerId);
	return ids;
}

/** Pure: whether `typed` is the address itself (then showing it reveals nothing). */
export function typedThisEmail(typed: string | null | undefined, email: string | null | undefined): boolean {
	const t = (typed ?? "").trim();
	return !!email && FULL_EMAIL.test(t) && sameEmail(t, email);
}

/** People to offer for `query`, typed by `callerId`. */
export async function searchShareablePeople(
	supabase: SupabaseClient,
	callerId: string,
	query: string,
): Promise<ShareSearchHit[]> {
	const asked = classifyShareSearch(query);
	if (asked.kind === "empty") return [];

	if (asked.kind === "email") {
		const { data } = await supabase
			.from("users")
			.select("id, name, email")
			.ilike("email", emailLikePattern(asked.email))
			.limit(3);
		const rows = ((data as UserRow[] | null) ?? []).filter(
			(r) => sameEmail(r.email, asked.email) && !isPlaceholderAuthEmail(r.email) && r.id !== callerId,
		);
		// They typed the address: showing it back reveals nothing.
		return rows.slice(0, 1).map((row) => toHit(row, true));
	}

	// An account id or a name never turns into an address unless the two
	// already work together (emailVisibleIds).
	const visible = await emailVisibleIds(supabase, callerId);

	if (asked.kind === "accountId") {
		const { data } = await supabase.from("users").select("id, name, email").eq("id", asked.id).limit(1);
		const rows = ((data as UserRow[] | null) ?? []).filter((r) => r.id !== callerId);
		return rows.map((row) => toHit(row, visible.has(row.id)));
	}

	const known = await knownCollaboratorIds(supabase, callerId);
	const hits: ShareSearchHit[] = [];
	if (known.size > 0) {
		const { data } = await supabase
			.from("users")
			.select("id, name, email")
			.in("id", [...known].slice(0, 500));
		const rows = ((data as UserRow[] | null) ?? [])
			// Matching on the address would reveal it a letter at a time.
			.filter((r) => personMatches(visible.has(r.id) ? r : { ...r, email: null }, asked.text))
			.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
		for (const row of rows) {
			if (hits.length >= SHARE_SEARCH_LIMIT) break;
			hits.push(toHit(row, visible.has(row.id)));
		}
	}
	return hits;
}
