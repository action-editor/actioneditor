/**
 * Find the files whose faces an earlier face model made (face rows naming
 * another model than FACE_MODEL) and queue a face re-index for a few of them
 * at a time: today's model (YuNet + AuraFace) finds their faces again, and
 * only once those are all saved do the earlier faces go, with the file's
 * people, matches, voices and labels found again
 * (lib/source/vision/face-reindex.ts). The tool for any change of face model.
 *
 * Nothing is queued without --go. --list and --dry-run only read. Every read
 * is a small page on an index (face rows by id, index rows by file, jobs by
 * id or by status), runs under PostgREST's statement timeout and is dropped
 * by the client after REQUEST_MS; nothing joins information_schema.
 *
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --list [--user <id>] [--reach]
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --dry-run --limit 3
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --go --file <provider> <file id>
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --go --limit 3 [--pin <instance id>]
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --go --limit 10 --max-live 4
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --go --limit 5 --videos-first
 *   pnpm exec tsx scripts/reindex-legacy-faces.ts --sql
 *
 * --list           files with earlier-model faces: per user, per provider, the
 *                  stills a re-index takes and an estimate of the time; with
 *                  --reach, also whether each file's source can still be read
 *                  (lists the users' storage: slower, and read-only).
 * --dry-run        what --go would queue now, its sources looked up.
 * --go             queue it.
 * --limit N        at most N files this run (5).
 * --max-live N     no more face re-indexes waiting or running at once than N (4).
 * --videos-first   every file of more than one still before every one-still
 *                  file (a photo). Without it shorter files go first, so a
 *                  long video waits behind every photo that is not a
 *                  reference photo.
 * --user <id>      only this account's files.
 * --file <provider> <file id>
 *                  only this file.
 * --pin <instance id>
 *                  hold the queued jobs for one box (a vision replica, or a
 *                  browser editor box whose Chrome takes them after the
 *                  editor-vision grace), e.g. before every replica runs the
 *                  new face model.
 * --retry-kept     queue again a file whose last job finished and kept its
 *                  earlier faces (a guard held them; the server log says why,
 *                  and the list shows how many faces the runner found). A
 *                  file the new model finds no faces in, or under a tenth as
 *                  many, now loses its earlier faces when the run is shown
 *                  whole: only a vision replica's result shows it (a box's
 *                  Chrome sends no face readiness or step counts), so --pin
 *                  one when retrying those. --list counts the files that
 *                  ended so.
 * --retry-stopped  queue again a file whose last job was stopped, and queue at
 *                  all after a job was stopped because its runner made the
 *                  earlier model's faces.
 * --ledger <path>  where the jobs queued are recorded
 *                  (.tmp/reindex-legacy-faces.jsonl). A run reads it back to
 *                  skip files with a live job and to report the ones done.
 * --sql            print the read-only progress SQL (below) and exit.
 *
 * Which files are queued: each holds a face row of another model than
 * FACE_MODEL, has a done index row, no who-is-talking pass or index job live
 * on it, a source a runner can read (`Local` files live only in a browser, a
 * reference photo must still be listed on its avatar or object, a Campaign
 * file is skipped (campaigns were removed), any other file must be among the files
 * its owner can reach), and no job of this driver live, kept or stopped
 * (see --retry-*). Videos before reference photos, so a photo is matched
 * after the videos it appears in have their new faces; shorter files first
 * (see --videos-first). A file's length is its index row's duration; a row
 * that gives none is estimated from the file's last earlier-model face
 * (faceReindexStills: a floor), and its lines say so.
 *
 * Files that cannot be queued are reported with what to do; nothing is
 * deleted here. Their earlier-model rows are never compared with the new
 * model's, so they find no person in any re-indexed file; they keep their
 * boxes in the previewer until the file is indexed again or forgotten.
 */
import { config } from "dotenv";

