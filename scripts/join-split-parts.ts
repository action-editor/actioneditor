/**
 * Join the parts of split uploads made before C7 to one file each.
 *
 * A large upload is stored as part files, each its own address; part 1's
 * transcript row holds the manifest (external_media_transcripts.parts_json).
 * A new upload's parts join part 1's file as the manifest is saved
 * (SOURCE_IDENTITY_WRITE). An earlier upload's parts were indexed one by one,
 * so the ordinary join refuses them (a file with records of its own is never
 * folded into another); this script asks source_file_join_parts
 *, whose
 * proof is the manifest row the database reads itself.
 *
 *   pnpm exec tsx scripts/join-split-parts.ts --list [--user <id>] [--file <provider> <id>]
 *   pnpm exec tsx scripts/join-split-parts.ts --dry-run [--limit N] [--live]
 *   pnpm exec tsx scripts/join-split-parts.ts --go [--limit N] [--retry] [--ledger <path>] [--live]
 *   pnpm exec tsx scripts/join-split-parts.ts --prove-joined [--limit N] [--live] [--ids]
 *   pnpm exec tsx scripts/join-split-parts.ts --sql
 *
 * --list     every manifest and how far its parts are joined
 * --dry-run  the files --go would join now, and each part's state
 * --go       join them: one source_file_join_parts call per file, in turn
 * --prove-joined  read-only: the uploads with parts already joined to part
 *            1's file, each proven again (part 1 and its joined parts), one
 *            line per upload with counts and reasons and no id (--ids adds
 *            them), then the totals. Joins nothing, splits nothing off,
 *            writes no ledger.
 * --limit N  at most N files this run (50)
 * --user <id>, --file <provider> <file id>   only these manifests
 * --retry    join again a file the ledger says was done (one whose parts
 *            answered conflict, after the conflict was dealt with), or whose
 *            parts were not proven (once a listing or a live lookup can)
 * --ledger <path>  where each join's answer is kept (.tmp/join-split-parts.jsonl)
 * --sql      the read-only SQL that lists split files and their join state
 *
 * The live lookups (with --dry-run, --go and --prove-joined; without them
 * the proof reads our own indexes alone and asks HighLevel nothing):
 * --ask-locations   a HighLevel part of an author with a location of their
 *            own is looked for in it, HighLevel asked with that location's
 *            own token (integrations/highlevel/own-location-files.ts: GET /medias/files
 *            only, newest first, at most --ghl-budget requests (40) and
 *            --ghl-locations locations (5) per manifest). After a 429 the
 *            run asks HighLevel nothing more about locations.
 * --walk-my-files   one fresh walk of each author's My Files per run, for a
 *            media id the index does not list inside their folder
 *            (lib/media/access.ts ownSharedStorageListing, as a live save
 *            walks: it refreshes our own index of that folder, never
 *            HighLevel). Only what the walk itself lists proves a part: the
 *            index rows a partial walk adds back do not. It walks their own
 *            folder four levels down, not HighLevel's "(n)" copies of it.
 * --live     both.
 *
 * Reads: manifest rows a page at a time by id (id, provider, file id, owner,
 * parts_json), and the aliases of their parts 50 file ids at a time, each a
 * small read on a primary key or index, dropped by the client after
 * REQUEST_MS (PostgREST's own statement timeout ends it sooner). The proof
 * reads the authors' index rows, HighLevel connections and locations the
 * same way. Nothing reads information_schema.
 *
 * Writes, with --go only, through source_file_join_parts: an alias for each
 * part at its start (a new row, or its row re-pointed from the file it named
 * on its own), and the delete of that file's source_files row when nothing
 * was made from the part. Rows keyed by a part's address (its transcript,
 * vision rows, captions, voices, cards, links) are not read, rewritten or
 * moved; records the source store holds under the file a part named before
 * stay under that id, which the ledger keeps (`kept`) for whoever removes
 * them. Resumable: a run reads the ledger back and skips the files it lists
 * as done, and a file whose parts all name part 1's file is never asked again.
 *
 * The proof (a forged parts manifest): a manifest names its parts as a
 * browser reported them, so before a file is joined the account that wrote
 * its manifest (the row's created_by; the save routes let only that account
 * write a manifest of the row's own upload) must be known to hold every
 * part, part 1 included (lib/source/identity-write.ts provePartsHeld): a
 * path under its own prefix, or a media id its own My Files index lists
 * inside its own folder (lib/my-files/held.ts: the row's folders chain up to
 * users.ghl_shared_folder_id or a copy of it), or
 * a HighLevel media id our own listing of a location it holds through a
 * connection of its own lists; with the live lookups above, HighLevel's
 * answer about that location, and a fresh walk of its My Files. A file with
 * one part not proven is not joined (`unproven` in the ledger, with places
 * and reasons; --retry asks again: a part in an own location the index has
 * not listed reads "location unasked" until --ask-locations, and a 429 leaves
 * "location unfinished"). The database reads the manifest again when it
 * joins, so a part its answer joined that the proof did not cover (the
 * manifest changed in between) is split off again at once (unmerge) and
 * named in the ledger (`undone`).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { type AskOptions, askOwnLocations, MAX_LOCATIONS, type OwnLocation, type OwnLocationsAnswer, SCRIPT_BUDGET } from "../integrations/highlevel/own-location-files";
import { addressKey, type JoinPartsOutcome, joinSplitParts, unmerge } from "../lib/source/identity";
import { ownFilesWalk, type PartHeld, type PartsProof, type ProofDeps, provePartsHeld, unprovenNote } from "../lib/source/identity-write";
import { type ManifestRefusal, partsOfManifest } from "../lib/source/part-time";

/** A manifest row: part 1's transcript row with its parts. */
export interface ManifestRow {
	id: string;
	provider: string;
	provider_file_id: string;
	created_by: string | null;
	parts_json: unknown;
}

