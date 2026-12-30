/**
 * File identity where the app makes a second address for the same bytes
 * (lib/source/identity-write.ts and its callers): a HighLevel move,
 * a link import, template re-hosting, and an upload's measurement through the
 * storage ledger.
 *
 * With SOURCE_IDENTITY_WRITE on, a copy joins its original's file before the
 * references are rewritten. The database here moves what was made from an id
 * on `replace_storage_ref_column`, as the real rewrite does, so a join after
 * it answers conflict. An old address stops naming its file once it holds
 * nothing, and an identity failure leaves the action's result as it was.
 * With the flag off, no identity function is called at all. A HighLevel move
 * whose rewrite fails deletes its copy, and the copy's name, only when nothing
 * was rewritten yet.
 *
 * The identity functions are the in-memory model of
 * test/helpers/identity-db.ts, checked against the schema's names.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { type RelocateDeps, relocateGhlMedia } from "../integrations/highlevel/media-relocate";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { noteHostedCopy } from "../lib/mcp/hosted-import";
import { type DocumentDeleteDeps, deleteOwnedDocument } from "../lib/mcp/tools/sources";
import type { McpToolContext } from "../lib/mcp/types";
import { sampleBytes, sampleFile } from "../lib/source/bundle/fingerprint";
import { addAlias, canonicalOf, type SourceAddress } from "../lib/source/identity";
import {
	highLevelAddress,
	identityWriteOn,
	ledgerAddress,
	ownSupabaseAddress,
	ownSupabaseUrlAddress,
	sampledContentFrom,
	storedAddress,
} from "../lib/source/identity-write";
import {
	MOVED_FILE_DUPLICATE,
	markGhlFileDeleted,
	moveGhlLedgerRow,
	recordStorageObject,
} from "../lib/storage/object-ledger";
import { type AccountUploadResult } from "../lib/storage/account-upload-result";
import { ensureGhlUrlForTemplate } from "../lib/my-files/upload";
import { identityDb } from "./helpers/identity-db";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const U = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-8888-4777-8666-555555555555";
const FP = "0123456789abcdef0123456789abcdef";
const FLAG = "SOURCE_IDENTITY_WRITE";
const SUPABASE = "https://proj.supabase.co/storage/v1/object/public/post-media";

const at = (provider: string, fileId: string): SourceAddress => ({ provider, fileId });
const shared = (fileId: string) => at("SharedStorage", fileId);

/** Run with SOURCE_IDENTITY_WRITE on or off, and put it back after. */
async function withFlag<T>(on: boolean, fn: () => Promise<T>): Promise<T> {
	const before = process.env[FLAG];
	if (on) process.env[FLAG] = "1";
	else delete process.env[FLAG];
	try {
		return await fn();
	} finally {
		if (before === undefined) delete process.env[FLAG];
		else process.env[FLAG] = before;
	}
}

/** What `fn` returns, and the console.warn lines it wrote. */
async function quietly<T>(fn: () => Promise<T>): Promise<{ result: T; warned: string[] }> {
	const warned: string[] = [];
	const original = console.warn;
	console.warn = (...args: unknown[]) => {
		warned.push(args.map(String).join(" "));
	};
	try {
		return { result: await fn(), warned };
	} finally {
		console.warn = original;
	}
}

/**
 * Every fetch answers with `respond`, for the length of `fn`. SUPABASE is this
 * install's own storage meanwhile: a fallback row's URL is read only when it
 * is there (lib/my-files/move-back.ts), and with fetch only then.
 */
