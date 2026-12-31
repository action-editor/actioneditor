/**
 * A person's own key for a third-party AI account (HeyGen, Higgsfield), kept on their account:
 * the user_provider_credentials record.
 *
 * The rules, enforced here and not by convention:
 * - One owner. The row is (user_id, provider, connection). No team, pipeline or pool row, and
 *   storage_pool_owner_id is never consulted.
 * - `connection` is '' for a provider's ordinary, single connection (HeyGen, Higgsfield). A
 *   provider that takes several (fRedirect: one per copy of fRedirect) names each one; at most one
 *   per provider is the account's default (`is_default`).
 * - HeyGen, Higgsfield, Apify: an account may keep several keys, each with a name, and one is in use
 *   (lib/keys/named.ts). `connection` left out, everything here reads and writes the one in use, and
 *   a listing leaves out the others unless it is asked for them.
 * - The job's starter is the only user whose key runs it, or whose choice of a shared one does
 *   (lib/keys/shares.ts: the owner's row is then read, for the ordinary connection only). Callers pass the id from the signed
 *   session or from mcp_jobs.user_id, never from a request body.
 * - Keys never leave the server: not to a tab, a box, the desktop bridge, a log or mcp_jobs.args.
 * - The same key may be typed into several accounts by hand; nothing detects or links them.
 *
 * The key is sealed with lib/credentials/seal.ts, bound to `<userId>:<provider>` (and
 * `:<connection>` for a named one): a row copied to another account or connection does not open.
 *
 * The table arrives with a migration that is applied apart from the deploy. Until it exists,
 * reads answer as "not connected" and a save throws `ProviderCredentialsUnavailable`.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ProviderDescriptor } from "@/integrations/define";
import { CredentialsKeyMissing, CredentialsUnreadable, canSeal, open, seal, sealedWithCurrentKey } from "@/lib/credentials/seal";
import { inUse, type KeyRef, keyAad, keyTableOf, type NamedColumns, NamedKeyError, onlyKey, readKeyRow, readKeyRows, removeKeyRow, type SaveAs, saveKeyRow } from "@/lib/keys/named";
import { keyRefFor, keyStillTheirs, peopleNames, stopUsingSharedKey } from "@/lib/keys/shares";
import { type FetchLike, type GeneratorProvider, type ProviderAccount, ProviderError, type ProviderErrorCode, type ProviderSecrets } from "@/lib/generators/types";

/** A connection as a page may see it: never its key. */
export interface ProviderConnectionInfo {
	provider: string;
	/** '' for the ordinary connection; otherwise which of several it is. */
	connection: string;
	/** Picked as the one to use when a request names none. */
	isDefault: boolean;
	/** The last characters of the key, for telling two keys apart ("…a91f"). */
	hint: string;
	/** What the vendor said about the account when the key was last checked. */
	account: ProviderAccount | null;
	status: "ok" | "needs_reconnect";
	lastError: string | null;
	lastVerifiedAt: string | null;
	createdAt: string;
	/** What the person calls it, one of several (lib/keys/named.ts); null without a name. */
	name: string | null;
	/** The account's work runs on it. */
	inUse: boolean;
	/** Set on a key another person shared with the account and it uses: their name. */
	sharedBy?: string;
}

/** Thrown when this install cannot keep keys (no encryption secret), or the table is missing. */
export class ProviderCredentialsUnavailable extends Error {}

const TABLE = "user_provider_credentials";
const PURPOSE = "provider-credentials";
/** Every column a listing reads. The ciphertext is not among them. */
const INFO_COLUMNS = "provider, connection, is_default, hint, account, status, last_error, last_verified_at, created_at";
const MAX_ERROR_CHARS = 300;
/** The longest value one credential field may hold. Vendor keys are well under it. */
export const MAX_SECRET_CHARS = 2000;

type Row = Record<string, unknown> & NamedColumns;
type DbError = { code?: string; message?: string } | null | undefined;

/** Providers whose several keys have names (lib/keys/named.ts). fRedirect keeps its connections its own way. */
const hasNames = (provider: string) => keyTableOf(provider) === TABLE;

/** The table (or one of its columns) is not there yet: the migration has not been applied. */
function tableMissing(error: DbError): boolean {
	if (!error) return false;
	return error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204";
}