/** An address's alias as source_file_aliases holds it. */
export interface AliasRow {
	provider: string;
	provider_file_id: string;
	canonical_id: string;
	offset_ms: number;
	user_id: string | null;
}

/**
 * Where a later part stands: joined (it names part 1's file at its start),
 * offset-differs (part 1's file, another start: the join leaves it), unnamed
 * (no alias: the join names it), own-file (it names a file of its own: the
 * join re-points it unless that file is shared, split by hand, of another
 * owner, or part 1 of another upload).
 */
export type PartState = "joined" | "offset-differs" | "unnamed" | "own-file";

export interface FileState {
	row: ManifestRow;
	/**
	 * refused: the manifest proves nothing (`refused` says why). part: part 1
	 * starts past the beginning of another file. joined: every later part with
	 * an id names part 1's file. to-join: some do not.
	 */
	state: "refused" | "part" | "joined" | "to-join";
	refused?: ManifestRefusal;
	parts: Array<{ part: number; fileId: string; offsetMs: number; now: PartState }>;
	/** Places of parts the manifest gives no file id. */
	skipped: number[];
}

const keyOf = (provider: string, fileId: string) => addressKey({ provider, fileId });

/** Where a manifest's parts stand, from the aliases of its addresses. Pure. */
export function fileState(row: ManifestRow, aliasOf: (provider: string, fileId: string) => AliasRow | undefined): FileState {
	const plan = partsOfManifest(row.provider_file_id, row.parts_json);
	if ("refused" in plan) return { row, state: "refused", refused: plan.refused, parts: [], skipped: [] };
	const first = aliasOf(row.provider, row.provider_file_id.trim());
	const parts = plan.parts.slice(1).map((p) => {
		const alias = aliasOf(row.provider, p.fileId);
		const now: PartState = !alias
			? "unnamed"
			: first && alias.canonical_id === first.canonical_id
				? Number(alias.offset_ms) === p.offsetMs
					? "joined"
					: "offset-differs"
				: "own-file";
		return { part: p.part, fileId: p.fileId, offsetMs: p.offsetMs, now };
	});
	if (first && Number(first.offset_ms) > 0) return { row, state: "part", parts, skipped: plan.skipped };
	const open = parts.some((p) => p.now === "unnamed" || p.now === "own-file");
	return { row, state: open ? "to-join" : "joined", parts, skipped: plan.skipped };
}

