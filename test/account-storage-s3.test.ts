/**
 * This install's S3 bucket as an account store (integrations/s3/account-store.ts):
 * left out until ACCOUNT_S3_* is
 * set, writes under the install's folder and the caller's prefix, counts, and is
 * read through a signed address of ours unless the bucket has a public base.
 * fetch is stubbed: no AWS is asked.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { accountS3Config, readAccountS3File, s3AccountStore } from "../integrations/s3/account-store";
import { accountStores, confirmAccountUpload, offerAccountUpload, storeAccountFile } from "../lib/storage/account";
import { describeFallback } from "../lib/storage/destination";

// Links are built on this install's own address (lib/site/app-origin.ts).
process.env.PUBLIC_APP_URL ||= "https://app.example.com";

// A site with a shared HighLevel location, as Action Editor's own: HighLevel is then an account store.
process.env.GHL_SHARED_LOCATION_ID ||= "testSharedLocation01";

process.env.GHL_SHARED_SECRET ||= "test-secret";

const ENV = {
	ACCOUNT_S3_BUCKET: "install-media",
	ACCOUNT_S3_REGION: "eu-west-2",
	ACCOUNT_S3_ACCESS_KEY_ID: "AKIATESTTESTTEST",
	ACCOUNT_S3_SECRET_ACCESS_KEY: "secret",
	ACCOUNT_S3_PREFIX: "accounts",
};

const calls: Array<{ url: string; method: string }> = [];
const realFetch = globalThis.fetch;
let answer: (url: string, method: string) => Response = () => new Response(null, { status: 200 });

beforeEach(() => {
	calls.length = 0;
	answer = () => new Response(null, { status: 200 });
	Object.assign(process.env, ENV);
	delete process.env.ACCOUNT_S3_PUBLIC_URL;
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		return answer(url, method);
	}) as typeof fetch;
});

afterEach(() => {
	globalThis.fetch = realFetch;
	for (const k of Object.keys(ENV)) delete process.env[k];
	delete process.env.ACCOUNT_S3_PUBLIC_URL;
});

const request = { userId: "u1", pathPrefix: "u1/proj/generations/t1", where: "test" };
const file = { name: "render.mp4", contentType: "video/mp4", bytes: new ArrayBuffer(8) };

test("the store is left out until the install sets ACCOUNT_S3_*", () => {
	for (const k of Object.keys(ENV)) delete process.env[k];
	assert.equal(accountS3Config(), null);
	// Supabase is retired (never listed), so a list naming only S3 and it falls back to the default.
	assert.deepEqual(
		accountStores("s3,supabase").map((s) => s.id),
		["highlevel"],
	);
	Object.assign(process.env, ENV);
	assert.deepEqual(
		accountStores("highlevel,s3,supabase").map((s) => s.id),
		["highlevel", "s3"],
	);
	assert.deepEqual(
		accountStores().map((s) => s.id),
		["highlevel"],
		"the default install keeps people's files in HighLevel",
	);
});

test("config: the folder is cleaned, a public base must be https", () => {
	assert.equal(accountS3Config()?.prefix, "accounts/");
	assert.equal(accountS3Config({ ...ENV, ACCOUNT_S3_PUBLIC_URL: "http://cdn.example" })?.publicUrl, null);
	assert.equal(accountS3Config({ ...ENV, ACCOUNT_S3_PUBLIC_URL: "https://cdn.example/" })?.publicUrl, "https://cdn.example");
	assert.throws(() => accountS3Config({ ...ENV, ACCOUNT_S3_PREFIX: "a/../b" }));
});

test("a server upload goes under the install's folder and the caller's prefix, counts, and reads back", async () => {
	const out = await storeAccountFile(request, file, { stores: [s3AccountStore], preference: null });
	assert.equal(out.store, "s3");
	const put = calls.find((c) => c.method === "PUT");
	assert.ok(put);
	assert.equal(new URL(put.url).hostname, "install-media.s3.eu-west-2.amazonaws.com");
	assert.equal(new URL(put.url).pathname, "/accounts/u1/proj/generations/t1/render.mp4");
	assert.deepEqual(out.ledger, {
		provider: "s3",
		store: "s3",
		ref: { bucket: "install-media", key: "accounts/u1/proj/generations/t1/render.mp4", region: "eu-west-2" },
		counted: true,
	});
	assert.match(out.url, /\/api\/storage\/account\/[^/]+$/);

	const token = decodeURIComponent(out.url.split("/").pop() ?? "");
	const read = await readAccountS3File(token);
	assert.ok(read);
	assert.match(read.url, /accounts\/u1\/proj\/generations\/t1\/render\.mp4\?.*X-Amz-Signature=/);
	assert.equal(await readAccountS3File("not-a-token"), null);
	process.env.ACCOUNT_S3_BUCKET = "another-bucket";
	assert.equal(await readAccountS3File(token), null, "a token for another bucket is not read with these keys");
});

test("with a public base the address is the base and the key", async () => {
	process.env.ACCOUNT_S3_PUBLIC_URL = "https://cdn.example";
	const out = await storeAccountFile(request, file, { stores: [s3AccountStore], preference: null });
	assert.equal(out.url, "https://cdn.example/accounts/u1/proj/generations/t1/render.mp4");
});

test("a browser upload is a presigned PUT, confirmed by a HEAD", async () => {
	const { offer, store } = await offerAccountUpload(request, { name: "export.mp4", contentType: "video/mp4", sizeBytes: 8 }, {
		stores: [s3AccountStore],
		preference: null,
	});
	assert.equal(store, "s3");
	assert.equal(offer.target, "put");
	if (offer.target !== "put") return;
	assert.match(offer.upload_url, /accounts\/u1\/proj\/generations\/t1\/export\.mp4\?.*X-Amz-Signature=/);
	assert.equal(calls.length, 0, "presigning asks nobody");

	const confirmed = await confirmAccountUpload("u1", offer.upload_ref, [s3AccountStore]);
	assert.equal(calls.at(-1)?.method, "HEAD");
	assert.equal(confirmed?.store, "s3");
	assert.equal(confirmed?.ledger.counted, true);
	assert.equal(await confirmAccountUpload("u2", offer.upload_ref, [s3AccountStore]), null, "only its own account confirms");

	answer = () => new Response(null, { status: 404 });
	assert.equal(await confirmAccountUpload("u1", offer.upload_ref, [s3AccountStore]), null, "not there: nothing recorded");
});

test("the reconcile deletes through the store, and only in this install's bucket", async () => {
	answer = () => new Response(null, { status: 204 });
	const row = { userId: "u1", url: "https://app.example.com/a.mp4", kind: null, createdAt: "2026-12-01T00:00:00Z" };
	await s3AccountStore.deleteObject?.({ bucket: "install-media", key: "accounts/u1/a.mp4", region: "eu-west-2" }, row);
	assert.equal(calls.at(-1)?.method, "DELETE");
	assert.equal(new URL(calls.at(-1)?.url ?? "").pathname, "/accounts/u1/a.mp4");
	await assert.rejects(s3AccountStore.deleteObject?.({ bucket: "someone-else", key: "x" }, row) ?? Promise.resolve());
});

test("S3 failing falls back to Supabase, as HighLevel failing does", async () => {
	answer = () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
	const sb = {
		id: "supabase",
		label: "Account storage",
		async place() {
			return { place: { store: "supabase", data: {} } };
		},
		async upload() {
			return { url: "https://sb.test/x", storageType: "supabase", meta: {}, ledger: { provider: "supabase" as const } };
		},
	};
	const out = await storeAccountFile(request, file, { stores: [s3AccountStore, sb], preference: null });
	assert.equal(out.store, "supabase");
	assert.equal(out.fallbackReason, "upload_failed");
	assert.match(out.fallbackDetail ?? "", /may not write to install-media/);
	// The person is told which store failed, not "HighLevel".
	assert.equal(out.fallbackFrom, "S3");
	assert.equal(out.label, "Account storage");
	assert.equal(
		describeFallback("upload_failed", { from: out.fallbackFrom, to: out.label }),
		"S3 upload failed — saved to Account storage instead.",
	);
	assert.equal(
		describeFallback("upload_failed", { from: "HighLevel", to: "Account storage" }),
		describeFallback("upload_failed"),
		"HighLevel's wording is unchanged",
	);
});

const listXml = (prefix: string) =>
	`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
	`<CommonPrefixes><Prefix>${prefix}clips/</Prefix></CommonPrefixes>` +
	`<Contents><Key>${prefix}</Key><Size>0</Size></Contents>` +
	`<Contents><Key>${prefix}a.mp4</Key><Size>42</Size><LastModified>2026-12-04T00:00:00Z</LastModified></Contents>` +
	`</ListBucketResult>`;

test("My Files on S3: the person's folder, listed by prefix", async () => {
	const myFiles = s3AccountStore.myFiles;
	assert.ok(myFiles);
	answer = (url) => new Response(listXml(new URL(url).searchParams.get("prefix") ?? ""), { status: 200 });
	const out = await myFiles.list("u1", { folderId: "" });
	const prefix = new URL(calls.at(-1)?.url ?? "").searchParams.get("prefix");
	assert.equal(prefix, "accounts/u1/my-files/");
	assert.deepEqual(
		out.items.map((i) => [i.type, i.id, i.name]),
		[
			["folder", "clips", "clips"],
			["file", "accounts/u1/my-files/a.mp4", "a.mp4"],
		],
	);
	const file = out.items.find((i) => i.type === "file");
	assert.equal(file?.contentType, "video/mp4");
	assert.equal(file?.size, 42);
	assert.match(file?.url ?? "", /\/api\/storage\/account\//);

	await myFiles.list("u1", { folderId: "clips" });
	assert.equal(new URL(calls.at(-1)?.url ?? "").searchParams.get("prefix"), "accounts/u1/my-files/clips/");
	const refused = await myFiles.list("u1", { folderId: "../u2/my-files" });
	assert.equal(refused.allowed, false, "a folder id cannot leave the person's folder");
});

test("My Files on S3: an upload lands in the folder asked for; the same object keeps one address", async () => {
	const req = { ...request, myFilesHome: true as const, folderId: "clips" };
	const out = await storeAccountFile(req, file, { stores: [s3AccountStore], preference: null });
	assert.equal(new URL(calls.find((c) => c.method === "PUT")?.url ?? "").pathname, "/accounts/u1/my-files/clips/render.mp4");
	answer = (url) => new Response(listXml(new URL(url).searchParams.get("prefix") ?? "").replace("a.mp4", "render.mp4"), { status: 200 });
	const listed = await s3AccountStore.myFiles?.list("u1", { folderId: "clips" });
	assert.equal(listed?.items.find((i) => i.type === "file")?.url, out.url, "listing and upload agree on the address");

	// A free-trial result stays out of My Files (never counted).
	calls.length = 0;
	answer = () => new Response(null, { status: 200 });
	await storeAccountFile({ ...req, pathPrefix: "trial-outputs/u1", uncounted: true }, file, { stores: [s3AccountStore], preference: null });
	assert.equal(new URL(calls.find((c) => c.method === "PUT")?.url ?? "").pathname, "/accounts/trial-outputs/u1/render.mp4");
});

test("My Files on S3: folders, and delete only inside the person's own folder", async () => {
	const myFiles = s3AccountStore.myFiles;
	assert.ok(myFiles);
	const made = await myFiles.createFolder("u1", { parentId: "clips", name: "best" });
	assert.equal(made.folderId, "clips/best");
	assert.equal(new URL(calls.at(-1)?.url ?? "").pathname, "/accounts/u1/my-files/clips/best/");
	await assert.rejects(myFiles.createFolder("u1", { parentId: "..", name: "x" }), /cannot be used/);
	await assert.rejects(myFiles.createFolder("u1", { parentId: "", name: "a/b" }), /name/);

	answer = () => new Response(null, { status: 204 });
	await myFiles.remove("u1", { id: "accounts/u1/my-files/clips/a.mp4", isFolder: false });
	assert.equal(calls.at(-1)?.method, "DELETE");
	assert.equal(new URL(calls.at(-1)?.url ?? "").pathname, "/accounts/u1/my-files/clips/a.mp4");
	const before = calls.length;
	await assert.rejects(myFiles.remove("u1", { id: "accounts/u2/my-files/a.mp4", isFolder: false }), /not in your files/);
	await assert.rejects(myFiles.remove("u1", { id: "accounts/u1/proj/render.mp4", isFolder: false }), /not in your files/);
	await assert.rejects(myFiles.remove("u1", { id: "accounts/u1/my-files/../../u2/my-files/a.mp4", isFolder: false }), /not in your files/);
	await assert.rejects(myFiles.remove("u1", { id: "", isFolder: true }), /can't be deleted/);
	assert.equal(calls.length, before, "nothing was asked of S3 for a refused delete");

	// A folder with something in it stays.
	answer = (url, method) =>
		method === "GET" ? new Response(listXml(new URL(url).searchParams.get("prefix") ?? ""), { status: 200 }) : new Response(null, { status: 204 });
	await assert.rejects(myFiles.remove("u1", { id: "clips", isFolder: true }), /still has files/);
});

test("My Files on S3: a move refuses another person's file and an occupied name before copying", async () => {
	const myFiles = s3AccountStore.myFiles;
	assert.ok(myFiles);
	await assert.rejects(myFiles.move("u1", { id: "accounts/u2/my-files/a.mp4", name: "a.mp4", toFolderId: "" }), /not in your files/);
	answer = () => new Response(null, { status: 200 }); // HEAD finds a file at the destination
	await assert.rejects(myFiles.move("u1", { id: "accounts/u1/my-files/a.mp4", name: "a.mp4", toFolderId: "clips" }), /already in the destination/);
	assert.ok(!calls.some((c) => c.method === "PUT"), "nothing copied");
});

test("the S3 writer's copy names its source in a signed header, in the same bucket only", async () => {
	const { s3Writer } = await import("../integrations/s3/writer");
	const seen: Array<Headers> = [];
	globalThis.fetch = (async (_i: string | URL | Request, init?: RequestInit) => {
		seen.push(new Headers(init?.headers));
		return new Response("<CopyObjectResult/>", { status: 200 });
	}) as typeof fetch;
	const creds = { s3: { accessKeyId: "AKIATESTTESTTEST", secretAccessKey: "secret" } };
	const out = await s3Writer.copy?.(creds, { bucket: "bkt", region: "eu-west-2", key: "x/a b.mp4" }, { bucket: "bkt", key: "y/a b.mp4" });
	assert.equal(out?.key, "y/a b.mp4");
	assert.equal(seen[0].get("x-amz-copy-source"), "/bkt/x/a%20b.mp4");
	assert.match(seen[0].get("authorization") ?? "", /x-amz-copy-source/);
	globalThis.fetch = (async () => new Response("<Error><Code>InternalError</Code></Error>", { status: 200 })) as typeof fetch;
	await assert.rejects(s3Writer.copy?.(creds, { bucket: "bkt", key: "x" }, { bucket: "bkt", key: "y" }) ?? Promise.resolve(), /InternalError/);
	await assert.rejects(s3Writer.copy?.(creds, { bucket: "bkt", key: "x" }, { bucket: "cbkt", key: "y" }) ?? Promise.resolve(), /stays in its bucket/);
});
