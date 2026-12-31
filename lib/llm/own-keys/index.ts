/**
 * A person's own AI keys, the account's side: what is connected, saving and removing a key,
 * which kinds of work use one, and one answer through it.
 *
 * The rules, all kept here and not by convention:
 *
 *  - An account may keep several keys at a provider, each with a name; one is in use
 *    (lib/keys/named.ts), and every answer runs on that one.
 *  - One owner. Every read and write is by `(user_id, provider)`. There is no team, pipeline or
 *    pool lookup, and `storage_pool_owner_id` is never consulted. The one other key that answers
 *    a person's work is one its owner shared with them and they chose to use (lib/keys/shares.ts):
 *    `keyOwnerFor` names whose row that is, asked again for every call.
 *  - `userId` comes from the signed-in session (the routes) or, for background work, from the
 *    job row's `user_id`. Never from a request body, a pipeline row or a project owner.
 *  - The same key may be saved on two accounts. Each is its own row, sealed for that account;
 *    nothing here compares keys across accounts, and removing one leaves the other.
 *  - The key is opened only here, for the one provider call. No function returns the key or its
 *    ciphertext, and neither goes into an error, a log, a job or a usage row.
 *
 * Server only. The tab's side is `./client.ts`; the routes are `app/api/user/ai-keys` and
 * `app/api/llm/own-key/complete`. README.md in this folder has the whole picture.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { askTheWeb, type WebAnswer, type WebQuestion } from "@/integrations/anthropic";
import { CredentialsUnreadable, canSeal, open, seal, sealedWithCurrentKey } from "@/lib/credentials/seal";
import { inUse, keyAad, type KeyRef, NamedKeyError, type NamedColumns, onlyKey, readKeyRow, readKeyRows, removeKeyRow, type SaveAs, saveKeyRow, pickKey } from "@/lib/keys/named";
import { keyOwnerFor, keyRefFor, peopleNames, sharedKeysInUse, sharedKeyUsage, stopUsingSharedKey } from "@/lib/keys/shares";
import { CLAUDE_DEFAULT_MODEL, defaultModelOf } from "./default-model";
import { type OwnKeyProvider, OwnKeyProviderError, vendorLine } from "./provider";
import { OWN_KEY_PROVIDERS, ownKeyProvider } from "./providers";
import {
	emptyOwnKeyUses,
	isOwnKeyProviderId,
	isOwnKeyUse,
	normalizeOwnKeyUses,
	OWN_KEY_USES,
	type OwnKeyChoice,
	type OwnKeyModel,
	type OwnKeyProviderId,
	type OwnKeyRequest,
	type OwnKeysState,
	type OwnKeyUse,
	type OwnKeyUses,
} from "./uses";

const CREDENTIALS = "user_llm_keys";
const USES = "user_llm_key_uses";
const USAGE = "provider_usage";
/** What `seal` mixes into the key derivation for these rows. */
const PURPOSE = "llm-key";

/** The longest prompt, system prompt and schema (as JSON text) the complete route takes, in characters. */
export const OWN_KEY_MAX_PROMPT_CHARS = 400_000;
export const OWN_KEY_MAX_SYSTEM_CHARS = 100_000;
export const OWN_KEY_MAX_SCHEMA_CHARS = 64_000;
const MAX_KEY_CHARS = 400;

export type OwnKeyAccountErrorCode =
	/** This site cannot keep keys (no sealing secret). */
	| "not_configured"
	/** What was sent is not usable: a key of the wrong shape, an unknown provider or use. */
	| "invalid"
	/** The use has no key chosen, or the chosen provider has no stored key. */
	| "no_key"
	| "key_refused"
	| "rate_limited"
	| "bad_request"
	| "unavailable";

const STATUS: Record<OwnKeyAccountErrorCode, number> = {
	not_configured: 503,
	invalid: 400,
	no_key: 409,
	key_refused: 409,
	rate_limited: 429,
	bad_request: 400,
	unavailable: 502,
};

