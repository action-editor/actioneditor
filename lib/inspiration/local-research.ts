/**
 * Research (Following and Saved) for someone with no account: the people they
 * follow and the lists they save, kept in this browser. This module holds the
 * rules: the row shapes (the same shapes the account routes answer with, so the
 * Research panel draws both the same way), the same link checks and messages
 * the routes give, the same de-duplication the database does, and the bodies
 * that copy them to an account after sign-up. Pure and browser-safe; the rows
 * are read and written by packages/actioneditor-editor/services/local-research.ts.
 */

import { classifyFollowedAccount, classifyInspirationEmbed } from "@/lib/inspiration/embed-link";
import { accountProfileUrl, normalizePlatformSlug } from "@/lib/following/pulse";

/** Prefix of a person followed in this browser. */
export const LOCAL_FOLLOWING_PREFIX = "lfol_";
/** Prefix of a list saved in this browser. */
export const LOCAL_LIST_PREFIX = "llst_";
/** Prefix of an item in a list saved in this browser, or of an account on a followed person. */
export const LOCAL_ITEM_PREFIX = "litm_";

/** Fired in this tab after a person or list kept in this browser changes. */
export const LOCAL_RESEARCH_CHANGED_EVENT = "ec:local-research-changed";

const PLATFORM_NAMES: Record<string, string> = {
	youtube: "YouTube",
	tiktok: "TikTok",
	instagram: "Instagram",
	x: "X",
	facebook: "Facebook",
	linkedin: "LinkedIn",
	threads: "Threads",
	pinterest: "Pinterest",
	snapchat: "Snapchat",
	bluesky: "Bluesky",
	reddit: "Reddit",
};

export function platformDisplayName(slug: string | null | undefined): string {
	const key = normalizePlatformSlug(slug);
	return PLATFORM_NAMES[key] ?? (key ? key.charAt(0).toUpperCase() + key.slice(1) : "");
}

