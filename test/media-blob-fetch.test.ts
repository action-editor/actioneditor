/**
 * editor_open stalled at 20% because loading a template awaited a full blob
 * download of a ~410 MB source with no timeout. These pin the two halves of
 * the fix: an open waits only for small media, and a download that stops
 * sending ends with an error instead of hanging.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { splitPreviewHydration } from "../lib/media/hydrate-project-blobs";
import { fetchMediaBlob, fetchMediaBlobShared } from "../lib/media/blob-fetch";

function streamResponse(
	chunks: Uint8Array[],
	opts: { hangAfter?: boolean; type?: string } = {},
): Response {
	let i = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (i < chunks.length) {
				controller.enqueue(chunks[i++]);
				return;
			}
			if (opts.hangAfter) return new Promise<void>(() => {});
			controller.close();
		},
	});
	return new Response(body, {
		status: 200,
		headers: { "content-type": opts.type ?? "video/mp4" },
	});
}

test("a download that stops sending fails after the stall window", async () => {
	const fetchImpl = (async () =>
		streamResponse([new Uint8Array([1, 2, 3])], { hangAfter: true })) as typeof fetch;
	const started = Date.now();
	await assert.rejects(
		fetchMediaBlob("https://cdn.test/big.mp4", { stallMs: 50, fetchImpl }),
		/stalled/,
	);
	assert.ok(Date.now() - started < 2_000);
});

test("a fetch that never answers fails after the stall window, even ignoring its signal", async () => {
	const fetchImpl = (() => new Promise<Response>(() => {})) as typeof fetch;
	await assert.rejects(
		fetchMediaBlob("https://cdn.test/big.mp4", { stallMs: 50, fetchImpl }),
		/stalled/,
	);
});

test("a network error rejects instead of hanging", async () => {
	const fetchImpl = (async () => {
		throw new TypeError("Failed to fetch");
	}) as typeof fetch;
	await assert.rejects(
		fetchMediaBlob("https://cdn.test/big.mp4", { stallMs: 1_000, fetchImpl }),
		/Failed to fetch/,
	);
});

test("an HTTP error rejects with the status", async () => {
	const fetchImpl = (async () => new Response("nope", { status: 403 })) as typeof fetch;
	await assert.rejects(
		fetchMediaBlob("https://cdn.test/x.mp4", { fetchImpl }),
		/403/,
	);
});

test("a download that keeps moving completes, however long it takes overall", async () => {
	const chunks = Array.from({ length: 6 }, (_, n) => new Uint8Array([n, n, n]));
	let i = 0;
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			// Each chunk arrives inside the stall window; the total exceeds it.
			await new Promise((r) => setTimeout(r, 30));
			if (i < chunks.length) controller.enqueue(chunks[i++]);
			else controller.close();
		},
	});
	const fetchImpl = (async () =>
		new Response(body, { headers: { "content-type": "video/mp4" } })) as typeof fetch;
	const blob = await fetchMediaBlob("https://cdn.test/slow.mp4", { stallMs: 100, fetchImpl });
	assert.equal(blob.size, 18);
	assert.equal(blob.type, "video/mp4");
	assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())].slice(0, 6), [0, 0, 0, 1, 1, 1]);
});

test("the total cap ends a download that trickles forever", async () => {
	const body = new ReadableStream<Uint8Array>({
		async pull(controller) {
			await new Promise((r) => setTimeout(r, 10));
			controller.enqueue(new Uint8Array([0]));
		},
	});
	const fetchImpl = (async () => new Response(body)) as typeof fetch;
	await assert.rejects(
		fetchMediaBlob("https://cdn.test/trickle.mp4", { stallMs: 1_000, totalMs: 80, fetchImpl }),
		/longer than/,
	);
});

test("concurrent shared downloads of one URL make one request", async () => {
	let calls = 0;
	const fetchImpl = (async () => {
		calls++;
		return streamResponse([new Uint8Array([9])]);
	}) as typeof fetch;
	const url = "https://cdn.test/shared.mp4";
	const [a, b] = await Promise.all([
		fetchMediaBlobShared(url, { fetchImpl }),
		fetchMediaBlobShared(url, { fetchImpl }),
	]);
	assert.equal(calls, 1);
	assert.equal(a, b);
	await fetchMediaBlobShared(url, { fetchImpl });
	assert.equal(calls, 2, "a finished download is not cached");
});

test("opening waits on images and audio, not on video sources", () => {
	const item = (id: string, type: string, originalUrl?: string, blob: Blob | null = null) => ({
		id,
		type,
		originalUrl,
		blob,
	});
	const { eager, background } = splitPreviewHydration([
		item("v", "video", "https://assets.cdn.filesafe.space/x/media/big.mp4"),
		item("a", "audio", "https://cdn.test/voice.mp3"),
		item("i", "image", "https://cdn.test/logo.png"),
		item("done", "video", "https://cdn.test/had.mp4", new Blob([])),
		item("merge", "image", "{{ LOGO }}"),
		item("ph", "image", "https://placehold.co/600x400"),
		item("none", "audio"),
		item("local", "video", "blob:https://app.test/123"),
		{ ...item("split", "video", "https://cdn.test/p1.mp4"), parts: [{}, {}] },
	]);
	assert.deepEqual(eager.map((i) => i.id), ["a", "i", "local"]);
	assert.deepEqual(background.map((i) => i.id), ["v"]);
});