/** The addresses fileState reads for a page of manifests: part 1 and every part with an id. */
export function addressesOf(rows: readonly ManifestRow[]): Array<{ provider: string; fileId: string }> {
	const out = new Map<string, { provider: string; fileId: string }>();
	for (const row of rows) {
		const add = (fileId: string) => fileId && out.set(keyOf(row.provider, fileId), { provider: row.provider, fileId });
		add(row.provider_file_id.trim());
		const plan = partsOfManifest(row.provider_file_id, row.parts_json);
		if (!("refused" in plan)) for (const p of plan.parts) add(p.fileId);
	}
	return [...out.values()];
}

/**
 * The files --go joins this run, in the order given (manifest id): the ones
 * with a part left to join, less those the ledger lists as done unless
 * `retry`, at most `limit`. Pure.
 */
export function selectForJoin(
	states: readonly FileState[],
	opts: { limit: number; done: ReadonlySet<string>; retry?: boolean },
): FileState[] {
	return states
		.filter((s) => s.state === "to-join")
		.filter((s) => opts.retry || !opts.done.has(keyOf(s.row.provider, s.row.provider_file_id)))
		.slice(0, Math.max(0, opts.limit));
}

/** One line of the ledger: a join's answer, a manifest whose parts were not proven, or why the call failed. */
export interface LedgerEntry {
	at: string;
	provider: string;
	fileId: string;
	manifestId: string;
	outcome: JoinPartsOutcome["outcome"] | "unproven" | "failed";
	reason?: string;
	canonicalId?: string | null;
	parts?: Extract<JoinPartsOutcome, { outcome: "done" }>["parts"];
	/** unproven: the parts not proven, by place and why. */
	unproven?: PartsProof["unproven"];
	/** done: parts the answer joined that the proof did not cover, split off again. */
	undone?: number[];
	error?: string;
}

/**
 * The files the ledger's lines list as done (a call that answered, or parts
 * not proven: --retry asks those again), by address key; a later failure
 * undoes it. Pure.
 */
export function ledgerDone(lines: readonly string[]): Set<string> {
	const done = new Set<string>();
	for (const line of lines) {
		if (!line.trim()) continue;
		let entry: Partial<LedgerEntry>;
		try {
			entry = JSON.parse(line) as Partial<LedgerEntry>;
		} catch {
			continue;
		}
		if (!entry.provider || !entry.fileId) continue;
		const key = keyOf(entry.provider, entry.fileId);
		if (entry.outcome === "done" || entry.outcome === "refused" || entry.outcome === "unproven") done.add(key);
		else done.delete(key);
	}
	return done;
}

/** The proof without a live lookup: our own indexes alone, HighLevel not asked. */
export const INDEX_ONLY: ProofDeps = { walk: null, ownLocations: { ask: null } };

/**
 * Whether the manifest's author (the row's created_by) is known to hold
 * part 1 and every later part with an id (`only`: those places alone), by
 * the lookups `deps` allows (INDEX_ONLY unless the run was given live ones:
 * runLookups). Throws when the index cannot be read.
 */
export function proveManifest(
	supabase: Pick<SupabaseClient, "from">,
	s: FileState,
	deps: ProofDeps = INDEX_ONLY,
	only?: ReadonlySet<number>,
): Promise<PartsProof> {
	const first = { part: 1, provider: s.row.provider, fileId: s.row.provider_file_id.trim() };
	const later = s.parts.filter((p) => !only || only.has(p.part)).map((p) => ({ part: p.part, provider: s.row.provider, fileId: p.fileId }));
	return provePartsHeld(supabase, s.row.created_by, [first, ...later], deps);
}

/** Which live lookups a run makes (--ask-locations, --walk-my-files, --live), and how far each manifest's may go. */
export interface LiveLookups {
	askLocations: boolean;
	walkMyFiles: boolean;
	/** HighLevel requests per manifest (--ghl-budget, SCRIPT_BUDGET). */
	budget: number;
	/** Own locations asked per manifest, newest first (--ghl-locations, MAX_LOCATIONS). */
	maxLocations: number;
}