async function withFetch<T>(respond: (url: string) => Response, fn: () => Promise<T>): Promise<T> {
	const original = globalThis.fetch;
	const before = process.env.PUBLIC_SUPABASE_URL;
	process.env.PUBLIC_SUPABASE_URL = new URL(SUPABASE).origin;
	globalThis.fetch = (async (input: unknown) => respond(String(input))) as typeof fetch;
	try {
		return await fn();
	} finally {
		globalThis.fetch = original;
		if (before === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = before;
	}
}

/**
 * The columns the model's storage_ref_columns() lists: the one the model's
 * derived rows are named by, and one more. Each answers one row changed.
 */
const ID_COLUMN = "external_media_transcripts.provider_file_id";
const REF_COLUMNS = [
	{ table_name: "external_media_transcripts", column_name: "provider_file_id" },
	{ table_name: "shotstack_templates", column_name: "edit" },
];

/**
 * One text as replace_storage_ref_column leaves it (supabase/schema.sql): each
 * pair in turn, the old value as a literal not followed by more of a name or
 * path, the new value taken literally.
 */
function rewrittenText(text: string, olds: string[], news: string[]): string {
	return olds.reduce(
		(out, old, i) =>
			out.replace(new RegExp(`${old.replace(/[.^$*+?(){}[\]|\\]/g, "\\$&")}(?![A-Za-z0-9._~%/ ()-])`, "g"), () => news[i]),
		text,
	);
}

/** What a replace_storage_url call answers in place of its rows: an error, or no answer at all ("lost"). */
type UrlRewriteFailure = { code?: string; message: string } | "lost";

/**
 * The service database as these paths use it. Identity functions and the
 * alias table go to the model. `replace_storage_ref_column` on ID_COLUMN
 * moves what was made from each old id to its new one, as the real rewrite
 * moves the rows. Other tables answer from `rows` ("table.op" first, then
 * "table"); storage calls are logged. `events` is everything, in order, and
 * `rewrites` the rewrite calls with their arguments.
 */
function world(
	opts: {
		rows?: Record<string, unknown[] | null>;
		refs?: number;
		failIdentity?: "throw" | "error";
		/** Every rewrite call answers a conflict. */
		failRewrite?: boolean;
		/**
		 * The rewrite of one column ("table.column", or "mcp_jobs.result") fails
		 * with `error` (default: the statement timeout), or gets no answer.
		 */
		failColumn?: { at: string; error?: { code: string; message: string }; lost?: boolean };
		/**
		 * storage_objects' rows. Given, the table is the model's
		 * (test/helpers/identity-db.ts), read and written by its filters;
		 * otherwise it answers from `rows` like the others.
		 */
		ledger?: Array<Record<string, unknown>>;
		/** Every call on the model's storage_objects answers an error. */
		ledgerDown?: boolean;
		/**
		 * The texts saved in shotstack_templates.edit, one per row. Given, the
		 * rewrite of that column changes them by replace_storage_ref_column's
		 * rule and answers how many changed.
		 */
		templates?: string[];
		/**
		 * replace_storage_url answers this error, or gets no answer ("lost"): on
		 * every call, or given a list, on one call each in turn, after which the
		 * rewrite works.
		 */
		failUrlRewrite?: UrlRewriteFailure | UrlRewriteFailure[];
		/** The objects storage holds, by "bucket/path", for a service-role download. */
		stored?: Record<string, Uint8Array<ArrayBuffer>>;
	} = {},
) {
	const identity = identityDb({ failTables: opts.ledgerDown ? ["storage_objects"] : [] });
	for (const row of opts.ledger ?? []) identity.ledgerRow(row);
	const events: string[] = [];
	const rewrites: Array<{ fn: string; args: Record<string, unknown> }> = [];
	const templates = [...(opts.templates ?? [])];
	const urlRewriteFailures = Array.isArray(opts.failUrlRewrite) ? [...opts.failUrlRewrite] : [];
	const model = identity.db as unknown as {
		rpc: (fn: string, args: Record<string, unknown>) => Promise<unknown>;
		from: (table: string) => unknown;
	};

	async function rpc(fn: string, args: Record<string, unknown>) {
		if (fn.startsWith("source_file_")) {
			events.push(`identity ${fn}`);
			if (opts.failIdentity === "throw") throw new Error("connection reset");
			if (opts.failIdentity === "error") {
				return { data: null, error: { code: "57014", message: "statement timeout" } };
			}
			return model.rpc(fn, args);
		}
		events.push(`rpc ${fn}`);
		if (fn === "storage_ref_columns") return { data: REF_COLUMNS, error: null };
		if (fn === "replace_storage_ref_column" || fn === "replace_storage_ref_job_results") {
			rewrites.push({ fn, args });
			const at = fn === "replace_storage_ref_column" ? `${args.p_table}.${args.p_column}` : "mcp_jobs.result";
			if (opts.failRewrite) return { data: null, error: { code: "23505", message: "duplicate key" } };
			if (opts.failColumn?.at === at) {
				if (opts.failColumn.lost) throw new TypeError("fetch failed");
				return {
					data: null,
					error: opts.failColumn.error ?? { code: "57014", message: "canceling statement due to statement timeout" },
				};
			}
			if (at === "mcp_jobs.result") return { data: 0, error: null };
			if (at === "shotstack_templates.edit" && opts.templates) {
				let changed = 0;
				templates.forEach((text, i) => {
					templates[i] = rewrittenText(text, args.p_old as string[], args.p_new as string[]);
					if (templates[i] !== text) changed++;
				});
				return { data: changed, error: null };
			}
			if (at === ID_COLUMN) {
				const news = args.p_new as string[];
				(args.p_old as string[]).forEach((from, i) => {
					for (const key of [...identity.derived]) {
						const [provider, fileId] = key.split("\u0000");
						if (fileId !== from) continue;
						identity.derived.delete(key);
						identity.derived.add(`${provider}\u0000${news[i]}`);
					}
				});
			}
			return { data: 1, error: null };
		}
		if (fn === "count_storage_url_refs") return { data: opts.refs ?? 0, error: null };
		if (fn === "replace_storage_url" && opts.failUrlRewrite) {
			const failure = Array.isArray(opts.failUrlRewrite) ? urlRewriteFailures.shift() : opts.failUrlRewrite;
			if (failure === "lost") throw new TypeError("fetch failed");
			if (failure) return { data: null, error: failure };
		}
		return { data: [{ rows_updated: 0 }], error: null };
	}

	function table(name: string) {
		let op = "select";
		const answer = () => {
			const rows = opts.rows?.[`${name}.${op}`] ?? opts.rows?.[name];
			return { data: rows ?? (op === "select" ? [] : null), error: null, count: null };
		};
		const builder: unknown = new Proxy(
			{},
			{
				get(_target, prop: string) {
					if (prop === "then") {
						return (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
							Promise.resolve(answer()).then(ok, bad);
					}
					if (prop === "maybeSingle" || prop === "single") {
						return () => Promise.resolve({ ...answer(), data: (answer().data as unknown[] | null)?.[0] ?? null });
					}
					return () => {
						if (["insert", "update", "upsert", "delete"].includes(prop)) {
							op = prop;
							events.push(`${name}.${prop}`);
						}
						return builder;
					};
				},
			},
		);
		return builder;
	}

	const storage = {
		from: (bucket: string) => ({
			move: async (a: string, b: string) => {
				events.push(`storage.move ${a} -> ${b}`);
				return { data: null, error: null };
			},
			remove: async (paths: string[]) => {
				events.push(`storage.remove ${paths.join(",")}`);
				return { data: [], error: null };
			},
			// supabase-js's download(...).asStream(): the object's body, or storage's error.
			download: (path: string) => ({
				asStream: async () => {
					events.push(`storage.download ${path}`);
					const held = opts.stored?.[`${bucket}/${path}`];
					return held
						? { data: new Response(held).body, error: null }
						: { data: null, error: { message: "Object not found" } };
				},
			}),
		}),
	};

	/** The model's storage_objects, its writes logged in `events` as the other tables log theirs. */
	function ledgerTable() {
		const builder = model.from("storage_objects") as Record<string, unknown>;
		return new Proxy(builder, {
			get(target, prop: string) {
				if (["insert", "update", "upsert", "delete"].includes(prop)) events.push(`storage_objects.${prop}`);
				return target[prop];
			},
		});
	}

	return {
		db: {
			rpc,
			from: (name: string) =>
				name === "source_file_aliases"
					? model.from(name)
					: name === "storage_objects" && opts.ledger
						? ledgerTable()
						: table(name),
			storage,
		} as unknown as SupabaseClient,
		/** The model itself, for setting up and reading state outside the logged calls. */
		model: identity.db,
		identity,
		/** storage_objects' rows as the calls left them, when the world was given `ledger`. */
		ledger: identity.ledger,
		/** shotstack_templates.edit as the rewrites left it, when the world was given `templates`. */
		templates,
		events,
		rewrites,
		/** The canonical id an address names in the model, if any. */
		idOf: (a: SourceAddress) => identity.aliases.get(`${a.provider}\u0000${a.fileId}`)?.canonical_id,
		aliasOf: (a: SourceAddress) => identity.aliases.get(`${a.provider}\u0000${a.fileId}`),
		identityCalls: () => events.filter((e) => e.startsWith("identity ")),
		/** The position of the first event starting with `prefix`. */
		first: (prefix: string) => events.findIndex((e) => e.startsWith(prefix)),
		last: (prefix: string) => events.map((e) => e.startsWith(prefix)).lastIndexOf(true),
	};
}

/** HighLevel for a move: folder listings, uploads and deletes over `files`. */
function highLevel(files: Record<string, { folder: string; url: string }>, events: string[]): RelocateDeps {
	let made = 0;
	return {
		listGhlFolderChildren: async (args: { parentId: string }) => ({
			items: Object.entries(files)
				.filter(([, f]) => f.folder === args.parentId)
				.map(([id, f]) => ({ id, type: "file", name: id, parentId: f.folder, url: f.url, contentType: "video/mp4" })),
		}),
		uploadToGhlMediaLibrary: async (args: { parentId?: string | null; filename: string }) => {
			const id = `new-${++made}`;
			files[id] = { folder: args.parentId ?? "", url: `https://cdn.test/${id}.mp4` };
			events.push(`ghl.upload ${id}`);
			return { mediaId: id, url: files[id].url, name: args.filename, locationId: "loc", raw: {} };
		},
		deleteGhlMediaWithToken: async (args: { mediaId: string }) => {
			events.push(`ghl.delete ${args.mediaId}`);
			delete files[args.mediaId];
		},
		// The part's bytes from the stubbed fetch: the real read takes public addresses only, over a socket.
		readPartBytes: async (url: string) => (await fetch(url)).arrayBuffer(),
	} as unknown as RelocateDeps;
}

const bytesOf = () => new Response(new Uint8Array(2048).fill(9));

function moveSharedFile(
	w: ReturnType<typeof world>,
	files: Record<string, { folder: string; url: string }>,
	deps: Partial<RelocateDeps> = {},
	mediaId = "old-1",
) {
	return withFetch(bytesOf, () =>
		relocateGhlMedia(
			{
				supabase: w.db,
				userId: U,
				target: { token: "t", locationId: SHARED_GHL_LOCATION_ID, fromFolderId: "from", toFolderId: "to" },
				mediaId,
				name: "talk.mp4",
				provider: "SharedStorage",
			},
			{ ...highLevel(files, w.events), ...deps },
		),
	);
}

// ── The flag and the addresses ─────────────────────────────────────────────

test("the write flag is off unless SOURCE_IDENTITY_WRITE is 1 or true", () => {
	assert.equal(identityWriteOn({}), false);
	assert.equal(identityWriteOn({ [FLAG]: "1" }), true);
	assert.equal(identityWriteOn({ [FLAG]: " TRUE " }), true);
	assert.equal(identityWriteOn({ [FLAG]: "0" }), false);
	assert.equal(identityWriteOn({ [FLAG]: "yes" }), false);
});

test("a browser's measurement is checked before it is kept", () => {
	assert.deepEqual(sampledContentFrom({ sizeBytes: 4096, fingerprint: FP }, 4096), { sizeBytes: 4096, fingerprint: FP });
	assert.deepEqual(sampledContentFrom({ sizeBytes: 9000, fingerprint: FP }, 4096), { sizeBytes: 9000, fingerprint: FP }, "part 1 of a larger file");
	for (const bad of [
		null,
		"x",
		{ sizeBytes: 4096 },
		{ sizeBytes: 4096, fingerprint: FP.toUpperCase() },
		{ sizeBytes: 4096, fingerprint: `${FP}00` },
		{ sizeBytes: 0, fingerprint: FP },
		{ sizeBytes: 1.5, fingerprint: FP },
		{ sizeBytes: "4096", fingerprint: FP },
	]) {
		assert.equal(sampledContentFrom(bad, 4096), null, JSON.stringify(bad));
	}
	assert.equal(sampledContentFrom({ sizeBytes: 100, fingerprint: FP }, 4096), null, "smaller than what was stored");

	const route = read("app/api/editor/record-direct-upload/route.ts");
	assert.match(route, /sampledContentFrom\(\s*body\.sampled/);
	const ghl = route.slice(route.indexOf('provider: "ghl"'));
	assert.match(ghl, /sampled,\s*\/\/[^\n]*\n\s*fileIdFromBrowser: true/, "a reported media id never makes this account its owner");
});

test("bytes in memory fingerprint as the same file would", async () => {
	for (const size of [10, 1024 * 1024, 3 * 1024 * 1024 + 17]) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) bytes[i] = (i * 31) % 251;
		assert.deepEqual(await sampleBytes(bytes.buffer), await sampleFile(new Blob([bytes])), `${size} bytes`);
	}
	assert.equal(await sampleBytes(new ArrayBuffer(0)), null);
});

// ── HighLevel move ─────────────────────────────────────────────────────────

test("a HighLevel move: the copy joins the original's file before the rewrite, and the original leaves it once deleted", async () => {
	const w = world();
	const id = await canonicalOf(w.model, shared("old-1"));
	w.identity.mark("SharedStorage", "old-1"); // transcribed: its records are under its id
	const files = { "old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" } };

	const { result, warned } = await quietly(() => withFlag(true, () => moveSharedFile(w, files)));

	assert.equal(result.mediaId, "new-1");
	assert.deepEqual(result.leftovers, []);
	assert.equal(w.idOf(shared("new-1")), id, "the copy names the original's file");
	assert.equal(w.aliasOf(shared("new-1"))?.user_id, U);
	assert.equal(w.idOf(shared("old-1")), undefined, "the deleted original names nothing");
	assert.ok(w.first("identity source_file_add_alias") > w.first("ghl.upload new-1"));
	assert.ok(w.first("identity source_file_add_alias") < w.first("rpc replace_storage_ref_column"), "joined before the rewrite");
	assert.ok(w.first("identity source_file_remove_alias") > w.first("ghl.delete old-1"), "left after the delete");
	assert.deepEqual(warned.filter((l) => l.includes("[source-identity]")), []);
	// One call per listed column with the id, then the owner's job results. This listing's address
	// does not say which file it is of, so it stays (addresses: further down).
	assert.deepEqual(
		w.rewrites.map((r) => [r.fn, r.args.p_table ?? r.args.p_user, r.args.p_old, r.args.p_new]),
		[
			...REF_COLUMNS.map((c) => ["replace_storage_ref_column", c.table_name, ["old-1"], ["new-1"]]),
			["replace_storage_ref_job_results", U, ["old-1"], ["new-1"]],
		],
	);
	assert.equal(result.referencesUpdated, 2, "a row per column");

	// The order is what makes it a join: the same call after the rewrite is a conflict.
	const late = world();
	await canonicalOf(late.model, shared("old-1"));
	late.identity.mark("SharedStorage", "old-1");
	await late.db.rpc("replace_storage_ref_column", {
		p_table: "external_media_transcripts",
		p_column: "provider_file_id",
		p_old: ["old-1"],
		p_new: ["new-1"],
	});
	const after = await addAlias(late.model, shared("old-1"), shared("new-1"));
	assert.ok(after.outcome === "conflict" && after.reason === "derived");
});

