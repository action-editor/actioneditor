/**
 * The source store's one access gate (plan F2; Stage 4 row 4.5). Server
 * only: it reads what a person can reach and the file identity, and the
 * canonical ids it holds never leave the server.
 *
 * `storeGate` turns a person into the store's file filter:
 *   recentReachableKeys (every address they may open, with the sources that
 *   failed or were cut) → partSpansOf (each address's canonical id, offset
 *   and the next part's start, in one call per IDENTITY_BATCH addresses;
 *   nothing is named: an address nobody named has no records) → the
 *   canonical ids' file keys. Until source_file_part_spans is deployed, the
 *   ids come from canonicalOfMany ({ create: false }) and the part starts
 *   from readPartStarts, as before.
 * The answer is a sealed StoreScope, which every request-serving read of
 * lib/source/store/store takes; a read refuses a plain list. So:
 *   - a file a client names is read only when it is reachable; one that is
 *     not is dropped and counted (`dropped`), never named or looked up;
 *   - reach gaps (`gaps`, `notSearched`, `truncated`) ride on the scope into
 *     every answer;
 *   - a file reached by several addresses is answered only through one of
 *     them (scope.ts addressAt), never through an address the person did not
 *     reach, and on that address's own clock;
 *   - a split file reached only in some parts is read only in those parts
 *     (`ranges`), from the part starts of all its addresses;
 *   - except that whoever reaches part 1 of a split upload reads the whole
 *     file (owner decision, 2026-11-17): listings show part 1 for the whole
 *     upload. Part 1 is the one address at offset 0 whose own parts manifest
 *     names the file as the join made it (partOneOf): the address itself
 *     first, then every later part by its id, each an address of this file
 *     under the same provider at that start, and no part of the file left
 *     out. A manifest's starts alone prove nothing, since whoever claims a
 *     transcript row can write any; two addresses that both qualify contest
 *     part 1 and neither reads the whole file. Someone who reaches only a
 *     later part, or a copy of part 1 without that manifest, still reads only
 *     what they reach.
 *
 * The filter's size: the scope names every reachable
 * file by key; the turbopuffer store sends them TEXT_FILES_PER_QUERY to a
 * query, and storeQuery packs those into requests of 16 slots.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type ReachableDeps, type ReachableSet, reachGaps, reachNotSearched, recentReachableKeys } from "@/lib/media/search/reachable";
import { reachableKeyOf } from "@/lib/media/search/types";
import {
	addressKey,
	type CanonicalRef,
	canonicalOfMany,
	partSpansOf,
	type SourceAddress,
	SourceIdentityError,
} from "@/lib/source/identity";
import { type ManifestParts, partsOfManifest } from "@/lib/source/part-time";
import { releaseUnreached } from "./holder-copy";
import { canonicalFileKey } from "./records/ids";
import { sealScope } from "./store/scope";
import { sourceStoreReady } from "./turbopuffer";
import type { ScopeAddress, ScopeFile, ScopeRange, StoreScope } from "./store/types";

type Db = SupabaseClient;

export interface GateOptions {
	/** Files a client asked about. Each is kept only when reachable; the others are dropped and counted. */
	requested?: readonly SourceAddress[];
	/** Narrow to one pipeline's files (viewer access is checked by the reach listing). */
	pipelineId?: string;
}

export interface GateDeps {
	reach?: typeof recentReachableKeys;
	reachDeps?: ReachableDeps;
	/** With either of these two, the gate reads ids and part starts apart, as before source_file_part_spans. */
	canonicalOfMany?: typeof canonicalOfMany;
	partStarts?: (supabase: Db, canonicalIds: readonly string[]) => Promise<Map<string, number[]>>;
	partSpans?: typeof partSpansOf;
	/** Every address of some split files (readFileAliases). */
	fileAliases?: (supabase: Db, canonicalIds: readonly string[]) => Promise<FileAliases>;
	/** The parts manifests some addresses hold as their own, read by the join's rules (readManifests). */
	manifests?: (supabase: Db, addresses: readonly SourceAddress[]) => Promise<Map<string, ManifestParts>>;
	/** Ends the person's holds on files outside a complete reach (holder-copy.ts releaseUnreached). */
	release?: (supabase: Db, userId: string, reached: ReadonlySet<string>) => Promise<number>;
}