export interface RunLookups {
	deps: ProofDeps;
	/** HighLevel requests the location checks made so far this run. */
	requests: () => number;
	/** Why the run stopped asking HighLevel about locations (a 429), once it has. */
	stopped: () => string | undefined;
}

/**
 * The proof's lookups for one run. Without a live one, INDEX_ONLY. With
 * --ask-locations, HighLevel is asked about an author's own locations within
 * each manifest's budget, and after a 429 nothing more for the rest of the
 * run (one circuit). With --walk-my-files, each author's My Files is walked
 * at most once a run (a walk that fails stays failed for that author).
 * `make` replaces HighLevel and the walk in a test.
 */
export function runLookups(
	supabase: Pick<SupabaseClient, "rpc" | "from">,
	live: LiveLookups,
	make: {
		ask?: (locations: readonly OwnLocation[], ids: readonly string[], opts: AskOptions) => Promise<OwnLocationsAnswer>;
		walk?: (userId: string) => Promise<ReadonlySet<string>>;
	} = {},
): RunLookups {
	const circuit: { stopped?: string } = {};
	let requests = 0;
	const ask = make.ask ?? askOwnLocations;
	const walkOf = make.walk ?? ownFilesWalk(supabase);
	const walks = new Map<string, Promise<ReadonlySet<string>>>();
	const deps: ProofDeps = {
		walk: live.walkMyFiles
			? (user) => {
					let walk = walks.get(user);
					if (!walk) {
						walk = walkOf(user);
						walks.set(user, walk);
					}
					return walk;
				}
			: null,
		ownLocations: {
			ask: live.askLocations
				? async (locations, ids) => {
						const out = await ask(locations, ids, { budget: live.budget, maxLocations: live.maxLocations, circuit });
						requests += out.requests;
						return out;
					}
				: null,
		},
	};
	return { deps, requests: () => requests, stopped: () => circuit.stopped };
}

/**
 * The later parts already joined to part 1's file (at their start, or at
 * another), by place: what --prove-joined proves again. Empty for a manifest
 * that proves nothing. Pure.
 */
export function joinedPlaces(s: FileState): Set<number> {
	if (s.state === "refused") return new Set();
	return new Set(s.parts.filter((p) => p.now === "joined" || p.now === "offset-differs").map((p) => p.part));
}

/** How a part was proven, as a line counts it. */
const HELD_SAID: Record<PartHeld, string> = {
	path: "own path",
	index: "My Files index",
	walk: "My Files walk",
	"location index": "own location, our listing",
	location: "own location, HighLevel",
};

/**
 * One --prove-joined line: the upload's place in the run, its provider, how
 * many parts were proven again and how, and why the rest were not. No file
 * id, name or account unless `ids`: then the manifest row, part 1's file id,
 * the author and each unproven part's file id. Pure.
 */
export function provenLine(n: number, s: FileState, proof: PartsProof, ids = false): string {
	const total = proof.held.size + proof.unproven.length;
	const how = new Map<string, number>();
	for (const h of proof.held.values()) how.set(HELD_SAID[h], (how.get(HELD_SAID[h]) ?? 0) + 1);
	const held = [...how].map(([label, k]) => `${k} ${label}`).join(", ");
	const said = [
		`#${n}`,
		s.row.provider,
		`${total} parts (part 1 and ${total - 1} joined)`,
		proof.unproven.length ? `not proven: ${unprovenNote(proof, total)}` : `all proven: ${held}`,
	];
	if (proof.unproven.length && held) said.push(`proven: ${held}`);
	if (ids) {
		const fileOf = (part: number) => (part === 1 ? s.row.provider_file_id.trim() : (s.parts.find((p) => p.part === part)?.fileId ?? ""));
		said.push(`manifest ${s.row.id}`, `part 1 ${s.row.provider_file_id.trim()}`, `author ${s.row.created_by ?? "none"}`);
		if (proof.unproven.length) said.push(`unproven ${proof.unproven.map((u) => `${u.part}=${fileOf(u.part)}`).join(" ")}`);
	}
	return said.join("\t");
}

