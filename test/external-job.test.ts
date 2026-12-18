/**
 * A generation on a person's own AI account as an mcp_jobs row
 * (lib/generators/external-job.ts), against a fake adapter and an in-memory mcp_jobs table:
 * no vendor, no database and no storage is called.
 *
 * What these hold in place: the row is filed as running with its stamps and never holds a key;
 * a submit that fails leaves no running row; a webhook, the recovery poll and a status read
 * that all see "finished" copy the files once; a failed copy leaves the row running and the
 * next try finishes it without copying a file twice; each way a job ends without a file has a
 * fixed sentence that no retry pattern matches; cancel, the age cap, a missing key and a
 * refused key; and that the fleet's job classes and plan rules do not take such a job for
 * one of ours.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { jobClassFor, occupancyClassForTool, shouldStampComfyJob } from "../lib/fleet/features";
import {
	cancelExternalJob,
	EXTERNAL_COPY_HOLD_MS,
	EXTERNAL_JOB_HARD_MAX_AGE_MS,
	EXTERNAL_JOB_MAX_AGE_MS,
	EXTERNAL_NO_REQUEST_ID_MS,
	EXTERNAL_PROMPT_REFUSED,
	EXTERNAL_STATUS_SETTLE_MS,
	type ExternalJobDeps,
	type ExternalJobEnd,
	externalCheckIntervalMs,
	externalJobError,
	externalJobResult,
	hasRunningExternalJobs,
	isExternalJob,
	listRunningExternalJobs,
	nextExternalCheckMs,
	PROVIDER_GENERATE_TOOL,
	promptTextsOf,
	resetExternalColumnsCheck,
	settleExternalJob,
	settleExternalJobByToken,
	startExternalJob,
	sweepExternalJobs,
} from "../lib/generators/external-job";
import { handleExternalJobStatus, handleMyExternalJobs, pageHasRunningExternalJobs } from "../lib/generators/external-job-http";
import { externalWatchDelayMs } from "../lib/generators/external-watch";
import { externalStampOf, hasExternalStamp, namesExternalProvider } from "../lib/generators/external-marker";
import type { ImportedProviderFile, ImportProviderResult } from "../lib/generators/import";
import {
	type ExternalStatus,
	type GeneratorProvider,
	ProviderError,
	type ProviderGenRequest,
	type ProviderModel,
	type ProviderSubmitContext,
} from "../lib/generators/types";
import { fleetFeatureForJob, runsOnOwnAiAccount, trialBucketForTool, trialCreditsForJob } from "../lib/job/requirements";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { isRetryableBrowserError } from "../lib/mcp/retryable";

const KEY = "sk-live-0123456789abcdef";
const SECRETS = { apiKey: KEY };
const USER = "user-1";
const OTHER = "user-2";
const T0 = Date.parse("2026-12-01T12:00:00.000Z");

// ── An in-memory mcp_jobs, spoken to the way supabase-js speaks to PostgREST ────────────────

type Row = Record<string, unknown>;

interface FakeDb {
	rows: Row[];
	/** Whether supabase/schema.sql is applied: the three external_* columns exist. */
	columns: boolean;
	now: () => number;
	/** Every write, in order: the table, the operation and what was sent. */
	writes: Array<{ op: "insert" | "update"; sent: Row }>;
	/** Fail the next update whose patch has this key, once. */
	failUpdateWith?: string;
	client: SupabaseClient;
}

const EXTERNAL_COLUMNS = ["external_provider", "external_request_id", "external_token"];

function valueAt(row: Row, column: string): unknown {
	// `args->__external->>token`, `args->>idempotencyKey`, `args->__external`
	const parts = column.split(/->>?/);
	let value: unknown = row;
	for (const part of parts) {
		if (!value || typeof value !== "object") return undefined;
		value = (value as Row)[part];
	}
	return value;
}

const isTime = (column: string) => column.endsWith("_at");
const same = (column: string, a: unknown, b: unknown) => (isTime(column) ? Date.parse(String(a)) === Date.parse(String(b)) : a === b);

function fakeDb(opts: { columns?: boolean; now?: () => number } = {}): FakeDb {
	const db: FakeDb = { rows: [], columns: opts.columns ?? true, now: opts.now ?? (() => T0), writes: [], client: null as never };
	const missing = (column: string) => !db.columns && EXTERNAL_COLUMNS.includes(column);

	class Query implements PromiseLike<{ data: unknown; error: unknown }> {
		private filters: Array<(row: Row) => boolean> = [];
		private error: { code: string; message: string } | null = null;
		private returning = false;
		private one = false;
		private max = Number.POSITIVE_INFINITY;
		private sort: { column: string; ascending: boolean } | null = null;
		constructor(
			private op: "select" | "insert" | "update",
			private sent: Row = {},
		) {}
		private where(column: string, test: (value: unknown) => boolean): this {
			if (missing(column)) this.error = { code: "42703", message: `column mcp_jobs.${column} does not exist` };
			this.filters.push((row) => test(valueAt(row, column)));
			return this;
		}
		select(_columns?: string): this {
			if (this.op !== "select") this.returning = true;
			return this;
		}
		eq(column: string, value: unknown): this {
			return this.where(column, (v) => same(column, v, value));
		}
		in(column: string, values: unknown[]): this {
			return this.where(column, (v) => values.includes(v));
		}
		gte(column: string, value: string): this {
			return this.where(column, (v) => Date.parse(String(v)) >= Date.parse(value));
		}
		lt(column: string, value: string): this {
			return this.where(column, (v) => Date.parse(String(v)) < Date.parse(value));
		}
		not(column: string, _operator: string, _value: null): this {
			return this.where(column, (v) => v !== null && v !== undefined);
		}
		order(column: string, o: { ascending: boolean }): this {
			this.sort = { column, ascending: o.ascending };
			return this;
		}
		limit(n: number): this {
			this.max = n;
			return this;
		}
		maybeSingle(): this {
			this.one = true;
			return this;
		}
		private run(): { data: unknown; error: unknown } {
			if (this.op === "insert") {
				db.writes.push({ op: "insert", sent: this.sent });
				const unknown = Object.keys(this.sent).find(missing);
				if (unknown) return { data: null, error: { code: "PGRST204", message: `Could not find the '${unknown}' column of 'mcp_jobs' in the schema cache` } };
				const at = new Date(db.now()).toISOString();
				db.rows.push({ created_at: at, updated_at: at, error: null, result: null, ...structuredClone(this.sent) });
				return { data: null, error: null };
			}
			if (this.error) return { data: null, error: this.error };
			let hits = db.rows.filter((row) => this.filters.every((f) => f(row)));
			if (this.op === "update") {
				db.writes.push({ op: "update", sent: this.sent });
				const unknown = Object.keys(this.sent).find(missing);
				if (unknown) return { data: null, error: { code: "PGRST204", message: `Could not find the '${unknown}' column of 'mcp_jobs' in the schema cache` } };
				if (db.failUpdateWith && db.failUpdateWith in this.sent) {
					db.failUpdateWith = undefined;
					return { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };
				}
				for (const row of hits) Object.assign(row, structuredClone(this.sent));
				if (!this.returning) return { data: null, error: null };
			}
			if (this.sort) {
				const { column, ascending } = this.sort;
				hits = [...hits].sort((a, b) => (Date.parse(String(a[column])) - Date.parse(String(b[column]))) * (ascending ? 1 : -1));
			}
			const out = hits.slice(0, this.max).map((row) => structuredClone(row));
			return { data: this.one ? (out[0] ?? null) : out, error: null };
		}
		// biome-ignore lint/suspicious/noThenProperty: supabase-js's query builder is awaited.
		then<A, B>(ok?: (value: { data: unknown; error: unknown }) => A | PromiseLike<A>, bad?: (reason: unknown) => B | PromiseLike<B>): PromiseLike<A | B> {
			// The statement runs when it is awaited, a tick later, like a request.
			return Promise.resolve()
				.then(() => this.run())
				.then(ok, bad);
		}
	}

	db.client = {
		from(table: string) {
			assert.equal(table, "mcp_jobs", "only the job table is read or written");
			return {
				select: (_columns?: string) => new Query("select"),
				insert: (sent: Row) => new Query("insert", sent),
				update: (sent: Row) => new Query("update", sent),
			};
		},
	} as unknown as SupabaseClient;
	return db;
}