test("a HighLevel move of a split upload copies each part's offset", async () => {
	const manifest = {
		version: 1,
		totalDurationSec: 100,
		parts: [
			{ fileId: "old-1", startSec: 0, endSec: 60, overlapSec: 0, durationSec: 60 },
			{ fileId: "old-2", startSec: 40, endSec: 100, overlapSec: 20, durationSec: 60 },
		],
	};
	const w = world({ rows: { external_media_transcripts: [{ parts_json: manifest }] } });
	const id = await canonicalOf(w.model, shared("old-1"));
	await addAlias(w.model, shared("old-1"), shared("old-2"), { offsetMs: 40_000 });
	const files = {
		"old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" },
		"old-2": { folder: "from", url: "https://cdn.test/old-2.mp4" },
	};

	const result = await withFlag(true, () => moveSharedFile(w, files));

	assert.deepEqual(result.parts.map((p) => [p.oldId, p.newId]), [["old-1", "new-1"], ["old-2", "new-2"]]);
	assert.equal(w.idOf(shared("new-1")), id);
	assert.equal(w.aliasOf(shared("new-1"))?.offset_ms, 0);
	assert.equal(w.idOf(shared("new-2")), id);
	assert.equal(w.aliasOf(shared("new-2"))?.offset_ms, 40_000, "not reset to 0");
	assert.equal(w.idOf(shared("old-1")), undefined);
	assert.equal(w.idOf(shared("old-2")), undefined);
	// Both parts in the same call over each column.
	const calls = w.rewrites.filter((r) => r.fn === "replace_storage_ref_column");
	assert.equal(calls.length, REF_COLUMNS.length);
	for (const call of calls) {
		assert.deepEqual(call.args.p_old, ["old-1", "old-2"]);
		assert.deepEqual(call.args.p_new, ["new-1", "new-2"]);
	}
});

test("a HighLevel move whose identity calls fail still moves, and says so once per call", async () => {
	for (const failIdentity of ["throw", "error"] as const) {
		const w = world({ failIdentity });
		const files = { "old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" } };
		const { result, warned } = await quietly(() => withFlag(true, () => moveSharedFile(w, files)));
		assert.equal(result.mediaId, "new-1", failIdentity);
		assert.equal(result.referencesUpdated, 2);
		assert.deepEqual(result.leftovers, []);
		assert.ok(w.events.includes("ghl.delete old-1"), "the original still went");
		const lines = warned.filter((l) => l.startsWith("[source-identity] HighLevel move:"));
		assert.equal(lines.length, 2, `${failIdentity}: one line for the join, one for the leave`);
	}
});

test("a HighLevel move with the flag off makes no identity call", async () => {
	const w = world();
	const files = { "old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" } };
	const result = await withFlag(false, () => moveSharedFile(w, files));
	assert.equal(result.mediaId, "new-1");
	assert.deepEqual(w.identityCalls(), []);
	assert.equal(w.identity.calls.length, 0);
});

/** A move whose rewrite fails: the error, what HighLevel holds after, and the log lines. */
async function failedMove(w: ReturnType<typeof world>, flag: boolean, deps: Partial<RelocateDeps> = {}) {
	const files = { "old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" } };
	const id = await canonicalOf(w.model, shared("old-1"));
	const { result, warned } = await quietly(() =>
		withFlag(flag, () => moveSharedFile(w, files, deps).then(
			() => null,
			(err: unknown) => err as Error,
		)),
	);
	assert.ok(result instanceof Error, "the move fails");
	return { error: result, files, id, warned };
}

test("a HighLevel move the database refuses before anything was rewritten deletes the copy and its name; the file stays", async () => {
	for (const flag of [true, false]) {
		const w = world({ failColumn: { at: ID_COLUMN } });
		const { error, files, id, warned } = await failedMove(w, flag);
		assert.equal(
			error.message,
			`Moved, but could not update references: ${ID_COLUMN}: canceling statement due to statement timeout (tried twice). Nothing referred to the copy yet, so the file stays where it was and the copy was deleted.`,
		);
		assert.deepEqual(files, { "old-1": { folder: "from", url: "https://cdn.test/old-1.mp4" } }, "the original where it was, no copy");
		assert.ok(w.events.includes("ghl.delete new-1"));
		assert.ok(!w.events.includes("ghl.delete old-1"));
		assert.deepEqual(
			w.rewrites.map((r) => r.args.p_table),
			["external_media_transcripts", "external_media_transcripts"],
			"the timed-out column was tried once more, and no column after it",
		);
		assert.ok(!w.events.some((e) => e.startsWith("storage_objects.")), "the ledger is untouched");
		assert.ok(w.first("provider_file_walks.upsert") > w.first("ghl.delete new-1"), "the folder index is marked behind");
		assert.ok(warned.some((l) => l.startsWith(`[storage-ref-rewrite] ${ID_COLUMN}`) && l.includes("timed out and tried again: failed")));
		if (flag) {
			assert.equal(w.idOf(shared("new-1")), undefined, "the copy's name went with it");
			assert.equal(w.idOf(shared("old-1")), id, "the original still names its file");
			assert.ok(w.first("ghl.delete new-1") < w.first("identity source_file_remove_alias"));
		} else {
			assert.deepEqual(w.identityCalls(), []);
		}
	}
});

test("a copy HighLevel will not delete after a refused rewrite keeps its name and is reported", async () => {
	const w = world({ failColumn: { at: ID_COLUMN, error: { code: "42501", message: "permission denied for table external_media_transcripts" } } });
	const { error, files, id } = await failedMove(w, true, {
		deleteGhlMediaWithToken: async (args: { mediaId: string }) => {
			w.events.push(`ghl.delete ${args.mediaId}`);
			throw new Error("HighLevel 429");
		},
	} as unknown as Partial<RelocateDeps>);
	assert.match(
		error.message,
		/^Moved, but could not update references: external_media_transcripts\.provider_file_id: permission denied for table external_media_transcripts\. Nothing referred to the copy yet, so the file stays where it was; HighLevel would not delete the copy new-1 in the destination folder, which nothing refers to\.$/,
	);
	assert.deepEqual(Object.keys(files).sort(), ["new-1", "old-1"]);
	assert.equal(w.rewrites.length, 1, "a refusal is not tried again");
	assert.equal(w.idOf(shared("new-1")), id, "the same bytes: the copy still names the file");
	assert.equal(w.idOf(shared("old-1")), id);
});

test("a HighLevel move whose rewrite fails after rows point at the copy keeps the copy and the original", async () => {
	for (const [failColumn, said] of [
		[
			{ at: "shotstack_templates.edit", error: { code: "23505", message: "duplicate key value violates unique constraint" } },
			"shotstack_templates.edit: duplicate key value violates unique constraint. 1 saved row already points at the copy, so the copy and the original are both kept.",
		],
		[
			{ at: "mcp_jobs.result", lost: true },
			"mcp_jobs.result: fetch failed. 2 saved rows already point at the copy, and more may, so the copy and the original are both kept.",
		],
		[{ at: ID_COLUMN, lost: true }, `${ID_COLUMN}: fetch failed. Saved rows may already point at the copy, so the copy and the original are both kept.`],
	] as const) {
		const w = world({ failColumn });
		const { error, files, id } = await failedMove(w, true);
		assert.equal(error.message, `Moved, but could not update references: ${said}`);
		assert.deepEqual(Object.keys(files).sort(), ["new-1", "old-1"], failColumn.at);
		assert.ok(!w.events.some((e) => e.startsWith("ghl.delete")), "nothing deleted");
		assert.ok(!w.events.some((e) => e.startsWith("storage_objects.")), "the ledger is untouched");
		assert.ok(w.events.includes("provider_file_walks.upsert"), "the folder index is marked behind: the copy is listed there");
		assert.equal(w.idOf(shared("new-1")), id);
		assert.equal(w.idOf(shared("old-1")), id);
	}
});

test("both HighLevel move callers name the provider the file is listed under", () => {
	// The route moves a connected location's file; My Files' move is the HighLevel store's.
	assert.match(read("integrations/highlevel/routes/media/move.ts"), /provider: "HighLevel"/);
	assert.match(read("integrations/highlevel/my-files.ts"), /provider: "SharedStorage"/);
	const mcp = read("lib/mcp/provider-list.ts");
	const calls = mcp.split("moveHighLevelFile({").slice(1).map((s) => s.slice(0, s.indexOf("});")));
	assert.equal(calls.length, 2);
	assert.match(calls[0], /provider: "HighLevel"/);
	assert.match(calls[1], /provider: "SharedStorage"/);
});

