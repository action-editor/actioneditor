/**
 * Account connections to storage providers: the storage_connections record.
 * A person's own Dropbox or
 * Google Drive sign-in, AWS keys or a role for S3 buckets that are not
 * public, or Hugging Face S3 keys for their buckets.
 *
 * Core owns the record and the rules: it encrypts what a plugin's `connect`
 * hands it, lists and removes connections, and asks the plugin for a working
 * credential when a link is read, keeping a refreshed one and marking a
 * connection the provider refuses for good. The plugin (integrations/<id>)
 * owns everything that knows the provider.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isLegacyV1, openLegacyV1, sealLegacyV1 } from "@/lib/credentials/legacy-v1";
import { CredentialsKeyMissing, open as openSealed, seal, sealedWithCurrentKey } from "@/lib/credentials/seal";
import type { ProviderCredentials, ShareProvider } from "@/lib/storage/providers";
import { type NewStorageConnection, type StorageConnect, StorageConnectError } from "@/lib/storage/providers/connect";
import type { StorageConnectOption } from "@/lib/storage/providers/definition";
import { storageRegistry } from "@/lib/storage/registry";

export type { StorageConnectOption } from "@/lib/storage/providers/definition";

type Supabase = SupabaseClient;

/**
 * Every plugin that can connect an account, in the order Settings lists them:
 * read from the storage registry (lib/storage/registry.ts).
 */
export function allStorageConnects(): readonly StorageConnect[] {
	return storageRegistry.connects();
}

/** The plugin's connect, when the plugin is present here (STORAGE_PROVIDERS). */
export function storageConnect(provider: ShareProvider): StorageConnect | null {
	return storageRegistry.connect(provider);
}

// ── Stored credentials ───────────────────────────────────────────────────────

/** seal.ts purpose of this store; also the label of its older `v1.` key. */
const CREDENTIALS_PURPOSE = "storage-connection";

function notConfigured(): StorageConnectError {
	return new StorageConnectError("not_configured", "This site is missing the secret that storage connections are kept with.");
}

/**
 * The row a stored credential is bound to: `<userId>:<provider>:<accountId>`,
 * the columns that make a storage_connections row unique (its id is not known
 * before the upsert). A credential copied into another row does not open.
 */
export function storageCredentialsAad(userId: string, provider: string, accountId: string): string {
	return `${userId}:${provider}:${accountId}`;
}

/**
 * Encrypt a credential for one row (lib/credentials/seal.ts, `v2.`). With no
 * `aad` it writes the older unbound `v1.` form: only for callers not yet
 * passing their row (lib/posting/connections.ts); this store always passes it.
 */
export function encryptStoredCredentials(stored: unknown, aad?: string): string {
	const plain = JSON.stringify(stored);
	if (aad === undefined) {
		const secret = process.env.GHL_SHARED_SECRET;
		if (!secret) throw notConfigured();
		return sealLegacyV1(CREDENTIALS_PURPOSE, plain, secret);
	}
	try {
		return seal(CREDENTIALS_PURPOSE, aad, plain);
	} catch (e) {
		if (e instanceof CredentialsKeyMissing) throw notConfigured();
		throw e;
	}
}

/**
 * Decrypt a stored credential: a `v2.` value only for the row it was sealed
 * for (`aad`), an older `v1.` value as before (it is sealed again, bound, the
 * next time the row is written).
 */
export function decryptStoredCredentials(ciphertext: string, aad?: string): unknown {
	if (isLegacyV1(ciphertext)) {
		const secret = process.env.GHL_SHARED_SECRET;
		if (!secret) throw notConfigured();
		return JSON.parse(openLegacyV1(CREDENTIALS_PURPOSE, ciphertext, secret));
	}
	if (aad === undefined) throw new Error("Unrecognized stored credentials");
	try {
		return JSON.parse(openSealed(CREDENTIALS_PURPOSE, aad, ciphertext));
	} catch (e) {
		if (e instanceof CredentialsKeyMissing) throw notConfigured();
		throw e;
	}
}

// ── The record ───────────────────────────────────────────────────────────────

/** A connection as a page may see it: never its credentials. */
export interface StorageConnectionInfo {
	id: string;
	provider: ShareProvider;
	label: string;
	displayName: string;
	method: "oauth" | "keys" | "role";
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	createdAt: string;
}

const INFO_COLUMNS = "id, provider, display_name, method, status, last_error, created_at";

function toInfo(r: Record<string, unknown>): StorageConnectionInfo {
	const provider = r.provider as ShareProvider;
	return {
		id: r.id as string,
		provider,
		label: storageRegistry.label(provider),
		displayName: (r.display_name as string | null) || storageRegistry.label(provider),
		method: r.method as StorageConnectionInfo["method"],
		status: r.status === "needs_reconnect" ? "needs_reconnect" : "ok",
		lastError: (r.last_error as string | null) ?? null,
		createdAt: r.created_at as string,
	};
}