// ── A fake vendor ───────────────────────────────────────────────────────────────────────────

const MODEL: ProviderModel = {
	id: "talk-1",
	label: "Talking video",
	output: "video",
	fields: [
		{ key: "script", label: "Script", type: "textarea", required: true },
		{ key: "voice", label: "Voice", type: "browse", browseKind: "voices" },
		{ key: "image", label: "Photo", type: "image" },
	],
};

const DONE: ExternalStatus = { state: "completed", outputs: [{ url: "https://files.vendor.example/out-1.mp4?sig=abc", mime: "video/mp4", durationSec: 8, width: 1280, height: 720 }] };

interface Vendor {
	adapter: GeneratorProvider;
	submits: Array<{ req: ProviderGenRequest; secrets: Record<string, string>; ctx: ProviderSubmitContext }>;
	polls: string[];
	cancels: string[];
	status: ExternalStatus | (() => ExternalStatus);
}

function vendor(over: Partial<GeneratorProvider> = {}): Vendor {
	const v: Vendor = { adapter: null as never, submits: [], polls: [], cancels: [], status: { state: "queued" } };
	v.adapter = {
		id: "heygen",
		verify: async () => ({}),
		browse: async () => ({ items: [] }),
		resolveImport: async () => {
			throw new ProviderError("unsupported", "not in this test");
		},
		models: async () => [MODEL],
		validate: (req) => (typeof req.input.script === "string" && req.input.script.trim() ? null : "Write a script first."),
		submit: async (req, secrets, ctx) => {
			v.submits.push({ req, secrets, ctx });
			return { requestId: `req-${v.submits.length}` };
		},
		poll: async (requestId) => {
			v.polls.push(requestId);
			return typeof v.status === "function" ? v.status() : v.status;
		},
		cancel: async (requestId) => {
			v.cancels.push(requestId);
		},
		...over,
	};
	return v;
}

interface World {
	db: FakeDb;
	vendor: Vendor;
	deps: ExternalJobDeps;
	clock: { now: number };
	stored: Array<{ url: string; name: string; jobId?: string; userId: string }>;
	marked: Array<{ userId: string; provider: string }>;
	ended: Array<{ id: string; error: string }>;
	/** What the next copies answer, in order; a copy with nothing queued succeeds. */
	copyAnswers: Array<Extract<ImportProviderResult, { ok: false }> | "ok" | "throw">;
	secretsFor: Record<string, Record<string, string> | null>;
}

function world(opts: { columns?: boolean; vendor?: Vendor } = {}): World {
	resetExternalColumnsCheck();
	const clock = { now: T0 };
	const w: World = {
		db: fakeDb({ columns: opts.columns, now: () => clock.now }),
		vendor: opts.vendor ?? vendor(),
		deps: {},
		clock,
		stored: [],
		marked: [],
		ended: [],
		copyAnswers: [],
		secretsFor: { [USER]: SECRETS },
	};
	w.deps = {
		generatorProvider: (id) => (id === "heygen" ? w.vendor.adapter : null),
		providerLabel: () => "HeyGen",
		getProviderSecrets: async (_supabase, userId) => w.secretsFor[userId] ?? null,
		markProviderNeedsReconnect: async (_supabase, userId, provider) => {
			w.marked.push({ userId, provider });
		},
		storeProviderFile: async (o) => {
			// A copy takes a while: long enough for a second caller to arrive.
			await new Promise((r) => setTimeout(r, 5));
			const answer = w.copyAnswers.shift() ?? "ok";
			if (answer === "throw") throw new Error("socket hang up");
			if (answer !== "ok") return answer;
			w.stored.push({ url: o.file.url, name: o.file.name, jobId: o.jobId, userId: o.userId });
			const n = w.stored.length;
			const file: ImportedProviderFile = { mediaId: `media-${n}`, url: `https://storage.example/u/${n}.mp4`, name: o.file.name || "HeyGen video", mediaType: "video", mime: "video/mp4" };
			return { ok: true, file, alreadyImported: false };
		},
		syncDomainOnJobEnd: async (_supabase, row, outcome) => {
			w.ended.push({ id: row.id, error: outcome.error });
		},
		now: () => clock.now,
		baseUrl: "https://app.example",
	};
	return w;
}

const REQUEST: ProviderGenRequest = { model: "talk-1", input: { script: "Hello from the test.", voice: "voice-9" } };

async function start(w: World, over: Partial<Parameters<typeof startExternalJob>[0]> = {}) {
	return startExternalJob({ supabase: w.db.client, userId: USER, provider: "heygen", request: REQUEST, ...over }, w.deps);
}

async function started(w: World, over: Partial<Parameters<typeof startExternalJob>[0]> = {}): Promise<Row> {
	const result = await start(w, over);
	assert.equal(result.ok, true, JSON.stringify(result));
	const row = w.db.rows.find((r) => r.id === (result as { jobId: string }).jobId);
	assert.ok(row);
	return row;
}

const settle = (w: World, row: Row, opts: { minIntervalMs?: number; touch?: boolean } = {}) =>
	settleExternalJob(w.db.client, String(row.id), { ...opts, deps: w.deps });

const stampOf = (row: Row) => externalStampOf(row.args) ?? assert.fail("the row has no stamp");

// ── Start ───────────────────────────────────────────────────────────────────────────────────

test("start files a running row with its stamps, the columns and no key, and submits with the job id and its own webhook", async () => {
	const w = world();
	const result = await start(w);
	assert.deepEqual({ ...result, jobId: "" }, { ok: true, jobId: "", requestId: "req-1", status: "running" });
	assert.equal(w.db.rows.length, 1);
	const row = w.db.rows[0] as Row;
	assert.equal(row.status, "running", "never pending: no claim, lane wake or pending sweep sees it");
	assert.equal(row.tool, PROVIDER_GENERATE_TOOL);
	assert.equal(row.user_id, USER);
	assert.equal(row.external_provider, "heygen");
	assert.equal(row.external_request_id, "req-1");
	const token = String(row.external_token);
	assert.match(token, /^[A-Za-z0-9_-]{32}$/, "24 random bytes");
	const args = row.args as Row;
	assert.deepEqual(args.__external, { provider: "heygen", model: "talk-1", requestId: "req-1" }, "with the column there, the token stays out of args");
	assert.equal(args.__retried, true, "every redispatch path leaves it alone");
	assert.equal(args.__noTrial, true, "no free credit is spent");
	assert.deepEqual(args.input, REQUEST.input);
	assert.equal(isExternalJob(row), true);
	assert.equal(hasExternalStamp(row.args), true);

	const [submit] = w.vendor.submits;
	assert.equal(submit?.ctx.idempotencyKey, row.id, "the job id is the vendor's idempotency key");
	assert.equal(submit?.ctx.webhookUrl, `https://app.example/api/providers/webhook/${token}`);
	assert.equal(submit?.secrets.apiKey, KEY, "the adapter gets the starter's key");
	assert.equal(JSON.stringify(w.db.rows).includes(KEY), false, "and the row never does");
	assert.equal(JSON.stringify(w.db.writes).includes(KEY), false);
	// The row is there before the vendor is called, so a fast webhook finds it.
	assert.equal(w.db.writes[0]?.op, "insert");
});

