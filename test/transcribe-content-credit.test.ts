/**
 * A Free account's credit follows the file's content (lib/fleet/trial-credit-ref.ts):
 * the same file is one credit however it is linked or uploaded again, and
 * whether it is transcribed or vision-indexed; a different file under a file
 * id already charged is a new credit. The ranged
 * read under it (readUrlRange, lib/util/url-bytes.ts) keeps the public-address
 * checks. No network: ranges come from a stand-in reader or a stand-in server.
 */

import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { chargesKeyedOnContent, contentRefCached, contentRefOfUrl, type RangeReader } from "../lib/fleet/trial-credit-ref";
import { trialCreditsForJob } from "../lib/job/requirements";
import { FINGERPRINT_SAMPLE_BYTES, sampleBytes } from "../lib/source/bundle/fingerprint";
import { readUrlRange, UrlReadError } from "../lib/util/url-bytes";
import { withStandInNet } from "./helpers/public-net";
import { schemaColumns, schemaFunction, schemaRows } from "./helpers/schema-sql";

const MB = FINGERPRINT_SAMPLE_BYTES;

/** Bytes that differ along their whole length, so every sample matters. */
function fileOf(size: number, seed: number): Uint8Array {
	const out = new Uint8Array(size);
	let x = seed >>> 0 || 1;
	for (let i = 0; i < size; i++) {
		x ^= x << 13;
		x ^= x >>> 17;
		x ^= x << 5;
		out[i] = x & 0xff;
	}
	return out;
}

/** A reader serving `files` by URL, counting the reads. */
function readerOf(files: Record<string, Uint8Array>): { read: RangeReader; reads: string[] } {
	const reads: string[] = [];
	const read: RangeReader = async (url, start, end) => {
		const file = files[url];
		if (!file) throw new Error(`no such file ${url}`);
		reads.push(`${url} ${start}-${end}`);
		const slice = file.slice(start, Math.min(end + 1, file.length));
		return { bytes: slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength), total: file.length };
	};
	return { read, reads };
}

const BIG = fileOf(3 * MB + 12_345, 7);
const OTHER = fileOf(3 * MB + 12_345, 8);
const SMALL = fileOf(400_000, 9);

const LINK_A = "https://dl.dropboxusercontent.com/apitl/1/token-aaaa/clip.mp4";
const LINK_B = "https://dl.dropboxusercontent.com/apitl/1/token-bbbb/clip.mp4";
const SUPABASE = "https://abc.supabase.co/storage/v1/object/sign/media/u1/clip.mp4?token=x";
const REUPLOAD = "https://abc.supabase.co/storage/v1/object/sign/media/u1/clip-copy.mp4?token=y";

test("the same file behind two signed download links is one ref", async () => {
	const { read } = readerOf({ [LINK_A]: BIG, [LINK_B]: BIG });
	const a = await contentRefOfUrl(LINK_A, read);
	const b = await contentRefOfUrl(LINK_B, read);
	assert.ok(a?.startsWith(`content:${BIG.length}:`), String(a));
	assert.equal(a, b);
	// The address ref, which this replaces, charged them twice.
	const byAddress = (url: string) =>
		trialCreditsForJob("source_transcribe", { __trial: true, provider: "Share", fileId: "f1", url }, "j")?.[0]?.ref;
	assert.notEqual(byAddress(LINK_A), byAddress(LINK_B));
});

test("a copy uploaded again is the same ref; a different file is not", async () => {
	const { read } = readerOf({ [SUPABASE]: BIG, [REUPLOAD]: BIG, [LINK_A]: OTHER });
	assert.equal(await contentRefOfUrl(SUPABASE, read), await contentRefOfUrl(REUPLOAD, read));
	assert.notEqual(await contentRefOfUrl(SUPABASE, read), await contentRefOfUrl(LINK_A, read));
});

test("the ref is the fingerprint an upload records for the same bytes", async () => {
	const { read } = readerOf({ [SUPABASE]: BIG, [LINK_A]: SMALL });
	const uploaded = await sampleBytes(BIG.buffer.slice(0) as ArrayBuffer);
	assert.equal(await contentRefOfUrl(SUPABASE, read), `content:${uploaded!.sizeBytes}:${uploaded!.fingerprint}`);
	const small = await sampleBytes(SMALL.buffer.slice(0) as ArrayBuffer);
	assert.equal(await contentRefOfUrl(LINK_A, read), `content:${small!.sizeBytes}:${small!.fingerprint}`);
});

test("three megabytes are read, the head once; a small file is one read", async () => {
	const big = readerOf({ [SUPABASE]: BIG });
	await contentRefOfUrl(SUPABASE, big.read);
	assert.equal(big.reads.length, 3, big.reads.join(", "));
	const small = readerOf({ [SUPABASE]: SMALL });
	await contentRefOfUrl(SUPABASE, small.read);
	assert.equal(small.reads.length, 1, small.reads.join(", "));
});

