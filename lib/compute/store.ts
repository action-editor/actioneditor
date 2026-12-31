/**
 * Compute connections kept on the account: the
 * `compute_connections` table. The device-only kind lives in the browser vault instead
 * (lib/compute/device.ts) and never reaches this file.
 *
 * The rules, as for provider keys (lib/credentials/provider-credentials.ts):
 * - One owner: (user_id, provider). The id comes from the session or the job row, never a body.
 *   A Hugging Face sign-in may be shared (lib/keys/shares.ts): only `workingHuggingFace` reads it.
 * - Secrets never leave the server: not to a tab, a box, a log or mcp_jobs.args. A page sees
 *   the provider, the method, the non-secret fields, a hint and what the provider said.
 * - Sealed with lib/credentials/seal.ts, bound to "<userId>:<provider>" (and the key's connection).
 * - An account may keep several keys at a provider, each with a name; one is in use
 *   (lib/keys/named.ts). `listComputeConnections` gives that one for each provider, and everything
 *   here acts on it unless a connection is named.
 *
 * Until the migration is applied, reads answer "not connected" and a save throws
 * `ComputeConnectionsUnavailable`.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { canSeal, open, seal } from "@/lib/credentials/seal";
import { inUse, keyAad, type KeyRef, type NamedColumns, onlyKey, pickKey, readKeyRow, readKeyRows, removeKeyRow, type SaveAs, saveKeyRow, chooseKey } from "@/lib/keys/named";
import { keyRefFor, stopUsingSharedKey } from "@/lib/keys/shares";
import { type HfTokens, refreshHfToken } from "./hf-oauth";
import { ensureHfKeepBucket } from "./hf-bucket";
import { HF_KEEP_SCOPE, hfCanKeepCopy, hfKeepBucketName } from "./hf-studio";
import {
	checkComputeKey,
	checkHuggingFaceToken,
	COMPUTE_PROVIDER_INFO,
	type ComputeAccount,
	type ComputeMethod,
	type ComputeProviderId,
	isComputeProviderId,
	keyHint,
	readKeyFields,
} from "./providers";

const TABLE = "compute_connections";
const PURPOSE = "compute-connections";
const INFO_COLUMNS = "provider, method, fields, hint, account, scopes, expires_at, status, last_error, last_verified_at, monthly_cap_usd, created_at";

/** A connection as a page may see it. */
export interface ComputeConnectionInfo {
	provider: ComputeProviderId;
	method: ComputeMethod;
	/** The values that are not secret (an AWS access key id, a region, a Modal token id). */
	fields: Record<string, string>;
	hint: string;
	account: ComputeAccount | null;
	scopes: string[];
	expiresAt: string | null;
	/** unchecked: kept, checked on its first job (a provider with no plain way to ask). */
	status: "ok" | "unchecked" | "needs_reconnect";
	lastError: string | null;
	lastVerifiedAt: string | null;
	monthlyCapUsd: number | null;
	createdAt: string;
	/** Which of the account's keys at this provider it is, what it is called, and whether it is the one in use. */
	connection: string;
	name: string | null;
	inUse: boolean;
}

/** What a job runs with. */
export interface ComputeSecrets {
	provider: ComputeProviderId;
	method: ComputeMethod;
	fields: Record<string, string>;
	secrets: Record<string, string>;
}

export class ComputeConnectionsUnavailable extends Error {}

type Row = Record<string, unknown> & NamedColumns;
type DbError = { code?: string; message?: string } | null | undefined;
type FetchLike = typeof fetch;

function tableMissing(error: DbError): boolean {
	return !!error && (error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || error.code === "PGRST204");
}

function stringRecord(raw: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
	return out;
}