/** One address of a file, where it starts on it (source_file_aliases). */
export interface FileAlias extends SourceAddress {
	offsetMs: number;
}

/** The addresses readFileAliases read. */
export interface FileAliases {
	/** Every address of each file, by canonical id. */
	aliases: Map<string, FileAlias[]>;
	/** Files with more addresses than the read takes: not all were read, and none of them has a part 1. */
	cut: Set<string>;
}

/** The gate could not build a safe scope: the read must not run. */
export class StoreGateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StoreGateError";
	}
}

/** Canonical ids in one read of the split parts (an `in` filter, as reachable.ts keeps URLs short). */
export const PART_IDS_PER_READ = 100;
const PART_READS_AT_ONCE = 4;
const PART_ROWS_MAX = 1000;

/**
 * Where each file's later parts start (aliases with an offset above 0), for
 * the canonical ids given. A file with none is one part. Throws when a read
 * fails: without it a part the person cannot reach could be read.
 */
export async function readPartStarts(supabase: Db, canonicalIds: readonly string[]): Promise<Map<string, number[]>> {
	const out = new Map<string, number[]>();
	const ids = [...new Set(canonicalIds)];
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += PART_IDS_PER_READ) chunks.push(ids.slice(i, i + PART_IDS_PER_READ));
	const read = async (chunk: string[]) => {
		const { data, error } = (await supabase
			.from("source_file_aliases")
			.select("canonical_id, offset_ms")
			.in("canonical_id", chunk)
			.gt("offset_ms", 0)
			.limit(PART_ROWS_MAX)) as { data: Array<{ canonical_id: string; offset_ms: number }> | null; error: { message: string } | null };
		if (error) throw new StoreGateError(`the split parts could not be read: ${error.message}`);
		if ((data ?? []).length >= PART_ROWS_MAX) throw new StoreGateError("too many split parts to read in one go");
		for (const row of data ?? []) {
			const starts = out.get(row.canonical_id) ?? [];
			starts.push(Number(row.offset_ms));
			out.set(row.canonical_id, starts);
		}
	};
	for (let i = 0; i < chunks.length; i += PART_READS_AT_ONCE) await Promise.all(chunks.slice(i, i + PART_READS_AT_ONCE).map(read));
	return out;
}

/** Rows one read of the aliases returns at most: PostgREST's max_rows (supabase/config.toml). */
export const ALIAS_ROWS_PER_READ = 1000;
/** Reads of one chunk's aliases before the files not yet read whole are left without a part 1. */
export const ALIAS_READS_PER_CHUNK = 5;

/**
 * Every address of each file given (source_file_aliases by canonical id, on
 * its index), PART_IDS_PER_READ files to a read, PART_READS_AT_ONCE reads at
 * once. A read that comes back full may have stopped inside its last file:
 * that file and the ones after it are read again (keyed on the canonical id,
 * so a row added meanwhile cannot shift one out of sight), at most
 * ALIAS_READS_PER_CHUNK reads a chunk. A file that fills a read alone, and
 * the files left after the last read, are `cut`. Throws when a read fails.
 */
