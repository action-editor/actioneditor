/**
 * Keys kept on this site, shared with other people (`user_key_shares`), as social accounts are
 * (`social_connection_shares`): the owner adds and removes people, and a person may leave.
 *
 *  - The key is never copied or shown. A share says who may have work done with it; the owner's row
 *    is read again for every call, so ending a share stops the next one.
 *  - Nothing runs on a shared key until the person it was shared with chooses it (`in_use`): their
 *    prompts and files go through the owner's account from then on. It then comes before a key of
 *    their own at the same provider, until they stop using it or save a key of their own.
 *  - A shared key is for the person's own work here. It cannot be shared on, linked to HighLevel
 *    workflows, or used to set up a machine or a bucket: those read the person's own row only
 *    (openOwnKeyForShare, getComputeSecrets).
 *  - A Hugging Face share is its GPU minutes. The owner may add their bucket for one person
 *    (`share_bucket`): that person's jobs are saved there and they can open every job in it.
 *    Adding it puts the share out of use until the person chooses it again, since it decides where
 *    their files are kept.
 *  - The owner may also add their Space (`share_space`): jobs of a person with no machine of their
 *    own then run there (lib/fleet/shared-space.ts). A Space is signed in as the person whose job it
 *    runs and its owner controls it, so the owner could reach that person's whole account. Adding it
 *    puts the share out of use, and the person cannot choose it without accepting that
 *    (`acceptSpace`, asked for by the "Use this key" warning).
 *  - Removing the key ends its shares (a database trigger); replacing it keeps them.
 *
 * Which keys: `isShareableKey`. RunPod, Modal, AWS, Clore and SaladCloud keys rent machines that
 * keep costing after a share ends, so they are not among them.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isOwnKeyProviderId } from "@/lib/llm/own-keys/uses";
import { memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import { shareDbError } from "@/lib/share/revoke";
import { serviceKey } from "./service-keys";
import { isGeneratorKeyProvider } from "./shareable";

const TABLE = "user_key_shares";
const USAGE = "provider_usage";
const USAGE_DAYS = 30;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type DbError = { code?: string; message?: string } | null | undefined;

/** The table is not there yet: its migration has not been applied. Nobody shares anything then. */
function tableMissing(error: DbError): boolean {
	return !!error && (error.code === "42P01" || error.code === "PGRST205");
}

/** The table a provider's key is kept in, or null for one that cannot be shared. */
function storeOf(provider: string): "user_llm_keys" | "compute_connections" | "user_provider_credentials" | null {
	if (isOwnKeyProviderId(provider)) return "user_llm_keys";
	if (provider === "huggingface") return "compute_connections";
	return isGeneratorKeyProvider(provider) || serviceKey(provider) ? "user_provider_credentials" : null;
}

/** Whose key answers this person's work at one provider: the owner of the shared key they chose, else their own id. */
export async function keyOwnerFor(db: SupabaseClient, userId: string, provider: string): Promise<string> {
	const { data, error } = await db.from(TABLE).select("owner_id").eq("user_id", userId).eq("provider", provider).eq("in_use", true).maybeSingle();
	if (error) {
		if (tableMissing(error)) return userId;
		throw new Error(`Could not read shared keys: ${error.message ?? "database error"}`);
	}
	return ((data as { owner_id?: string } | null)?.owner_id as string | undefined) ?? userId;
}

/** Whether the shared Hugging Face sign-in this person uses comes with its owner's bucket. */
export async function sharedBucketAllowed(db: SupabaseClient, userId: string, ownerId: string): Promise<boolean> {
	const { data, error } = await db.from(TABLE).select("share_bucket").eq("user_id", userId).eq("owner_id", ownerId).eq("provider", "huggingface").eq("in_use", true).maybeSingle();
	return !error && (data as { share_bucket?: boolean } | null)?.share_bucket === true;
}

export interface SharedKeyInUse {
	userId: string;
	ownerId: string;
	provider: string;
}

