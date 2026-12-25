/**
 * Every account's records live in namespaces of its own
 * (lib/source/store/account.ts), a file several people reach is held by each
 * of them (holders.ts), a write reaches every holder (fan-out.ts), a new
 * holder is given a copy and a person who no longer reaches a file loses only
 * that file (holder-copy.ts). No network, no database.
 *
 *   pnpm exec tsx --test test/source-store-account.test.ts
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	accountNamespace,
	currentStoreAccount,
	currentStoreUser,
	NoStoreAccountError,
	storeAccountKey,
	useStoreAccountForProcess,
	withStoreAccount,
	withStoreAccountKey,
} from "../lib/source/store/account";
import { fanOut, fanOutExisting, setHoldersReader } from "../lib/source/store/fan-out";
import { ADDRESS_VECTOR_NAMESPACES, clearFileHere, copyFileVectors, holdersFor, releaseUnreached } from "../lib/source/store/holder-copy";
import { heldBy, hold, holdersOf, release } from "../lib/source/store/holders";
import { storeFileKey } from "../lib/source/store/look";
import { canonicalFileKey } from "../lib/source/store/records/ids";
import { storeRequest } from "../lib/source/store/turbopuffer";
import { fakeTables } from "./helpers/fake-tables";

const ENV = { TURBOPUFFER_API_KEY: "k", TURBOPUFFER_REGION: "r1" };
const FILE = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER_FILE = "1f8fad5b-d9cb-469f-a165-70867728950e";
const ana = storeAccountKey("ana");
const ben = storeAccountKey("ben");

/** A store in memory: rows by full namespace name, answering the three calls the copy and the removal make. */
function memoryStore() {
	const rows = new Map<string, Array<Record<string, unknown>>>();
	const calls: Array<{ ns: string; what: string }> = [];
	const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
		const m = /\/v2\/namespaces\/([^/]+)(\/query)?$/.exec(String(url));
		assert.ok(m, String(url));
		const [, name, query] = m;
		const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
		const list = rows.get(name) ?? [];
		const matches = (row: Record<string, unknown>, f: unknown): boolean => {
			if (!Array.isArray(f)) return true;
			if (f[0] === "And") return (f[1] as unknown[]).every((g) => matches(row, g));
			const [attr, op, value] = f as [string, string, unknown];
			if (op === "Eq") return row[attr] === value;
			if (op === "Gt") return String(row[attr]) > String(value);
			throw new Error(`filter ${op}`);
		};
		if (query) {
			calls.push({ ns: name, what: "query" });
			if (!rows.has(name)) return new Response("namespace not found", { status: 404 });
			const found = list.filter((r) => matches(r, body.filters)).sort((a, b) => String(a.id).localeCompare(String(b.id)));
			return Response.json({ rows: found.slice(0, Number(body.limit) || 100) });
		}
		if (body.delete_by_filter) {
			calls.push({ ns: name, what: "delete" });
			if (!rows.has(name)) return new Response("namespace not found", { status: 404 });
			rows.set(name, list.filter((r) => !matches(r, body.delete_by_filter)));
			return Response.json({});
		}
		calls.push({ ns: name, what: "write" });
		assert.ok(body.schema, "a write declares the schema, so it can make the namespace");
		const next = new Map(list.map((r) => [String(r.id), r]));
		for (const r of (body.upsert_rows ?? []) as Array<Record<string, unknown>>) next.set(String(r.id), r);
		rows.set(name, [...next.values()]);
		return Response.json({});
	}) as typeof fetch;
	return { rows, calls, opts: { env: ENV, fetch: fetchFn } };
}

const aliasRow = (canonical: string, provider: string, fileId: string) => ({ provider, provider_file_id: fileId, canonical_id: canonical, offset_ms: 0, user_id: null, created_at: "2026-12-01T00:00:00Z" });

test("an account's namespaces are its own, and a request for nobody is refused", async () => {
	assert.match(ana, /^[0-9a-f]{24}$/);
	assert.notEqual(ana, ben);
	assert.ok(!ana.includes("ana"));
	assert.equal(accountNamespace(ana, "source-text-v1"), `a${ana}-source-text-v1`);
	assert.equal(currentStoreAccount(), null);
	const asked: string[] = [];
	const fetchFn = (async (url: string | URL | Request) => {
		asked.push(String(url));
		return Response.json({ rows: [] });
	}) as typeof fetch;
	await assert.rejects(storeRequest("source-text-v1", "/query", {}, { env: ENV, fetch: fetchFn }), NoStoreAccountError);
	assert.equal(asked.length, 0, "nothing was sent for nobody");
	await withStoreAccount("ana", async () => {
		assert.equal(currentStoreAccount(), ana);
		assert.equal(currentStoreUser(), "ana");
		await storeRequest("source-text-v1", "/query", {}, { env: ENV, fetch: fetchFn });
		// A holder reached by fan-out is an account, not a person: nothing is held for them by it.
		await withStoreAccountKey(ben, async () => {
			assert.equal(currentStoreUser(), null);
			await storeRequest("source-look-clip-v1", "/query", {}, { env: ENV, fetch: fetchFn });
		});
		assert.equal(currentStoreAccount(), ana);
	});
	assert.deepEqual(asked, [`https://r1.turbopuffer.com/v2/namespaces/a${ana}-source-text-v1/query`, `https://r1.turbopuffer.com/v2/namespaces/a${ben}-source-look-clip-v1/query`]);
	assert.equal(currentStoreAccount(), null);
});

