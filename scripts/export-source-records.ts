/**
 * Export existing rows to records.
 *
 *   pnpm exec tsx scripts/export-source-records.ts --list [--user <id>]
 *       Counts only: the files the export would write, those it wrote before, and the estimate.
 *
 *   pnpm exec tsx scripts/export-source-records.ts --dry-run [--limit 10] [--user <id> | --file <provider:fileId> ...]
 *       The files --go would write first, each with its rows counted and its records built as a write
 *       would build them now (lib/source/store/write.ts previewFileRecords), with the first refused
 *       records by kind, record id and problem names (the field and the rule, never the text). Writes
 *       nothing: no record, bundle, mark, ledger or identity row (the identity read does not name an
 *       address nobody named); the store is only read, for the people a vision index left there.
 *
 *   pnpm exec tsx scripts/export-source-records.ts --go --limit N [--pace 4] [--max-minutes M]
 *           [--user <id> | --file <provider:fileId> ...] [--retry | --redo]
 *       Write them, one file at a time, at most `--pace` files a minute; each file's ledger is kept on
 *       its mark (source_record_marks.exported_at, export_ok, export_ledger), so a run stopped at any
 *       point goes on from there. --retry: only files whose ledger did not balance. --redo: files that
 *       balanced too. Ctrl-C finishes the file in hand and stops.
 *
 * --go refuses unless the organization check tells the store key as production's: the rows read are
 * the database's in .env.local, and their records must land in the store the app reads. With
 * SOURCE_BUNDLE_WRITE=1 in the environment (and the writer's hook wired), each write also writes the
 * file's bundle, and the ledger notes its state.
 *
 * Records are kept by account (lib/source/store/account.ts). A file is exported as the person
 * its index row names (or --user's): the records land in every account that holds the file, and
 * that person holds it from then on. A file with no index row (a transcript alone, or one named
 * with --file that was never indexed) has no owner on record: name the account with
 * --account <user id>, or it is passed over.
 *
 * Every database request has a deadline (REQUEST_MS); the listings read small columns a page at a
 * time by primary key; nothing reads information_schema. Three failed files in a row stop the run.
 * Never prints a key.
 */

import { createClient } from "@supabase/supabase-js";
import { sourceBundleWriteOn } from "../lib/source/store/bundle-files";
import {
	dryRunFile,
	type ExportLedger,
	estimateExport,
	exportFile,
	LEDGER_PASS_NAMES,
	listExportMarks,
	listIndexRows,
	listTranscriptRows,
	selectExportFiles,
} from "../lib/source/store/export-records";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { withStoreAccount } from "../lib/source/store/account";
import { ArgsError, parseExportArgs } from "./source-bundles/args";
import { accountFlag } from "./store-account";
import { checkOrganization } from "./store-baselines/org-guard";

/** One database request's deadline. */
const REQUEST_MS = 30_000;
/** Failed files in a row that stop a run: the database or the store is not answering. */
const STOP_AFTER_FAILURES = 3;
const DRY_RUN_FILES = 10;

const MB = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
const money = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;

function line(l: ExportLedger, i: number, n: number): string {
	const state = l.outcome === "failed" ? "FAILED" : l.outcome === "skipped" ? "skipped" : l.ok ? "ok" : "UNBALANCED";
	const passes = { rows: 0, built: 0, held: 0 };
	for (const name of LEDGER_PASS_NAMES) {
		passes.rows += l.passes[name].rows ?? 0;
		passes.built += l.passes[name].built;
		passes.held += l.passes[name].held;
	}
	const bundle = l.bundle ? `; bundle ${l.bundle.error ? `failed: ${l.bundle.error}` : l.bundle.at ? "written" : "not written"}` : "";
	const why = [...l.problems, ...l.notes].slice(0, 3).join("; ");
	return `[${i}/${n}] ${l.address.provider} ${l.address.fileId}: ${state}; rows ${passes.rows}, records ${passes.built} built / ${passes.held} held (${l.write.written} written, ${l.write.removed} removed); ${l.ms} ms${bundle}${why ? `; ${why}` : ""}`;
}

