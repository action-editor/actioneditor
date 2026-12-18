/**
 * Browsing a person's own AI account, importing from it and starting a generation over HTTP
 * (lib/generators/provider-http.ts, lib/generators/import.ts), against a fake adapter: no vendor,
 * no database and no storage is called.
 *
 * What these hold in place: a list is only one the manifest declares; a missing key is 409
 * `not_connected`; every `ProviderError` code has one status and one sentence, and a refused key
 * marks the connection; a key never appears in an answer; an import is refused for a full
 * account, a file over the ceiling, and an address that is not https and public; a second import
 * of the same entry returns the first row without downloading again.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderDescriptor } from "../integrations/define";
import { importMime, importProviderItem, mediaTypeOfMime, type ProviderImportDeps, storeProviderFile } from "../lib/generators/import";
import { mapProviderError, PROVIDER_ERROR_STATUS, withoutSecrets } from "../lib/generators/provider-errors";
import {
	BROWSE_DEFAULT_LIMIT,
	BROWSE_MAX_LIMIT,
	browseLimit,
	handleProviderBrowse,
	handleProviderGenerate,
	handleProviderImport,
	handleProviderModels,
	type ProviderRouteDeps,
} from "../lib/generators/provider-http";
import {
	type GeneratorProvider,
	type ProviderBrowseRequest,
	ProviderError,
	type ProviderErrorCode,
	type ProviderGenRequest,
	type ProviderImportFile,
	type ProviderModel,
} from "../lib/generators/types";
import { requestPublicUrl } from "../lib/rss/public-url";
import { StorageFullError } from "../lib/storage/usage";

const KEY = "sk-live-0123456789abcdef";
const SECRETS = { apiKey: KEY };
const USER = "user-1";
const LIBRARY = "lib-1";

const DESCRIPTOR: ProviderDescriptor = {
	capabilities: ["account.browse", "video.generate"],
	credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
	keysUrl: "https://vendor.example/keys",
	credentialScope: "user",
	outputPolicy: { trainingExcluded: true, reason: "test", aiDisclosure: true },
	browse: [
		{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false, searchable: true },
		{ kind: "voices", label: "Voices", media: "audio", importable: false, pickable: true },
	],
};

const MODEL: ProviderModel = { id: "talk-1", label: "Talking video", output: "video", fields: [{ key: "script", label: "Script", type: "textarea", required: true }] };

interface FakeAdapter extends GeneratorProvider {
	calls: { browse: ProviderBrowseRequest[]; resolveImport: number; submit: number; estimate: number };
}

function fakeAdapter(over: Partial<GeneratorProvider> = {}): FakeAdapter {
	const calls = { browse: [] as ProviderBrowseRequest[], resolveImport: 0, submit: 0, estimate: 0 };
	return {
		id: "fake",
		calls,
		verify: async () => ({}),
		browse: async (req) => {
			calls.browse.push(req);
			return { items: [{ id: "v1", kind: req.kind, name: "One", thumbnailUrl: "https://cdn.vendor.example/t.jpg" }], nextCursor: "next" };
		},
		resolveImport: async (item): Promise<ProviderImportFile> => {
			calls.resolveImport++;
			return { url: `https://files.vendor.example/${item.id}.mp4`, mime: "video/mp4", name: "My clip.mp4", durationSec: 12, width: 1280, height: 720 };
		},
		models: async () => [MODEL],
		validate: (req: ProviderGenRequest) => (typeof req.input.script === "string" && req.input.script ? null : "Write a script first."),
		estimateCost: async () => {
			calls.estimate++;
			return { amount: 3, unit: "credits" };
		},
		submit: async () => {
			calls.submit++;
			return { requestId: "r1" };
		},
		poll: async () => ({ state: "running" }),
		...over,
	};
}

type Row = Record<string, unknown>;

/** The few PostgREST calls the import makes, over arrays. */
function fakeDb(seed: { folders?: Row[]; items?: Row[] } = {}) {
	const tables: Record<string, Row[]> = {
		users: [{ id: USER, library_id: LIBRARY }],
		library_folders: seed.folders ?? [],
		library_items: seed.items ?? [],
	};
	let nextId = 1;
	const from = (name: string) => {
		const filters: ((r: Row) => boolean)[] = [];
		let inserting: Row | null = null;
		let limit = Number.POSITIVE_INFINITY;
		const run = () => {
			if (inserting) {
				const row = { id: `${name}-${nextId++}`, created_at: new Date().toISOString(), ...inserting };
				tables[name].push(row);
				return [row];
			}
			return tables[name].filter((r) => filters.every((f) => f(r))).slice(0, limit);
		};
		const q = {
			select: () => q,
			insert: (row: Row) => {
				inserting = row;
				return q;
			},
			update: () => q,
			eq: (k: string, v: unknown) => {
				filters.push((r) => r[k] === v);
				return q;
			},
			is: (k: string, v: unknown) => {
				filters.push((r) => (r[k] ?? null) === v);
				return q;
			},
			contains: (k: string, v: Row) => {
				filters.push((r) => Object.entries(v).every(([kk, vv]) => (r[k] as Row | undefined)?.[kk] === vv));
				return q;
			},
			order: () => q,
			limit: (n: number) => {
				limit = n;
				return q;
			},
			single: async () => {
				const rows = run();
				return rows[0] ? { data: rows[0], error: null } : { data: null, error: { message: "no rows" } };
			},
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			then: (resolve: (v: { data: Row[]; error: null }) => unknown) => Promise.resolve({ data: run(), error: null }).then(resolve),
		};
		return q;
	};
	return { tables, client: { from } as never };
}

