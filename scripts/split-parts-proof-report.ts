/**
 * Split parts joined to a file whose manifest's author is not known to hold
 * them. Read-only, and it never connects to anything itself:
 *
 *   pnpm exec tsx scripts/split-parts-proof-report.ts --sql
 *
 * prints one read-only block for the SQL editor, and `unprovenJoins(db)`
 * runs the same check over a Supabase client its caller passes in (a test's
 * model, or a client made by hand). Nothing here reads .env.local.
 *
 * A joined part is every alias at an offset past 0 (source_file_aliases). It
 * is proven when a manifest on an address at the start of the same file
 * (external_media_transcripts.parts_json, part 1 that address) lists it, and
 * that row's created_by is known to hold both part 1 and the part, by the
 * rules a join is now checked by (lib/source/identity-write.ts
 * provePartsHeld, our own indexes alone): a path under the author's own
 * prefix, a media id the author's own My Files index lists as a live file
 * inside their own folder (lib/my-files/held.ts: its folders, live rows of
 * that index, chain up to users.ghl_shared_folder_id or one of
 * ghl_shared_folder_copies), or a HighLevel media id our own listing of a
 * location the author may use lists (ownHighLevelLocations). Every other
 * joined part is listed, with why:
 *
 *   no manifest lists it   a copy of a part the app made in the same account
 *                          keeps its part's start too (identityCopied): check
 *                          for a listed part at the same start
 *   no author              the manifest's row was never claimed
 *   part 1 not held        the author does not hold the file the parts join
 *   not held               the author is not known to hold the part: a
 *                          forged manifest, or a file the index has not
 *                          listed inside their folder yet (a row from before
 *                          rows kept their folder, a folder HighLevel made as
 *                          a "(n)" copy that users does not list yet): a walk
 *                          of their folder lists it; run again after one, or
 *                          scripts/join-split-parts.ts --prove-joined --live
 *   part 1: own HighLevel location, needs a live check
 *   own HighLevel location: needs a live check
 *                          a HighLevel part of an author with a location they
 *                          may use that our listing of it does not hold:
 *                          HighLevel can still say it is there
 *                          (scripts/join-split-parts.ts --prove-joined --live
 *                          asks it). Said only when nothing else stands in
 *                          the way: part 1 or the part not held wins.
 *
 * The store gate (lib/source/store/gate.ts) trusts every join it reads, so a
 * part listed here and not explained is split off (lib/source/identity.ts
 * unmerge, source_file_unmerge) before the readers that go through the gate
 * are switched on (SOURCE_STORE_READ).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { sharedGhlLocationId } from "../lib/ghl/shared-location";
import { MY_FILES_CHAIN_DEPTH } from "../lib/my-files/held";
import { LOCATION_INDEX_USER } from "../lib/storage/provider-file-index";
import { addressKey } from "../lib/source/identity";
import { type PartUnproven, provePartsHeld } from "../lib/source/identity-write";

type Db = Pick<SupabaseClient, "from">;

/** The site's shared HighLevel location: GHL_SHARED_LOCATION_ID (or the site setting) of the install the report is run against. */
const SHARED_GHL_LOCATION_ID = sharedGhlLocationId() ?? "<set GHL_SHARED_LOCATION_ID>";

/** A part that needs HighLevel asked, not one that cannot be proven. */
export const LIVE_CHECK_PART_1 = "part 1: own HighLevel location, needs a live check";
export const LIVE_CHECK = "own HighLevel location: needs a live check";

export type UnprovenWhy =
	| "no manifest lists it"
	| "no author"
	| "part 1 not held"
	| "not held"
	| typeof LIVE_CHECK_PART_1
	| typeof LIVE_CHECK;

export interface UnprovenPart {
	provider: string;
	/** Part 1's file id: the row whose manifest lists the part; null when none does. */
	firstId: string | null;
	/** Its place in that manifest; null when none lists it. */
	part: number | null;
	fileId: string;
	offsetMs: number;
	/** That manifest row's created_by; null for none. */
	author: string | null;
	why: UnprovenWhy;
}