function fail(what: string, error: DbError): never {
	throw new Error(`${what}: ${error?.message ?? "database error"}`);
}

/** Only the fields the contract names, so nothing else a vendor returned is ever stored. */
function cleanAccount(raw: unknown): ProviderAccount | null {
	if (!raw || typeof raw !== "object") return null;
	const a = raw as Record<string, unknown>;
	const out: ProviderAccount = {};
	if (typeof a.accountId === "string" && a.accountId) out.accountId = a.accountId.slice(0, 200);
	if (typeof a.label === "string" && a.label) out.label = a.label.slice(0, 200);
	const b = a.balance as { amount?: unknown; unit?: unknown } | null | undefined;
	if (b && typeof b === "object" && typeof b.amount === "number" && Number.isFinite(b.amount) && typeof b.unit === "string") {
		out.balance = { amount: b.amount, unit: b.unit.slice(0, 40) };
	}
	const s = a.spent as { amount?: unknown; unit?: unknown; days?: unknown } | null | undefined;
	if (s && typeof s === "object" && typeof s.amount === "number" && Number.isFinite(s.amount) && typeof s.unit === "string" && typeof s.days === "number" && Number.isFinite(s.days)) {
		out.spent = { amount: s.amount, unit: s.unit.slice(0, 40), days: s.days };
	}
	return out;
}

function toInfo(r: Row): ProviderConnectionInfo {
	return {
		provider: String(r.provider),
		connection: typeof r.connection === "string" ? r.connection : "",
		isDefault: r.is_default === true,
		hint: typeof r.hint === "string" ? r.hint : "",
		account: cleanAccount(r.account),
		status: r.status === "needs_reconnect" ? "needs_reconnect" : "ok",
		lastError: typeof r.last_error === "string" ? r.last_error : null,
		lastVerifiedAt: typeof r.last_verified_at === "string" ? r.last_verified_at : null,
		createdAt: typeof r.created_at === "string" ? r.created_at : "",
		name: r.name ?? null,
		inUse: r.parked !== true,
	};
}

/** "…a91f": the end of the first value typed, and nothing at all of a short one. */
function hintOf(secrets: ProviderSecrets): string {
	const first = Object.values(secrets)[0] ?? "";
	return first.length >= 12 ? `…${first.slice(-4)}` : "…";
}

/** Whether this install can keep a key at all (an encryption secret is set). */
export function providerCredentialsAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return canSeal(env);
}

/** The account's connections. `all`: with the keys it keeps and does not use. */
export async function listProviderConnections(supabase: SupabaseClient, userId: string, opts: { all?: boolean } = {}): Promise<ProviderConnectionInfo[]> {
	const { rows, error } = await readKeyRows<Row>(supabase, TABLE, [userId], null, INFO_COLUMNS);
	if (error) {
		if (tableMissing(error)) return [];
		fail("Could not list provider connections", error);
	}
	const at = (r: Row) => `${r.provider}\n${r.connection ?? ""}`;
	return rows
		.map((r) => ({ at: at(r), info: { ...toInfo(r), inUse: !hasNames(String(r.provider)) || inUse(rows.filter((o) => o.provider === r.provider)) === r } }))
		.sort((a, b) => (a.at < b.at ? -1 : 1))
		.map((r) => r.info)
		.filter((c) => opts.all === true || c.inUse);
}

/** The key that answers: the shared one the person uses, else their own in use. fRedirect's connection is the one named. */
const refFor = async (supabase: SupabaseClient, userId: string, provider: string, connection: string): Promise<KeyRef> => {
	if (!hasNames(provider)) return { ownerId: userId, connection };
	return connection ? { ownerId: userId, connection } : keyRefFor(supabase, userId, provider);
};

/** The key that answers this account's work now, for a job to keep to (`getProviderSecrets` `started`). Null when there is none. */
export async function workingKeyRef(supabase: SupabaseClient, userId: string, provider: string): Promise<KeyRef | null> {
	const ref = await refFor(supabase, userId, provider, "");
	const { row } = await readKeyRow<Row>(supabase, TABLE, ref, provider, "provider, connection");
	return row ? { ownerId: ref.ownerId, connection: row.connection ?? "" } : null;
}