function routeDeps(adapter: GeneratorProvider, over: Partial<ProviderRouteDeps> = {}) {
	const marked: string[] = [];
	const deps: ProviderRouteDeps = {
		supabase: {} as never,
		generatorProvider: (id) => (id === "fake" ? adapter : null),
		describe: (id) => (id === "fake" ? { label: "Fake AI", descriptor: DESCRIPTOR } : null),
		getProviderSecrets: async () => SECRETS,
		markProviderNeedsReconnect: async (_s, userId, provider) => {
			marked.push(`${userId}:${provider}`);
		},
		...over,
	};
	return { deps, marked };
}

const get = (path: string) => new Request(`https://app.example${path}`);
const post = (path: string, body: unknown) =>
	new Request(`https://app.example${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// ── Browse ───────────────────────────────────────────────────────────────────

test("browse: no session is 401, an unknown provider 404, no key 409 not_connected", async () => {
	const adapter = fakeAdapter();
	const { deps } = routeDeps(adapter);
	const noSession = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos"), "fake", null, deps);
	assert.equal(noSession.status, 401);
	assert.equal(noSession.headers.get("cache-control"), "no-store");

	const unknown = await handleProviderBrowse(get("/api/providers/nope/browse?kind=videos"), "nope", USER, deps);
	assert.equal(unknown.status, 404);
	assert.equal((await unknown.json()).code, "unknown_provider");

	const { deps: noKey } = routeDeps(adapter, { getProviderSecrets: async () => null });
	const notConnected = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos"), "fake", USER, noKey);
	assert.equal(notConnected.status, 409);
	assert.equal((await notConnected.json()).code, "not_connected");
	assert.equal(adapter.calls.browse.length, 0, "the vendor is not asked without a key");
});

test("browse: a kind the manifest does not list is refused before the vendor is asked", async () => {
	const adapter = fakeAdapter();
	const { deps } = routeDeps(adapter);
	for (const kind of ["", "templates", "videos;drop"]) {
		const res = await handleProviderBrowse(get(`/api/providers/fake/browse?kind=${encodeURIComponent(kind)}`), "fake", USER, deps);
		assert.equal(res.status, 400, kind);
		assert.equal((await res.json()).code, "unknown_kind");
	}
	assert.equal(adapter.calls.browse.length, 0);
});

test("browse: limit is capped, the query goes only to a searchable list, the page carries no key", async () => {
	assert.equal(browseLimit(null), BROWSE_DEFAULT_LIMIT);
	assert.equal(browseLimit("abc"), BROWSE_DEFAULT_LIMIT);
	assert.equal(browseLimit("0"), 1);
	assert.equal(browseLimit("99999"), BROWSE_MAX_LIMIT);

	const adapter = fakeAdapter();
	const { deps } = routeDeps(adapter);
	const res = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos&limit=5000&q=cat&cursor=abc&parentId=g1"), "fake", USER, deps);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.deepEqual(adapter.calls.browse[0], { kind: "videos", limit: BROWSE_MAX_LIMIT, cursor: "abc", parentId: "g1", query: "cat" });
	const text = await res.text();
	assert.ok(!text.includes(KEY));
	assert.deepEqual(JSON.parse(text), { items: [{ id: "v1", kind: "videos", name: "One", thumbnailUrl: "https://cdn.vendor.example/t.jpg" }], nextCursor: "next" });

	await handleProviderBrowse(get("/api/providers/fake/browse?kind=voices&q=cat"), "fake", USER, deps);
	assert.equal(adapter.calls.browse[1].query, undefined, "voices is not searchable");
	assert.equal(adapter.calls.browse[1].limit, BROWSE_DEFAULT_LIMIT);
});

test("browse: an address that is not https never reaches the page", async () => {
	const adapter = fakeAdapter({
		browse: async () => ({
			items: [{ id: "a", kind: "videos", name: "A", thumbnailUrl: "javascript:alert(1)", previewUrl: "http://plain.example/p.mp4", mediaUrl: "https://ok.example/m.mp4" }],
		}),
	});
	const { deps } = routeDeps(adapter);
	const res = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos"), "fake", USER, deps);
	assert.deepEqual(await res.json(), { items: [{ id: "a", kind: "videos", name: "A", mediaUrl: "https://ok.example/m.mp4" }] });
});

test("every ProviderError code has one status and a sentence; a refused key marks the connection", async () => {
	const expected: Record<ProviderErrorCode, number> = {
		bad_key: 409,
		no_credit: 402,
		invalid_request: 400,
		not_found: 404,
		rate_limited: 429,
		unavailable: 503,
		unsupported: 400,
	};
	assert.deepEqual(PROVIDER_ERROR_STATUS, expected);
	for (const code of Object.keys(expected) as ProviderErrorCode[]) {
		const adapter = fakeAdapter({
			browse: async () => {
				throw new ProviderError(code, `vendor said no to ${KEY}`, 418);
			},
		});
		const { deps, marked } = routeDeps(adapter);
		const res = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos"), "fake", USER, deps);
		assert.equal(res.status, expected[code], code);
		const text = await res.text();
		assert.ok(!text.includes(KEY), `${code}: the key is not echoed`);
		const body = JSON.parse(text);
		assert.equal(body.code, code);
		assert.ok(typeof body.error === "string" && body.error.length > 0);
		assert.deepEqual(marked, code === "bad_key" ? [`${USER}:fake`] : [], code);
	}
});

test("something that is not a ProviderError is 502 and never quoted", async () => {
	const adapter = fakeAdapter({
		browse: async () => {
			throw new Error(`socket hang up with Authorization: ${KEY}`);
		},
	});
	const { deps, marked } = routeDeps(adapter);
	const res = await handleProviderBrowse(get("/api/providers/fake/browse?kind=videos"), "fake", USER, deps);
	assert.equal(res.status, 502);
	const body = await res.json();
	assert.equal(body.code, "provider_error");
	assert.ok(!JSON.stringify(body).includes("socket"));
	assert.deepEqual(marked, []);

	assert.equal(withoutSecrets(`bad ${KEY} here`, SECRETS), "bad … here");
	assert.equal(mapProviderError(new ProviderError("invalid_request", `prompt too long (${KEY})`), "Fake AI", SECRETS).message, "prompt too long (…)");
	assert.equal(mapProviderError(new ProviderError("bad_key", "401 Unauthorized"), "Fake AI").message, "Fake AI refused your key. Connect it again in Settings.");
});

// ── Models and generate ──────────────────────────────────────────────────────

test("models: the adapter's list, or the mapped failure", async () => {
	const { deps } = routeDeps(fakeAdapter());
	const res = await handleProviderModels("fake", USER, deps);
	assert.deepEqual(await res.json(), { models: [MODEL] });

	const { deps: down } = routeDeps(
		fakeAdapter({
			models: async () => {
				throw new ProviderError("unavailable", "timeout");
			},
		}),
	);
	assert.equal((await handleProviderModels("fake", USER, down)).status, 503);
});

test("generate: the account is the session's, a body with no model is refused, each refusal has its status", async () => {
	const adapter = fakeAdapter();
	const started: Array<Record<string, unknown>> = [];
	const { deps } = routeDeps(adapter, {
		startExternalJob: async (input) => {
			started.push({ userId: input.userId, provider: input.provider, request: input.request, idempotencyKey: input.idempotencyKey });
			return { ok: true, jobId: "job-1", requestId: "r1", status: "running" };
		},
	});
	const bad = await handleProviderGenerate(post("/api/providers/fake/generate", { input: {} }), "fake", USER, deps);
	assert.equal(bad.status, 400);
	assert.equal(started.length, 0);

	const ok = await handleProviderGenerate(
		post("/api/providers/fake/generate", { model: "talk-1", input: { script: "hi" }, idempotencyKey: "k1", userId: "someone-else" }),
		"fake",
		USER,
		deps,
	);
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), { ok: true, jobId: "job-1", requestId: "r1", status: "running" });
	assert.deepEqual(started, [{ userId: USER, provider: "fake", request: { model: "talk-1", input: { script: "hi" } }, idempotencyKey: "k1" }]);

	const statuses = { not_connected: 409, unknown_provider: 404, invalid_request: 400, refused: 422, provider_error: 502 } as const;
	for (const [code, status] of Object.entries(statuses)) {
		const { deps: failing } = routeDeps(adapter, { startExternalJob: async () => ({ ok: false, code: code as keyof typeof statuses, message: "No." }) });
		const res = await handleProviderGenerate(post("/api/providers/fake/generate", { model: "talk-1", input: {} }), "fake", USER, failing);
		assert.equal(res.status, status, code);
		assert.deepEqual(await res.json(), { ok: false, code, message: "No.", error: "No." });
	}
});

test("generate ?estimate=1 validates and prices, and submits nothing", async () => {
	const adapter = fakeAdapter();
	let started = 0;
	const { deps } = routeDeps(adapter, {
		startExternalJob: async () => {
			started++;
			return { ok: true, jobId: "j", requestId: "r", status: "running" };
		},
	});
	const res = await handleProviderGenerate(post("/api/providers/fake/generate?estimate=1", { model: "talk-1", input: { script: "hi" } }), "fake", USER, deps);
	assert.deepEqual(await res.json(), { ok: true, estimate: { amount: 3, unit: "credits" } });

	const invalid = await handleProviderGenerate(post("/api/providers/fake/generate?estimate=1", { model: "talk-1", input: {} }), "fake", USER, deps);
	assert.equal(invalid.status, 400);
	assert.equal((await invalid.json()).error, "Write a script first.");

	const noModel = await handleProviderGenerate(post("/api/providers/fake/generate?estimate=1", { model: "nope", input: {} }), "fake", USER, deps);
	assert.equal(noModel.status, 400);

	const { deps: unpriced } = routeDeps(fakeAdapter({ estimateCost: undefined }));
	const none = await handleProviderGenerate(post("/api/providers/fake/generate?estimate=1", { model: "talk-1", input: { script: "hi" } }), "fake", USER, unpriced);
	assert.deepEqual(await none.json(), { ok: true, estimate: null });

	assert.equal(started, 0);
	assert.equal(adapter.calls.submit, 0);
});

// ── The import route ─────────────────────────────────────────────────────────

test("import route: only an importable list of the manifest; each refusal has its status", async () => {
	const adapter = fakeAdapter();
	let asked = 0;
	const { deps } = routeDeps(adapter, {
		importProviderItem: async () => {
			asked++;
			return { ok: true, file: { mediaId: "m1", url: "https://store.example/a.mp4", name: "A", mediaType: "video", mime: "video/mp4" }, alreadyImported: false };
		},
	});
	const voices = await handleProviderImport(post("/api/providers/fake/import", { kind: "voices", id: "x" }), "fake", USER, deps);
	assert.equal(voices.status, 400);
	assert.equal((await voices.json()).code, "not_importable");
	const unknown = await handleProviderImport(post("/api/providers/fake/import", { kind: "files", id: "x" }), "fake", USER, deps);
	assert.equal((await unknown.json()).code, "unknown_kind");
	const noId = await handleProviderImport(post("/api/providers/fake/import", { kind: "videos" }), "fake", USER, deps);
	assert.equal(noId.status, 400);
	assert.equal(asked, 0);

	const ok = await handleProviderImport(post("/api/providers/fake/import", { kind: "videos", id: "v1" }), "fake", USER, deps);
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).file.mediaId, "m1");

	const statuses = { not_connected: 409, unknown_provider: 404, not_importable: 400, storage_full: 413, too_large: 413, provider_error: 502, failed: 500 } as const;
	for (const [code, status] of Object.entries(statuses)) {
		const { deps: failing } = routeDeps(adapter, { importProviderItem: async () => ({ ok: false, code: code as keyof typeof statuses, message: "No." }) });
		const res = await handleProviderImport(post("/api/providers/fake/import", { kind: "videos", id: "v1" }), "fake", USER, failing);
		assert.equal(res.status, status, code);
		assert.deepEqual(await res.json(), { ok: false, code, message: "No.", error: "No." });
	}
	const { deps: rateLimited } = routeDeps(adapter, {
		importProviderItem: async () => ({ ok: false, code: "provider_error", message: "Slow down.", providerCode: "rate_limited" }),
	});
	assert.equal((await handleProviderImport(post("/api/providers/fake/import", { kind: "videos", id: "v1" }), "fake", USER, rateLimited)).status, 429);
});

// ── The import itself ────────────────────────────────────────────────────────

const BYTES = new Uint8Array(2048).fill(7);

function importDeps(adapter: GeneratorProvider, over: Partial<ProviderImportDeps> = {}) {
	const seen = {
		requests: [] as Array<{ url: string; headers?: Record<string, string> }>,
		uploads: [] as Array<{ filename: string; contentType: string; size: number; checkRoom?: boolean; ledgerKind?: string }>,
		stamps: [] as Array<Record<string, unknown>>,
		marked: [] as string[],
	};
	const deps: ProviderImportDeps = {
		generatorProvider: (id) => (id === "fake" ? adapter : null),
		providerLabel: () => "Fake AI",
		getProviderSecrets: async () => SECRETS,
		markProviderNeedsReconnect: async (_s, userId, provider) => {
			seen.marked.push(`${userId}:${provider}`);
		},
		// The vendor's file host answers from here; every other address goes through the real check.
		requestPublicUrl: async (raw, init) => {
			const url = new URL(String(raw));
			seen.requests.push({ url: url.toString(), headers: init?.headers });
			if (url.hostname === "files.vendor.example") {
				return new Response(BYTES, { headers: { "content-type": "video/mp4", "content-length": String(BYTES.byteLength) } });
			}
			return requestPublicUrl(raw, init);
		},
		uploadForUser: async (p) => {
			seen.uploads.push({ filename: p.filename, contentType: p.contentType, size: p.bytes.byteLength, checkRoom: p.checkRoom, ledgerKind: p.ledgerKind });
			return { url: `https://store.example/${p.filename}`, storage: "supabase" };
		},
		recordProvenance: async (_s, stamp) => {
			seen.stamps.push({ ...stamp });
			return { id: "prov-1", trainingExcluded: true };
		},
		...over,
	};
	return { deps, seen };
}

