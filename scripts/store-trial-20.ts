/**
 * The 20-video trial (Stage 4 row 4.6): records built from 20 files' rows by
 * the pure builders, written to two namespaces of the trial's own in the Dev
 * turbopuffer organization, measured (sizes, write time, billed bytes, each
 * read's time), asked the baseline's queries through the store-backed
 * readers and the four operations, compared with the baseline, then deleted
 * whatever happens.
 *
 *   pnpm exec tsx scripts/store-trial-20.ts --from-fixtures <dir> [--files 20] [--repeat 3]
 *
 * <dir> is a dump from scripts/store-baselines.ts: --capture (production rows; reading them is a
 * capture's job, never this script's) or --synthetic. This script reads no database.
 *
 * It refuses to run unless the key's organization is told apart from production's as Dev
 * (store-baselines/org-guard.ts: production holds the app's live namespaces full, Dev holds none).
 * Never prints the key. Writes a summary next to the dump (trial-<stamp>.json).
 */

import { config } from "dotenv";

config({ path: ".env.local" });

import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CardRecord, SourceRecord } from "../lib/source/store/records";
import { checkRecords } from "../lib/source/store/records";
import { bundleStore, evidenceIn, findCards, makeSequence, openCard, recordRows, type SourceStore } from "../lib/source/store/store";
import { turbopufferStore } from "../lib/source/store/store/tpuf";
import { resetStoreBreaker, type StoreFetch, storeRequest } from "../lib/source/store/turbopuffer";
import { useTrialAccount } from "./store-account";
import { compareSets, reportText } from "./store-baselines/compare";
import { buildRecords, readDump, scopeOf } from "./store-baselines/dump";
import { assertDevOrganization, OrgGuardError } from "./store-baselines/org-guard";
import { recordsAnswer } from "./store-baselines/records-reader";
import type { Answered, AnswerSet, Query } from "./store-baselines/shapes";

type Json = Record<string, unknown>;

interface Call {
	path: string;
	method: string;
	status: number;
	ms: number;
	sent: number;
	got: number;
	written: number;
	queried: number;
}

const calls: Call[] = [];
/** The real fetch, keeping each request's size, time and what it was billed. The key is in a header and is never kept. */
const loggedFetch: StoreFetch = async (url, init) => {
	const started = performance.now();
	const res = await fetch(url, init);
	const text = await res.clone().text();
	let json: Json | null = null;
	try {
		json = JSON.parse(text) as Json;
	} catch {
		json = null;
	}
	const billing = (json?.billing ?? {}) as Json;
	const query = (billing.query ?? billing) as Json;
	calls.push({
		path: new URL(url).pathname.replace(/^\/v2\/namespaces\/[^/]+/, ""),
		method: init.method ?? "GET",
		status: res.status,
		ms: performance.now() - started,
		sent: typeof init.body === "string" ? Buffer.byteLength(init.body) : 0,
		got: Buffer.byteLength(text),
		written: Number(billing.billable_logical_bytes_written) || 0,
		queried: Number(query.billable_logical_bytes_queried) || 0,
	});
	return res;
};

const MB = (n: number) => `${(n / 1e6).toFixed(2)} MB`;
const pct = (xs: readonly number[], p: number) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] : 0);
const timing = (xs: readonly number[]) => `median ${Math.round(pct(xs, 0.5))} ms, p95 ${Math.round(pct(xs, 0.95))} ms (${xs.length})`;
/** Prices from the plan (Track D, D0): $2 a GB written, $0.33 a GB-month kept, $1 a PB queried with 1.28 GB the least a request. */
const dollars = (written: number, queried: number) => written * 2e-9 + queried * 1e-15;