function toInfo(r: Row): ComputeConnectionInfo {
	const account = r.account && typeof r.account === "object" ? (r.account as Record<string, unknown>) : null;
	return {
		provider: r.provider as ComputeProviderId,
		method: (r.method as ComputeMethod) ?? "key",
		fields: stringRecord(r.fields),
		hint: typeof r.hint === "string" ? r.hint : "",
		account: account && typeof account.name === "string" ? { name: account.name, ...(typeof account.id === "string" ? { id: account.id } : {}) } : null,
		scopes: Array.isArray(r.scopes) ? (r.scopes as unknown[]).filter((s): s is string => typeof s === "string") : [],
		expiresAt: typeof r.expires_at === "string" ? r.expires_at : null,
		status: r.status === "needs_reconnect" ? "needs_reconnect" : r.status === "unchecked" ? "unchecked" : "ok",
		lastError: typeof r.last_error === "string" ? r.last_error : null,
		lastVerifiedAt: typeof r.last_verified_at === "string" ? r.last_verified_at : null,
		monthlyCapUsd: r.monthly_cap_usd == null ? null : Number(r.monthly_cap_usd),
		createdAt: typeof r.created_at === "string" ? r.created_at : "",
		connection: r.connection ?? "",
		name: r.name ?? null,
		inUse: r.parked !== true,
	};
}

/** Whether this install can keep a secret at all. */
export function computeConnectionsAvailable(env: Record<string, string | undefined> = process.env): boolean {
	return canSeal(env);
}

/** Every key the account keeps, in use or not. */
export async function listAllComputeConnections(supabase: SupabaseClient, userId: string): Promise<ComputeConnectionInfo[]> {
	const { rows, error } = await readKeyRows<Row>(supabase, TABLE, [userId], null, INFO_COLUMNS);
	if (error) {
		if (tableMissing(error)) return [];
		throw new Error(`Could not list compute connections: ${error.message ?? "database error"}`);
	}
	const known = rows.filter((r) => isComputeProviderId(r.provider)).sort((a, b) => (String(a.provider) < String(b.provider) ? -1 : 1));
	return known.map((r) => ({ ...toInfo(r), inUse: inUse(known.filter((k) => k.provider === r.provider)) === r }));
}

/** The key in use at each provider. */
export async function listComputeConnections(supabase: SupabaseClient, userId: string): Promise<ComputeConnectionInfo[]> {
	return (await listAllComputeConnections(supabase, userId)).filter((c) => c.inUse);
}

async function keep(supabase: SupabaseClient, userId: string, provider: ComputeProviderId, as: SaveAs, secrets: Record<string, string>, row: Row): Promise<ComputeConnectionInfo> {
	if (!canSeal()) throw new ComputeConnectionsUnavailable("This site cannot keep keys: CREDENTIALS_KEY is not set.");
	let saved: { connection: string; inUse: boolean };
	try {
		saved = await saveKeyRow(supabase, TABLE, userId, provider, as, (connection) => ({
			...row,
			ciphertext: seal(PURPOSE, keyAad(userId, provider, connection), JSON.stringify(secrets)),
			updated_at: new Date().toISOString(),
		}));
	} catch (e) {
		if (tableMissing(e as DbError)) throw new ComputeConnectionsUnavailable("Compute connections are not set up on this site yet.");
		throw e;
	}
	// A key of one's own is saved to be used, unless the person said not to: work stops running on a shared one.
	if (saved.inUse && as.connection === undefined && as.use !== false) await stopUsingSharedKey(supabase, userId, provider);
	const made = (await listAllComputeConnections(supabase, userId)).find((c) => c.provider === provider && c.connection === saved.connection);
	if (!made) throw new Error("Could not read the connection that was just kept");
	return made;
}

/**
 * The Hugging Face account a person's generation jobs run on: a shared one they use, else their
 * own. `ownerId` differs from `userId` for a shared one; nothing else of the owner's is read.
 */
export async function workingHuggingFace(supabase: SupabaseClient, userId: string): Promise<{ ownerId: string; status: ComputeConnectionInfo["status"] } | null> {
	const { ownerId, connection } = await keyRefFor(supabase, userId, "huggingface");
	const found = (await listAllComputeConnections(supabase, ownerId)).find((c) => c.provider === "huggingface" && (connection === null ? c.inUse : c.connection === connection));
	return found ? { ownerId, status: found.status } : null;
}

export type SaveResult = { status: number; body: { connection: ComputeConnectionInfo } | { error: string; code: string; field?: string } };