test("the adapter is handed a reader for its inputs that acts as the job's starter, never as anyone the request names", async () => {
	const w = world();
	const asked: Array<{ userId: string; address: string; timeoutMs?: number }> = [];
	w.deps.readProviderInput = async (_supabase, userId, address, opts) => {
		asked.push({ userId, address, timeoutMs: opts?.timeoutMs });
		return null;
	};
	await start(w);
	const [submit] = w.vendor.submits;
	assert.equal(typeof submit?.ctx.readInput, "function");
	assert.equal(await submit?.ctx.readInput?.("https://files.example/in.png", { timeoutMs: 4_000 }), null);
	assert.deepEqual(asked, [{ userId: USER, address: "https://files.example/in.png", timeoutMs: 4_000 }]);
});

test("before the migration the same job is filed without the columns, the token rides in the stamp and a webhook finds it", async () => {
	const w = world({ columns: false });
	const row = await started(w);
	assert.equal("external_provider" in row, false);
	assert.equal(row.status, "running");
	const stamp = stampOf(row);
	assert.match(String(stamp.token), /^[A-Za-z0-9_-]{32}$/);
	assert.equal(stamp.requestId, "req-1");
	assert.equal(w.vendor.submits[0]?.ctx.webhookUrl, `https://app.example/api/providers/webhook/${stamp.token}`);
	assert.equal(isExternalJob(row), true, "the stamp marks it");
	// A second start does not try the columns again inside five minutes.
	const inserts = () => w.db.writes.filter((x) => x.op === "insert").length;
	const before = inserts();
	await started(w);
	assert.equal(inserts() - before, 1);

	w.vendor.status = DONE;
	assert.equal(await settleExternalJobByToken(w.db.client, String(stamp.token), { deps: w.deps }), "completed");
	assert.equal(row.status, "done");
	assert.equal(await settleExternalJobByToken(w.db.client, "x".repeat(32), { deps: w.deps }), "not_external");
});

test("a webhook finds its job by the token column, and a wrong or malformed token finds nothing", async () => {
	const w = world();
	const row = await started(w);
	const other = await started(w);
	w.vendor.status = { state: "running", progress: 0.4 };
	assert.equal(await settleExternalJobByToken(w.db.client, String(row.external_token), { deps: w.deps }), "still_running");
	assert.deepEqual(w.vendor.polls, ["req-1"], "only that job is asked about");
	assert.equal((row.progress as Row).progress, 40);
	assert.equal((other.progress as Row).progress, 2);
	for (const bad of ["", "short", "x".repeat(32), `${row.external_token}'; drop table mcp_jobs`, "a".repeat(300)]) {
		assert.equal(await settleExternalJobByToken(w.db.client, bad, { deps: w.deps }), "not_external");
	}
	assert.equal(w.vendor.polls.length, 1);
});

test("not connected, an unknown provider, an unknown model, a bad input and a refused prompt file no row and call no vendor", async () => {
	const w = world();
	w.secretsFor[USER] = null;
	assert.deepEqual(await start(w), { ok: false, code: "not_connected", message: "Connect your HeyGen account in Settings first." });
	w.secretsFor[USER] = SECRETS;
	assert.equal((await start(w, { provider: "nobody" })).ok, false);
	assert.equal(((await start(w, { provider: "nobody" })) as { code: string }).code, "unknown_provider");
	assert.deepEqual(await start(w, { request: { model: "nope", input: { script: "x" } } }), { ok: false, code: "invalid_request", message: "HeyGen has no model called that." });
	assert.deepEqual(await start(w, { request: { model: "talk-1", input: {} } }), { ok: false, code: "invalid_request", message: "Write a script first." });
	// The check the Comfy and Chrome picture tools run, on every piece of free text.
	assert.deepEqual(await start(w, { request: { model: "talk-1", input: { script: "a toddler waving" } } }), { ok: false, code: "refused", message: EXTERNAL_PROMPT_REFUSED });
	assert.deepEqual(
		await start(w, { request: { model: "talk-1", input: { script: "A calm intro.", scenes: [{ text: "then a schoolgirl walks in" }] } } }),
		{ ok: false, code: "refused", message: EXTERNAL_PROMPT_REFUSED },
		"text the form does not describe is checked too",
	);
	// Someone else's key is never used: the lookup is by the caller's own id.
	assert.equal(((await start(w, { userId: OTHER })) as { code: string }).code, "not_connected");
	assert.equal(w.db.rows.length, 0);
	assert.equal(w.vendor.submits.length, 0);
});

test("the prompt check reads words, not picks or addresses", () => {
	assert.deepEqual(
		promptTextsOf({ model: "talk-1", input: { script: " Hello ", voice: "kid-voice-3", image: "https://cdn.example/child.jpg", extra: { caption: "Bye", link: "https://x.example/baby" }, n: 3 } }, MODEL),
		["Hello", "Bye"],
	);
});

test("a submit the vendor refuses leaves no running row; a refused key also marks the connection", async () => {
	for (const [code, expected, marks] of [
		["bad_key", "not_connected", 1],
		["invalid_request", "invalid_request", 0],
		["no_credit", "refused", 0],
		["unavailable", "provider_error", 0],
		["rate_limited", "provider_error", 0],
	] as const) {
		const w = world({
			vendor: vendor({
				submit: async () => {
					throw new ProviderError(code, `The vendor said no to ${KEY}.`);
				},
			}),
		});
		const result = await start(w);
		assert.equal(result.ok, false);
		assert.equal((result as { code: string }).code, expected, code);
		assert.equal(JSON.stringify(result).includes(KEY), false, "the vendor's words lose the key");
		assert.equal(w.db.rows.length, 1);
		assert.equal(w.db.rows[0]?.status, "error", `${code}: the row is closed, not left running`);
		assert.equal(w.db.rows[0]?.error, (result as { message: string }).message);
		assert.ok(w.db.rows[0]?.finished_at);
		assert.equal(w.marked.length, marks, code);
		assert.equal(JSON.stringify(w.db.rows).includes(KEY), false);
		// And nothing later revives it.
		assert.equal(await settle(w, w.db.rows[0] as Row), "already_settled");
	}
	// Something that is not a ProviderError is never quoted.
	const w = world({
		vendor: vendor({
			submit: async () => {
				throw new Error(`boom ${KEY}`);
			},
		}),
	});
	assert.deepEqual(await start(w), { ok: false, code: "provider_error", message: "HeyGen could not be reached. Try again." });
	assert.equal(w.db.rows[0]?.status, "error");
});

test("a repeat with the same idempotency key returns the job already started", async () => {
	const w = world();
	const first = await start(w, { idempotencyKey: "panel-1" });
	const again = await start(w, { idempotencyKey: "panel-1" });
	assert.deepEqual(again, first);
	assert.equal(w.vendor.submits.length, 1);
	assert.equal(w.db.rows.length, 1);
	// Another account's same key, and another key, are other jobs.
	w.secretsFor[OTHER] = { apiKey: "sk-other-999999" };
	const theirs = await start(w, { userId: OTHER, idempotencyKey: "panel-1" });
	const next = await start(w, { idempotencyKey: "panel-2" });
	assert.equal(new Set([first, theirs, next].map((r) => (r as { jobId: string }).jobId)).size, 3);
	// A failed first try does not block a second.
	(w.db.rows[0] as Row).status = "error";
	assert.notEqual(((await start(w, { idempotencyKey: "panel-1" })) as { jobId: string }).jobId, (first as { jobId: string }).jobId);
});