// ── A moved file's storage ledger row ──────────────────────────────────────

/**
 * What the upload recorded: the address it was answered with before
 * 2026-11-10. HighLevel's listing gives the same file another one (highLevel()
 * above lists https://cdn.test/old-1.mp4), as it did on production 2026-11-18.
 */
const UPLOADED_AT = "https://assets.cdn.filesafe.space/loc/media/0d1e2f30-4a5b-4c6d-8e7f-90a1b2c3d4e5.webm";
const LISTED_AT = "https://cdn.test/old-1.mp4";
const MOVED_TO = "https://cdn.test/new-1.mp4";

/** The upload's row for old-1 in U's My Files. */
const uploadRow = (extra: Record<string, unknown> = {}) => ({
	id: "row-upload",
	user_id: U,
	provider: "ghl",
	url: UPLOADED_AT,
	ghl_media_id: "old-1",
	ghl_location_id: SHARED_GHL_LOCATION_ID,
	filename: "talk.webm",
	content_type: "video/webm",
	size_bytes: 2048,
	kind: "source",
	created_at: "2026-11-01T10:00:00.000Z",
	...extra,
});

const live = (w: ReturnType<typeof world>) => w.ledger.filter((r) => r.deleted_at == null);

/**
 * U's My Files bytes as get_user_storage_usage sums them (supabase/schema.sql), less
 * its campaign-media check: live ghl rows in the shared location, but free-credit results.
 */
const counted = (w: ReturnType<typeof world>) =>
	live(w)
		.filter((r) => r.user_id === U && r.provider === "ghl" && r.ghl_location_id === SHARED_GHL_LOCATION_ID && r.kind !== "trial-output")
		.reduce((n, r) => n + Number(r.size_bytes ?? 0), 0);

/** The columns a move may change, and the ones it must keep, of each row (a column not given reads as null, as stored). */
const SHAPE = ["id", "user_id", "url", "ghl_media_id", "ghl_location_id", "kind", "filename", "size_bytes", "created_at", "deleted_at", "delete_reason"];
const shape = (rows: Array<Record<string, unknown>>) => rows.map((r) => Object.fromEntries(SHAPE.map((c) => [c, r[c] ?? null])));

const listedFiles = () => ({ "old-1": { folder: "from", url: LISTED_AT } });

test("a moved file's ledger row is found by its media id when the listing gives another URL, and follows the copy", async () => {
	const w = world({ ledger: [uploadRow()] });
	assert.equal(counted(w), 2048);
	const result = await moveSharedFile(w, listedFiles());
	assert.equal(result.mediaId, "new-1");
	assert.deepEqual(shape(w.ledger), [
		{
			...shape([uploadRow()])[0],
			url: MOVED_TO,
			ghl_media_id: "new-1",
		},
	], "the same row, at the copy, with the upload's kind, name and time");
	assert.equal(counted(w), 2048, "storage use stays the same");
	assert.ok(!w.events.includes("storage_objects.insert"));
	const updated = w.first("storage_objects.update");
	assert.ok(updated >= 0 && updated < w.first("ghl.delete old-1"), "before the original goes");
});

test("a moved file's free-credit row stays uncounted, and a row with no location recorded is found and placed", async () => {
	const trial = world({ ledger: [uploadRow({ kind: "trial-output" })] });
	await moveSharedFile(trial, listedFiles());
	assert.deepEqual(live(trial).map((r) => [r.url, r.kind]), [[MOVED_TO, "trial-output"]]);
	assert.equal(counted(trial), 0, "the move used to insert it as an asset, which counts");

	// app/api/recorder/complete records no location; the media id still names the file.
	const recording = world({ ledger: [uploadRow({ ghl_location_id: null, kind: "recording" })] });
	await moveSharedFile(recording, listedFiles());
	assert.deepEqual(
		live(recording).map((r) => [r.id, r.url, r.ghl_media_id, r.ghl_location_id, r.kind]),
		[["row-upload", MOVED_TO, "new-1", SHARED_GHL_LOCATION_ID, "recording"]],
	);
	assert.equal(recording.ledger.length, 1, "no second row");
});

test("a moved file with no ledger row gets one, and one only", async () => {
	const w = world({ ledger: [] });
	await moveSharedFile(w, listedFiles());
	assert.deepEqual(
		w.ledger.map((r) => [r.user_id, r.provider, r.url, r.ghl_media_id, r.ghl_location_id, r.filename, r.content_type, r.size_bytes, r.kind, r.deleted_at]),
		[[U, "ghl", MOVED_TO, "new-1", SHARED_GHL_LOCATION_ID, "talk.mp4", "video/mp4", 2048, "asset", null]],
	);
	assert.equal(counted(w), 2048);
});

test("two rows naming a moved file: the upload's follows the copy, the other is marked deleted", async () => {
	// The listing's address recorded beside the upload's, for the same media id.
	const second = {
		...uploadRow(),
		id: "row-listed",
		url: LISTED_AT,
		filename: "talk.mp4",
		kind: "ledger-sync",
		created_at: "2026-11-05T10:00:00.000Z",
	};
	const w = world({ ledger: [uploadRow(), second] });
	assert.equal(counted(w), 4096, "counted twice before");
	await moveSharedFile(w, listedFiles());
	assert.deepEqual(shape(w.ledger), [
		{ ...shape([uploadRow()])[0], url: MOVED_TO, ghl_media_id: "new-1" },
		{ ...shape([second])[0], deleted_at: w.ledger[1].deleted_at, delete_reason: MOVED_FILE_DUPLICATE },
	]);
	assert.ok(w.ledger[1].deleted_at, "marked deleted");
	assert.equal(counted(w), 2048, "counted once after");
});

test("a moved file whose copy the ledger already holds keeps that row, with the upload's details", async () => {
	// The nightly ledger sync listed the copy in its folder while the move ran.
	const w = world({ ledger: [uploadRow()] });
	const files = listedFiles();
	const uploadCopy = highLevel(files, w.events).uploadToGhlMediaLibrary as NonNullable<RelocateDeps["uploadToGhlMediaLibrary"]>;
	await moveSharedFile(w, files, {
		uploadToGhlMediaLibrary: async (args) => {
			const copy = await uploadCopy(args);
			w.identity.ledgerRow({
				id: "row-copy",
				user_id: U,
				provider: "ghl",
				url: copy.url,
				ghl_media_id: copy.mediaId,
				ghl_location_id: SHARED_GHL_LOCATION_ID,
				filename: "talk.mp4",
				size_bytes: 2048,
				kind: "ledger-sync",
			});
			return copy;
		},
	});
	const [upload, copy] = shape(w.ledger);
	assert.equal(upload.id, "row-upload");
	assert.ok(upload.deleted_at);
	assert.equal(upload.delete_reason, MOVED_FILE_DUPLICATE);
	assert.equal(upload.url, UPLOADED_AT, "a deleted row keeps its address");
	assert.deepEqual(
		[copy.id, copy.url, copy.ghl_media_id, copy.kind, copy.filename, copy.created_at, copy.deleted_at],
		["row-copy", MOVED_TO, "new-1", "source", "talk.webm", "2026-11-01T10:00:00.000Z", null],
		"the URL is unique, so the copy's row stays, and takes the upload's kind, name and time",
	);
	assert.equal(counted(w), 2048);
});

test("a move never changes another account's row, nor a row in another location", async () => {
	const theirs = { ...uploadRow(), id: "row-theirs", user_id: OTHER, url: LISTED_AT };
	const elsewhere = { ...uploadRow(), id: "row-elsewhere", url: "https://cdn.test/elsewhere.mp4", ghl_location_id: "own-location" };
	const w = world({ ledger: [theirs, elsewhere] });
	await moveSharedFile(w, listedFiles());
	assert.deepEqual(shape(w.ledger.slice(0, 2)), shape([theirs, elsewhere]), "both as they were");
	assert.deepEqual(
		w.ledger.slice(2).map((r) => [r.user_id, r.url, r.ghl_media_id, r.ghl_location_id]),
		[[U, MOVED_TO, "new-1", SHARED_GHL_LOCATION_ID]],
		"the mover had no row naming the file, so it gets one",
	);
});

test("a split upload's parts each keep their own row through a move", async () => {
	const manifest = {
		version: 1,
		totalDurationSec: 100,
		parts: [
			{ fileId: "old-1", startSec: 0, endSec: 60, overlapSec: 0, durationSec: 60 },
			{ fileId: "old-2", startSec: 40, endSec: 100, overlapSec: 20, durationSec: 60 },
		],
	};
	const part2 = { ...uploadRow(), id: "row-part-2", url: `${UPLOADED_AT}.part2`, ghl_media_id: "old-2", filename: "talk.part2of2.webm" };
	const w = world({ rows: { external_media_transcripts: [{ parts_json: manifest }] }, ledger: [uploadRow(), part2] });
	await moveSharedFile(w, {
		"old-1": { folder: "from", url: LISTED_AT },
		"old-2": { folder: "from", url: "https://cdn.test/old-2.mp4" },
	});
	assert.deepEqual(
		w.ledger.map((r) => [r.id, r.url, r.ghl_media_id, r.deleted_at]),
		[
			["row-upload", MOVED_TO, "new-1", null],
			["row-part-2", "https://cdn.test/new-2.mp4", "new-2", null],
		],
	);
});