/** Rows read a page at a time. */
const PAGE = 500;
/** Ids in one `in` filter, as the join script keeps URLs short. */
const ID_CHUNK = 50;

/**
 * ownHighLevelLocations in SQL: the location row `g` is active, installed,
 * not the shared location, and one `author` (text) may use. The last is the
 * rule of lib/ghl/location-access.ts: linked to the location's own
 * connection, or linked to the one it is on and named by its row, the account
 * of the agency's own install, or signed in at the location or in the
 * agency's own view (or connected one of the two: `install:`).
 */
function ownLocationSql(author: string, g: string): string {
	return `${g}.is_active and ${g}.location_id <> '${SHARED_GHL_LOCATION_ID}'
                     and ${g}.access_token not in ('pending', 'pending-link')
                     and exists (select 1 from public.ghl_connections c
                                  join public.ghl_connection_users u on u.connection_id = c.id and u.user_id::text = ${author}
                                 where c.company_id = 'loc:' || ${g}.location_id
                                    or (c.id = ${g}.connection_id
                                        and (${g}.user_id = u.user_id
                                          or (c.user_id = u.user_id and c.user_type = 'Company' and c.access_token not in ('pending', 'pending-link'))
                                          or exists (select 1 from public.ghl_subaccount_users s
                                                      where s.user_id = u.user_id
                                                        and (s.location_id = ${g}.location_id
                                                          or s.company_id in (c.company_id, 'install:' || c.company_id, 'install:' || ${g}.location_id))))))`;
}

/**
 * myFilesHeld in SQL: `id` is a live file of `author`'s (text) own My Files
 * index whose folder, and each folder above it, is a live folder row of that
 * index, up to one of `roots` (text[]: the author's own folders, from users)
 * within MY_FILES_CHAIN_DEPTH folders. A row with no folder, or a chain that
 * ends anywhere else, holds nothing: a listing by another account wrote
 * other people's files under its own id (lib/my-files/held.ts).
 */
function myFilesSql(author: string, id: string, roots: string): string {
	const mine = (r: string) =>
		`${r}.user_id = ${author} and ${r}.provider = 'SharedStorage' and ${r}.location_id = '${SHARED_GHL_LOCATION_ID}' and ${r}.gone_at is null`;
	return `exists (
                with recursive up(folder, depth) as (
                  select i.parent_id, 0 from public.provider_file_index i
                   where ${mine("i")} and i.type = 'file' and i.file_id = ${id} and i.parent_id is not null
                  union all
                  select f.parent_id, up.depth + 1 from up
                    join public.provider_file_index f on ${mine("f")} and f.type = 'folder' and f.file_id = up.folder
                   where up.depth < ${MY_FILES_CHAIN_DEPTH} and f.parent_id is not null
                )
                select 1 from up where up.folder = any(${roots}))`;
}

/**
 * provePartsHeld's rule in SQL, our own indexes alone: `author` (text) is
 * known to hold the file `id` of `provider`. A path must lie under the
 * author's own prefix with no empty, "." or ".." segment
 * (ownSupabaseAddress); a media id must be a live file in the author's own
 * My Files index inside their own folder (myFilesSql, `roots` their own
 * folders), or, for a HighLevel one, in our own listing of a location of the
 * author's own (rows a listing made with that location's token writes under
 * LOCATION_INDEX_USER).
 */
function heldSql(author: string, provider: string, id: string, roots: string): string {
	return `case
           when ${author} is null then false
           when strpos(${id}, '/') > 0 then
                ${id} !~ '(^|/)(\\.\\.?)?(/|$)'
                and ${provider} = 'SharedStorage'
                and (starts_with(${id}, ${author} || '/my-files/') or starts_with(${id}, 'trial-outputs/' || ${author} || '/'))
           when ${provider} in ('SharedStorage', 'HighLevel') then ${myFilesSql(author, id, roots)}
             or (${provider} = 'HighLevel' and exists (
                select 1 from public.provider_file_index o
                  join public.ghl_locations g on g.location_id = o.location_id
                 where o.user_id = '${LOCATION_INDEX_USER}' and o.provider = 'HighLevel'
                   and o.type = 'file' and o.gone_at is null and o.file_id = ${id}
                   and ${ownLocationSql(author, "g")}))
           else false
         end`;
}

