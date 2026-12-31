/**
 * A person's own key for a third-party AI account (lib/credentials/provider-credentials.ts):
 * it is stored encrypted and bound to the account it
 * was typed into, never listed back, checked with the vendor before it is kept, hidden once the
 * vendor refuses it, and one account's key is nothing to another account.
 * Supabase and the vendor are faked; nothing leaves the machine.
 *
 * Run: npx tsx test/provider-credentials.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import type { SupabaseClient } from "@supabase/supabase-js";
import { exportableRow, isSecretColumn } from "../lib/account/export/sections";
import { open, seal } from "../lib/credentials/seal";
import { type ProviderAccount, ProviderError, type ProviderErrorCode, type ProviderSecrets } from "../lib/generators/types";
import {
	connectProvider,
	deleteProviderConnection,
	getProviderSecrets,
	listProviderConnections,
	markProviderNeedsReconnect,
	ProviderCredentialsUnavailable,
	parseProviderSecrets,
	providerErrorStatus,
	recordProviderVerified,
	saveProviderConnection,
} from "../lib/credentials/provider-credentials";

const TABLE = "user_provider_credentials";
const KEY_A = "hg-live-0123456789abcdefa91f";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

type Row = Record<string, unknown>;

function resetEnv() {
	process.env.CREDENTIALS_KEY = "test-credentials-key";
	delete process.env.CREDENTIALS_KEY_PREVIOUS;
	delete process.env.GHL_SHARED_SECRET;
}
test.beforeEach(resetEnv);

function noShares() {
	const answer = { data: null, error: null };
	const q = {
		select: () => q,
		update: () => q,
		eq: () => q,
		maybeSingle: async () => answer,
		// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
		then: (ok: (v: typeof answer) => unknown) => Promise.resolve(answer).then(ok),
	};
	return q as never;
}

/**
 * Just the query shapes lib/credentials/provider-credentials.ts sends. `select` returns only the columns
 * asked for, as PostgREST does, so a listing that never asks for the ciphertext never gets it.
 * `missing` answers every query as a database without the table would.
 */
function fakeSupabase(opts: { missing?: boolean } = {}) {
	const rows: Row[] = [];
	const selects: string[] = [];
	function from(table: string) {
		// Nobody shares a key here: test/key-shares.test.ts has that.
		if (table === "user_key_shares") return noShares();
		assert.equal(table, TABLE);
		const filters: Array<(r: Row) => boolean> = [];
		let op: { kind: "select" | "insert" | "upsert" | "update" | "delete"; row?: Row } = { kind: "select" };
		let columns: string | null = null;
		const pick = (r: Row): Row => {
			if (!columns || columns === "*") return { ...r };
			const out: Row = {};
			for (const c of columns.split(",").map((s) => s.trim())) out[c] = r[c] ?? null;
			return out;
		};
		const run = (): { data: Row[] | null; error: { code: string; message: string } | null } => {
			if (opts.missing) return { data: null, error: { code: "PGRST205", message: `Could not find the table 'public.${TABLE}' in the schema cache` } };
			if (op.kind === "insert") {
				rows.push({ created_at: "2026-12-01T00:00:00.000Z", is_default: false, ...(op.row as Row) });
				return { data: null, error: null };
			}
			if (op.kind === "upsert") {
				const r = op.row as Row;
				let hit = rows.find((x) => x.user_id === r.user_id && x.provider === r.provider && x.connection === r.connection);
				if (hit) Object.assign(hit, r);
				else {
					hit = { created_at: "2026-12-01T00:00:00.000Z", is_default: false, ...r };
					rows.push(hit);
				}
				return { data: [pick(hit)], error: null };
			}
			const hit = rows.filter((r) => filters.every((f) => f(r)));
			if (op.kind === "delete") for (const r of hit) rows.splice(rows.indexOf(r), 1);
			if (op.kind === "update") for (const r of hit) Object.assign(r, op.row);
			return { data: hit.map(pick), error: null };
		};
		const one = async () => {
			const { data, error } = run();
			return { data: data?.[0] ?? null, error };
		};
		const q = {
			select: (c?: string) => {
				columns = c ?? "*";
				selects.push(columns);
				return q;
			},
			order: () => q,
			eq: (c: string, v: unknown) => {
				filters.push((r) => r[c] === v);
				return q;
			},
			insert: (row: Row) => {
				op = { kind: "insert", row };
				return q;
			},
			upsert: (row: Row, o?: { onConflict?: string }) => {
				assert.equal(o?.onConflict, "user_id,provider,connection");
				op = { kind: "upsert", row };
				return q;
			},
			update: (row: Row) => {
				op = { kind: "update", row };
				return q;
			},
			delete: () => {
				op = { kind: "delete" };
				return q;
			},
			single: one,
			maybeSingle: one,
			// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
			then: (ok: (v: ReturnType<typeof run>) => unknown, no?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, no),
		};
		return q;
	}
	return { rows, selects, client: { from } as unknown as SupabaseClient };
}