test("a ledger that cannot be read gets no guessed row, and the move still finishes", async () => {
	const w = world({ ledger: [uploadRow()], ledgerDown: true });
	const { result, warned } = await quietly(() => moveSharedFile(w, listedFiles()));
	assert.equal(result.mediaId, "new-1");
	assert.ok(w.events.includes("ghl.delete old-1"), "the original still went");
	assert.deepEqual(shape(w.ledger), shape([uploadRow()]), "nothing written");
	assert.ok(warned.some((l) => l.startsWith("[storage-ledger] move old-1 -> new-1 not recorded: storage_objects read failed")));
});

/** The move of old-1 as relocateGhlMedia hands it to the ledger. */
const LEDGER_MOVE = {
	userId: U,
	locationId: SHARED_GHL_LOCATION_ID,
	from: { mediaId: "old-1", url: LISTED_AT },
	to: { mediaId: "new-1", url: MOVED_TO, filename: "talk.mp4", contentType: "video/mp4", sizeBytes: 2048 },
};

/** `db`, whose storage_objects gains `row` just before the first `method` call on it, as the nightly ledger sync could write it. */
function racing(db: ReturnType<typeof identityDb>, method: "insert" | "update", row: Record<string, unknown>) {
	const model = db.db as unknown as { from: (table: string) => Record<string, unknown> };
	let written = false;
	return {
		from: (table: string) =>
			new Proxy(model.from(table), {
				get(target, prop: string) {
					if (table === "storage_objects" && prop === method && !written) {
						written = true;
						db.ledgerRow(row);
					}
					return target[prop];
				},
			}),
	} as unknown as SupabaseClient;
}

test("the ledger move reads again, once, when the copy's URL is taken after its read", async () => {
	const synced = {
		id: "row-sync",
		user_id: U,
		provider: "ghl",
		url: MOVED_TO,
		ghl_media_id: "new-1",
		ghl_location_id: SHARED_GHL_LOCATION_ID,
		filename: "talk.mp4",
		size_bytes: 2048,
		kind: "ledger-sync",
	};
	// Between the read and the update: the second read finds the sync's row, which keeps the upload's details.
	const updating = identityDb();
	updating.ledgerRow(uploadRow());
	assert.deepEqual(await moveGhlLedgerRow(LEDGER_MOVE, racing(updating, "update", synced)), {
		outcome: "moved",
		rowId: "row-sync",
		retired: ["row-upload"],
	});
	assert.deepEqual(
		updating.ledger.map((r) => [r.id, r.url, r.ghl_media_id, r.kind, r.filename, r.created_at, r.delete_reason]),
		[
			["row-upload", UPLOADED_AT, "old-1", "source", "talk.webm", "2026-11-01T10:00:00.000Z", MOVED_FILE_DUPLICATE],
			["row-sync", MOVED_TO, "new-1", "source", "talk.webm", "2026-11-01T10:00:00.000Z", null],
		],
	);

	// Between the read and the insert: the sync's row is the file's one row.
	const inserting = identityDb();
	assert.deepEqual(await moveGhlLedgerRow(LEDGER_MOVE, racing(inserting, "insert", synced)), {
		outcome: "moved",
		rowId: "row-sync",
		retired: [],
	});
	assert.deepEqual(
		inserting.ledger.map((r) => [r.id, r.url, r.ghl_media_id, r.kind, r.deleted_at]),
		[["row-sync", MOVED_TO, "new-1", "ledger-sync", null]],
	);
});

test("the ledger move leaves a row it cannot take the copy's URL for, and never takes over another account's", async () => {
	const move = LEDGER_MOVE;
	// Another account's row already at the copy's URL: the update is refused (twice), and nothing else changes.
	const held = identityDb();
	held.ledgerRow(uploadRow());
	const theirs = held.ledgerRow({ ...uploadRow(), id: "row-theirs", user_id: OTHER, url: MOVED_TO, ghl_media_id: "x-9" });
	const { result: refused } = await quietly(() => moveGhlLedgerRow(move, held.db as unknown as SupabaseClient));
	assert.equal(refused.outcome, "failed");
	assert.match(refused.outcome === "failed" ? refused.reason : "", /^update failed: duplicate key value/);
	assert.deepEqual(shape(held.ledger), shape([uploadRow(), { ...theirs }]));

	// With no row of the mover's, the insert is refused rather than an upsert taking theirs over.
	const none = identityDb();
	none.ledgerRow({ ...uploadRow(), id: "row-theirs", user_id: OTHER, url: MOVED_TO, ghl_media_id: "x-9" });
	const { result: notInserted } = await quietly(() => moveGhlLedgerRow(move, none.db as unknown as SupabaseClient));
	assert.equal(notInserted.outcome, "failed");
	assert.deepEqual(none.ledger.map((r) => [r.id, r.user_id, r.ghl_media_id]), [["row-theirs", OTHER, "x-9"]]);

	assert.doesNotMatch(read("integrations/highlevel/media-relocate.ts"), /from\("storage_objects"\)/, "the move writes the ledger only through moveGhlLedgerRow");
});

// ── A moved file's references under its upload's own address ──────────────

/** A HighLevel media id, the address the listing gives it, and the one its upload was answered with before 2026-11-10. */
const HL_ID = "6afbfec8893246071fde4896";
const HL_LISTED = `https://files.leadconnectorhq.com/file/${HL_ID}/talk.mp4`;
const HL_UPLOADED = `https://assets.cdn.filesafe.space/${SHARED_GHL_LOCATION_ID}/media/7c9e6679-7425-40de-944b-e07fc1f90ae7.mp4`;
const HL_OTHER_ID = "6afbfeeda30b968e3fe37978";
const hlListing = () => ({ [HL_ID]: { folder: "from", url: HL_LISTED } });
/** U's upload row for HL_ID in My Files. */
const hlRow = (extra: Record<string, unknown> = {}) => uploadRow({ id: "row-hl", url: HL_UPLOADED, ghl_media_id: HL_ID, ...extra });
/** Each rewrite call's pairs, old -> new. */
const pairsOf = (w: ReturnType<typeof world>) =>
	w.rewrites.map((r) => (r.args.p_old as string[]).map((old, i) => [old, (r.args.p_new as string[])[i]]));
const TWO_PAIRS = [
	[HL_LISTED, MOVED_TO],
	[HL_ID, "new-1"],
];

test("a moved file saved under its upload's own address: that address is repointed too, after the listing's and before the id", async () => {
	const elsewhere = `https://assets.cdn.filesafe.space/${SHARED_GHL_LOCATION_ID}/media/another-file.mp4`;
	const w = world({
		ledger: [hlRow()],
		templates: [
			JSON.stringify({ clips: [{ src: HL_UPLOADED }, { src: `${HL_UPLOADED}?download=1` }] }),
			JSON.stringify({ src: HL_LISTED, fileId: HL_ID }),
			JSON.stringify({ src: elsewhere }),
		],
	});
	const result = await moveSharedFile(w, hlListing(), {}, HL_ID);
	assert.equal(result.mediaId, "new-1");
	const three = [[HL_LISTED, MOVED_TO], [HL_UPLOADED, MOVED_TO], [HL_ID, "new-1"]];
	assert.deepEqual(pairsOf(w), [three, three, three], "every listed column and the job results");
	assert.deepEqual(
		w.templates.map((t) => JSON.parse(t)),
		[
			{ clips: [{ src: MOVED_TO }, { src: `${MOVED_TO}?download=1` }] },
			{ src: MOVED_TO, fileId: "new-1" },
			{ src: elsewhere },
		],
		"a reference under either address reaches the copy; another file's stays",
	);
	assert.ok(w.first("rpc replace_storage_ref_column") < w.first(`ghl.delete ${HL_ID}`), "before the original goes");
	// The row itself follows the copy afterwards, as it did.
	assert.deepEqual(live(w).map((r) => [r.id, r.url, r.ghl_media_id]), [["row-hl", MOVED_TO, "new-1"]]);
});

test("a moved file whose ledger row holds the listing's address, or none on HighLevel's file hosts, gets the two pairs", async () => {
	// The same address as the listing's.
	const same = world({ ledger: [hlRow({ url: HL_LISTED })] });
	await moveSharedFile(same, hlListing(), {}, HL_ID);
	assert.deepEqual(pairsOf(same), [TWO_PAIRS, TWO_PAIRS, TWO_PAIRS]);

	// Rows of this file at other hosts: rewriting those everywhere is not this move's to do.
	const hosts = world({
		ledger: [
			hlRow({ id: "row-supabase", url: `${SUPABASE}/${U}/my-files/1-talk.mp4` }),
			hlRow({ id: "row-cdn", url: "https://cdn.test/talk.mp4" }),
			hlRow({ id: "row-lookalike", url: `https://assets.cdn.filesafe.space.example.com/${SHARED_GHL_LOCATION_ID}/media/x.mp4` }),
		],
	});
	await moveSharedFile(hosts, hlListing(), {}, HL_ID);
	assert.deepEqual(pairsOf(hosts), [TWO_PAIRS, TWO_PAIRS, TWO_PAIRS]);
});

