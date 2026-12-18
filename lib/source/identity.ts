/**
 * File identity.
 *
 * Derived data (transcripts, vision rows, cards, links, store records) is
 * keyed by an address, `(provider, fileId)`. The same content under two
 * addresses reads as two files, and a move changes the address, so every move
 * rewrites ids. A canonical id names the content instead: `source_files` has
 * a row per piece of content, `source_file_aliases` a row per address that
 * names it, with where the address starts on the content's timeline (a split
 * upload's later parts) and whose it is when a writer knew
 *.
 *
 * The rules live in those database functions, so two callers cannot break
 * them by racing; this module checks its input and names the outcomes:
 *
 *   - canonicalOf / canonicalOfMany: an address nobody has named gets its own
 *     id at once, and two callers asking at once get the same one.
 *     `{ create: false }` only looks up, and writes nothing.
 *   - addAlias: an address the app made from another (a move, a copy, a split
 *     part at an offset) joins that one's file. When the new address is
 *     already a file with anything of its own (a transcript, an index, cards,
 *     another address, or one split off by hand), it is not folded in: the
 *     outcome is a conflict and joining two files is the caller's decision.
 *   - unmerge (F9): the address gets a new id of its own; what was made under
 *     the old id stays there, so the address is indexed again.
 *   - removeAlias (F3): the address stops naming its file; the answer says
 *     how many still do, so records go only after the last.
 *   - setFingerprint (C5): the size and sampled fingerprint
 *     (lib/source/bundle/fingerprint.ts) are kept on the file. Only with
 *     SOURCE_IDENTITY_FINGERPRINT_MERGE=1 does an address whose own file is
 *     empty join the one file of the same owner with exactly that size and
 *     fingerprint. Never across owners.
 *   - joinSplitParts (C7): the parts a split upload's manifest lists join
 *     part 1's file at their starts, records of their own or not: the
 *     manifest row is the proof.
 *     For uploads whose parts were indexed before they could join.
 *   - partSpansOf: each address's file and offset with where the next part
 *     starts, in one call per IDENTITY_BATCH addresses (the store gate).
 *
 * Server only, and nothing from here may reach a browser: two addresses that
 * share a canonical id hold the same content, so a canonical id, a
 * fingerprint match or a merge outcome sent to a client could tell one person
 * what another has. Only lib/source/identity-write.ts calls this module, from
 * the places the app makes a second address and behind SOURCE_IDENTITY_WRITE;
 * the plan's Track C lists which places are wired.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type Env = Record<string, string | undefined>;
type Db = Pick<SupabaseClient, "rpc" | "from">;

/** A file where it lives: the provider's name for the storage and its id for the file there. */
export interface SourceAddress {
	provider: string;
	fileId: string;
}

export interface CanonicalRef {
	canonicalId: string;
	/** Where the address starts on the file's timeline, in whole milliseconds. */
	offsetMs: number;
}

export interface SourceAlias extends SourceAddress, CanonicalRef {
	/** The account the address belongs to, when the writer knew it. */
	userId: string | null;
	createdAt: string | null;
}

export type AddAliasOutcome =
	/** The new address names the existing file now. `left` is the empty id it named before, now removed. */
	| { outcome: "joined"; canonicalId: string; left: string | null }
	/** It named that file at that offset already. */
	| { outcome: "already"; canonicalId: string }
	/** It names that file at another offset. Nothing changed. */
	| { outcome: "offset-differs"; canonicalId: string }
	/**
	 * It names a file of its own that is more than this address: `shared`,
	 * another address names it too; `split`, an unmerge made it; `derived`,
	 * something was made from it. An address nobody had named but with records
	 * of its own is such a file and gets its own id now. Nothing else changed.
	 */
	| { outcome: "conflict"; canonicalId: string; otherCanonicalId: string; reason: "shared" | "split" | "derived" };

export type UnmergeOutcome =
	/** The address has a new id; `aliasesLeft` addresses still name `previousId`. */
	| { outcome: "split"; canonicalId: string; previousId: string; aliasesLeft: number }
	/** No file was named by that address. */
	| { outcome: "unknown" };

