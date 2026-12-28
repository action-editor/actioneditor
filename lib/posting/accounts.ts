/**
 * The accounts a post goes to, read from user_social_connections in the shape
 * a publisher is handed. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { ALL_PUBLISHERS, knownPublisher, publisherFor } from "./publishers";
import {
	type Hosting,
	NO_PUBLISHER,
	normalizePlatform,
	type Publisher,
	type PublishAccount,
	publisherIdOf,
	publisherSchedules,
	publisherSupports,
} from "./types";

export const POSTING_ACCOUNT_COLUMNS =
	"id, user_id, platform, display_name, origin_id, ghl_account_id, ghl_location_id, publisher, external_account_id, external_workspace_id, hosting, publisher_connection_id, status";

export interface PostingAccountRow {
	id: string;
	user_id: string;
	platform: string | null;
	display_name: string | null;
	origin_id: string | null;
	ghl_account_id: string | null;
	ghl_location_id: string | null;
	publisher: string | null;
	external_account_id: string | null;
	external_workspace_id: string | null;
	hosting: string | null;
	publisher_connection_id: string | null;
	status: string | null;
}

export interface PostingAccount extends PublishAccount {
	publisher: string;
	displayName: string | null;
	publisherConnectionId: string | null;
	needsReconnect: boolean;
}

/** Pure: a row as a publisher sees it. Rows from before the publisher columns read as LEGACY_DEFAULT_PUBLISHER. */
export function toPostingAccount(row: PostingAccountRow): PostingAccount {
	return {
		connectionId: row.id,
		platform: row.platform ?? "",
		publisher: publisherIdOf(row.publisher),
		externalAccountId: row.external_account_id || row.ghl_account_id || row.id,
		externalWorkspaceId: row.external_workspace_id || row.ghl_location_id || null,
		originId: row.origin_id ?? null,
		hosting: (row.hosting === "own" ? "own" : "hosted") as Hosting,
		ownerUserId: row.user_id ?? null,
		displayName: row.display_name ?? null,
		publisherConnectionId: row.publisher_connection_id ?? null,
		needsReconnect: row.status === "needs_reconnect",
	};
}

/** The ids among `connectionIds` that were shared with the user (social_connection_shares). */
async function sharedWith(supabase: SupabaseClient, userId: string, connectionIds?: readonly string[]): Promise<Set<string>> {
	let query = supabase.from("social_connection_shares").select("connection_id").eq("user_id", userId);
	if (connectionIds) query = query.in("connection_id", [...connectionIds]);
	const { data } = await query;
	return new Set((data ?? []).map((r) => r.connection_id as string));
}

/**
 * The accounts among `connectionIds` that `userId` may post to: their own,
 * and those shared with them. A shared account posts through its owner's key
 * or HighLevel link (owner's decision, 2026-12-01). Ids that are neither are
 * simply absent.
 */
export async function loadPostingAccounts(
	supabase: SupabaseClient,
	userId: string,
	connectionIds: readonly string[],
): Promise<{ accounts: PostingAccount[]; error?: string }> {
	if (connectionIds.length === 0) return { accounts: [] };
	const { data, error } = await supabase
		.from("user_social_connections")
		.select(POSTING_ACCOUNT_COLUMNS)
		.in("id", [...connectionIds]);
	if (error) return { accounts: [], error: error.message };
	const rows = (data ?? []) as unknown as PostingAccountRow[];
	const notOwn = rows.filter((r) => r.user_id !== userId).map((r) => r.id);
	const shared = notOwn.length > 0 ? await sharedWith(supabase, userId, notOwn) : new Set<string>();
	return { accounts: rows.filter((r) => r.user_id === userId || shared.has(r.id)).map(toPostingAccount) };
}

/** One account in the combined list: every service, the person's own and those shared with them. */
export interface ListedPostingAccount {
	/** user_social_connections.id: what a queue item, the composer and agents name. */
	id: string;
	platform: string;
	displayName: string;
	/** Publisher id (`highlevel`, `upload-post`). */
	publisher: string;
	/** The publisher's name, for a badge. */
	source: string;
	hosting: Hosting;
	/** Shared with this person by someone else. */
	shared: boolean;
	canPost: boolean;
	/** Why it cannot post, in a sentence for the person. */
	reason: string | null;
	/** False: its service only posts now; a later time is refused (PublisherScheduling.supported). */
	canSchedule: boolean;
}

/**
 * Pure (tested): whether an account can be posted to here, and why not.
 * Every answer is read from what the account's publisher declares
 * (./publishers.ts): a new reason an account cannot post is a field of
 * `Publisher` checked here, not a test of the publisher's id.
 */