test("a file that cannot be read in ranges, or is not http(s), has no ref", async () => {
	const failing: RangeReader = async () => {
		throw new UrlReadError("status", "the address does not answer byte ranges");
	};
	assert.equal(await contentRefOfUrl(SUPABASE, failing), null);
	assert.equal(await contentRefOfUrl("data:video/mp4;base64,AAAA", readerOf({}).read), null);
	// A file that changes size between reads is not fingerprinted from mixed bytes.
	let n = 0;
	const shifting: RangeReader = async (_url, start, end) => {
		const file = n++ === 0 ? BIG : OTHER.subarray(0, OTHER.length - 10);
		const slice = file.slice(start, end + 1);
		return { bytes: slice.buffer, total: file.length };
	};
	assert.equal(await contentRefOfUrl(SUPABASE, shifting), null);
});

test("a transcription's charge takes the content ref; a retry of the job reads nothing again", async () => {
	const { read, reads } = readerOf({ [LINK_A]: BIG });
	const job = { id: "job-content-1", tool: "source_transcribe", args: { __trial: true, provider: "Share", fileId: "f1", url: LINK_A } };
	const base = trialCreditsForJob(job.tool, job.args, job.id)!;
	const keyed = await chargesKeyedOnContent(job, base, read);
	assert.equal(keyed.length, 1);
	assert.equal(keyed[0].bucket, "cloud_transcribe");
	assert.equal(keyed[0].ref, await contentRefOfUrl(LINK_A, readerOf({ [LINK_A]: BIG }).read));
	const before = reads.length;
	await chargesKeyedOnContent(job, base, read);
	assert.equal(reads.length, before, "the same link is not read twice");
	assert.equal(await contentRefCached(LINK_A, read), keyed[0].ref);
});

test("an unreadable file keeps the address ref, and other jobs are left alone", async () => {
	const failing: RangeReader = async () => {
		throw new Error("down");
	};
	const url = "https://dl.dropboxusercontent.com/apitl/1/token-down/clip.mp4";
	const job = { id: "job-content-2", tool: "source_transcribe", args: { __trial: true, provider: "Share", fileId: "f1", url } };
	const base = trialCreditsForJob(job.tool, job.args, job.id)!;
	assert.deepEqual(await chargesKeyedOnContent(job, base, failing), base);
	const ask = { id: "job-ask", tool: "media_understand", args: { __trial: true, url: LINK_A } };
	const askBase = trialCreditsForJob(ask.tool, ask.args, ask.id)!;
	assert.deepEqual(await chargesKeyedOnContent(ask, askBase, readerOf({ [LINK_A]: BIG }).read), askBase);
});

// ── One credit per file, transcribed or indexed ─────────────────────────────

const visionJob = (files: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) => ({
	id: `job-v-${Math.random()}`,
	tool: "source_index_vision",
	args: { __trial: true, files, ...extra },
});

test("a file transcribed and a file vision-indexed take the same ref", async () => {
	const t1 = "https://dl.dropboxusercontent.com/apitl/1/token-t1/clip.mp4";
	const v1 = "https://dl.dropboxusercontent.com/apitl/1/token-v1/clip.mp4";
	const { read } = readerOf({ [t1]: BIG, [v1]: BIG });
	const tJob = { id: "job-t-same", tool: "source_transcribe", args: { __trial: true, provider: "Share", fileId: "f1", url: t1 } };
	const [t] = await chargesKeyedOnContent(tJob, trialCreditsForJob(tJob.tool, tJob.args, tJob.id)!, read);
	const vJob = visionJob([{ provider: "Share", fileId: "f1", url: v1 }]);
	const [v] = await chargesKeyedOnContent(vJob, trialCreditsForJob(vJob.tool, vJob.args, vJob.id)!, read);
	assert.equal(t.bucket, "cloud_transcribe");
	assert.equal(v.bucket, "vision_index");
	assert.equal(t.ref, v.ref, "the pool counts one file once across both buckets");
	assert.ok(t.ref.startsWith("content:"));
});

test("every pass of a vision index takes the same ref; parts of a split upload share part 1's", async () => {
	const p1 = "https://abc.supabase.co/storage/v1/object/sign/media/u1/part1.mp4?token=a";
	const p2 = "https://abc.supabase.co/storage/v1/object/sign/media/u1/part2.mp4?token=b";
	const { read, reads } = readerOf({ [p1]: BIG, [p2]: OTHER });
	const files = [
		{ provider: "Supabase", fileId: "part-1", url: p1 },
		{ provider: "Supabase", fileId: "part-2", url: p2, creditFileId: "part-1" },
	];
	const refs: string[][] = [];
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_moments", "source_index_speakers", "source_embed_cards"]) {
		const job = { id: `job-pass-${tool}`, tool, args: { __trial: true, files } };
		const keyed = await chargesKeyedOnContent(job, trialCreditsForJob(tool, job.args, job.id)!, read);
		refs.push(keyed.map((c) => c.ref));
	}
	assert.equal(new Set(refs.map((r) => r.join("|"))).size, 1, "five passes, one ref");
	assert.equal(refs[0].length, 1, "the two parts are one charge");
	assert.ok(refs[0][0].startsWith(`content:${BIG.length}:`));
	assert.ok(reads.every((r) => r.startsWith(p1)), "only part 1 is read, and once");
	assert.equal(reads.length, 3);
});