test("the app never sets one account for the whole process", () => {
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((name) => {
			if (name === "node_modules" || name.startsWith(".")) return [];
			const path = join(dir, name);
			return statSync(path).isDirectory() ? walk(path) : /\.(ts|tsx|mts)$/.test(name) ? [path] : [];
		});
	const users = ["lib", "app", "src", "integrations", "packages/actioneditor-editor"].flatMap(walk).filter((p) => /useStoreAccountForProcess\(/.test(readFileSync(p, "utf8")));
	assert.deepEqual(users, ["lib/source/store/account.ts"]);
});

test("holding: who holds a file, what a person holds, and letting go", async () => {
	const db = fakeTables({ source_store_holders: [] });
	assert.deepEqual(await hold(db.client, "ana", FILE), { already: false, other: null });
	assert.deepEqual(await hold(db.client, "ana", FILE), { already: true, other: null });
	assert.deepEqual(await hold(db.client, "ben", FILE), { already: false, other: ana });
	await hold(db.client, "ben", OTHER_FILE);
	assert.deepEqual((await holdersOf(db.client, FILE)).sort(), [ana, ben].sort());
	assert.deepEqual([...(await heldBy(db.client, "ben"))].sort(), [FILE, OTHER_FILE].sort());
	assert.deepEqual([...(await heldBy(db.client, "ana", [FILE, OTHER_FILE]))], [FILE]);
	await release(db.client, ben, [FILE]);
	assert.deepEqual(await holdersOf(db.client, FILE), [ana]);
	assert.deepEqual([...(await heldBy(db.client, "ben"))], [OTHER_FILE]);
});

test("a write runs once for every holder; a removal for those who hold and nobody new; nobody holding refuses the write", async () => {
	const file = { provider: "ghl", fileId: "f1" };
	const joins: boolean[] = [];
	let keys = [ana, ben];
	setHoldersReader(async (_file, join) => {
		joins.push(join);
		return keys;
	});
	try {
		const ran: Array<string | null> = [];
		const out = await withStoreAccount("ben", () =>
			fanOut(file, async () => {
				ran.push(currentStoreAccount());
				// A write inside a write (a caller that fans out around a function that does too) runs as it is.
				await fanOut(file, async () => void ran.push(`inner ${currentStoreAccount()}`));
				return currentStoreAccount();
			}),
		);
		assert.deepEqual(ran, [ana, `inner ${ana}`, ben, `inner ${ben}`]);
		assert.equal(out, ben, "the answer is the current account's");
		assert.deepEqual(joins, [true]);
		let removed = 0;
		assert.equal(await fanOutExisting(file, async () => void (removed += 1)), 2);
		assert.equal(removed, 2);
		assert.deepEqual(joins, [true, false]);
		keys = [];
		assert.equal(await fanOutExisting(file, async () => void (removed += 1)), 0);
		await assert.rejects(
			fanOut(file, async () => 1),
			NoStoreAccountError,
		);
	} finally {
		setHoldersReader(null);
	}
});

test("a person who starts holding a file someone else holds is given a copy of its vectors, in every namespace, and nothing of another file", async () => {
	const db = fakeTables({ source_store_holders: [], source_file_aliases: [aliasRow(FILE, "ghl", "f1"), aliasRow(FILE, "drive", "d1"), aliasRow(OTHER_FILE, "ghl", "f2")] });
	const store = memoryStore();
	const k1 = await storeFileKey("ghl", "f1");
	const k1b = await storeFileKey("drive", "d1");
	const k2 = await storeFileKey("ghl", "f2");
	const card = await canonicalFileKey(FILE);
	// Ana holds the file under both its addresses, and another file too.
	await hold(db.client, "ana", FILE);
	for (const { name } of ADDRESS_VECTOR_NAMESPACES) {
		store.rows.set(`a${ana}-${name}`, [
			{ id: `${k1}:0`, file: k1, v: [1] },
			{ id: `${k1}:1`, file: k1, v: [2] },
			{ id: `${k1b}:0`, file: k1b, v: [3] },
			{ id: `${k2}:0`, file: k2, v: [4] },
		]);
	}
	store.rows.set(`a${ana}-source-card-v2`, [{ id: "c1", file: card, meaning: [1] }]);
	const before = JSON.stringify([...store.rows]);
	// Ben presses the button: he holds it from now on, with a copy.
	const keys = await withStoreAccount("ben", () => holdersFor(db.client, FILE, store.opts));
	assert.deepEqual(keys.sort(), [ana, ben].sort());
	for (const { name } of ADDRESS_VECTOR_NAMESPACES) {
		assert.deepEqual(
			(store.rows.get(`a${ben}-${name}`) ?? []).map((r) => r.id).sort(),
			[`${k1}:0`, `${k1}:1`, `${k1b}:0`].sort(),
			name,
		);
	}
	assert.deepEqual(store.rows.get(`a${ben}-source-card-v2`), [{ id: "c1", file: card, meaning: [1] }]);
	assert.equal(JSON.stringify([...store.rows].filter(([n]) => n.startsWith(`a${ana}-`))), before, "nothing of the first holder's changed");
	// Pressed again: no second copy.
	const writes = store.calls.filter((c) => c.what === "write").length;
	await withStoreAccount("ben", () => holdersFor(db.client, FILE, store.opts));
	assert.equal(store.calls.filter((c) => c.what === "write").length, writes);
	// The first person to hold a file has nobody to copy from.
	assert.deepEqual(await withStoreAccount("ben", () => holdersFor(db.client, OTHER_FILE, store.opts)), [ben]);
	// A copy the store refuses ends the hold again, so the next press starts afresh.
	const cal = storeAccountKey("cal");
	const refusing = { env: ENV, fetch: (async () => new Response("no", { status: 500 })) as typeof fetch };
	await assert.rejects(withStoreAccount("cal", () => holdersFor(db.client, FILE, refusing)));
	assert.ok(!(await holdersOf(db.client, FILE)).includes(cal));
	assert.equal(await copyFileVectors(db.client, FILE, ana, ana, store.opts), 0);
});

test("a file no longer reached leaves that person's namespaces alone; what they still reach, and everyone else's copy, stays", async () => {
	const db = fakeTables({ source_store_holders: [], source_file_aliases: [aliasRow(FILE, "ghl", "f1"), aliasRow(OTHER_FILE, "ghl", "f2")] });
	const store = memoryStore();
	const k1 = await storeFileKey("ghl", "f1");
	const k2 = await storeFileKey("ghl", "f2");
	const names = [...ADDRESS_VECTOR_NAMESPACES.map((n) => n.name)];
	for (const who of ["ana", "ben"]) {
		await hold(db.client, who, FILE);
		await hold(db.client, who, OTHER_FILE);
		for (const name of names) {
			store.rows.set(`a${storeAccountKey(who)}-${name}`, [
				{ id: `${k1}:0`, file: k1 },
				{ id: `${k2}:0`, file: k2 },
			]);
		}
		store.rows.set(`a${storeAccountKey(who)}-source-text-v1`, [
			{ id: "t1", file: await canonicalFileKey(FILE) },
			{ id: "t2", file: await canonicalFileKey(OTHER_FILE) },
		]);
	}
	// Ben reaches only the other file now.
	assert.equal(await releaseUnreached(db.client, "ben", new Set([OTHER_FILE]), store.opts), 1);
	for (const name of names) {
		assert.deepEqual(store.rows.get(`a${ben}-${name}`), [{ id: `${k2}:0`, file: k2 }], name);
		assert.equal(store.rows.get(`a${ana}-${name}`)?.length, 2, `${name}: the other holder keeps both`);
	}
	assert.deepEqual(store.rows.get(`a${ben}-source-text-v1`)?.map((r) => r.id), ["t2"]);
	assert.equal(store.rows.get(`a${ana}-source-text-v1`)?.length, 2);
	assert.deepEqual(await holdersOf(db.client, FILE), [ana]);
	assert.deepEqual([...(await heldBy(db.client, "ben"))], [OTHER_FILE]);
	// Nothing more to release; a namespace the account never wrote to is not an error.
	assert.equal(await releaseUnreached(db.client, "ben", new Set([OTHER_FILE]), store.opts), 0);
	await withStoreAccountKey(storeAccountKey("dee"), () => clearFileHere(db.client, FILE, store.opts));
	// A removal the store refuses leaves the hold, to be tried on a later search.
	const refusing = { env: ENV, fetch: (async () => new Response("no", { status: 500 })) as typeof fetch };
	assert.equal(await releaseUnreached(db.client, "ana", new Set(), refusing), 0);
	assert.equal((await heldBy(db.client, "ana")).size, 2);
});

test("the session cookie is read once the environment is ready: any earlier, a new instance's first request names nobody", async () => {
	const { readSessionCookie, signSessionCookie } = await import("../lib/ghl/sso");
	const { prepareServerEnv } = await import("../lib/env/prepare");
	const before = { ...process.env };
	const build = globalThis as { __AE_BUILT_PUBLIC_ENV__?: Record<string, string> };
	try {
		process.env.GHL_SHARED_SECRET = "store-account-test-secret";
		process.env.PUBLIC_SUPABASE_URL = "https://new.supabase.co";
		const cookie = signSessionCookie("ana");
		// A new instance: the build knows the database's address, process.env does not yet.
		delete process.env.PUBLIC_SUPABASE_URL;
		build.__AE_BUILT_PUBLIC_ENV__ = { PUBLIC_SUPABASE_URL: "https://new.supabase.co" };
		assert.equal(readSessionCookie(cookie), null);
		prepareServerEnv(process.env, "https://site.test");
		assert.equal(readSessionCookie(cookie), "ana");
	} finally {
		delete build.__AE_BUILT_PUBLIC_ENV__;
		for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
		Object.assign(process.env, before);
	}
	const server = readFileSync("src/server.ts", "utf8");
	const answer = server.slice(server.indexOf("async function answer("), server.indexOf("async function route("));
	const order = [
		"prepareServerEnv(process.env, url.origin);",
		"await refreshSiteSettings();",
		"withSessionStoreAccount(request, () => route(request, url, ...rest));",
	].map((step) => answer.indexOf(step));
	assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `in this order: ${order.join(", ")}`);
	assert.equal(server.split("withSessionStoreAccount(request").length - 1, 1, "and nowhere earlier");
});