/** The shared keys these people chose to use. */
export async function sharedKeysInUse(db: SupabaseClient, userIds: readonly string[]): Promise<SharedKeyInUse[]> {
	if (userIds.length === 0) return [];
	const { data, error } = await db.from(TABLE).select("user_id, owner_id, provider").in("user_id", [...userIds]).eq("in_use", true);
	if (error) {
		if (tableMissing(error)) return [];
		throw new Error(`Could not read shared keys: ${error.message ?? "database error"}`);
	}
	return ((data ?? []) as { user_id: string; owner_id: string; provider: string }[]).map((r) => ({ userId: r.user_id, ownerId: r.owner_id, provider: r.provider }));
}

/** What a person is called to someone they share a key with. */
export async function peopleNames(db: SupabaseClient, ids: readonly string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const wanted = [...new Set(ids)];
	if (wanted.length === 0) return out;
	const { data } = await db.from("users").select("id, name, email").in("id", wanted);
	for (const u of (data ?? []) as { id: string; name: string | null; email: string | null }[]) out.set(u.id, u.name || u.email || "");
	return out;
}

/** Back to the person's own key: they stopped using a shared one, or saved their own. */
export async function stopUsingSharedKey(db: SupabaseClient, userId: string, provider: string): Promise<void> {
	const { error } = await db.from(TABLE).update({ in_use: false, updated_at: new Date().toISOString() }).eq("user_id", userId).eq("provider", provider).eq("in_use", true);
	if (error && !tableMissing(error)) throw new Error(`Could not stop using the shared key: ${error.message ?? "database error"}`);
}

/**
 * Records one piece of work done with somebody else's key, for the owner's list. AI keys record
 * their own calls (lib/llm/own-keys); this is for the rest. Never fails the work.
 */
export async function recordSharedKeyUse(db: SupabaseClient, userId: string, provider: string, capability: string, model: string): Promise<void> {
	try {
		const ownerId = await keyOwnerFor(db, userId, provider);
		if (ownerId === userId) return;
		const { error } = await db.from(USAGE).insert({ user_id: userId, provider, capability, model, cost_cents: 0, billed_to: "user_key", key_owner_id: ownerId });
		if (error) console.warn("[key-shares] recording a use failed:", error.message);
	} catch (err) {
		console.warn("[key-shares] recording a use failed:", err instanceof Error ? err.message : "unknown error");
	}
}

// ─── The owner's side ────────────────────────────────────────────────────────

export interface KeyShare {
	id: string;
	user_id: string;
	user_name: string;
	user_email: string | null;
	in_use: boolean;
	/** Hugging Face: they also use the owner's bucket. */
	share_bucket: boolean;
	/** Hugging Face: their jobs may run on the owner's Space. */
	share_space: boolean;
	/** Calls or jobs on the key over the last 30 days; null when it could not be read. */
	uses: number | null;
	created_at: string;
}

export type ShareAnswer<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const no = (status: number, error: string) => ({ ok: false as const, status, error });
const dbNo = (error: DbError) => ({ ok: false as const, ...shareDbError(error, { entity: "key" }) });
const NOT_READY = "Sharing keys is not set up on this site yet.";

async function usesOf(db: SupabaseClient, ownerId: string, provider: string, userId: string, now: number): Promise<number | null> {
	const { count, error } = await db
		.from(USAGE)
		.select("id", { count: "exact", head: true })
		.eq("key_owner_id", ownerId)
		.eq("provider", provider)
		.eq("user_id", userId)
		.gte("created_at", new Date(now - USAGE_DAYS * 86_400_000).toISOString());
	return error ? null : (count ?? 0);
}