/**
 * The connection that answers this account's work at one provider: a shared one it uses, shown
 * without its owner's hint, account or balance; else its own, or null.
 */
export async function workingProviderConnection(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
	own: ProviderConnectionInfo | null,
): Promise<ProviderConnectionInfo | null> {
	const { ownerId, connection } = await keyRefFor(supabase, userId, provider);
	if (ownerId === userId) return own;
	const theirs = (await listProviderConnections(supabase, ownerId, { all: true })).find((c) => c.provider === provider && c.connection === connection);
	if (!theirs) return own;
	return { ...theirs, inUse: true, hint: "", account: null, isDefault: false, sharedBy: (await peopleNames(supabase, [ownerId])).get(ownerId) ?? "" };
}

/**
 * The acting user's decrypted key for one provider, or null when they have not connected it (or
 * it is marked needs_reconnect). `userId` comes from the session or the job row.
 *
 * Also null when the row cannot be opened here (no encryption secret on this install, or a row
 * sealed with a key it does not hold): the caller says "connect your key", and the row is left
 * as it is, since another install sharing the database may still read it.
 *
 * `started`: the key a job under way was sent with. The vendor knows the job under that key only, so
 * it is used while the person may still use it, whichever key they have chosen since.
 */
export async function getProviderSecrets(supabase: SupabaseClient, actingUserId: string, provider: string, connection = "", started?: KeyRef | null): Promise<ProviderSecrets | null> {
	if (!actingUserId || !provider) return null;
	const ref = (started && (await keyStillTheirs(supabase, actingUserId, provider, started))) || (await refFor(supabase, actingUserId, provider, connection));
	const userId = ref.ownerId;
	const { row, error } = await readKeyRow<Row>(supabase, TABLE, ref, provider, "ciphertext, status");
	if (error) {
		if (tableMissing(error)) return null;
		fail("Could not read the provider connection", error);
	}
	const aad = keyAad(userId, provider, row?.connection ?? connection);
	if (!row || row.status !== "ok" || typeof row.ciphertext !== "string") return null;
	let plain: string;
	try {
		plain = open(PURPOSE, aad, row.ciphertext);
	} catch (e) {
		if (e instanceof CredentialsKeyMissing || e instanceof CredentialsUnreadable) {
			console.warn(`[provider-credentials] the ${provider} key on an account could not be opened: ${e.name}`);
			return null;
		}
		throw e;
	}
	let secrets: ProviderSecrets;
	try {
		const parsed = JSON.parse(plain) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		secrets = {};
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === "string") secrets[k] = v;
	} catch {
		return null;
	}
	// Rotation: a row an older key sealed is sealed again with the current one. Guarded on the
	// ciphertext just read, so a key replaced in the meantime is not put back.
	if (!sealedWithCurrentKey(row.ciphertext)) {
		try {
			await onlyKey(supabase.from(TABLE).update({ ciphertext: seal(PURPOSE, aad, plain) }), userId, provider, row).eq("ciphertext", row.ciphertext);
		} catch {
			// The old key still opens it; the next read tries again.
		}
	}
	return secrets;
}

/**
 * Store a key the adapter has just verified. Replaces the account's earlier key for that provider
 * and connection; whether it is the default is left as it was. `as`: for a provider whose keys have
 * names, which one it replaces, or the name it is added with (lib/keys/named.ts).
 */