config({ path: ".env.local" });

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { listReachableKeys } from "../lib/media/search/reachable";
import { reachableKeyOf } from "../lib/media/search/types";
import { entityIdFromFileId, isEntityVisionProvider, resolveEntityIndexFiles } from "../lib/source/vision/entity-refs";
import {
	FACE_REINDEX_ARG,
	type FaceReindexFile,
	type FaceReindexJobState,
	faceReindexJobState,
	faceReindexStills,
	queueFaceReindex,
} from "../lib/source/vision/face-reindex";
import { FACE_MODEL } from "../lib/source/vision/shared/models";

/** Read-only progress, for the SQL editor. Each statement is a scan of a small table or a partial index. */
export const PROGRESS_SQL = `-- Face re-index progress. Read-only; run as one block.
begin read only;
set local statement_timeout = '15s';

-- Face rows by model, and the files that still hold an earlier model's.
select model, count(*) as rows, count(distinct (provider, provider_file_id)) as files
  from public.source_face_embeddings
 group by model
 order by rows desc;

-- Face re-index jobs waiting and running (each on its own partial index).
select 'pending' as status, count(*) from public.mcp_jobs
 where status = 'pending' and tool = 'source_index_vision' and args ->> '${FACE_REINDEX_ARG}' = '${FACE_MODEL}'
union all
select 'running', count(*) from public.mcp_jobs
 where status = 'running' and tool = 'source_index_vision' and args ->> '${FACE_REINDEX_ARG}' = '${FACE_MODEL}';

-- Face re-index jobs that ended in error in the last day, and why (a stop names its reason).
select id, args -> 'files' -> 0 ->> 'provider' as provider, args -> 'files' -> 0 ->> 'fileId' as file_id,
       error, result -> 'faceReindex' as stopped, updated_at
  from public.mcp_jobs
 where status = 'error' and updated_at > now() - interval '1 day'
   and args ->> '${FACE_REINDEX_ARG}' = '${FACE_MODEL}'
 order by updated_at desc
 limit 50;

-- Files a face re-index has saved some of (its tally on the index row), and
-- files whose voice lost its face (who is talking should run again).
select count(*) filter (where index_reach ? 'faceReindex') as part_way,
       count(*) filter (where speakers_error like 'After the face model changed%') as voices_without_a_face
  from public.source_vision_index;
rollback;
`;

/** A request the client gives up on; PostgREST's own statement timeout ends the query sooner. */
const REQUEST_MS = 30_000;
const PAGE = 1000;
const ID_CHUNK = 100;
const LIVE_STATUSES = ["pending", "running", "paused"];
/** Live jobs that touch a file's faces or voices: the file waits for them. */
const HOLDING_TOOLS = ["source_index_vision", "source_index_speakers"];
/** Seconds per still on a Salad vision replica, faces, appearance and objects without OCR (measured 1.25–1.56 with it). */
const SALAD_SEC_PER_STILL = [1.0, 1.5] as const;
/** A browser editor box's Chrome took 15.6 min for the file a replica did in 3.5 min. */
const CHROME_SLOWER = 4.5;

type Ref = { provider: string; fileId: string };
const keyOf = (f: Ref) => reachableKeyOf(f.provider, f.fileId);