export function postingAbility(
	account: Pick<PostingAccount, "publisher" | "platform" | "hosting" | "needsReconnect">,
	opts: { env?: Record<string, string | undefined>; publishers?: readonly Publisher[] } = {},
): { canPost: boolean; reason: string | null; source: string; canSchedule: boolean } {
	if (account.publisher === NO_PUBLISHER) {
		return { canPost: false, reason: "This account was added without a posting service. Connect it through HighLevel or Upload-Post in Settings → Keys to post to it.", source: "", canSchedule: false };
	}
	const env = opts.env ?? process.env;
	const publisher = publisherFor(account.publisher, env, opts.publishers ?? ALL_PUBLISHERS);
	const source = publisher?.label ?? account.publisher;
	if (!publisher) {
		return { canPost: false, reason: "The service this account posts through is not available on this site.", source, canSchedule: false };
	}
	const canSchedule = publisherSchedules(publisher);
	if (!publisherSupports(publisher, normalizePlatform(account.platform))) {
		return { canPost: false, reason: `${publisher.label} cannot post to this platform.`, source, canSchedule };
	}
	if (account.needsReconnect) {
		return {
			canPost: false,
			reason: `${publisher.label} no longer lists this account. Connect it again in Settings → Keys.`,
			source,
			canSchedule,
		};
	}
	// The install's own workspace at the vendor, when the publisher declares one and it is switched off.
	if (publisher.hosted && account.hosting === "hosted" && !publisher.hosted.enabled(env)) {
		return { canPost: false, reason: publisher.hosted.endedMessage, source, canSchedule };
	}
	return { canPost: true, reason: null, source, canSchedule };
}

/** Pure (tested): rows as the combined list, postable first, then by platform and name. */
export function toListedAccounts(
	rows: readonly PostingAccountRow[],
	userId: string,
	opts: { env?: Record<string, string | undefined>; publishers?: readonly Publisher[] } = {},
): ListedPostingAccount[] {
	const seen = new Set<string>();
	const out: ListedPostingAccount[] = [];
	for (const row of rows) {
		if (seen.has(row.id)) continue;
		seen.add(row.id);
		const account = toPostingAccount(row);
		const ability = postingAbility(account, opts);
		out.push({
			id: row.id,
			platform: account.platform,
			displayName: account.displayName || account.platform,
			publisher: account.publisher,
			source: ability.source,
			hosting: account.hosting,
			shared: row.user_id !== userId,
			canPost: ability.canPost,
			reason: ability.reason,
			canSchedule: ability.canSchedule,
		});
	}
	return out.sort(
		(a, b) =>
			Number(b.canPost) - Number(a.canPost) ||
			a.platform.localeCompare(b.platform) ||
			a.displayName.localeCompare(b.displayName),
	);
}

/**
 * Every account `userId` can pick for a post, whatever service holds it:
 * their own, and those shared with them. One list for the composer, the
 * review queue, Auto post and agents (owner, 2026-12-01).
 */
export async function listPostingAccounts(supabase: SupabaseClient, userId: string): Promise<ListedPostingAccount[]> {
	const { data: own, error } = await supabase.from("user_social_connections").select(POSTING_ACCOUNT_COLUMNS).eq("user_id", userId);
	if (error) throw new Error(error.message);
	const sharedIds = [...(await sharedWith(supabase, userId))];
	let shared: PostingAccountRow[] = [];
	if (sharedIds.length > 0) {
		const { data } = await supabase.from("user_social_connections").select(POSTING_ACCOUNT_COLUMNS).in("id", sharedIds);
		shared = (data ?? []) as unknown as PostingAccountRow[];
	}
	return toListedAccounts([...((own ?? []) as unknown as PostingAccountRow[]), ...shared], userId);
}

/**
 * Keep the id a publisher says the account has now. A publisher that declares
 * `legacyAccountIdColumn` (HighLevel reissues account ids) also carries the id
 * in ghl_account_id, which older readers use.
 */
export async function rememberExternalAccountId(
	supabase: SupabaseClient,
	account: PostingAccount,
	externalAccountId: string,
): Promise<void> {
	const update: Record<string, unknown> = { external_account_id: externalAccountId, updated_at: new Date().toISOString() };
	if (knownPublisher(account.publisher)?.legacyAccountIdColumn) update.ghl_account_id = externalAccountId;
	await supabase.from("user_social_connections").update(update).eq("id", account.connectionId);
}