/** The people the caller shares one of their keys with. */
export async function listKeyShares(db: SupabaseClient, ownerId: string, provider: string, now = Date.now()): Promise<ShareAnswer<KeyShare[]>> {
	if (!storeOf(provider)) return no(400, "That key cannot be shared.");
	const { data, error } = await db.from(TABLE).select("id, user_id, in_use, share_bucket, share_space, created_at").eq("owner_id", ownerId).eq("provider", provider).order("created_at", { ascending: true });
	if (error) return tableMissing(error) ? { ok: true, value: [] } : dbNo(error);
	const rows = (data ?? []) as { id: string; user_id: string; in_use: boolean; share_bucket: boolean; share_space: boolean; created_at: string }[];
	if (rows.length === 0) return { ok: true, value: [] };
	const [{ data: users }, emailOf, uses] = await Promise.all([
		db.from("users").select("id, name, email").in("id", rows.map((r) => r.user_id)),
		memberEmailShown(db, ownerId),
		Promise.all(rows.map((r) => usesOf(db, ownerId, provider, r.user_id, now))),
	]);
	const byId = new Map(((users ?? []) as { id: string; name: string | null; email: string | null }[]).map((u) => [u.id, u]));
	return {
		ok: true,
		value: rows.map((r, i) => {
			const u = byId.get(r.user_id);
			const email = emailOf(r.user_id, u?.email);
			return { id: r.id, user_id: r.user_id, user_name: u?.name || email || "Unknown", user_email: email, in_use: r.in_use, share_bucket: r.share_bucket === true, share_space: r.share_space === true, uses: uses[i], created_at: r.created_at };
		}),
	};
}

/** Share the caller's own key with one person, found as for social accounts (email, account id or name). */
export async function addKeyShare(db: SupabaseClient, ownerId: string, provider: string, identifier: string): Promise<ShareAnswer<{ id: string; userId: string }>> {
	const store = storeOf(provider);
	if (!store) return no(400, "That key cannot be shared.");
	// The caller's own row: a key shared with them is not theirs to pass on.
	let owned = db.from(store).select("provider").eq("user_id", ownerId).eq("provider", provider);
	if (store === "user_provider_credentials") owned = owned.eq("connection", "");
	const { data: key, error: keyError } = await owned.maybeSingle();
	if (keyError) return dbNo(keyError);
	if (!key) return no(404, "Add this key to your account first. Only its owner can share it.");
	const who = await resolveUserIdentifier(db, identifier);
	if (!who.ok) return no(who.status, who.error);
	if (who.userId === ownerId) return no(400, "You cannot share a key with yourself.");
	const { data, error } = await db.from(TABLE).insert({ owner_id: ownerId, provider, user_id: who.userId, in_use: false, share_bucket: false, share_space: false }).select("id").single();
	if (error) return tableMissing(error) ? no(503, NOT_READY) : dbNo(error);
	return { ok: true, value: { id: (data as { id: string }).id, userId: who.userId } };
}

/**
 * The owner adds their Hugging Face bucket or Space to a share, or takes it out. Added, the person
 * chooses the key again before anything runs on it: their files would be somewhere new.
 */
export async function setShareExtra(db: SupabaseClient, ownerId: string, shareId: string, extra: "bucket" | "space", on: boolean): Promise<ShareAnswer<null>> {
	if (!UUID.test(shareId)) return no(400, "Say which share to change.");
	const column = extra === "bucket" ? "share_bucket" : "share_space";
	const { data, error } = await db.from(TABLE).select("id, share_bucket, share_space").eq("id", shareId).eq("owner_id", ownerId).eq("provider", "huggingface").maybeSingle();
	if (error) return dbNo(error);
	const row = data as { share_bucket?: boolean; share_space?: boolean } | null;
	if (!row) return no(404, "That share is not there any more.");
	if ((row[column] === true) === on) return { ok: true, value: null };
	if (extra === "space" && on) {
		const { data: spaces, error: spaceError } = await db.from("own_cloud_connections").select("instance_id").eq("user_id", ownerId).eq("host", "hf_space").eq("enabled", true).limit(1);
		if (spaceError) return dbNo(spaceError);
		if (!spaces?.length) return no(409, "Set up your Space first (Settings → My GPU). Then you can share it.");
	}
	const set = await db
		.from(TABLE)
		.update({ [column]: on, ...(on ? { in_use: false } : {}), updated_at: new Date().toISOString() })
		.eq("id", shareId)
		.eq("owner_id", ownerId);
	return set.error ? dbNo(set.error) : { ok: true, value: null };
}