/** A failure a route can answer with. `message` is one line for the person; it never holds a key. */
export class OwnKeyAccountError extends Error {
	readonly code: OwnKeyAccountErrorCode;
	/** The HTTP status a route answers with. */
	readonly status: number;
	constructor(code: OwnKeyAccountErrorCode, message: string) {
		super(message);
		this.name = "OwnKeyAccountError";
		this.code = code;
		this.status = STATUS[code];
	}
}

/** What a route sends for anything thrown here: a status, one line and a code. Unknown errors say nothing of their cause. */
export function ownKeyFailure(err: unknown): { status: number; error: string; code: string } {
	if (err instanceof OwnKeyAccountError) return { status: err.status, error: err.message, code: err.code };
	if (err instanceof NamedKeyError) return { status: err.status, error: err.message, code: "invalid" };
	if (err instanceof OwnKeyProviderError) {
		const mapped = fromProvider(err);
		return { status: mapped.status, error: mapped.message, code: mapped.code };
	}
	return { status: 500, error: "That did not work. Try again in a moment.", code: "failed" };
}

function fromProvider(err: OwnKeyProviderError): OwnKeyAccountError {
	return new OwnKeyAccountError(err.kind, err.message);
}

function requireConfigured(): void {
	if (!canSeal()) {
		throw new OwnKeyAccountError("not_configured", "This site is not set up to keep AI keys yet.");
	}
}

type DbResult = { error: { message?: string } | null | undefined };

/** A database answer, or a thrown line that names the step and nothing that was stored. */
function checked<T extends DbResult>(result: T, step: string): T {
	if (result.error) throw new Error(`own keys: ${step} failed: ${result.error.message ?? "unknown error"}`);
	return result;
}

type CredentialRow = NamedColumns & {
	provider: string;
	ciphertext: string;
	hint: string | null;
	status: string | null;
	last_error: string | null;
};

/** The columns a page may know about. The ciphertext is not among them. */
const PUBLIC_COLUMNS = "provider, hint, status, last_error";

async function publicRows(db: SupabaseClient, userId: string): Promise<Omit<CredentialRow, "ciphertext">[]> {
	return checked(await readKeyRows<Omit<CredentialRow, "ciphertext">>(db, CREDENTIALS, [userId], null, PUBLIC_COLUMNS), "reading keys").rows;
}

async function storedUses(db: SupabaseClient, userId: string): Promise<OwnKeyUses> {
	const { data } = checked(await db.from(USES).select("uses").eq("user_id", userId).maybeSingle(), "reading uses");
	return normalizeOwnKeyUses((data as { uses?: unknown } | null)?.uses);
}

async function writeUses(db: SupabaseClient, userId: string, uses: OwnKeyUses): Promise<void> {
	checked(
		await db.from(USES).upsert({ user_id: userId, uses, updated_at: new Date().toISOString() }, { onConflict: "user_id" }),
		"saving uses",
	);
}

async function credentialRow(db: SupabaseClient, ref: KeyRef, provider: OwnKeyProviderId): Promise<CredentialRow | null> {
	return checked(await readKeyRow<CredentialRow>(db, CREDENTIALS, ref, provider, "provider, ciphertext, hint, status, last_error"), "reading the key").row;
}

type SharedRow = { row: Omit<CredentialRow, "ciphertext">; name: string };

/** The shared AI keys this account chose to use, by provider, with their owner's name and state. */
async function sharedRows(db: SupabaseClient, userId: string): Promise<Map<string, SharedRow>> {
	const out = new Map<string, SharedRow>();
	const chosen = (await sharedKeysInUse(db, [userId])).filter((s) => isOwnKeyProviderId(s.provider));
	if (chosen.length === 0) return out;
	const names = await peopleNames(db, chosen.map((s) => s.ownerId));
	for (const s of chosen) {
		const row = pickKey((await publicRows(db, s.ownerId)).filter((r) => r.provider === s.provider), s.connection);
		if (row) out.set(s.provider, { row, name: names.get(s.ownerId) ?? "" });
	}
	return out;
}