/** What was measured of the bytes at an address. */
export interface ContentFacts {
	sizeBytes: number;
	/** `sampledFingerprint()` of the same bytes. */
	fingerprint: string;
	durationMs?: number | null;
}

export type FingerprintOutcome = {
	/**
	 * set: the file has these facts now. unchanged: it had them. part: the
	 * address starts past the file's beginning (a split part), so its bytes are
	 * a piece and nothing was kept. conflict: the file was measured as
	 * something else, so these bytes are not what its id was made from; nothing
	 * changed. merged: the address joined the one other file of its owner with
	 * these facts (`canonicalId` is that file).
	 */
	outcome: "set" | "unchanged" | "part" | "merged" | "conflict";
	canonicalId: string;
};

/** Where an address sits on its file, and what bounds the part it starts. */
export interface PartSpan extends CanonicalRef {
	/** Where the file's next part starts after this address, in ms: null for the last part and for a file that is not split. */
	nextOffsetMs: number | null;
	/** The file's running time in ms, when known. */
	fileEndMs: number | null;
}

/** Why a manifest joined nothing: lib/source/part-time.ts ManifestRefusal, or part (part 1 is itself a part of another file). */
export type JoinPartsRefusal = "no-manifest" | "single" | "not-own" | "bad" | "part";

export interface JoinedPart {
	/** Its place in the manifest, from 2. */
	part: number;
	/** Its file id; null when the manifest gives it none. */
	fileId: string | null;
	/** Its start on the file, from the manifest. */
	offsetMs: number;
	/**
	 * joined: it names the file at its start now (reason kept: something was
	 * made from it, and `otherCanonicalId`, the file it named before, keeps
	 * its row for whatever is stored under it). already: it did. offset-differs:
	 * it names the file at another start; unchanged. conflict, unchanged:
	 * shared, split, manifest (part 1 of another upload), owner. skipped: no-id.
	 */
	outcome: "joined" | "already" | "offset-differs" | "conflict" | "skipped";
	reason: string | null;
	otherCanonicalId: string | null;
}

export type JoinPartsOutcome =
	| { outcome: "refused"; reason: JoinPartsRefusal; canonicalId: string | null }
	| { outcome: "done"; canonicalId: string; parts: JoinedPart[] };

export class SourceIdentityError extends Error {
	readonly code: string | null;
	constructor(message: string, code: string | null = null) {
		super(message);
		this.name = "SourceIdentityError";
		this.code = code;
	}
}

/** Addresses in one call: a search scope of hundreds is one request. */
export const IDENTITY_BATCH = 1000;

/** source_file_part_spans calls in flight at once. */
const SPAN_CALLS_AT_ONCE = 4;

/** offset_ms and duration_ms are 32-bit integers: 24.8 days. */
const MAX_MS = 2_147_483_647;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINT_RE = /^[0-9a-f]{32}$/;

/**
 * Database errors worth one more try: a serialization failure, a deadlock
 * (two joins holding each other's addresses), and a foreign key that failed
 * because another join landed on the same file first.
 */
const TRY_AGAIN = new Set(["40001", "40P01", "23503"]);

function flagOn(raw: string | undefined): boolean {
	const value = String(raw ?? "")
		.trim()
		.toLowerCase();
	return value === "1" || value === "true";
}

/** SOURCE_IDENTITY_FINGERPRINT_MERGE=1: an exact size and fingerprint match of the same owner may join two files. Off by default. */
export function fingerprintMergeOn(env: Env = process.env): boolean {
	return flagOn(env.SOURCE_IDENTITY_FINGERPRINT_MERGE);
}

/** True for what `sampledFingerprint()` returns: 32 lowercase hex. */
export function isSampledFingerprint(value: unknown): value is string {
	return typeof value === "string" && FINGERPRINT_RE.test(value);
}

