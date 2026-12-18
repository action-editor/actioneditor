import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JobCancelledError } from "../workers/ai-image-video/src/job-cancel.mjs";
import {
	createSourceCache,
	downloadToFile,
	isNetworkError,
	retryFileOnce,
	sourceCacheKey,
} from "../workers/ai-image-video/src/source-cache.mjs";

const BYTES = Uint8Array.from({ length: 10 }, (_, i) => i + 1);

function reset() {
	return Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "ECONNRESET" }) });
}

type Reply = { status: number; headers?: Record<string, string>; chunks?: Uint8Array[]; failAfter?: boolean };

function fakeFetch(replies: Reply[]) {
	const asked: Array<Record<string, string>> = [];
	const fetchImpl = async (_url: string, init?: { headers?: Record<string, string> }) => {
		asked.push(init?.headers ?? {});
		const r = replies.shift();
		if (!r) throw new Error("no more replies");
		const headers = new Map(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
		return {
			ok: r.status >= 200 && r.status < 300,
			status: r.status,
			headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
			body: (async function* () {
				for (const c of r.chunks ?? []) yield c;
				if (r.failAfter) throw reset();
			})(),
		};
	};
	return { asked, fetchImpl };
}

async function tempDir() {
	return mkdtemp(join(tmpdir(), "source-cache-test-"));
}

test("a reset mid-download resumes with Range from the bytes on disk", async () => {
	const dir = await tempDir();
	const dest = join(dir, "v.part");
	const { asked, fetchImpl } = fakeFetch([
		{ status: 200, headers: { "content-length": "10" }, chunks: [BYTES.slice(0, 4)], failAfter: true },
		{ status: 206, headers: { "content-range": "bytes 4-9/10" }, chunks: [BYTES.slice(4)] },
	]);
	const waits: number[] = [];
	const got = await downloadToFile("https://cdn/v.mp4", dest, {
		fetch: fetchImpl,
		sleep: async (ms: number) => void waits.push(ms),
		log: () => {},
	});
	assert.equal(got.bytes, 10);
	assert.equal(got.attempts, 2);
	assert.deepEqual(asked[1], { Range: "bytes=4-" });
	assert.deepEqual(new Uint8Array(await readFile(dest)), BYTES);
	assert.equal(waits.length, 1);
	await rm(dir, { recursive: true, force: true });
});

test("a server that ignores Range sends the whole file again and the copy starts over", async () => {
	const dir = await tempDir();
	const dest = join(dir, "v.part");
	const { fetchImpl } = fakeFetch([
		{ status: 200, headers: { "content-length": "10" }, chunks: [BYTES.slice(0, 6)], failAfter: true },
		{ status: 200, headers: { "content-length": "10" }, chunks: [BYTES] },
	]);
	await downloadToFile("https://cdn/v.mp4", dest, { fetch: fetchImpl, sleep: async () => {}, log: () => {} });
	assert.deepEqual(new Uint8Array(await readFile(dest)), BYTES);
	await rm(dir, { recursive: true, force: true });
});

test("a short body is retried; a 404 is not; a 503 is", async () => {
	const dir = await tempDir();
	const dest = join(dir, "v.part");
	const short = fakeFetch([
		{ status: 200, headers: { "content-length": "10" }, chunks: [BYTES.slice(0, 3)] },
		{ status: 206, headers: { "content-range": "bytes 3-9/10" }, chunks: [BYTES.slice(3)] },
	]);
	const got = await downloadToFile("u", dest, { fetch: short.fetchImpl, sleep: async () => {}, log: () => {} });
	assert.equal(got.bytes, 10);

	const missing = fakeFetch([{ status: 404 }, { status: 200, chunks: [BYTES] }]);
	await assert.rejects(downloadToFile("u", dest, { fetch: missing.fetchImpl, sleep: async () => {}, log: () => {} }), /fetch 404/);
	assert.equal(missing.asked.length, 1, "a 404 is not retried");

	const busy = fakeFetch([{ status: 503 }, { status: 200, headers: { "content-length": "10" }, chunks: [BYTES] }]);
	await downloadToFile("u", dest, { fetch: busy.fetchImpl, sleep: async () => {}, log: () => {} });
	assert.equal(busy.asked.length, 2);
	await rm(dir, { recursive: true, force: true });
});

test("network errors are told apart from the rest", () => {
	assert.equal(isNetworkError(reset()), true);
	assert.equal(
		isNetworkError(new Error("ffmpeg exited 152: [tls] Error in the pull function. Connection reset by peer")),
		true,
		"the ATE failure (2026-11-06)",
	);
	assert.equal(isNetworkError(Object.assign(new Error("x"), { name: "TimeoutError" })), true);
	assert.equal(isNetworkError(new JobCancelledError()), false);
	assert.equal(isNetworkError(new Error("the file has no sound to separate")), false);
	assert.equal(isNetworkError(Object.assign(new Error("fetch 404"), { network: false })), false);
});

test("the key ignores a signature that changes per job", () => {
	const a = sourceCacheKey({ provider: "p", fileId: "f", url: "https://s/o/v.mp4?token=1" });
	const b = sourceCacheKey({ provider: "p", fileId: "f", url: "https://s/o/v.mp4?token=2" });
	const c = sourceCacheKey({ provider: "p", fileId: "g", url: "https://s/o/v.mp4?token=2" });
	assert.equal(a, b);
	assert.notEqual(a, c);
});

test("two passes share one download; a released copy is reused, then dropped when the disk is short", async () => {
	const dir = await tempDir();
	let downloads = 0;
	let free = 100 * 1024 ** 3;
	const cache = createSourceCache({
		dir: join(dir, "cache"),
		log: () => {},
		freeBytes: async () => free,
		download: async (_url: string, dest: string) => {
			downloads += 1;
			await new Promise((r) => setTimeout(r, 5));
			await writeFile(dest, BYTES);
			return { bytes: 10, attempts: 1 };
		},
	});
	const file = { provider: "p", fileId: "f", url: "https://cdn/a.mp4" };
	const [one, two] = await Promise.all([cache.acquire(file), cache.acquire(file)]);
	assert.equal(downloads, 1, "one download for two passes");
	assert.equal(one.path, two.path);
	assert.deepEqual(new Uint8Array(await readFile(one.path)), BYTES);
	one.release();
	two.release();
	const again = await cache.acquire(file);
	assert.equal(downloads, 1, "the next pass reads the kept copy");
	again.release();

	free = 0;
	await cache.acquire({ provider: "p", fileId: "g", url: "https://cdn/b.mp4" });
	assert.equal(downloads, 2);
	assert.deepEqual(
		cache.entries().map((e) => e.key),
		[sourceCacheKey({ provider: "p", fileId: "g", url: "https://cdn/b.mp4" })],
		"the idle copy made room",
	);
	await rm(dir, { recursive: true, force: true });
});

test("a failed download leaves no entry, so the retry downloads again", async () => {
	const dir = await tempDir();
	let calls = 0;
	const cache = createSourceCache({
		dir: join(dir, "cache"),
		log: () => {},
		freeBytes: async () => 100 * 1024 ** 3,
		download: async (_url: string, dest: string) => {
			calls += 1;
			if (calls === 1) throw reset();
			await writeFile(dest, BYTES);
			return { bytes: 10, attempts: 1 };
		},
	});
	const file = { provider: "p", fileId: "f", url: "https://cdn/a.mp4" };
	await assert.rejects(cache.acquire(file));
	assert.equal(cache.entries().length, 0);
	const src = await cache.acquire(file);
	assert.equal(calls, 2);
	src.release();
	await rm(dir, { recursive: true, force: true });
});

test("a retry that starts the moment a download fails keeps its own partial file", async () => {
	const dir = await tempDir();
	let calls = 0;
	const cache = createSourceCache({
		dir: join(dir, "cache"),
		log: () => {},
		freeBytes: async () => 100 * 1024 ** 3,
		download: async (_url: string, dest: string) => {
			calls += 1;
			if (calls === 1) {
				await writeFile(dest, BYTES.slice(0, 4));
				throw reset();
			}
			await writeFile(dest, BYTES);
			// Long enough for a cleanup of the first try, were one still running, to remove this file.
			await new Promise((r) => setTimeout(r, 40));
			assert.deepEqual(new Uint8Array(await readFile(dest)), BYTES);
			return { bytes: 10, attempts: 1 };
		},
	});
	const file = { provider: "p", fileId: "f", url: "https://cdn/a.mp4" };
	const src = await cache.acquire(file).catch(() => cache.acquire(file));
	assert.equal(calls, 2);
	assert.deepEqual(new Uint8Array(await readFile(src.path)), BYTES);
	src.release();
	await rm(dir, { recursive: true, force: true });
});

test("a file is tried once more after a network error, never after another error", async () => {
	const waits: number[] = [];
	const deps = { sleep: async (ms: number) => void waits.push(ms), log: () => {}, waitMs: 7 };
	let tries = 0;
	const out = await retryFileOnce(
		"ATE",
		async (attempt: number) => {
			tries = attempt;
			if (attempt === 1) throw reset();
			return "ok";
		},
		deps,
	);
	assert.equal(out, "ok");
	assert.equal(tries, 2);
	assert.deepEqual(waits, [7]);

	let other = 0;
	await assert.rejects(
		retryFileOnce(
			"x",
			async () => {
				other += 1;
				throw new Error("the file has no sound to separate");
			},
			deps,
		),
		/no sound/,
	);
	assert.equal(other, 1);

	let twice = 0;
	await assert.rejects(
		retryFileOnce(
			"x",
			async () => {
				twice += 1;
				throw reset();
			},
			deps,
		),
	);
	assert.equal(twice, 2, "one retry only");
});