/** The parts a join's answer joined that the proof did not cover (the manifest changed after it was read): split off again. Pure. */
export function joinedUnproven(out: JoinPartsOutcome, s: FileState, proof: PartsProof): Array<{ part: number; fileId: string }> {
	if (out.outcome !== "done") return [];
	const proven = new Set(s.parts.filter((p) => proof.held.has(p.part)).map((p) => p.fileId));
	return out.parts.flatMap((p) => (p.outcome === "joined" && p.fileId && !proven.has(p.fileId) ? [{ part: p.part, fileId: p.fileId }] : []));
}

/** How a join's answer reads in a line: counts per outcome, and the ids kept. Pure. */
export function describeJoin(out: JoinPartsOutcome): string {
	if (out.outcome === "refused") return `refused (${out.reason})`;
	const counts = new Map<string, number>();
	for (const p of out.parts) {
		const label = p.reason ? `${p.outcome} ${p.reason}` : p.outcome;
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [...counts].map(([label, n]) => `${n} ${label}`).join(", ");
}

/**
 * Read-only: one line per split upload with how far its parts are joined
 * (the counts of fileState), the ones with a part left to join first, and
 * on every line the totals. For the SQL editor, run as one block.
 */
export const JOIN_STATE_SQL = `-- Split uploads and how far their parts are joined (C7). Read-only; run as one block.
begin read only;
set local statement_timeout = '15s';

with manifests as (
  select t.provider, t.provider_file_id as first_id, t.parts_json -> 'parts' as list
    from public.external_media_transcripts t
   where t.parts_json is not null
     and jsonb_typeof(t.parts_json -> 'parts') = 'array'
     and jsonb_array_length(t.parts_json -> 'parts') > 1
),
parts as (
  select m.provider, m.first_id, e.ord::int as part,
         case when jsonb_typeof(e.value -> 'fileId') = 'string' then btrim(e.value ->> 'fileId') else '' end as file_id,
         case when jsonb_typeof(e.value -> 'startSec') = 'number'
              then floor((e.value ->> 'startSec')::float8 * 1000 + 0.5)::bigint end as start_ms
    from manifests m, jsonb_array_elements(m.list) with ordinality as e(value, ord)
),
state as (
  select p.provider, p.first_id, p.part, p.file_id, p.start_ms,
         f.canonical_id as first_file, f.offset_ms as first_offset,
         a.canonical_id as part_file, a.offset_ms as part_offset
    from parts p
    left join public.source_file_aliases f on f.provider = p.provider and f.provider_file_id = p.first_id
    left join public.source_file_aliases a on a.provider = p.provider and a.provider_file_id = p.file_id
),
files as (
  select provider, first_id,
         count(*) as parts,
         bool_or(part = 1 and file_id <> btrim(first_id)) as rechunk,
         count(*) filter (where part > 1 and file_id = '') as no_id,
         count(*) filter (where part > 1 and part_file = first_file and part_offset = start_ms) as joined,
         count(*) filter (where part > 1 and part_file = first_file and part_offset <> start_ms) as offset_differs,
         count(*) filter (where part > 1 and file_id <> '' and part_file is null) as unnamed,
         count(*) filter (where part > 1 and part_file is not null and part_file is distinct from first_file) as own_file,
         max(first_offset) as first_offset
    from state
   group by provider, first_id
)
select f.*,
       count(*) over () as split_files,
       count(*) filter (where not f.rechunk and f.unnamed + f.own_file = 0) over () as joined_files
  from files f
 order by f.unnamed + f.own_file = 0, f.provider, f.first_id
 limit 500;

rollback;
`;

// ─── The run ─────────────────────────────────────────────────────────────────

/** A request the client gives up on; PostgREST's own statement timeout ends the query sooner. */
const REQUEST_MS = 30_000;
const PAGE = 200;
const ID_CHUNK = 50;

const USAGE = `Join split uploads' parts to one file each (source_file_join_parts). Nothing is joined without --go.
  --list [--user <id>] [--file <provider> <id>]   every manifest and how far its parts are joined
  --dry-run [--limit N]                           the files --go would join now
  --go [--limit N] [--retry] [--ledger <path>]    join them
  --prove-joined [--limit N] [--ids]              prove the parts already joined again; joins nothing
  --sql                                           the read-only SQL
The proof reads our own indexes alone unless asked to look live (--dry-run, --go, --prove-joined):
  --ask-locations [--ghl-budget N] [--ghl-locations N]   ask HighLevel about the author's own locations
                                                         (GET /medias/files; ${SCRIPT_BUDGET} requests and ${MAX_LOCATIONS} locations per manifest)
  --walk-my-files                                        walk the author's My Files once this run
  --live                                                 both`;

/** A whole number at least `min` given after --name, else `fallback`. */
function count(argv: string[], name: string, fallback: number, min = 0): number {
	const i = argv.indexOf(`--${name}`);
	if (i < 0) return fallback;
	const n = Number((argv[i + 1] ?? "").trim());
	if (!Number.isInteger(n) || n < min) throw new Error(`--${name} takes a whole number from ${min}`);
	return n;
}

function client(): SupabaseClient {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) throw new Error("Supabase is not configured in .env.local");
	const timed: typeof fetch = (input, init) => {
		const limit = AbortSignal.timeout(REQUEST_MS);
		return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
	};
	return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: timed } });
}

