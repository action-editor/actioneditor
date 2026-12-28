/**
 * A person's own account at a publisher: the publisher_connections record.
 * Today that is an Upload-Post API
 * key they pasted; their social accounts under it become rows of
 * user_social_connections that post with that key.
 *
 * Core owns the record and the rules: it encrypts what a plugin's connect
 * hands it, lists and removes connections, copies the vendor's accounts into
 * user_social_connections, and gives a publisher the credential when it
 * posts. The plugin (integrations/<id>) owns everything that knows the vendor.
 *
 * Accounts held this way are the person's own: they never count toward the
 * plan's social account limit (lib/posting/connect-quota.ts counts the shared
 * HighLevel location only) and post on any plan.
 *
 * Server only.
 */

import { socialAccountsChanged } from "@/lib/social/accounts-changed";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isLegacyV1 } from "@/lib/credentials/legacy-v1";
import { open as openSealed, seal } from "@/lib/credentials/seal";
import { decryptStoredCredentials } from "@/lib/storage/connections";
import { ALL_PUBLISHERS, activePublishers } from "./publishers";
import {
	type ExternalAccount,
	normalizePlatform,
	type Publisher,
	type PublisherConnect,
	PublisherConnectError,
	type PublisherContext,
} from "./types";

type Supabase = SupabaseClient;

/**
 * Every publisher a person can bring their own account to, in the order
 * Settings lists them: what each publisher in ALL_PUBLISHERS declares as its
 * `connect` (HighLevel's sign-in, Upload-Post's key, a webhook's address and
 * secret). A new publisher is listed by declaring one; nothing is added here.
 */
export function allPublisherConnects(all: readonly Publisher[] = ALL_PUBLISHERS): PublisherConnect[] {
	return all.flatMap((p) => (p.connect ? [p.connect] : []));
}

/** lib/credentials/seal.ts purpose of this store. */
const PUBLISHER_CREDENTIALS_PURPOSE = "publisher-connection";

/**
 * The row a stored credential is bound to: `<userId>:<publisher>:<accountId>`, the columns
 * that make a publisher_connections row unique (its id is not known before the upsert). A
 * credential copied into another row does not open.
 */
export function publisherCredentialsAad(userId: string, publisher: string, accountId: string): string {
	return `${userId}:${publisher}:${accountId}`;
}

/** Seal a credential for one row (`v2.`). Throws CredentialsKeyMissing when the site has no secret. */
export function sealPublisherCredentials(stored: unknown, aad: string): string {
	return seal(PUBLISHER_CREDENTIALS_PURPOSE, aad, JSON.stringify(stored));
}

/**
 * Open a stored credential: a `v2.` value only on the row it was sealed for; an older
 * unbound `v1.` value (written through lib/storage/connections.ts's key) as before. The
 * `v1.` value is sealed again, bound, the next time the row is written.
 */
export function openPublisherCredentials(ciphertext: string, aad: string): unknown {
	if (isLegacyV1(ciphertext)) return decryptStoredCredentials(ciphertext);
	return JSON.parse(openSealed(PUBLISHER_CREDENTIALS_PURPOSE, aad, ciphertext));
}

/** The plugin's connect, when the publisher is present here (SOCIAL_PUBLISHERS). */
export function publisherConnect(publisherId: string): PublisherConnect | null {
	if (!activePublishers().some((p) => p.id === publisherId)) return null;
	return allPublisherConnects().find((c) => c.publisher === publisherId) ?? null;
}

/** A connection as a page may see it: never its credentials. */
export interface PublisherConnectionInfo {
	id: string;
	publisher: string;
	label: string;
	displayName: string;
	method: "own-key" | "own-account";
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	/** Social accounts imported from it. */
	accounts: number;
	createdAt: string;
}

const INFO_COLUMNS = "id, publisher, display_name, method, status, last_error, created_at";

function toInfo(r: Record<string, unknown>, accounts = 0): PublisherConnectionInfo {
	const publisher = r.publisher as string;
	const label = activePublishers().find((p) => p.id === publisher)?.label ?? publisher;
	return {
		id: r.id as string,
		publisher,
		label,
		displayName: (r.display_name as string | null) || label,
		method: r.method === "own-account" ? "own-account" : "own-key",
		status: r.status === "needs_reconnect" ? "needs_reconnect" : "ok",
		lastError: (r.last_error as string | null) ?? null,
		accounts,
		createdAt: r.created_at as string,
	};
}