export async function readFileAliases(supabase: Db, canonicalIds: readonly string[]): Promise<FileAliases> {
	const out: FileAliases = { aliases: new Map(), cut: new Set() };
	// Postgres orders uuids as their lowercase text sorts: the order below is the read's.
	const ids = [...new Set(canonicalIds)].sort();
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += PART_IDS_PER_READ) chunks.push(ids.slice(i, i + PART_IDS_PER_READ));
	const read = async (chunk: string[]) => {
		let rest = chunk;
		for (let round = 0; rest.length; round++) {
			if (round === ALIAS_READS_PER_CHUNK) {
				for (const id of rest) out.cut.add(id);
				return;
			}
			const { data, error } = (await supabase
				.from("source_file_aliases")
				.select("canonical_id, provider, provider_file_id, offset_ms")
				.in("canonical_id", rest)
				.order("canonical_id")
				.order("provider")
				.order("provider_file_id")
				.limit(ALIAS_ROWS_PER_READ)) as {
				data: Array<{ canonical_id: string; provider: string; provider_file_id: string; offset_ms: number }> | null;
				error: { message: string } | null;
			};
			if (error) throw new StoreGateError(`the split files' addresses could not be read: ${error.message}`);
			const rows = data ?? [];
			const last = rows.length >= ALIAS_ROWS_PER_READ ? String(rows[rows.length - 1].canonical_id) : null;
			for (const row of rows) {
				const canonical = String(row.canonical_id);
				if (canonical === last) continue;
				const list = out.aliases.get(canonical) ?? [];
				list.push({ provider: String(row.provider), fileId: String(row.provider_file_id), offsetMs: Number(row.offset_ms) });
				out.aliases.set(canonical, list);
			}
			if (last === null) return;
			if (rows.every((row) => String(row.canonical_id) === last)) {
				out.cut.add(last);
				rest = rest.filter((id) => id > last);
			} else {
				rest = rest.filter((id) => id >= last);
			}
		}
	};
	for (let i = 0; i < chunks.length; i += PART_READS_AT_ONCE) await Promise.all(chunks.slice(i, i + PART_READS_AT_ONCE).map(read));
	return out;
}

/**
 * The parts manifests these addresses hold as their own
 * (external_media_transcripts.parts_json, which part 1 of a split upload
 * keeps), by addressKey, read by the join's rules (lib/source/part-time.ts
 * partsOfManifest): a manifest whose part 1 is another file (a re-chunk's),
 * one of a single part, or one that does not hold together is left out.
 * Throws when a read fails: without it the gate cannot tell part 1 from a
 * copy of it.
 */
export async function readManifests(supabase: Db, addresses: readonly SourceAddress[]): Promise<Map<string, ManifestParts>> {
	const out = new Map<string, ManifestParts>();
	const wanted = new Set(addresses.map((a) => addressKey(a)));
	const ids = [...new Set(addresses.map((a) => a.fileId))];
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += PART_IDS_PER_READ) chunks.push(ids.slice(i, i + PART_IDS_PER_READ));
	const read = async (chunk: string[]) => {
		const { data, error } = (await supabase
			.from("external_media_transcripts")
			.select("provider, provider_file_id, parts_json")
			.in("provider_file_id", chunk)
			.not("parts_json", "is", null)
			.limit(PART_ROWS_MAX)) as { data: Array<{ provider: string; provider_file_id: string; parts_json: unknown }> | null; error: { message: string } | null };
		if (error) throw new StoreGateError(`the split manifests could not be read: ${error.message}`);
		if ((data ?? []).length >= PART_ROWS_MAX) throw new StoreGateError("too many split manifests to read in one go");
		for (const row of data ?? []) {
			const address = { provider: String(row.provider ?? ""), fileId: String(row.provider_file_id ?? "") };
			if (!wanted.has(addressKey(address))) continue;
			const manifest = partsOfManifest(address.fileId, row.parts_json);
			if (!("refused" in manifest)) out.set(addressKey(address), manifest);
		}
	};
	for (let i = 0; i < chunks.length; i += PART_READS_AT_ONCE) await Promise.all(chunks.slice(i, i + PART_READS_AT_ONCE).map(read));
	return out;
}

/**
 * Part 1 of a split file, by addressKey: the one address at offset 0 whose
 * own manifest names the file as the join made it. Its part 1 is the address
 * itself; every later part it names is an address of this file, under the
 * same provider, at that part's start; and every address of the file past 0
 * starts where a named part starts, so no part is left out. Starts match to
 * the ms (the join's rounding, Math.round against floor(x + 0.5)). Null for
 * a file in one part, when no address qualifies, and when two or more do: a
 * manifest written onto a copy of part 1 naming the real parts contests part
 * 1, and neither address is trusted with the whole file. Pure.
 */
