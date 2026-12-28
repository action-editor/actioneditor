import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertWhole, isShortRead, readWhole, ShortDownloadError } from "../lib/transcript/whole-download";

const FULL = 11_487_852;

/** One read of a server that declares FULL and sends `sent`, as the transcriber does it. */
async function read(sent: number): Promise<number> {
	const res = new Response(new Uint8Array(sent), { headers: { "content-length": String(FULL) } });
	const blob = await res.blob();
	assertWhole(blob.size, Number(res.headers.get("content-length")));
	return blob.size;
}

test("a file cut short is told from a whole one", () => {
	assert.equal(isShortRead(FULL, FULL), false);
	assert.equal(isShortRead(7_600_000, FULL), true);
	assert.equal(isShortRead(0, FULL), true);
	assert.equal(isShortRead(5_000, null), false, "no declared size: nothing to compare");
	assert.equal(isShortRead(0, Number.NaN), false);
	// Compressed in transit: the declared size is the compressed one.
	assert.equal(isShortRead(FULL * 1.4, FULL), false);
	assert.equal(isShortRead(FULL - 3_000, FULL), false, "gzip of media adds a few hundredths of a percent");
});

test("a short read is made again, past the browser's cache, and the whole file is used", async () => {
	const caches: (RequestCache | undefined)[] = [];
	const size = await readWhole(({ cache }) => {
		caches.push(cache);
		return read(caches.length === 1 ? 7_600_000 : FULL);
	});
	assert.equal(size, FULL);
	assert.deepEqual(caches, [undefined, "reload"]);
});

test("three short reads end in an error that says how much came, not in a transcript", async () => {
	let n = 0;
	await assert.rejects(
		readWhole(() => {
			n++;
			return read(7_600_000);
		}),
		(err: Error) => err instanceof ShortDownloadError && /Only 7\.6 of 11\.5 MB/.test(err.message),
	);
	assert.equal(n, 3);
});

test("a Stop or any other failure is not tried again", async () => {
	let n = 0;
	const stop = Object.assign(new Error("Aborted"), { name: "AbortError" });
	await assert.rejects(
		readWhole(async () => {
			n++;
			throw stop;
		}),
		(err) => err === stop,
	);
	assert.equal(n, 1);
});

test("the transcriber checks every way it reads a file", () => {
	const src = readFileSync(new URL("../lib/transcript/browser.ts", import.meta.url), "utf8");
	const body = src.slice(src.indexOf("const readMedia = async"), src.indexOf("3. Try chunked processing"));
	assert.equal(body.match(/assertWhole\(/g)?.length, 3, "large file, streamed body, whole blob");
	assert.match(body, /await readWhole\(readMedia\)/);
	assert.equal(src.match(/await fetch\(/g)?.length, 1, "a new download here needs the check too");
});