/** The key of an address in the maps this module returns. */
export function addressKey(address: SourceAddress): string {
	return `${address.provider}\u0000${address.fileId}`;
}

function cleanAddress(address: SourceAddress, what: string): SourceAddress {
	const provider = typeof address?.provider === "string" ? address.provider.trim() : "";
	const fileId = typeof address?.fileId === "string" ? address.fileId.trim() : "";
	if (!provider || !fileId) throw new SourceIdentityError(`${what}: an address needs a provider and a file id`);
	return { provider, fileId };
}

function wholeMs(value: number | null | undefined, what: string): number | null {
	if (value == null) return null;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new SourceIdentityError(`${what} must be a number of milliseconds, 0 or more`);
	}
	const ms = Math.round(value);
	if (ms > MAX_MS) throw new SourceIdentityError(`${what} is past what the file's timeline holds`);
	return ms;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

function owner(userId: string | null | undefined): string | null {
	const id = typeof userId === "string" ? userId.trim() : "";
	return id || null;
}

async function call(supabase: Db, fn: string, args: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
	for (let attempt = 0; ; attempt++) {
		const { data, error } = (await supabase.rpc(fn, args)) as {
			data: unknown;
			error: { code?: string; message: string } | null;
		};
		if (!error) return Array.isArray(data) ? (data as Array<Record<string, unknown>>) : [];
		if (attempt === 0 && error.code && TRY_AGAIN.has(error.code)) continue;
		throw new SourceIdentityError(`${fn}: ${error.message}`, error.code ?? null);
	}
}

async function idsOf(supabase: Db, addresses: SourceAddress[], create: boolean): Promise<Map<string, CanonicalRef>> {
	const rows = await call(supabase, "source_file_ids", {
		p_providers: addresses.map((a) => a.provider),
		p_file_ids: addresses.map((a) => a.fileId),
		p_create: create,
	});
	const out = new Map<string, CanonicalRef>();
	for (const row of rows) {
		const canonicalId = text(row.canonical_id);
		if (!canonicalId) continue;
		out.set(addressKey({ provider: text(row.provider), fileId: text(row.provider_file_id) }), {
			canonicalId,
			offsetMs: Number(row.offset_ms) || 0,
		});
	}
	return out;
}

/**
 * The canonical id and offset of each address, by `addressKey`, one request
 * per IDENTITY_BATCH addresses. An address nobody has named gets its own id
 * now; with `create: false` it is left out of the answer and nothing is
 * written (for a reader that only needs ids already given).
 */
export async function canonicalOfMany(
	supabase: Db,
	addresses: SourceAddress[],
	opts: { create?: boolean } = {},
): Promise<Map<string, CanonicalRef>> {
	const create = opts.create !== false;
	const unique = new Map<string, SourceAddress>();
	for (const a of addresses) {
		const clean = cleanAddress(a, "canonicalOfMany");
		unique.set(addressKey(clean), clean);
	}
	const all = [...unique.values()];
	const out = new Map<string, CanonicalRef>();
	for (let i = 0; i < all.length; i += IDENTITY_BATCH) {
		const batch = all.slice(i, i + IDENTITY_BATCH);
		let found = await idsOf(supabase, batch, create);
		// The function answers for every address it named; a short answer is asked again once.
		if (create && batch.some((a) => !found.has(addressKey(a)))) {
			found = await idsOf(supabase, batch, create);
			const missing = batch.find((a) => !found.has(addressKey(a)));
			if (missing) throw new SourceIdentityError(`canonicalOfMany: no id came back for ${missing.provider} ${missing.fileId}`);
		}
		for (const [key, ref] of found) out.set(key, ref);
	}
	return out;
}

/** The canonical id of an address; one is made for it if nobody had named it. */
export async function canonicalOf(supabase: Db, address: SourceAddress): Promise<string> {
	const clean = cleanAddress(address, "canonicalOf");
	const ref = (await canonicalOfMany(supabase, [clean])).get(addressKey(clean));
	if (!ref) throw new SourceIdentityError(`canonicalOf: no id came back for ${clean.provider} ${clean.fileId}`);
	return ref.canonicalId;
}