// ─── Arguments ───────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const has = (name: string) => argv.includes(`--${name}`);
const value = (name: string, offset = 1): string => {
	const i = argv.indexOf(`--${name}`);
	return i >= 0 ? (argv[i + offset] ?? "") : "";
};
const count = (name: string, fallback: number): number => {
	if (!has(name)) return fallback;
	const n = Number(value(name));
	if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} takes a whole number`);
	return n;
};

const USAGE = `Face re-index driver (lib/source/vision/face-reindex.ts). Nothing is queued without --go.
  --list [--user <id>] [--reach]   what holds earlier-model faces, and what a re-index costs
  --dry-run [--limit N] [--videos-first]   what --go would queue now
  --go [--limit N] [--max-live N] [--user <id>] [--file <provider> <id>] [--pin <instance id>]
       [--videos-first] [--retry-kept] [--retry-stopped] [--ledger <path>]
  --sql                            the read-only progress SQL`;

// ─── Reads ───────────────────────────────────────────────────────────────────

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

function rowsOf(res: { data: unknown; error: { message: string } | null }, what: string): Array<Record<string, unknown>> {
	if (res.error) throw new Error(`${what}: ${res.error.message}`);
	return (Array.isArray(res.data) ? res.data : []) as Array<Record<string, unknown>>;
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
	return out;
}

/** A file's earlier-model face rows: how many, and the time of the last (a floor on its duration when its index row gives none). */
type LegacyFile = Ref & { rows: number; lastSec: number };

/** Earlier-model face rows per file: one file counted by itself, or every file a page of rows at a time, by id. */
async function legacyRowsByFile(supabase: SupabaseClient, only: Ref | null): Promise<Map<string, LegacyFile>> {
	const out = new Map<string, LegacyFile>();
	if (only) {
		const res = await supabase
			.from("source_face_embeddings")
			.select("id", { count: "exact", head: true })
			.eq("provider", only.provider)
			.eq("provider_file_id", only.fileId)
			.neq("model", FACE_MODEL);
		if (res.error) throw new Error(`source_face_embeddings: ${res.error.message}`);
		if (!res.count) return out;
		// The last of them: one row of this file's, on the same (provider, provider_file_id) index.
		const last = rowsOf(
			await supabase
				.from("source_face_embeddings")
				.select("t_sec")
				.eq("provider", only.provider)
				.eq("provider_file_id", only.fileId)
				.neq("model", FACE_MODEL)
				.order("t_sec", { ascending: false })
				.limit(1),
			"source_face_embeddings",
		);
		out.set(keyOf(only), { ...only, rows: res.count, lastSec: Number(last[0]?.t_sec) || 0 });
		return out;
	}
	let after: string | null = null;
	for (let page = 1; ; page++) {
		let query = supabase.from("source_face_embeddings").select("id, provider, provider_file_id, t_sec").neq("model", FACE_MODEL).order("id").limit(PAGE);
		if (after) query = query.gt("id", after);
		const rows = rowsOf(await query, "source_face_embeddings");
		for (const r of rows) {
			const ref = { provider: String(r.provider), fileId: String(r.provider_file_id) };
			const t = Number(r.t_sec) || 0;
			const had = out.get(keyOf(ref));
			if (had) {
				had.rows += 1;
				had.lastSec = Math.max(had.lastSec, t);
			} else out.set(keyOf(ref), { ...ref, rows: 1, lastSec: t });
		}
		if (page % 10 === 0) process.stderr.write(`  read ${page} pages of earlier-model face rows\n`);
		if (rows.length < PAGE) break;
		after = String(rows[rows.length - 1].id);
	}
	return out;
}

interface IndexRow {
	userId: string;
	status: string;
	/** Null when the row gives none. */
	durationSec: number | null;
	speakersStatus: string;
}

/** Index rows by provider and file id, on the table's (provider, provider_file_id) key. */
async function indexRows(supabase: SupabaseClient, files: Ref[]): Promise<Map<string, IndexRow>> {
	const out = new Map<string, IndexRow>();
	const byProvider = new Map<string, Set<string>>();
	for (const f of files) byProvider.set(f.provider, (byProvider.get(f.provider) ?? new Set()).add(f.fileId));
	for (const [provider, fileIds] of byProvider) {
		for (const ids of chunks([...fileIds], ID_CHUNK)) {
			const rows = rowsOf(
				await supabase
					.from("source_vision_index")
					.select("provider, provider_file_id, user_id, status, duration_sec, speakers_status")
					.eq("provider", provider)
					.in("provider_file_id", ids),
				"source_vision_index",
			);
			for (const r of rows) {
				out.set(reachableKeyOf(String(r.provider), String(r.provider_file_id)), {
					userId: String(r.user_id ?? ""),
					status: String(r.status ?? ""),
					durationSec: r.duration_sec == null ? null : Number(r.duration_sec) || 0,
					speakersStatus: String(r.speakers_status ?? ""),
				});
			}
		}
	}
	return out;
}

/** The files live vision and speakers jobs hold, and how many face re-indexes are live; the query the enqueue runs (lib/source/vision/enqueue.ts). */
async function liveJobs(supabase: SupabaseClient): Promise<{ held: Set<string>; faceJobs: number }> {
	const held = new Set<string>();
	let faceJobs = 0;
	let after: string | null = null;
	for (let page = 0; page < 20; page++) {
		let query = supabase.from("mcp_jobs").select("id, tool, args").in("tool", HOLDING_TOOLS).in("status", LIVE_STATUSES).order("id").limit(PAGE);
		if (after) query = query.gt("id", after);
		const rows = rowsOf(await query, "mcp_jobs");
		for (const r of rows) {
			const args = (r.args ?? {}) as Record<string, unknown>;
			if (r.tool === "source_index_vision" && args[FACE_REINDEX_ARG] === FACE_MODEL) faceJobs += 1;
			for (const f of Array.isArray(args.files) ? args.files : []) {
				const ref = f as { provider?: unknown; fileId?: unknown };
				if (typeof ref?.provider === "string" && typeof ref?.fileId === "string") held.add(reachableKeyOf(ref.provider, ref.fileId));
			}
		}
		if (rows.length < PAGE) break;
		after = String(rows[rows.length - 1].id);
	}
	return { held, faceJobs };
}

// ─── The ledger ──────────────────────────────────────────────────────────────

interface LedgerEntry extends Ref {
	at: string;
	jobId: string;
	userId: string;
	legacyRows: number;
	stills: number;
	/** `stills` is a floor, estimated from the file's earlier faces (faceReindexStills). */
	stillsEstimated?: boolean;
	pin?: string;
}

/** faceReindexJobState, or a job the ledger names that mcp_jobs no longer holds. */
type JobState = FaceReindexJobState | { state: "missing" };

function readLedger(path: string): Map<string, LedgerEntry> {
	const out = new Map<string, LedgerEntry>();
	if (!existsSync(path)) return out;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line.trim()) continue;
		try {
			const e = JSON.parse(line) as LedgerEntry;
			if (e?.jobId && e.provider && e.fileId) out.set(keyOf(e), e);
		} catch {
			// A line cut short by a crash: the job is still in mcp_jobs, and the file still holds its earlier faces.
		}
	}
	return out;
}

function noteLedger(path: string, entry: LedgerEntry): void {
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

/**
 * Where each recorded job stands (faceReindexJobState). A finished job whose
 * file still holds earlier-model rows kept them; one whose file holds none is
 * done, its earlier faces replaced or, as its result notes, gone without
 * replacement.
 */
async function ledgerStates(
	supabase: SupabaseClient,
	ledger: Map<string, LedgerEntry>,
	legacy: Map<string, LegacyFile>,
): Promise<Map<string, JobState & { at: string }>> {
	const out = new Map<string, JobState & { at: string }>();
	const byJob = new Map([...ledger.values()].map((e) => [e.jobId, e]));
	const seen = new Set<string>();
	for (const ids of chunks([...byJob.keys()], ID_CHUNK)) {
		const rows = rowsOf(await supabase.from("mcp_jobs").select("id, status, error, result, updated_at").in("id", ids), "mcp_jobs");
		for (const r of rows) {
			const entry = byJob.get(String(r.id));
			if (!entry) continue;
			seen.add(entry.jobId);
			const k = keyOf(entry);
			out.set(k, { ...faceReindexJobState(r, entry, legacy.get(k)?.rows ?? 0), at: String(r.updated_at ?? entry.at) });
		}
	}
	for (const e of ledger.values()) if (!seen.has(e.jobId)) out.set(keyOf(e), { state: "missing", at: e.at });
	return out;
}

// ─── Sources ─────────────────────────────────────────────────────────────────

type Source = { ok: true; file: FaceReindexFile } | { ok: false; why: string; retry: boolean };

/** Where a runner reads each file from: the same lookups an index from the app makes. */
async function sources(supabase: SupabaseClient, files: Array<Ref & { userId: string }>): Promise<Map<string, Source>> {
	const out = new Map<string, Source>();
	const set = (f: Ref, s: Source) => out.set(keyOf(f), s);
	const local = files.filter((f) => f.provider === "Local");
	for (const f of local) set(f, { ok: false, why: "a Local file lives only in its owner's browser", retry: false });

	// Campaign files went with campaigns (2026-12-02): their rows are gone.
	for (const f of files.filter((f) => f.provider === "Campaign")) set(f, { ok: false, why: "campaign files were removed", retry: false });

	const entities = files.filter((f) => isEntityVisionProvider(f.provider));
	if (entities.length) {
		const ids = (provider: string) => [...new Set(entities.filter((f) => f.provider === provider).map((f) => entityIdFromFileId(f.fileId)))];
		const listed = await resolveEntityIndexFiles({ supabase, avatarIds: ids("avatar"), objectIds: ids("object") });
		const byKey = new Map(listed.map((f) => [keyOf(f), f]));
		for (const f of entities) {
			const hit = byKey.get(keyOf(f));
			const url = String(hit?.url ?? "").trim();
			if (hit && url) set(f, { ok: true, file: { ...f, url, name: hit.name, contentType: hit.contentType } });
			else set(f, { ok: false, why: `no longer a photo or clip of its ${f.provider}`, retry: false });
		}
	}

	const rest = files.filter((f) => !out.has(keyOf(f)));
	const byUser = new Map<string, Array<Ref & { userId: string }>>();
	for (const f of rest) byUser.set(f.userId, [...(byUser.get(f.userId) ?? []), f]);
	for (const [userId, mine] of byUser) {
		try {
			const reach = await listReachableKeys(supabase, userId, { fileIds: [...new Set(mine.map((f) => f.fileId))] });
			const failed = (reach.gaps ?? []).filter((g) => g.how === "failed").map((g) => `${g.source}: ${g.reason}`);
			for (const f of mine) {
				const hit = reach.keys.get(keyOf(f));
				const url = String(hit?.url ?? "").trim();
				if (url) set(f, { ok: true, file: { ...f, url, name: hit?.name || f.fileId.split("/").pop(), contentType: hit?.contentType ?? undefined } });
				else if (failed.length) set(f, { ok: false, why: `its owner's storage did not answer in full (${failed.join("; ")})`, retry: true });
				else set(f, { ok: false, why: hit ? "listed without a URL" : "not among the files its owner can reach (moved or deleted)", retry: false });
			}
		} catch (e) {
			for (const f of mine) set(f, { ok: false, why: `listing its owner's files failed: ${e instanceof Error ? e.message : String(e)}`, retry: true });
		}
	}
	return out;
}