function rowsOf<T>(res: { data: unknown; error: { message: string } | null }, what: string): T[] {
	if (res.error) throw new Error(`${what}: ${res.error.message}`);
	return (Array.isArray(res.data) ? res.data : []) as T[];
}

type Only = { user: string | null; file: { provider: string; fileId: string } | null };

/** Manifest rows after `after` (by id), one page. */
async function manifestPage(supabase: SupabaseClient, after: string | null, only: Only): Promise<ManifestRow[]> {
	let query = supabase
		.from("external_media_transcripts")
		.select("id, provider, provider_file_id, created_by, parts_json")
		.not("parts_json", "is", null);
	if (only.user) query = query.eq("created_by", only.user);
	if (only.file) query = query.eq("provider", only.file.provider).eq("provider_file_id", only.file.fileId);
	if (after) query = query.gt("id", after);
	return rowsOf<ManifestRow>(await query.order("id", { ascending: true }).limit(PAGE), "external_media_transcripts");
}

/** The aliases of these addresses, ID_CHUNK file ids a read. */
async function aliasesOf(supabase: SupabaseClient, addresses: Array<{ provider: string; fileId: string }>): Promise<Map<string, AliasRow>> {
	const out = new Map<string, AliasRow>();
	const byProvider = new Map<string, string[]>();
	for (const a of addresses) byProvider.set(a.provider, [...(byProvider.get(a.provider) ?? []), a.fileId]);
	for (const [provider, ids] of byProvider) {
		for (let i = 0; i < ids.length; i += ID_CHUNK) {
			const rows = rowsOf<AliasRow>(
				await supabase
					.from("source_file_aliases")
					.select("provider, provider_file_id, canonical_id, offset_ms, user_id")
					.eq("provider", provider)
					.in("provider_file_id", ids.slice(i, i + ID_CHUNK)),
				"source_file_aliases",
			);
			for (const row of rows) out.set(keyOf(row.provider, row.provider_file_id), row);
		}
	}
	return out;
}

/** Every manifest's state, a page at a time. */
async function allStates(supabase: SupabaseClient, only: Only): Promise<FileState[]> {
	const states: FileState[] = [];
	for (let after: string | null = null; ; ) {
		const page = await manifestPage(supabase, after, only);
		if (!page.length) break;
		const aliases = await aliasesOf(supabase, addressesOf(page));
		for (const row of page) states.push(fileState(row, (provider, fileId) => aliases.get(keyOf(provider, fileId))));
		if (page.length < PAGE) break;
		after = page[page.length - 1].id;
	}
	return states;
}

function partLine(s: FileState): string {
	const counts = new Map<string, number>();
	for (const p of s.parts) counts.set(p.now, (counts.get(p.now) ?? 0) + 1);
	if (s.skipped.length) counts.set("no id", s.skipped.length);
	return [...counts].map(([k, n]) => `${n} ${k}`).join(", ");
}