test("a key never reaches the row: not from the tool's args, a vendor's sentence or the result", async () => {
	const w = world();
	const row = await started(w, { tool: "editor_generate_image", args: { prompt: "a red door", note: `pasted ${KEY} by mistake`, nested: [{ k: KEY }] } });
	assert.equal(JSON.stringify(row).includes(KEY), false);
	assert.equal(((row.args as Row).note as string).includes("…"), true);
	w.vendor.status = { state: "failed", message: `Auth header ${KEY} was fine but the render broke` };
	assert.equal(await settle(w, row), "failed");
	assert.equal(JSON.stringify(row).includes(KEY), false);
	assert.match(String((row.result as Row).detail), /the render broke/);
	assert.equal(JSON.stringify(w.db.writes).includes(KEY), false, "no write ever carried it");
});

// ── Settle ──────────────────────────────────────────────────────────────────────────────────

test("a webhook, the recovery poll and a status read that all see it finished copy the files once", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	w.clock.now += 90_000;
	const outcomes = await Promise.all([
		settleExternalJobByToken(w.db.client, String(row.external_token), { deps: w.deps }),
		settle(w, row, { touch: true }),
		settle(w, row, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS }),
	]);
	assert.deepEqual([...outcomes].sort(), ["completed", "still_running", "still_running"]);
	assert.equal(w.stored.length, 1, "one copy");
	assert.deepEqual(w.stored[0], { url: "https://files.vendor.example/out-1.mp4?sig=abc", name: "Hello from the test.", jobId: String(row.id), userId: USER });
	assert.equal(row.status, "done");
	assert.deepEqual(row.result, {
		ok: true,
		files: [{ mediaId: "media-1", url: "https://storage.example/u/1.mp4", name: "Hello from the test.", mediaType: "video", mime: "video/mp4" }],
		provider: "heygen",
		model: "talk-1",
	});
	assert.equal(JSON.stringify(row).includes("files.vendor.example"), false, "the vendor's short-lived address is not kept");
	assert.deepEqual(row.progress, { phase: "done", message: "Saved to your library", progress: 100 });
	assert.ok(row.finished_at);
	assert.deepEqual((row.args as Row).__external, { provider: "heygen", model: "talk-1", requestId: "req-1" }, "the copy hold is gone");
	// Later callers do nothing more.
	assert.equal(await settle(w, row), "already_settled");
	assert.equal(w.stored.length, 1);
});

test("while one caller copies, another that arrives later leaves the job alone until the hold lapses", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	// A copy that never returns: its function was cut off.
	let release: () => void = () => {};
	const original = w.deps.storeProviderFile;
	w.deps.storeProviderFile = () => new Promise((resolve) => (release = () => resolve({ ok: false, code: "failed", message: "cut off" })));
	const first = settle(w, row);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(stampOf(row).holdUntil, T0 + EXTERNAL_COPY_HOLD_MS);
	const polls = w.vendor.polls.length;
	w.clock.now += 60_000;
	assert.equal(await settle(w, row, { touch: true }), "still_running");
	assert.equal(w.vendor.polls.length, polls, "the vendor is not asked while a copy is held");
	assert.equal(Date.parse(String(row.updated_at)), w.clock.now, "the recovery poll moves it to the back of its list");
	// Once the hold lapses, the next caller takes the copy up.
	w.deps.storeProviderFile = original;
	w.clock.now = T0 + EXTERNAL_COPY_HOLD_MS + 1000;
	assert.equal(await settle(w, row), "completed");
	assert.equal(w.stored.length, 1);
	release();
	assert.equal(await first, "still_running", "the cut-off caller's late write changes nothing");
	assert.equal(row.status, "done");
});

test("a copy that fails leaves the job running, and the next try finishes it without copying a file twice", async () => {
	const w = world();
	const row = await started(w);
	const outputs = (n: number) => ({
		state: "completed" as const,
		outputs: [1, 2, 3].map((i) => ({ url: `https://files.vendor.example/out-${i}.png?try=${n}`, mime: "image/png" })),
	});
	let asked = 0;
	w.vendor.status = () => outputs(++asked);
	// The first file is saved, the second fails: the vendor's address will have expired by the next try.
	w.copyAnswers.push("ok", { ok: false, code: "failed", message: "Could not save this file to your storage. Try again." });
	assert.equal(await settle(w, row), "still_running");
	assert.equal(row.status, "running", "not failed, and not done with a warning");
	assert.equal(row.result, null);
	const waiting = stampOf(row);
	assert.equal(waiting.copyTries, 1);
	assert.equal(waiting.holdUntil, T0 + 30_000, "30 s before the next try");
	assert.equal(waiting.files?.[0]?.mediaId, "media-1");
	assert.equal(waiting.files?.[1], null);
	assert.equal((row.progress as Row).message, "Saving to your library did not work. Trying again shortly.");

	// Inside the wait nobody copies.
	w.clock.now += 20_000;
	assert.equal(await settle(w, row), "still_running");
	assert.equal(w.stored.length, 1);
	// A thrown copy is the same as a failed one, and the wait doubles.
	w.clock.now = T0 + 31_000;
	w.copyAnswers.push("throw");
	assert.equal(await settle(w, row), "still_running");
	assert.equal(stampOf(row).copyTries, 2);
	assert.equal(stampOf(row).holdUntil, w.clock.now + 60_000);

	w.clock.now += 61_000;
	assert.equal(await settle(w, row), "completed");
	assert.equal(row.status, "done");
	assert.deepEqual(
		w.stored.map((s) => s.url),
		["https://files.vendor.example/out-1.png?try=1", "https://files.vendor.example/out-2.png?try=3", "https://files.vendor.example/out-3.png?try=3"],
		"the first file once, the rest from the fresh addresses",
	);
	assert.deepEqual(
		((row as { result: Row }).result.files as ImportedProviderFile[]).map((f) => f.mediaId),
		["media-1", "media-2", "media-3"],
	);
	assert.equal("copyTries" in ((row.args as Row).__external as Row), false);
});

test("a full account waits longer and says why; a file that can never be kept ends the job", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	w.copyAnswers.push({ ok: false, code: "storage_full", message: "Your storage is full. Free some space or upgrade." });
	assert.equal(await settle(w, row), "still_running");
	assert.equal(stampOf(row).holdUntil, T0 + 15 * 60_000);
	assert.equal((row.progress as Row).message, "Your storage is full. Free some space or upgrade.");
	assert.equal(row.status, "running");

	for (const code of ["not_importable", "too_large"] as const) {
		const v = world();
		const r = await started(v);
		v.vendor.status = DONE;
		v.copyAnswers.push({ ok: false, code, message: "This file is not a picture, a video or a sound, so it was not copied." });
		assert.equal(await settle(v, r), "failed");
		assert.equal(r.status, "error");
		assert.equal(r.error, externalJobError("unsaveable", "HeyGen"));
	}
});