test("import: the file is copied, stamped and filed in the provider's folder; a second import returns the same row", async () => {
	const adapter = fakeAdapter();
	const db = fakeDb();
	const { deps, seen } = importDeps(adapter);
	const first = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
	assert.ok(first.ok, JSON.stringify(first));
	assert.equal(first.alreadyImported, false);
	assert.equal(first.file.mediaType, "video");
	assert.equal(first.file.mime, "video/mp4");
	assert.equal(first.file.name, "My clip.mp4");

	assert.deepEqual(db.tables.library_folders.map((f) => [f.name, f.parent_id, f.library_id]), [["Fake AI", null, LIBRARY]]);
	const row = db.tables.library_items[0];
	assert.equal(row.library_id, LIBRARY);
	assert.equal(row.user_id, USER);
	assert.equal(row.folder_id, db.tables.library_folders[0].id);
	assert.equal(row.media_type, "video");
	assert.equal(row.duration_seconds, 12);
	assert.equal(row.file_size, BYTES.byteLength);
	const meta = row.source_meta as Record<string, unknown>;
	assert.equal(meta.providerItem, "fake:videos:v1");
	assert.equal(meta.generated, true);
	assert.ok(!JSON.stringify(row).includes("files.vendor.example"), "the vendor's address is not kept");
	assert.ok(!JSON.stringify(row).includes(KEY));

	assert.equal(seen.uploads.length, 1);
	assert.equal(seen.uploads[0].checkRoom, true, "the storage cap is checked");
	assert.equal(seen.uploads[0].ledgerKind, "generated");
	assert.match(seen.uploads[0].filename, /^my-clip-\d+\.mp4$/);
	assert.equal(seen.stamps.length, 1);
	assert.equal(seen.stamps[0].provider, "fake");
	assert.equal(seen.stamps[0].userId, USER);
	assert.equal(seen.stamps[0].storageRef, row.url);
	assert.match(String(seen.stamps[0].contentSha256), /^[0-9a-f]{64}$/);

	const second = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
	assert.ok(second.ok);
	assert.equal(second.alreadyImported, true);
	assert.equal(second.file.mediaId, first.file.mediaId);
	assert.equal(adapter.calls.resolveImport, 1, "the vendor is not asked again");
	assert.equal(seen.uploads.length, 1);
	assert.equal(db.tables.library_items.length, 1);

	const other = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v2" }, deps);
	assert.ok(other.ok && !other.alreadyImported);
	assert.equal(db.tables.library_folders.length, 1, "the provider's folder is made once");
});