const msOrNull = (value: unknown): number | null => (value == null || value === "" ? null : Number(value));

/**
 * Each named address's file and offset, where its file's next part starts
 * and the file's running time, by `addressKey` (source_file_part_spans): one
 * request per IDENTITY_BATCH addresses, a few at once. Nothing is written; an
 * address nobody has named is left out. Throws SourceIdentityError with the
 * database's code: PGRST202 (or 42883) while the function is not deployed.
 */
export async function partSpansOf(supabase: Db, addresses: SourceAddress[]): Promise<Map<string, PartSpan>> {
	const unique = new Map<string, SourceAddress>();
	for (const a of addresses) {
		const clean = cleanAddress(a, "partSpansOf");
		unique.set(addressKey(clean), clean);
	}
	const all = [...unique.values()];
	const batches: SourceAddress[][] = [];
	for (let i = 0; i < all.length; i += IDENTITY_BATCH) batches.push(all.slice(i, i + IDENTITY_BATCH));
	const out = new Map<string, PartSpan>();
	const read = async (batch: SourceAddress[]) => {
		const rows = await call(supabase, "source_file_part_spans", {
			p_providers: batch.map((a) => a.provider),
			p_file_ids: batch.map((a) => a.fileId),
		});
		for (const row of rows) {
			const canonicalId = text(row.canonical_id);
			if (!canonicalId) continue;
			out.set(addressKey({ provider: text(row.provider), fileId: text(row.provider_file_id) }), {
				canonicalId,
				offsetMs: Number(row.offset_ms) || 0,
				nextOffsetMs: msOrNull(row.next_offset_ms),
				fileEndMs: msOrNull(row.file_end_ms),
			});
		}
	};
	for (let i = 0; i < batches.length; i += SPAN_CALLS_AT_ONCE) {
		await Promise.all(batches.slice(i, i + SPAN_CALLS_AT_ONCE).map(read));
	}
	return out;
}

/** Every address that names a file, oldest first. */
export async function aliasesOf(supabase: Db, canonicalId: string): Promise<SourceAlias[]> {
	if (!UUID_RE.test(text(canonicalId))) throw new SourceIdentityError("aliasesOf: not a canonical id");
	const { data, error } = (await supabase
		.from("source_file_aliases")
		.select("provider, provider_file_id, canonical_id, offset_ms, user_id, created_at")
		.eq("canonical_id", canonicalId)
		.order("created_at", { ascending: true })
		.order("provider", { ascending: true })
		.order("provider_file_id", { ascending: true })) as {
		data: Array<Record<string, unknown>> | null;
		error: { code?: string; message: string } | null;
	};
	if (error) throw new SourceIdentityError(`source_file_aliases: ${error.message}`, error.code ?? null);
	return (data ?? []).map((row) => ({
		provider: text(row.provider),
		fileId: text(row.provider_file_id),
		canonicalId: text(row.canonical_id),
		offsetMs: Number(row.offset_ms) || 0,
		userId: text(row.user_id) || null,
		createdAt: text(row.created_at) || null,
	}));
}

/**
 * The app made `added` from `existing`: a move, a copy, or a split part that
 * starts `offsetMs` into the file (a copy of a part takes that part's
 * offset). `userId` is the account `added` belongs to, when known. See
 * AddAliasOutcome: a conflict changes nothing else.
 *
 * Call it before a move points the database at the new address
 * (lib/storage/ref-rewrite.ts): after that the new address carries the records and
 * reads as a file of its own, so the answer is a conflict.
 */