/**
 * A part HighLevel can still prove (the "location unasked" of
 * provePartsHeld): a HighLevel media id of an author with a location they may
 * use. Read only where heldSql said no.
 */
function liveCheckSql(author: string, provider: string, id: string): string {
	return `(${author} is not null and ${provider} = 'HighLevel' and ${id} <> '' and strpos(${id}, '/') = 0
              and exists (select 1 from public.ghl_locations g where ${ownLocationSql(author, "g")}))`;
}

/**
 * Read-only: one line per joined split part that is not proven, with the
 * manifest that lists it (if any), its author and why. For the SQL editor,
 * run as one block.
 */
export const UNPROVEN_JOINS_SQL = `-- Split parts joined to a file whose manifest's author is not known to hold them (C7). Read-only; run as one block.
begin read only;
set local statement_timeout = '30s';

with joined as (
  select a.canonical_id, a.provider, a.provider_file_id as file_id, a.offset_ms
    from public.source_file_aliases a
   where a.offset_ms > 0
),
heads as (
  select h.canonical_id, h.provider, h.provider_file_id as first_id,
         t.created_by::text as author,
         -- The author's own My Files folders: the one named with their id, and HighLevel's copies of it.
         array_remove(array[u.ghl_shared_folder_id] || coalesce(u.ghl_shared_folder_copies, '{}'::text[]), null) as roots,
         case when jsonb_typeof(t.parts_json -> 'parts') = 'array' then t.parts_json -> 'parts' else '[]'::jsonb end as list
    from public.source_file_aliases h
    join public.external_media_transcripts t
      on t.provider = h.provider and t.provider_file_id = h.provider_file_id
    left join public.users u on u.id = t.created_by
   where h.offset_ms = 0
     and h.canonical_id in (select canonical_id from joined)
     and jsonb_typeof(t.parts_json -> 'parts' -> 0 -> 'fileId') = 'string'
     and btrim(t.parts_json -> 'parts' -> 0 ->> 'fileId') = btrim(h.provider_file_id)
),
listed as (
  select hd.canonical_id, hd.provider, hd.first_id, hd.author, hd.roots, e.ord::int as part,
         btrim(e.value ->> 'fileId') as file_id
    from heads hd, jsonb_array_elements(hd.list) with ordinality as e(value, ord)
   where e.ord > 1 and jsonb_typeof(e.value -> 'fileId') = 'string'
),
checked as (
  select j.canonical_id, j.provider, j.file_id, j.offset_ms, l.first_id, l.author, l.part,
         case when l.first_id is null then 'no manifest lists it'
              when l.author is null then 'no author'
              when not ${heldSql("l.author", "j.provider", "l.first_id", "l.roots")}
               and not ${liveCheckSql("l.author", "j.provider", "l.first_id")} then 'part 1 not held'
              when not ${heldSql("l.author", "j.provider", "j.file_id", "l.roots")}
               and not ${liveCheckSql("l.author", "j.provider", "j.file_id")} then 'not held'
              when not ${heldSql("l.author", "j.provider", "l.first_id", "l.roots")} then '${LIVE_CHECK_PART_1}'
              when not ${heldSql("l.author", "j.provider", "j.file_id", "l.roots")} then '${LIVE_CHECK}'
         end as why
    from joined j
    left join listed l
      on l.canonical_id = j.canonical_id and l.provider = j.provider and l.file_id = j.file_id
),
parts as (
  select provider, file_id, offset_ms,
         bool_or(why is null) as proven,
         (array_agg(first_id order by first_id))[1] as first_id,
         (array_agg(part order by first_id, part))[1] as part,
         (array_agg(author order by first_id, part))[1] as author,
         (array_agg(why order by first_id, part))[1] as why
    from checked
   group by canonical_id, provider, file_id, offset_ms
)
select provider, first_id, part, file_id, offset_ms, author, why,
       count(*) over () as unproven_parts
  from parts
 where not proven
 order by provider, first_id nulls first, part, file_id
 limit 500;

rollback;
`;