const ACCOUNT: ProviderAccount = { accountId: "acct_1", label: "alice@example.test", balance: { amount: 42, unit: "credits" } };
const DESCRIPTOR = { credentialFields: [{ key: "apiKey", label: "API key", secret: true }] };
const TWO_FIELDS = {
	credentialFields: [
		{ key: "apiKey", label: "API key", secret: false },
		{ key: "apiSecret", label: "API secret", secret: true },
	],
};

/** An adapter that answers as told, and remembers what it was asked with. */
function fakeAdapter(answer: ProviderAccount | Error = ACCOUNT, id = "heygen") {
	const asked: ProviderSecrets[] = [];
	return {
		asked,
		adapter: {
			id,
			verify: async (secrets: ProviderSecrets) => {
				asked.push(secrets);
				if (answer instanceof Error) throw answer;
				return answer;
			},
		},
	};
}

test("a saved key is stored encrypted and reads back for its owner", async () => {
	const db = fakeSupabase();
	const info = await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	assert.deepEqual(info, {
		provider: "heygen",
		connection: "",
		isDefault: false,
		hint: "…a91f",
		account: ACCOUNT,
		status: "ok",
		lastError: null,
		lastVerifiedAt: info.lastVerifiedAt,
		createdAt: "2026-12-01T00:00:00.000Z",
		name: null,
		inUse: true,
	});
	assert.ok(info.lastVerifiedAt);
	assert.equal(db.rows.length, 1);
	const stored = String(db.rows[0].ciphertext);
	assert.match(stored, /^v2\./);
	assert.ok(!JSON.stringify(db.rows).includes(KEY_A), "the key is nowhere in the row as typed");
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	assert.equal(await getProviderSecrets(db.client, ALICE, "higgsfield"), null);
	assert.equal(await getProviderSecrets(db.client, BOB, "heygen"), null);
	assert.equal(await getProviderSecrets(db.client, "", "heygen"), null);
});

test("saving again replaces the account's key for that provider", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	await markProviderNeedsReconnect(db.client, ALICE, "heygen", "refused");
	const info = await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: "hg-live-second-key-0000beef" }, {});
	assert.equal(db.rows.length, 1);
	assert.equal(info.hint, "…beef");
	assert.equal(info.status, "ok");
	assert.equal(info.lastError, null);
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: "hg-live-second-key-0000beef" });
});

test("a row copied to another account does not decrypt there", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	db.rows.push({ ...db.rows[0], user_id: BOB });
	assert.equal(await getProviderSecrets(db.client, BOB, "heygen"), null);
	// Nor under another provider on the same account.
	db.rows.push({ ...db.rows[0], provider: "higgsfield" });
	assert.equal(await getProviderSecrets(db.client, ALICE, "higgsfield"), null);
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	// The copies are left as they are: not marked, not removed.
	assert.equal(db.rows.length, 3);
	assert.ok(db.rows.every((r) => r.status === "ok"));
});