export async function saveProviderConnection(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
	secrets: ProviderSecrets,
	account: ProviderAccount,
	connection = "",
	as: SaveAs = {},
): Promise<ProviderConnectionInfo> {
	if (!userId || !provider) throw new Error("A provider connection needs an account and a provider");
	const now = new Date().toISOString();
	const columns = (which: string) => {
		try {
			return {
				ciphertext: seal(PURPOSE, keyAad(userId, provider, which), JSON.stringify(secrets)),
				hint: hintOf(secrets),
				account: cleanAccount(account),
				status: "ok",
				last_error: null,
				last_verified_at: now,
				updated_at: now,
			};
		} catch (e) {
			if (e instanceof CredentialsKeyMissing) throw new ProviderCredentialsUnavailable(e.message);
			throw e;
		}
	};
	if (hasNames(provider)) {
		let saved: { connection: string; inUse: boolean };
		try {
			saved = await saveKeyRow(supabase, TABLE, userId, provider, as, columns);
		} catch (e) {
			if (tableMissing(e as DbError)) throw new ProviderCredentialsUnavailable("The provider credentials table has not been created yet");
			throw e;
		}
		// A key of one's own is saved to be used, unless the person said not to: work stops running on a shared one.
		if (saved.inUse && as.connection === undefined && as.use !== false) await stopUsingSharedKey(supabase, userId, provider);
		const made = (await listProviderConnections(supabase, userId, { all: true })).find((c) => c.provider === provider && c.connection === saved.connection);
		if (!made) throw new Error("Could not read the provider connection that was just saved");
		return made;
	}
	const { data, error } = await supabase
		.from(TABLE)
		.upsert({ user_id: userId, provider, connection, ...columns(connection) }, { onConflict: "user_id,provider,connection" })
		.select(INFO_COLUMNS)
		.single();
	if (error) {
		if (tableMissing(error)) throw new ProviderCredentialsUnavailable("The provider credentials table has not been created yet");
		fail("Could not save the provider connection", error);
	}
	return toInfo(data as unknown as Row);
}

/** `connection` left out: the key in use (for fRedirect, its ordinary connection). */
export async function deleteProviderConnection(supabase: SupabaseClient, userId: string, provider: string, connection: string | null = null): Promise<void> {
	const { error } = await removeKeyRow(supabase, TABLE, userId, provider, hasNames(provider) ? connection : (connection ?? ""));
	if (error && !tableMissing(error)) fail("Could not remove the provider connection", error);
}

/** The vendor refused the key during real work: say so on the card until the person reconnects. */
export async function markProviderNeedsReconnect(supabase: SupabaseClient, actingUserId: string, provider: string, error: string, connection = "", started?: KeyRef | null): Promise<void> {
	const ref = (started && (await keyStillTheirs(supabase, actingUserId, provider, started))) || (await refFor(supabase, actingUserId, provider, connection));
	const { row } = await readKeyRow<Row>(supabase, TABLE, ref, provider, "provider, connection");
	if (!row) return;
	const { error: dbError } = await onlyKey(
		supabase.from(TABLE).update({ status: "needs_reconnect", last_error: String(error ?? "").slice(0, MAX_ERROR_CHARS), updated_at: new Date().toISOString() }),
		ref.ownerId,
		provider,
		row,
	);
	if (dbError && !tableMissing(dbError)) fail("Could not mark the provider connection", dbError);
}

/**
 * A fresh verify succeeded (or a balance was read): keep what the vendor said. A row marked
 * needs_reconnect stays marked: only typing the key again clears it.
 */
export async function recordProviderVerified(supabase: SupabaseClient, userId: string, provider: string, account: ProviderAccount, connection = ""): Promise<void> {
	const now = new Date().toISOString();
	const { error } = await supabase
		.from(TABLE)
		.update({ account: cleanAccount(account), last_verified_at: now, updated_at: now })
		.eq("user_id", userId)
		.eq("provider", provider)
		.eq("connection", connection)
		.eq("status", "ok");
	if (error && !tableMissing(error)) fail("Could not update the provider connection", error);
}

/**
 * Make one of an account's connections to a provider its default, and none of the others. False
 * when the account has no such connection (nothing is changed then).
 */
export async function setDefaultProviderConnection(supabase: SupabaseClient, userId: string, provider: string, connection: string): Promise<boolean> {
	const { data, error } = await supabase.from(TABLE).select("connection").eq("user_id", userId).eq("provider", provider).eq("connection", connection).maybeSingle();
	if (error) {
		if (tableMissing(error)) return false;
		fail("Could not read the provider connection", error);
	}
	if (!data) return false;
	const now = new Date().toISOString();
	const cleared = await supabase.from(TABLE).update({ is_default: false, updated_at: now }).eq("user_id", userId).eq("provider", provider).eq("is_default", true);
	if (cleared.error) fail("Could not update the provider connection", cleared.error);
	const set = await supabase.from(TABLE).update({ is_default: true, updated_at: now }).eq("user_id", userId).eq("provider", provider).eq("connection", connection);
	if (set.error) fail("Could not update the provider connection", set.error);
	return true;
}

