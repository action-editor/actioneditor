/**
 * File identity where the app itself makes a second address for the same
 * bytes. lib/source/identity.ts and its
 * migration hold the rules; this module says when to call them and keeps a
 * failure from reaching the action that called.
 *
 * Behind SOURCE_IDENTITY_WRITE, off by default. Off, nothing here touches the
 * database. On, a failure is logged as one "[source-identity]" line and the
 * move, import or upload goes on as if identity did not exist.
 *
 * Order at a move:
 *   - `identityCopied` after the copy is confirmed and before
 *     the rewrite (lib/storage/ref-rewrite.ts) points the records at it. After the rewrite the
 *     new address carries those records, reads as a file of its own, and the
 *     join answers conflict.
 *   - `identityGone` once the old address holds nothing (deleted, or its
 *     bytes moved away). A path that kept its alias would hand its identity
 *     to the next file stored there.
 *
 * A split upload (C7): `identitySplitParts` once its parts manifest is saved
 * on part 1's row, so each later part joins part 1's file at its start, and
 * only when the account that wrote the manifest is known to hold every part
 * (`provePartsHeld`): a manifest names its parts as a browser reported them.
 * A part in a HighLevel location of the writer's own is shown to be theirs
 * by our own listing of that location or by HighLevel asked with its token
 * (integrations/highlevel/own-location-files.ts).
 *
 * Only addresses of the account doing the work are named here: a storage URL
 * in another account's prefix is not an address of this account's copy.
 * Fingerprints are kept, never merged on (SOURCE_IDENTITY_FINGERPRINT_MERGE
 * is a later step's decision).
 *
 * Server only, like lib/source/identity.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { OwnLocation, OwnLocationsAnswer } from "@/integrations/highlevel/browser";
import { isSharedGhlLocation, sharedGhlLocationId } from "@/lib/ghl/shared-location";
import { myFilesHeld } from "@/lib/my-files/held";
import { LOCATION_INDEX_USER } from "@/lib/storage/provider-file-index";
import {
	type AddAliasOutcome,
	addAlias,
	addressKey,
	canonicalOf,
	canonicalOfMany,
	isSampledFingerprint,
	removeAlias,
	type SourceAddress,
	setFingerprint,
} from "@/lib/source/identity";
import { type ManifestRefusal, partsOfManifest } from "@/lib/source/part-time";
import { recordsAddressGone } from "@/lib/source/store/records-hooks";
import { POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";

type Env = Record<string, string | undefined>;
type Db = Pick<SupabaseClient, "rpc" | "from">;

/**
 * What was measured of stored bytes (lib/source/bundle/fingerprint.ts). For
 * part 1 of a split upload, the whole file's size and fingerprint.
 */
export interface SampledContent {
	sizeBytes: number;
	fingerprint: string;
}

export interface IdentityWriteOpts {
	/** What the app was doing, for the log line ("HighLevel move", "upload"). */
	what: string;
	/** The account the new address belongs to, when this server knows it. */
	userId?: string | null;
}

function flagOn(raw: string | undefined): boolean {
	const value = String(raw ?? "")
		.trim()
		.toLowerCase();
	return value === "1" || value === "true";
}

/** SOURCE_IDENTITY_WRITE=1: the write sites call the identity functions. Off by default. */
export function identityWriteOn(env: Env = process.env): boolean {
	return flagOn(env.SOURCE_IDENTITY_WRITE);
}

function shown(address: SourceAddress): string {
	return `${address.provider} ${address.fileId}`;
}

function warn(what: string, message: string): void {
	console.warn(`[source-identity] ${what}: ${message}`);
}

