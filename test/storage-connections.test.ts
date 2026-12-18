/**
 * Storage connections (lib/storage/connections.ts
 * stage 2): what a person connects is stored encrypted and never listed back,
 * S3 keys and roles are checked with AWS before they are kept, a Dropbox token
 * is renewed and a refused one marked for reconnecting, and a pasted link to a
 * bucket the public cannot read is opened with the person's connection.
 * Supabase, AWS and Dropbox are faked; nothing leaves the machine.
 *
 * Run: npx tsx test/storage-connections.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET = "test-secret";
process.env.PUBLIC_APP_URL = "https://app.test";
delete process.env.STORAGE_PROVIDERS;

type Row = Record<string, unknown>;

/** Just the query shapes lib/storage/connections.ts and openShareLink use. */
function fakeSupabase() {
	const tables: Record<string, Row[]> = { storage_connections: [], share_links: [], library_items: [] };
	function query(table: string) {
		const filters: Array<(r: Row) => boolean> = [];
		let op: { kind: "upsert" | "update" | "delete"; row?: Row } | null = null;
		const run = (): Row[] => {
			if (op?.kind === "upsert") {
				const r = op.row as Row;
				const at = tables[table].findIndex(
					(x) => x.user_id === r.user_id && x.provider === r.provider && x.account_id === r.account_id,
				);
				if (at >= 0) {
					Object.assign(tables[table][at], r);
					return [tables[table][at]];
				}
				const row = { id: `conn-${tables[table].length + 1}`, created_at: "2026-12-01T00:00:00Z", ...r };
				tables[table].push(row);
				return [row];
			}
			const hit = tables[table].filter((r) => filters.every((f) => f(r)));
			if (op?.kind === "delete") tables[table] = tables[table].filter((r) => !hit.includes(r));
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
			delete: () => ((op = { kind: "delete" }), q),
			single: async () => ({ data: run()[0] ?? null, error: null }),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
			then: (ok: (v: { data: Row[]; error: null }) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
		};
		return q;
	}
	return { tables, from: query };
}

type Call = { url: string; init?: RequestInit };
const realFetch = globalThis.fetch;
/** Replace fetch for one test; anything the route does not answer fails the test. */
function withFetch(route: (url: string, init?: RequestInit) => Response | undefined): Call[] {
	const calls: Call[] = [];
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		calls.push({ url, init });
		const res = route(url, init);
		if (!res) throw new Error(`unexpected request ${url}`);
		return res;
	}) as typeof fetch;
	return calls;
}
test.afterEach(() => {
	globalThis.fetch = realFetch;
});

const WHO = "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::111122223333:user/media-reader</Arn><Account>111122223333</Account></GetCallerIdentityResult></GetCallerIdentityResponse>";
const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