export function partOneOf(aliases: readonly FileAlias[], manifests: ReadonlyMap<string, ManifestParts>): string | null {
	const later = aliases.filter((a) => a.offsetMs > 0);
	if (!later.length) return null;
	const byKey = new Map(aliases.map((a) => [addressKey(a), a] as const));
	const near = (x: number, y: number) => Math.abs(x - y) <= 1;
	const found: string[] = [];
	for (const first of aliases) {
		if (first.offsetMs !== 0) continue;
		const own = manifests.get(addressKey(first));
		if (!own || own.parts[0]?.fileId !== first.fileId) continue;
		const named = own.parts.slice(1);
		const joined = named.every((p) => {
			const a = byKey.get(addressKey({ provider: first.provider, fileId: p.fileId }));
			return a !== undefined && a.offsetMs > 0 && near(a.offsetMs, p.offsetMs);
		});
		if (joined && later.every((a) => named.some((p) => near(a.offsetMs, p.offsetMs)))) found.push(addressKey(first));
	}
	return found.length === 1 ? found[0] : null;
}

/**
 * Part 1 of each split file given (partOneOf), by canonical id: one read of
 * the files' addresses, then one of the manifests their addresses at offset 0
 * hold, reached or not, so a copy cannot pass for part 1 while the real one
 * is out of sight. A file whose addresses were not all read has none.
 */
async function partOnesOf(supabase: Db, canonicalIds: readonly string[], deps: GateDeps): Promise<Map<string, string>> {
	const { aliases, cut } = await (deps.fileAliases ?? readFileAliases)(supabase, canonicalIds);
	const files = [...aliases].filter(([canonical]) => !cut.has(canonical));
	const atStart = files.flatMap(([, list]) => list.filter((a) => a.offsetMs === 0));
	const manifests = atStart.length ? await (deps.manifests ?? readManifests)(supabase, atStart) : new Map<string, ManifestParts>();
	const out = new Map<string, string>();
	for (const [canonical, list] of files) {
		const one = partOneOf(list, manifests);
		if (one) out.set(canonical, one);
	}
	return out;
}

/**
 * The stretches a person may read, from the offsets of the addresses they
 * reach and every part start of the file; undefined when they reach every
 * part. A part runs from its start to the next part's.
 */
export function rangesOf(reachable: readonly number[], partStarts: readonly number[]): ScopeRange[] | undefined {
	const starts = [...new Set([0, ...partStarts, ...reachable].map((n) => Math.max(0, Math.round(n))))].sort((a, b) => a - b);
	const mine = new Set(reachable.map((n) => Math.max(0, Math.round(n))));
	if (starts.every((s) => mine.has(s))) return undefined;
	const out: ScopeRange[] = [];
	for (const [i, s] of starts.entries()) if (mine.has(s)) out.push({ from: s, to: starts[i + 1] ?? null });
	return out;
}

const clean = (a: SourceAddress): SourceAddress => ({ provider: String(a?.provider ?? "").trim(), fileId: String(a?.fileId ?? "").trim() });

/** A function PostgREST does not know (PGRST202), or Postgres (42883): the migration is not applied yet. */
const MISSING_FUNCTION = new Set(["PGRST202", "42883"]);

/**
 * Each named address's file and offset (by addressKey), and the part starts
 * of each file (by canonical id) that bound what those addresses reach. From
 * source_file_part_spans the starts are the next part's start after each
 * address: rangesOf of any of the addresses over those is rangesOf over every
 * part start of the file, since a reached part's range ends at the next start
 * and the next start is what decides whether a part was left out. Without the
 * function (deploy order), and whenever a caller hands in either earlier
 * read, canonicalOfMany then readPartStarts.
 */