test("import: a folder of the library is used when named; another library's folder is refused", async () => {
	const db = fakeDb({ folders: [{ id: "mine", library_id: LIBRARY, name: "Ads", parent_id: null }, { id: "theirs", library_id: "lib-2", name: "X", parent_id: null }] });
	const { deps, seen } = importDeps(fakeAdapter());
	const ok = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1", folderId: "mine" }, deps);
	assert.ok(ok.ok);
	assert.equal(db.tables.library_items[0].folder_id, "mine");
	const no = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v9", folderId: "theirs" }, deps);
	assert.deepEqual([no.ok, !no.ok && no.code], [false, "failed"]);
	assert.equal(seen.uploads.length, 1);
});

test("import: unknown provider, no key, and a key the vendor refuses", async () => {
	const db = fakeDb();
	const adapter = fakeAdapter();
	const { deps } = importDeps(adapter);
	const unknown = await importProviderItem({ supabase: db.client, userId: USER, provider: "nope", kind: "videos", id: "v1" }, deps);
	assert.equal(!unknown.ok && unknown.code, "unknown_provider");

	const { deps: noKey } = importDeps(adapter, { getProviderSecrets: async () => null });
	const notConnected = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, noKey);
	assert.equal(!notConnected.ok && notConnected.code, "not_connected");
	assert.equal(adapter.calls.resolveImport, 0);

	const refusing = fakeAdapter({
		resolveImport: async () => {
			throw new ProviderError("bad_key", `key ${KEY} revoked`);
		},
	});
	const { deps: badKey, seen } = importDeps(refusing);
	const res = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, badKey);
	assert.ok(!res.ok);
	assert.equal(res.code, "provider_error");
	assert.equal(res.providerCode, "bad_key");
	assert.ok(!res.message.includes(KEY));
	assert.deepEqual(seen.marked, [`${USER}:fake`]);
	assert.equal(db.tables.library_items.length, 0);
});