test("S3 keys are checked with AWS, stored encrypted, and never listed back", async () => {
	const { createStorageConnection, listStorageConnections, decryptStoredCredentials, removeStorageConnection } = await import(
		"../lib/storage/connections"
	);
	const db = fakeSupabase();
	const calls = withFetch((url) => (url.startsWith("https://sts.amazonaws.com/?Action=GetCallerIdentity") ? new Response(WHO) : undefined));
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const made = await createStorageConnection(supabase, "user-1", "s3", {
		method: "keys",
		accessKeyId: "AKIAIOSFODNN7EXAMPLE",
		secretAccessKey: SECRET,
	});
	assert.equal(made.displayName, "user/media-reader (111122223333)");
	assert.equal(made.method, "keys");
	assert.match(new Headers(calls[0].init?.headers).get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/sts\//);

	const row = db.tables.storage_connections[0];
	assert.ok(!JSON.stringify(row).includes(SECRET), "the secret is not stored in the clear");
	assert.match(row.credentials_ciphertext as string, /^v2\./, "sealed and bound to the row (lib/credentials/seal.ts)");
	assert.deepEqual(decryptStoredCredentials(row.credentials_ciphertext as string, `user-1:s3:${row.account_id}`), {
		v: 1,
		kind: "keys",
		accessKeyId: "AKIAIOSFODNN7EXAMPLE",
		secretAccessKey: SECRET,
	});
	const listed = await listStorageConnections(supabase, "user-1");
	assert.equal(listed.length, 1);
	assert.ok(!JSON.stringify(listed).includes("ciphertext") && !JSON.stringify(listed).includes(SECRET));

	// Connecting the same key again replaces the row; another person cannot remove it.
	await createStorageConnection(supabase, "user-1", "s3", { method: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: SECRET });
	assert.equal(db.tables.storage_connections.length, 1);
	assert.equal(await removeStorageConnection(supabase, "user-2", made.id), false);
	assert.equal(await removeStorageConnection(supabase, "user-1", made.id), true);
	assert.equal(db.tables.storage_connections.length, 0);
});

test("keys AWS refuses, temporary keys and a malformed role are turned away before anything is stored", async () => {
	const { createStorageConnection } = await import("../lib/storage/connections");
	const { StorageConnectError } = await import("../lib/storage/providers/connect");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const invalid = (e: unknown) => e instanceof StorageConnectError && e.code === "invalid";
	withFetch(() => new Response("<ErrorResponse><Error><Code>InvalidClientTokenId</Code></Error></ErrorResponse>", { status: 403 }));
	await assert.rejects(createStorageConnection(supabase, "u", "s3", { method: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "x" }), invalid);
	withFetch(() => undefined);
	await assert.rejects(createStorageConnection(supabase, "u", "s3", { method: "keys", accessKeyId: "ASIAIOSFODNN7EXAMPLE", secretAccessKey: "x" }), invalid);
	await assert.rejects(createStorageConnection(supabase, "u", "s3", { method: "role", roleArn: "arn:aws:s3:::bucket" }), invalid);
	await assert.rejects(createStorageConnection(supabase, "u", "dropbox", {}), invalid);
	assert.equal(db.tables.storage_connections.length, 0);
});

test("an S3 role is offered only with this install's AWS identity, assumed with the person's external ID, and its session reused", async () => {
	const { s3Connect, s3ExternalId } = await import("../integrations/s3");
	const { createStorageConnection, storageConnectionCredentials, storageConnectOptions } = await import("../lib/storage/connections");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;

	let s3 = (await storageConnectOptions("user-1")).find((p) => p.id === "s3");
	assert.deepEqual(s3?.methods, [{ id: "keys", available: true }, { id: "role", available: false }]);

	process.env.S3_CONNECT_ACCESS_KEY_ID = "AKIAINSTALLEXAMPLE00";
	process.env.S3_CONNECT_SECRET_ACCESS_KEY = "install-secret";
	process.env.S3_CONNECT_ACCOUNT_ID = "999988887777";
	try {
		s3 = (await storageConnectOptions("user-1")).find((p) => p.id === "s3");
		const externalId = s3ExternalId("user-1");
		assert.deepEqual(s3?.methods[1], { id: "role", available: true, trust: { awsAccountId: "999988887777", externalId } });
		assert.match(externalId, /^ae-[0-9a-f]{32}$/);
		assert.notEqual(externalId, s3ExternalId("user-2"));
		assert.ok(!externalId.includes("user-1"));

		const expires = new Date(Date.now() + 3600_000).toISOString();
		const calls = withFetch((url) =>
			url.includes("Action=AssumeRole")
				? new Response(
						`<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIATEMP</AccessKeyId><SecretAccessKey>temp-secret</SecretAccessKey><SessionToken>temp-token</SessionToken><Expiration>${expires}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
					)
				: undefined,
		);
		const arn = "arn:aws:iam::111122223333:role/ActionEditorRead";
		const made = await createStorageConnection(supabase, "user-1", "s3", { method: "role", roleArn: arn });
		assert.equal(made.displayName, "ActionEditorRead (111122223333)");
		const asked = new URL(calls[0].url);
		assert.equal(asked.searchParams.get("RoleArn"), arn);
		assert.equal(asked.searchParams.get("ExternalId"), externalId);
		assert.match(new Headers(calls[0].init?.headers).get("authorization") ?? "", /Credential=AKIAINSTALLEXAMPLE00\//);

		// The session from connecting is still good: reading asks AWS nothing more.
		const [got] = await storageConnectionCredentials(supabase, "user-1", "s3");
		assert.deepEqual(got.creds.s3, { accessKeyId: "ASIATEMP", secretAccessKey: "temp-secret", sessionToken: "temp-token" });
		assert.equal(calls.length, 1);

		// A refused role is the person's to fix: the connection is marked, and skipped from then on.
		withFetch(() => new Response("<ErrorResponse><Error><Code>AccessDenied</Code></Error></ErrorResponse>", { status: 403 }));
		await assert.rejects(s3Connect.credentials({ v: 1, kind: "role", roleArn: arn }, { userId: "user-1" }), /AWS refused that role/);
	} finally {
		delete process.env.S3_CONNECT_ACCESS_KEY_ID;
		delete process.env.S3_CONNECT_SECRET_ACCESS_KEY;
		delete process.env.S3_CONNECT_ACCOUNT_ID;
	}
});

test("Dropbox sign-in: offered only with an app, the code is swapped for tokens, a stale token renewed, a refused one marked", async () => {
	const { dropboxConnect } = await import("../integrations/dropbox");
	const { dropboxAuthorizeUrl, dropboxConnectionFromCode, dropboxRedirectUri } = await import("../integrations/dropbox/connect");
	const { saveStorageConnection, storageConnectionCredentials, listStorageConnections, decryptStoredCredentials } = await import(
		"../lib/storage/connections"
	);
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;

	assert.deepEqual(await dropboxConnect.methods({ userId: "u" }), [{ id: "oauth", available: false, startPath: "/api/dropbox/auth/start" }]);
	process.env.DROPBOX_APP_KEY = "appkey";
	process.env.DROPBOX_APP_SECRET = "appsecret";
	try {
		assert.equal((await dropboxConnect.methods({ userId: "u" }))[0].available, true);
		const redirectUri = dropboxRedirectUri("https://app.test/");
		assert.equal(redirectUri, "https://app.test/api/dropbox/callback");
		const auth = new URL(dropboxAuthorizeUrl({ appKey: "appkey", redirectUri, state: "signed.state" }));
		assert.equal(auth.origin + auth.pathname, "https://www.dropbox.com/oauth2/authorize");
		assert.equal(auth.searchParams.get("token_access_type"), "offline");
		assert.equal(auth.searchParams.get("scope"), "account_info.read files.metadata.read files.content.read files.content.write sharing.read");
		assert.equal(auth.searchParams.get("state"), "signed.state");

		const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
		let calls = withFetch((url, init) => {
			if (url === "https://api.dropboxapi.com/oauth2/token") {
				const body = new URLSearchParams(String(init?.body));
				assert.equal(body.get("code"), "the-code");
				assert.equal(body.get("redirect_uri"), redirectUri);
				assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${Buffer.from("appkey:appsecret").toString("base64")}`);
				return json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 14400, account_id: "dbid:AAA", scope: "sharing.read files.content.read" });
			}
			if (url.endsWith("/users/get_current_account")) return json({ email: "a@example.com", name: { display_name: "Ada" } });
			return undefined;
		});
		const connection = await dropboxConnectionFromCode("the-code", redirectUri);
		assert.equal(connection.accountId, "dbid:AAA");
		assert.equal(connection.displayName, "Ada (a@example.com)");
		const saved = await saveStorageConnection(supabase, "user-1", "dropbox", connection);
		assert.ok(!JSON.stringify(db.tables.storage_connections).includes("rt-1"));

		// Fresh token: no request. Stale: renewed, and the new one kept.
		calls = withFetch(() => undefined);
		assert.deepEqual((await storageConnectionCredentials(supabase, "user-1", "dropbox"))[0].creds, { dropbox: { token: "at-1" } });
		const row = db.tables.storage_connections[0];
		const { encryptStoredCredentials } = await import("../lib/storage/connections");
		row.credentials_ciphertext = encryptStoredCredentials({ v: 1, refreshToken: "rt-1", accessToken: "at-1", expiresAt: new Date(Date.now() - 1000).toISOString() });
		calls = withFetch((url, init) => {
			assert.equal(new URLSearchParams(String(init?.body)).get("refresh_token"), "rt-1");
			return url === "https://api.dropboxapi.com/oauth2/token" ? json({ access_token: "at-2", expires_in: 14400 }) : undefined;
		});
		assert.deepEqual((await storageConnectionCredentials(supabase, "user-1", "dropbox"))[0].creds, { dropbox: { token: "at-2" } });
		assert.equal(calls.length, 1);
		// The old unbound v1 value was renewed and sealed again, bound to the row.
		assert.match(row.credentials_ciphertext as string, /^v2\./);
		assert.equal(
			(decryptStoredCredentials(row.credentials_ciphertext as string, "user-1:dropbox:dbid:AAA") as { accessToken: string }).accessToken,
			"at-2",
		);

		// The person removed the app in Dropbox: marked, said so, and not tried again for other links.
		row.credentials_ciphertext = encryptStoredCredentials({ v: 1, refreshToken: "rt-1", accessToken: "", expiresAt: new Date(0).toISOString() });
		calls = withFetch(() => json({ error: "invalid_grant" }, 400));
		assert.deepEqual(await storageConnectionCredentials(supabase, "user-1", "dropbox"), []);
		assert.equal((await listStorageConnections(supabase, "user-1"))[0].status, "needs_reconnect");
		assert.deepEqual(await storageConnectionCredentials(supabase, "user-1", "dropbox"), []);
		assert.equal(calls.length, 1, "a connection marked for reconnecting is not asked again");
		// …unless a saved link names it, and connecting again clears the mark.
		await storageConnectionCredentials(supabase, "user-1", "dropbox", { preferId: saved.id });
		assert.equal(calls.length, 2);
		await saveStorageConnection(supabase, "user-1", "dropbox", connection);
		assert.equal((await listStorageConnections(supabase, "user-1"))[0].status, "ok");
	} finally {
		delete process.env.DROPBOX_APP_KEY;
		delete process.env.DROPBOX_APP_SECRET;
	}
});