test("the same key on two accounts is two independent rows, and deleting one leaves the other", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	await saveProviderConnection(db.client, BOB, "heygen", { apiKey: KEY_A }, ACCOUNT);
	assert.equal(db.rows.length, 2);
	assert.notEqual(db.rows[0].ciphertext, db.rows[1].ciphertext);
	// Nothing on a row links it to the other: the columns are the account, the provider and what a card shows.
	assert.deepEqual(Object.keys(db.rows[0]).sort(), [
		"account",
		"ciphertext",
		"connection",
		"created_at",
		"hint",
		"is_default",
		"last_error",
		"last_verified_at",
		"provider",
		"status",
		"updated_at",
		"user_id",
	]);
	await markProviderNeedsReconnect(db.client, ALICE, "heygen", "refused");
	assert.deepEqual(await getProviderSecrets(db.client, BOB, "heygen"), { apiKey: KEY_A });
	await deleteProviderConnection(db.client, ALICE, "heygen");
	assert.equal(db.rows.length, 1);
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	assert.deepEqual(await getProviderSecrets(db.client, BOB, "heygen"), { apiKey: KEY_A });
	assert.deepEqual(await listProviderConnections(db.client, ALICE), []);
	assert.equal((await listProviderConnections(db.client, BOB)).length, 1);
});

test("no listing ever contains the key or its ciphertext", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	await saveProviderConnection(db.client, ALICE, "higgsfield", { apiKey: "hf-key-id-000000001234", apiSecret: "hf-secret-zzzzzzzzzzzz9999" }, {});
	await saveProviderConnection(db.client, BOB, "heygen", { apiKey: "bob-key-00000000000000ffff" }, {});
	const list = await listProviderConnections(db.client, ALICE);
	assert.deepEqual(list.map((c) => c.provider), ["heygen", "higgsfield"]);
	assert.deepEqual(list.map((c) => c.hint), ["…a91f", "…1234"]);
	const text = JSON.stringify(list);
	for (const row of db.rows) assert.ok(!text.includes(String(row.ciphertext)));
	for (const secret of [KEY_A, "hf-key-id-000000001234", "hf-secret-zzzzzzzzzzzz9999", "9999", "ciphertext", "v2."]) assert.ok(!text.includes(secret), secret);
	for (const c of list) assert.deepEqual(Object.keys(c).sort(), ["account", "connection", "createdAt", "hint", "inUse", "isDefault", "lastError", "lastVerifiedAt", "name", "provider", "status"]);
	// The listing and the save's answer never ask the database for the column at all.
	const listing = db.selects.filter((s) => s !== "ciphertext, status");
	assert.ok(listing.length >= 4);
	for (const s of listing) assert.ok(!/ciphertext|\*/.test(s), s);
});

test("a short key gives no hint at all", async () => {
	const db = fakeSupabase();
	const info = await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: "short" }, {});
	assert.equal(info.hint, "…");
});

test("needs_reconnect hides the secrets and shows on the listing until the key is typed again", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	await markProviderNeedsReconnect(db.client, ALICE, "heygen", `HeyGen refused the key. ${"x".repeat(1000)}`);
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	const [info] = await listProviderConnections(db.client, ALICE);
	assert.equal(info.status, "needs_reconnect");
	assert.ok(info.lastError?.startsWith("HeyGen refused the key."));
	assert.ok((info.lastError ?? "").length <= 300);
	// A later balance read does not bring a refused key back.
	await recordProviderVerified(db.client, ALICE, "heygen", { label: "x" });
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	assert.equal((await listProviderConnections(db.client, ALICE))[0].status, "needs_reconnect");
	// Marking an account with no key is nothing.
	await markProviderNeedsReconnect(db.client, BOB, "heygen", "refused");
	assert.equal(db.rows.length, 1);
});