test("a completed row that could not be written keeps what was copied, and the next try only writes", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	w.db.failUpdateWith = "result";
	assert.equal(await settle(w, row), "still_running");
	assert.equal(row.status, "running");
	assert.equal(stampOf(row).files?.[0]?.mediaId, "media-1");
	w.clock.now += 1000;
	assert.equal(await settle(w, row), "completed");
	assert.equal(w.stored.length, 1, "nothing is copied again");
});

test("waiting: progress moves forward, a status read asks at most every ten seconds, a vendor that is down changes nothing", async () => {
	const w = world();
	const row = await started(w);
	assert.equal(await settle(w, row, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS }), "still_running");
	assert.equal(w.vendor.polls.length, 0, "just started: not asked yet");
	w.clock.now += 11_000;
	assert.equal(await settle(w, row, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS }), "still_running");
	assert.equal(w.vendor.polls.length, 1);
	assert.deepEqual(row.progress, { phase: "external", stage: "queued", message: "Waiting in HeyGen's queue", progress: 5 });
	assert.equal(Date.parse(String(row.updated_at)), w.clock.now, "asking touches the row");
	w.clock.now += 3000;
	assert.equal(await settle(w, row, { minIntervalMs: EXTERNAL_STATUS_SETTLE_MS }), "still_running");
	assert.equal(w.vendor.polls.length, 1, "three seconds later: not asked again");

	w.clock.now += 60_000;
	w.vendor.status = { state: "running", progress: 62 };
	await settle(w, row);
	assert.deepEqual(row.progress, { phase: "external", stage: "creating", message: "HeyGen is making it", progress: 62 });
	w.vendor.status = { state: "running", progress: 0.3 };
	w.clock.now += 60_000;
	await settle(w, row);
	assert.equal((row.progress as Row).progress, 62, "never backward");

	for (const err of [new ProviderError("unavailable", "down"), new ProviderError("rate_limited", "slow down"), new Error("adapter bug")]) {
		w.vendor.status = () => {
			throw err;
		};
		w.clock.now += 60_000;
		assert.equal(await settle(w, row), "still_running");
		assert.equal(row.status, "running");
		assert.equal(Date.parse(String(row.updated_at)), w.clock.now);
	}
	assert.equal(w.marked.length, 0);
});

const ENDS: ExternalJobEnd[] = ["failed", "nsfw", "canceled", "too_old", "not_saved", "no_key", "bad_key", "not_found", "no_output", "unsaveable", "not_accepted"];

test("each way a job ends without a file has a fixed sentence that no retry pattern matches", () => {
	const seen = new Set<string>();
	for (const label of ["HeyGen", "Higgsfield", "Some New Vendor"]) {
		for (const end of ENDS) {
			const text = externalJobError(end, label);
			assert.ok(text.includes(label), `${end} names the provider`);
			assert.equal(isRetryableBrowserError(text), false, `"${text}" must not read as worth a retry`);
			assert.equal(/[—–]/.test(text), false);
			seen.add(text);
		}
	}
	assert.equal(seen.size, ENDS.length * 3, "every sentence is its own");
	assert.equal(isRetryableBrowserError(MCP_JOB_CANCELLED), false);
	assert.equal(isRetryableBrowserError(EXTERNAL_PROMPT_REFUSED), false);
	// What the patterns do match, so this test would notice them changing under it.
	assert.equal(isRetryableBrowserError("the render timed out"), true);
	assert.equal(isRetryableBrowserError("could not download the file"), true);
});

test("failed, nsfw and canceled at the vendor become an error with the fixed sentence, whatever the vendor said", async () => {
	for (const state of ["failed", "nsfw", "canceled"] as const) {
		const w = world();
		const row = await started(w);
		// Words a retry pattern would match: they stay out of `error`.
		w.vendor.status = { state, message: "upstream 502: the render timed out, download failed" };
		assert.equal(await settle(w, row), "failed");
		assert.equal(row.status, "error");
		assert.equal(row.error, externalJobError(state, "HeyGen"));
		assert.equal(isRetryableBrowserError(String(row.error)), false);
		assert.deepEqual(row.result, { ok: false, provider: "heygen", model: "talk-1", reason: state, detail: "upstream 502: the render timed out, download failed" });
		assert.ok(row.finished_at);
		assert.deepEqual(w.ended, [{ id: String(row.id), error: externalJobError(state, "HeyGen") }], "the domain rows it held are closed");
		assert.equal(w.stored.length, 0);
		assert.equal(await settle(w, row), "already_settled");
	}
	// Finished with nothing to copy.
	const w = world();
	const row = await started(w);
	w.vendor.status = { state: "completed", outputs: [] };
	assert.equal(await settle(w, row), "failed");
	assert.equal(row.error, externalJobError("no_output", "HeyGen"));
});

test("a key the vendor refuses at poll time marks the connection; a removed key and a lost request end the job", async () => {
	const bad = world();
	const row = await started(bad);
	bad.vendor.status = () => {
		throw new ProviderError("bad_key", "401");
	};
	assert.equal(await settle(bad, row), "failed");
	assert.deepEqual(bad.marked, [{ userId: USER, provider: "heygen" }]);
	assert.equal(row.error, externalJobError("bad_key", "HeyGen"));

	const gone = world();
	const second = await started(gone);
	gone.secretsFor[USER] = null;
	// Another account's key is never borrowed to finish it.
	gone.secretsFor[OTHER] = { apiKey: "sk-other-999999" };
	assert.equal(await settle(gone, second), "failed");
	assert.equal(second.error, externalJobError("no_key", "HeyGen"));
	assert.equal(gone.vendor.polls.length, 0);

	const lost = world();
	const third = await started(lost);
	lost.vendor.status = () => {
		throw new ProviderError("not_found", "404");
	};
	assert.equal(await settle(lost, third), "failed");
	assert.equal(third.error, externalJobError("not_found", "HeyGen"));
	assert.equal(lost.marked.length, 0);
});

test("the age cap ends a job the vendor has still not finished, after asking it once more", async () => {
	const w = world();
	const row = await started(w);
	w.clock.now = T0 + EXTERNAL_JOB_MAX_AGE_MS - 60_000;
	assert.equal(await settle(w, row), "still_running");
	w.clock.now = T0 + EXTERNAL_JOB_MAX_AGE_MS + 60_000;
	const polls = w.vendor.polls.length;
	assert.equal(await settle(w, row), "failed");
	assert.equal(row.status, "error");
	assert.equal(row.error, externalJobError("too_old", "HeyGen"));
	assert.equal(w.vendor.polls.length, polls + 1, "past the cap the vendor is asked once more");
	assert.deepEqual(w.vendor.cancels, ["req-1"], "it is asked to stop, where it can");
});

test("past the age cap a job that finished while nobody was looking is saved, not failed", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	w.clock.now = T0 + EXTERNAL_JOB_MAX_AGE_MS + 60 * 60_000;
	assert.equal(await settle(w, row), "completed");
	assert.equal(row.status, "done");
	assert.equal(w.stored.length, 1);
	assert.deepEqual(w.vendor.cancels, []);

	// A copy that keeps failing past the cap keeps trying until the hard cap, then ends.
	const full = world();
	const second = await started(full);
	full.vendor.status = DONE;
	full.copyAnswers.push({ ok: false, code: "storage_full", message: "Your storage is full." });
	await settle(full, second);
	full.clock.now = T0 + EXTERNAL_JOB_MAX_AGE_MS + 60_000;
	full.copyAnswers.push({ ok: false, code: "storage_full", message: "Your storage is full." });
	assert.equal(await settle(full, second), "still_running");
	full.clock.now = T0 + EXTERNAL_JOB_HARD_MAX_AGE_MS + 60_000;
	const polls = full.vendor.polls.length;
	assert.equal(await settle(full, second), "failed");
	assert.equal(second.error, externalJobError("not_saved", "HeyGen"));
	assert.equal(full.vendor.polls.length, polls, "past the hard cap nothing is asked");
});

