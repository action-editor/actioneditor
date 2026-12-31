/**
 * A person's own AI keys on the server (lib/llm/own-keys/index.ts, table `user_llm_keys`),
 * against a fake database and a faked `fetch` standing in for the providers:
 * a round trip through the store, rotation as the store sees it, one owner per key, a refused
 * key is not stored, a key refused later is marked, removing a key unsets its uses, and nothing
 * a route sends carries the key or its ciphertext. 1.1.
 * The seal itself is tested in test/credentials-seal.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { CredentialsUnreadable, open, sealedWithCurrentKey } from "../lib/credentials/seal";
import {
	completeForUser,
	listOwnKeyModels,
	OwnKeyAccountError,
	ownKeyFailure,
	parseOwnKeyCompleteBody,
	readOwnKeysState,
	removeOwnKey,
	saveOwnKey,
	setOwnKeyUses,
} from "../lib/llm/own-keys";
import { forgetRefusedParts } from "../lib/llm/own-keys/provider";

// ─── A fake database: three tables, the calls lib/llm/own-keys makes ─────────

type Row = Record<string, unknown>;

class FakeDb {
	tables: Record<string, Row[]> = { user_llm_keys: [], user_llm_key_uses: [], provider_usage: [], user_key_shares: [], users: [] };
	/** Every column list asked for, by table. */
	selects: { table: string; columns: string }[] = [];
	/** Tables whose writes fail. */
	failing = new Set<string>();

	from(table: string) {
		const db = this;
		if (!db.tables[table]) throw new Error(`unexpected table ${table}`);
		type Op = { kind: "select" | "insert" | "upsert" | "update" | "delete"; value?: Row; conflict?: string[]; columns?: string };
		const op: Op = { kind: "select" };
		const filters: [string, unknown][] = [];
		const lists: [string, unknown[]][] = [];
		const matches = (row: Row) => filters.every(([column, value]) => row[column] === value) && lists.every(([column, values]) => values.includes(row[column]));
		const pick = (row: Row): Row => {
			const columns = (op.columns ?? "*").split(",").map((c) => c.trim());
			if (columns.includes("*")) return { ...row };
			return Object.fromEntries(columns.map((c) => [c, row[c] ?? null]));
		};
		const run = (): { data: Row[] | null; error: { message: string } | null } => {
			if (op.kind !== "select" && db.failing.has(table)) return { data: null, error: { message: "insert refused" } };
			const rows = db.tables[table];
			if (op.kind === "select") return { data: rows.filter(matches).map(pick), error: null };
			if (op.kind === "insert") rows.push({ ...op.value });
			if (op.kind === "upsert") {
				const keys = op.conflict ?? [];
				const at = rows.findIndex((row) => keys.every((k) => row[k] === op.value?.[k]));
				if (at >= 0) rows[at] = { ...rows[at], ...op.value };
				else rows.push({ ...op.value });
			}
			if (op.kind === "update") for (const row of rows.filter(matches)) Object.assign(row, op.value);
			if (op.kind === "delete") db.tables[table] = rows.filter((row) => !matches(row));
			return { data: null, error: null };
		};
		const query = {
			select(columns: string) {
				op.kind = "select";
				op.columns = columns;
				db.selects.push({ table, columns });
				return query;
			},
			insert(value: Row) {
				op.kind = "insert";
				op.value = value;
				return query;
			},
			upsert(value: Row, options?: { onConflict?: string }) {
				op.kind = "upsert";
				op.value = value;
				op.conflict = (options?.onConflict ?? "").split(",").map((c) => c.trim()).filter(Boolean);
				return query;
			},
			update(value: Row) {
				op.kind = "update";
				op.value = value;
				return query;
			},
			delete() {
				op.kind = "delete";
				return query;
			},
			eq(column: string, value: unknown) {
				filters.push([column, value]);
				return query;
			},
			in(column: string, values: unknown[]) {
				lists.push([column, values]);
				return query;
			},
			async maybeSingle() {
				const { data, error } = run();
				return { data: data?.[0] ?? null, error };
			},
			// biome-ignore lint/suspicious/noThenProperty: the Supabase builder is awaited the same way.
			then<T>(resolve: (value: ReturnType<typeof run>) => T) {
				return Promise.resolve(run()).then(resolve);
			},
		};
		return query;
	}

	credential(userId: string, provider: string): Row | undefined {
		return this.tables.user_llm_keys.find((row) => row.user_id === userId && row.provider === provider);
	}
}