test("a verify keeps only what the contract names about the account", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	const before = db.rows[0].ciphertext;
	await recordProviderVerified(db.client, ALICE, "heygen", { label: "Alice", balance: { amount: 7, unit: "USD" }, api_key: KEY_A, raw: { token: "t" } } as ProviderAccount);
	assert.deepEqual(db.rows[0].account, { label: "Alice", balance: { amount: 7, unit: "USD" } });
	assert.equal(db.rows[0].ciphertext, before);
	assert.deepEqual((await listProviderConnections(db.client, ALICE))[0].account, { label: "Alice", balance: { amount: 7, unit: "USD" } });
});

test("rotation: a row the previous key sealed still opens, and is sealed again with the new key", async () => {
	const db = fakeSupabase();
	process.env.CREDENTIALS_KEY = "old-key";
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	const old = String(db.rows[0].ciphertext);
	process.env.CREDENTIALS_KEY = "new-key";
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null, "without the previous key the row does not open");
	assert.equal(db.rows[0].ciphertext, old);
	process.env.CREDENTIALS_KEY_PREVIOUS = "old-key";
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	const again = String(db.rows[0].ciphertext);
	assert.notEqual(again, old);
	delete process.env.CREDENTIALS_KEY_PREVIOUS;
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	assert.equal(db.rows[0].ciphertext, again, "a row already on the current key is not written again");
});

test("with no CREDENTIALS_KEY the GHL_SHARED_SECRET fallback keeps keys, and they survive the new variable", async () => {
	const db = fakeSupabase();
	delete process.env.CREDENTIALS_KEY;
	process.env.GHL_SHARED_SECRET = "shared-secret";
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	assert.match(String(db.rows[0].ciphertext), /^v2\.ghl\./);
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	process.env.CREDENTIALS_KEY = "new-key";
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
	assert.ok(!String(db.rows[0].ciphertext).startsWith("v2.ghl."));
	delete process.env.GHL_SHARED_SECRET;
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });
});

test("with no encryption secret a save throws the typed error and a read is 'not connected'", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	delete process.env.CREDENTIALS_KEY;
	await assert.rejects(saveProviderConnection(db.client, BOB, "heygen", { apiKey: KEY_A }, ACCOUNT), ProviderCredentialsUnavailable);
	assert.equal(db.rows.length, 1);
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	// The listing needs no secret: the card still shows, and the row is untouched.
	assert.equal((await listProviderConnections(db.client, ALICE)).length, 1);
	assert.equal(db.rows[0].status, "ok");
	const { adapter, asked } = fakeAdapter();
	const res = await connectProvider(db.client, BOB, { descriptor: DESCRIPTOR, adapter }, { apiKey: KEY_A });
	assert.equal(res.status, 503);
	assert.deepEqual(res.body, { error: "Keys cannot be kept on this install yet.", code: "unavailable" });
	assert.equal(asked.length, 0, "a key that cannot be kept is not sent to the vendor");
});

test("before the migration is applied nothing crashes", async () => {
	const db = fakeSupabase({ missing: true });
	assert.deepEqual(await listProviderConnections(db.client, ALICE), []);
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	await deleteProviderConnection(db.client, ALICE, "heygen");
	await markProviderNeedsReconnect(db.client, ALICE, "heygen", "refused");
	await recordProviderVerified(db.client, ALICE, "heygen", ACCOUNT);
	await assert.rejects(saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT), ProviderCredentialsUnavailable);
	const { adapter } = fakeAdapter();
	const res = await connectProvider(db.client, ALICE, { descriptor: DESCRIPTOR, adapter }, { apiKey: KEY_A });
	assert.equal(res.status, 503);
	assert.ok(!JSON.stringify(res.body).includes(KEY_A));
});

test("any other database failure is an error, not 'not connected'", async () => {
	const failing = {
		from: () => {
			const q = {
				select: () => q,
				order: () => q,
				eq: () => q,
				maybeSingle: async () => ({ data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } }),
				// biome-ignore lint/suspicious/noThenProperty: stands in for the Supabase query builder
				then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { code: "57014", message: "timeout" } }).then(ok),
			};
			return q;
		},
	} as unknown as SupabaseClient;
	await assert.rejects(getProviderSecrets(failing, ALICE, "heygen"), /Could not read (shared keys|the provider connection)/);
	await assert.rejects(listProviderConnections(failing, ALICE), /Could not list provider connections/);
});

