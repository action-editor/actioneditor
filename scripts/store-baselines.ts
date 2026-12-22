/**
 * Baselines for the store's readers (plan F12; Stage 4 row 4.6): today's
 * answers from the row-backed readers for a fixed set of files and queries,
 * kept as JSON, so a records-backed reader can be held to them before any
 * reader switches (Stage 6).
 *
 *   --plan --user <id> [--files 20]     which files and queries a capture would read (one bounded listing)
 *   --plan --rows <dir>                 the same from a dump already taken (no reads)
 *   --capture --user <id> [--files 20] [--file <provider>:<fileId> …] [--out <dir>] [--concurrency 2] [--with-store-key]
 *                                       read-only: each file's rows (as the records writer reads them) and every
 *                                       query through the app's own readers; writes the dump (default .tmp/store-baselines/)
 *   --compare <dir> --reader rows|records [--offline] [--user <id>]
 *                                       the same queries again: rows (live, or over the dump with --offline) or
 *                                       records (built from the dumped rows into the in-memory store); prints the
 *                                       comparison with the baseline and exits 1 when a reader fails its threshold
 *   --synthetic [--files 20] [--out <dir>]
 *                                       synthetic files from the records test's talk, with their baseline over the dump
 *
 * Run with: pnpm exec tsx scripts/store-baselines.ts …  Reads .env.local; never prints a key.
 * Without --with-store-key, the capture drops TURBOPUFFER_API_KEY first: .env.local holds the Dev
 * organization's key, and find-similar's store-backed parts would read Dev's empty namespaces as if
 * they were the baseline. Those parts are then recorded as not searched.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

import { join } from "node:path";
import { bundleStore } from "../lib/source/store/store";
import { compareSets, reportText } from "./store-baselines/compare";
import { buildRecords, DEFAULT_ROOT, type DumpMeta, dumpDb, type FileDump, readDump, refOf, scopeOf, writeAnswers, writeDump } from "./store-baselines/dump";
import { checkOrganization } from "./store-baselines/org-guard";
import { planQueries } from "./store-baselines/queries";
import { recordsAnswer, withinFiles } from "./store-baselines/records-reader";
import { pooled, rowsAnswer } from "./store-baselines/rows-reader";
import type { Answered, AnswerSet, Query, Reader } from "./store-baselines/shapes";
import { syntheticFiles } from "./store-baselines/synthetic";

type Flags = Map<string, string[]>;

function parseFlags(argv: readonly string[]): Flags {
	const flags: Flags = new Map();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) continue;
		const next = argv[i + 1];
		const takes = next !== undefined && !next.startsWith("--");
		if (takes) i++;
		flags.set(a.slice(2), [...(flags.get(a.slice(2)) ?? []), takes ? next : ""]);
	}
	return flags;
}

const one = (flags: Flags, name: string) => flags.get(name)?.[0];
const count = (flags: Flags, name: string, fallback: number, max: number) => Math.max(1, Math.min(max, Math.floor(Number(one(flags, name) ?? fallback)) || fallback));
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const median = (xs: readonly number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0);

function describeQueries(queries: readonly Query[]): string {
	const by = new Map<Reader, number>();
	for (const q of queries) by.set(q.reader, (by.get(q.reader) ?? 0) + 1);
	return [...by].map(([r, n]) => `${n} ${r}`).join(", ");
}

function answersSummary(answers: readonly Answered[]): string {
	const lines: string[] = [];
	const readers = [...new Set(answers.map((a) => a.reader))];
	for (const r of readers) {
		const mine = answers.filter((a) => a.reader === r);
		const failed = mine.filter((a) => !a.answer);
		const missed = mine.filter((a) => a.notSearched?.length);
		lines.push(
			`  ${r}: ${mine.length - failed.length}/${mine.length} answered, median ${median(mine.filter((a) => a.answer).map((a) => a.ms))} ms${missed.length ? `, ${missed.length} with passes not searched` : ""}${failed.length ? `; failed: ${[...new Set(failed.map((a) => a.error))].slice(0, 2).join("; ")}` : ""}`,
		);
	}
	return lines.join("\n");
}

async function plan(flags: Flags) {
	const rowsDir = one(flags, "rows");
	if (rowsDir) {
		const { meta, files, queries } = readDump(rowsDir);
		console.log(`A ${meta.via} dump of ${files.length} files${meta.user ? ` for user ${meta.user}` : ""}, taken ${meta.at}. Queries: ${describeQueries(queries)}.`);
		for (const f of files) console.log(`  ${f.address.provider} ${f.address.fileId}${f.name ? ` "${f.name}"` : ""}, ${refOf(f).durationSec ?? "?"} s`);
		for (const q of queries) console.log(`  ${q.id}${q.reader === "search" ? `: "${q.q}" (${q.why})` : ""}`);
		return;
	}
	const user = one(flags, "user");
	if (!user) throw new Error("--plan needs --user <id> (one bounded listing) or --rows <dir> (no reads)");
	const n = count(flags, "files", 20, 50);
	const { readOnlyClient, pickFiles } = await import("./store-baselines/live");
	const { db, stats } = readOnlyClient();
	const picked = await pickFiles(db, user, n);
	console.log(`User ${user}: the ${picked.length} files a capture would read (${stats.requests} requests for this listing):`);
	for (const [i, f] of picked.entries()) {
		console.log(`  ${String(i + 1).padStart(2, "0")} ${f.provider} ${f.fileId}, ${f.durationSec ?? "?"} s, transcript ${f.transcript ? "yes" : "no"}, ${f.cards} cards`);
		const length = f.durationSec ?? 0;
		const windows = length > 12 ? [0.25, 0.6].map((share) => `${Math.floor(length * share)}–${Math.floor(length * share) + 6} s`) : [];
		console.log(
			`     queries: transcript, cards and graph, stored links${windows.length ? `, details ${windows.join(" and ")}, find-similar at ${Math.round(length * 40) / 100} s` : ""}, related moments of the speech card nearest ${Math.round(length / 2)} s`,
		);
	}
	console.log(
		[
			"Before the queries, each file's rows as the records writer reads them (14 reads, pages of 1,000, 4 at once; two files at once).",
			"Across the files: up to 40 searches, chosen once the rows are read (a rare word and a two-word phrase of each transcript, the most common",
			"on-screen line and object label), narrowed to these files and without the visual part; then the hubs.",
		].join("\n"),
	);
}

async function liveRows(flags: Flags, user: string) {
	if (!flags.has("with-store-key")) delete process.env.TURBOPUFFER_API_KEY;
	else {
		const check = await checkOrganization();
		if (check.org !== "production") throw new Error(`--with-store-key wants production's turbopuffer key; this one is ${check.org}'s (${check.why})`);
		console.log(`Store key: production's (${check.why})`);
	}
	// The store-backed parts are read from this person's part of the store.
	(await import("./store-account")).useAccountOf(user);
	const { readOnlyClient } = await import("./store-baselines/live");
	return { ...readOnlyClient(), user };
}

async function capture(flags: Flags) {
	const user = one(flags, "user");
	if (!user) throw new Error("--capture needs --user <id>");
	const concurrency = count(flags, "concurrency", 2, 4);
	const started = performance.now();
	const { db, stats } = await liveRows(flags, user);
	const { dumpFile, pickFiles } = await import("./store-baselines/live");
	const named = (flags.get("file") ?? []).filter(Boolean).map((s) => {
		const at = s.indexOf(":");
		if (at <= 0) throw new Error(`--file wants <provider>:<fileId>, not ${s}`);
		return { provider: s.slice(0, at), fileId: s.slice(at + 1) };
	});
	const addresses = named.length ? named : (await pickFiles(db, user, count(flags, "files", 20, 50))).map((f) => ({ provider: f.provider, fileId: f.fileId }));
	console.log(`Reading the rows of ${addresses.length} files…`);
	const dumps = (await pooled(addresses, concurrency, (a) => dumpFile(db, a))).filter((d) => d.any).map(({ any: _any, ...d }) => d as FileDump);
	const readStats = { requests: stats.requests, ms: Math.round(performance.now() - started) };
	const queries = planQueries(dumps);
	console.log(`${dumps.length} files hold rows; ${queries.length} queries (${describeQueries(queries)}). Asking the row readers…`);
	const files = dumps.map(refOf);
	const answers = await pooled(queries, concurrency, (q) => rowsAnswer({ db, userId: user, files }, q));
	const baseline: AnswerSet = { reader: "rows", via: "live", at: new Date().toISOString(), answers };
	const out = one(flags, "out") || join(DEFAULT_ROOT, `capture-${stamp()}`);
	const rows = dumps.reduce((s, d) => s + Object.values(d.rows.vision ?? {}).reduce((x, v) => x + ((v as unknown[] | undefined)?.length ?? 0), 0), 0);
	const meta: DumpMeta = {
		via: "live",
		at: baseline.at,
		user,
		files: dumps.length,
		read: { requests: readStats.requests, rows, ms: readStats.ms },
		note: flags.has("with-store-key") ? "store-backed parts read with production's key" : "store-backed parts not searched (no store key)",
	};
	writeDump(out, meta, dumps, queries, baseline);
	console.log(`\nRows: ${readStats.requests} requests in ${(readStats.ms / 1000).toFixed(1)} s (${rows} vision rows). Answers:\n${answersSummary(answers)}`);
	console.log(`\nAll in: ${stats.requests} requests, ${(stats.bytes / 1e6).toFixed(1)} MB, ${((performance.now() - started) / 1000).toFixed(1)} s; refused ${stats.refused.length}.`);
	console.log(`Requests by table: ${[...stats.byPath].sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p} ${n}`).join(", ")}`);
	console.log(`Written to ${out}`);
}

async function compare(flags: Flags) {
	const dir = one(flags, "compare");
	if (!dir) throw new Error("--compare needs the dump's directory");
	const reader = one(flags, "reader");
	if (reader !== "rows" && reader !== "records") throw new Error("--compare needs --reader rows or --reader records");
	const { meta, files, queries, baseline } = readDump(dir);
	if (!baseline) throw new Error(`${dir} has no baseline.json`);
	const refs = files.map(refOf);
	let set: AnswerSet;
	if (reader === "records") {
		const built = await buildRecords(files);
		const store = bundleStore();
		for (const b of built) await store.putRecords(b.records);
		const scope = scopeOf(built);
		set = { reader: "records", via: "bundle", at: new Date().toISOString(), answers: await pooled(queries, 4, (q) => recordsAnswer({ store, scope }, q)) };
	} else if (flags.has("offline")) {
		const db = dumpDb(files);
		set = { reader: "rows", via: "dump", at: new Date().toISOString(), answers: await pooled(queries, 4, (q) => rowsAnswer({ db: db.client, userId: meta.user ?? "", files: refs, offline: true }, q)) };
	} else {
		const user = one(flags, "user") ?? meta.user;
		if (!user) throw new Error("a live rerun needs --user <id>");
		const { db, stats } = await liveRows(flags, user);
		set = { reader: "rows", via: "live", at: new Date().toISOString(), answers: await pooled(queries, count(flags, "concurrency", 2, 4), (q) => rowsAnswer({ db, userId: user, files: refs }, q)) };
		console.log(`${stats.requests} requests, ${(stats.bytes / 1e6).toFixed(1)} MB.`);
	}
	// Records built from the dump hold only its files (records-reader.ts withinFiles).
	const scoped = reader === "records" ? withinFiles(baseline, refs) : { set: baseline, hits: 0, outside: 0 };
	if (scoped.outside) console.log(`${scoped.outside} of ${scoped.hits} baseline hits are in files outside the dump and are not compared.`);
	const report = compareSets(scoped.set, set);
	console.log(reportText(report));
	console.log(`Answers kept in ${writeAnswers(dir, set)}`);
	if (!report.pass) process.exitCode = 1;
}

async function synthetic(flags: Flags) {
	const n = count(flags, "files", 20, 100);
	const files = await syntheticFiles(n);
	const queries = planQueries(files);
	const db = dumpDb(files);
	const refs = files.map(refOf);
	const answers = await pooled(queries, 4, (q) => rowsAnswer({ db: db.client, userId: "synthetic", files: refs, offline: true }, q));
	const baseline: AnswerSet = { reader: "rows", via: "dump", at: new Date().toISOString(), answers };
	const out = one(flags, "out") || join(DEFAULT_ROOT, `synthetic-${n}`);
	writeDump(out, { via: "synthetic", at: baseline.at, files: n, note: "test/helpers/source-store-fixture.ts, cut and renamed per file" }, files, queries, baseline);
	console.log(`${n} synthetic files (${files.map((f) => refOf(f).durationSec).join(", ")} s), ${queries.length} queries (${describeQueries(queries)}).`);
	console.log(`Baseline over the dump: ${db.stats.requests} requests, ${db.stats.rows} rows.\n${answersSummary(answers)}\nWritten to ${out}`);
}

async function main() {
	const flags = parseFlags(process.argv.slice(2));
	if (flags.has("plan")) return plan(flags);
	if (flags.has("capture")) return capture(flags);
	if (flags.has("compare")) return compare(flags);
	if (flags.has("synthetic")) return synthetic(flags);
	console.log("Say --plan, --capture, --compare <dir> or --synthetic (see the top of scripts/store-baselines.ts).");
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
});