test("a Dropbox link with no connection says whether to connect or that this site cannot", async () => {
	const { openShareLink } = await import("../lib/share/links");
	const { ShareLinkError } = await import("../lib/storage/providers");
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = fakeSupabase() as any;
	withFetch(() => undefined);
	const url = "https://www.dropbox.com/scl/fo/abc/def?rlkey=x";
	await assert.rejects(openShareLink(supabase, "user-1", url), (e: unknown) => e instanceof ShareLinkError && e.code === "not_configured");
	process.env.DROPBOX_APP_KEY = "appkey";
	process.env.DROPBOX_APP_SECRET = "appsecret";
	try {
		await assert.rejects(
			openShareLink(supabase, "user-1", url),
			(e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection" && /Connect Dropbox in Settings/.test(e.message),
		);
	} finally {
		delete process.env.DROPBOX_APP_KEY;
		delete process.env.DROPBOX_APP_SECRET;
	}
});

test("a bucket the public cannot read is opened with the person's S3 connection, and a public one without it", async () => {
	const { openShareLink } = await import("../lib/share/links");
	const { createStorageConnection } = await import("../lib/storage/connections");
	const { ShareLinkError } = await import("../lib/storage/providers");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const listing = "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a.mp4</Key><Size>5</Size></Contents></ListBucketResult>";
	const s3 = (url: string, init?: RequestInit): Response | undefined => {
		const signed = new Headers(init?.headers).has("authorization");
		if (url.startsWith("https://sts.amazonaws.com/")) return new Response(WHO);
		if (url.startsWith("https://locked-media.s3.amazonaws.com/")) {
			return signed ? new Response(listing) : new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
		}
		if (url.startsWith("https://open-media.s3.amazonaws.com/")) {
			assert.equal(signed, false, "a public bucket is read unsigned even when the person has a connection");
			return new Response(listing);
		}
		return undefined;
	};

	withFetch(s3);
	await assert.rejects(
		openShareLink(supabase, "user-1", "s3://locked-media/"),
		(e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection" && /not open to the public/.test(e.message),
	);

	const made = await createStorageConnection(supabase, "user-1", "s3", { method: "keys", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: SECRET });
	const opened = await openShareLink(supabase, "user-1", "s3://locked-media/");
	assert.equal(opened.access.reader, "user");
	assert.equal(opened.access.connectionId, made.id);
	assert.match((await opened.reader.read({ id: "a.mp4", name: "a.mp4" })).url, /X-Amz-Signature=[0-9a-f]{64}$/);

	const open = await openShareLink(supabase, "user-1", "s3://open-media/");
	assert.equal(open.access.reader, "app");
	assert.equal(open.access.connectionId, null);
	// Another person's connection is never used.
	await assert.rejects(openShareLink(supabase, "user-2", "s3://locked-media/"), (e: unknown) => e instanceof ShareLinkError && e.code === "needs_connection");
});

test("the page a sign-in returns to is always on this site", async () => {
	const { safeReturnPath } = await import("../lib/storage/connections");
	assert.equal(safeReturnPath("/app/settings?tab=storage"), "/app/settings?tab=storage");
	for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)", "", null]) {
		assert.equal(safeReturnPath(bad), "/app/settings");
	}
});