test("import: a full account is refused with storage_full and gets no row", async () => {
	const db = fakeDb();
	const { deps, seen } = importDeps(fakeAdapter(), {
		uploadForUser: async () => {
			throw new StorageFullError(500 * 1024 * 1024, 500 * 1024 * 1024);
		},
	});
	const res = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
	assert.ok(!res.ok);
	assert.equal(res.code, "storage_full");
	assert.match(res.message, /Storage is full/);
	assert.equal(db.tables.library_items.length, 0);
	assert.equal(seen.stamps.length, 0);
});

test("import: an address that is not https, or not public, is refused and nothing is stored", async () => {
	const refused = [
		"http://files.vendor.example/a.mp4",
		"https://10.0.0.5/a.mp4",
		"https://127.0.0.1/a.mp4",
		"https://169.254.169.254/latest/meta-data/",
		"https://[::1]/a.mp4",
		"https://localhost/a.mp4",
		"https://user:pass@8.8.8.8/a.mp4",
		"ftp://files.vendor.example/a.mp4",
		"file:///etc/passwd",
		"not a url",
	];
	for (const url of refused) {
		const db = fakeDb();
		const { deps, seen } = importDeps(fakeAdapter());
		const res = await storeProviderFile({ supabase: db.client, userId: USER, provider: "fake", file: { url, mime: "video/mp4", name: "a.mp4" } }, deps);
		assert.ok(!res.ok, url);
		assert.equal(res.code, "not_importable", url);
		assert.equal(seen.uploads.length, 0, url);
		assert.equal(db.tables.library_items.length, 0, url);
	}
});