export async function addAlias(
	supabase: Db,
	existing: SourceAddress,
	added: SourceAddress,
	opts: { offsetMs?: number; userId?: string | null } = {},
): Promise<AddAliasOutcome> {
	const from = cleanAddress(existing, "addAlias");
	const to = cleanAddress(added, "addAlias");
	if (addressKey(from) === addressKey(to)) throw new SourceIdentityError("addAlias: an address is not an alias of itself");
	const offsetMs = wholeMs(opts.offsetMs ?? 0, "addAlias: the offset") ?? 0;
	const [row] = await call(supabase, "source_file_add_alias", {
		p_from_provider: from.provider,
		p_from_file_id: from.fileId,
		p_provider: to.provider,
		p_file_id: to.fileId,
		p_offset_ms: offsetMs,
		p_user_id: owner(opts.userId),
	});
	const outcome = text(row?.outcome);
	const canonicalId = text(row?.canonical_id);
	if (!canonicalId) throw new SourceIdentityError("source_file_add_alias: no answer");
	if (outcome === "joined") return { outcome, canonicalId, left: text(row.other_canonical_id) || null };
	if (outcome === "already" || outcome === "offset-differs") return { outcome, canonicalId };
	const reason = text(row.reason);
	if (outcome === "conflict" && (reason === "shared" || reason === "split" || reason === "derived")) {
		return { outcome, canonicalId, otherCanonicalId: text(row.other_canonical_id), reason };
	}
	throw new SourceIdentityError(`source_file_add_alias: unexpected answer ${outcome} ${reason}`.trim());
}

/** Undo a join (F9): the address gets a new canonical id of its own. */
export async function unmerge(supabase: Db, address: SourceAddress): Promise<UnmergeOutcome> {
	const clean = cleanAddress(address, "unmerge");
	const [row] = await call(supabase, "source_file_unmerge", { p_provider: clean.provider, p_file_id: clean.fileId });
	const outcome = text(row?.outcome);
	if (outcome === "unknown") return { outcome };
	if (outcome === "split" && text(row.canonical_id) && text(row.previous_id)) {
		return {
			outcome,
			canonicalId: text(row.canonical_id),
			previousId: text(row.previous_id),
			aliasesLeft: Number(row.aliases_left) || 0,
		};
	}
	throw new SourceIdentityError(`source_file_unmerge: unexpected answer ${outcome}`.trim());
}

/**
 * The address no longer names its file (F3: the file was removed where it
 * lives). Null when it named none. At `aliasesLeft: 0` the file's records may
 * go; before that, other addresses still read them.
 */
export async function removeAlias(
	supabase: Db,
	address: SourceAddress,
): Promise<{ canonicalId: string; aliasesLeft: number } | null> {
	const clean = cleanAddress(address, "removeAlias");
	const [row] = await call(supabase, "source_file_remove_alias", { p_provider: clean.provider, p_file_id: clean.fileId });
	const canonicalId = text(row?.canonical_id);
	return canonicalId ? { canonicalId, aliasesLeft: Number(row.aliases_left) || 0 } : null;
}

const JOIN_REFUSALS = new Set<string>(["no-manifest", "single", "not-own", "bad", "part"]);
const JOINED_OUTCOMES = new Set<string>(["joined", "already", "offset-differs", "conflict", "skipped"]);

/**
 * Join the parts the manifest on `first`'s row lists to `first`'s file, each
 * at its start (source_file_join_parts): the explicit join for split uploads
 * whose parts were indexed before they could join as they were saved, so
 * addAlias answers them conflict (derived). The manifest row is the proof,
 * read by the database; only aliases change, and nothing made from a part is
 * read or rewritten. One answer per later part, in manifest order. Server
 * only: scripts/join-split-parts.ts.
 */