async function metadata(namespace: string): Promise<{ rows: number; bytes: number } | null> {
	const region = (process.env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim();
	const res = await fetch(`https://${region}.turbopuffer.com/v1/namespaces/${namespace}/metadata`, {
		headers: { Authorization: `Bearer ${(process.env.TURBOPUFFER_API_KEY ?? "").trim()}` },
		signal: AbortSignal.timeout(10_000),
	});
	if (!res.ok) return null;
	const json = (await res.json()) as Json;
	return { rows: Number(json.approx_row_count) || 0, bytes: Number(json.approx_logical_bytes) || 0 };
}

async function timed<T>(run: () => Promise<T>): Promise<{ out: T; ms: number; calls: Call[] }> {
	const from = calls.length;
	const started = performance.now();
	const out = await run();
	return { out, ms: performance.now() - started, calls: calls.slice(from) };
}

async function main() {
	const argv = process.argv.slice(2);
	const flag = (name: string) => {
		const i = argv.indexOf(`--${name}`);
		return i >= 0 ? (argv[i + 1] ?? "") : undefined;
	};
	const dir = flag("from-fixtures");
	if (!dir) {
		console.log("Say --from-fixtures <dir>: a dump from scripts/store-baselines.ts --capture or --synthetic.");
		process.exitCode = 1;
		return;
	}
	useTrialAccount(argv);
	const n = Math.max(1, Math.min(50, Number(flag("files") ?? 20) || 20));
	const repeat = Math.max(1, Math.min(5, Number(flag("repeat") ?? 3) || 3));

	let org: Awaited<ReturnType<typeof assertDevOrganization>>;
	try {
		org = await assertDevOrganization();
	} catch (e) {
		console.log(e instanceof OrgGuardError ? e.message : `could not tell the organization: ${e instanceof Error ? e.message : e}`);
		process.exitCode = 2;
		return;
	}
	console.log(`Organization: Dev (${org.why}).`);

	const dump = readDump(dir);
	const files = dump.files.slice(0, n);
	const queries = dump.queries.filter((q) => !("file" in q) || files.some((f) => f.address.provider === q.file.provider && f.address.fileId === q.file.fileId));
	const built = await buildRecords(files);
	const scope = scopeOf(built);
	let refused = 0;
	for (const b of built) {
		const check = checkRecords(b.records);
		if (!check.ok) {
			const bad = new Set(check.problems.map((p) => p.id));
			refused += bad.size;
			b.records = b.records.filter((r) => !bad.has(r.id));
		}
	}
	const all: SourceRecord[] = built.flatMap((b) => b.records);
	const kinds = new Map<string, number>();
	for (const r of all) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
	const rowBytes = built.map((b) => Buffer.byteLength(JSON.stringify(recordRows(b.records))));
	const hours = built.reduce((s, b) => s + (b.ref.durationSec ?? 0), 0) / 3600;
	console.log(
		`\n${files.length} files of a ${dump.meta.via} dump, ${hours.toFixed(2)} hours: ${all.length} records (${[...kinds].map(([k, c]) => `${c} ${k}`).join(", ")})${refused ? `; ${refused} refused by the shape rules and left out` : ""}.`,
	);
	console.log(
		`As store rows: ${MB(rowBytes.reduce((s, x) => s + x, 0))}; a file ${MB(Math.min(...rowBytes))} to ${MB(Math.max(...rowBytes))}; ${Math.round(rowBytes.reduce((s, x) => s + x, 0) / all.length)} bytes a record; ${MB(rowBytes.reduce((s, x) => s + x, 0) / Math.max(hours, 1e-9))} an hour of video.`,
	);

	resetStoreBreaker();
	const tag = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
	const textNamespace = `trial-store20-${tag}-text`;
	const cardNamespace = `trial-store20-${tag}-card`;
	const store = turbopufferStore({ fetch: loggedFetch, textNamespace, cardNamespace });
	const summary: Json = { dump: dir, via: dump.meta.via, files: files.length, hours, records: all.length, kinds: Object.fromEntries(kinds), rowBytes, namespaces: [textNamespace, cardNamespace] };
	console.log(`Namespaces ${textNamespace} and ${cardNamespace}.`);

	try {
		// ── writes ──────────────────────────────────────────────────────────
		console.log("\nWrites, a file at a time");
		const writes: Array<{ ms: number; requests: number; sent: number; written: number; queried: number }> = [];
		for (const b of built) {
			const w = await timed(() => store.putRecords(b.records));
			writes.push({
				ms: w.ms,
				requests: w.calls.length,
				sent: w.calls.reduce((s, c) => s + c.sent, 0),
				written: w.calls.reduce((s, c) => s + c.written, 0),
				queried: w.calls.reduce((s, c) => s + c.queried, 0),
			});
		}
		const sum = (k: "ms" | "requests" | "sent" | "written" | "queried") => writes.reduce((s, w) => s + w[k], 0);
		console.log(
			`  ${built.length} files in ${(sum("ms") / 1000).toFixed(1)} s (${timing(writes.map((w) => w.ms))} a file), ${sum("requests")} requests, sent ${MB(sum("sent"))}; billed ${MB(sum("written"))} written + ${(sum("queried") / 1e9).toFixed(2)} GB queried ≈ $${dollars(sum("written"), sum("queried")).toFixed(4)}`,
		);
		const again = await timed(() => store.putRecords(built[0].records));
		console.log(
			`  the first file again, unchanged: ${Math.round(again.ms)} ms, ${again.out.written} written, ${again.out.unchanged} unchanged; billed ${MB(again.calls.reduce((s, c) => s + c.written, 0))} written + ${(again.calls.reduce((s, c) => s + c.queried, 0) / 1e9).toFixed(2)} GB queried`,
		);
		summary.writes = { files: writes, again: { ms: again.ms, written: again.out.written } };

		// ── the baseline's queries ──────────────────────────────────────────
		console.log(`\nThe baseline's ${queries.length} queries through the store-backed readers, ${repeat} times`);
		const ctx = { store: store as SourceStore, scope };
		const runs: Answered[][] = [];
		for (let i = 0; i < repeat; i++) {
			const answers: Answered[] = [];
			for (const q of queries) answers.push(await recordsAnswer(ctx, q));
			runs.push(answers);
		}
		const byReader = new Map<string, number[]>();
		for (const run of runs.slice(repeat > 1 ? 1 : 0)) for (const a of run) byReader.set(a.reader, [...(byReader.get(a.reader) ?? []), a.ms]);
		for (const [reader, xs] of byReader) console.log(`  ${reader}: ${timing(xs)}${repeat > 1 ? " (after the first run)" : ""}`);
		const first = runs[0];
		const failed = first.filter((a) => !a.answer);
		if (failed.length) console.log(`  ${failed.length} failed: ${[...new Set(failed.map((a) => a.error))].slice(0, 3).join("; ")}`);
		const tpufSet: AnswerSet = { reader: "records", via: "turbopuffer", at: new Date().toISOString(), answers: first };
		summary.reads = Object.fromEntries([...byReader].map(([r, xs]) => [r, { median: pct(xs, 0.5), p95: pct(xs, 0.95), n: xs.length }]));

		if (dump.baseline) {
			const baseline = { ...dump.baseline, answers: dump.baseline.answers.filter((a) => queries.some((q) => q.id === a.query)) };
			const report = compareSets(baseline, tpufSet);
			console.log(`\nAgainst the baseline (${dump.baseline.via} rows):`);
			console.log(
				reportText(report)
					.split("\n")
					.filter((l) => !/^(pass|SKIP) /.test(l))
					.join("\n"),
			);
			summary.compare = report.readers;
		}
		const bundle = bundleStore();
		for (const b of built) await bundle.putRecords(b.records);
		const bundleSet: AnswerSet = { reader: "records", via: "bundle", at: new Date().toISOString(), answers: [] };
		for (const q of queries) bundleSet.answers.push(await recordsAnswer({ store: bundle, scope }, q));
		const parity = compareSets(bundleSet, tpufSet);
		console.log(`\nThe store against the in-memory bundle over the same records (same reader code):`);
		for (const r of parity.readers) console.log(`  ${r.pass ? "same" : "DIFFERENT"} ${r.reader}: ${r.passed}/${r.compared}; means ${Object.entries(r.means).map(([k, v]) => `${k} ${v}`).join(", ")}`);
		summary.parity = parity.readers;

		// ── the four operations over the 20 files ───────────────────────────
		console.log("\nThe four operations over every file in scope");
		const words = queries.filter((q): q is Extract<Query, { reader: "search" }> => q.reader === "search").map((q) => q.q);
		const find: number[] = [];
		const clipsFind: number[] = [];
		const open: number[] = [];
		const evidence: number[] = [];
		const sequence: number[] = [];
		const textChars: number[] = [];
		for (const w of words) {
			const f = await timed(() => findCards(store, scope, { words: w, count: 8 }));
			find.push(f.ms);
			textChars.push(f.out.text.length);
			const c = await timed(() => findCards(store, scope, { words: w, count: 12, as: "clips" }));
			clipsFind.push(c.ms);
			const card = f.out.cards[0];
			const file = card ? f.out.files.find((x) => x.ref === card.file) : undefined;
			if (card && file) open.push((await timed(() => openCard(store, scope, { provider: file.provider, fileId: file.fileId, id: card.id }))).ms);
			const started = performance.now();
			makeSequence(c.out, [c.out.clips?.[0]?.ref ?? "A", "2", "3"], { order: "time", maxSec: 60 });
			sequence.push(performance.now() - started);
		}
		for (const q of queries) {
			if (q.reader !== "details") continue;
			evidence.push((await timed(() => evidenceIn(store, scope, q.file, q.fromSec, q.toSec))).ms);
		}
		console.log(`  findCards (8 cards): ${timing(find)}; answer text median ${Math.round(pct(textChars, 0.5))} characters`);
		console.log(`  findCards as clips (12 cards): ${timing(clipsFind)}`);
		console.log(`  openCard: ${timing(open)}`);
		console.log(`  evidenceIn (6 s windows): ${timing(evidence)}`);
		console.log(`  makeSequence: median ${pct(sequence, 0.5).toFixed(2)} ms, no requests`);
		summary.ops = { findCards: find, clips: clipsFind, openCard: open, evidenceIn: evidence, makeSequence: sequence };
		const speech = all.filter((r): r is CardRecord => r.kind === "card" && r.card_kind === "speech").length;
		summary.speechCards = speech;

		const total = calls.reduce((s, c) => s + c.sent, 0);
		const failures = calls.filter((c) => c.status >= 400 && c.status !== 404).length;
		const queried = calls.filter((c) => c.method === "POST" && c.path.startsWith("/query")).reduce((s, c) => s + c.queried, 0);
		console.log(`\n${calls.length} requests in all, ${MB(total)} sent, ${failures} failures; reads billed ${(queried / 1e9).toFixed(1)} GB queried ≈ $${dollars(0, queried).toFixed(6)}.`);
		summary.requests = { count: calls.length, sent: total, failures, queried };
		// turbopuffer counts a namespace's size a while after the writes: read it last.
		const held = await metadata(textNamespace);
		if (held) console.log(`The text namespace holds ${held.rows} rows, ${MB(held.bytes)} (approximate; kept ≈ $${((held.bytes / 1e9) * 0.33).toFixed(4)} a month).`);
		summary.namespace = held;
	} finally {
		for (const namespace of [textNamespace, cardNamespace]) {
			try {
				await storeRequest(namespace, "", undefined, { method: "DELETE" });
				console.log(`Deleted ${namespace}`);
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				console.log(/ 404: /.test(message) ? `${namespace} was never made` : `Could not delete ${namespace}: ${message.slice(0, 200)}`);
			}
		}
		const path = join(dir, `trial-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.json`);
		writeFileSync(path, `${JSON.stringify(summary, null, 1)}\n`);
		console.log(`Summary in ${path}`);
	}
}

main().catch((e) => {
	console.error(e instanceof Error ? e.message : e);
	process.exitCode = 1;
});