test("import: a redirect is checked like the first address, and the adapter's headers stay with its host", async () => {
	const hops: Array<{ url: string; headers?: Record<string, string> }> = [];
	const redirecting = (to: string): ProviderImportDeps["requestPublicUrl"] => async (raw, init) => {
		const url = new URL(String(raw));
		hops.push({ url: url.toString(), headers: init?.headers });
		if (url.hostname === "api.vendor.example") return new Response(null, { status: 302, headers: { location: to } });
		if (url.hostname === "cdn.vendor.example") return new Response(BYTES, { headers: { "content-type": "video/mp4" } });
		return requestPublicUrl(raw, init);
	};
	const file: ProviderImportFile = { url: "https://api.vendor.example/file/1", mime: "video/mp4", name: "a", headers: { "x-api-key": KEY } };

	for (const to of ["https://192.168.1.10/a.mp4", "http://cdn.vendor.example/a.mp4"]) {
		const db = fakeDb();
		const { deps, seen } = importDeps(fakeAdapter(), { requestPublicUrl: redirecting(to) });
		const res = await storeProviderFile({ supabase: db.client, userId: USER, provider: "fake", file }, deps);
		assert.equal(!res.ok && res.code, "not_importable", to);
		assert.equal(seen.uploads.length, 0);
	}

	hops.length = 0;
	const db = fakeDb();
	const { deps } = importDeps(fakeAdapter(), { requestPublicUrl: redirecting("https://cdn.vendor.example/a.mp4") });
	const ok = await storeProviderFile({ supabase: db.client, userId: USER, provider: "fake", file, jobId: "job-1", model: "talk-1" }, deps);
	assert.ok(ok.ok, JSON.stringify(ok));
	assert.deepEqual(hops, [
		{ url: "https://api.vendor.example/file/1", headers: { "x-api-key": KEY } },
		{ url: "https://cdn.vendor.example/a.mp4", headers: undefined },
	]);
	const meta = db.tables.library_items[0].source_meta as Record<string, unknown>;
	assert.equal(meta.providerJobId, "job-1");
	assert.equal(meta.providerItem, undefined, "a job's file is not a browse entry");
});