async function identityOf(
	supabase: Db,
	addresses: SourceAddress[],
	deps: GateDeps,
): Promise<{ ids: Map<string, CanonicalRef>; starts: Map<string, number[]> }> {
	if (!deps.canonicalOfMany && !deps.partStarts) {
		try {
			const spans = await (deps.partSpans ?? partSpansOf)(supabase, addresses);
			const starts = new Map<string, number[]>();
			for (const span of spans.values()) {
				const list = starts.get(span.canonicalId) ?? [];
				if (span.nextOffsetMs !== null) list.push(span.nextOffsetMs);
				starts.set(span.canonicalId, list);
			}
			return { ids: spans, starts };
		} catch (e) {
			if (!(e instanceof SourceIdentityError && e.code !== null && MISSING_FUNCTION.has(e.code))) throw e;
		}
	}
	const ids = await (deps.canonicalOfMany ?? canonicalOfMany)(supabase, addresses, { create: false });
	const canonical = [...new Set([...ids.values()].map((ref) => ref.canonicalId))];
	const starts = canonical.length ? await (deps.partStarts ?? readPartStarts)(supabase, canonical) : new Map<string, number[]>();
	return { ids, starts };
}

/** One reach set as files by key, with what is needed to narrow it to a request. */
interface GateCore {
	files: Map<string, ScopeFile>;
	/** addressKey → file key. */
	byAddress: Map<string, string>;
	/** Every part start of each file, by key. */
	starts: Map<string, number[]>;
	/** Reachable addresses no canonical id was made for. */
	unnamed: Set<string>;
	/** Reached addresses that are part 1 of their split file (partOneOf): each reads the whole file. */
	holders: Set<string>;
}

async function buildCore(supabase: Db, reach: ReachableSet, deps: GateDeps): Promise<GateCore> {
	const addresses = reach.providers.map((provider, i) => clean({ provider, fileId: reach.fileIds[i] })).filter((a) => a.provider && a.fileId);
	const { ids, starts: parts } = addresses.length
		? await identityOf(supabase, addresses, deps)
		: { ids: new Map<string, CanonicalRef>(), starts: new Map<string, number[]>() };
	const byCanonical = new Map<string, ScopeAddress[]>();
	const unnamed = new Set<string>();
	for (const a of addresses) {
		const ref = ids.get(addressKey(a));
		if (!ref) {
			unnamed.add(addressKey(a));
			continue;
		}
		// The file's own name when the listing knew one (names falls back to the file id).
		const name = reach.keys.get(reachableKeyOf(a.provider, a.fileId))?.name?.trim() || undefined;
		const list = byCanonical.get(ref.canonicalId) ?? [];
		if (!list.some((b) => b.provider === a.provider && b.fileId === a.fileId)) list.push({ ...a, offsetMs: ref.offsetMs, ...(name ? { name } : {}) });
		byCanonical.set(ref.canonicalId, list);
	}
	// Only an address at offset 0 of a split file can be its part 1: those files' addresses and manifests are read, no other.
	const splitAtStart = [...byCanonical].flatMap(([canonical, list]) =>
		(parts.get(canonical) ?? []).length && list.some((a) => a.offsetMs === 0) ? [canonical] : [],
	);
	const partOnes = splitAtStart.length ? await partOnesOf(supabase, splitAtStart, deps) : new Map<string, string>();
	const core: GateCore = { files: new Map(), byAddress: new Map(), starts: new Map(), unnamed, holders: new Set() };
	const keyed = await Promise.all([...byCanonical].map(async ([canonical, list]) => ({ canonical, list, key: await canonicalFileKey(canonical) })));
	for (const { canonical, list, key } of keyed) {
		const starts = parts.get(canonical) ?? [];
		const one = partOnes.get(canonical);
		const holders = one ? list.filter((a) => addressKey(a) === one) : [];
		for (const a of holders) core.holders.add(addressKey(a));
		const ranges = holders.length
			? undefined
			: rangesOf(
					list.map((a) => a.offsetMs),
					starts,
				);
		core.files.set(key, { key, canonical, addresses: list, ...(ranges ? { ranges } : {}) });
		core.starts.set(key, starts);
		for (const a of list) core.byAddress.set(addressKey(a), key);
	}
	return core;
}

/** One core per reach set: a set recentReachableKeys hands out again is the same object for 30 s, and so is its core. */
const cores = new WeakMap<ReachableSet, Promise<GateCore>>();

/** The reach listings whose unreached holds were already released. */
const released = new WeakSet<ReachableSet>();