/**
 * What the account has, as a page may see it: every provider with whether a key is connected
 * and its last four characters, and the uses. A use whose provider has no key is shown as unset.
 */
export async function readOwnKeysState(db: SupabaseClient, userId: string): Promise<OwnKeysState> {
	const configured = canSeal();
	const rows = configured ? await publicRows(db, userId) : [];
	const shared = configured ? await sharedRows(db, userId) : new Map<string, SharedRow>();
	const providers = OWN_KEY_PROVIDERS.map((provider) => {
		const all = rows.filter((row) => row.provider === provider.id);
		const mine = inUse(all);
		const theirs = shared.get(provider.id);
		const row = theirs?.row ?? mine;
		return {
			id: provider.id,
			label: provider.label,
			keyUrl: provider.keyUrl,
			connected: Boolean(row),
			// The account's own key's, never a shared one's.
			hint: mine?.hint ?? null,
			status: row?.status === "refused" ? ("refused" as const) : ("ok" as const),
			lastError: row?.status === "refused" ? (row.last_error ?? null) : null,
			keys: all.map((k) => ({
				connection: k.connection ?? "",
				name: k.name ?? null,
				hint: k.hint ?? null,
				status: k.status === "refused" ? ("refused" as const) : ("ok" as const),
				lastError: k.status === "refused" ? (k.last_error ?? null) : null,
				inUse: k === mine,
			})),
			...(theirs ? { sharedBy: theirs.name, ownKey: Boolean(mine) } : {}),
		};
	});
	const byProvider = new Set<string>(providers.filter((p) => p.connected).map((p) => p.id));
	const uses = configured ? await storedUses(db, userId) : emptyOwnKeyUses();
	for (const use of OWN_KEY_USES) {
		const choice = uses[use];
		if (choice && !byProvider.has(choice.provider)) uses[use] = null;
	}
	return { configured, providers, uses };
}

/**
 * Which of these accounts have a key that answers one kind of work right now: a choice saved
 * for the use, a stored key at that provider (its own, or a shared one it uses), and the provider
 * has not refused it. Empty when this site cannot keep keys.
 *
 * For background callers deciding where a job runs: pass the `user_id` of the job rows.
 */
export async function ownKeyChoicesFor(
	db: SupabaseClient,
	userIds: readonly string[],
	use: OwnKeyUse,
): Promise<Map<string, OwnKeyChoice & { label: string }>> {
	const out = new Map<string, OwnKeyChoice & { label: string }>();
	const ids = [...new Set(userIds.filter((id) => typeof id === "string" && id))];
	if (ids.length === 0 || !canSeal() || !isOwnKeyUse(use)) return out;
	const { data: useRows } = checked(await db.from(USES).select("user_id, uses").in("user_id", ids), "reading uses");
	const chosen = new Map<string, OwnKeyChoice>();
	for (const row of (useRows ?? []) as { user_id?: unknown; uses?: unknown }[]) {
		const choice = normalizeOwnKeyUses(row.uses)[use];
		if (choice && typeof row.user_id === "string") chosen.set(row.user_id, choice);
	}
	if (chosen.size === 0) return out;
	// Whose row holds each account's key: its own, or the owner of a shared one it uses.
	const refs = new Map<string, KeyRef>([...chosen.keys()].map((id) => [id, { ownerId: id, connection: null }]));
	for (const s of await sharedKeysInUse(db, [...chosen.keys()])) if (chosen.get(s.userId)?.provider === s.provider) refs.set(s.userId, s);
	const { rows } = checked(
		await readKeyRows<{ status?: unknown }>(db, CREDENTIALS, [...new Set([...refs.values()].map((r) => r.ownerId))], null, "user_id, provider, status"),
		"reading keys",
	);
	for (const [id, choice] of chosen) {
		const ref = refs.get(id) as KeyRef;
		const key = pickKey(rows.filter((r) => r.user_id === ref.ownerId && r.provider === choice.provider), ref.connection);
		if (key && key.status !== "refused") out.set(id, { ...choice, label: ownKeyProvider(choice.provider).label });
	}
	return out;
}

