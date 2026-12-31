/**
 * Output destinations (lib/storage/output-destination.ts, integrations/s3/writer.ts):
 * a destination is saved only after
 * the connection proved it can write there, an export gets an upload address
 * that carries no key, the provider file is the output unless "keep a copy",
 * a confirm is believed only for the person it was offered to and an object
 * that is really there, a failed write says so, and an output's address makes
 * a fresh signed read each time. Supabase and AWS are faked.
 *
 * Run: npx tsx test/storage-output-destination.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { onSite } from "./helpers/site-setup";

process.env.GHL_SHARED_SECRET = "test-secret";
process.env.PUBLIC_APP_URL = "https://app.test";
delete process.env.STORAGE_PROVIDERS;

type Row = Record<string, unknown>;

function fakeSupabase() {
	const tables: Record<string, Row[]> = {
		storage_connections: [],
		users: [
			{ id: "user-1", output_destination: null },
			{ id: "user-2", output_destination: null },
		],
	};
	function query(table: string) {
		const filters: Array<(r: Row) => boolean> = [];
		let op: { kind: "upsert" | "update"; row: Row } | null = null;
		const run = (): Row[] => {
			if (op?.kind === "upsert") {
				const row = { id: `c0000000-0000-4000-8000-${String(tables[table].length + 1).padStart(12, "0")}`, created_at: "2026-12-01T00:00:00Z", ...op.row };
				tables[table].push(row);
				return [row];
			}
			const hit = tables[table].filter((r) => filters.every((f) => f(r)));
			if (op?.kind === "update") for (const r of hit) Object.assign(r, op.row);
			return hit;
		};
		const q = {
			select: () => q,
			order: () => q,
			limit: () => q,
			eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
			upsert: (row: Row) => ((op = { kind: "upsert", row }), q),
			update: (row: Row) => ((op = { kind: "update", row }), q),
			single: async () => ({ data: run()[0] ?? null, error: null }),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
			then: (ok: (v: { data: Row[]; error: null }) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
		};
		return q;
	}
	return { tables, from: query };
}

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
const realFetch = globalThis.fetch;
function withFetch(route: (call: Call) => Response | undefined): Call[] {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const call: Call = {
			url: String(input),
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: init?.body,
		};
		calls.push(call);
		const res = route(call);
		if (!res) throw new Error(`unexpected request ${call.method} ${call.url}`);
		return res;
	}) as typeof fetch;
	return calls;
}
test.afterEach(() => {
	globalThis.fetch = realFetch;
});

const WHO = "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::111122223333:user/media-writer</Arn><Account>111122223333</Account></GetCallerIdentityResult></GetCallerIdentityResponse>";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const sts = (c: Call) => (c.url.startsWith("https://sts.amazonaws.com/") ? new Response(WHO) : undefined);

// biome-ignore lint/suspicious/noExplicitAny: fake client
async function connected(db: any, userId = "user-1"): Promise<string> {
	const { createStorageConnection } = await import("../lib/storage/connections");
	withFetch(sts);
	const made = await createStorageConnection(db, userId, "s3", { method: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: SECRET });
	return made.id;
}

test("a location is a bucket and a clean folder path", async () => {
	const { s3Writer } = await import("../integrations/s3");
	assert.deepEqual(s3Writer.parseLocation({ bucket: " s3://My-Media/ignored ", prefix: "/renders//2026/" }), {
		location: { bucket: "my-media", prefix: "renders/2026/", region: null },
		label: "s3://my-media/renders/2026/",
	});
	assert.equal(s3Writer.parseLocation({ bucket: "my-media" }).location.prefix, "");
	for (const bad of [{ bucket: "" }, { bucket: "a" }, { bucket: "192.168.0.1" }, { bucket: "my..media" }, { bucket: "ok-bucket", prefix: "a/../b" }]) {
		assert.throws(() => s3Writer.parseLocation(bad), (e: Error & { code?: string }) => e.code === "invalid", JSON.stringify(bad));
	}
});

test("a file name is readable, dated and unique", async () => {
	const { outputFileName } = await import("../lib/storage/output-destination");
	const now = new Date("2026-12-01T15:30:00Z");
	assert.equal(outputFileName({ title: "Summer Sale: v2!", id: "1a2b3c4d-0000-0000-0000-000000000000", ext: "mp4", now }), "summer-sale-v2-20261201-153000-1a2b3c4d.mp4");
	assert.equal(outputFileName({ title: "../../etc", id: "ffffffff-1", ext: "mp4", now }), "etc-20261201-153000-ffffffff.mp4");
	assert.equal(outputFileName({ title: "日本", id: "abcdef12", ext: "webm", now }), "render-20261201-153000-abcdef12.webm");
});

test("a destination is saved only for the person's own connection, after a test write in the bucket's region", async () => {
	const { saveOutputDestination, loadOutputDestination, clearOutputDestination } = await import("../lib/storage/output-destination");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const id = await connected(supabase);

	// Someone else's connection id is refused before anything is asked of AWS.
	const none = withFetch(() => undefined);
	await assert.rejects(saveOutputDestination(supabase, "user-2", { connectionId: id, bucket: "my-media" }), (e: Error & { code?: string }) => e.code === "invalid");
	assert.equal(none.length, 0);

	// The first guess at the region is wrong; S3 names the right one and the write is sent again there.
	const calls = withFetch((c) => {
		if (c.url.startsWith("https://my-media.s3.us-east-1.amazonaws.com/")) return new Response("", { status: 301, headers: { "x-amz-bucket-region": "eu-west-1" } });
		if (c.url === "https://my-media.s3.eu-west-1.amazonaws.com/renders/.action-editor-write-check") return new Response(null, { status: c.method === "DELETE" ? 204 : 200 });
		return undefined;
	});
	const saved = await saveOutputDestination(supabase, "user-1", { connectionId: id, bucket: "my-media", prefix: "renders", keepCopy: false });
	assert.deepEqual(saved, {
		v: 1,
		provider: "s3",
		connectionId: id,
		location: { bucket: "my-media", prefix: "renders/", region: "eu-west-1" },
		label: "s3://my-media/renders/",
		keepCopy: false,
	});
	assert.deepEqual(calls.map((c) => c.method), ["PUT", "PUT", "DELETE"]);
	assert.match(calls[1].headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/eu-west-1\/s3\/aws4_request/);
	assert.equal(calls[1].headers["x-amz-content-sha256"], "UNSIGNED-PAYLOAD");
	assert.deepEqual(await loadOutputDestination(supabase, "user-1"), saved);
	assert.equal(await loadOutputDestination(supabase, "user-2"), null);

	// A key that may not write is said in words, and the saved destination is left alone.
	withFetch(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
	await assert.rejects(
		saveOutputDestination(supabase, "user-1", { connectionId: id, bucket: "other-bucket" }),
		(e: Error & { code?: string }) => e.code === "invalid" && /may not write to other-bucket \(AccessDenied\)/.test(e.message),
	);
	assert.equal((await loadOutputDestination(supabase, "user-1"))?.label, "s3://my-media/renders/");

	await clearOutputDestination(supabase, "user-1");
	assert.equal(await loadOutputDestination(supabase, "user-1"), null);
});

test("an export gets an upload address with no key in it, and a confirm is believed only for its owner and a real object", async () => {
	const { destinationUploadFor, confirmDestinationUpload, readOutputFile } = await import("../lib/storage/output-destination");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const id = await connected(supabase);
	db.tables.users[0].output_destination = {
		v: 1, provider: "s3", connectionId: id, label: "s3://my-media/renders/", keepCopy: false,
		location: { bucket: "my-media", prefix: "renders/", region: "eu-west-1" },
	};

	withFetch(() => undefined);
	const file = { title: "Launch", id: "1a2b3c4d-9999", ext: "mp4", contentType: "video/mp4" };
	const offer = await destinationUploadFor(supabase, "user-1", file);
	assert.equal(offer.copy, null);
	const up = offer.primary;
	assert.ok(up);
	const url = new URL(up.upload_url);
	assert.equal(url.host, "my-media.s3.eu-west-1.amazonaws.com");
	assert.match(url.pathname, /^\/renders\/launch-\d{8}-\d{6}-1a2b3c4d\.mp4$/);
	assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
	assert.match(url.searchParams.get("X-Amz-Signature") ?? "", /^[0-9a-f]{64}$/);
	assert.ok(!up.upload_url.includes(SECRET) && !up.output_token.includes(SECRET));
	assert.deepEqual(up.upload_headers, { "Content-Type": "video/mp4" });
	assert.equal(up.label, "s3://my-media/renders/");

	// Nobody set a destination for user-2.
	assert.deepEqual(await destinationUploadFor(supabase, "user-2", file), { primary: null, copy: null, problem: null });

	// Confirm: a HEAD with the owner's keys. Another person's session, a forged token and a missing object are all refused.
	const heads = withFetch((c) => (c.method === "HEAD" ? new Response(null, { status: 200, headers: { "content-length": "1234" } }) : undefined));
	assert.equal(await confirmDestinationUpload(supabase, "user-2", up.output_token), null);
	assert.equal(await confirmDestinationUpload(supabase, "user-1", `${up.output_token}x`), null);
	assert.equal(heads.length, 0);
	const ok = await confirmDestinationUpload(supabase, "user-1", up.output_token);
	assert.equal(ok?.provider, "s3");
	assert.equal(ok?.size, 1234);
	assert.equal(ok?.fileUrl, `https://app.test/api/storage/output/${up.output_token}`);
	assert.equal(ok?.meta.bucket, "my-media");
	assert.equal(ok?.meta.connection_id, id);
	assert.ok(!JSON.stringify(ok?.meta).includes(SECRET));
	withFetch(() => new Response(null, { status: 404 }));
	assert.equal(await confirmDestinationUpload(supabase, "user-1", up.output_token), null);

	// The output's address: a fresh signed GET each time, gone with the connection.
	withFetch(() => undefined);
	const read = await readOutputFile(supabase, up.output_token);
	assert.match(read?.url ?? "", /^https:\/\/my-media\.s3\.eu-west-1\.amazonaws\.com\/renders\/launch-.*X-Amz-Expires=3600.*X-Amz-Signature=/);
	assert.equal(await readOutputFile(supabase, "not-a-token"), null);
	db.tables.storage_connections.length = 0;
	assert.equal(await readOutputFile(supabase, up.output_token), null);
	assert.deepEqual((await destinationUploadFor(supabase, "user-1", file)).primary, null);
	assert.match((await destinationUploadFor(supabase, "user-1", file)).problem ?? "", /removed or needs connecting again/);
});

test("the server reads a file in a person's own folder from their storage, never through this site's own address", async () => {
	const { destinationUploadFor, outputFileUrl } = await import("../lib/storage/output-destination");
	const { readStoredOrPublicUrlBytes, UrlReadError } = await import("../lib/util/url-bytes");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const id = await connected(supabase);
	db.tables.users[0].output_destination = {
		v: 1, provider: "s3", connectionId: id, label: "s3://my-media/renders/", keepCopy: false,
		location: { bucket: "my-media", prefix: "renders/", region: "eu-west-1" },
	};
	const offer = await destinationUploadFor(supabase, "user-1", { title: "Room", id: "1a2b3c4d-9999", ext: "glb", contentType: "model/gltf-binary" });
	const url = outputFileUrl(offer.primary?.output_token ?? "");
	const before = { url: process.env.PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
	process.env.PUBLIC_SUPABASE_URL = "https://db.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
	try {
		let file = () => new Response("glTF-room");
		const calls = withFetch((c) => {
			if (c.url.startsWith("https://db.test/rest/v1/storage_connections")) return Response.json(db.tables.storage_connections);
			return c.url.startsWith("https://my-media.s3.eu-west-1.amazonaws.com/renders/room-") ? file() : undefined;
		});
		assert.equal(new TextDecoder().decode((await readStoredOrPublicUrlBytes(url)).bytes), "glTF-room");
		assert.ok(calls.every((c) => !c.url.startsWith("https://app.test")), "this site was not asked");

		// The storage cannot send the server on to a private address.
		file = () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret" } });
		await assert.rejects(readStoredOrPublicUrlBytes(url), (e) => e instanceof UrlReadError && e.reason === "refused");

		// Gone with the connection, as the address itself answers.
		db.tables.storage_connections.length = 0;
		await assert.rejects(readStoredOrPublicUrlBytes(url), (e) => e instanceof UrlReadError && e.status === 404);

		// Another install's file address is asked for like any address.
		const asked: string[] = [];
		const lookup = async (host: string) => (asked.push(host), [{ address: "10.0.0.1", family: 4 }]);
		await assert.rejects(readStoredOrPublicUrlBytes("https://other-install.test/api/storage/output/abc.def", { net: { lookup } }));
		assert.deepEqual(asked, ["other-install.test"]);
	} finally {
		if (before.url === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = before.url;
		if (before.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
		else process.env.SUPABASE_SERVICE_ROLE_KEY = before.key;
	}
});

test("keep a copy offers the address as a second upload, and server-held bytes are written or the failure is said", async () => {
	const { destinationUploadFor, uploadToDestination } = await import("../lib/storage/output-destination");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const id = await connected(supabase);
	db.tables.users[0].output_destination = {
		v: 1, provider: "s3", connectionId: id, label: "s3://my.media/", keepCopy: true,
		location: { bucket: "my.media", prefix: "", region: "us-west-2" },
	};
	withFetch(() => undefined);
	const offer = await destinationUploadFor(supabase, "user-1", { id: "aaaaaaaa", ext: "mp4", contentType: "video/mp4" });
	assert.equal(offer.primary, null);
	// A dotted bucket is addressed by path, since its name breaks the TLS wildcard.
	assert.match(offer.copy?.upload_url ?? "", /^https:\/\/s3\.us-west-2\.amazonaws\.com\/my\.media\/render-/);

	const bytes = new TextEncoder().encode("video").buffer as ArrayBuffer;
	const puts = withFetch((c) => (c.method === "PUT" ? new Response(null, { status: 200 }) : undefined));
	const sent = await uploadToDestination(supabase, "user-1", { id: "bbbbbbbb", ext: "mp4", contentType: "video/mp4", bytes });
	assert.equal(sent.keepCopy, true);
	assert.equal(sent.output?.size, 5);
	assert.equal(puts[0].headers["content-type"], "video/mp4");
	assert.equal(puts[0].body, bytes);

	withFetch(() => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }));
	const failed = await uploadToDestination(supabase, "user-1", { id: "cccccccc", ext: "mp4", contentType: "video/mp4", bytes });
	assert.equal(failed.output, null);
	assert.equal(failed.label, "s3://my.media/");
	assert.match(failed.problem ?? "", /may not write to my\.media/);
});

test("a saved file is the site's own on each of the site's domains, and an upload address is made for the page that asks", async () => {
	const { outputFileOwner, outputToken, uploadPageOrigin } = await import("../lib/storage/output-destination");
	const { isOwnFolderFileUrl } = await import("../lib/storage/models");
	const { withAskedOrigin } = await import("../lib/site/app-origin");
	const file = `/api/storage/output/${outputToken("user-1", "c1", "s3", { bucket: "my-media", key: "a.mp4" })}`;
	await onSite({ env: { PUBLIC_APP_URL: "https://video.example.com" }, settings: { forwardHosts: ["old.example.com"] } }, () => {
		// Written down on another of its domains, or while the site was reached by http.
		for (const site of ["https://video.example.com", "http://video.example.com", "https://www.video.example.com", "https://old.example.com"]) {
			assert.equal(outputFileOwner(site + file), "user-1", site);
			assert.equal(isOwnFolderFileUrl(site + file), true, site);
		}
		for (const elsewhere of ["https://evil.example", "https://video.example.com:8443", "https://video.example.com.evil.example"]) {
			assert.equal(outputFileOwner(elsewhere + file), null, elsewhere);
			assert.equal(isOwnFolderFileUrl(elsewhere + file), false, elsewhere);
		}
		// Google Drive answers the upload of that page alone, so a second domain's page is named, not the first one.
		assert.equal(withAskedOrigin("https://old.example.com", uploadPageOrigin), "https://old.example.com");
		assert.equal(uploadPageOrigin(), "https://video.example.com");
	});
});