async function main(): Promise<number> {
	const dotenvModule = "dotenv";
	const { config } = (await import(dotenvModule)) as { config: (o: { path: string }) => unknown };
	config({ path: ".env.local" });
	const env = process.env;
	// A hosted site hands out no database key: with AE_DEV_SITE and AE_DEV_SITE_KEY in .env.local the
	// database calls go through the site's gateway, as the development server's do (lib/dev-site/local.ts).
	await (await import("../lib/dev-site/local")).installDevSite(env);
	// --account is this file's own flag: taken out before the rest is parsed.
	const given = process.argv.slice(2);
	const account = accountFlag(given);
	const args = parseExportArgs(given.filter((a, i) => a !== "--account" && given[i - 1] !== "--account"));
	const log = (s: string) => console.log(s);

	const url = (env.PUBLIC_SUPABASE_URL ?? "").trim();
	const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
	if (!url || !key) throw new Error("PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed (.env.local)");
	const timed: typeof fetch = (input, init) => {
		const limit = AbortSignal.timeout(REQUEST_MS);
		return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit });
	};
	const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: timed } });

	if (args.mode === "go") {
		const org = await checkOrganization({ env });
		if (org.org !== "production") {
			log(`refusing to write: the store key's organization is ${org.org}, not production's (${org.why})`);
			return 1;
		}
		log(`store: production's organization; bundles ${sourceBundleWriteOn(env) ? "written with each file (SOURCE_BUNDLE_WRITE on)" : "not written (SOURCE_BUNDLE_WRITE off)"}`);
	}

	const named = args.files.length > 0;
	const started = Date.now();
	const [index, transcripts, marks] = await Promise.all([
		named ? Promise.resolve([]) : listIndexRows(db, { user: args.user }),
		named || args.user ? Promise.resolve([]) : listTranscriptRows(db),
		listExportMarks(db),
	]);
	const all = selectExportFiles(index, transcripts, marks, { user: args.user, files: args.files, redo: args.redo, retry: args.retry });
	const sel = selectExportFiles(index, transcripts, marks, {
		user: args.user,
		files: args.files,
		redo: args.redo,
		retry: args.retry,
		limit: args.mode === "dry-run" ? (args.limit ?? DRY_RUN_FILES) : args.limit,
	});
	const c = all.counts;
	log(
		`listed in ${Math.round((Date.now() - started) / 1000)} s: ${index.length} index rows, ${transcripts.length} transcripts, ${marks.length} exported before` +
			`\n  files: ${c.indexed} indexed, ${c.transcriptOnly} transcript only; left out: ${c.covered} transcripts read through an indexed address, ${c.entities} reference photos${args.user ? `, transcript-only files (no owner column; name them with --file)` : ""}` +
			`\n  exported before: ${c.done} balanced, ${c.unbalanced} not; to write: ${c.eligible}`,
	);
	const est = estimateExport(all, args.pace);
	log(
		`  all ${est.files} files: ~${est.hours.toFixed(1)} h of video (${all.unknownLength} of unknown length counted as the trial's mean), ~${est.records.toLocaleString("en-US")} records, ${MB(est.jsonBytes)} of JSON, ~${MB(est.billedBytes)} billed` +
			`\n  store: ${money(est.writeDollars)} to write, ${money(est.keepDollarsPerMonth)} a month to keep` +
			`\n  at ${args.pace} files a minute: ${Math.ceil(est.minutes)} min; database ~${est.dbRequests.toLocaleString("en-US")} requests, ~${est.dbRequestsPerSecond.toFixed(1)} a second`,
	);

	if (args.mode === "list") return 0;

	// Whose account each file is exported in: --user's or --account's, else the person its index row names.
	const owners = new Map<string, string>();
	for (const r of index as Array<{ provider?: unknown; provider_file_id?: unknown; user_id?: unknown }>) {
		const at = `${String(r.provider ?? "").trim()}\u0000${String(r.provider_file_id ?? "").trim()}`;
		if (r.user_id && !owners.has(at)) owners.set(at, String(r.user_id));
	}
	if (named && !account && !args.user) {
		for (const f of sel.files) {
			const { data } = await db.from("source_vision_index").select("user_id").eq("provider", f.provider).eq("provider_file_id", f.fileId).not("user_id", "is", null).limit(1).maybeSingle();
			const id = (data as { user_id?: string | null } | null)?.user_id;
			if (id) owners.set(`${f.provider}\u0000${f.fileId}`, String(id));
		}
	}
	const ownerOf = (f: { provider: string; fileId: string }): string | null => args.user ?? account ?? owners.get(`${f.provider}\u0000${f.fileId}`) ?? null;
	const NO_OWNER = "no owner on record (no index row names one): name the account with --account <user id>";

	if (args.mode === "dry-run") {
		log(`the first ${sel.files.length} file(s) --go would write, with the records a write would build now:`);
		for (const f of sel.files) {
			const owner = ownerOf(f);
			if (!owner) log(`${f.provider} ${f.fileId}: ${NO_OWNER}`);
			else for (const l of await withStoreAccount(owner, () => dryRunFile(db, f, { env }))) log(l);
		}
		return 0;
	}

	// --go
	let stop = false;
	process.on("SIGINT", () => {
		if (stop) process.exit(130);
		stop = true;
		log("stopping after the file in hand (Ctrl-C again to stop now)");
	});
	const store = turbopufferStore({ env });
	const gap = 60_000 / args.pace;
	const deadline = args.maxMinutes ? started + args.maxMinutes * 60_000 : Number.POSITIVE_INFINITY;
	const tally = { ok: 0, unbalanced: 0, failed: 0, skipped: 0, built: 0 };
	let inARow = 0;
	for (let i = 0; i < sel.files.length; i++) {
		if (stop) break;
		if (Date.now() >= deadline) {
			log(`--max-minutes reached; ${sel.files.length - i} file(s) left for the next run`);
			break;
		}
		const at = Date.now();
		const f = sel.files[i];
		try {
			const owner = ownerOf(f);
			if (!owner) {
				tally.skipped += 1;
				log(`[${i + 1}/${sel.files.length}] ${f.provider} ${f.fileId}: passed over; ${NO_OWNER}`);
				continue;
			}
			const ledger = await withStoreAccount(owner, () => exportFile(db, f, { env, store, bundles: sourceBundleWriteOn(env) }));
			log(line(ledger, i + 1, sel.files.length));
			if (ledger.outcome === "failed") tally.failed += 1;
			else if (ledger.outcome === "skipped") tally.skipped += 1;
			else if (ledger.ok) tally.ok += 1;
			else tally.unbalanced += 1;
			tally.built += ledger.write.records;
			inARow = ledger.outcome === "failed" ? inARow + 1 : 0;
		} catch (e) {
			tally.failed += 1;
			inARow += 1;
			log(`[${i + 1}/${sel.files.length}] ${f.provider} ${f.fileId}: ${e instanceof Error ? e.message : String(e)}`);
		}
		if (inARow >= STOP_AFTER_FAILURES) {
			log(`${inARow} files failed in a row: stopping. Look at the database and the store before --retry.`);
			break;
		}
		const wait = at + gap - Date.now();
		if (wait > 0 && i < sel.files.length - 1 && !stop) await new Promise((go) => setTimeout(go, wait));
	}
	log(
		`done in ${Math.round((Date.now() - started) / 60_000)} min: ${tally.ok} balanced, ${tally.unbalanced} unbalanced, ${tally.failed} failed, ${tally.skipped} skipped; ${tally.built} records built`,
	);
	return tally.unbalanced || tally.failed ? 1 : 0;
}

if (/(^|[\\/])export-source-records\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
	main().then(
		(code) => process.exit(code),
		(e) => {
			console.error(e instanceof ArgsError ? `usage: ${e.message}` : e instanceof Error ? e.message : String(e));
			process.exit(e instanceof ArgsError ? 2 : 1);
		},
	);
}