test("removing a Google Drive connection revokes it at Google only when no one else uses that Google account", async () => {
	const { saveStorageConnection, removeStorageConnection } = await import("../lib/storage/connections");
	const db = fakeSupabase();
	// biome-ignore lint/suspicious/noExplicitAny: fake client
	const supabase = db as any;
	const stored = (n: number) => ({ v: 1, refreshToken: `refresh-${n}`, accessToken: `access-${n}`, expiresAt: "2026-12-01T00:00:00Z" });
	const conn = (n: number) => ({ accountId: "google-sub-1", displayName: "a@example.com", method: "oauth" as const, stored: stored(n), scopes: [] });
	const mine = await saveStorageConnection(supabase, "user-1", "google_drive", conn(1));
	const teammate = await saveStorageConnection(supabase, "user-2", "google_drive", conn(2));

	const calls = withFetch((url) => (url === "https://oauth2.googleapis.com/revoke" ? new Response("{}") : undefined));
	assert.equal(await removeStorageConnection(supabase, "user-1", mine.id), true);
	assert.equal(calls.length, 0, "a teammate still uses that Google account: no revoke");

	assert.equal(await removeStorageConnection(supabase, "user-2", teammate.id), true);
	assert.equal(calls.length, 1, "the last connection to that account is revoked at Google");
	assert.equal(String(calls[0].init?.body), "token=refresh-2");
	assert.equal(db.tables.storage_connections.length, 0);
});