function readLedger(path: string): string[] {
	return existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
}

function writeLedger(path: string, entry: LedgerEntry): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

async function main(argv: string[]): Promise<number> {
	const has = (name: string) => argv.includes(`--${name}`);
	const value = (name: string, offset = 1) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? (argv[i + offset] ?? "").trim() : "";
	};
	if (has("sql")) {
		console.log(JOIN_STATE_SQL);
		return 0;
	}
	// The read-only check wins over a join asked for in the same breath.
	const mode = has("prove-joined") ? "prove-joined" : has("go") ? "go" : has("dry-run") ? "dry-run" : has("list") ? "list" : null;
	if (!mode) {
		console.log(USAGE);
		return 1;
	}
	const limit = count(argv, "limit", 50);
	const only: Only = {
		user: value("user") || null,
		file: has("file") ? { provider: value("file"), fileId: value("file", 2) } : null,
	};
	if (only.file && (!only.file.provider || !only.file.fileId)) throw new Error("--file takes a provider and a file id");
	const live: LiveLookups = {
		askLocations: has("live") || has("ask-locations"),
		walkMyFiles: has("live") || has("walk-my-files"),
		budget: count(argv, "ghl-budget", SCRIPT_BUDGET, 1),
		maxLocations: count(argv, "ghl-locations", MAX_LOCATIONS, 1),
	};

	// Named through a variable: a test imports this file, so the production type
	// check reads it, and dotenv is only installed beside the dev tools.
	const dotenvModule = "dotenv";
	const { config } = (await import(dotenvModule)) as { config: (o: { path: string }) => unknown };
	config({ path: ".env.local" });
	const supabase = client();
	const lookups = runLookups(supabase, live);
	const looked = () => {
		const said = [live.askLocations ? `HighLevel location requests: ${lookups.requests()}` : "", lookups.stopped() ? `stopped asking: ${lookups.stopped()}` : ""];
		return said.filter(Boolean).join("; ");
	};
	const states = await allStates(supabase, only);

	const byState = new Map<string, number>();
	for (const s of states) byState.set(s.state, (byState.get(s.state) ?? 0) + 1);
	console.log(`${states.length} manifests: ${[...byState].map(([k, n]) => `${n} ${k}`).join(", ") || "none"}`);

	if (mode === "list") {
		for (const s of states) {
			const why = s.state === "refused" ? ` (${s.refused})` : "";
			console.log(`${s.state}${why}\t${s.row.provider} ${s.row.provider_file_id}\t${partLine(s)}`);
		}
		return 0;
	}

	if (mode === "prove-joined") {
		await proveJoinedRun(supabase, states, { limit, ids: has("ids"), deps: lookups.deps });
		if (looked()) console.log(looked());
		return 0;
	}

	const ledgerPath = resolve(value("ledger") || ".tmp/join-split-parts.jsonl");
	const done = ledgerDone(readLedger(ledgerPath));
	const picked = selectForJoin(states, { limit, done, retry: has("retry") });
	const waiting = states.filter((s) => s.state === "to-join").length;
	console.log(`${mode === "go" ? "joining" : "would join"} ${picked.length} of ${waiting} files with a part left to join (ledger ${ledgerPath}: ${done.size} done)`);
	for (const s of picked) {
		const head = `${s.row.provider} ${s.row.provider_file_id}`;
		const base = () => ({ at: new Date().toISOString(), provider: s.row.provider, fileId: s.row.provider_file_id, manifestId: s.row.id });
		let proof: PartsProof;
		try {
			proof = await proveManifest(supabase, s, lookups.deps);
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			if (mode === "go") writeLedger(ledgerPath, { ...base(), outcome: "failed", error });
			console.log(`${head}\tnot proven: ${error}`);
			continue;
		}
		if (proof.unproven.length) {
			if (mode === "go") writeLedger(ledgerPath, { ...base(), outcome: "unproven", unproven: proof.unproven });
			console.log(`${head}\tnot joined: ${unprovenNote(proof, s.parts.length + 1)}`);
			continue;
		}
		if (mode === "dry-run") {
			console.log(`${head}\t${partLine(s)}`);
			continue;
		}
		try {
			const out = await joinSplitParts(supabase, { provider: s.row.provider, fileId: s.row.provider_file_id });
			// The database read the manifest again: a part it joined that the proof did not cover is split off again.
			const undone: number[] = [];
			const left: number[] = [];
			for (const p of joinedUnproven(out, s, proof)) {
				try {
					await unmerge(supabase, { provider: s.row.provider, fileId: p.fileId });
					undone.push(p.part);
				} catch {
					left.push(p.part);
				}
			}
			const note = left.length ? `not split off again, though not proven: part ${left.join(", ")} (scripts/split-parts-proof-report.ts lists it)` : "";
			writeLedger(ledgerPath, {
				...base(),
				outcome: out.outcome,
				canonicalId: out.canonicalId,
				...(out.outcome === "refused" ? { reason: out.reason } : { parts: out.parts }),
				...(undone.length ? { undone } : {}),
				...(note ? { error: note } : {}),
			});
			const said = [describeJoin(out), undone.length ? `split off again, not proven: part ${undone.join(", ")}` : "", note].filter(Boolean);
			console.log(`${head}\t${said.join("; ")}`);
		} catch (e) {
			const error = e instanceof Error ? e.message : String(e);
			writeLedger(ledgerPath, { ...base(), outcome: "failed", error });
			console.log(`${head}\tfailed: ${error}`);
		}
	}
	if (looked()) console.log(looked());
	return 0;
}