test("a moved file never takes another file's address from the ledger", async () => {
	const at = (name: string) => `https://assets.cdn.filesafe.space/${SHARED_GHL_LOCATION_ID}/media/${name}.mp4`;
	const w = world({
		ledger: [
			hlRow({ id: "row-other-file", ghl_media_id: HL_OTHER_ID, url: at("other-file") }),
			hlRow({ id: "row-theirs", user_id: OTHER, url: at("theirs") }),
			hlRow({ id: "row-elsewhere", ghl_location_id: "own-location", url: at("elsewhere") }),
			hlRow({ id: "row-deleted", url: at("deleted"), deleted_at: "2026-11-01T00:00:00.000Z" }),
			// This file's media id on an address that names another file.
			hlRow({ id: "row-names-another", url: `https://files.leadconnectorhq.com/file/${HL_OTHER_ID}/other.mp4` }),
			// No media id: nothing says which file it holds.
			hlRow({ id: "row-no-id", ghl_media_id: null, url: at("no-id") }),
		],
		templates: ["other-file", "theirs", "elsewhere", "deleted", "no-id"].map((name) => JSON.stringify({ src: at(name) })),
	});
	const before = [...w.templates];
	await moveSharedFile(w, hlListing(), {}, HL_ID);
	assert.deepEqual(pairsOf(w), [TWO_PAIRS, TWO_PAIRS, TWO_PAIRS]);
	assert.deepEqual(w.templates, before, "references to other files are left as they were");
});

test("an older address counts only on a row as old as it, in this location", async () => {
	const at = (location: string, name: string) => `https://assets.cdn.filesafe.space/${location}/media/${name}.mp4`;
	const w = world({
		ledger: [
			// A browser reports its uploads, and could report anybody's address with a file of its own.
			hlRow({ id: "row-reported", url: at(SHARED_GHL_LOCATION_ID, "somebody-elses"), created_at: "2026-11-11T00:00:00.000Z" }),
			hlRow({ id: "row-other-location", url: at("another-location", "elsewhere"), ghl_location_id: null }),
		],
		templates: [at(SHARED_GHL_LOCATION_ID, "somebody-elses"), at("another-location", "elsewhere")].map((src) => JSON.stringify({ src })),
	});
	const before = [...w.templates];
	await moveSharedFile(w, hlListing(), {}, HL_ID);
	assert.deepEqual(pairsOf(w), [TWO_PAIRS, TWO_PAIRS, TWO_PAIRS]);
	assert.deepEqual(w.templates, before);
});

test("what a link in the folder plays from is not repointed, and the row of the file it was made of stays", async () => {
	// Another file of the mover's own, and an entry made as a link to it.
	const original = hlRow({ id: "row-original", ghl_media_id: HL_OTHER_ID, url: `https://files.leadconnectorhq.com/file/${HL_OTHER_ID}/talk.mp4` });
	const w = world({ ledger: [original], templates: [JSON.stringify({ src: original.url })] });
	const before = [...w.templates];
	await moveSharedFile(w, { [HL_ID]: { folder: "from", url: original.url as string } }, {}, HL_ID);
	const idOnly = [[HL_ID, "new-1"]];
	assert.deepEqual(pairsOf(w), [idOnly, idOnly, idOnly]);
	assert.deepEqual(w.templates, before);
	assert.deepEqual(shape(w.ledger.slice(0, 1)), shape([original]));
	assert.deepEqual(w.ledger.slice(1).map((r) => [r.url, r.ghl_media_id]), [[MOVED_TO, "new-1"]], "the copy has a row of its own");
});

test("a moved file whose ledger cannot be read still moves, with the two pairs and one log line", async () => {
	const w = world({ ledger: [hlRow()], ledgerDown: true });
	const { result, warned } = await quietly(() => moveSharedFile(w, hlListing(), {}, HL_ID));
	assert.equal(result.mediaId, "new-1");
	assert.deepEqual(result.leftovers, []);
	assert.ok(w.events.includes(`ghl.delete ${HL_ID}`), "the original still went");
	assert.deepEqual(pairsOf(w), [TWO_PAIRS, TWO_PAIRS, TWO_PAIRS]);
	assert.deepEqual(
		warned.filter((l) => l.startsWith("[ghl-media-move]")),
		[
			`[ghl-media-move] ${HL_ID}: ledger not read, so references saved under an upload's own address are not repointed: storage_objects read failed: injected: storage_objects is down`,
		],
	);
});

test("a split upload of seven parts with three pairs each: 21 pairs go in two calls per column, in order", async () => {
	const ids = Array.from({ length: 7 }, (_, i) => `6afbfec8893246071fde48${String(i).padStart(2, "0")}`);
	const uploadedAt = (i: number) => `https://assets.cdn.filesafe.space/${SHARED_GHL_LOCATION_ID}/media/part-${i}.mp4`;
	const listedAt = (id: string) => `https://files.leadconnectorhq.com/file/${id}/talk.mp4`;
	const manifest = {
		version: 1,
		totalDurationSec: 420,
		parts: ids.map((fileId, i) => ({ fileId, startSec: i * 60, endSec: i * 60 + 60, overlapSec: 0, durationSec: 60 })),
	};
	const w = world({
		rows: { external_media_transcripts: [{ parts_json: manifest }] },
		ledger: ids.map((id, i) => hlRow({ id: `row-part-${i}`, ghl_media_id: id, url: uploadedAt(i) })),
	});
	const files = Object.fromEntries(ids.map((id) => [id, { folder: "from", url: listedAt(id) }]));
	const result = await moveSharedFile(w, files, {}, ids[0]);
	assert.equal(result.parts.length, 7);
	const expected = ids.flatMap((id, i) => [
		[listedAt(id), `https://cdn.test/new-${i + 1}.mp4`],
		[uploadedAt(i), `https://cdn.test/new-${i + 1}.mp4`],
		[id, `new-${i + 1}`],
	]);
	const target = (r: { fn: string; args: Record<string, unknown> }) =>
		r.fn === "replace_storage_ref_job_results" ? "mcp_jobs.result" : `${r.args.p_table}.${r.args.p_column}`;
	for (const at of [...REF_COLUMNS.map((c) => `${c.table_name}.${c.column_name}`), "mcp_jobs.result"]) {
		const calls = w.rewrites.filter((r) => target(r) === at);
		assert.deepEqual(calls.map((c) => (c.args.p_old as string[]).length), [20, 1], `${at}: at most 20 pairs a call`);
		assert.deepEqual(
			calls.flatMap((c) => (c.args.p_old as string[]).map((old, i) => [old, (c.args.p_new as string[])[i]])),
			expected,
			`${at}: every pair once, each part's URLs before its id`,
		);
	}
});

test("addresses: the labels files are listed under, and only this account's", () => {
	assert.deepEqual(highLevelAddress(SHARED_GHL_LOCATION_ID, " m-1 "), shared("m-1"));
	assert.deepEqual(highLevelAddress("own-location", "m-1"), at("HighLevel", "m-1"));
	assert.equal(highLevelAddress(null, "m-1"), null, "no location, no label");
	assert.equal(highLevelAddress("own-location", ""), null);

	// Included Storage (`{user}/included/…`) is gone: such a key names no listed file now.
	assert.equal(ownSupabaseAddress(U, "post-media", `${U}/included/clips/a.mp4`), null);
	assert.deepEqual(ownSupabaseAddress(U, "post-media", `${U}/my-files/1-a.mp4`), shared(`${U}/my-files/1-a.mp4`));
	assert.deepEqual(ownSupabaseAddress(U, "post-media", `trial-outputs/${U}/1-a.png`), shared(`trial-outputs/${U}/1-a.png`));
	assert.equal(ownSupabaseAddress(U, "post-media-private", `${U}/my-files/1-a.mp4`), null);
	assert.equal(ownSupabaseAddress(U, "post-media", `${U}/my-files/../${OTHER}/my-files/a.mp4`), null);
	assert.equal(ownSupabaseAddress(U, "post-media", `fleet/${U}/job.mp4`), null, "staging is no listed file");

	assert.deepEqual(ownSupabaseUrlAddress(U, `${SUPABASE}/${U}/my-files/my%20clip.mp4`), shared(`${U}/my-files/my clip.mp4`));
	assert.equal(ownSupabaseUrlAddress(U, "https://files.example.com/shared/static/abc.mp4"), null);
	assert.equal(ownSupabaseUrlAddress(U, "not a url"), null);

	assert.deepEqual(storedAddress(U, { ghl: { mediaId: "m-2", locationId: SHARED_GHL_LOCATION_ID } }), shared("m-2"));
	assert.deepEqual(storedAddress(U, { ghl: { mediaId: "m-2", locationId: "own" } }), at("HighLevel", "m-2"));
	assert.deepEqual(storedAddress(U, { supabase: { bucket: "post-media", path: `${U}/my-files/2-b.mp4` } }), shared(`${U}/my-files/2-b.mp4`));
	assert.equal(storedAddress(U, {}), null);

	assert.deepEqual(ledgerAddress({ userId: U, provider: "ghl", ghlMediaId: "m-3", ghlLocationId: "own" }), at("HighLevel", "m-3"));
	assert.equal(ledgerAddress({ userId: U, provider: "ghl", ghlMediaId: "m-3" }), null);
});

// ── A My Files file kept in Supabase before ──

const FALLBACK_PATH = `${U}/my-files/1-a.mp4`;
const FALLBACK_URL = `${SUPABASE}/${FALLBACK_PATH}`;
const fallbackRow = (extra: Record<string, unknown> = {}) => ({
	id: "row-1",
	user_id: U,
	url: FALLBACK_URL,
	filename: "a.mp4",
	content_type: "video/mp4",
	size_bytes: 2048,
	supabase_bucket: "post-media",
	supabase_path: FALLBACK_PATH,
	...extra,
});

// ── Document delete (source_delete_document) ───────────────────────────────