/** A pasted key: shape-checked, asked of the provider where it can be, then sealed. */
export async function saveComputeKey(
	supabase: SupabaseClient,
	userId: string,
	provider: ComputeProviderId,
	input: unknown,
	fetchImpl: FetchLike = fetch,
	as: SaveAs = {},
): Promise<SaveResult> {
	const info = COMPUTE_PROVIDER_INFO[provider];
	const read = readKeyFields(provider, input);
	if (!read.ok) {
		const field = info.keyFields.find((f) => f.name === read.field);
		return { status: 400, body: { error: `Check the ${field?.label ?? read.field}: it is missing or not in the shape ${info.label} uses.`, code: "invalid_field", field: read.field } };
	}
	const check = await checkComputeKey(provider, read.values, fetchImpl);
	if (!check.ok) return { status: check.reason === "refused" ? 422 : 502, body: { error: check.message, code: check.reason } };
	const secrets: Record<string, string> = {};
	const fields: Record<string, string> = {};
	for (const f of info.keyFields) {
		const v = read.values[f.name];
		if (v === undefined) continue;
		(f.secret ? secrets : fields)[f.name] = v;
	}
	const now = new Date().toISOString();
	const connection = await keep(supabase, userId, provider, as, secrets, {
		method: "key",
		fields,
		hint: keyHint(provider, read.values),
		account: check.account,
		scopes: [],
		expires_at: null,
		status: check.checked ? "ok" : "unchecked",
		last_error: null,
		last_verified_at: check.checked ? now : null,
	});
	return { status: 200, body: { connection } };
}

/**
 * Hugging Face tokens from the tab's OAuth sign-in, kept on the account. The access token is
 * asked of Hugging Face first, so a token from somewhere else is not kept under this person.
 *
 * Signing in to an account that is kept here already renews that key; to another one, it is added
 * beside it, named after the account unless the person gave a name.
 */
export async function saveHuggingFaceOAuth(
	supabase: SupabaseClient,
	userId: string,
	tokens: HfTokens,
	fetchImpl: FetchLike = fetch,
	as: SaveAs = {},
): Promise<SaveResult> {
	const check = await checkHuggingFaceToken(tokens.accessToken, fetchImpl);
	if (!check.ok) return { status: check.reason === "refused" ? 422 : 502, body: { error: check.message, code: check.reason } };
	const secrets: Record<string, string> = { accessToken: tokens.accessToken };
	if (tokens.refreshToken) secrets.refreshToken = tokens.refreshToken;
	// "Keep a copy in my bucket" and its bucket survive signing in again as the same person; a sign-in
	// that no longer grants creating repositories turns keeping off (the bucket name stays for later).
	const { rows: before } = await readKeyRows<Row>(supabase, TABLE, [userId], "huggingface", "method, fields, account");
	const samePerson = before.filter((r) => check.account?.name && (r.account as { name?: unknown } | null)?.name === check.account.name);
	const renewed = pickKey(before, as.connection ?? null);
	const same = as.connection !== undefined ? samePerson.find((r) => r === renewed) : (samePerson.find((r) => r === renewed) ?? samePerson[0]);
	const kept = stringRecord(same?.fields);
	// Before the migration there is one: a sign-in to another account takes its place, as it always did.
	const several = before.every((r) => typeof r.connection === "string");
	const place: SaveAs =
		as.connection !== undefined ? as : same ? { connection: same.connection ?? "" } : before.length && several ? { name: as.name || check.account?.name || "", use: as.use } : as.name ? as : {};
	const fields: Record<string, string> = {};
	if (kept.bucket) fields.bucket = kept.bucket;
	if (kept.keepCopy === "1" && tokens.scopes.includes(HF_KEEP_SCOPE)) fields.keepCopy = "1";
	const connection = await keep(supabase, userId, "huggingface", place, secrets, {
		method: "oauth",
		fields,
		hint: "",
		account: check.account,
		scopes: tokens.scopes.slice(0, 20),
		expires_at: tokens.expiresAt ? new Date(tokens.expiresAt).toISOString() : null,
		status: "ok",
		last_error: null,
		last_verified_at: new Date().toISOString(),
	});
	// Signed in again from the form that adds a key: it is meant to be used, whichever was until now.
	if (same && as.connection === undefined && as.use !== false) {
		if (!connection.inUse) await chooseKey(supabase, userId, "huggingface", connection.connection);
		await stopUsingSharedKey(supabase, userId, "huggingface");
		return { status: 200, body: { connection: { ...connection, inUse: true } } };
	}
	return { status: 200, body: { connection } };
}