test("two copies of one file in a vision job are one charge; two files are two; a reindex is new work", async () => {
	const a = "https://dl.dropboxusercontent.com/apitl/1/token-c1/a.mp4";
	const b = "https://dl.dropboxusercontent.com/apitl/1/token-c2/a-copy.mp4";
	const c = "https://dl.dropboxusercontent.com/apitl/1/token-c3/other.mp4";
	const { read } = readerOf({ [a]: BIG, [b]: BIG, [c]: OTHER });
	const job = visionJob([
		{ provider: "Share", fileId: "a", url: a },
		{ provider: "Share", fileId: "a-copy", url: b },
		{ provider: "Share", fileId: "other", url: c },
	]);
	const keyed = await chargesKeyedOnContent(job, trialCreditsForJob(job.tool, job.args, job.id)!, read);
	assert.equal(keyed.length, 2);
	const again = visionJob([{ provider: "Share", fileId: "a", url: a }], { __reindex: "r1" });
	const [re] = await chargesKeyedOnContent(again, trialCreditsForJob(again.tool, again.args, again.id)!, read);
	assert.equal(re.ref, `reindex:r1:${keyed[0].ref}`);
});

test("the database counts a file once across transcription and vision", () => {
	assert.deepEqual(schemaColumns("trial_credit_limits").slice(-1), ["file_credit"]);
	const rows = schemaRows("trial_credit_limits");
	for (const bucket of ["cloud_transcribe", "vision_index"]) {
		assert.match(rows, new RegExp(`^\\t\\('${bucket}', [^)]*, true\\)[,;]?`, "m"), `${bucket} is a file credit`);
	}
	assert.match(
		schemaFunction("trial_pool_used"),
		/count\(distinct \(case when l\.file_credit then '' else u\.bucket end, u\.ref_id\)\)/,
	);
	// FOUND changes with every statement: the insert-or-update must use the row lookup's.
	const sql = schemaFunction("consume_trial_credit");
	assert.match(sql, /v_have_row := found;/);
	assert.doesNotMatch(sql.slice(sql.indexOf("v_have_row := found;") + 20), /\bif found\b/);
});

// ── The ranged read ─────────────────────────────────────────────────────────

const HOST = "http://93.184.216.7/media/clip.mp4";

function rangeServer(file: Uint8Array, honour = true) {
	return (req: IncomingMessage, res: ServerResponse) => {
		const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range ?? ""));
		if (!honour || !m) {
			res.writeHead(200, { "content-length": String(file.length) });
			res.end(file);
			return;
		}
		const start = Number(m[1]);
		const end = Math.min(Number(m[2]), file.length - 1);
		res.writeHead(206, { "content-range": `bytes ${start}-${end}/${file.length}`, "content-length": String(end - start + 1) });
		res.end(file.subarray(start, end + 1));
	};
}

test("readUrlRange returns the bytes asked for and the whole file's size", async () => {
	const file = fileOf(5000, 3);
	await withStandInNet(rangeServer(file), {}, async (s) => {
		const out = await readUrlRange(HOST, 100, 199, { net: s.net });
		assert.equal(out.total, 5000);
		assert.deepEqual([...new Uint8Array(out.bytes)], [...file.subarray(100, 200)]);
		assert.equal(s.asked[0].headers.range, "bytes=100-199");
	});
});

test("readUrlRange takes a whole small file, but not a big one from a host that ignores ranges", async () => {
	const small = fileOf(50, 4);
	await withStandInNet(rangeServer(small, false), {}, async (s) => {
		const out = await readUrlRange(HOST, 0, 99, { net: s.net });
		assert.equal(out.total, 50);
	});
	const big = fileOf(5000, 5);
	await withStandInNet(rangeServer(big, false), {}, async (s) => {
		await assert.rejects(readUrlRange(HOST, 0, 99, { net: s.net }), (err: unknown) => err instanceof UrlReadError && err.reason === "status");
	});
});

test("readUrlRange refuses an address that is not public", async () => {
	await assert.rejects(readUrlRange("http://127.0.0.1/x.mp4", 0, 9), (err: unknown) => err instanceof UrlReadError && err.reason === "refused");
	await assert.rejects(readUrlRange("http://169.254.169.254/latest/meta-data", 0, 9), (err: unknown) => err instanceof UrlReadError && err.reason === "refused");
});

test("the fleet gate spends credits with the content ref, and trial-credits stays free of the reader", async () => {
	const { readFileSync } = await import("node:fs");
	const gate = readFileSync("lib/fleet/entitlement-gate.ts", "utf8");
	assert.match(gate, /trialCoversJob\(job, \{ keyCharges: chargesKeyedOnContent \}\)/);
	assert.equal((gate.match(/trial: TrialCheck = spendTrial,/g) ?? []).length, 3, "every gate entry point uses it");
	const credits = readFileSync("lib/plan/trial-credits.ts", "utf8");
	assert.doesNotMatch(credits, /from "@\/lib\/(content-credit-ref|url-bytes|rss\/)/, "the editor bundle reaches trial-credits through entitlements");
});