interface AliasRow {
	canonical_id: string;
	provider: string;
	provider_file_id: string;
	offset_ms: number;
}

interface ManifestRow {
	provider: string;
	provider_file_id: string;
	created_by: string | null;
	parts_json: unknown;
}

function rowsOf<T>(res: { data: unknown; error: { message: string } | null }, what: string): T[] {
	if (res.error) throw new Error(`${what}: ${res.error.message}`);
	return (Array.isArray(res.data) ? res.data : []) as T[];
}

function chunks<T>(list: readonly T[], size = ID_CHUNK): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}

/** SQL's btrim(text): the spaces at both ends, nothing else. */
const spaceTrim = (s: string) => s.replace(/^ +| +$/g, "");

/**
 * The parts a manifest lists after part 1, as the SQL reads them: part 1 must
 * name the file the manifest is kept on, and each later entry with a string
 * file id counts at its place (from 2), without the spaces at its ends. No
 * rule about starts, unlike a join's reading (partsOfManifest): a manifest
 * changed after its join still says what it lists. Null when it lists none.
 */
export function listedParts(firstId: string, raw: unknown): Array<{ part: number; fileId: string }> | null {
	const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { parts?: unknown }).parts : undefined;
	if (!Array.isArray(list)) return null;
	const idOf = (entry: unknown) => {
		const id = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as { fileId?: unknown }).fileId : undefined;
		return typeof id === "string" ? spaceTrim(id) : null;
	};
	if (!list.length || idOf(list[0]) !== spaceTrim(firstId)) return null;
	return list.flatMap((entry, i) => {
		const id = i > 0 ? idOf(entry) : null;
		return id !== null ? [{ part: i + 1, fileId: id }] : [];
	});
}

/**
 * Why a manifest does not prove one of its joined parts, as the SQL says it:
 * no author; part 1, then the part, that nothing can prove; part 1, then the
 * part, that only HighLevel can ("location unasked"); null when both are
 * proven. Pure.
 */
export function joinWhy(author: boolean, first: PartUnproven | undefined, part: PartUnproven | undefined): UnprovenWhy | null {
	const live = (w: PartUnproven | undefined) => w === "location unasked";
	if (!author) return "no author";
	if (first && !live(first)) return "part 1 not held";
	if (part && !live(part)) return "not held";
	if (first) return LIVE_CHECK_PART_1;
	if (part) return LIVE_CHECK;
	return null;
}

/**
 * What UNPROVEN_JOINS_SQL lists, over a client the caller passes in: every
 * joined part (an alias past offset 0) that no manifest proves, by the same
 * rules (provePartsHeld, our own indexes alone: HighLevel is not asked).
 * Reads only: the aliases a page at a time, the starts of their files, those
 * files' manifests, the authors' index rows, their own My Files folders
 * (users) and the folder rows above a part, and the HighLevel connections
 * and locations of authors with a HighLevel part no My Files index lists.
 * Throws when a read fails.
 */