/** Refresh this long before the token runs out. */
const REFRESH_EARLY_MS = 5 * 60_000;

/**
 * The acting user's secrets for one provider, for a job. Null when not connected, marked
 * needs_reconnect, or unreadable here. An OAuth token close to running out is refreshed first
 * with the site's Hugging Face client id; a refresh Hugging Face refuses marks the row
 * needs_reconnect, so the person's jobs move to their next runner (D4).
 */
export async function getComputeSecrets(
	supabase: SupabaseClient,
	userId: string,
	provider: ComputeProviderId,
	/** `connection`: which of the account's keys; left out, the one in use. */
	opts: { hfClientId?: string | null; fetchImpl?: FetchLike; now?: number; connection?: string | null } = {},
): Promise<ComputeSecrets | null> {
	const ref: KeyRef = { ownerId: userId, connection: opts.connection ?? null };
	const { row, error } = await readKeyRow<Row>(supabase, TABLE, ref, provider, "method, ciphertext, fields, expires_at, status");
	if (error) {
		if (tableMissing(error)) return null;
		throw new Error(`Could not read the connection: ${error.message ?? "database error"}`);
	}
	if (!row || row.status === "needs_reconnect" || typeof row.ciphertext !== "string") return null;
	let secrets: Record<string, string>;
	try {
		secrets = stringRecord(JSON.parse(open(PURPOSE, keyAad(userId, provider, row.connection ?? ""), row.ciphertext)));
	} catch {
		return null;
	}
	const method = row.method as ComputeMethod;
	const expiresAt = typeof row.expires_at === "string" ? Date.parse(row.expires_at) : Number.NaN;
	const now = opts.now ?? Date.now();
	if (provider === "huggingface" && method === "oauth" && Number.isFinite(expiresAt) && expiresAt - REFRESH_EARLY_MS < now) {
		if (!secrets.refreshToken || !opts.hfClientId) {
			if (expiresAt < now) {
				await markNeedsReconnect(supabase, userId, provider, row, "The Hugging Face sign-in ran out. Connect again.");
				return null;
			}
		} else {
			try {
				const fresh = await refreshHfToken({ clientId: opts.hfClientId, refreshToken: secrets.refreshToken }, opts.fetchImpl);
				secrets = { accessToken: fresh.accessToken, refreshToken: fresh.refreshToken ?? secrets.refreshToken };
				await onlyKey(
					supabase.from(TABLE).update({
						ciphertext: seal(PURPOSE, keyAad(userId, provider, row.connection ?? ""), JSON.stringify(secrets)),
						expires_at: fresh.expiresAt ? new Date(fresh.expiresAt).toISOString() : null,
						updated_at: new Date(now).toISOString(),
					}),
					userId,
					provider,
					row,
				);
			} catch (e) {
				await markNeedsReconnect(supabase, userId, provider, row, e instanceof Error ? e.message : "Hugging Face refused to renew the sign-in.");
				return null;
			}
		}
	}
	return { provider, method, fields: stringRecord(row.fields), secrets };
}

export async function markNeedsReconnect(supabase: SupabaseClient, userId: string, provider: ComputeProviderId, row: NamedColumns, message: string): Promise<void> {
	await onlyKey(supabase.from(TABLE).update({ status: "needs_reconnect", last_error: message.slice(0, 300), updated_at: new Date().toISOString() }), userId, provider, row);
}

/** D6: the person's own monthly cap for a cloud, or null to take it off. */
export async function setComputeCap(supabase: SupabaseClient, userId: string, provider: ComputeProviderId, capUsd: number | null): Promise<void> {
	const value = capUsd == null ? null : Math.round(capUsd * 100) / 100;
	if (value !== null && !(value > 0 && value < 1e8)) throw new Error("A monthly cap is a positive amount in US dollars.");
	const { row } = await readKeyRow<Row>(supabase, TABLE, { ownerId: userId, connection: null }, provider, "provider");
	if (!row) return;
	const { error } = await onlyKey(supabase.from(TABLE).update({ monthly_cap_usd: value, updated_at: new Date().toISOString() }), userId, provider, row);
	if (error) throw new Error(`Could not set the cap: ${error.message ?? "database error"}`);
}