test("what was typed is checked against the manifest's fields", () => {
	assert.deepEqual(parseProviderSecrets(DESCRIPTOR, { apiKey: `  ${KEY_A}\n` }), { apiKey: KEY_A });
	assert.deepEqual(parseProviderSecrets(TWO_FIELDS, { apiSecret: "s3cret-value", apiKey: "id-value" }), { apiKey: "id-value", apiSecret: "s3cret-value" });
	assert.deepEqual(Object.keys(parseProviderSecrets(TWO_FIELDS, { apiSecret: "s", apiKey: "k" }) as ProviderSecrets), ["apiKey", "apiSecret"]);
	for (const bad of [null, "key", [KEY_A], {}, { apiKey: "" }, { apiKey: "   " }, { apiKey: 5 }, { apiKey: KEY_A, userId: BOB }, { apiKey: "a\nb" }, { apiKey: "x".repeat(2001) }]) {
		assert.equal(typeof parseProviderSecrets(DESCRIPTOR, bad), "string", JSON.stringify(bad)?.slice(0, 40));
	}
	assert.equal(parseProviderSecrets(TWO_FIELDS, { apiKey: "id-value" }), "Enter your API secret.");
	// What is wrong is said without repeating what was typed.
	assert.ok(!String(parseProviderSecrets(DESCRIPTOR, { apiKey: KEY_A, other: "typed-into-the-wrong-box" })).includes("typed"));
});

test("connecting asks the vendor first, and keeps only a key it accepted", async () => {
	const db = fakeSupabase();
	const ok = fakeAdapter();
	const res = await connectProvider(db.client, ALICE, { descriptor: DESCRIPTOR, adapter: ok.adapter }, { apiKey: ` ${KEY_A} ` });
	assert.equal(res.status, 200);
	assert.deepEqual(ok.asked, [{ apiKey: KEY_A }]);
	assert.ok("connection" in res.body && res.body.connection.hint === "…a91f");
	assert.ok(!JSON.stringify(res.body).includes(KEY_A));
	assert.ok(!JSON.stringify(res.body).includes(String(db.rows[0].ciphertext)));
	assert.deepEqual(await getProviderSecrets(db.client, ALICE, "heygen"), { apiKey: KEY_A });

	// A field missing: the vendor is not asked.
	const unasked = fakeAdapter();
	const missing = await connectProvider(db.client, BOB, { descriptor: TWO_FIELDS, adapter: unasked.adapter }, { apiKey: KEY_A });
	assert.equal(missing.status, 400);
	assert.deepEqual(missing.body, { error: "Enter your API secret.", code: "invalid_request" });
	assert.equal(unasked.asked.length, 0);
	assert.equal(db.rows.length, 1);
});

test("a refused key is 400 bad_key, nothing is stored, and an earlier key stays", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	const before = db.rows[0].ciphertext;
	const wrong = "hg-live-wrong-key-00000000";
	const refused = fakeAdapter(new ProviderError("bad_key", `Invalid API key ${wrong}`, 401));
	const res = await connectProvider(db.client, ALICE, { descriptor: DESCRIPTOR, adapter: refused.adapter }, { apiKey: wrong });
	assert.equal(res.status, 400);
	assert.deepEqual(res.body, { error: "That key was refused. Check it and try again.", code: "bad_key" });
	assert.equal(db.rows.length, 1);
	assert.equal(db.rows[0].ciphertext, before);
	assert.equal(db.rows[0].status, "ok");
	const none = await connectProvider(db.client, BOB, { descriptor: DESCRIPTOR, adapter: refused.adapter }, { apiKey: wrong });
	assert.equal(none.status, 400);
	assert.equal(db.rows.length, 1);
});