// ─── The run ─────────────────────────────────────────────────────────────────

const hours = (sec: number) => `${(sec / 3600).toFixed(1)} h`;
/** What a line says of a file whose index row gives no duration (faceReindexStills). */
const ESTIMATED = " (estimated from its earlier faces, at least: its index row gives no duration)";

interface Candidate extends Ref {
	userId: string;
	legacyRows: number;
	durationSec: number;
	stills: number;
	/** `durationSec` and `stills` are floors, from the file's earlier faces. */
	estimated: boolean;
}

async function main() {
	if (has("sql")) {
		console.log(PROGRESS_SQL);
		return;
	}
	const go = has("go");
	const dryRun = has("dry-run");
	const list = has("list");
	if ([go, dryRun, list].filter(Boolean).length !== 1) {
		console.error(USAGE);
		process.exit(1);
	}
	const limit = count("limit", 5);
	const maxLive = count("max-live", 4);
	const user = value("user").trim();
	const file = has("file") ? { provider: value("file").trim(), fileId: value("file", 2).trim() } : null;
	if (file && (!file.provider || !file.fileId || file.fileId.startsWith("--"))) throw new Error("--file takes <provider> <file id>");
	const pin = value("pin").trim();
	if (has("pin") && (!pin || pin.startsWith("--"))) throw new Error("--pin takes an instance id");
	const ledgerPath = resolve(value("ledger").trim() || ".tmp/reindex-legacy-faces.jsonl");
	const supabase = client();

	const legacy = await legacyRowsByFile(supabase, file);
	const index = await indexRows(supabase, [...legacy.values()]);
	const ledger = readLedger(ledgerPath);
	const states = await ledgerStates(supabase, ledger, legacy);
	const live = await liveJobs(supabase);

	// Each file with earlier-model rows: queueable, or why not.
	const queueable: Candidate[] = [];
	const held = new Map<string, Array<Ref & { why: string }>>();
	const hold = (bucket: string, f: Ref, why = "") => held.set(bucket, [...(held.get(bucket) ?? []), { ...f, why }]);
	for (const f of legacy.values()) {
		const row = index.get(keyOf(f));
		if (user && row?.userId !== user) continue;
		const state = states.get(keyOf(f));
		if (!row) hold("no index row (the file was forgotten or moved; its rows name no account)", f);
		else if (f.provider === "Local") hold("Local (indexed in a browser; no runner can read it)", f);
		else if (row.status !== "done") hold(`index ${row.status || "without a status"} (left until it is done)`, f);
		else if (row.speakersStatus === "running") hold("who is talking running (wait for it)", f);
		else if (live.held.has(keyOf(f))) hold("a live index or who-is-talking job holds it (wait for it)", f);
		else if (state?.state === "live") hold("queued by this driver, not finished", f);
		else if (state?.state === "kept" && !has("retry-kept")) hold("kept its earlier faces (see why; --retry-kept)", f, state.why);
		else if ((state?.state === "stopped" || state?.state === "failed") && !has("retry-stopped")) {
			hold(`${state.state} (see why; --retry-stopped)`, f, state.why);
		} else {
			const cost = faceReindexStills({ durationSec: row.durationSec, lastFaceSec: f.lastSec });
			queueable.push({ ...f, userId: row.userId, legacyRows: f.rows, ...cost });
		}
	}
	// Reference photos last, then shorter files first. With --videos-first, every
	// file of more than one still goes before every one-still file (a photo), so
	// a long video does not wait behind hundreds of photos.
	const videosFirst = has("videos-first");
	queueable.sort(
		(a, b) =>
			(videosFirst ? Number(a.stills <= 1) - Number(b.stills <= 1) : 0) ||
			Number(isEntityVisionProvider(a.provider)) - Number(isEntityVisionProvider(b.provider)) ||
			a.stills - b.stills ||
			keyOf(a).localeCompare(keyOf(b)),
	);

	const ledgerCounts = new Map<string, number>();
	for (const s of states.values()) ledgerCounts.set(s.state, (ledgerCounts.get(s.state) ?? 0) + 1);
	const rowsTotal = [...legacy.values()].reduce((n, f) => n + f.rows, 0);
	console.log(`earlier-model face rows: ${rowsTotal} in ${legacy.size} files${user ? ` (user ${user}: ${queueable.length + [...held.values()].reduce((n, l) => n + l.length, 0)} files)` : ""}`);
	console.log(`this driver's jobs (${ledgerPath}): ${ledger.size ? [...ledgerCounts].map(([k, n]) => `${k} ${n}`).join(", ") : "none yet"}`);
	console.log(`face re-indexes live now: ${live.faceJobs} (at most ${maxLive})`);

	if (list) {
		printList(queueable, held);
		printWithoutReplacement(states, ledger);
		if (has("reach")) {
			const found = await sources(supabase, queueable);
			const cannot = queueable.filter((f) => !found.get(keyOf(f))?.ok);
			console.log(`\nsources: ${queueable.length - cannot.length} of ${queueable.length} queueable files can be read`);
			for (const f of cannot) {
				const s = found.get(keyOf(f)) as Extract<Source, { ok: false }>;
				console.log(`  ${f.provider} ${f.fileId} (user ${f.userId}, ${f.legacyRows} rows): ${s.why}${s.retry ? " (try again later)" : ""}`);
			}
			if (cannot.some((f) => !(found.get(keyOf(f)) as Extract<Source, { ok: false }>).retry)) printUnreachableProposal();
		}
		return;
	}

	const stoppedForModel = [...states.values()].filter((s) => s.state === "stopped" && s.model).sort((a, b) => b.at.localeCompare(a.at))[0];
	if (stoppedForModel && !has("retry-stopped") && !pin) {
		console.log(
			`\nNot queuing: a face re-index was stopped at ${stoppedForModel.at} because its runner made the earlier model's faces.` +
				" Roll the vision image (or cordon the replicas without the new face model), then run with --retry-stopped, or --pin a box that has it.",
		);
		process.exitCode = 2;
		return;
	}
	const room = Math.max(0, Math.min(limit, maxLive - live.faceJobs));
	if (!room) {
		console.log(`\nNothing to queue now: ${live.faceJobs} face re-indexes are live (at most ${maxLive}).`);
		return;
	}
	// Sources are looked up a slice at a time, a little more than is needed,
	// until enough files can be read.
	const picked: Array<Candidate & { source: FaceReindexFile }> = [];
	const skipped: Array<Candidate & { why: string }> = [];
	const step = Math.max(2 * room, 5);
	for (let i = 0; i < queueable.length && picked.length < room; i += step) {
		const slice = queueable.slice(i, i + step);
		const found = await sources(supabase, slice);
		for (const c of slice) {
			if (picked.length >= room) break;
			const s = found.get(keyOf(c));
			if (s?.ok) picked.push({ ...c, source: s.file });
			else skipped.push({ ...c, why: s ? s.why : "no source looked up" });
		}
	}
	for (const s of skipped) console.log(`  skipped ${s.provider} ${s.fileId}: ${s.why}`);
	if (!picked.length) {
		console.log("\nNothing queueable now.");
		return;
	}
	const stills = picked.reduce((n, c) => n + c.stills, 0);
	const estimated = picked.filter((c) => c.estimated).length;
	console.log(
		`\n${go ? "queuing" : "would queue"} ${picked.length} files, ${estimated ? "at least " : ""}${stills} stills` +
			` (about ${hours(stills * SALAD_SEC_PER_STILL[0])}–${hours(stills * SALAD_SEC_PER_STILL[1])} on one vision replica` +
			`${estimated ? `; ${estimated} files estimated` : ""}):`,
	);
	for (const c of picked) {
		const line = `  ${c.provider} ${c.fileId} user ${c.userId}: ${c.legacyRows} earlier rows, ${Math.round(c.durationSec)} s, ${c.stills} stills${c.estimated ? ESTIMATED : ""}`;
		if (!go) {
			console.log(line);
			continue;
		}
		const jobId = await queueFaceReindex(supabase, { userId: c.userId, file: c.source, pin: pin || null });
		noteLedger(ledgerPath, {
			at: new Date().toISOString(),
			jobId,
			provider: c.provider,
			fileId: c.fileId,
			userId: c.userId,
			legacyRows: c.legacyRows,
			stills: c.stills,
			...(c.estimated ? { stillsEstimated: true } : {}),
			...(pin ? { pin } : {}),
		});
		console.log(`${line}: job ${jobId}`);
	}
	if (go) console.log(`\nRun again once these finish; --sql prints the progress queries. ${queueable.length - picked.length} queueable files left.`);
}