function coreOf(supabase: Db, reach: ReachableSet, deps: GateDeps): Promise<GateCore> {
	const held = cores.get(reach);
	if (held) return held;
	const made = buildCore(supabase, reach, deps);
	cores.set(reach, made);
	made.catch(() => cores.delete(reach));
	return made;
}

/**
 * The scope of a person's request: every file they may read, or the files
 * they asked about that they may read. Throws when the reach listing or the
 * identity read fails outright (no scope is safer than a wrong one); a reach
 * source that failed or was cut is carried as a gap instead.
 */
export async function storeGate(supabase: Db, userId: string, opts: GateOptions = {}, deps: GateDeps = {}): Promise<StoreScope> {
	const reachOf = deps.reach ?? recentReachableKeys;
	const base = { pipelineId: opts.pipelineId };
	const reach = await reachOf(supabase, userId, base, deps.reachDeps);
	const core = await coreOf(supabase, reach, deps);
	const gaps = reachGaps(reach);
	const notSearched = reachNotSearched(reach);
	// The whole list of what the person reaches, with nothing failed or cut: files they hold in the
	// store and no longer reach leave their namespaces (./holder-copy.ts). Once for each listing.
	if (!opts.pipelineId && !gaps.length && !reach.truncated && !released.has(reach) && sourceStoreReady()) {
		released.add(reach);
		const reached = new Set([...core.files.values()].map((f) => f.canonical));
		void (deps.release ?? releaseUnreached)(supabase, userId, reached).catch((e) => {
			console.warn(`[source-store] files no longer shared were not removed from an account's store: ${e instanceof Error ? e.message : String(e)}`);
		});
	}
	if (!opts.requested) {
		return sealScope({ files: core.files.values(), gaps, notSearched, truncated: reach.truncated, unnamed: core.unnamed.size });
	}

	const asked = new Map<string, SourceAddress>();
	for (const a of opts.requested) {
		const c = clean(a);
		if (c.provider && c.fileId) asked.set(addressKey(c), c);
	}
	const looked: GateCore[] = [core];
	const findIn = (key: string) => looked.find((c) => c.byAddress.has(key) || c.unnamed.has(key));
	// A set cut short may have left a reachable file out: ask once more, for the missing ids only.
	const missing = [...asked].filter(([key]) => !findIn(key));
	if (missing.length && reachGaps(reach).some((g) => g.how === "cut")) {
		const narrow = await reachOf(supabase, userId, { ...base, fileIds: [...new Set(missing.map(([, a]) => a.fileId))] }, deps.reachDeps);
		looked.push(await buildCore(supabase, narrow, deps));
	}

	const picked = new Map<string, { core: GateCore; addresses: ScopeAddress[] }>();
	let dropped = 0;
	let unnamed = 0;
	for (const [key, a] of asked) {
		const c = findIn(key);
		const fileKey = c?.byAddress.get(key);
		if (!c || !fileKey) {
			if (c?.unnamed.has(key)) unnamed += 1;
			else dropped += 1;
			continue;
		}
		const file = c.files.get(fileKey);
		const address = file?.addresses.find((x) => x.provider === a.provider && x.fileId === a.fileId);
		if (!file || !address) {
			dropped += 1;
			continue;
		}
		const entry = picked.get(fileKey) ?? { core: c, addresses: [] };
		entry.addresses.push(address);
		picked.set(fileKey, entry);
	}
	const files: ScopeFile[] = [];
	for (const [key, { core: c, addresses }] of picked) {
		const file = c.files.get(key);
		if (!file) continue;
		// Asked through some addresses: read only the parts those reach, or all of it through part 1.
		const ranges = addresses.some((a) => c.holders.has(addressKey(a)))
			? undefined
			: rangesOf(
					addresses.map((a) => a.offsetMs),
					c.starts.get(key) ?? [],
				);
		files.push({ key, canonical: file.canonical, addresses, ...(ranges ? { ranges } : {}) });
	}
	return sealScope({ files, gaps, notSearched, truncated: reach.truncated, dropped, unnamed });
}