export async function listPublisherConnections(supabase: Supabase, userId: string): Promise<PublisherConnectionInfo[]> {
	const { data, error } = await supabase
		.from("publisher_connections")
		.select(INFO_COLUMNS)
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (error) throw new Error(error.message);
	const rows = (data ?? []) as Array<Record<string, unknown>>;
	if (rows.length === 0) return [];
	const { data: accounts } = await supabase
		.from("user_social_connections")
		.select("publisher_connection_id")
		.eq("user_id", userId)
		.in(
			"publisher_connection_id",
			rows.map((r) => r.id as string),
		);
	const counts = new Map<string, number>();
	for (const a of accounts ?? []) {
		const id = a.publisher_connection_id as string;
		counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return rows.map((r) => toInfo(r, counts.get(r.id as string) ?? 0));
}

interface StoredConnection {
	id: string;
	userId: string;
	publisher: string;
	stored: unknown;
	meta: Record<string, unknown>;
}

async function loadConnection(supabase: Supabase, userId: string, id: string): Promise<StoredConnection | null> {
	const { data } = await supabase
		.from("publisher_connections")
		.select("id, user_id, publisher, account_id, credentials_ciphertext, meta")
		.eq("id", id)
		.eq("user_id", userId)
		.maybeSingle();
	if (!data) return null;
	let stored: unknown;
	try {
		stored = openPublisherCredentials(
			data.credentials_ciphertext as string,
			publisherCredentialsAad(data.user_id as string, data.publisher as string, String(data.account_id ?? "")),
		);
	} catch {
		return null;
	}
	return {
		id: data.id as string,
		userId: data.user_id as string,
		publisher: data.publisher as string,
		stored,
		meta: (data.meta as Record<string, unknown> | null) ?? {},
	};
}

/**
 * Pure: the user_social_connections rows for a vendor account's social
 * accounts. The ghl_* columns are filled too: they are NOT NULL and part of
 * the row's unique key, and no HighLevel id can look like these.
 */
export function publisherAccountRows(
	userId: string,
	publisher: string,
	publisherConnectionId: string,
	accounts: readonly ExternalAccount[],
	nowIso: string,
): Array<Record<string, unknown>> {
	return accounts.map((a) => ({
		user_id: userId,
		platform: normalizePlatform(a.platform),
		ghl_account_id: `${publisher}:${a.externalAccountId}`,
		ghl_location_id: publisher,
		origin_id: a.originId || a.externalAccountId,
		display_name: a.displayName || `${a.platform} account`,
		account_type: "account",
		avatar_url: a.avatarUrl ?? null,
		profile_url: a.profileUrl ?? null,
		publisher,
		external_account_id: a.externalAccountId,
		external_workspace_id: a.externalWorkspaceId,
		hosting: "own",
		publisher_connection_id: publisherConnectionId,
		status: a.needsReconnect ? "needs_reconnect" : "ok",
		updated_at: nowIso,
	}));
}

export interface AccountSync {
	imported: number;
	/** Accounts imported before that the vendor no longer lists. They stay, marked to reconnect: pipelines may name them. */
	missing: number;
}

/** Copy the vendor account's social accounts into user_social_connections. */
export async function syncPublisherAccounts(supabase: Supabase, userId: string, connectionId: string): Promise<AccountSync> {
	const connection = await loadConnection(supabase, userId, connectionId);
	if (!connection) throw new PublisherConnectError("invalid", "That connection was not found.", 404);
	const connect = publisherConnect(connection.publisher);
	if (!connect) throw new PublisherConnectError("not_configured", "That publisher is not available on this site.");

	if (!connect.listAccounts) throw new PublisherConnectError("invalid", "Accounts for that publisher are imported on its own page.");

	let accounts: ExternalAccount[];
	try {
		accounts = await connect.listAccounts(connection.stored, connection.meta, { userId });
	} catch (e) {
		const refused = e instanceof PublisherConnectError && e.code === "invalid";
		await supabase
			.from("publisher_connections")
			.update({
				status: refused ? "needs_reconnect" : "ok",
				last_error: e instanceof Error ? e.message.slice(0, 500) : "Could not list accounts",
				updated_at: new Date().toISOString(),
			})
			.eq("id", connectionId);
		throw e;
	}

	const nowIso = new Date().toISOString();
	const rows = publisherAccountRows(userId, connection.publisher, connectionId, accounts, nowIso);
	if (rows.length > 0) {
		const { error } = await supabase
			.from("user_social_connections")
			.upsert(rows, { onConflict: "user_id,platform,ghl_account_id,origin_id" });
		if (error) throw new Error(error.message);
	}
	await socialAccountsChanged(supabase, userId);
	const listed = new Set(rows.map((r) => r.external_account_id as string));
	const { data: existing } = await supabase
		.from("user_social_connections")
		.select("id, external_account_id")
		.eq("user_id", userId)
		.eq("publisher_connection_id", connectionId);
	const gone = (existing ?? []).filter((r) => !listed.has(r.external_account_id as string)).map((r) => r.id as string);
	if (gone.length > 0) {
		await supabase.from("user_social_connections").update({ status: "needs_reconnect", updated_at: nowIso }).in("id", gone);
	}
	await supabase
		.from("publisher_connections")
		.update({ status: "ok", last_error: null, updated_at: nowIso })
		.eq("id", connectionId);
	return { imported: rows.length, missing: gone.length };
}

/** Connect a person's own vendor account from what they typed, then import its social accounts. */
export async function createPublisherConnection(
	supabase: Supabase,
	userId: string,
	publisherId: string,
	input: Record<string, unknown>,
): Promise<{ connection: PublisherConnectionInfo; sync: AccountSync | null }> {
	const connect = publisherConnect(publisherId);
	if (!connect) throw new PublisherConnectError("not_configured", "That publisher is not available on this site.");
	if (!connect.fromInput) throw new PublisherConnectError("invalid", "That publisher is connected by signing in, not with a key.");
	const made = await connect.fromInput(input, { userId });
	const { data, error } = await supabase
		.from("publisher_connections")
		.upsert(
			{
				user_id: userId,
				publisher: publisherId,
				account_id: made.accountId,
				display_name: made.displayName.slice(0, 200),
				method: made.method,
				// Sealed for this row (`v2.`): an older unbound `v1.` value is replaced here.
				credentials_ciphertext: sealPublisherCredentials(
					made.stored,
					publisherCredentialsAad(userId, publisherId, made.accountId),
				),
				meta: made.meta ?? {},
				status: "ok",
				last_error: null,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,publisher,account_id" },
		)
		.select(INFO_COLUMNS)
		.single();
	if (error || !data) throw new Error(`Could not save the connection: ${error?.message ?? "no row"}`);
	// The key is saved either way; a failed first import is retried from Settings.
	const sync = await syncPublisherAccounts(supabase, userId, data.id as string).catch((e) => {
		console.error("[posting] first account import failed:", e);
		return null;
	});
	return { connection: toInfo(data as Record<string, unknown>, sync?.imported ?? 0), sync };
}

/** A page at the vendor where the person connects more social accounts under this connection. */
export async function publisherConnectUrl(
	supabase: Supabase,
	userId: string,
	connectionId: string,
	opts: { returnUrl: string; platforms?: string[] },
): Promise<string> {
	const connection = await loadConnection(supabase, userId, connectionId);
	if (!connection) throw new PublisherConnectError("invalid", "That connection was not found.", 404);
	const connect = publisherConnect(connection.publisher);
	if (!connect?.connectUrl) throw new PublisherConnectError("invalid", "Accounts for that publisher are connected on its own site.");
	const made = await connect.connectUrl(connection.stored, connection.meta, opts, { userId });
	if (made.meta) {
		await supabase
			.from("publisher_connections")
			.update({ meta: { ...connection.meta, ...made.meta }, updated_at: new Date().toISOString() })
			.eq("id", connectionId);
	}
	return made.url;
}

/**
 * Remove a connection. Its social accounts go with it (they cannot post
 * without the key). Refused while one of them still has a scheduled post at
 * the vendor: that post would go out with nobody able to cancel it here.
 */
export async function removePublisherConnection(
	supabase: Supabase,
	userId: string,
	connectionId: string,
): Promise<{ removed: boolean; livePosts: number }> {
	const { data: accounts } = await supabase
		.from("user_social_connections")
		.select("id")
		.eq("user_id", userId)
		.eq("publisher_connection_id", connectionId);
	const ids = (accounts ?? []).map((a) => a.id as string);
	if (ids.length > 0) {
		const { count, error } = await supabase
			.from("publish_receipts")
			.select("id", { count: "exact", head: true })
			.in("connection_id", ids)
			.in("status", ["pending", "accepted", "unknown"])
			.gt("scheduled_for", new Date().toISOString());
		if (error) throw new Error(error.message);
		if ((count ?? 0) > 0) return { removed: false, livePosts: count ?? 0 };
		const { error: delErr } = await supabase.from("user_social_connections").delete().in("id", ids).eq("user_id", userId);
		if (delErr) throw new Error(delErr.message);
		await socialAccountsChanged(supabase, userId);
	}
	const { data, error } = await supabase.from("publisher_connections").delete().eq("id", connectionId).eq("user_id", userId).select("id");
	if (error) throw new Error(error.message);
	return { removed: (data ?? []).length > 0, livePosts: 0 };
}

/**
 * The context a publisher is called with: who it is for, a scratch cache for
 * the batch, and the person's own credential for an account, read once each.
 */
export function postingContext(supabase: Supabase, userId: string): PublisherContext {
	const cache = new Map<string, unknown>();
	const read = async (connectionId: string): Promise<unknown | null> => {
		const { data: account } = await supabase
			.from("user_social_connections")
			.select("publisher_connection_id, user_id")
			.eq("id", connectionId)
			.maybeSingle();
		const id = account?.publisher_connection_id as string | null | undefined;
		if (!id) return null;
		return (await loadConnection(supabase, account?.user_id as string, id))?.stored ?? null;
	};
	return {
		userId,
		cache,
		credentials(connectionId) {
			if (!connectionId) return Promise.resolve(null);
			const key = `credentials:${connectionId}`;
			if (!cache.has(key)) cache.set(key, read(connectionId));
			return cache.get(key) as Promise<unknown | null>;
		},
	};
}
