/**
 * Hugging Face storage (integrations/huggingface): link parsing, the reader
 * over the Hub's API and the S3-compatible endpoint, the writer, the typed
 * connection, and the MCP link classifier. fetch is stubbed: Hugging Face is
 * not asked. The answers are the shapes Hugging Face gave on 2026-12-05.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { huggingFaceConnect } from "../integrations/huggingface/connect";
import { huggingFaceShareReader, huggingFaceStorage, parseHuggingFaceLink } from "../integrations/huggingface/reader";
import { huggingFaceWriter } from "../integrations/huggingface/writer";
import { classifyMediaLink } from "../lib/mcp/classify-media-link";
import { parseShareLink } from "../lib/storage/providers";
import { StorageConnectError } from "../lib/storage/providers/connect";
import { type FetchLike, ShareLinkError } from "../lib/storage/providers/types";

type Call = { url: string; method: string; headers: Record<string, string> };

function stub(answer: (c: Call) => Response): { fetch: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	const fetch: FetchLike = async (url, init) => {
		const c: Call = {
			url,
			method: init?.method ?? "GET",
			headers: Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
		};
		calls.push(c);
		return answer(c);
	};
	return { fetch, calls };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status });
const keys = { namespace: "acme", accessKeyId: "HFAKEXAMPLEKEYID000000", secretAccessKey: "0000000000000000000000000000000000example" };

// ── Links ────────────────────────────────────────────────────────────────────

test("links: buckets, datasets and models in each form", () => {
	const b = (url: string) => {
		const l = parseHuggingFaceLink(url);
		return l && { kind: l.kind, namespace: l.namespace, name: l.name, revision: l.revision, path: l.path };
	};
	assert.deepEqual(b("https://huggingface.co/buckets/acme/media"), { kind: "bucket", namespace: "acme", name: "media", revision: null, path: "" });
	assert.deepEqual(b("https://huggingface.co/buckets/acme/media/tree/clips/2026"), {
		kind: "bucket",
		namespace: "acme",
		name: "media",
		revision: null,
		path: "clips/2026/",
	});
	assert.deepEqual(b("https://hf.co/buckets/acme/media/resolve/clips/a%20b.mp4"), {
		kind: "bucket",
		namespace: "acme",
		name: "media",
		revision: null,
		path: "clips/a b.mp4",
	});
	assert.deepEqual(b("hf://buckets/acme/media/clips/"), { kind: "bucket", namespace: "acme", name: "media", revision: null, path: "clips/" });
	assert.deepEqual(b("https://s3.hf.co/acme/media/x.mp4"), { kind: "bucket", namespace: "acme", name: "media", revision: null, path: "x.mp4" });
	assert.deepEqual(b("https://acme.s3.hf.co/media/"), { kind: "bucket", namespace: "acme", name: "media", revision: null, path: "" });
	assert.deepEqual(b("https://huggingface.co/datasets/acme/shots/tree/v2/cuts"), {
		kind: "dataset",
		namespace: "acme",
		name: "shots",
		revision: "v2",
		path: "cuts/",
	});
	assert.deepEqual(b("https://huggingface.co/datasets/acme/shots/blob/main/cuts/a.mp4"), {
		kind: "dataset",
		namespace: "acme",
		name: "shots",
		revision: "main",
		path: "cuts/a.mp4",
	});
	assert.deepEqual(b("https://huggingface.co/acme/model-x"), { kind: "model", namespace: "acme", name: "model-x", revision: "main", path: "" });
	assert.deepEqual(b("hf://datasets/acme/shots@v1/cuts"), { kind: "dataset", namespace: "acme", name: "shots", revision: "v1", path: "cuts" });
});

test("links: other hosts, Hub pages and paths that leave the bucket are refused", () => {
	for (const url of [
		"https://huggingface.co.evil.example/buckets/acme/media",
		"https://evil.example/huggingface.co/buckets/acme/media",
		"https://huggingface.co:8443/buckets/acme/media",
		"https://huggingface.co/spaces/acme/demo",
		"https://huggingface.co/docs/hub",
		"https://huggingface.co/settings/tokens",
		"https://huggingface.co/buckets/acme/media/tree/a%2F..%2F..%2Fother",
		"https://huggingface.co/buckets/acme/media/settings",
		"https://huggingface.co/buckets/-bad/media",
		"https://huggingface.co/buckets/acme/me--dia",
		"hf://spaces/acme/demo",
	]) {
		assert.equal(parseHuggingFaceLink(url), null, url);
	}
	// The registry finds the plugin.
	assert.equal(parseShareLink("https://huggingface.co/buckets/acme/media")?.provider, "huggingface");
});

// ── Reader ───────────────────────────────────────────────────────────────────

test("reader: a public bucket is listed through the Hub, folder by folder, and read by its resolve address", async () => {
	const link = parseHuggingFaceLink("https://huggingface.co/buckets/acme/media") as NonNullable<ReturnType<typeof parseHuggingFaceLink>>;
	const { fetch, calls } = stub((c) => {
		if (c.url.endsWith("/tree?recursive=false"))
			return json([
				{ type: "directory", path: "clips" },
				{ type: "file", path: "intro.mp4", size: 10, contentType: "video/mp4", uploadedAt: "2026-12-05T00:00:00Z" },
			]);
		if (c.url.endsWith("/tree/clips?recursive=false")) return json([{ type: "file", path: "clips/a b.mp4", size: 5 }]);
		return json({ error: "?" }, 500);
	});
	const r = huggingFaceShareReader(link, { fetch });
	assert.equal((await r.root()).type, "folder");
	assert.deepEqual(
		(await r.list()).map((i) => [i.type, i.id, i.name]),
		[
			["folder", "clips/", "clips"],
			["file", "intro.mp4", "intro.mp4"],
		],
	);
	assert.deepEqual((await r.list("clips/")).map((i) => i.id), ["clips/a b.mp4"]);
	assert.equal(calls[0].url, "https://huggingface.co/api/buckets/acme/media/tree?recursive=false");
	assert.deepEqual(await r.read({ id: "clips/a b.mp4", name: "a b.mp4" }), {
		url: "https://huggingface.co/buckets/acme/media/resolve/clips/a%20b.mp4",
		portable: true,
	});
	await assert.rejects(() => r.read({ id: "../x.mp4", name: "x.mp4" }), ShareLinkError);
});

test("reader: a private bucket asks for a connection, then is read over S3 with presigned addresses", async () => {
	const link = parseHuggingFaceLink("https://huggingface.co/buckets/acme/private/tree/raw") as NonNullable<ReturnType<typeof parseHuggingFaceLink>>;
	const hub = stub(() => json({ error: "Invalid username or password." }, 401));
	await assert.rejects(
		() => huggingFaceShareReader(link, { fetch: hub.fetch }).root(),
		(e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection",
	);

	const s3 = stub((c) =>
		xml(
			`<ListBucketResult><Name>private</Name><KeyCount>2</KeyCount><IsTruncated>false</IsTruncated><Contents><Key>raw/a &amp; b.mp4</Key><Size>7</Size></Contents><CommonPrefixes><Prefix>raw/sub/</Prefix></CommonPrefixes></ListBucketResult>`,
			c.method === "GET" ? 200 : 404,
		),
	);
	const r = huggingFaceStorage.reader(link, { huggingface: keys, fetch: s3.fetch });
	assert.equal((await r.root()).id, "raw/");
	assert.deepEqual(
		(await r.list()).map((i) => [i.type, i.id]),
		[
			["folder", "raw/sub/"],
			["file", "raw/a & b.mp4"],
		],
	);
	const u = new URL(s3.calls[0].url);
	assert.equal(u.host, "s3.hf.co", "only Hugging Face's endpoint, path form");
	assert.equal(u.pathname, "/acme/private");
	assert.equal(u.searchParams.get("prefix"), "raw/");
	assert.match(s3.calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=HFAKEXAMPLEKEYID000000\/\d{8}\/us-east-1\/s3\/aws4_request/);
	const read = await r.read({ id: "raw/a & b.mp4", name: "a & b.mp4" });
	assert.ok(read.url.startsWith("https://s3.hf.co/acme/private/raw/a%20%26%20b.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256"), read.url);
	assert.equal(read.portable, true);
	assert.ok(read.expiresAt);
});

test("reader: private datasets are refused with what to do", async () => {
	const link = parseHuggingFaceLink("https://huggingface.co/datasets/acme/secret") as NonNullable<ReturnType<typeof parseHuggingFaceLink>>;
	const { fetch } = stub(() => json({ error: "Repository not found" }, 401));
	await assert.rejects(
		() => huggingFaceShareReader(link, { fetch }).root(),
		(e: unknown) => e instanceof ShareLinkError && e.code === "not_found" && /copy the files to a Hugging Face bucket/.test(e.message),
	);
	assert.deepEqual(huggingFaceStorage.levels({}), { noApp: true, api: false, account: false });
	assert.deepEqual(huggingFaceStorage.levels({ huggingface: keys }), { noApp: true, api: false, account: true });
});

// ── Writer ───────────────────────────────────────────────────────────────────

test("writer: a bucket from a name, owner/name or a pasted address", () => {
	assert.deepEqual(huggingFaceWriter.parseLocation({ bucket: "media", prefix: "/Uploads//2026/" }), {
		location: { namespace: null, bucket: "media", prefix: "Uploads/2026/" },
		label: "Hugging Face: media/Uploads/2026",
	});
	assert.deepEqual(huggingFaceWriter.parseLocation({ bucket: "team/media" }).location, { namespace: "team", bucket: "media", prefix: "" });
	assert.deepEqual(huggingFaceWriter.parseLocation({ bucket: "https://huggingface.co/buckets/team/media/tree/out" }).location, {
		namespace: "team",
		bucket: "media",
		prefix: "out/",
	});
	// No bucket named is the site's own bucket (test/storage-huggingface-signin.test.ts).
	for (const bad of [{ bucket: "a/b/c" }, { bucket: "media", prefix: "a/../b" }, { bucket: "https://huggingface.co/datasets/a/b" }]) {
		assert.throws(() => huggingFaceWriter.parseLocation(bad), StorageConnectError, JSON.stringify(bad));
	}
});

test("writer: the test write, uploads and reads go to s3.hf.co/<owner>/<bucket>, the connection's owner by default", async () => {
	const { fetch, calls } = stub(() => new Response(null, { status: 200 }));
	const creds = { huggingface: keys };
	const location = await huggingFaceWriter.checkWrite(creds, { namespace: null, bucket: "media", prefix: "out/" }, { fetch });
	assert.deepEqual(location, { namespace: "acme", bucket: "media", prefix: "out/" }, "the owner is kept");
	assert.equal(calls[0].method, "PUT");
	assert.equal(calls[0].url, "https://s3.hf.co/acme/media/out/.action-editor-write-check");
	assert.equal(calls[1].method, "DELETE", "the marker is removed");

	const ref = await huggingFaceWriter.upload(creds, location, { name: "clip é.mp4", contentType: "video/mp4", bytes: new ArrayBuffer(3) }, { fetch });
	assert.deepEqual(ref, { namespace: "acme", bucket: "media", key: "out/clip é.mp4" });
	assert.equal(calls[2].url, "https://s3.hf.co/acme/media/out/clip%20%C3%A9.mp4");

	await huggingFaceWriter.copy?.(creds, ref, { ...ref, key: "out/b.mp4" }, { fetch });
	assert.equal(calls[3].headers["x-amz-copy-source"], "/media/out/clip%20%C3%A9.mp4");

	const up = await huggingFaceWriter.directUpload(creds, location, { name: "a.mp4", contentType: "video/mp4" });
	assert.equal(up.method, "PUT");
	assert.ok(up.url.startsWith("https://s3.hf.co/acme/media/out/a.mp4?X-Amz-Algorithm="), up.url);
	assert.deepEqual(up.headers, { "Content-Type": "video/mp4" });
	const read = await huggingFaceWriter.read(creds, ref);
	assert.ok(read.url.includes("X-Amz-Signature=") && read.portable);
});

test("writer: a missing bucket, refused keys and keys from a read token say what to do", async () => {
	const creds = { huggingface: keys };
	const at = { namespace: "acme", bucket: "media", prefix: "" };
	const missing = stub(() => xml("<Error><Code>NoSuchKey</Code></Error>", 404));
	await assert.rejects(() => huggingFaceWriter.checkWrite(creds, at, { fetch: missing.fetch }), /huggingface\.co\/new-bucket/);
	const bad = stub(() => xml("<Error><Code>SignatureDoesNotMatch</Code></Error>", 403));
	await assert.rejects(
		() => huggingFaceWriter.checkWrite(creds, at, { fetch: bad.fetch }),
		(e: unknown) => e instanceof StorageConnectError && e.code === "needs_reconnect",
	);
	const readOnly = stub(() => xml("<Error><Code>AccessDenied</Code></Error>", 403));
	await assert.rejects(() => huggingFaceWriter.checkWrite(creds, at, { fetch: readOnly.fetch }), /write token/);
	await assert.rejects(() => huggingFaceWriter.upload({}, at, { name: "a", contentType: "x", bytes: new ArrayBuffer(0) }), StorageConnectError);
});

// ── Connection ───────────────────────────────────────────────────────────────

test("connect: keys are checked with a listing of the owner's buckets", async () => {
	const ctx = (fetch: FetchLike) => ({ userId: "u", fetch });
	const ok = stub(() =>
		xml("<ListAllMyBucketsResult><Buckets><Bucket><Name>media</Name></Bucket><Bucket><Name>raw</Name></Bucket></Buckets></ListAllMyBucketsResult>"),
	);
	const c = await huggingFaceConnect.fromInput?.(
		{ namespace: "@acme", accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey },
		ctx(ok.fetch),
	);
	assert.equal(c?.displayName, "acme (2 buckets)");
	assert.equal(c?.accountId, keys.accessKeyId);
	assert.equal(new URL(ok.calls[0].url).pathname, "/acme");
	assert.deepEqual(await huggingFaceConnect.credentials(c?.stored, { userId: "u" }), { creds: { huggingface: keys } });

	const input = { namespace: "acme", accessKeyId: keys.accessKeyId, secretAccessKey: keys.secretAccessKey };
	await assert.rejects(() => huggingFaceConnect.fromInput?.({ ...input, accessKeyId: "hf_abcdefghijklmnop" }, ctx(ok.fetch)) as Promise<unknown>, /Generate S3 credentials/);
	await assert.rejects(() => huggingFaceConnect.fromInput?.({ ...input, namespace: "bad name" }, ctx(ok.fetch)) as Promise<unknown>, StorageConnectError);
	const refused = stub(() => xml("<Error><Code>SignatureDoesNotMatch</Code></Error>", 403));
	await assert.rejects(() => huggingFaceConnect.fromInput?.(input, ctx(refused.fetch)) as Promise<unknown>, /does not accept/);
	await assert.rejects(() => huggingFaceConnect.credentials({}, { userId: "u" }), StorageConnectError);
});

// ── MCP link classifier ──────────────────────────────────────────────────────

test("classifier: a public file downloads; a bucket, repository or folder is a folder link", () => {
	const blob = classifyMediaLink("https://huggingface.co/datasets/acme/shots/blob/main/a.mp4");
	assert.equal(blob.ingestible, true);
	assert.equal(blob.kind, "needs-normalization");
	assert.equal(blob.fetchUrl, "https://huggingface.co/datasets/acme/shots/resolve/main/a.mp4");
	assert.equal(classifyMediaLink("https://huggingface.co/buckets/acme/media/resolve/a.mp4").kind, "provider-file");
	const bucket = classifyMediaLink("https://huggingface.co/buckets/acme/media");
	assert.equal(bucket.kind, "folder-link");
	assert.match(bucket.reason, /source_add_folder/);
	assert.equal(classifyMediaLink("https://huggingface.co/settings/tokens").ingestible, false);
	assert.equal(classifyMediaLink("https://us.aws.cdn.hf.co/xet-bridge-us/abc?Expires=1").kind, "provider-file");
});