test("past the age cap a vendor that does not answer is asked again later; the hard cap ends it unasked", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = () => {
		throw new ProviderError("unavailable", "503");
	};
	w.clock.now = T0 + EXTERNAL_JOB_MAX_AGE_MS + 60_000;
	assert.equal(await settle(w, row), "still_running");
	w.clock.now = T0 + EXTERNAL_JOB_HARD_MAX_AGE_MS + 60_000;
	const polls = w.vendor.polls.length;
	assert.equal(await settle(w, row), "failed");
	assert.equal(row.error, externalJobError("too_old", "HeyGen"));
	assert.equal(w.vendor.polls.length, polls);
});

test("a row whose request id was never stored waits five minutes, then ends", async () => {
	const w = world();
	w.db.failUpdateWith = "args";
	// Both tries of the write fail: the vendor has the request, the row cannot say which.
	const original = w.db.client.from.bind(w.db.client);
	let failing = true;
	w.db.client.from = ((table: string) => {
		if (failing) w.db.failUpdateWith = "args";
		return original(table);
	}) as never;
	const result = await start(w);
	failing = false;
	w.db.failUpdateWith = undefined;
	assert.equal(result.ok, true, "the vendor took it, so the caller is told so");
	const row = w.db.rows[0] as Row;
	assert.equal(stampOf(row).requestId, null);
	w.clock.now = T0 + EXTERNAL_NO_REQUEST_ID_MS - 1000;
	assert.equal(await settle(w, row), "still_running");
	w.clock.now = T0 + EXTERNAL_NO_REQUEST_ID_MS + 1000;
	assert.equal(await settle(w, row), "failed");
	assert.equal(row.error, externalJobError("not_accepted", "HeyGen"));
	assert.equal(w.vendor.polls.length, 0);
});

test("a row that is not one of these is never touched", async () => {
	const w = world();
	const at = new Date(T0 - 3_600_000).toISOString();
	w.db.rows.push({ id: "11111111-1111-4111-8111-111111111111", user_id: USER, tool: "generate_run", args: { pipelineId: "p1" }, status: "running", created_at: at, updated_at: at });
	const before = JSON.stringify(w.db.rows);
	assert.equal(await settleExternalJob(w.db.client, "11111111-1111-4111-8111-111111111111", { deps: w.deps }), "not_external");
	assert.equal(await settleExternalJob(w.db.client, "22222222-2222-4222-8222-222222222222", { deps: w.deps }), "not_external");
	assert.equal(await cancelExternalJob(w.db.client, "11111111-1111-4111-8111-111111111111", USER, w.deps), false);
	assert.equal(JSON.stringify(w.db.rows), before);
	assert.equal(w.db.writes.length, 0);
});

// ── Cancel ──────────────────────────────────────────────────────────────────────────────────

test("cancel ends the row as cancelled and asks the vendor to stop; only the owner can", async () => {
	const w = world();
	const row = await started(w);
	assert.equal(await cancelExternalJob(w.db.client, String(row.id), OTHER, w.deps), false, "not someone else's job");
	assert.equal(row.status, "running");
	assert.equal(await cancelExternalJob(w.db.client, String(row.id), USER, w.deps), true);
	assert.equal(row.status, "error");
	assert.equal(row.error, MCP_JOB_CANCELLED);
	assert.ok(row.finished_at);
	assert.deepEqual(w.vendor.cancels, ["req-1"]);
	assert.deepEqual(w.ended, [{ id: String(row.id), error: MCP_JOB_CANCELLED }]);
	// The vendor finishing it anyway changes nothing here.
	w.vendor.status = DONE;
	assert.equal(await settle(w, row), "already_settled");
	assert.equal(w.stored.length, 0);

	// cancelOwnedMcpJob ends the row first and then routes here: the vendor is still asked, once more.
	assert.equal(await cancelExternalJob(w.db.client, String(row.id), USER, w.deps), true);
	assert.deepEqual(w.vendor.cancels, ["req-1", "req-1"]);
	assert.equal(w.ended.length, 1, "the domain rows are closed by whoever ended the row");

	// A vendor that cannot cancel (already rendering) does not keep the row alive.
	const stuck = world({
		vendor: vendor({
			cancel: async () => {
				throw new ProviderError("unsupported", "too late");
			},
		}),
	});
	const second = await started(stuck);
	assert.equal(await cancelExternalJob(stuck.db.client, String(second.id), USER, stuck.deps), true);
	assert.equal(second.error, MCP_JOB_CANCELLED);
	// A finished job is not cancelled.
	const done = world();
	const third = await started(done);
	done.vendor.status = DONE;
	await settle(done, third);
	assert.equal(await cancelExternalJob(done.db.client, String(third.id), USER, done.deps), false);
	assert.equal(third.status, "done");
});

test("cancelled while its files were copying: the row stays cancelled", async () => {
	const w = world();
	const row = await started(w);
	w.vendor.status = DONE;
	const settling = settle(w, row);
	await new Promise((r) => setTimeout(r, 2));
	assert.equal(await cancelExternalJob(w.db.client, String(row.id), USER, w.deps), true);
	assert.equal(await settling, "already_settled");
	assert.equal(row.status, "error");
	assert.equal(row.error, MCP_JOB_CANCELLED);
});

// ── The recovery poll ───────────────────────────────────────────────────────────────────────

test("the recovery poll asks about running external jobs nobody asked about for a minute, and nothing else", async () => {
	const w = world();
	const old = await started(w);
	const old2 = await started(w);
	w.clock.now += 120_000;
	const fresh = await started(w);
	const at = new Date(T0).toISOString();
	w.db.rows.push({ id: "ours", user_id: USER, tool: "generate_run", args: {}, status: "running", created_at: at, updated_at: at });
	const finished = await started(w);
	finished.status = "done";
	finished.updated_at = at;

	w.vendor.status = () => (w.vendor.polls.at(-1) === "req-1" ? DONE : { state: "canceled", message: "stopped in the dashboard" });
	const out = await sweepExternalJobs(w.db.client, { deps: w.deps });
	assert.deepEqual(out, { scanned: 2, completed: 1, failed: 1, stillRunning: 0, errors: 0, cutShort: false });
	assert.deepEqual(w.vendor.polls, ["req-1", "req-2"], "oldest first; the fresh one and ours are left alone");
	assert.equal(old.status, "done");
	assert.equal(old2.error, externalJobError("canceled", "HeyGen"), "a cancellation at the vendor has no webhook: the poll finds it");
	assert.equal(fresh.status, "running");
	assert.equal(w.db.rows.find((r) => r.id === "ours")?.updated_at, at);

	// Before the migration the same query finds them: it reads the stamp.
	const pre = world({ columns: false });
	const row = await started(pre);
	pre.clock.now += 61_000;
	assert.deepEqual(await sweepExternalJobs(pre.db.client, { deps: pre.deps, limit: 5 }), { scanned: 1, completed: 0, failed: 0, stillRunning: 1, errors: 0, cutShort: false });
	assert.equal(Date.parse(String(row.updated_at)), pre.clock.now, "asked, so it goes to the back of the next tick's list");
	// A time budget that is already spent asks about nothing.
	pre.clock.now += 61_000;
	assert.equal((await sweepExternalJobs(pre.db.client, { deps: pre.deps, budgetMs: -1 })).cutShort, true);
});