function providerFor(id: unknown): OwnKeyProvider {
	if (!isOwnKeyProviderId(id)) throw new OwnKeyAccountError("invalid", "Choose Claude, OpenAI or Gemini.");
	return ownKeyProvider(id);
}

/**
 * Keep a key on the account. It is checked with the provider first (its models are listed);
 * a key the provider refuses is not stored. `as` says whether it replaces one or is added beside
 * the others with a name (lib/keys/named.ts); left out, it replaces the one in use.
 */
export async function saveOwnKey(
	db: SupabaseClient,
	userId: string,
	providerId: unknown,
	rawKey: unknown,
	signal?: AbortSignal,
	as: SaveAs = {},
): Promise<OwnKeysState> {
	requireConfigured();
	const provider = providerFor(providerId);
	const key = typeof rawKey === "string" ? rawKey.trim() : "";
	if (!key) throw new OwnKeyAccountError("invalid", "Paste a key first.");
	if (key.length > MAX_KEY_CHARS || !provider.looksLikeKey(key)) {
		throw new OwnKeyAccountError("invalid", `That does not look like a ${provider.label} key. Copy it again from ${provider.keyUrl}`);
	}
	try {
		await provider.listModels(key, signal);
	} catch (err) {
		if (err instanceof OwnKeyProviderError) throw fromProvider(err);
		throw err;
	}
	const now = new Date().toISOString();
	const saved = await saveKeyRow(db, CREDENTIALS, userId, provider.id, as, (connection) => ({
		ciphertext: seal(PURPOSE, keyAad(userId, provider.id, connection), key),
		hint: key.slice(-4),
		status: "ok",
		last_error: null,
		last_verified_at: now,
		updated_at: now,
	}));
	// A key of one's own is saved to be used, unless the person said not to: work stops running on a shared one.
	if (saved.inUse && as.connection === undefined && as.use !== false) await stopUsingSharedKey(db, userId, provider.id);
	return readOwnKeysState(db, userId);
}

/**
 * Remove one of the account's keys for a provider (null: the one in use). With the last one, every
 * use that pointed at the provider is unset. Other accounts are untouched.
 */
export async function removeOwnKey(db: SupabaseClient, userId: string, providerId: unknown, connection: string | null = null): Promise<OwnKeysState> {
	const provider = providerFor(providerId);
	checked(await removeKeyRow(db, CREDENTIALS, userId, provider.id, connection), "removing the key");
	// The uses wait for the person to choose another of their keys.
	if ((await publicRows(db, userId)).some((row) => row.provider === provider.id)) return readOwnKeysState(db, userId);
	// Work on a shared key at this provider goes on: only the account's own key went.
	if ((await keyOwnerFor(db, userId, provider.id)) !== userId) return readOwnKeysState(db, userId);
	const uses = await storedUses(db, userId);
	let changed = false;
	for (const use of OWN_KEY_USES) {
		if (uses[use]?.provider === provider.id) {
			uses[use] = null;
			changed = true;
		}
	}
	if (changed) await writeUses(db, userId, uses);
	return readOwnKeysState(db, userId);
}

/**
 * Change which kinds of work use a key. Uses left out stay as they are, null unsets one.
 * A use may only name a provider this account has a stored key for, or a shared key it uses.
 */