export async function joinSplitParts(supabase: Db, first: SourceAddress): Promise<JoinPartsOutcome> {
	const clean = cleanAddress(first, "joinSplitParts");
	const rows = await call(supabase, "source_file_join_parts", { p_provider: clean.provider, p_file_id: clean.fileId });
	if (rows.length === 0) throw new SourceIdentityError("source_file_join_parts: no answer");
	const [head] = rows;
	if (text(head.outcome) === "refused") {
		const reason = text(head.reason);
		if (!JOIN_REFUSALS.has(reason)) throw new SourceIdentityError(`source_file_join_parts: unexpected refusal ${reason}`.trim());
		return { outcome: "refused", reason: reason as JoinPartsRefusal, canonicalId: text(head.canonical_id) || null };
	}
	const canonicalId = text(head.canonical_id);
	const parts = rows.map((row): JoinedPart => {
		const outcome = text(row.outcome);
		if (!JOINED_OUTCOMES.has(outcome) || text(row.canonical_id) !== canonicalId) {
			throw new SourceIdentityError(`source_file_join_parts: unexpected answer ${outcome}`.trim());
		}
		return {
			part: Number(row.part),
			fileId: text(row.provider_file_id) || null,
			offsetMs: Number(row.offset_ms) || 0,
			outcome: outcome as JoinedPart["outcome"],
			reason: text(row.reason) || null,
			otherCanonicalId: text(row.other_canonical_id) || null,
		};
	});
	if (!canonicalId) throw new SourceIdentityError("source_file_join_parts: no answer");
	return { outcome: "done", canonicalId, parts };
}

function checkFacts(facts: { sizeBytes: number; fingerprint: string }, what: string): void {
	if (!Number.isSafeInteger(facts?.sizeBytes) || facts.sizeBytes <= 0) {
		throw new SourceIdentityError(`${what}: the size must be a whole number of bytes above 0`);
	}
	if (!isSampledFingerprint(facts.fingerprint)) {
		throw new SourceIdentityError(`${what}: not a sampled fingerprint (32 lowercase hex from sampledFingerprint)`);
	}
}

/**
 * Keep what was measured of the bytes at an address on its file, and the
 * address's owner when it had none. A merge is asked for only while
 * SOURCE_IDENTITY_FINGERPRINT_MERGE is on (and `merge` is not false), and
 * happens only into a file of the same owner. The answer is for server code:
 * never send it, or the canonical id, to a browser.
 */
export async function setFingerprint(
	supabase: Db,
	address: SourceAddress,
	facts: ContentFacts,
	opts: { userId?: string | null; merge?: boolean; env?: Env } = {},
): Promise<FingerprintOutcome> {
	const clean = cleanAddress(address, "setFingerprint");
	checkFacts(facts, "setFingerprint");
	const [row] = await call(supabase, "source_file_set_fingerprint", {
		p_provider: clean.provider,
		p_file_id: clean.fileId,
		p_size_bytes: facts.sizeBytes,
		p_fingerprint: facts.fingerprint,
		p_duration_ms: wholeMs(facts.durationMs, "setFingerprint: the running time"),
		p_user_id: owner(opts.userId),
		p_merge: opts.merge !== false && fingerprintMergeOn(opts.env),
	});
	const outcome = text(row?.outcome);
	const canonicalId = text(row?.canonical_id);
	if (
		canonicalId &&
		(outcome === "set" || outcome === "unchanged" || outcome === "part" || outcome === "merged" || outcome === "conflict")
	) {
		return { outcome, canonicalId };
	}
	throw new SourceIdentityError(`source_file_set_fingerprint: unexpected answer ${outcome}`.trim());
}

/**
 * The files `userId` has with exactly this size and fingerprint, oldest
 * first, leaving out ids an unmerge made. Empty without an owner: a match is
 * never looked for across accounts. Server only, like everything here.
 */
export async function findByFingerprint(
	supabase: Db,
	facts: { sizeBytes: number; fingerprint: string },
	userId: string | null | undefined,
): Promise<string[]> {
	checkFacts(facts, "findByFingerprint");
	const who = owner(userId);
	if (!who) return [];
	const { data, error } = (await supabase.rpc("source_file_fingerprint_matches", {
		p_size_bytes: facts.sizeBytes,
		p_fingerprint: facts.fingerprint,
		p_user_id: who,
	})) as { data: unknown; error: { code?: string; message: string } | null };
	if (error) throw new SourceIdentityError(`source_file_fingerprint_matches: ${error.message}`, error.code ?? null);
	return (Array.isArray(data) ? data : []).map((id) => text(id)).filter(Boolean);
}