// ── Connecting (PUT /api/user/provider-credentials) ──────────────────────────

/** The HTTP status a vendor failure is answered with, wherever a route passes one on. */
export function providerErrorStatus(code: ProviderErrorCode): number {
	switch (code) {
		case "bad_key":
		case "invalid_request":
		case "unsupported":
			return 400;
		case "no_credit":
			return 402;
		case "not_found":
			return 404;
		case "rate_limited":
			return 429;
		case "unavailable":
			return 502;
	}
}

/**
 * What a person typed, checked against the manifest's fields: every field present, a string,
 * not empty, and nothing the manifest does not name. Returns the trimmed values in the
 * manifest's order, or a sentence saying what is wrong.
 */
export function parseProviderSecrets(descriptor: Pick<ProviderDescriptor, "credentialFields">, raw: unknown): ProviderSecrets | string {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "Enter your key.";
	const given = raw as Record<string, unknown>;
	const known = new Set(descriptor.credentialFields.map((f) => f.key));
	for (const key of Object.keys(given)) if (!known.has(key)) return "That is not a field this account takes.";
	const out: ProviderSecrets = {};
	for (const field of descriptor.credentialFields) {
		const value = given[field.key];
		if (typeof value !== "string" || !value.trim()) return `Enter your ${field.label}.`;
		const trimmed = value.trim();
		if (trimmed.length > MAX_SECRET_CHARS) return `That ${field.label} is too long.`;
		if (/[\r\n\0]/.test(trimmed)) return `That ${field.label} has a line break in it.`;
		out[field.key] = trimmed;
	}
	return out;
}

/** A vendor's message with anything the person typed taken out, in case the vendor echoed it. */
function withoutSecrets(message: string, secrets: ProviderSecrets): string {
	let out = message;
	for (const value of Object.values(secrets)) if (value.length >= 4) out = out.split(value).join("…");
	return out.slice(0, MAX_ERROR_CHARS);
}

export type ConnectProviderResult =
	| { status: 200; body: { connection: ProviderConnectionInfo } }
	| { status: number; body: { error: string; code: string } };

/**
 * Check what was typed, ask the vendor whether the key works, and only then keep it. Nothing is
 * stored for a key the vendor refused or could not be asked about. The answer never carries the key.
 */
export async function connectProvider(
	supabase: SupabaseClient,
	userId: string,
	provider: { descriptor: Pick<ProviderDescriptor, "credentialFields">; adapter: Pick<GeneratorProvider, "id" | "verify"> },
	rawSecrets: unknown,
	fetchImpl?: FetchLike,
	as: SaveAs = {},
): Promise<ConnectProviderResult> {
	const secrets = parseProviderSecrets(provider.descriptor, rawSecrets);
	if (typeof secrets === "string") return { status: 400, body: { error: secrets, code: "invalid_request" } };
	// Before the vendor is asked: a key this install cannot keep is not sent anywhere.
	if (!providerCredentialsAvailable()) {
		return { status: 503, body: { error: "Keys cannot be kept on this install yet.", code: "unavailable" } };
	}
	let account: ProviderAccount;
	try {
		account = await provider.adapter.verify(secrets, fetchImpl);
	} catch (e) {
		if (e instanceof ProviderError) {
			const error = e.code === "bad_key" ? "That key was refused. Check it and try again." : withoutSecrets(e.message, secrets);
			return { status: providerErrorStatus(e.code), body: { error, code: e.code } };
		}
		console.error(`[provider-credentials] ${provider.adapter.id} verify failed:`, e instanceof Error ? e.name : "error");
		return { status: 502, body: { error: "The key could not be checked just now. Try again.", code: "unavailable" } };
	}
	try {
		const connection = await saveProviderConnection(supabase, userId, provider.adapter.id, secrets, account, "", as);
		return { status: 200, body: { connection } };
	} catch (e) {
		if (e instanceof NamedKeyError) return { status: e.status, body: { error: e.message, code: "invalid_request" } };
		if (e instanceof ProviderCredentialsUnavailable) {
			return { status: 503, body: { error: "Keys cannot be kept on this install yet.", code: "unavailable" } };
		}
		throw e;
	}
}