function printList(queueable: Candidate[], held: Map<string, Array<Ref & { why: string }>>): void {
	const byUser = new Map<string, { files: number; rows: number; sec: number; stills: number; photos: number }>();
	const byProvider = new Map<string, number>();
	for (const c of queueable) {
		const u = byUser.get(c.userId) ?? { files: 0, rows: 0, sec: 0, stills: 0, photos: 0 };
		u.files += 1;
		u.rows += c.legacyRows;
		u.sec += c.durationSec;
		u.stills += c.stills;
		if (isEntityVisionProvider(c.provider)) u.photos += 1;
		byUser.set(c.userId, u);
		byProvider.set(c.provider, (byProvider.get(c.provider) ?? 0) + 1);
	}
	const stills = queueable.reduce((n, c) => n + c.stills, 0);
	const sec = queueable.reduce((n, c) => n + c.durationSec, 0);
	const estimated = queueable.filter((c) => c.estimated);
	const photos = queueable.filter((c) => c.stills <= 1).length;
	console.log(`\nqueueable: ${queueable.length} files, ${hours(sec)} of video, ${stills} stills; ${photos} of the files take one still (photos)`);
	if (estimated.length) {
		console.log(
			`  ${estimated.length} files' index rows give no duration: their video and stills (${estimated.reduce((n, c) => n + c.stills, 0)})` +
				" are estimated from their earlier faces, and are floors",
		);
	}
	console.log(
		`  one vision replica: about ${hours(stills * SALAD_SEC_PER_STILL[0])}–${hours(stills * SALAD_SEC_PER_STILL[1])};` +
			` a browser editor box's Chrome: about ${hours(stills * SALAD_SEC_PER_STILL[0] * CHROME_SLOWER)}–${hours(stills * SALAD_SEC_PER_STILL[1] * CHROME_SLOWER)}`,
	);
	console.log(`  by provider: ${[...byProvider].map(([p, n]) => `${p} ${n}`).join(", ") || "none"}`);
	console.log("  by user (files, earlier rows, video, stills, reference photos):");
	for (const [u, s] of [...byUser].sort((a, b) => b[1].stills - a[1].stills)) {
		console.log(`    ${u}: ${s.files} files, ${s.rows} rows, ${hours(s.sec)}, ${s.stills} stills, ${s.photos} photos`);
	}
	for (const [bucket, files] of held) {
		console.log(`\nnot queueable, ${bucket}: ${files.length}`);
		for (const f of files.slice(0, 20)) console.log(`  ${f.provider} ${f.fileId}${f.why ? `: ${f.why}` : ""}`);
		if (files.length > 20) console.log(`  … ${files.length - 20} more`);
	}
	if ([...held.keys()].some((b) => b.startsWith("no index row") || b.startsWith("Local"))) printUnreachableProposal();
}

