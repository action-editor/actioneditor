/**
 * Page kinds shared between installs. Server only.
 *
 * - Publishing: an install's saved page kinds (layout and permissions) at
 *   /.well-known/action-editor/shared, unless its owner switched sharing off
 *   (site setting `sharePageKinds`). What only means something on this
 *   install is left out: product ids (a kind made "for these products" is
 *   shared as "every signed-in member").
 * - Following: an install fetches the feed of the one it follows (site
 *   setting `followSite`, www.actioneditor.com by default) about once an
 *   hour, when its owner opens /admin → Pages, and on Check now. Polling
 *   only, no Realtime. Each item is checked by the same rules as the owner's
 *   own save before it is kept (table `shared_items`).
 * - A feature item waits for the owner's Accept or Skip. A security item
 *   (the publisher marks it, `securityPageKinds`) applies on its own to a
 *   kind the owner never changed; one they did change waits, shown in red,
 *   and nothing is overwritten silently.
 * - The same shape is a file: Export downloads this install's kinds, Import
 *   lists a file's items for Accept or Skip (never applied on their own).
 */

import { PROJECT_HOME_HOST } from "../site/project-home";
import { createHash } from "node:crypto";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { type KindSettings, kindIsEditable, sanitizeKindSettings } from "./kind-settings";
import { applySharedKindSettings, kindChangedLocally, savedKindRows } from "./kind-store";
import { PAGE_KINDS } from "./kinds";
import { PageInputError } from "./types";

export const SHARED_FEED_PATH = "/.well-known/action-editor/shared";
export const SHARED_FEED_FORMAT = "action-editor-shared";
/** The install a new one follows (layered settings D2). */
export const DEFAULT_FOLLOW = PROJECT_HOME_HOST;
/** How often a followed feed is fetched at most, outside Check now. */
export const CHECK_EVERY_MS = 60 * 60 * 1000;
const MAX_FEED_BYTES = 512 * 1024;

export type ItemClass = "security" | "feature";

export interface SharedItem {
	id: string;
	type: "page-kind";
	key: string;
	class: ItemClass;
	updatedAt: string | null;
	settings: KindSettings;
}

export interface SharedFeed {
	format: typeof SHARED_FEED_FORMAT;
	version: 1;
	site: string;
	publishedAt: string;
	items: SharedItem[];
}

/** A kind's settings as another install may take them: no product ids. */
export function exportableSettings(settings: KindSettings): KindSettings {
	const p = settings.permissions;
	return {
		layout: settings.layout,
		permissions: { ...p, create: p.create === "products" ? "signed-in" : p.create, products: [] },
	};
}

/** This install's saved page kinds as a feed (or an export file: `forFile` ignores the sharing switch). */
export async function buildSharedFeed(site: string, forFile = false, now = new Date()): Promise<SharedFeed> {
	const s = siteSettings();
	const items: SharedItem[] = [];
	if (forFile || s.sharePageKinds) {
		for (const row of await savedKindRows().catch(() => [])) {
			items.push({
				id: `page-kind:${row.id}`,
				type: "page-kind",
				key: row.id,
				class: s.securityPageKinds.includes(row.id) ? "security" : "feature",
				updatedAt: row.updatedAt,
				settings: exportableSettings(row.settings),
			});
		}
	}
	return { format: SHARED_FEED_FORMAT, version: 1, site, publishedAt: now.toISOString(), items };
}

/**
 * A feed or file read back: each item checked by the kind's own rules (the
 * same as an owner's save); an item that fails is left out. Throws
 * PageInputError for something that is not a feed at all.
 */
export function parseSharedFeed(raw: unknown): { site: string; items: SharedItem[]; dropped: number } {
	const feed = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null) as Record<string, unknown> | null;
	if (!feed || feed.format !== SHARED_FEED_FORMAT || feed.version !== 1 || !Array.isArray(feed.items)) {
		throw new PageInputError("This isn't a file of shared page kinds.");
	}
	const items: SharedItem[] = [];
	let dropped = 0;
	for (const entry of feed.items.slice(0, 50)) {
		const it = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
		const key = typeof it.key === "string" ? it.key : "";
		const kind = PAGE_KINDS.find((k) => k.id === key);
		if (it.type !== "page-kind" || !kind || !kindIsEditable(key)) {
			dropped++;
			continue;
		}
		try {
			const settings = exportableSettings(sanitizeKindSettings(kind, it.settings));
			items.push({
				id: `page-kind:${key}`,
				type: "page-kind",
				key,
				class: it.class === "security" ? "security" : "feature",
				updatedAt: typeof it.updatedAt === "string" && !Number.isNaN(Date.parse(it.updatedAt)) ? it.updatedAt : null,
				settings,
			});
		} catch {
			dropped++;
		}
	}
	const site = typeof feed.site === "string" ? feed.site.slice(0, 260) : "";
	return { site, items, dropped };
}