/**
 * Turn "Keep a copy in my Hugging Face bucket" on or off. On makes (or finds) the bucket with the
 * person's token first (lib/compute/hf-bucket.ts), named for this site's Hugging Face app, and keeps
 * the name that worked. Off keeps the name, so switching on again reuses the same bucket.
 */
export async function setHfKeepCopy(
	supabase: SupabaseClient,
	userId: string,
	on: boolean,
	opts: { hfClientId?: string | null; fetchImpl?: FetchLike; connection?: string | null } = {},
): Promise<{ ok: true; bucket: string | null } | { ok: false; code: "needs_scope" | "not_connected" | "bucket"; message: string }> {
	const { row, error } = await readKeyRow<Row>(supabase, TABLE, { ownerId: userId, connection: opts.connection ?? null }, "huggingface", "method, fields, scopes, account");
	if (error) throw new Error(`Could not read the connection: ${error.message ?? "database error"}`);
	if (!row) return { ok: false, code: "not_connected", message: "Connect Hugging Face first." };
	const info = toInfo({ ...row, provider: "huggingface" });
	const fields = { ...info.fields };
	delete fields.keepCopy;
	delete fields.keepCopyError;
	if (on) {
		if (!hfCanKeepCopy(info) || !info.account?.name) {
			return { ok: false, code: "needs_scope", message: "Sign in to Hugging Face again and allow creating repositories, so we can make your bucket." };
		}
		const secrets = await getComputeSecrets(supabase, userId, "huggingface", { hfClientId: opts.hfClientId, fetchImpl: opts.fetchImpl, connection: opts.connection });
		const token = secrets?.secrets.accessToken ?? secrets?.secrets.token;
		if (!token) return { ok: false, code: "not_connected", message: "The Hugging Face sign-in ran out. Connect again." };
		const made = await ensureHfKeepBucket(
			{
				token,
				namespace: info.account.name,
				// A pasted token is not tied to any site's app: the plain name.
				name: hfKeepBucketName(info.method === "oauth" ? opts.hfClientId : null),
				prefer: fields.bucket,
			},
			opts.fetchImpl,
		);
		if (!made.ok) return { ok: false, code: made.reason === "refused" ? "needs_scope" : "bucket", message: made.message };
		fields.bucket = made.bucket;
		fields.keepCopy = "1";
	}
	await writeFields(supabase, userId, row, fields);
	return { ok: true, bucket: on ? (fields.bucket ?? null) : null };
}

/** The Space could not save a job's copy: keeping turns off, with the reason for the card. */
export async function failHfKeepCopy(supabase: SupabaseClient, userId: string, message: string): Promise<void> {
	const { row } = await readKeyRow<Row>(supabase, TABLE, { ownerId: userId, connection: null }, "huggingface", "fields");
	if (!row) return;
	const fields = stringRecord(row.fields);
	if (fields.keepCopy !== "1") return;
	delete fields.keepCopy;
	fields.keepCopyError = message.slice(0, 300);
	await writeFields(supabase, userId, row, fields);
}

async function writeFields(supabase: SupabaseClient, userId: string, row: NamedColumns, fields: Record<string, string>): Promise<void> {
	const { error } = await onlyKey(supabase.from(TABLE).update({ fields, updated_at: new Date().toISOString() }), userId, "huggingface", row);
	if (error) throw new Error(`Could not save the choice: ${error.message ?? "database error"}`);
}

/** Removes one key (`connection` null: the one in use). */
export async function deleteComputeConnection(supabase: SupabaseClient, userId: string, provider: ComputeProviderId, connection: string | null = null): Promise<void> {
	const { error } = await removeKeyRow(supabase, TABLE, userId, provider, connection);
	if (error && !tableMissing(error)) throw new Error(`Could not remove the connection: ${error.message ?? "database error"}`);
}