// ── The owner's open page ───────────────────────────────────────────────────────────────────

test("the check schedule: every 10 s for two minutes, every 30 s to ten, then every minute", () => {
	assert.equal(externalCheckIntervalMs(0), 10_000);
	assert.equal(externalCheckIntervalMs(119_000), 10_000);
	assert.equal(externalCheckIntervalMs(2 * 60_000), 30_000);
	assert.equal(externalCheckIntervalMs(10 * 60_000 - 1), 30_000);
	assert.equal(externalCheckIntervalMs(10 * 60_000), 60_000);
	assert.equal(externalCheckIntervalMs(5 * 60 * 60_000), 60_000);

	const at = (ms: number) => new Date(T0 + ms).toISOString();
	assert.equal(nextExternalCheckMs([], T0), null, "nothing running: the page stops asking");
	// Started now, asked now: due in 10 s.
	assert.equal(nextExternalCheckMs([{ createdAt: at(0), updatedAt: at(0) }], T0), 10_000);
	// Five minutes old, asked 25 s ago: due in 5 s. The soonest of two wins.
	assert.equal(nextExternalCheckMs([{ createdAt: at(-300_000), updatedAt: at(-25_000) }, { createdAt: at(-3_600_000), updatedAt: at(0) }], T0), 5_000);
	// Overdue is asked again in 5 s at the soonest; never more than a minute away.
	assert.equal(nextExternalCheckMs([{ createdAt: at(-3_600_000), updatedAt: at(-600_000) }], T0), 5_000);
});

test("the owner's page asks only about their own jobs, only those that are due, at most three", async () => {
	const w = world();
	w.secretsFor[OTHER] = SECRETS;
	const mine = [await started(w), await started(w), await started(w), await started(w)];
	const theirs = await started(w, { userId: OTHER });
	// Nothing is due a moment after the start: nobody is asked.
	w.clock.now = T0 + 5_000;
	assert.deepEqual(await sweepExternalJobs(w.db.client, { userId: USER, deps: w.deps }), { scanned: 0, completed: 0, failed: 0, stillRunning: 0, errors: 0, cutShort: false });
	// Ten seconds on, all four of mine are due: three are asked, oldest first; theirs never.
	w.clock.now = T0 + 10_000;
	const out = await sweepExternalJobs(w.db.client, { userId: USER, deps: w.deps });
	assert.equal(out.scanned, 3);
	assert.deepEqual(w.vendor.polls, ["req-1", "req-2", "req-3"]);
	assert.equal(theirs.status, "running");
	// The fourth is next; the three just asked are not due again for 10 s.
	w.clock.now = T0 + 12_000;
	await sweepExternalJobs(w.db.client, { userId: USER, deps: w.deps });
	assert.deepEqual(w.vendor.polls, ["req-1", "req-2", "req-3", "req-4"]);
	assert.equal(mine[3]?.status, "running");
});

test("the lookup on page load and the running list find a person's running jobs, with or without the columns", async () => {
	for (const columns of [true, false]) {
		const w = world({ columns });
		w.secretsFor[OTHER] = SECRETS;
		assert.equal(await hasRunningExternalJobs(w.db.client, USER, w.deps), false);
		await started(w, { userId: OTHER });
		assert.equal(await hasRunningExternalJobs(w.db.client, USER, w.deps), false, "someone else's job is not mine");
		const row = await started(w);
		assert.equal(await hasRunningExternalJobs(w.db.client, USER, w.deps), true);
		assert.equal(await pageHasRunningExternalJobs(USER, { supabase: w.db.client, job: w.deps }), true);
		const list = await listRunningExternalJobs(w.db.client, USER, { deps: w.deps });
		assert.deepEqual(list.map((j) => [j.id, j.provider]), [[row.id, "heygen"]], `columns: ${columns}`);
		row.status = "done";
		assert.equal(await hasRunningExternalJobs(w.db.client, USER, w.deps), false);
	}
});

test("POST /api/providers/jobs/mine: finishes the owner's due jobs, lists what still runs, and says when to ask again", async () => {
	const w = world();
	assert.equal((await handleMyExternalJobs(null, { supabase: w.db.client, job: w.deps })).status, 401);

	const empty = await (await handleMyExternalJobs(USER, { supabase: w.db.client, job: w.deps })).json();
	assert.deepEqual(empty, { running: [], settled: 0, nextCheckMs: null }, "nothing running: the page stops");

	const done = await started(w);
	const waiting = await started(w);
	w.vendor.status = () => (w.vendor.polls.at(-1) === "req-1" ? DONE : { state: "running" });
	w.clock.now = T0 + 10_000;
	const res = await handleMyExternalJobs(USER, { supabase: w.db.client, job: w.deps });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("Cache-Control"), "no-store");
	const body = await res.json();
	assert.equal(done.status, "done");
	assert.equal(body.settled, 1);
	assert.deepEqual(body.running, [{ id: waiting.id, provider: "heygen", tool: PROVIDER_GENERATE_TOOL }]);
	assert.equal(body.nextCheckMs, 10_000, "just asked, and young: again in 10 s");
	assert.equal(JSON.stringify(body).includes(KEY), false);
});

test("the page's watcher waits as the server says, backs off on failure, and stops when nothing runs", () => {
	assert.equal(externalWatchDelayMs({ nextCheckMs: null }, 0), null);
	assert.equal(externalWatchDelayMs({ nextCheckMs: 30_000 }, 0), 30_000);
	assert.equal(externalWatchDelayMs({ nextCheckMs: 1 }, 0), 5_000);
	assert.equal(externalWatchDelayMs({ nextCheckMs: 600_000 }, 0), 60_000);
	assert.equal(externalWatchDelayMs(null, 1), 10_000);
	assert.equal(externalWatchDelayMs(null, 2), 20_000);
	assert.equal(externalWatchDelayMs(null, 9), 60_000);
});