/** The person's connections. */
export async function listStorageConnections(supabase: Supabase, userId: string): Promise<StorageConnectionInfo[]> {
	const { data, error } = await supabase
		.from("storage_connections")
		.select(INFO_COLUMNS)
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (error) throw new Error(error.message);
	return (data ?? []).map((r) => toInfo(r as Record<string, unknown>));
}

/** Store a connection a plugin made. Connecting the same provider account again replaces it. */
export async function saveStorageConnection(
	supabase: Supabase,
	userId: string,
	provider: ShareProvider,
	connection: NewStorageConnection,
): Promise<StorageConnectionInfo> {
	const { data, error } = await supabase
		.from("storage_connections")
		.upsert(
			{
				user_id: userId,
				provider,
				account_id: connection.accountId,
				display_name: connection.displayName.slice(0, 200),
				method: connection.method,
				credentials_ciphertext: encryptStoredCredentials(
					connection.stored,
					storageCredentialsAad(userId, provider, connection.accountId),
				),
				scopes: connection.scopes,
				...(connection.accountLogin !== undefined ? { account_login: connection.accountLogin?.slice(0, 320) ?? null } : {}),
				status: "ok",
				last_error: null,
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,provider,account_id" },
		)
		.select(INFO_COLUMNS)
		.single();
	if (error || !data) throw new Error(`Could not save the connection: ${error?.message ?? "no row"}`);
	return toInfo(data as Record<string, unknown>);
}

/** A connection from what the person typed (S3 keys or a role), checked by the plugin first. */
export async function createStorageConnection(
	supabase: Supabase,
	userId: string,
	provider: ShareProvider,
	input: Record<string, unknown>,
): Promise<StorageConnectionInfo> {
	const connect = storageConnect(provider);
	if (!connect?.fromInput) throw new StorageConnectError("invalid", "That provider is connected by signing in, not by typing keys.");
	return saveStorageConnection(supabase, userId, provider, await connect.fromInput(input, { userId }));
}

/** False when the connection is not the person's. Links read with it stay, and say what to reconnect. */
export async function removeStorageConnection(supabase: Supabase, userId: string, id: string): Promise<boolean> {
	const { data, error } = await supabase
		.from("storage_connections")
		.delete()
		.eq("id", id)
		.eq("user_id", userId)
		.select("id, provider, account_id, credentials_ciphertext");
	if (error) throw new Error(error.message);
	const removed = (data ?? [])[0] as Record<string, unknown> | undefined;
	if (!removed) return false;
	await revokeIfUnused(supabase, userId, removed);
	return true;
}

/**
 * After a removal, tell the provider to forget the sign-in (Google Drive), but
 * only when no other connection, the person's or anyone else's, uses that same
 * account: revoking ends the whole grant for this app, so it would cut off a
 * teammate who connected the same Google account. Best effort: a failure here
 * never stops the removal.
 */
async function revokeIfUnused(supabase: Supabase, userId: string, row: Record<string, unknown>): Promise<void> {
	const provider = row.provider as ShareProvider;
	const accountId = String(row.account_id ?? "");
	const connect = storageConnect(provider);
	if (!connect?.revoke || !accountId || typeof row.credentials_ciphertext !== "string") return;
	try {
		const { data: others } = await supabase
			.from("storage_connections")
			.select("id")
			.eq("provider", provider)
			.eq("account_id", accountId)
			.limit(1);
		if ((others ?? []).length > 0) return;
		const stored = decryptStoredCredentials(row.credentials_ciphertext, storageCredentialsAad(userId, provider, accountId));
		await connect.revoke(stored);
	} catch (e) {
		console.warn("[storage-connections] revoke after removal failed:", e instanceof Error ? e.message : e);
	}
}

/**
 * What Settings offers: each present plugin that connects accounts, the ways
 * it can here, and what its forms show (the definition's `ui` and `capabilities`).
 */
export async function storageConnectOptions(userId: string): Promise<StorageConnectOption[]> {
	return storageRegistry.connectOptions({ userId });
}

// ── Credentials at use ───────────────────────────────────────────────────────

export interface ConnectionCredentials {
	connectionId: string;
	creds: ProviderCredentials;
}

/**
 * Working credentials from the person's connections to one provider, the
 * preferred connection first, then the most recently used. A connection the
 * provider refuses for good is marked needs_reconnect and skipped; a refreshed
 * token is kept. Empty when they have none that works.
 */
export async function storageConnectionCredentials(
	supabase: Supabase,
	userId: string,
	provider: ShareProvider,
	opts: CredentialOptions = {},
): Promise<ConnectionCredentials[]> {
	const connect = storageConnect(provider);
	if (!connect) return [];
	return connectionCredentialsWith(connect, supabase, userId, opts);
}

export interface CredentialOptions {
	/** Tried first, and tried even when marked for reconnecting. */
	preferId?: string | null;
	/** Only this connection. */
	onlyId?: string | null;
	limit?: number;
}

/**
 * As storageConnectionCredentials, with the plugin's connect given: for a
 * plugin's own routes, which work whether or not STORAGE_PROVIDERS lists it.
 *
 * Several requests may renew one connection at once. A provider that spends
 * its refresh token on each renewal (Dropbox may), so the first renewal wins and the rest are refused:
 * a refused renewal reads the row again and, when another request already
 * stored a new credential, uses that one. Only a refusal of the credential the
 * row still holds marks it for reconnecting. A renewal is stored only over the
 * credential it started from, so a slower request never overwrites a newer one.
 */
export async function connectionCredentialsWith(
	connect: StorageConnect,
	supabase: Supabase,
	userId: string,
	opts: CredentialOptions = {},
): Promise<ConnectionCredentials[]> {
	let q = supabase
		.from("storage_connections")
		.select("id, account_id, credentials_ciphertext, status")
		.eq("user_id", userId)
		.eq("provider", connect.provider);
	if (opts.onlyId) q = q.eq("id", opts.onlyId);
	const { data } = await q.order("updated_at", { ascending: false }).limit(20);
	const named = opts.onlyId ?? opts.preferId;
	const rows = [...(data ?? [])].sort((a, b) => Number(b.id === named) - Number(a.id === named));
	const out: ConnectionCredentials[] = [];
	for (const first of rows) {
		if (out.length >= (opts.limit ?? 5)) break;
		// A connection marked for reconnecting is tried again only when it is named.
		if (first.status === "needs_reconnect" && first.id !== named) continue;
		let row = first;
		const aad = storageCredentialsAad(userId, connect.provider, String(first.account_id ?? ""));
		try {
			let got: Awaited<ReturnType<StorageConnect["credentials"]>>;
			let opened: unknown;
			try {
				opened = decryptStoredCredentials(row.credentials_ciphertext as string, aad);
				got = await connect.credentials(opened, { userId });
			} catch (e) {
				if (!(e instanceof StorageConnectError && e.code === "needs_reconnect")) throw e;
				const { data: now } = await supabase
					.from("storage_connections")
					.select("id, account_id, credentials_ciphertext, status")
					.eq("id", row.id)
					.maybeSingle();
				if (!now || now.credentials_ciphertext === row.credentials_ciphertext) throw e;
				row = now;
				opened = decryptStoredCredentials(row.credentials_ciphertext as string, aad);
				got = await connect.credentials(opened, { userId });
			}
			// An older unbound `v1.` value, or one an older key sealed, is sealed again for this row.
			const ct = row.credentials_ciphertext as string;
			const reseal = got.stored === undefined && (isLegacyV1(ct) || !sealedWithCurrentKey(ct));
			if (got.stored !== undefined || row.status !== "ok" || reseal) {
				const next = got.stored !== undefined ? got.stored : reseal ? opened : undefined;
				await supabase
					.from("storage_connections")
					.update({
						...(next !== undefined ? { credentials_ciphertext: encryptStoredCredentials(next, aad) } : {}),
						status: "ok",
						last_error: null,
						updated_at: new Date().toISOString(),
					})
					.eq("id", row.id)
					.eq("credentials_ciphertext", row.credentials_ciphertext);
			}
			out.push({ connectionId: row.id as string, creds: got.creds });
		} catch (e) {
			const refused = e instanceof StorageConnectError && e.code === "needs_reconnect";
			if (!refused) console.error(`[storage] ${connect.provider} connection ${row.id} could not be renewed:`, e);
			await supabase
				.from("storage_connections")
				.update({
					...(refused ? { status: "needs_reconnect" } : {}),
					last_error: (e instanceof Error ? e.message : String(e)).slice(0, 500),
				})
				.eq("id", row.id)
				.eq("credentials_ciphertext", row.credentials_ciphertext);
		}
	}
	return out;
}

/** A path on this site to return to after a provider's sign-in: never another site. */
export function safeReturnPath(value: string | null | undefined, fallback = "/app/settings"): string {
	const v = (value ?? "").trim();
	return /^\/(?![/\\])[^\s]*$/.test(v) ? v : fallback;
}

// ── Connections a destination can write with ────────────────────────────────

/** The person's connections a destination may name. */
export async function destinationConnections(supabase: Supabase, userId: string): Promise<StorageConnectionInfo[]> {
	return listStorageConnections(supabase, userId);
}

/** Which provider one of the person's connections is on; null when it is not theirs. */
export async function destinationConnectionProvider(supabase: Supabase, userId: string, connectionId: string): Promise<ShareProvider | null> {
	if (!/^[0-9a-f-]{36}$/i.test(connectionId)) return null;
	const { data } = await supabase.from("storage_connections").select("provider").eq("id", connectionId).eq("user_id", userId).maybeSingle();
	return data ? (data.provider as ShareProvider) : null;
}

/** Working credentials for a destination: storageConnectionCredentials. */
export async function destinationCredentials(
	supabase: Supabase,
	userId: string,
	provider: ShareProvider,
	opts: CredentialOptions = {},
): Promise<ConnectionCredentials[]> {
	return storageConnectionCredentials(supabase, userId, provider, opts);
}