export async function setOwnKeyUses(db: SupabaseClient, userId: string, raw: unknown): Promise<OwnKeysState> {
	requireConfigured();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new OwnKeyAccountError("invalid", "Nothing to change.");
	const asked = raw as Record<string, unknown>;
	const uses = await storedUses(db, userId);
	const connected = new Set([...(await publicRows(db, userId)).map((row) => row.provider), ...(await sharedKeysInUse(db, [userId])).map((s) => s.provider)]);
	for (const use of OWN_KEY_USES) {
		if (!Object.hasOwn(asked, use)) continue;
		if (asked[use] === null) {
			uses[use] = null;
			continue;
		}
		const choice = normalizeOwnKeyUses({ [use]: asked[use] })[use];
		if (!choice) throw new OwnKeyAccountError("invalid", "Choose a provider and a model.");
		if (!connected.has(choice.provider)) {
			throw new OwnKeyAccountError("invalid", `Add your ${ownKeyProvider(choice.provider).label} key first.`);
		}
		uses[use] = choice;
	}
	// A use left pointing at a provider whose key has gone is unset rather than kept.
	for (const use of OWN_KEY_USES) {
		const choice = uses[use];
		if (choice && !connected.has(choice.provider)) uses[use] = null;
	}
	await writeUses(db, userId, uses);
	return readOwnKeysState(db, userId);
}

async function markRefused(db: SupabaseClient, ownerId: string, provider: OwnKeyProviderId, row: CredentialRow, line: string): Promise<void> {
	try {
		checked(
			await onlyKey(db.from(CREDENTIALS).update({ status: "refused", last_error: line, updated_at: new Date().toISOString() }), ownerId, provider, row),
			"marking the key refused",
		);
	} catch (err) {
		console.warn("[own-keys]", err instanceof Error ? err.message : "marking the key refused failed");
	}
}

/** Open one key for one provider, or throw the error a route answers with. */
async function openKey(
	db: SupabaseClient,
	ref: KeyRef,
	provider: OwnKeyProvider,
): Promise<{ key: string; row: CredentialRow }> {
	const row = await credentialRow(db, ref, provider.id);
	if (!row) throw new OwnKeyAccountError("no_key", `Add your ${provider.label} key in Settings first.`);
	try {
		return { key: open(PURPOSE, keyAad(ref.ownerId, provider.id, row.connection ?? ""), row.ciphertext), row };
	} catch (err) {
		if (!(err instanceof CredentialsUnreadable)) throw err;
		// The sealing secret changed or the row is damaged. Only pasting the key again fixes it.
		const line = `Your ${provider.label} key can no longer be read. Add it again in Settings.`;
		await markRefused(db, ref.ownerId, provider.id, row, line);
		throw new OwnKeyAccountError("key_refused", line);
	}
}

/**
 * The account's key for one provider, opened for one purpose only: handing it, server-side, to
 * the HighLevel location or agency the same person shares it with, where it is checked and sealed again under that scope. Never returned to a route's answer.
 */
export async function openOwnKeyForShare(db: SupabaseClient, userId: string, providerId: unknown, connection: string | null = null): Promise<string> {
	requireConfigured();
	const provider = providerFor(providerId);
	const { key, row } = await openKey(db, { ownerId: userId, connection }, provider);
	if (row.status === "refused") throw new OwnKeyAccountError("key_refused", row.last_error || `${provider.label} did not accept this key.`);
	return key;
}

/** A row sealed under an older secret is sealed again under the current one, unless the key was replaced meanwhile. */
async function resealIfNeeded(db: SupabaseClient, userId: string, provider: OwnKeyProviderId, row: CredentialRow, key: string) {
	try {
		if (sealedWithCurrentKey(row.ciphertext)) return;
		checked(
			await onlyKey(
				db.from(CREDENTIALS).update({ ciphertext: seal(PURPOSE, keyAad(userId, provider, row.connection ?? ""), key), updated_at: new Date().toISOString() }),
				userId,
				provider,
				row,
			).eq("ciphertext", row.ciphertext),
			"sealing the key again",
		);
	} catch (err) {
		console.warn("[own-keys]", err instanceof Error ? err.message : "sealing the key again failed");
	}
}