/** The ledger's files whose earlier faces went without replacement, as their jobs' results note it: none found, or under a tenth as many. */
function printWithoutReplacement(states: Map<string, JobState & { at: string }>, ledger: Map<string, LedgerEntry>): void {
	const gone = [...states].flatMap(([k, s]) => (s.state === "done" && s.withoutReplacement ? [{ k, ...s.withoutReplacement, entry: ledger.get(k) }] : []));
	const none = gone.filter((g) => g.found === 0);
	console.log(
		`\nended with no AuraFace faces (earlier faces removed without replacement): ${none.length} files;` +
			` with under a tenth as many: ${gone.length - none.length}`,
	);
	for (const g of gone.slice(0, 20)) {
		console.log(`  ${g.entry?.provider ?? ""} ${g.entry?.fileId ?? g.k} (user ${g.entry?.userId ?? "?"}, job ${g.entry?.jobId ?? "?"}): ${g.earlier} earlier, ${g.found} new`);
	}
	if (gone.length > 20) console.log(`  … ${gone.length - 20} more`);
}

function printUnreachableProposal(): void {
	console.log(
		"\nFiles no runner can read keep their earlier-model rows: nothing here deletes them. They are never compared" +
			" with the new model's faces, so they find no one in a re-indexed file, but their boxes still show in the" +
			" previewer. Proposed: leave them until the earlier model's code is removed; then, for a file whose source" +
			" is gone for good (no index row, or not reachable twice a day apart), remove its rows and store records the" +
			" way an account's files are forgotten (lib/source/store/forget.ts), and for a Local file, let its owner's next" +
			" index in the browser replace them (a tab index writes the new model's faces).",
	);
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