test("every vendor failure has a status, and its message never repeats the key", async () => {
	const expected: Record<ProviderErrorCode, number> = {
		bad_key: 400,
		invalid_request: 400,
		unsupported: 400,
		no_credit: 402,
		not_found: 404,
		rate_limited: 429,
		unavailable: 502,
	};
	const db = fakeSupabase();
	for (const [code, status] of Object.entries(expected) as [ProviderErrorCode, number][]) {
		assert.equal(providerErrorStatus(code), status);
		const { adapter } = fakeAdapter(new ProviderError(code, `The vendor said no to ${KEY_A}.`));
		const res = await connectProvider(db.client, ALICE, { descriptor: DESCRIPTOR, adapter }, { apiKey: KEY_A });
		assert.equal(res.status, status, code);
		assert.equal((res.body as { code: string }).code, code);
		assert.ok(!JSON.stringify(res.body).includes(KEY_A), code);
	}
	// Something that is not a ProviderError (an adapter bug, a dropped connection) is "try again", never its text.
	const { adapter } = fakeAdapter(new TypeError(`fetch failed with Authorization: Bearer ${KEY_A}`));
	const res = await connectProvider(db.client, ALICE, { descriptor: DESCRIPTOR, adapter }, { apiKey: KEY_A });
	assert.equal(res.status, 502);
	assert.deepEqual(res.body, { error: "The key could not be checked just now. Try again.", code: "unavailable" });
	assert.equal(db.rows.length, 0);
});

test("the seal is bound to the account and the provider", async () => {
	const db = fakeSupabase();
	await saveProviderConnection(db.client, ALICE, "heygen", { apiKey: KEY_A }, ACCOUNT);
	const stored = String(db.rows[0].ciphertext);
	assert.equal(open("provider-credentials", `${ALICE}:heygen`, stored), JSON.stringify({ apiKey: KEY_A }));
	assert.throws(() => open("provider-credentials", `${BOB}:heygen`, stored));
	// A row whose plaintext is not the shape this store writes reads as not connected.
	db.rows[0].ciphertext = seal("provider-credentials", `${ALICE}:heygen`, "not json");
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
	db.rows[0].ciphertext = "garbage";
	assert.equal(await getProviderSecrets(db.client, ALICE, "heygen"), null);
});

test("an account export leaves the ciphertext out, and the route never logs or returns the request body", () => {
	assert.ok(isSecretColumn("ciphertext"));
	const exported = exportableRow({ user_id: ALICE, provider: "heygen", ciphertext: "v2.k.abc", hint: "…a91f", status: "ok" }, {});
	assert.deepEqual(exported, { user_id: ALICE, provider: "heygen", hint: "…a91f", status: "ok" });

	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	const route = read("app/api/user/provider-credentials/route.ts");
	assert.ok(route.includes("readSessionCookie"), "the session cookie is the only sign-in it takes");
	assert.ok(!/authorization|bearer/i.test(route));
	assert.ok(!/getProviderSecrets|ciphertext\b.*select|from\(/.test(route), "the route reads connections only through the listing");
	for (const line of route.split("\n").filter((l) => l.includes("console."))) assert.ok(!/body|secrets/.test(line), line);
	const lib = read("lib/credentials/provider-credentials.ts");
	for (const line of lib.split("\n").filter((l) => l.includes("console."))) assert.ok(!/secrets|plain|ciphertext\b(?!.*could not)/.test(line), line);

	const sql = schemaTableStatements("user_provider_credentials");
	assert.match(sql, /PRIMARY KEY \("user_id", "provider", "connection"\);/);
	assert.ok(schemaHasRls("user_provider_credentials"));
	assert.doesNotMatch(sql, /CREATE POLICY/, "service role only: no policy opens the table to a client");
	assert.match(sql, /FOREIGN KEY \("user_id"\) REFERENCES "public"\."users"\("id"\) ON DELETE CASCADE;/);
});