const DOC_URL = "https://assets.cdn.filesafe.space/loc/media/doc-1.txt";
const contextOf = (w: ReturnType<typeof world>) => ({ userId: U, supabase: w.db }) as unknown as McpToolContext;
/** Shared HighLevel for a document delete, its deletes logged with the rest. */
const myFilesDeletes = (w: ReturnType<typeof world>): DocumentDeleteDeps => ({
	getValidLocationToken: async () => "token",
	deleteGhlMediaWithToken: async (args) => {
		w.events.push(`ghl.delete ${args.mediaId}`);
	},
	isOwnSharedFile: async () => true,
});
const deleteFallbackDoc = (w: ReturnType<typeof world>) =>
	deleteOwnedDocument(contextOf(w), { fileId: FALLBACK_PATH, url: FALLBACK_URL }, myFilesDeletes(w));
const deleteSharedDoc = (w: ReturnType<typeof world>) =>
	deleteOwnedDocument(contextOf(w), { fileId: "doc-1", url: DOC_URL }, myFilesDeletes(w));

test("a document delete frees the address its bytes were at, after they go", async () => {
	// Kept on Supabase while shared HighLevel was failing: its ledger row says where.
	const w = world({ rows: { storage_objects: [fallbackRow()] } });
	await canonicalOf(w.model, shared(FALLBACK_PATH));
	assert.deepEqual(await withFlag(true, () => deleteFallbackDoc(w)), { deleted: true, references: 0 });
	assert.equal(w.idOf(shared(FALLBACK_PATH)), undefined, "the path is free for the next file");
	assert.ok(w.first(`storage.remove ${FALLBACK_PATH}`) < w.first("identity source_file_remove_alias"));
	assert.ok(!w.events.some((e) => e.startsWith("ghl.delete")));

	// In shared HighLevel (no row, or a row with no Supabase path): its media id in My Files.
	for (const rows of [[], [{ id: "row-2", supabase_bucket: null, supabase_path: null }]]) {
		const ghl = world({ rows: { storage_objects: rows, ghl_locations: [{ id: "loc-row" }] } });
		await canonicalOf(ghl.model, shared("doc-1"));
		const other = await canonicalOf(ghl.model, shared("doc-2"));
		assert.deepEqual(await withFlag(true, () => deleteSharedDoc(ghl)), { deleted: true, references: 0 });
		assert.equal(ghl.idOf(shared("doc-1")), undefined);
		assert.equal(ghl.idOf(shared("doc-2")), other, "only the deleted file's address");
		assert.ok(ghl.first("ghl.delete doc-1") < ghl.first("identity source_file_remove_alias"));
	}

	// An update's old copy goes through the same delete.
	const src = read("lib/mcp/tools/sources.ts");
	assert.match(src, /if \(created\.url !== current\.url && current\.url\.includes\("\/my-files\/"\)\) \{\s*await deleteOwnedDocument\(ctx, current\)/);
	assert.match(src, /const out = await deleteOwnedDocument\(ctx, ref\);/);
});

test("a document delete still in use frees nothing; with identity failing it still deletes; with the flag off, no identity call", async () => {
	const used = world({ rows: { storage_objects: [fallbackRow()] }, refs: 2 });
	const id = await canonicalOf(used.model, shared(FALLBACK_PATH));
	assert.deepEqual(await withFlag(true, () => deleteFallbackDoc(used)), { deleted: false, references: 2 });
	assert.ok(!used.events.some((e) => e.startsWith("storage.remove")));
	assert.deepEqual(used.identityCalls(), []);
	assert.equal(used.idOf(shared(FALLBACK_PATH)), id);

	for (const failIdentity of ["throw", "error"] as const) {
		const failing = world({ rows: { storage_objects: [fallbackRow()] }, failIdentity });
		const { result, warned } = await quietly(() => withFlag(true, () => deleteFallbackDoc(failing)));
		assert.deepEqual(result, { deleted: true, references: 0 }, failIdentity);
		assert.ok(failing.events.includes(`storage.remove ${FALLBACK_PATH}`));
		assert.equal(warned.filter((l) => l.startsWith("[source-identity] document delete:")).length, 1, failIdentity);
	}

	// A HighLevel delete that fails leaves the address naming its file: the bytes are still there.
	const refused = world({ rows: { storage_objects: [], ghl_locations: [{ id: "loc-row" }] } });
	await canonicalOf(refused.model, shared("doc-1"));
	await assert.rejects(
		withFlag(true, () =>
			deleteOwnedDocument(contextOf(refused), { fileId: "doc-1", url: DOC_URL }, {
				getValidLocationToken: async () => "token",
				deleteGhlMediaWithToken: async () => {
					throw new Error("HighLevel 429");
				},
				isOwnSharedFile: async () => true,
			}),
		),
		/HighLevel 429/,
	);
	assert.deepEqual(refused.identityCalls(), []);

	const off = world({ rows: { storage_objects: [fallbackRow()] } });
	const offShared = world({ rows: { storage_objects: [], ghl_locations: [{ id: "loc-row" }] } });
	assert.deepEqual(await withFlag(false, () => deleteFallbackDoc(off)), { deleted: true, references: 0 });
	assert.deepEqual(await withFlag(false, () => deleteSharedDoc(offShared)), { deleted: true, references: 0 });
	for (const w of [off, offShared]) {
		assert.deepEqual(w.identityCalls(), []);
		assert.equal(w.identity.calls.length, 0);
	}
	assert.ok(off.events.includes(`storage.remove ${FALLBACK_PATH}`) && offShared.events.includes("ghl.delete doc-1"));
});

test("a document that is not in the person's own folder is not deleted, whoever named it", async () => {
	for (const isOwnSharedFile of [async () => false, async () => Promise.reject(new Error("the listing broke off"))]) {
		const w = world({ rows: { storage_objects: [], ghl_locations: [{ id: "loc-row" }] } });
		const id = await canonicalOf(w.model, shared("doc-1"));
		await assert.rejects(
			withFlag(true, () => deleteOwnedDocument(contextOf(w), { fileId: "doc-1", url: "https://files.leadconnectorhq.com/my-files/notes.md" }, { ...myFilesDeletes(w), isOwnSharedFile })),
			/Document not found in My Files\.|the listing broke off/,
		);
		assert.ok(!w.events.some((e) => e.startsWith("ghl.delete")));
		assert.equal(w.idOf(shared("doc-1")), id, "its address goes on naming it");
	}
});

test("a document delete marks its upload's row by media id when the listing gives another URL", async () => {
	const uploaded = {
		id: "row-doc",
		user_id: U,
		provider: "ghl",
		url: "https://assets.cdn.filesafe.space/loc/media/6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d.md",
		ghl_media_id: "doc-1",
		ghl_location_id: SHARED_GHL_LOCATION_ID,
		size_bytes: 300,
		kind: "asset",
	};
	const theirs = { ...uploaded, id: "row-theirs", user_id: OTHER, url: "https://cdn.test/theirs.md" };
	const w = world({ rows: { ghl_locations: [{ id: "loc-row" }] }, ledger: [uploaded, theirs] });
	const listed = { fileId: "doc-1", url: "https://files.leadconnectorhq.com/file/0123456789abcdef01234567/notes.md" };
	assert.deepEqual(await deleteOwnedDocument(contextOf(w), listed, myFilesDeletes(w)), { deleted: true, references: 0 });
	assert.ok(w.events.includes("ghl.delete doc-1"));
	assert.deepEqual(
		w.ledger.map((r) => [r.id, r.delete_reason, r.deleted_at == null]),
		[
			["row-doc", "source_delete_document", false],
			["row-theirs", null, true],
		],
		"marked once, by its media id; another account's row untouched",
	);
	assert.equal(w.events.filter((e) => e === "storage_objects.update").length, 1);
});

test("marking a deleted HighLevel file's rows takes this account's live rows here, by media id or URL", async () => {
	const db = identityDb();
	const row = (id: string, extra: Record<string, unknown>) =>
		db.ledgerRow({ id, user_id: U, provider: "ghl", url: `https://cdn.test/${id}.png`, ghl_media_id: "m-5", ghl_location_id: SHARED_GHL_LOCATION_ID, ...extra });
	row("by-id", {});
	row("by-url", { ghl_media_id: null, url: "https://cdn.test/kept.png" });
	row("no-location", { ghl_location_id: null });
	row("theirs", { user_id: OTHER });
	row("elsewhere", { ghl_location_id: "own-location" });
	row("already", { deleted_at: "2026-11-02T00:00:00.000Z", delete_reason: "unreferenced" });
	row("other-file", { ghl_media_id: "m-6" });
	const marked = await markGhlFileDeleted(
		{ userId: U, locationId: SHARED_GHL_LOCATION_ID, mediaId: "m-5", urls: ["https://cdn.test/kept.png"] },
		"filed into the folder picked under Save to",
		db.db as unknown as SupabaseClient,
	);
	assert.deepEqual(marked.sort(), ["by-id", "by-url", "no-location"]);
	assert.deepEqual(
		db.ledger.filter((r) => r.deleted_at != null).map((r) => [r.id, r.delete_reason]),
		[
			["by-id", "filed into the folder picked under Save to"],
			["by-url", "filed into the folder picked under Save to"],
			["no-location", "filed into the folder picked under Save to"],
			["already", "unreferenced"],
		],
	);

	// Filing a generated still into its folder marks the top copy this way, not by URL alone
	// (HighLevel's own integrations/highlevel/file-generated.ts).
	assert.doesNotMatch(read("lib/storage/generated-save-to.ts"), /from\("storage_objects"\)/);
	const saveTo = read("integrations/highlevel/file-generated.ts");
	assert.doesNotMatch(saveTo, /from\("storage_objects"\)/);
	assert.match(
		saveTo,
		/ledger\.markGhlFileDeleted\(\s*\{ userId: opts\.userId, locationId: target\.location_id, mediaId: opts\.ghlMediaId, urls: \[opts\.url\] \},\s*"filed into the folder picked under Save to",/,
	);
});

// ── The upload ledger ──────────────────────────────────────────────────────

test("an upload's measurement is kept on its file, never merged, and owned only when this server knows the id", async () => {
	const w = world();
	const record = {
		userId: U,
		provider: "ghl" as const,
		url: "https://cdn.test/m-2.mp4",
		ghlMediaId: "m-2",
		ghlLocationId: SHARED_GHL_LOCATION_ID,
		sizeBytes: 4096,
		sampled: { sizeBytes: 4096, fingerprint: FP },
	};
	await withFlag(true, () => recordStorageObject(record, w.db));
	const set = w.identity.calls.find((c) => c.fn === "source_file_set_fingerprint");
	assert.ok(set);
	assert.deepEqual(
		[set.args.p_provider, set.args.p_file_id, set.args.p_merge, set.args.p_user_id],
		["SharedStorage", "m-2", false, U],
	);
	const file = w.identity.files.get(w.idOf(shared("m-2")) ?? "");
	assert.deepEqual([file?.size_bytes, file?.fingerprint], [4096, FP]);
	assert.ok(w.first("storage_objects.upsert") < w.first("identity "));

	const reported = world();
	await withFlag(true, () =>
		recordStorageObject({ ...record, ghlMediaId: "m-3", url: "https://cdn.test/m-3.mp4", fileIdFromBrowser: true }, reported.db),
	);
	assert.equal(reported.identity.calls.find((c) => c.fn === "source_file_set_fingerprint")?.args.p_user_id, null);
	assert.equal(reported.aliasOf(shared("m-3"))?.user_id, null, "a reported id is not this account's by its word");

	const fallback = world();
	await withFlag(true, () =>
		recordStorageObject(
			{ userId: U, provider: "supabase", url: FALLBACK_URL, supabaseBucket: "post-media", supabasePath: FALLBACK_PATH, sampled: { sizeBytes: 9000, fingerprint: FP } },
			fallback.db,
		),
	);
	assert.equal(fallback.aliasOf(shared(FALLBACK_PATH))?.user_id, U);
});

test("the ledger without a measurement, with the flag off, or with identity failing", async () => {
	const record = {
		userId: U,
		provider: "ghl" as const,
		url: "https://cdn.test/m-2.mp4",
		ghlMediaId: "m-2",
		ghlLocationId: "own",
		sampled: { sizeBytes: 4096, fingerprint: FP },
	};
	const bare = world();
	await withFlag(true, () => recordStorageObject({ ...record, sampled: null }, bare.db));
	assert.deepEqual(bare.identityCalls(), [], "nothing measured, nothing to keep");

	const off = world();
	await withFlag(false, () => recordStorageObject(record, off.db));
	assert.deepEqual(off.identityCalls(), []);
	assert.ok(off.events.includes("storage_objects.upsert"));

	const failing = world({ failIdentity: "throw" });
	const { warned } = await quietly(() => withFlag(true, () => recordStorageObject(record, failing.db)));
	assert.ok(failing.events.includes("storage_objects.upsert"), "the ledger row is written regardless");
	assert.ok(warned.some((l) => l.startsWith("[source-identity] upload:")));
});

// ── Link import ────────────────────────────────────────────────────────────

test("a link import names its copy; a folder import's copy joins the provider file", async () => {
	const w = world();
	const copy = at("HighLevel", "m-5");
	await withFlag(true, () => noteHostedCopy(w.db, { url: "https://cdn.test/m-5.mp4", hosted: true, copy }, { userId: U }));
	assert.ok(w.idOf(copy), "the copy is the first address of its content");
	assert.deepEqual(w.identityCalls(), ["identity source_file_ids"]);

	const original = at("HighLevel", "hl-9");
	const folder = world();
	const id = await canonicalOf(folder.model, original);
	await withFlag(true, () =>
		noteHostedCopy(folder.db, { url: "https://cdn.test/m-6.mp4", hosted: true, copy: at("SharedStorage", "m-6") }, { userId: U, original }),
	);
	assert.equal(folder.idOf(at("SharedStorage", "m-6")), id);
	assert.equal(folder.idOf(original), id, "the provider's file is not moved, so it stays");
	assert.equal(folder.aliasOf(at("SharedStorage", "m-6"))?.user_id, U);
});

test("a link import with no copy, the flag off, or identity failing makes no difference", async () => {
	const none = world();
	await withFlag(true, () => noteHostedCopy(none.db, { url: "https://cdn.test/x.mp4", hosted: true, note: "Already a permanent storage URL." }, { userId: U }));
	assert.deepEqual(none.identityCalls(), []);

	const off = world();
	await withFlag(false, () => noteHostedCopy(off.db, { url: "u", hosted: true, copy: at("HighLevel", "m-7") }, { userId: U, original: at("HighLevel", "b") }));
	assert.deepEqual(off.identityCalls(), []);

	const failing = world({ failIdentity: "error" });
	const { warned } = await quietly(() =>
		withFlag(true, () => noteHostedCopy(failing.db, { url: "u", hosted: true, copy: at("HighLevel", "m-8") }, { userId: U })),
	);
	assert.ok(warned.some((l) => l.startsWith("[source-identity] link import:")));

	const src = read("lib/mcp/tools/sources.ts");
	// Our server's copy (the paid plan's path; a file the owner's own computer pulled is an ordinary upload).
	const urlImport = src.slice(src.indexOf("\t\t\t\timported = await importMediaLinkServerSide({"));
	assert.match(urlImport.slice(0, 500), /await noteHostedCopy\(ctx\.supabase, imported, \{ userId: ctx\.userId \}\)/);
	// source_add_folder's copy goes through its stand-in table (FolderAddDeps).
	const folderImport = src.slice(src.indexOf("const imported = await use.importMediaLinkServerSide({"));
	assert.match(folderImport.slice(0, 500), /noteHostedCopy\(ctx\.supabase, imported, \{\s*userId: ctx\.userId,\s*original: \{ provider, fileId: item\.id \},/);
	assert.match(read("lib/mcp/hosted-import.ts"), /copy: storedAddress\(internalUserId, result\)/);
});

// ── Template re-hosting ────────────────────────────────────────────────────

const ASSET = new Uint8Array(5000).fill(3);
const rehosted =
	(stored: Partial<AccountUploadResult>) =>
	async (): Promise<AccountUploadResult> => ({ url: "https://assets.cdn.filesafe.space/loc/media/m-9.png", storage: "ghl", ...stored });

async function rehost(w: ReturnType<typeof world>, url: string, upload: () => Promise<AccountUploadResult>) {
	// Only this install's own storage is re-hosted: SUPABASE is it here.
	const before = process.env.PUBLIC_SUPABASE_URL;
	process.env.PUBLIC_SUPABASE_URL = new URL(SUPABASE).origin;
	try {
		return await withFetch(
			() => new Response(ASSET, { headers: { "content-type": "image/png" } }),
			() => ensureGhlUrlForTemplate(U, url, "logo.png", { uploadForUser: upload, supabase: w.db }),
		);
	} finally {
		if (before === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = before;
	}
}

test("template re-hosting returns the new URL when identity fails, and calls nothing with the flag off", async () => {
	const key = `${U}/included/brand/logo.png`;
	const upload = rehosted({ ghl: { mediaId: "m-9", locationId: "own-location" } });
	const failing = world({ failIdentity: "throw" });
	const { result, warned } = await quietly(() => withFlag(true, () => rehost(failing, `${SUPABASE}/${key}`, upload)));
	assert.equal(result, "https://assets.cdn.filesafe.space/loc/media/m-9.png");
	assert.ok(warned.some((l) => l.startsWith("[source-identity] template re-hosting:")));

	const off = world();
	assert.equal(await withFlag(false, () => rehost(off, `${SUPABASE}/${key}`, upload)), "https://assets.cdn.filesafe.space/loc/media/m-9.png");
	assert.deepEqual(off.identityCalls(), []);
});

// ── What stays out ─────────────────────────────────────────────────────────

test("no browser bundle reaches the identity modules", () => {
	// The upload code that runs in the tab measures with the fingerprint module only.
	for (const path of ["lib/storage/app-upload.ts", "lib/upload/chunked.ts", "lib/source/bundle/fingerprint.ts"]) {
		assert.doesNotMatch(read(path), /source-identity/, path);
	}
	// Lazy imports from client code reach these server modules, so they load
	// identity only inside the server functions that use it.
	assert.doesNotMatch(read("integrations/highlevel/shared-storage.ts"), /source\/identity-write/, "the re-hosted copy's identity moved to lib/my-files/upload.ts");
	for (const path of ["lib/my-files/upload.ts", "lib/storage/object-ledger.ts"]) {
		const source = read(path);
		assert.doesNotMatch(source, /^import (?!type )[^;]*from "@\/lib\/source\/identity/m, `${path} imports identity statically`);
		assert.match(source, /await import\("@\/lib\/source\/identity-write"\)/, path);
	}
});