test("only a page that knows of a running job polls: the workspace layout looks once, the watcher waits for a start otherwise", () => {
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	for (const layout of ["src/routes/workspace/route.tsx"]) {
		const src = read(layout);
		assert.match(src, /pageHasRunningExternalJobs\(ctx\.internalUserId\)/, layout);
		assert.match(src, /<ExternalJobsWatcher initiallyRunning=\{externalJobsRunning\} \/>/, layout);
	}
	const watcher = read("app/(workspace)/workspace/external-jobs-watcher.tsx");
	assert.match(watcher, /if \(initiallyRunning\) start\(0\)/);
	assert.match(watcher, /addEventListener\(EXTERNAL_JOB_STARTED_EVENT/);
	assert.match(watcher, /document\.visibilityState === "visible"/);
	assert.ok(watcher.indexOf('fetch("/api/providers/jobs/mine"') > watcher.indexOf("if (stopped || !active || asking) return;"), "no ask before a job is known");
	assert.match(read("packages/actioneditor-editor/editor/providers/provider-jobs.ts"), /announceExternalJobStarted\(\)/);
	assert.match(read("app/api/providers/jobs/mine/route.ts"), /export async function POST\(\)/);
});

// ── The job route ───────────────────────────────────────────────────────────────────────────

test("GET /api/providers/jobs/<id>: the owner sees where it stands and gets the files; anyone else gets 404", async () => {
	const w = world();
	const row = await started(w);
	const id = String(row.id);
	const get = async (userId: string | null, jobId = id) => {
		const res = await handleExternalJobStatus(userId, jobId, { supabase: w.db.client, job: w.deps });
		return { status: res.status, cache: res.headers.get("cache-control"), body: (await res.json()) as Row };
	};
	assert.deepEqual(await get(null), { status: 401, cache: "no-store", body: { error: "Unauthorized" } });
	assert.equal((await get(OTHER)).status, 404, "someone else's job");
	assert.equal((await get(USER, "not-a-uuid")).status, 404);
	const at = new Date(T0).toISOString();
	w.db.rows.push({ id: "33333333-3333-4333-8333-333333333333", user_id: USER, tool: "generate_run", args: {}, status: "running", created_at: at, updated_at: at });
	assert.equal((await get(USER, "33333333-3333-4333-8333-333333333333")).status, 404, "a job of ours is not read here");
	assert.equal(w.vendor.polls.length, 0);

	assert.deepEqual((await get(USER)).body, { status: "running", progress: 2, message: "Sent to HeyGen" });
	w.clock.now += 11_000;
	w.vendor.status = { state: "running", progress: 50 };
	assert.deepEqual((await get(USER)).body, { status: "running", progress: 50, message: "HeyGen is making it" });
	w.clock.now += 11_000;
	w.vendor.status = DONE;
	const done = await get(USER);
	assert.equal(done.status, 200);
	assert.deepEqual(done.body, {
		status: "done",
		progress: 100,
		files: [{ mediaId: "media-1", url: "https://storage.example/u/1.mp4", name: "Hello from the test.", mediaType: "video", mime: "video/mp4" }],
	});
	assert.equal(JSON.stringify(done.body).includes(KEY), false);

	const failed = world();
	const second = await started(failed);
	failed.clock.now += 11_000;
	failed.vendor.status = { state: "nsfw", message: "flagged" };
	const res = await handleExternalJobStatus(USER, String(second.id), { supabase: failed.db.client, job: failed.deps });
	assert.deepEqual(await res.json(), { status: "error", error: externalJobError("nsfw", "HeyGen") });
});

// ── What the row's tool answers ─────────────────────────────────────────────────────────────

test("an editor tool's row answers its first file the way a finished Comfy job does, so no status read copies it again", () => {
	const files: ImportedProviderFile[] = [
		{ mediaId: "m1", url: "https://storage.example/a.mp4", name: "A", mediaType: "video", mime: "video/mp4" },
		{ mediaId: null, url: "https://storage.example/b.mp4", name: "B", mediaType: "video", mime: "video/mp4" },
	];
	const stamp = { provider: "higgsfield", model: "dop-turbo" };
	assert.deepEqual(externalJobResult(PROVIDER_GENERATE_TOOL, stamp, files), { ok: true, files, provider: "higgsfield", model: "dop-turbo" });
	for (const tool of ["editor_generate_image", "editor_animate_image", "editor_animate_scene"]) {
		const result = externalJobResult(tool, stamp, files, [{ url: "https://v.example/x", mime: "video/mp4", durationSec: 5 }]);
		assert.equal(result.url, "https://storage.example/a.mp4");
		assert.equal(result.mediaId, "m1");
		assert.equal(result.persisted, true, "finalizeGeneratedMediaResult copies only a result that is not persisted");
		assert.equal(result.durationSec, 5);
		assert.deepEqual(
			(result.kept as Row[]).map((k) => [k.url, k.mediaId, k.nsfw]),
			files.map((f) => [f.url, f.mediaId, false]),
		);
		assert.deepEqual(result.files, files);
	}
	// The fields that function reads to decide.
	const persist = readFileSync("lib/mcp/persist-generated.ts", "utf8");
	assert.match(persist, /if \(raw\.persisted !== true\) \{/);
});

// ── Not one of ours: job classes, plans and credits ─────────────────────────────────────────

test("a job that names an AI account is not a Comfy job, holds no GPU class and spends no plan or credit", () => {
	const stamped = { prompt: "a red door", __external: { provider: "heygen", model: "m", requestId: "r" }, __retried: true, __noTrial: true };
	const named = { prompt: "a red door", provider: "higgsfield" };
	for (const args of [stamped, named]) {
		assert.equal(namesExternalProvider(args), true);
		assert.equal(runsOnOwnAiAccount(args), true);
		for (const tool of ["editor_generate_image", "editor_animate_image", "editor_animate_scene", "editor_compose_image"]) {
			assert.equal(shouldStampComfyJob(tool, args), false, `${tool} gets no __comfyJob stamp`);
			assert.equal(occupancyClassForTool(tool, args), "chrome_interactive");
			assert.equal(jobClassFor(tool, args, []), "chrome_interactive");
			assert.notEqual(fleetFeatureForJob(tool, args), "comfy", "it does not need the comfy plan");
			assert.equal(trialBucketForTool(tool, args), null);
			assert.equal(trialCreditsForJob(tool, { ...args, __noTrial: undefined }, "job-1"), null, "no free credit, with or without __noTrial");
		}
	}
	// Our own engines are as they were.
	for (const args of [{}, { provider: "comfy" }, { provider: "auto" }, { provider: " COMFY " }]) {
		assert.equal(namesExternalProvider(args), false);
		assert.equal(shouldStampComfyJob("editor_animate_image", args), true);
		assert.equal(occupancyClassForTool("editor_animate_image", args), "comfy_interactive");
		assert.equal(fleetFeatureForJob("editor_animate_image", args), "comfy");
		assert.deepEqual(trialCreditsForJob("editor_animate_image", args, "job-1"), [{ bucket: "comfy_generation", ref: "job:job-1" }]);
	}
	assert.equal(shouldStampComfyJob("editor_generate_image", { provider: "comfy" }), true);
	assert.equal(shouldStampComfyJob("editor_animate_image", { provider: "chrome" }), false);
	// A provider nobody registered is not an AI account: an unknown word is not a way around the plan.
	assert.equal(namesExternalProvider({ provider: "made-up" }), false);
	assert.equal(shouldStampComfyJob("editor_animate_image", { provider: "made-up" }), true);
});

test("the status readers settle a running external job, and the routes are where the brief says", () => {
	const tool = readFileSync("lib/mcp/tools/jobs.ts", "utf8");
	assert.match(tool, /settleExternalJob\(ctx\.supabase, data\.id, \{ minIntervalMs: EXTERNAL_STATUS_SETTLE_MS \}\)/);
	assert.match(tool, /if \(!external && idleMs > jobStaleAfterMs/, "a long poll does not give up on a quiet vendor");
	const http = readFileSync("app/api/mcp/jobs/[jobId]/route.ts", "utf8");
	assert.match(http, /settleExternalJob\(supabase, data\.id, \{ minIntervalMs: EXTERNAL_STATUS_SETTLE_MS \}\)/);

	const webhook = readFileSync("app/api/providers/webhook/[token]/route.ts", "utf8");
	assert.match(webhook, /after\(\(\) => settleFromWebhook\(token\)\)/, "the answer does not wait for the settle");
	assert.match(webhook, /export \{ handle as GET, handle as POST, handle as PUT, handle as PATCH \}/);
	assert.doesNotMatch(webhook, /request\.(json|text|formData)\(/, "a delivery's body is never read");
	const job = readFileSync("app/api/providers/jobs/[jobId]/route.ts", "utf8");
	assert.match(job, /readSessionCookie\(/);
	// No scheduled job: the owner's open page and the vendor's webhook finish these.
	const mine = readFileSync("app/api/providers/jobs/mine/route.ts", "utf8");
	assert.match(mine, /handleMyExternalJobs\(/);
	assert.doesNotMatch(readFileSync("lib/cron/schedule.json", "utf8"), /external-generations/);
});