test("import: a file over the ceiling is refused, by its declared size or by the bytes counted", async () => {
	const declared: ProviderImportDeps["requestPublicUrl"] = async () =>
		new Response(new Uint8Array(10), { headers: { "content-type": "video/mp4", "content-length": "999999999" } });
	let pulled = 0;
	const undeclared: ProviderImportDeps["requestPublicUrl"] = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled++;
					controller.enqueue(new Uint8Array(400));
				},
			}),
			{ headers: { "content-type": "video/mp4" } },
		);
	for (const request of [declared, undeclared]) {
		const db = fakeDb();
		const { deps, seen } = importDeps(fakeAdapter(), { requestPublicUrl: request, maxBytes: 1024 });
		const res = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
		assert.ok(!res.ok);
		assert.equal(res.code, "too_large");
		assert.equal(seen.uploads.length, 0);
		assert.equal(db.tables.library_items.length, 0);
	}
	assert.ok(pulled < 10, "the endless body was dropped once it passed the ceiling");
});

test("import: a file that could not be stamped gets no library row", async () => {
	for (const recordProvenance of [
		async () => null,
		async () => {
			throw new Error("no table");
		},
	] as ProviderImportDeps["recordProvenance"][]) {
		const db = fakeDb();
		const { deps } = importDeps(fakeAdapter(), { recordProvenance });
		const res = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
		assert.equal(!res.ok && res.code, "failed");
		assert.equal(db.tables.library_items.length, 0);
	}
});