function reason(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function address(
	provider: string,
	fileId: string | null | undefined,
): SourceAddress | null {
	const id = typeof fileId === "string" ? fileId.trim() : "";
	return id ? { provider, fileId: id } : null;
}

/**
 * A HighLevel file: "SharedStorage" in the app's shared location (My Files),
 * "HighLevel" in a location of the user's own. Null without both ids.
 */
export function highLevelAddress(
	locationId: string | null | undefined,
	mediaId: string | null | undefined,
): SourceAddress | null {
	const location = typeof locationId === "string" ? locationId.trim() : "";
	if (!location) return null;
	return address(
		isSharedGhlLocation(location) ? "SharedStorage" : "HighLevel",
		mediaId,
	);
}

/**
 * The address of a file in `userId`'s own Supabase storage, as the app lists
 * it. A My Files file kept on Supabase while shared
 * HighLevel was failing (`{userId}/my-files/…`, `trial-outputs/{userId}/…`)
 * is ("SharedStorage", path), the address `documentRefFromHostedRow`
 * (lib/mcp/create-document.ts) gives it. Anything else (renders, staging,
 * another account's prefix) is no listed file of this account: null.
 */
export function ownSupabaseAddress(
	userId: string | null | undefined,
	bucket: string | null | undefined,
	path: string | null | undefined,
): SourceAddress | null {
	const user = typeof userId === "string" ? userId.trim() : "";
	const key = typeof path === "string" ? path.trim() : "";
	if (!user || !key || bucket !== POST_MEDIA_BUCKET_PUBLIC) return null;
	if (key.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
	if (key.startsWith(`${user}/my-files/`) || key.startsWith(`trial-outputs/${user}/`)) {
		return { provider: "SharedStorage", fileId: key };
	}
	return null;
}

/** `ownSupabaseAddress` of a public or signed storage object URL. */
export function ownSupabaseUrlAddress(
	userId: string | null | undefined,
	url: string,
): SourceAddress | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	const m = parsed.pathname.match(
		/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/,
	);
	if (!m) return null;
	try {
		return ownSupabaseAddress(userId, decodeURIComponent(m[1]), decodeURIComponent(m[2]));
	} catch {
		return null;
	}
}

/** Where an upload landed, from what the storage functions return. */
export function storedAddress(
	userId: string,
	stored: {
		ghl?: { mediaId?: string | null; locationId?: string | null } | null;
		supabase?: { bucket?: string | null; path?: string | null } | null;
	},
): SourceAddress | null {
	if (stored.ghl) return highLevelAddress(stored.ghl.locationId, stored.ghl.mediaId);
	if (stored.supabase) {
		return ownSupabaseAddress(userId, stored.supabase.bucket, stored.supabase.path);
	}
	return null;
}

/**
 * The address a storage ledger row's object is listed under. The ledger's
 * own provider names ("ghl", "supabase") are not address providers.
 */
export function ledgerAddress(record: {
	userId: string;
	provider: string;
	ghlMediaId?: string | null;
	ghlLocationId?: string | null;
	supabaseBucket?: string | null;
	supabasePath?: string | null;
}): SourceAddress | null {
	if (record.provider === "ghl") {
		return highLevelAddress(record.ghlLocationId, record.ghlMediaId);
	}
	if (record.provider === "supabase") {
		return ownSupabaseAddress(record.userId, record.supabaseBucket, record.supabasePath);
	}
	return null;
}

/**
 * A sampled fingerprint a browser sent, checked: 32 lowercase hex and a
 * whole, positive size no smaller than what was stored of it (part 1 of a
 * split upload is smaller than the file it measures, never larger). Null
 * for anything else.
 */
export function sampledContentFrom(
	value: unknown,
	storedBytes?: number | null,
): SampledContent | null {
	if (!value || typeof value !== "object") return null;
	const { sizeBytes, fingerprint } = value as Record<string, unknown>;
	if (!isSampledFingerprint(fingerprint)) return null;
	if (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
		return null;
	}
	if (typeof storedBytes === "number" && storedBytes > 0 && sizeBytes < storedBytes) {
		return null;
	}
	return { sizeBytes, fingerprint };
}

/**
 * The app made `added` from `existing` (a move or a copy of the same bytes):
 * `added` joins its file at the offset `existing` has there, so a copy of a
 * split upload's part keeps that part's place. A conflict (or an offset that
 * differs) is logged and left as it is: joining two files is not decided
 * here. Null when the flag is off or the call failed.
 */
export async function identityCopied(
	db: Db,
	existing: SourceAddress,
	added: SourceAddress,
	opts: IdentityWriteOpts,
): Promise<AddAliasOutcome | null> {
	if (!identityWriteOn()) return null;
	try {
		// Keyed as canonicalOfMany keys its answers: trimmed.
		const now = (await canonicalOfMany(db, [existing], { create: false })).get(
			addressKey({ provider: existing.provider.trim(), fileId: existing.fileId.trim() }),
		);
		const out = await addAlias(db, existing, added, {
			offsetMs: now?.offsetMs ?? 0,
			userId: opts.userId ?? null,
		});
		if (out.outcome === "conflict") {
			warn(
				opts.what,
				`${shown(added)} was not joined to the file of ${shown(existing)}: it is a file of its own (${out.reason})`,
			);
		} else if (out.outcome === "offset-differs") {
			warn(
				opts.what,
				`${shown(added)} already names the file of ${shown(existing)} at another offset; left as it was`,
			);
		}
		return out;
	} catch (err) {
		warn(opts.what, `${shown(added)} was not joined to the file of ${shown(existing)}: ${reason(err)}`);
		return null;
	}
}

/**
 * `address` holds nothing any more: it stops naming its file. Null when the
 * flag is off, the address named none, or the call failed. With
 * SOURCE_STORE_WRITE on, the file's records are removed first where this was
 * its last address, and the address is removed with them, whichever flag
 * named it (the records' writer names every address it writes).
 */
export async function identityGone(
	db: Db,
	address: SourceAddress,
	opts: IdentityWriteOpts,
): Promise<{ canonicalId: string; aliasesLeft: number } | null> {
	await recordsAddressGone(db, address, opts.what);
	if (!identityWriteOn()) return null;
	try {
		return await removeAlias(db, address);
	} catch (err) {
		warn(
			opts.what,
			`${shown(address)} still names its file though it holds nothing now (${reason(err)}); a file stored there next would read as that file`,
		);
		return null;
	}
}

/**
 * The app stored bytes at a new address. With what was measured of them,
 * the size and fingerprint are kept on its file, and `userId` as the
 * address's owner when it had none; without, the address is only named.
 */
export async function identityStored(
	db: Db,
	address: SourceAddress,
	opts: IdentityWriteOpts & { sampled?: SampledContent | null },
): Promise<void> {
	if (!identityWriteOn()) return;
	try {
		if (!opts.sampled) {
			await canonicalOf(db, address);
			return;
		}
		const out = await setFingerprint(db, address, opts.sampled, {
			userId: opts.userId ?? null,
			merge: false,
		});
		if (out.outcome === "conflict") {
			warn(
				opts.what,
				`the file of ${shown(address)} was measured as other bytes; this measurement was not kept`,
			);
		}
	} catch (err) {
		warn(opts.what, `nothing was kept for ${shown(address)}: ${reason(err)}`);
	}
}

// ─── Whose parts: the proof a manifest needs ────────────────────────────────

/**
 * Where a part's media id is looked up: the author's own index of their My
 * Files (provider_file_index, lib/storage/provider-file-index.ts), and only a row
 * whose folder chain reaches the author's own folder in the shared HighLevel
 * location (lib/my-files/held.ts myFilesHeld). A row filed under the author's
 * id alone is not enough: the index's own listings wrote rows of other
 * accounts' folders there (an account on the shared location's connection
 * listing it through the HighLevel provider, lib/mcp/provider-list.ts), and
 * only a listing of the author's own tree chains a row up to their folder.
 * Not storage_objects, whose media id a browser reports
 * (app/api/editor/record-direct-upload); not the index's HighLevel rows under
 * an account's own id, which a pipeline selection writes; not
 * external_media_transcripts.created_by, which the writer of a row claims.
 */
const FILE_INDEX = "provider_file_index";
/** Part ids, or locations, in one read of the index. */
const PROOF_IDS_PER_READ = 100;
/** Location rows in one read, as PostgREST pages them. */
const LOCATION_ROWS = 1000;
/** An account id as ghl_connection_users holds it. */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The providers whose media ids that index can list: SharedStorage (the
 * app's My Files uploads) and HighLevel, the name an upload link into the
 * shared folder gives its files (app/api/upload-link/complete). A part
 * anywhere else is listed by no index of ours, so it is never proven.
 */
const INDEXED_PROVIDERS: ReadonlySet<string> = new Set(["SharedStorage", "HighLevel"]);
/**
 * The provider of a file in a location of someone's own: only these parts
 * are looked for there (ownHighLevelLocations). A SharedStorage part is in
 * the shared location by its name, whose rule is the My Files index alone.
 */
const OWN_LOCATION_PROVIDER = "HighLevel";

/**
 * How a part was shown to be the author's: a path under their own prefix,
 * their My Files index, a walk of their own folder just now, our own listing
 * of a HighLevel location of theirs, or HighLevel asked about that location
 * just now with its own token.
 */
export type PartHeld = "path" | "index" | "walk" | "location index" | "location";
/**
 * Why a part was not: no author, a path outside the author's own prefix,
 * storage no index of ours lists, not listed among the author's files, or,
 * for a HighLevel part of an author with a location of their own, that
 * location was not asked (the index alone was read) or HighLevel did not
 * finish answering (a 429, a failure, the request limit): a later try can
 * prove those two.
 */
export type PartUnproven = "no author" | "path" | "provider" | "not listed" | "location unasked" | "location unfinished";

export interface PartsProof {
	/** How each proven part was proven, by its place in the manifest. */
	held: Map<number, PartHeld>;
	/** The parts not proven, in manifest order: a place and a reason, never an id. */
	unproven: Array<{ part: number; why: PartUnproven }>;
	/** Why HighLevel did not finish answering about the author's own locations, when a part is "location unfinished". Never an id. */
	unfinished?: string;
}

/**
 * HighLevel asked whether these ids are files in these locations, each with
 * its own token (integrations/highlevel/own-location-files.ts askOwnLocations). `found`
 * lists only ids the answer listed as files there; `unfinished` says why the
 * asking stopped short, and then the rest are unknown, not absent.
 */
export type AskOwnLocations = (
	locations: readonly OwnLocation[],
	ids: readonly string[],
) => Promise<Pick<OwnLocationsAnswer, "found" | "unfinished">>;

export interface ProofDeps {
	/**
	 * The file ids a walk of the author's own My Files lists now, asked only
	 * for media ids no index lists (a part uploaded a moment ago is not in it
	 * yet). A live save walks (lib/media/access.ts); the join script walks
	 * with --walk-my-files. Null: no walk.
	 */
	walk?: ((userId: string) => Promise<ReadonlySet<string>>) | null;
	/**
	 * HighLevel parts in a location the author holds through a connection of
	 * their own (ownHighLevelLocations; never the shared location). Absent,
	 * or `ask` null: only our own listing of those locations is read, and a
	 * part it does not list is "location unasked". `ask`: HighLevel is asked
	 * for the rest. Null leaves this rule out altogether.
	 */
	ownLocations?: { ask?: AskOwnLocations | null } | null;
}

/**
 * The HighLevel locations `userId` holds through a connection of their own,
 * newest first: each active location (not the shared one, not one whose
 * install never finished) on a connection they are a member of
 * (ghl_connection_users). It is the rule that lets them browse, upload into
 * and search a location (app/api/ghl/media/browse, app/api/ghl/media/upload-target,
 * app/api/media/search). Everyone on a connection holds its locations alike:
 * an agency's team members each read every file there already. Server rows
 * only: a location a request, a manifest or a file URL names is never one.
 * Throws when they cannot be read.
 */
export async function ownHighLevelLocations(db: Pick<SupabaseClient, "from">, userId: string): Promise<OwnLocation[]> {
	const user = userId.trim();
	// ghl_connection_users.user_id is a uuid: anything else is on no connection (and PostgREST would refuse the read).
	if (!ACCOUNT_ID.test(user)) return [];
	const { data: access, error } = await db.from("ghl_connection_users").select("connection_id").eq("user_id", user);
	if (error) throw new Error(`the HighLevel connections could not be read: ${error.message}`);
	const connections = [
		...new Set(
			((access ?? []) as Array<{ connection_id?: unknown }>).flatMap((r) =>
				typeof r.connection_id === "string" && r.connection_id ? [r.connection_id] : [],
			),
		),
	];
	const rows: Array<{ id: string; location: string; created: string }> = [];
	for (let i = 0; i < connections.length; i += PROOF_IDS_PER_READ) {
		for (let from = 0; ; from += LOCATION_ROWS) {
			const { data, error: readError } = await db
				.from("ghl_locations")
				.select("id, location_id, created_at")
				.in("connection_id", connections.slice(i, i + PROOF_IDS_PER_READ))
				.eq("is_active", true)
				.neq("location_id", sharedGhlLocationId() ?? "")
				.neq("access_token", "pending")
				.neq("access_token", "pending-link")
				.order("created_at", { ascending: false })
				.order("id", { ascending: true })
				.range(from, from + LOCATION_ROWS - 1);
			if (readError) throw new Error(`the HighLevel locations could not be read: ${readError.message}`);
			const page = (data ?? []) as Array<Record<string, unknown>>;
			for (const r of page) {
				if (typeof r.id !== "string" || typeof r.location_id !== "string" || !r.location_id) continue;
				rows.push({ id: r.id, location: r.location_id, created: String(r.created_at ?? "") });
			}
			if (page.length < LOCATION_ROWS) break;
		}
	}
	rows.sort((a, b) => (a.created !== b.created ? (a.created < b.created ? 1 : -1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	const out: OwnLocation[] = [];
	const seen = new Set<string>([sharedGhlLocationId() ?? ""]);
	for (const r of rows) {
		if (seen.has(r.location)) continue;
		seen.add(r.location);
		out.push({ rowId: r.id, locationId: r.location });
	}
	return out;
}

/**
 * The ids among `ids` that our own listing of one of `locations` holds as a
 * live file. Those rows (user_id LOCATION_INDEX_USER, provider HighLevel)
 * are written only by a listing of the location made with that location's
 * own token: integrations/highlevel/folder-index.ts listFolderThroughIndex, through
 * app/api/ghl/media/browse and lib/mcp/provider-list.ts. A pipeline
 * selection writes its rows under its account's own id, never these. Throws
 * when the index cannot be read.
 */
async function locationIndexedIds(
	db: Pick<SupabaseClient, "from">,
	locations: readonly OwnLocation[],
	ids: readonly string[],
): Promise<Set<string>> {
	const out = new Set<string>();
	const where = [...new Set(locations.map((l) => l.locationId))];
	for (let l = 0; l < where.length; l += PROOF_IDS_PER_READ) {
		for (let i = 0; i < ids.length; i += PROOF_IDS_PER_READ) {
			const { data, error } = await db
				.from(FILE_INDEX)
				.select("file_id")
				.eq("user_id", LOCATION_INDEX_USER)
				.eq("provider", OWN_LOCATION_PROVIDER)
				.in("location_id", where.slice(l, l + PROOF_IDS_PER_READ))
				.eq("type", "file")
				.is("gone_at", null)
				.in("file_id", ids.slice(i, i + PROOF_IDS_PER_READ));
			if (error) throw new Error(`the file index could not be read: ${error.message}`);
			for (const row of (data ?? []) as Array<{ file_id?: unknown }>) {
				if (typeof row.file_id === "string") out.add(row.file_id);
			}
		}
	}
	return out;
}

/**
 * Whether `author` is known to hold each part of a split upload (C7). A part
 * stored at a path holds when the path is under the author's own prefix
 * (ownSupabaseAddress). A media id holds when, in this order:
 *   1. the author's My Files index lists it as a live file inside their own
 *      folder (myFilesHeld: its folders chain up to that folder);
 *   2. a HighLevel part only: our own listing of a location the author holds
 *      through a connection of their own (ownHighLevelLocations) lists it;
 *   3. a HighLevel part only, given `ownLocations.ask`: HighLevel, asked
 *      with that location's own token, lists it as a file there;
 *   4. given `walk`: a walk of the author's own My Files lists it now.
 * Anything else is not proven: a manifest names its parts as the browser
 * reported them, and one that names another account's file must not join
 * it. A location id a request or a file URL carries is never read. Throws
 * when the index, the author's own folders or their connections cannot be
 * read.
 */
export async function provePartsHeld(
	db: Pick<SupabaseClient, "from">,
	author: string | null | undefined,
	parts: ReadonlyArray<{ part: number; provider: string; fileId: string }>,
	deps: ProofDeps = {},
): Promise<PartsProof> {
	const user = typeof author === "string" ? author.trim() : "";
	const held = new Map<number, PartHeld>();
	const why = new Map<number, PartUnproven>();
	const listed: Array<{ part: number; provider: string; fileId: string }> = [];
	for (const p of parts) {
		if (!user) why.set(p.part, "no author");
		else if (p.fileId.includes("/")) {
			const own = ownSupabaseAddress(user, POST_MEDIA_BUCKET_PUBLIC, p.fileId);
			if (own && own.provider === p.provider && own.fileId === p.fileId) held.set(p.part, "path");
			else why.set(p.part, "path");
		} else if (INDEXED_PROVIDERS.has(p.provider) && p.fileId) listed.push(p);
		else why.set(p.part, "provider");
	}
	let unfinished: string | undefined;
	if (listed.length) {
		const ids = [...new Set(listed.map((p) => p.fileId))];
		const myFiles = new Map<string, PartHeld>();
		for (const id of await myFilesHeld(db, user, ids)) myFiles.set(id, "index");
		// A location of the author's own answers for HighLevel parts alone.
		const inLocation = new Map<string, PartHeld>();
		const open = () => [
			...new Set(
				listed
					.filter((p) => p.provider === OWN_LOCATION_PROVIDER && !myFiles.has(p.fileId) && !inLocation.has(p.fileId))
					.map((p) => p.fileId),
			),
		];
		let location: "none" | "unasked" | "unfinished" | "answered" = "none";
		const own = deps.ownLocations === null ? null : (deps.ownLocations ?? {});
		if (own && open().length) {
			const locations = await ownHighLevelLocations(db, user);
			if (locations.length) {
				for (const id of await locationIndexedIds(db, locations, open())) inLocation.set(id, "location index");
				const rest = open();
				if (rest.length && own.ask) {
					// An answer that fails proves nothing: those parts stay unproven, for a later try.
					const asked = await own.ask(locations, rest).catch(
						(err): Pick<OwnLocationsAnswer, "found" | "unfinished"> => ({
							found: new Set(),
							unfinished: `the check failed (${reason(err)})`,
						}),
					);
					for (const id of rest) if (asked.found.has(id)) inLocation.set(id, "location");
					location = asked.unfinished ? "unfinished" : "answered";
					if (asked.unfinished && open().length) unfinished = asked.unfinished;
				} else location = rest.length ? "unasked" : "answered";
			}
		}
		const proven = (p: { provider: string; fileId: string }) =>
			myFiles.get(p.fileId) ?? (p.provider === OWN_LOCATION_PROVIDER ? inLocation.get(p.fileId) : undefined);
		const missing = listed.some((p) => !proven(p));
		// A walk that fails proves nothing: those parts stay unproven.
		const walked = missing && deps.walk ? await deps.walk(user).catch(() => null) : null;
		for (const p of listed) {
			const how = proven(p) ?? (walked?.has(p.fileId) ? "walk" : undefined);
			if (how) held.set(p.part, how);
			else if (p.provider === OWN_LOCATION_PROVIDER && location === "unasked") why.set(p.part, "location unasked");
			else if (p.provider === OWN_LOCATION_PROVIDER && location === "unfinished") why.set(p.part, "location unfinished");
			else why.set(p.part, "not listed");
		}
	}
	const unproven = parts.flatMap((p) => {
		const w = why.get(p.part);
		return w ? [{ part: p.part, why: w }] : [];
	});
	const stopped = unfinished && unproven.some((u) => u.why === "location unfinished") ? { unfinished } : {};
	return { held, unproven, ...stopped };
}

const UNPROVEN_SAID: Record<PartUnproven, string> = {
	"no author": "no account wrote the manifest",
	path: "a path outside this account's own storage",
	provider: "in storage no file index of ours lists",
	"not listed": "not listed among its files",
	"location unasked": "not in our listing of its own HighLevel locations, and HighLevel was not asked",
	"location unfinished": "HighLevel did not finish answering about its own locations, so a later try can prove it",
};

/** The unproven parts as a log line says them: places and reasons, never an id or a name. */
export function unprovenNote(proof: Pick<PartsProof, "unproven" | "unfinished">, total: number): string {
	const n = proof.unproven.length;
	const which = proof.unproven.map((u) => `part ${u.part}: ${UNPROVEN_SAID[u.why]}`).join("; ");
	const stopped = proof.unfinished ? `; HighLevel: ${proof.unfinished}` : "";
	return `${n} of ${total} parts ${n === 1 ? "is" : "are"} not a file this account is known to hold (${which})${stopped}`;
}

/**
 * The file ids a fresh walk of a person's own My Files lists itself:
 * HighLevel is asked from their own folder down, and the walk refreshes the
 * index. What the index held from before is left out, also when the walk
 * stopped short and the listing adds it back (`walked`, not `files`): a row
 * there proves nothing unless its folders chain up to their own folder, which
 * the index rule (myFilesHeld) has already read.
 */
export function ownFilesWalk(db: Db): (userId: string) => Promise<ReadonlySet<string>> {
	return async (userId) => {
		// Loaded here only: the listing is server only and reaches HighLevel.
		const { ownSharedStorageListing } = await import("@/lib/media/access");
		// It reads tables through `from` alone; the routes hand in a whole client.
		const listing = await ownSharedStorageListing(db as unknown as SupabaseClient, userId, { fresh: true });
		return new Set((listing.walked ?? []).map((f) => String(f.id || f._id || "").trim()).filter(Boolean));
	};
}

/**
 * HighLevel asked about a writer's own locations while a manifest is saved,
 * within the save's request limit and deadline (LIVE_SAVE_BUDGET,
 * LIVE_SAVE_DEADLINE_MS). Loaded here only: it reaches HighLevel.
 */
function ownLocationsAsk(): AskOwnLocations {
	return async (locations, ids) => {
		const { askOwnLocations, LIVE_SAVE_BUDGET, LIVE_SAVE_DEADLINE_MS } = await import("@/integrations/highlevel/browser");
		return askOwnLocations(locations, ids, { budget: LIVE_SAVE_BUDGET, deadlineMs: LIVE_SAVE_DEADLINE_MS });
	};
}

/** Why a split upload's parts were not joined: its manifest proves nothing, a part is not proven to be the writer's (owner), or part 1 is a part itself. */
export type SplitPartsRefusal = ManifestRefusal | "owner" | "part";

export interface SplitPartJoin {
	/** Its place in the manifest, from 2. */
	part: number;
	address: SourceAddress;
	offsetMs: number;
	/** What source_file_add_alias answered; failed when the call threw, and the parts after it were not tried. */
	outcome: AddAliasOutcome["outcome"] | "failed";
	/** A conflict's reason. */
	reason?: "shared" | "split" | "derived";
}

export interface SplitPartsResult {
	refused?: SplitPartsRefusal;
	parts: SplitPartJoin[];
}

const MANIFEST_REFUSED: Record<ManifestRefusal, string> = {
	"no-manifest": "lists no parts",
	single: "lists one part",
	"not-own": "starts with another file (a re-chunk keeps the file whole)",
	bad: "does not hold together (a start missing or out of order, or a part twice)",
};

/**
 * A split upload's parts manifest was saved on part 1's row (`first`): each
 * later part joins part 1's file at its start, Math.round(startSec * 1000)
 * ms in, one source_file_add_alias at a time in part order (C7). The manifest
 * is read by the rules source_file_join_parts reads it by
 * (lib/source/part-time.ts partsOfManifest): a re-chunk's, whose part 1 is a
 * new copy of a file that stays whole, joins nothing.
 *
 * Before any join, the writer (`opts.userId`, the account that saved the
 * manifest) must be known to hold every part, part 1 included
 * (provePartsHeld: a path under their own prefix, or a media id their own My
 * Files index, our listing of a HighLevel location of their own, HighLevel
 * asked about that location with its own token, or a walk of their folder
 * lists; `deps.walk` and `deps.ownLocations` replace the live lookups). One
 * part that is not proven refuses the whole manifest, logged with places and
 * reasons only, never a file id or name; the script joins it later once a
 * listing or its own lookups prove it (a 429 only delays it). Each joined
 * part's alias carries the writer as its owner. Part 1 must start its file.
 * A part that already has records of its own answers conflict (derived) and
 * is left for scripts/join-split-parts.ts.
 *
 * Null when the flag is off. Never throws: a refusal or conflict is logged as
 * one line, and a failed call too, after which the later parts are not tried
 * (the script joins them).
 */
export async function identitySplitParts(
	db: Db,
	first: SourceAddress,
	manifest: unknown,
	opts: IdentityWriteOpts,
	deps: ProofDeps = {},
): Promise<SplitPartsResult | null> {
	if (!identityWriteOn()) return null;
	const file = {
		provider: typeof first?.provider === "string" ? first.provider.trim() : "",
		fileId: typeof first?.fileId === "string" ? first.fileId.trim() : "",
	};
	try {
		const plan = partsOfManifest(file.fileId, manifest);
		if ("refused" in plan) {
			warn(opts.what, `the parts of ${shown(file)} were not joined: its manifest ${MANIFEST_REFUSED[plan.refused]}`);
			return { refused: plan.refused, parts: [] };
		}
		const writer = typeof opts.userId === "string" && opts.userId.trim() ? opts.userId.trim() : null;
		const proof = await provePartsHeld(
			db,
			writer,
			plan.parts.map((p) => ({ part: p.part, provider: file.provider, fileId: p.fileId })),
			{
				walk: deps.walk === undefined ? ownFilesWalk(db) : deps.walk,
				ownLocations: deps.ownLocations === undefined ? { ask: ownLocationsAsk() } : deps.ownLocations,
			},
		);
		if (proof.unproven.length) {
			warn(opts.what, `the parts of a split upload (${file.provider}) were not joined: ${unprovenNote(proof, plan.parts.length)}`);
			return { refused: "owner", parts: [] };
		}
		const now = (await canonicalOfMany(db, [file], { create: false })).get(addressKey(file));
		if (now && now.offsetMs !== 0) {
			warn(opts.what, `the parts of ${shown(file)} were not joined: it starts ${now.offsetMs} ms into another file`);
			return { refused: "part", parts: [] };
		}
		const out: SplitPartJoin[] = [];
		for (const [i, part] of plan.parts.entries()) {
			if (i === 0) continue;
			const added = { provider: file.provider, fileId: part.fileId };
			const done = { part: part.part, address: added, offsetMs: part.offsetMs };
			try {
				const res = await addAlias(db, file, added, { offsetMs: part.offsetMs, userId: writer });
				if (res.outcome === "conflict") {
					out.push({ ...done, outcome: res.outcome, reason: res.reason });
					warn(
						opts.what,
						`part ${part.part} of ${shown(file)} (${shown(added)}) was not joined: it is a file of its own (${res.reason}); scripts/join-split-parts.ts can join it`,
					);
				} else {
					out.push({ ...done, outcome: res.outcome });
					if (res.outcome === "offset-differs") {
						warn(opts.what, `part ${part.part} of ${shown(file)} (${shown(added)}) names the file at another start; left as it was`);
					}
				}
			} catch (err) {
				out.push({ ...done, outcome: "failed" });
				warn(opts.what, `part ${part.part} of ${shown(file)} (${shown(added)}) and the parts after it were not joined: ${reason(err)}`);
				break;
			}
		}
		return { parts: out };
	} catch (err) {
		warn(opts.what, `the parts of ${shown(file)} were not joined: ${reason(err)}`);
		return null;
	}
}