export async function unprovenJoins(db: Db): Promise<UnprovenPart[]> {
	const joined: AliasRow[] = [];
	for (let from = 0; ; from += PAGE) {
		const page = rowsOf<AliasRow>(
			await db
				.from("source_file_aliases")
				.select("canonical_id, provider, provider_file_id, offset_ms")
				.gt("offset_ms", 0)
				.order("canonical_id")
				.order("provider")
				.order("provider_file_id")
				.range(from, from + PAGE - 1),
			"source_file_aliases",
		);
		joined.push(...page);
		if (page.length < PAGE) break;
	}
	if (!joined.length) return [];

	// The addresses at the start of each file a part joined: where its manifest is kept.
	const heads: AliasRow[] = [];
	for (const chunk of chunks([...new Set(joined.map((j) => j.canonical_id))])) {
		heads.push(
			...rowsOf<AliasRow>(
				await db.from("source_file_aliases").select("canonical_id, provider, provider_file_id, offset_ms").in("canonical_id", chunk).eq("offset_ms", 0),
				"source_file_aliases",
			),
		);
	}
	const manifests = new Map<string, ManifestRow>();
	const wanted = new Set(heads.map((h) => addressKey({ provider: h.provider, fileId: h.provider_file_id })));
	for (const chunk of chunks([...new Set(heads.map((h) => h.provider_file_id))])) {
		const rows = rowsOf<ManifestRow>(
			await db
				.from("external_media_transcripts")
				.select("provider, provider_file_id, created_by, parts_json")
				.in("provider_file_id", chunk)
				.not("parts_json", "is", null),
			"external_media_transcripts",
		);
		for (const row of rows) {
			const key = addressKey({ provider: row.provider, fileId: row.provider_file_id });
			if (wanted.has(key)) manifests.set(key, row);
		}
	}

	// Each head's manifest: the joined parts it lists, proven against its author in one go.
	const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
	const byCanonical = new Map<string, AliasRow[]>();
	for (const j of joined) byCanonical.set(j.canonical_id, [...(byCanonical.get(j.canonical_id) ?? []), j]);
	type Listing = { firstId: string; author: string | null; part: number; why: UnprovenWhy | null };
	const listings = new Map<string, Listing[]>();
	for (const head of heads) {
		const row = manifests.get(addressKey({ provider: head.provider, fileId: head.provider_file_id }));
		const named = row ? listedParts(head.provider_file_id, row.parts_json) : null;
		if (!row || !named) continue;
		const mine = (byCanonical.get(head.canonical_id) ?? []).filter((j) => j.provider === head.provider);
		const listed = named.flatMap((p) => {
			const j = mine.find((x) => x.provider_file_id === p.fileId);
			return j ? [{ j, part: p.part }] : [];
		});
		if (!listed.length) continue;
		const proof = await provePartsHeld(
			db,
			row.created_by,
			[{ part: 1, provider: head.provider, fileId: head.provider_file_id }, ...listed.map(({ j, part }) => ({ part, provider: j.provider, fileId: j.provider_file_id }))],
			{ walk: null, ownLocations: { ask: null } },
		);
		const unproven = new Map<number, PartUnproven>(proof.unproven.map((u) => [u.part, u.why]));
		for (const { j, part } of listed) {
			const why = joinWhy(!!row.created_by, unproven.get(1), unproven.get(part));
			const key = addressKey({ provider: j.provider, fileId: j.provider_file_id });
			listings.set(key, [...(listings.get(key) ?? []), { firstId: head.provider_file_id, author: row.created_by, part, why }]);
		}
	}

	const out: UnprovenPart[] = [];
	for (const j of joined) {
		const all = listings.get(addressKey({ provider: j.provider, fileId: j.provider_file_id })) ?? [];
		if (all.some((l) => l.why === null)) continue;
		// Of several manifests that list it, the first by part 1's id says why, as the SQL picks.
		const first = [...all].sort((a, b) => cmp(a.firstId, b.firstId) || a.part - b.part)[0];
		out.push({
			provider: j.provider,
			firstId: first?.firstId ?? null,
			part: first?.part ?? null,
			fileId: j.provider_file_id,
			offsetMs: Number(j.offset_ms),
			author: first?.author ?? null,
			why: first?.why ?? "no manifest lists it",
		});
	}
	// The SQL's order: provider, the manifest (none first), the place, the id.
	return out.sort(
		(a, b) =>
			cmp(a.provider, b.provider) ||
			(a.firstId === null ? (b.firstId === null ? 0 : -1) : b.firstId === null ? 1 : cmp(a.firstId, b.firstId)) ||
			(a.part ?? 0) - (b.part ?? 0) ||
			cmp(a.fileId, b.fileId),
	);
}

const USAGE = `Split parts joined to a file whose manifest's author is not known to hold them. Read-only.
  --sql   print the read-only SQL for the SQL editor
From code: unprovenJoins(db) over a Supabase client you pass in. This script never connects by itself.`;

function main(argv: string[]): number {
	if (argv.includes("--sql")) {
		console.log(UNPROVEN_JOINS_SQL);
		return 0;
	}
	console.log(USAGE);
	return 1;
}

const invokedDirectly = /(^|[\\/])split-parts-proof-report\.[cm]?[jt]s$/.test(process.argv[1] ?? "");
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