test("the access gate releases only on a whole, complete listing, and the request entry points set the account", () => {
	const gate = readFileSync("lib/source/store/gate.ts", "utf8");
	assert.match(gate, /if \(!opts\.pipelineId && !gaps\.length && !reach\.truncated && !released\.has\(reach\) && sourceStoreReady\(\)\)/);
	assert.match(readFileSync("src/server.ts", "utf8"), /return withSessionStoreAccount\(request, \(\) => route\(request, url, \.\.\.rest\)\);/);
	assert.match(readFileSync("lib/mcp/invoke-core.ts", "utf8"), /await withStoreAccount\(userId, async \(\) =>\s+tool\.handler\?\.\(args,/);
	// An agent's key has no session cookie: the MCP route and the fleet agent set the account around the tool themselves
	// (without it source_cards answered "a store request ... was made for no account" on the live site, 2026-12-22).
	assert.match(readFileSync("app/api/mcp/route.ts", "utf8"), /return withStoreAccount\(user\.userId, async \(\) =>\s+tool\.handler\?\.\(args,/);
	assert.match(readFileSync("lib/fleet/agent-exec.ts", "utf8"), /await withStoreAccount\(opts\.userId, async \(\) => tool\.handler\?\.\(args, ctx\)\)/);
	// Every direct run of a tool's handler is one of those three.
	for (const file of ["app/api/mcp/route.ts", "lib/fleet/agent-exec.ts", "lib/mcp/invoke-core.ts"]) {
		const src = readFileSync(file, "utf8");
		assert.equal(src.match(/tool\.handler\??\.?\(/g)?.length, src.match(/withStoreAccount\([^)]*, async \(\) =>\s*tool\.handler\?\.\(/g)?.length, file);
	}
	// The machines' job route runs the rest of its handler inside the job owner's account.
	const jobsRoute = readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(jobsRoute, /return typeof row\.user_id === "string" && row\.user_id \? withStoreAccount\(row\.user_id, rest\) : rest\(\);/);
	// The site's host (Cloudflare Workers) does not implement AsyncLocalStorage.enterWith: an account is set around a call, never entered.
	for (const file of ["app/api/worker/jobs/route.ts", "lib/source/store/account.ts", "lib/source/store/server-context.ts"]) {
		assert.doesNotMatch(readFileSync(file, "utf8").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ""), /enterWith|enterStoreAccount/, file);
	}
	assert.match(readFileSync("lib/source/store/turbopuffer.ts", "utf8"), /const own = resolveNamespace\(namespace\);[\s\S]{0,2000}\/v2\/namespaces\/\$\{own\}\$\{path\}/);
	// A script or a test that set one account writes for it alone.
	useStoreAccountForProcess("ana");
	assert.equal(currentStoreAccount(), ana);
	useStoreAccountForProcess(null);
	assert.equal(currentStoreAccount(), null);
});