/** End a share: the owner takes a person off, or the person leaves it. */
export async function removeKeyShare(db: SupabaseClient, callerId: string, shareId: string): Promise<ShareAnswer<null>> {
	if (!UUID.test(shareId)) return no(400, "Say which share to remove.");
	const { data, error } = await db.from(TABLE).select("id, owner_id, user_id").eq("id", shareId).maybeSingle();
	if (error) return dbNo(error);
	const row = data as { owner_id: string; user_id: string } | null;
	// The same answer for a share that is not there and one that is somebody else's.
	if (!row || (row.owner_id !== callerId && row.user_id !== callerId)) return no(404, "That share is not there any more.");
	const gone = await db.from(TABLE).delete().eq("id", shareId);
	return gone.error ? dbNo(gone.error) : { ok: true, value: null };
}

// ─── The other person's side ─────────────────────────────────────────────────

export interface KeySharedWithMe {
	id: string;
	provider: string;
	sharedBy: string;
	inUse: boolean;
	/** Hugging Face: jobs are saved in the owner's bucket, which the person can open. */
	bucket: boolean;
	/** Hugging Face: jobs run on the owner's Space, signed in as this person. */
	space: boolean;
}

export async function keysSharedWith(db: SupabaseClient, userId: string): Promise<KeySharedWithMe[]> {
	const { data, error } = await db.from(TABLE).select("id, provider, owner_id, in_use, share_bucket, share_space").eq("user_id", userId).order("created_at", { ascending: true });
	if (error) {
		if (tableMissing(error)) return [];
		throw new Error(`Could not read shared keys: ${error.message ?? "database error"}`);
	}
	const rows = (data ?? []) as { id: string; provider: string; owner_id: string; in_use: boolean; share_bucket: boolean; share_space: boolean }[];
	const names = await peopleNames(db, rows.map((r) => r.owner_id));
	return rows.map((r) => ({ id: r.id, provider: r.provider, sharedBy: names.get(r.owner_id) ?? "", inUse: r.in_use, bucket: r.share_bucket === true, space: r.share_space === true }));
}

/**
 * Run the caller's work on a key shared with them, or go back to their own. `acceptSpace`: they were
 * shown what the owner of a shared Space could reach, and said yes; needed when the share has one.
 */
export async function chooseSharedKey(db: SupabaseClient, userId: string, shareId: string, on: boolean, acceptSpace = false): Promise<ShareAnswer<null>> {
	if (!UUID.test(shareId)) return no(400, "Say which key to use.");
	const { data, error } = await db.from(TABLE).select("id, provider, share_space").eq("id", shareId).eq("user_id", userId).maybeSingle();
	if (error) return dbNo(error);
	const row = data as { provider: string; share_space?: boolean } | null;
	if (!row) return no(404, "That key is not shared with you any more.");
	if (on && row.share_space === true && !acceptSpace) return no(409, "This key now comes with its owner's Space. Reload this page and read the warning before you use it.");
	// One per provider: the one used before is put down first (a unique index holds it to one).
	await stopUsingSharedKey(db, userId, row.provider);
	if (!on) return { ok: true, value: null };
	// A Space added since the row was read is not accepted unseen: the write then matches no row.
	const set = await db.from(TABLE).update({ in_use: true, updated_at: new Date().toISOString() }).eq("id", shareId).eq("user_id", userId).eq("share_space", row.share_space === true).select("id").maybeSingle();
	if (!set.error && !set.data) return no(409, "This share just changed. Reload this page and choose again.");
	return set.error ? dbNo(set.error) : { ok: true, value: null };
}