test("the media type comes from the mime; a file that is none of the three is not importable", async () => {
	assert.equal(mediaTypeOfMime("image/png"), "image");
	assert.equal(mediaTypeOfMime("video/mp4; codecs=avc1"), "video");
	assert.equal(mediaTypeOfMime("audio/mpeg"), "audio");
	assert.equal(mediaTypeOfMime("image/svg+xml"), null);
	assert.equal(mediaTypeOfMime("application/zip"), null);
	assert.equal(importMime({ mime: "application/octet-stream", name: "voice", url: "https://x.example/a" }, "audio/mpeg"), "audio/mpeg");
	assert.equal(importMime({ mime: "", name: "still.PNG", url: "https://x.example/a" }, "binary/octet-stream"), "image/png");
	assert.equal(importMime({ mime: "", name: "thing", url: "https://x.example/a/b.webm?sig=1" }, null), "video/webm");
	assert.equal(importMime({ mime: "application/pdf", name: "doc.pdf", url: "https://x.example/doc.pdf" }, "application/pdf"), null);

	const db = fakeDb();
	const adapter = fakeAdapter({ resolveImport: async () => ({ url: "https://files.vendor.example/doc", mime: "application/pdf", name: "doc.pdf" }) });
	const { deps, seen } = importDeps(adapter, {
		requestPublicUrl: async () => new Response(BYTES, { headers: { "content-type": "application/pdf" } }),
	});
	const res = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "v1" }, deps);
	assert.equal(!res.ok && res.code, "not_importable");
	assert.equal(seen.uploads.length, 0);

	const audio = fakeAdapter({ resolveImport: async () => ({ url: "https://files.vendor.example/v", mime: "audio/mpeg", name: "Voice sample" }) });
	const { deps: audioDeps } = importDeps(audio);
	const ok = await importProviderItem({ supabase: db.client, userId: USER, provider: "fake", kind: "videos", id: "a1" }, audioDeps);
	assert.ok(ok.ok);
	assert.equal(ok.file.mediaType, "audio");
	assert.equal(db.tables.library_items[0].media_type, "audio");
});