/**
 * --prove-joined: each upload with a part already joined to part 1's file,
 * part 1 and those parts proven again by the run's lookups, one line each
 * (provenLine: id-free unless `ids`), then the totals. It only reads: no
 * join, no split, no ledger. Its live lookups are the proof's own: HighLevel
 * reads (a token due for refresh is refreshed, as every read of a location
 * does) and, with --walk-my-files, our own index of the author's My Files.
 */
async function proveJoinedRun(
	supabase: SupabaseClient,
	states: readonly FileState[],
	opts: { limit: number; ids: boolean; deps: ProofDeps },
): Promise<void> {
	const withJoins = states.filter((s) => joinedPlaces(s).size > 0);
	const picked = withJoins.slice(0, opts.limit);
	console.log(`proving again ${picked.length} of ${withJoins.length} uploads with parts joined to part 1's file`);
	const totals = { proven: 0, unproven: 0, failed: 0, parts: 0, partsUnproven: 0 };
	const reasons = new Map<string, number>();
	let n = 0;
	for (const s of picked) {
		n++;
		let proof: PartsProof;
		try {
			proof = await proveManifest(supabase, s, opts.deps, joinedPlaces(s));
		} catch (e) {
			totals.failed++;
			console.log(`#${n}\t${s.row.provider}\tnot proven: ${e instanceof Error ? e.message : String(e)}${opts.ids ? `\tmanifest ${s.row.id}` : ""}`);
			continue;
		}
		totals.parts += proof.held.size + proof.unproven.length;
		totals.partsUnproven += proof.unproven.length;
		if (proof.unproven.length) totals.unproven++;
		else totals.proven++;
		for (const u of proof.unproven) reasons.set(u.why, (reasons.get(u.why) ?? 0) + 1);
		console.log(provenLine(n, s, proof, opts.ids));
	}
	const why = [...reasons].map(([k, c]) => `${c} ${k}`).join(", ");
	console.log(
		`${picked.length} uploads: ${totals.proven} proven whole, ${totals.unproven} with a part not proven, ${totals.failed} not checked (a read failed); ` +
			`${totals.parts} parts, ${totals.partsUnproven} not proven${why ? ` (${why})` : ""}`,
	);
}

const invokedDirectly = /(^|[\\/])join-split-parts\.[cm]?[jt]s$/.test(process.argv[1] ?? "");
if (invokedDirectly) {
	main(process.argv.slice(2)).then(
		(code) => process.exit(code),
		(err) => {
			console.error(err instanceof Error ? err.message : err);
			process.exit(2);
		},
	);
}