export function payloadHash(settings: KindSettings): string {
	return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

/**
 * Whether a followed install's item may apply without the owner: a security
 * fix that does not open page-making to guests (that always waits).
 */
export function mayApplyOnItsOwn(item: SharedItem): boolean {
	return item.class === "security" && item.settings.permissions.create !== "anyone";
}

interface StoredRow {
	id: string;
	source: string;
	item_id: string;
	item_key: string;
	class: ItemClass;
	payload: KindSettings;
	payload_hash: string;
	remote_updated_at: string | null;
	fetched_at: string;
	status: "new" | "accepted" | "skipped" | "applied";
	answered_at: string | null;
}

/**
 * Keeps a source's items: an item seen before with the same settings keeps
 * its answer; a new or changed one waits again. With `autoApply` (a followed
 * install, never a file), a security item applies to a kind the owner never
 * changed. Returns how many are new and how many applied.
 */
export async function storeSharedItems(source: string, items: SharedItem[], autoApply: boolean): Promise<{ fresh: number; applied: number }> {
	const db = getServiceSupabase();
	const { data, error } = await db.from("shared_items").select("item_id, payload_hash").eq("source", source);
	if (error) throw new Error(tableMessage(error.message));
	const known = new Map(((data ?? []) as { item_id: string; payload_hash: string }[]).map((r) => [r.item_id, r.payload_hash]));
	let fresh = 0;
	let applied = 0;
	for (const item of items) {
		const hash = payloadHash(item.settings);
		if (known.get(item.id) === hash) {
			await db.from("shared_items").update({ fetched_at: new Date().toISOString() }).eq("source", source).eq("item_id", item.id);
			continue;
		}
		fresh++;
		let status: StoredRow["status"] = "new";
		if (autoApply && mayApplyOnItsOwn(item) && !(await kindChangedLocally(item.key))) {
			await applySharedKindSettings(item.key, item.settings, source, null);
			status = "applied";
			applied++;
		}
		const { error: upsertError } = await db.from("shared_items").upsert(
			{
				source,
				item_id: item.id,
				item_type: item.type,
				item_key: item.key,
				class: item.class,
				payload: item.settings,
				payload_hash: hash,
				remote_updated_at: item.updatedAt,
				fetched_at: new Date().toISOString(),
				status,
				answered_at: status === "applied" ? new Date().toISOString() : null,
			},
			{ onConflict: "source,item_id" },
		);
		if (upsertError) throw new Error(tableMessage(upsertError.message));
	}
	return { fresh, applied };
}

/** The install this one follows, or null (following nobody, or itself). */
export function followedHost(ownHost: string | null): string | null {
	const setting = siteSettings().followSite;
	if (setting === "none") return null;
	const host = setting ?? DEFAULT_FOLLOW;
	const own = (ownHost ?? "").toLowerCase().replace(/^www\./, "");
	return host.replace(/^www\./, "") === own ? null : host;
}

export interface CheckResult {
	host: string | null;
	checked: boolean;
	fresh: number;
	applied: number;
	error: string | null;
}

/**
 * Fetches the followed install's feed when it was last fetched more than an
 * hour ago (or `force`). Never throws: a failure is kept with the source and
 * shown in /admin.
 */
export async function checkFollowedFeed(ownHost: string | null, force = false, fetcher: typeof fetch = fetch): Promise<CheckResult> {
	const host = followedHost(ownHost);
	if (!host) return { host: null, checked: false, fresh: 0, applied: 0, error: null };
	const db = getServiceSupabase();
	try {
		if (!force) {
			const { data } = await db.from("shared_sources").select("checked_at").eq("source", host).maybeSingle();
			const at = (data as { checked_at?: string | null } | null)?.checked_at;
			if (at && Date.now() - Date.parse(at) < CHECK_EVERY_MS) return { host, checked: false, fresh: 0, applied: 0, error: null };
		}
		let error: string | null = null;
		let fresh = 0;
		let applied = 0;
		try {
			const res = await fetcher(`https://${host}${SHARED_FEED_PATH}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
			if (!res.ok) throw new Error(`${host} answered ${res.status}.`);
			const text = await res.text();
			if (text.length > MAX_FEED_BYTES) throw new Error(`${host}'s shared page kinds are too large.`);
			const parsed = parseSharedFeed(JSON.parse(text));
			({ fresh, applied } = await storeSharedItems(host, parsed.items, true));
		} catch (e) {
			error = e instanceof Error ? e.message : String(e);
		}
		await db.from("shared_sources").upsert({ source: host, checked_at: new Date().toISOString(), error: error ? error.slice(0, 500) : null }, { onConflict: "source" });
		return { host, checked: true, fresh, applied, error };
	} catch (e) {
		return { host, checked: false, fresh: 0, applied: 0, error: e instanceof Error ? e.message : String(e) };
	}
}

/** One item for /admin → Pages → Shared page kinds. */
export interface AdminSharedItem {
	id: string;
	source: string;
	key: string;
	kindName: string;
	class: ItemClass;
	status: StoredRow["status"];
	updatedAt: string | null;
	fetchedAt: string;
	answeredAt: string | null;
	/** The owner changed this kind themselves (a waiting security item is shown in red). */
	changedHere: boolean;
	settings: KindSettings;
}

export interface AdminShared {
	/** The install being followed: null when none (following nobody, or the default when that is this site). */
	follow: string | null;
	/** The setting as saved: null is the default (www.actioneditor.com), "none" or a host. */
	followSetting: string | null;
	share: boolean;
	security: string[];
	lastCheck: { at: string | null; error: string | null } | null;
	items: AdminSharedItem[];
}

/** What /admin shows: waiting items first, then the last 20 answered. */
export async function adminShared(ownHost: string | null): Promise<AdminShared> {
	const s = siteSettings();
	const host = followedHost(ownHost);
	const db = getServiceSupabase();
	const [{ data: rows, error }, source] = await Promise.all([
		db.from("shared_items").select("*").order("fetched_at", { ascending: false }).limit(100),
		host ? db.from("shared_sources").select("checked_at, error").eq("source", host).maybeSingle() : Promise.resolve({ data: null }),
	]);
	if (error) throw new Error(tableMessage(error.message));
	const all = (rows ?? []) as StoredRow[];
	const waiting = all.filter((r) => r.status === "new");
	const answered = all.filter((r) => r.status !== "new").slice(0, 20);
	const items: AdminSharedItem[] = [];
	for (const r of [...waiting, ...answered]) {
		items.push({
			id: r.id,
			source: r.source,
			key: r.item_key,
			kindName: PAGE_KINDS.find((k) => k.id === r.item_key)?.name ?? r.item_key,
			class: r.class,
			status: r.status,
			updatedAt: r.remote_updated_at,
			fetchedAt: r.fetched_at,
			answeredAt: r.answered_at,
			changedHere: r.status === "new" ? await kindChangedLocally(r.item_key).catch(() => false) : false,
			settings: r.payload,
		});
	}
	const src = (source as { data: { checked_at?: string | null; error?: string | null } | null }).data;
	return {
		follow: host,
		followSetting: s.followSite,
		share: s.sharePageKinds,
		security: s.securityPageKinds,
		lastCheck: host ? { at: src?.checked_at ?? null, error: src?.error ?? null } : null,
		items,
	};
}

/** The owner's answer to a waiting item: Accept writes it as the kind's settings, Skip leaves the kind alone. */
export async function answerSharedItem(id: string, accept: boolean, userId: string): Promise<boolean> {
	if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
	const db = getServiceSupabase();
	const { data, error } = await db.from("shared_items").select("*").eq("id", id).eq("status", "new").maybeSingle();
	if (error) throw new Error(tableMessage(error.message));
	const row = data as StoredRow | null;
	if (!row) return false;
	if (accept) await applySharedKindSettings(row.item_key, row.payload, row.source, userId);
	const { error: updateError } = await db
		.from("shared_items")
		.update({ status: accept ? "accepted" : "skipped", answered_at: new Date().toISOString() })
		.eq("id", id);
	if (updateError) throw new Error(tableMessage(updateError.message));
	return true;
}

/** An exported file, imported: its items wait for Accept or Skip. */
export async function importSharedFile(raw: unknown): Promise<{ items: number; dropped: number }> {
	const parsed = parseSharedFeed(raw);
	if (parsed.items.length === 0) throw new PageInputError(parsed.dropped ? "None of the file's page kinds pass this site's checks." : "The file has no page kinds.");
	await storeSharedItems("file", parsed.items, false);
	return { items: parsed.items.length, dropped: parsed.dropped };
}

function tableMessage(message: string): string {
	return /shared_items|shared_sources|page_kinds/.test(message) && /does not exist|schema cache|relation|column/i.test(message)
		? "This site's database is not ready for shared page kinds yet. Its owner runs Update database in /admin → Database."
		: message;
}
