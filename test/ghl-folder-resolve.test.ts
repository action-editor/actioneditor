/**
 * A HighLevel failure is not an empty library. A rate limit used to read as
 * "this folder is gone" or "no folder exists", and the next step created one,
 * from a search as easily as from an upload. A folder is created only after a
 * listing that worked shows there is none, and a reader never creates one.
 *
 * Run with: pnpm exec tsx --test test/ghl-folder-resolve.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

process.env.PUBLIC_SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

const USER = "user-1";

type World = {
	cached: string | null;
	/** Status of the root folder listing (no parentId), or "network". */
	listing: number | "network";
	/** Status of the check on the cached folder (parentId set), or "network". */
	check?: number | "network";
	folders?: Array<{ id: string; name: string }>;
};

async function run<T>(world: World, fn: (mod: typeof import("../integrations/highlevel/shared-storage")) => Promise<T>) {
	const mod = await import("../integrations/highlevel/shared-storage");
	const log = { creates: 0, pointerWrites: [] as string[], leaseReleases: 0 };
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const real = globalThis.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = input instanceof Request ? input : null;
		const url = new URL(request ? request.url : String(input));
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
		if (url.host === "db.test") {
			if (method === "GET") return json([{ ghl_shared_folder_id: world.cached, ghl_folder_resolving_until: null }]);
			const raw = init?.body ?? (request ? await request.clone().text() : "{}");
			const body = JSON.parse(String(raw)) as Record<string, unknown>;
			if (typeof body.ghl_shared_folder_id === "string") log.pointerWrites.push(body.ghl_shared_folder_id);
			if (body.ghl_folder_resolving_until === null) log.leaseReleases++;
			return json({ id: USER });
		}
		if (method === "POST" && url.pathname.endsWith("/medias/folder")) {
			log.creates++;
			return json({ _id: "created", id: "created" });
		}
		const answer = url.searchParams.get("parentId") ? (world.check ?? 200) : world.listing;
		if (answer === "network") throw new TypeError("fetch failed");
		if (answer !== 200) return json({ message: "no" }, answer);
		return json({ files: url.searchParams.get("parentId") ? [] : (world.folders ?? []).map((f) => ({ ...f, type: "folder" })) });
	}) as typeof fetch;
	const warn = console.warn;
	console.warn = () => {};
	try {
		return { log, result: await fn(mod).then((value) => ({ value }), (error: Error) => ({ error })) };
	} finally {
		globalThis.fetch = real;
		console.warn = warn;
	}
}

const ensure = (mod: typeof import("../integrations/highlevel/shared-storage")) => mod.ensureGhlUserFolder("token", USER);

for (const failure of [429, 500, 503, 401, "network"] as const) {
	test(`a cached folder survives a ${failure} on the listing and on its check, and nothing is created`, async () => {
		const { log, result } = await run({ cached: "real", listing: failure, check: failure }, ensure);
		assert.deepEqual(result, { value: "real" });
		assert.equal(log.creates, 0);
		assert.deepEqual(log.pointerWrites, []);
	});

	test(`no cached folder and a ${failure} on the listing fails without creating one`, async () => {
		const { log, result } = await run({ cached: null, listing: failure }, ensure);
		assert.equal(log.creates, 0);
		assert.equal((result as { error: Error }).error?.name, "GhlFolderLookupError");
		assert.equal(log.leaseReleases, 1, "the lease is given back");
	});
}

test("a folder HighLevel says is gone is not recreated while the listing cannot confirm it", async () => {
	for (const gone of [404, 422]) {
		const { log, result } = await run({ cached: "stale", listing: 429, check: gone }, ensure);
		assert.equal(log.creates, 0);
		assert.equal((result as { error: Error }).error?.name, "GhlFolderLookupError");
	}
});

test("a working listing still corrects the pointer, and still creates a folder that really is missing", async () => {
	const moved = await run({ cached: "dup", listing: 200, folders: [{ id: "real", name: USER }] }, ensure);
	assert.deepEqual(moved.result, { value: "real" });
	assert.deepEqual(moved.log.pointerWrites, ["real"]);
	assert.equal(moved.log.creates, 0);

	const fresh = await run({ cached: null, listing: 200, folders: [{ id: "other", name: "someone-else" }] }, ensure);
	assert.equal(fresh.log.creates, 1);
	assert.deepEqual(fresh.result, { value: "created" });
	assert.deepEqual(fresh.log.pointerWrites, ["created"]);
});

test("a reader never creates a folder", async () => {
	const find = (mod: typeof import("../integrations/highlevel/shared-storage")) => mod.findGhlUserFolder("token", USER);
	const newUser = await run({ cached: null, listing: 200, folders: [] }, find);
	assert.deepEqual(newUser.result, { value: null });
	assert.equal(newUser.log.creates, 0);

	const limited = await run({ cached: "real", listing: 429 }, find);
	assert.deepEqual(limited.result, { value: "real" }, "a failed listing answers with the cached folder");
	assert.equal(limited.log.creates, 0);
	assert.deepEqual(limited.log.pointerWrites, []);

	const unknown = await run({ cached: null, listing: 429 }, find);
	assert.deepEqual(unknown.result, { value: null });
	assert.equal(unknown.log.creates, 0);

	const stale = await run({ cached: "stale", listing: 200, folders: [] }, find);
	assert.deepEqual(stale.result, { value: null }, "listing says none: nothing to read");
	assert.equal(stale.log.creates, 0);

	const corrected = await run({ cached: "dup", listing: 200, folders: [{ id: "real", name: USER }] }, find);
	assert.deepEqual(corrected.result, { value: "real" });
	assert.deepEqual(corrected.log.pointerWrites, ["real"]);
});

test("listing My Files, which search and access checks use, goes through the reader", () => {
	// The walk moved to HighLevel's own integrations/highlevel/shared-walk.ts (stage 6); access.ts uses it.
	const source = readFileSync(join(process.cwd(), "integrations/highlevel/shared-walk.ts"), "utf8");
	assert.match(source, /findGhlUserFolder/);
	assert.doesNotMatch(source, /ensureGhlUserFolder/);
});