/** The provider's own line about a refused key, checked once more for anything key-shaped. */
function refusedLine(err: OwnKeyProviderError, key: string, provider: OwnKeyProvider): string {
	return vendorLine(err.message, key) || `${provider.label} did not accept this key.`;
}

/** The models the account's stored key can use at one provider, asked of the provider now. */
export async function listOwnKeyModels(
	db: SupabaseClient,
	userId: string,
	providerId: unknown,
	signal?: AbortSignal,
): Promise<OwnKeyModel[]> {
	requireConfigured();
	const provider = providerFor(providerId);
	const ref = await keyRefFor(db, userId, provider.id);
	const { ownerId } = ref;
	const { key, row } = await openKey(db, ref, provider);
	let models: OwnKeyModel[];
	try {
		models = await provider.listModels(key, signal);
	} catch (err) {
		if (!(err instanceof OwnKeyProviderError)) throw err;
		if (err.kind === "key_refused") await markRefused(db, ownerId, provider.id, row, refusedLine(err, key, provider));
		throw fromProvider(err);
	}
	await resealIfNeeded(db, ownerId, provider.id, row, key);
	return models;
}

export type OwnKeyAnswer = { text: string; provider: OwnKeyProviderId; model: string };

/**
 * One answer for one kind of work, through the key this account chose for it.
 *
 * `userId` is the signed-in account, or the `user_id` of the job row a background caller is
 * running. Its own key is read, or the shared one it chose (`keyOwnerFor`): a collaborator's run
 * of someone else's pipeline uses the collaborator's key, or fails with `no_key` when they have none.
 *
 * Throws `OwnKeyAccountError`: `no_key` when the use has no key, `key_refused` when the
 * provider rejected it (the row is marked, and later calls fail at once until the key is
 * replaced), and the provider's other kinds. An abort of `signal` is rethrown as it is.
 */
export async function completeForUser(
	db: SupabaseClient,
	userId: string,
	use: OwnKeyUse,
	request: OwnKeyRequest,
	signal?: AbortSignal,
): Promise<OwnKeyAnswer> {
	requireConfigured();
	if (!isOwnKeyUse(use)) throw new OwnKeyAccountError("invalid", "Unknown kind of work.");
	const choice: OwnKeyChoice | null = (await storedUses(db, userId))[use];
	if (!choice) throw new OwnKeyAccountError("no_key", "No AI key is chosen for this kind of work.");
	const provider = ownKeyProvider(choice.provider);
	const ref = await keyRefFor(db, userId, provider.id);
	const { ownerId } = ref;
	const { key, row } = await openKey(db, ref, provider);
	if (row.status === "refused") {
		throw new OwnKeyAccountError("key_refused", row.last_error || `${provider.label} did not accept this key.`);
	}
	let answer: Awaited<ReturnType<OwnKeyProvider["complete"]>>;
	try {
		answer = await provider.complete(key, choice.model, request, signal);
	} catch (err) {
		if (!(err instanceof OwnKeyProviderError)) throw err;
		if (err.kind === "key_refused") await markRefused(db, ownerId, provider.id, row, refusedLine(err, key, provider));
		throw fromProvider(err);
	}
	// The record of the call. The answer is already paid for by the person, so a failed insert never loses it.
	try {
		checked(
			await db.from(USAGE).insert({
				user_id: userId,
				provider: provider.id,
				capability: use,
				model: choice.model,
				input_units: answer.inputTokens,
				output_units: answer.outputTokens,
				cost_cents: 0,
				billed_to: "user_key",
				...sharedKeyUsage(userId, ref),
			}),
			"recording the call",
		);
	} catch (err) {
		console.warn("[own-keys]", err instanceof Error ? err.message : "recording the call failed");
	}
	await resealIfNeeded(db, ownerId, provider.id, row, key);
	return { text: answer.text, provider: provider.id, model: choice.model };
}

