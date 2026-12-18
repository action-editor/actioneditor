/**
 * An editor upload to My Files gets its row in the account library.
 *
 * recording-persist.ts posts each upload it makes (a file from this computer,
 * a recorder take) to the account library, POST /api/library/media, whose row
 * in library_items is what My Library lists, what the agent's "project" folder
 * and its folder-add read, and what a transcript or a clip analysis of the file
 * hangs on. It labelled a My Files upload "app-storage" (since 73655761e,
 * 2026-05-18; a recorder take sent to a chosen My Files folder since 92b848300,
 * 2026-08-24). Neither the route (lib/library-media/items.ts) nor the table's
 * check (library_items_source_check, supabase/schema.sql)
 * takes that value, so the route answered 400 and the file had no row. The
 * file itself, and the storage ledger that counts it, were not affected.
 *
 * My Files is the shared HighLevel location: its row is "ghl" with the
 * HighLevel file id, as the recorder page, upload links and media access record
 * one. While HighLevel is failing, or for a type it does not take, the file is
 * in Supabase, and its row says "supabase".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaTable } from "./helpers/schema-sql";


// biome-ignore lint/suspicious/noExplicitAny: request bodies are read deep in the checks.
type Json = Record<string, any>;

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const TARGET_URL = "/api/editor/shared-ghl-upload-target";
const LEDGER_URL = "/api/editor/record-direct-upload";
const LIBRARY_URL = "/api/library/media";
// Our own relay: the browser is never given HighLevel's address or a token.
const GHL_UPLOAD = "/api/ghl/media/upload";
const SIGNED_PUT = "https://supabase.test/storage/v1/object/upload/sign/post-media/user-1/my-files/take.mp4?token=t";
const PUBLIC_URL = "https://supabase.test/storage/v1/object/public/post-media/user-1/my-files/take.mp4";

/** The values the route takes for a field, read from its own check. */
function routeTakes(field: "source" | "media_type"): Set<string> {
	const route = read("lib/library-media/items.ts");
	const list = new RegExp(`if \\(!\\[([^\\]]+)\\]\\.includes\\(${field}\\)\\)`).exec(route)?.[1];
	assert.ok(list, `the route checks ${field}`);
	return new Set([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
}

/** The values the table's check takes for `source`. */
function tableTakes(): Set<string> {
	const sql = schemaTable("library_items");
	const list = /CONSTRAINT "library_items_source_check" CHECK \(\("source" = ANY \(ARRAY\[([^\]]+)\]\)\)\)/.exec(sql)?.[1];
	assert.ok(list, "the table checks source");
	return new Set([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]));
}

/** The route as far as these rows go: the same checks, and a 400 for a value it does not take. */
function libraryRoute(body: Json): Response {
	const ok =
		routeTakes("source").has(body.source) &&
		tableTakes().has(body.source) &&
		routeTakes("media_type").has(body.media_type) &&
		typeof body.url === "string" &&
		body.url.length > 0;
	return ok
		? new Response(JSON.stringify({ item: { id: "row-1" } }), { status: 201 })
		: new Response(JSON.stringify({ error: "source must be one of: supabase, ghl, box, url" }), { status: 400 });
}

interface Call {
	url: string;
	method: string;
	body: Json | null;
	status?: number;
}

/** The network: `target` is what the upload target answers. */
function network(target: Json) {
	const calls: Call[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Json) : null;
		const call: Call = { url, method, body };
		calls.push(call);
		const answer = (): Response => {
			if (url.includes(TARGET_URL)) return new Response(JSON.stringify(target), { status: 200 });
			if (url.startsWith(GHL_UPLOAD)) return new Response(JSON.stringify({ fileId: "ghl-file-1", url: "https://assets.test/take.mp4" }));
			if (url === SIGNED_PUT) return new Response(null, { status: 200 });
			if (url.includes(LEDGER_URL)) return new Response("{}", { status: 200 });
			if (url.includes(LIBRARY_URL) && method === "POST") return libraryRoute(body ?? {});
			return new Response("unexpected route", { status: 500 });
		};
		const res = answer();
		call.status = res.status;
		return res;
	}) as typeof fetch;
	return {
		calls,
		restore: () => {
			globalThis.fetch = original;
		},
		posts: (part: string) => calls.filter((c) => c.method === "POST" && c.url.includes(part)),
	};
}

/** An account's editor: the host publishes the account library's URL. */
function asAccountEditor(): void {
	(globalThis as unknown as Record<string, unknown>).window = {
		__mediaEditorCloudSources: {
			projectMediaUrl: LIBRARY_URL,
			ghlLocationsUrl: null,
			sharedGhlUploadUrl: null,
		},
	};
}

const take = () => new Blob([new Uint8Array(2048)], { type: "video/mp4" });

async function quietly<T>(run: () => Promise<T>): Promise<T> {
	const kept = { log: console.log, warn: console.warn };
	console.log = console.warn = () => {};
	try {
		return await run();
	} finally {
		Object.assign(console, kept);
	}
}

test("a file uploaded to My Files in HighLevel gets a row the library takes", async () => {
	const { uploadAndPersistRecording } = await import("../packages/actioneditor-editor/services/recording-persist");
	asAccountEditor();
	const net = network({ upload_url: `${GHL_UPLOAD}?ticket=t`, folder_id: "f-1", location_id: "loc-1" });
	try {
		const url = await quietly(() => uploadAndPersistRecording({ blob: take(), filename: "take.mp4", contentType: "video/mp4" }));
		assert.equal(url, "https://assets.test/take.mp4");
		const rows = net.posts(LIBRARY_URL);
		assert.equal(rows.length, 1, "one row");
		assert.equal(rows[0].status, 201, "and the library takes it");
		assert.equal(rows[0].body?.source, "ghl", "recorded as the shared HighLevel location it is in");
		assert.equal(rows[0].body?.source_id, "ghl-file-1", "with the HighLevel file id");
		assert.equal(rows[0].body?.media_type, "video");
		assert.equal(rows[0].body?.url, url);
	} finally {
		net.restore();
	}
});

test("every source an upload is recorded under is one the route and the table take", async () => {
	const { PROVIDER_SOURCE } = await import("../packages/actioneditor-editor/services/recording-persist");
	const route = routeTakes("source");
	const table = tableTakes();
	// The table may still take a source the route no longer does ("box", for rows from before Box was removed).
	for (const source of route) assert.ok(table.has(source), `the table takes "${source}", which the route takes`);
	for (const [provider, source] of Object.entries(PROVIDER_SOURCE)) {
		assert.ok(route.has(source), `${provider} is recorded as "${source}", which the library takes`);
	}
	assert.equal(PROVIDER_SOURCE.SharedStorage, "ghl", "a recorder take sent to a My Files folder");
	const persist = read("packages/actioneditor-editor/services/recording-persist.ts");
	assert.ok(
		persist.includes("source: PROVIDER_SOURCE[provider]"),
		"a take is recorded under the source it was filed in",
	);
	assert.ok(!persist.includes('"app-storage" |'), "the refused value is not among the labels");
});