const asDb = (db: FakeDb) => db as unknown as SupabaseClient;

// ─── The providers, faked at `fetch` ─────────────────────────────────────────

const GOOD = "sk-ant-api03-AAAAbbbbCCCCddddEEEEffff1234";
const BAD = "sk-ant-api03-ZZZZyyyyXXXXwwwwVVVVuuuu9999";
const OPENAI = "sk-proj-AAAAbbbbCCCCddddEEEEffffGGGG5678";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "33333333-3333-4333-8333-333333333333";

type Sent = { url: string; key: string | null; body: Record<string, unknown> | null; signal?: AbortSignal | null };
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

/** Keys the "provider" has stopped accepting. */
let revoked = new Set<string>();

/** A provider that accepts every key except BAD and the revoked ones. Records what it was sent. */
function providers(): Sent[] {
	const sent: Sent[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		const key = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? headers.get("x-goog-api-key");
		sent.push({ url, key, body: typeof init?.body === "string" ? JSON.parse(init.body) : null, signal: init?.signal });
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
		if (key === BAD || (key && revoked.has(key))) {
			return json(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${key}` } });
		}
		if (url.includes("api.anthropic.com/v1/models")) {
			return json(200, { data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }], has_more: false });
		}
		if (url.includes("api.anthropic.com/v1/messages")) {
			return json(200, { content: [{ type: "text", text: "the answer" }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 34 } });
		}
		if (url.includes("api.openai.com/v1/models")) return json(200, { data: [{ id: "gpt-5.1", created: 1 }] });
		throw new Error(`unexpected fetch: ${url}`);
	}) as typeof fetch;
	return sent;
}

function begin(env: Record<string, string | undefined> = { CREDENTIALS_KEY: "first-secret" }): { db: FakeDb; sent: Sent[] } {
	for (const name of ["CREDENTIALS_KEY", "CREDENTIALS_KEY_PREVIOUS", "GHL_SHARED_SECRET"]) delete process.env[name];
	for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value;
	revoked = new Set();
	forgetRefusedParts();
	return { db: new FakeDb(), sent: providers() };
}

function end(): void {
	globalThis.fetch = realFetch;
	for (const name of ["CREDENTIALS_KEY", "CREDENTIALS_KEY_PREVIOUS", "GHL_SHARED_SECRET"]) {
		if (savedEnv[name] === undefined) delete process.env[name];
		else process.env[name] = savedEnv[name];
	}
}

async function failure(run: () => Promise<unknown>): Promise<OwnKeyAccountError> {
	try {
		await run();
	} catch (err) {
		assert.ok(err instanceof OwnKeyAccountError, `an OwnKeyAccountError, got ${String(err)}`);
		return err;
	}
	throw new Error("expected a failure");
}

/** Nothing a route would send may hold a key, its ciphertext or the word. */
function assertSafe(value: unknown, db: FakeDb, ...keys: string[]): void {
	const text = JSON.stringify(value);
	assert.ok(!text.includes("ciphertext"), "no ciphertext field");
	for (const key of keys) assert.ok(!text.includes(key) && !text.includes(key.slice(0, 16)), "no key");
	for (const row of db.tables.user_llm_keys) {
		assert.ok(!text.includes(String(row.ciphertext)), "no sealed value");
	}
}

// ─── The account's side ──────────────────────────────────────────────────────

test("not configured: the state says so, and every write and answer is a 503", async () => {
	const { db, sent } = begin({});
	try {
		const state = await readOwnKeysState(asDb(db), ALICE);
		assert.equal(state.configured, false);
		assert.deepEqual(state.providers.map((p) => [p.id, p.connected]), [["anthropic", false], ["openai", false], ["gemini", false]]);
		for (const run of [
			() => saveOwnKey(asDb(db), ALICE, "anthropic", GOOD),
			() => setOwnKeyUses(asDb(db), ALICE, { director: null }),
			() => listOwnKeyModels(asDb(db), ALICE, "anthropic"),
			() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }),
		]) {
			const err = await failure(run);
			assert.equal(err.code, "not_configured");
			assert.equal(ownKeyFailure(err).status, 503);
		}
		assert.equal(sent.length, 0, "no provider was asked");
		assert.equal(db.tables.user_llm_keys.length, 0);
	} finally {
		end();
	}
});

test("saving a key: checked with the provider, sealed, and shown only as its last four characters", async () => {
	const { db, sent } = begin();
	try {
		const state = await saveOwnKey(asDb(db), ALICE, "anthropic", `  ${GOOD}\n`);
		assert.equal(sent.length, 1, "the provider was asked once, before anything was kept");
		assert.equal(sent[0].key, GOOD, "trimmed");
		const row = db.credential(ALICE, "anthropic");
		assert.ok(row);
		assert.equal(row.hint, "1234");
		assert.equal(row.status, "ok");
		assert.equal(row.last_error, null);
		assert.ok(row.last_verified_at);
		assert.ok(!JSON.stringify(row).includes(GOOD), "the row does not hold the key in the clear");
		assert.equal(open("llm-key", `${ALICE}:anthropic`, String(row.ciphertext)), GOOD);
		assert.deepEqual(state.providers[0], {
			id: "anthropic",
			label: "Claude (Anthropic)",
			keyUrl: "https://platform.claude.com/settings/keys",
			connected: true,
			hint: "1234",
			status: "ok",
			lastError: null,
			keys: [{ connection: "", name: null, hint: "1234", status: "ok", lastError: null, inUse: true }],
		});
		assert.equal(state.configured, true);
		assertSafe(state, db, GOOD);
		assertSafe(await readOwnKeysState(asDb(db), ALICE), db, GOOD);
		// Reading the state never asks the database for the ciphertext.
		db.selects = [];
		await readOwnKeysState(asDb(db), ALICE);
		assert.ok(db.selects.length > 0 && db.selects.every((s) => s.table === "user_key_shares" || (!s.columns.includes("ciphertext") && !s.columns.includes("*"))));
	} finally {
		end();
	}
});

test("a key of the wrong shape is turned away before any request, and a key the provider refuses is not stored", async () => {
	const { db, sent } = begin();
	try {
		for (const key of ["", "   ", "hello", OPENAI, 42, null, `sk-ant-${"a".repeat(500)}`]) {
			const err = await failure(() => saveOwnKey(asDb(db), ALICE, "anthropic", key));
			assert.equal(err.code, "invalid");
			assert.equal(err.status, 400);
			if (typeof key === "string" && key.trim()) assert.ok(!err.message.includes(key.trim()), "the message does not repeat what was pasted");
		}
		assert.equal((await failure(() => saveOwnKey(asDb(db), ALICE, "mistral", GOOD))).code, "invalid");
		assert.equal(sent.length, 0);

		const refused = await failure(() => saveOwnKey(asDb(db), ALICE, "anthropic", BAD));
		assert.equal(refused.code, "key_refused");
		assert.equal(sent.length, 1);
		assert.equal(db.tables.user_llm_keys.length, 0, "nothing was stored");
		assertSafe(ownKeyFailure(refused), db, BAD);
		assert.ok(!`${refused.message}${refused.stack}`.includes(BAD));

		// A refused replacement leaves the working key in place.
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await failure(() => saveOwnKey(asDb(db), ALICE, "anthropic", BAD));
		assert.equal(open("llm-key", `${ALICE}:anthropic`, String(db.credential(ALICE, "anthropic")?.ciphertext)), GOOD);
	} finally {
		end();
	}
});

test("the same key on two accounts is two rows; one does not open for the other, and removing one leaves the other", async () => {
	const { db } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await saveOwnKey(asDb(db), BOB, "anthropic", GOOD);
		const a = db.credential(ALICE, "anthropic");
		const b = db.credential(BOB, "anthropic");
		assert.ok(a && b);
		assert.equal(db.tables.user_llm_keys.length, 2);
		assert.notEqual(a.ciphertext, b.ciphertext, "each is sealed for its own account");
		assert.throws(() => open("llm-key", `${BOB}:anthropic`, String(a.ciphertext)), CredentialsUnreadable);

		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		await setOwnKeyUses(asDb(db), BOB, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		const gone = await removeOwnKey(asDb(db), ALICE, "anthropic");
		assert.equal(gone.providers[0].connected, false);
		assert.equal(db.credential(ALICE, "anthropic"), undefined);
		assert.equal(db.credential(BOB, "anthropic")?.ciphertext, b.ciphertext, "the other account's row is untouched");
		assert.equal((await readOwnKeysState(asDb(db), BOB)).uses.director?.provider, "anthropic");
		assert.equal((await completeForUser(asDb(db), BOB, "director", { prompt: "p" })).text, "the answer");
		assert.equal((await failure(() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }))).code, "no_key");
	} finally {
		end();
	}
});

test("a row copied to another account does not answer for it", async () => {
	const { db, sent } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		// Someone with database access copies Alice's sealed key onto Bob's account.
		db.tables.user_llm_keys.push({ ...db.credential(ALICE, "anthropic"), user_id: BOB });
		db.tables.user_llm_key_uses.push({ user_id: BOB, uses: { clipping: { provider: "anthropic", model: "claude-opus-5-5" } } });
		const before = sent.length;
		const err = await failure(() => completeForUser(asDb(db), BOB, "clipping", { prompt: "p" }));
		assert.equal(err.code, "key_refused");
		assert.equal(sent.length, before, "the provider was never called");
		assert.equal(db.credential(BOB, "anthropic")?.status, "refused");
		assert.equal(db.credential(ALICE, "anthropic")?.status, "ok");
	} finally {
		end();
	}
});

test("a teammate or collaborator with no key of their own gets none: there is no shared lookup", async () => {
	const { db, sent } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		const before = sent.length;
		// Carol shares Alice's storage pool and pipelines. Neither is something this code can be told.
		assert.equal((await failure(() => completeForUser(asDb(db), CAROL, "director", { prompt: "p" }))).code, "no_key");
		assert.equal((await failure(() => listOwnKeyModels(asDb(db), CAROL, "anthropic"))).code, "no_key");
		assert.equal((await readOwnKeysState(asDb(db), CAROL)).providers.some((p) => p.connected), false);
		assert.equal(sent.length, before);
		// Carol choosing Alice's provider is refused too: a use needs a key on the same account.
		const err = await failure(() => setOwnKeyUses(asDb(db), CAROL, { director: { provider: "anthropic", model: "claude-opus-5-5" } }));
		assert.equal(err.code, "invalid");
		assert.match(err.message, /Add your Claude/);
	} finally {
		end();
	}
});

test("uses: left out is unchanged, null unsets, and only a connected provider can be chosen", async () => {
	const { db } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		let state = await setOwnKeyUses(asDb(db), ALICE, {
			director: { provider: "anthropic", model: " claude-opus-5-5 " },
			clipping: { provider: "anthropic", model: "claude-haiku-5-5" },
		});
		assert.deepEqual(state.uses, {
			director: { provider: "anthropic", model: "claude-opus-5-5" },
			clipping: { provider: "anthropic", model: "claude-haiku-5-5" },
			contentWriting: null,
			svgGraphics: null,
		});
		state = await setOwnKeyUses(asDb(db), ALICE, { clipping: null, somethingElse: { provider: "anthropic", model: "x" } });
		assert.equal(state.uses.director?.model, "claude-opus-5-5", "left out, so unchanged");
		assert.equal(state.uses.clipping, null);
		assert.equal(Object.keys(state.uses).length, 4, "an unknown use is ignored");
		for (const bad of [{ director: { provider: "openai", model: "gpt-5.1" } }, { director: { provider: "anthropic" } }, { director: "anthropic" }, null, []]) {
			assert.equal((await failure(() => setOwnKeyUses(asDb(db), ALICE, bad))).code, "invalid");
		}
		assert.equal((await readOwnKeysState(asDb(db), ALICE)).uses.director?.provider, "anthropic", "a refused change changed nothing");
	} finally {
		end();
	}
});

test("removing a key unsets the uses that pointed at it, and only those", async () => {
	const { db } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await saveOwnKey(asDb(db), ALICE, "openai", OPENAI);
		await setOwnKeyUses(asDb(db), ALICE, {
			director: { provider: "anthropic", model: "claude-opus-5-5" },
			svgGraphics: { provider: "anthropic", model: "claude-opus-5-5" },
			contentWriting: { provider: "openai", model: "gpt-5.1" },
		});
		const state = await removeOwnKey(asDb(db), ALICE, "anthropic");
		assert.deepEqual(state.uses, { director: null, clipping: null, contentWriting: { provider: "openai", model: "gpt-5.1" }, svgGraphics: null });
		assert.deepEqual(db.tables.user_llm_key_uses[0].uses, state.uses, "unset in the database, not only in the answer");
		assert.deepEqual(state.providers.map((p) => p.connected), [false, true, false]);
		assert.equal((await failure(() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }))).code, "no_key");
		assertSafe(state, db, GOOD, OPENAI);
	} finally {
		end();
	}
});

test("one answer: the chosen model on the account's key, and a record of the call with no key in it", async () => {
	const { db, sent } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		assert.equal((await failure(() => completeForUser(asDb(db), ALICE, "clipping", { prompt: "p" }))).code, "no_key", "nothing chosen yet");
		await setOwnKeyUses(asDb(db), ALICE, { clipping: { provider: "anthropic", model: "claude-opus-5-5" } });
		const answer = await completeForUser(asDb(db), ALICE, "clipping", { prompt: "Find the best moment", systemPrompt: "You edit video" });
		assert.deepEqual(answer, { text: "the answer", provider: "anthropic", model: "claude-opus-5-5" });
		const call = sent.at(-1);
		assert.equal(call?.key, GOOD);
		assert.equal(call?.body?.model, "claude-opus-5-5");
		assert.equal(db.tables.provider_usage.length, 1);
		assert.deepEqual(db.tables.provider_usage[0], {
			user_id: ALICE,
			provider: "anthropic",
			capability: "clipping",
			model: "claude-opus-5-5",
			input_units: 12,
			output_units: 34,
			cost_cents: 0,
			billed_to: "user_key",
		});
		assertSafe(answer, db, GOOD);
		assertSafe(db.tables.provider_usage, db, GOOD);
		assert.ok(!JSON.stringify(db.tables.provider_usage).includes("Find the best moment"), "nor the prompt");
	} finally {
		end();
	}
});

test("a record that cannot be written does not lose the answer", async () => {
	const { db } = begin();
	const warn = console.warn;
	const warned: string[] = [];
	console.warn = (...args: unknown[]) => void warned.push(args.map(String).join(" "));
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		db.failing.add("provider_usage");
		assert.equal((await completeForUser(asDb(db), ALICE, "director", { prompt: "p" })).text, "the answer");
		assert.equal(db.tables.provider_usage.length, 0);
		assert.equal(warned.length, 1);
		assert.ok(!warned.join("").includes(GOOD));
	} finally {
		console.warn = warn;
		end();
	}
});

test("a key the provider refuses during an answer is marked, and is not tried again until it is replaced", async () => {
	const { db, sent } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		revoked.add(GOOD);
		const err = await failure(() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }));
		assert.equal(err.code, "key_refused");
		assert.equal(err.status, 409);
		const row = db.credential(ALICE, "anthropic");
		assert.equal(row?.status, "refused");
		assert.match(String(row?.last_error), /^Claude: /);
		assert.ok(!String(row?.last_error).includes(GOOD), "the provider echoed the key; the stored line does not hold it");
		assertSafe(ownKeyFailure(err), db, GOOD);
		assert.equal(db.tables.provider_usage.length, 0);

		const state = await readOwnKeysState(asDb(db), ALICE);
		assert.equal(state.providers[0].status, "refused");
		assert.equal(state.providers[0].connected, true);
		assert.equal(state.providers[0].lastError, row?.last_error);
		assertSafe(state, db, GOOD);

		const calls = sent.length;
		assert.equal((await failure(() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }))).code, "key_refused");
		assert.equal(sent.length, calls, "the provider is not asked again with a refused key");

		// Saving a working key again clears it.
		revoked.clear();
		const fixed = await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		assert.equal(fixed.providers[0].status, "ok");
		assert.equal(fixed.providers[0].lastError, null);
		assert.equal((await completeForUser(asDb(db), ALICE, "director", { prompt: "p" })).text, "the answer");
	} finally {
		end();
	}
});

test("the models for a provider come from the stored key, and a refusal there marks it too", async () => {
	const { db, sent } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		const models = await listOwnKeyModels(asDb(db), ALICE, "anthropic");
		assert.deepEqual(models, [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }]);
		assert.equal(sent.at(-1)?.key, GOOD);
		assertSafe(models, db, GOOD);
		assert.equal((await failure(() => listOwnKeyModels(asDb(db), ALICE, "openai"))).code, "no_key");
		assert.equal((await failure(() => listOwnKeyModels(asDb(db), ALICE, "nope"))).code, "invalid");
		revoked.add(GOOD);
		assert.equal((await failure(() => listOwnKeyModels(asDb(db), ALICE, "anthropic"))).code, "key_refused");
		assert.equal(db.credential(ALICE, "anthropic")?.status, "refused");
	} finally {
		end();
	}
});

test("after a rotation, a key is sealed again under the new secret the next time it answers", async () => {
	const { db } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		const old = String(db.credential(ALICE, "anthropic")?.ciphertext);
		process.env.CREDENTIALS_KEY = "second-secret";
		process.env.CREDENTIALS_KEY_PREVIOUS = "first-secret";
		assert.equal((await completeForUser(asDb(db), ALICE, "director", { prompt: "p" })).text, "the answer");
		const now = String(db.credential(ALICE, "anthropic")?.ciphertext);
		assert.notEqual(now, old);
		assert.equal(sealedWithCurrentKey(now), true);
		delete process.env.CREDENTIALS_KEY_PREVIOUS;
		assert.equal((await completeForUser(asDb(db), ALICE, "director", { prompt: "p" })).text, "the answer", "the old secret can go");
		// A secret lost outright: the key cannot be read, the person is told to add it again.
		process.env.CREDENTIALS_KEY = "third-secret";
		const err = await failure(() => completeForUser(asDb(db), ALICE, "director", { prompt: "p" }));
		assert.equal(err.code, "key_refused");
		assert.match(err.message, /Add it again/);
	} finally {
		end();
	}
});

test("a stop from the caller ends the provider request and is passed on as it is", async () => {
	const { db } = begin();
	try {
		await saveOwnKey(asDb(db), ALICE, "anthropic", GOOD);
		await setOwnKeyUses(asDb(db), ALICE, { director: { provider: "anthropic", model: "claude-opus-5-5" } });
		let seen: AbortSignal | null | undefined;
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			seen = init?.signal;
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			});
		}) as typeof fetch;
		const stop = new AbortController();
		const pending = completeForUser(asDb(db), ALICE, "director", { prompt: "p" }, stop.signal);
		await new Promise((resolve) => setTimeout(resolve, 5));
		stop.abort();
		await assert.rejects(pending, (err: unknown) => !(err instanceof OwnKeyAccountError) && (err as Error).name === "AbortError");
		assert.equal(seen?.aborted, true);
		assert.equal(db.credential(ALICE, "anthropic")?.status, "ok");
		assert.equal(db.tables.provider_usage.length, 0);
	} finally {
		end();
	}
});

// ─── What the routes take and send ───────────────────────────────────────────

test("the complete route's body: only the question is kept, and it is bounded", () => {
	const parsed = parseOwnKeyCompleteBody({
		use: "director",
		prompt: "hi",
		systemPrompt: "sys",
		maxTokens: 50,
		temperature: 0.3,
		schema: { type: "object" },
		// None of these may steer whose key answers, or with what.
		userId: BOB,
		user_id: BOB,
		provider: "openai",
		model: "gpt-5.1",
		key: GOOD,
	});
	assert.deepEqual(parsed, { use: "director", request: { prompt: "hi", systemPrompt: "sys", maxTokens: 50, temperature: 0.3, schema: { type: "object" } } });
	assert.deepEqual(parseOwnKeyCompleteBody({ use: "clipping", prompt: "hi", maxTokens: "9", temperature: null, schema: null }), {
		use: "clipping",
		request: { prompt: "hi" },
	});
	const bad: unknown[] = [
		null,
		"text",
		[],
		{ prompt: "hi" },
		{ use: "everything", prompt: "hi" },
		{ use: "director" },
		{ use: "director", prompt: "   " },
		{ use: "director", prompt: 5 },
		{ use: "director", prompt: "x".repeat(400_001) },
		{ use: "director", prompt: "hi", systemPrompt: "x".repeat(100_001) },
		{ use: "director", prompt: "hi", systemPrompt: 5 },
		{ use: "director", prompt: "hi", schema: "object" },
		{ use: "director", prompt: "hi", schema: [] },
		{ use: "director", prompt: "hi", schema: { description: "x".repeat(64_000) } },
	];
	for (const body of bad) {
		assert.throws(
			() => parseOwnKeyCompleteBody(body),
			(err: unknown) => err instanceof OwnKeyAccountError && err.code === "invalid" && err.status === 400,
		);
	}
});

test("what a route answers for each failure, and nothing about an unexpected one", () => {
	const codes = ["not_configured", "invalid", "no_key", "key_refused", "rate_limited", "bad_request", "unavailable"] as const;
	const statuses = codes.map((code) => ownKeyFailure(new OwnKeyAccountError(code, "line")).status);
	assert.deepEqual(statuses, [503, 400, 409, 409, 429, 400, 502]);
	assert.deepEqual(ownKeyFailure(new OwnKeyAccountError("no_key", "line")), { status: 409, error: "line", code: "no_key" });
	const unexpected = ownKeyFailure(new Error(`database said ${GOOD} v2.c12345678.sealed`));
	assert.equal(unexpected.status, 500);
	assert.equal(unexpected.code, "failed");
	assert.ok(!unexpected.error.includes(GOOD) && !unexpected.error.includes("sealed"));
});