/**
 * One question Claude answers from the web, on this account's own Claude key (or the shared one it
 * uses), with the model a key starts on. Recorded as `capability` before it is asked, so one that
 * dies half way still counts.
 */
export async function askWebForUser(db: SupabaseClient, userId: string, capability: string, question: WebQuestion): Promise<WebAnswer> {
	requireConfigured();
	const provider = ownKeyProvider("anthropic");
	const ref = await keyRefFor(db, userId, provider.id);
	const { ownerId } = ref;
	const { key, row } = await openKey(db, ref, provider);
	if (row.status === "refused") throw new OwnKeyAccountError("key_refused", row.last_error || `${provider.label} did not accept this key.`);
	try {
		const model = defaultModelOf(provider.id, await provider.listModels(key)) ?? CLAUDE_DEFAULT_MODEL;
		const used = checked(
			await db
				.from(USAGE)
				.insert({ user_id: userId, provider: provider.id, capability, model, billed_to: "user_key", created_at: new Date().toISOString(), ...sharedKeyUsage(userId, ref) })
				.select("id")
				.single<{ id: string }>(),
			"recording the question",
		);
		let input = 0;
		let output = 0;
		let searches = 0;
		try {
			return await askTheWeb(key, model, question, (u) => {
				input += u.inputTokens;
				output += u.outputTokens;
				searches += u.searches;
			});
		} finally {
			// Searches are a cent each; the provider's own bill is the record of the tokens.
			const { error } = await db.from(USAGE).update({ input_units: input, output_units: output, cost_cents: searches }).eq("id", used.data?.id);
			if (error) console.warn("[own-keys] usage not updated:", error.message);
		}
	} catch (err) {
		if (!(err instanceof OwnKeyProviderError)) throw err;
		if (err.kind === "key_refused") await markRefused(db, ownerId, provider.id, row, refusedLine(err, key, provider));
		throw fromProvider(err);
	}
}

/**
 * The body of `POST /api/llm/own-key/complete`, checked and bounded. Only the fields a
 * provider is given are kept; anything else in the body (a user id, a provider, a model) is ignored.
 */
export function parseOwnKeyCompleteBody(raw: unknown): { use: OwnKeyUse; request: OwnKeyRequest } {
	const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
	if (!body) throw new OwnKeyAccountError("invalid", "Nothing was sent.");
	if (!isOwnKeyUse(body.use)) throw new OwnKeyAccountError("invalid", "Unknown kind of work.");
	const prompt = body.prompt;
	if (typeof prompt !== "string" || !prompt.trim()) throw new OwnKeyAccountError("invalid", "There is nothing to ask.");
	if (prompt.length > OWN_KEY_MAX_PROMPT_CHARS) throw new OwnKeyAccountError("invalid", "That request is too long for an AI key.");
	const request: OwnKeyRequest = { prompt };
	if (body.systemPrompt !== undefined && body.systemPrompt !== null) {
		if (typeof body.systemPrompt !== "string" || body.systemPrompt.length > OWN_KEY_MAX_SYSTEM_CHARS) {
			throw new OwnKeyAccountError("invalid", "The instructions for that request are too long for an AI key.");
		}
		if (body.systemPrompt) request.systemPrompt = body.systemPrompt;
	}
	if (typeof body.maxTokens === "number" && Number.isFinite(body.maxTokens)) request.maxTokens = body.maxTokens;
	if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) request.temperature = body.temperature;
	if (body.schema !== undefined && body.schema !== null) {
		const schema = body.schema;
		if (typeof schema !== "object" || Array.isArray(schema) || JSON.stringify(schema).length > OWN_KEY_MAX_SCHEMA_CHARS) {
			throw new OwnKeyAccountError("invalid", "The answer format for that request is too large for an AI key.");
		}
		request.schema = schema as Record<string, unknown>;
	}
	return { use: body.use, request };
}