function randomPart(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
		: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function newLocalId(prefix: string): string {
	return `${prefix}${randomPart()}`;
}

export function isLocalResearchId(id: string | null | undefined): boolean {
	return (
		typeof id === "string" &&
		(id.startsWith(LOCAL_FOLLOWING_PREFIX) || id.startsWith(LOCAL_LIST_PREFIX) || id.startsWith(LOCAL_ITEM_PREFIX))
	);
}

/** One social account on a followed person: the shape /api/following answers with. */
export interface LocalFollowingAccount {
	id: string;
	handle: string | null;
	url: string | null;
	platform_id: string;
	platform: { id: string; name: string; slug: string } | null;
}

export interface LocalFollowingRow {
	id: string;
	name: string;
	accounts: LocalFollowingAccount[];
	createdAt: number;
	updatedAt: number;
	/** The account's person this was copied to after sign-up. The copy here stays. */
	savedToAccountId?: string | null;
}

/** One item in a list: the shape /api/inspiration/libraries/:id answers with. */
export interface LocalListItem {
	id: string;
	kind: "video" | "account";
	canonical_url: string | null;
	embed_id: string | null;
	platform: string | null;
	handle: string | null;
	thumbnail_url: string | null;
	notes: string | null;
	following_id: string | null;
	created_at: string;
}

export interface LocalListRow {
	id: string;
	name: string;
	/** What the list is for ("hooks I want to copy"); steers Clip Ideas with the videos' notes. */
	purpose?: string;
	items: LocalListItem[];
	createdAt: number;
	updatedAt: number;
	/** The account's list this was copied to after sign-up. The copy here stays. */
	savedToAccountId?: string | null;
}

export type Made<T> = { ok: true; row: T } | { ok: false; error: string };

function accountFromPaste(raw: string): { ok: true; account: LocalFollowingAccount } | { ok: false; error: string } {
	const classified = classifyFollowedAccount(raw);
	if (!classified.ok) return { ok: false, error: classified.reason };
	const slug = normalizePlatformSlug(classified.platform);
	return {
		ok: true,
		account: {
			id: newLocalId(LOCAL_ITEM_PREFIX),
			handle: classified.handle,
			url: classified.profileUrl,
			platform_id: slug,
			platform: { id: slug, name: platformDisplayName(slug), slug },
		},
	};
}

function sameAccount(a: LocalFollowingAccount, b: LocalFollowingAccount): boolean {
	return (
		normalizePlatformSlug(a.platform?.slug ?? a.platform_id) === normalizePlatformSlug(b.platform?.slug ?? b.platform_id) &&
		(a.handle ?? "").toLowerCase() === (b.handle ?? "").toLowerCase()
	);
}

/** A new person, as POST /api/following makes one: a name, a pasted profile, or both. */
export function newLocalPerson(input: { name?: string | null; handleOrUrl?: string | null }, now = Date.now()): Made<LocalFollowingRow> {
	const accounts: LocalFollowingAccount[] = [];
	let name = input.name?.trim() ?? "";
	if (input.handleOrUrl?.trim()) {
		const made = accountFromPaste(input.handleOrUrl);
		if (!made.ok) return made;
		accounts.push(made.account);
		if (!name) name = made.account.handle ?? "";
	}
	if (!name) return { ok: false, error: "name or handleOrUrl is required" };
	return { ok: true, row: { id: newLocalId(LOCAL_FOLLOWING_PREFIX), name, accounts, createdAt: now, updatedAt: now } };
}

/** Add another profile to a person. The same profile twice is kept once. */
export function withAccountAdded(person: LocalFollowingRow, handleOrUrl: string, now = Date.now()): Made<LocalFollowingRow> {
	const made = accountFromPaste(handleOrUrl);
	if (!made.ok) return made;
	if (person.accounts.some((a) => sameAccount(a, made.account))) return { ok: true, row: person };
	return { ok: true, row: { ...person, accounts: [...person.accounts, made.account], updatedAt: now } };
}

export function withAccountRemoved(person: LocalFollowingRow, accountId: string, now = Date.now()): LocalFollowingRow {
	return { ...person, accounts: person.accounts.filter((a) => a.id !== accountId), updatedAt: now };
}

export function newLocalList(name: string | null | undefined, now = Date.now()): LocalListRow {
	return { id: newLocalId(LOCAL_LIST_PREFIX), name: name?.trim() || "Saved", items: [], createdAt: now, updatedAt: now };
}

function itemBase(now: number): Pick<LocalListItem, "id" | "embed_id" | "thumbnail_url" | "notes" | "following_id" | "created_at"> {
	return {
		id: newLocalId(LOCAL_ITEM_PREFIX),
		embed_id: null,
		thumbnail_url: null,
		notes: null,
		following_id: null,
		created_at: new Date(now).toISOString(),
	};
}

/**
 * Put an item in a list, as the database's upsert does: a video is kept once per
 * link, an account once per platform and handle (a later copy replaces the
 * earlier one, keeping its place).
 */
function upsertItem(list: LocalListRow, item: LocalListItem, now: number): LocalListRow {
	const key = (i: LocalListItem) =>
		i.kind === "video"
			? `video|${i.canonical_url ?? ""}`
			: `account|${normalizePlatformSlug(i.platform)}|${(i.handle ?? "").toLowerCase()}`;
	const k = key(item);
	const at = list.items.findIndex((i) => key(i) === k);
	const items = [...list.items];
	if (at >= 0) items[at] = { ...item, id: items[at].id, created_at: items[at].created_at };
	else items.push(item);
	return { ...list, items, updatedAt: now };
}

/** Save a pasted video link. Only links we can embed are kept, with the route's message otherwise. */
export function withVideoAdded(list: LocalListRow, url: string, now = Date.now()): Made<LocalListRow> {
	const classified = classifyInspirationEmbed(url);
	if (!classified.ok) return { ok: false, error: classified.reason };
	return {
		ok: true,
		row: upsertItem(
			list,
			{
				...itemBase(now),
				kind: "video",
				canonical_url: classified.canonicalUrl,
				embed_id: classified.embedId,
				platform: classified.platform,
				handle: null,
			},
			now,
		),
	};
}

/** Save a pasted profile. */
export function withProfileAdded(list: LocalListRow, handleOrUrl: string, now = Date.now()): Made<LocalListRow> {
	const classified = classifyFollowedAccount(handleOrUrl);
	if (!classified.ok) return { ok: false, error: classified.reason };
	return {
		ok: true,
		row: upsertItem(
			list,
			{
				...itemBase(now),
				kind: "account",
				canonical_url: classified.profileUrl,
				platform: classified.platform,
				handle: classified.handle,
			},
			now,
		),
	};
}

/** Save a followed person: one account item per profile, grouped by the person's id. */
export function withPersonAdded(list: LocalListRow, person: LocalFollowingRow, now = Date.now()): Made<LocalListRow> {
	let next = list;
	let added = 0;
	for (const acc of person.accounts) {
		const handle = acc.handle?.trim().replace(/^@+/, "") || null;
		const platform = acc.platform?.slug ?? acc.platform_id ?? null;
		if (!platform || !handle) continue;
		next = upsertItem(
			next,
			{
				...itemBase(now),
				kind: "account",
				canonical_url: acc.url?.trim() || accountProfileUrl(platform, handle),
				platform,
				handle,
				following_id: person.id,
				notes: person.name.trim() || null,
			},
			now,
		);
		added++;
	}
	if (!added) return { ok: false, error: "That person has no social accounts to add." };
	return { ok: true, row: next };
}

export function withItemRemoved(list: LocalListRow, itemId: string, now = Date.now()): LocalListRow {
	return { ...list, items: list.items.filter((i) => i.id !== itemId), updatedAt: now };
}

/** The longest purpose or note kept, as the account's (lib/inspiration/libraries.ts). */
export const LOCAL_NOTE_CAP = 160;

function cleanNote(raw: string): string {
	return raw.replace(/\s+/g, " ").trim().slice(0, LOCAL_NOTE_CAP);
}

export function withPurpose(list: LocalListRow, purpose: string, now = Date.now()): LocalListRow {
	return { ...list, purpose: cleanNote(purpose), updatedAt: now };
}

/** A saved video's "what I like about it". A person's notes hold their name, so only videos take one. */
export function withItemNote(list: LocalListRow, itemId: string, note: string, now = Date.now()): LocalListRow {
	const clean = cleanNote(note);
	return {
		...list,
		items: list.items.map((i) => (i.id === itemId && i.kind === "video" ? { ...i, notes: clean || null } : i)),
		updatedAt: now,
	};
}

/** People and lists not yet copied to the account. Empty lists are left out. */
export function pendingResearchCopies(following: LocalFollowingRow[], lists: LocalListRow[]): {
	following: LocalFollowingRow[];
	lists: LocalListRow[];
} {
	return {
		following: following.filter((p) => !p.savedToAccountId),
		lists: lists.filter((l) => !l.savedToAccountId && l.items.length > 0),
	};
}

/** The POST /api/following body that copies a person to the account: name and first profile. */
export function accountPersonBody(person: LocalFollowingRow): { name: string; handleOrUrl?: string } {
	const first = person.accounts.find((a) => a.url || a.handle);
	const handleOrUrl = first ? first.url || (first.handle ? `@${first.handle}` : "") : "";
	return handleOrUrl ? { name: person.name, handleOrUrl } : { name: person.name };
}

/** The PATCH /api/following/:id bodies that add the person's other profiles. */
export function accountPersonExtraBodies(person: LocalFollowingRow): Array<{ handleOrUrl: string }> {
	return person.accounts
		.filter((a) => a.url || a.handle)
		.slice(1)
		.map((a) => ({ handleOrUrl: a.url || `@${a.handle}` }));
}

/**
 * The POST /api/inspiration/libraries/:id/items bodies that copy a list's items.
 * A person whose copy in Following has reached the account (`accountFollowingId`
 * maps the local id to the account's) is saved as that person; otherwise their
 * profiles are saved as plain profiles under their name.
 */
export function accountListItemBodies(
	list: LocalListRow,
	accountFollowingId: (localId: string) => string | null,
): Array<Record<string, unknown>> {
	const bodies: Array<Record<string, unknown>> = [];
	const people = new Map<string, LocalListItem[]>();
	for (const item of list.items) {
		if (item.kind === "video") {
			if (item.canonical_url) {
				bodies.push(item.notes ? { kind: "video", url: item.canonical_url, notes: item.notes } : { kind: "video", url: item.canonical_url });
			}
			continue;
		}
		if (item.following_id) {
			const group = people.get(item.following_id);
			if (group) group.push(item);
			else {
				people.set(item.following_id, [item]);
				bodies.push({ kind: "following", localFollowingId: item.following_id });
			}
			continue;
		}
		const handleOrUrl = item.canonical_url || (item.handle ? `@${item.handle}` : "");
		if (handleOrUrl) bodies.push({ kind: "account", handleOrUrl, notes: item.notes });
	}
	const out: Array<Record<string, unknown>> = [];
	for (const body of bodies) {
		if (body.kind !== "following") {
			out.push(body);
			continue;
		}
		const localId = body.localFollowingId as string;
		const accounts = people.get(localId) ?? [];
		const name = accounts.find((a) => a.notes?.trim())?.notes?.trim() ?? "";
		const followingId = accountFollowingId(localId);
		if (followingId) {
			out.push({
				kind: "following",
				followingId,
				displayName: name,
				accounts: accounts.map((a) => ({ handle: a.handle, url: a.canonical_url, platform: a.platform })),
			});
			continue;
		}
		for (const a of accounts) {
			const handleOrUrl = a.canonical_url || (a.handle ? `@${a.handle}` : "");
			if (handleOrUrl) out.push({ kind: "account", handleOrUrl, notes: name || null });
		}
	}
	return out;
}
