/**
 * Queued clip ideas and social captions answered through the job owner's own AI key
 * (lib/mcp/own-key-jobs.ts, lib/llm/own-keys/job-gate.ts), against a fake database and a faked
 * `fetch` standing in for the provider. No box is asked for a job the key answers, a job whose
 * owner has no key is left as it was, the key is the one of the job row's user_id, a refused
 * key sends the job to a box and is marked, and nothing key-shaped is written to the job.
 * 1.1.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { splitFleetJobs } from "../lib/fleet/entitlement-gate";
import { type Qwen38Step, stepQwen38TextJob } from "../lib/fleet/qwen38-text-job";
import { loadJobAnswers } from "../lib/fleet/text-llm-answers";
import { saveOwnKey, setOwnKeyUses } from "../lib/llm/own-keys";
import { forgetOwnKeyGate, ownKeyAnswersTool, splitOwnKeyJobs } from "../lib/llm/own-keys/job-gate";
import { OwnKeyAccountError } from "../lib/llm/own-keys";
import { OWN_KEY_HOLDER, OWN_KEY_IDLE, OWN_KEY_OFF_ARG, ownKeyJobUse, ownKeyUseForTool, WORKFLOW_KEY_ARG, type WorkflowKeyRef, workflowKeyArgs } from "../lib/llm/own-keys/job-tools";
import { forgetRefusedParts } from "../lib/llm/own-keys/provider";
import { OWN_KEY_CONTEXT_SIZE } from "../lib/llm/own-keys/uses";
import { type OwnKeyJobDeps, runOwnKeyJobNow, sweepOwnKeyJobs } from "../lib/mcp/own-key-jobs";

// ─── A fake database: the calls the runner, the answers store and lib/llm/own-keys make ───

type Row = Record<string, unknown>;
type Result = { data: Row[] | null; error: { message: string } | null };

class FakeDb {
	tables: Record<string, Row[]> = {
		mcp_jobs: [],
		mcp_job_llm_answers: [],
		user_llm_keys: [],
		user_llm_key_uses: [],
		provider_usage: [],
	};
	/** Every status a job row was given, in order, by job id. */
	statuses: Record<string, string[]> = {};
	private tick = 0;

	private stamp(): string {
		this.tick += 1;
		return new Date(Date.UTC(2026, 11, 1, 10, 0, 0, this.tick)).toISOString();
	}

	from(table: string) {
		const db = this;
		if (!db.tables[table]) throw new Error(`unexpected table ${table}`);
		const op: { kind: "select" | "insert" | "upsert" | "update" | "delete"; value?: Row | Row[]; conflict?: string[]; skipExisting?: boolean; columns?: string } = { kind: "select" };
		const filters: ((row: Row) => boolean)[] = [];
		let orderBy: { column: string; ascending: boolean } | null = null;
		let take: [number, number] | null = null;
		const read = (row: Row, column: string): unknown => {
			if (!column.includes("->>")) return row[column];
			const [head, key] = column.split("->>");
			return (row[head] as Row | null | undefined)?.[key];
		};
		const pick = (row: Row): Row => {
			const columns = (op.columns ?? "*").split(",").map((c) => c.trim());
			if (columns.includes("*")) return structuredClone(row);
			return structuredClone(Object.fromEntries(columns.map((c) => [c, row[c] ?? null])));
		};
		const noteStatus = (row: Row) => {
			if (table !== "mcp_jobs") return;
			const id = String(row.id);
			db.statuses[id] ??= [];
			const list = db.statuses[id];
			if (list[list.length - 1] !== row.status) list.push(String(row.status));
		};
		const run = (): Result => {
			const rows = db.tables[table];
			const matches = (row: Row) => filters.every((f) => f(row));
			if (op.kind === "select") {
				let found = rows.filter(matches);
				if (orderBy) {
					const { column, ascending } = orderBy;
					found = [...found].sort((a, b) => String(a[column]).localeCompare(String(b[column])) * (ascending ? 1 : -1));
				}
				if (take) found = found.slice(take[0], take[1] + 1);
				return { data: found.map(pick), error: null };
			}
			const values = (Array.isArray(op.value) ? op.value : [op.value ?? {}]).map((v) => structuredClone(v));
			let touched: Row[] = [];
			if (op.kind === "insert") {
				for (const value of values) {
					const row: Row = { id: randomUUID(), created_at: db.stamp(), ...value };
					if (table === "mcp_jobs") row.updated_at ??= row.created_at;
					rows.push(row);
					noteStatus(row);
					touched.push(row);
				}
			}
			if (op.kind === "upsert") {
				const keys = op.conflict ?? [];
				for (const value of values) {
					const at = rows.findIndex((row) => keys.every((k) => row[k] === value[k]));
					if (at >= 0 && op.skipExisting) continue;
					if (at >= 0) rows[at] = { ...rows[at], ...value };
					else rows.push({ created_at: db.stamp(), ...value });
				}
			}
			if (op.kind === "update") {
				touched = rows.filter(matches);
				for (const row of touched) {
					Object.assign(row, values[0]);
					noteStatus(row);
				}
			}
			if (op.kind === "delete") db.tables[table] = rows.filter((row) => !matches(row));
			return { data: op.columns ? touched.map(pick) : null, error: null };
		};
		const query = {
			select(columns: string) {
				op.columns = columns;
				return query;
			},
			insert(value: Row | Row[]) {
				op.kind = "insert";
				op.value = value;
				return query;
			},
			upsert(value: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }) {
				op.kind = "upsert";
				op.value = value;
				op.conflict = (options?.onConflict ?? "").split(",").map((c) => c.trim()).filter(Boolean);
				op.skipExisting = options?.ignoreDuplicates === true;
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
				filters.push((row) => read(row, column) === value);
				return query;
			},
			in(column: string, values: unknown[]) {
				filters.push((row) => values.includes(read(row, column)));
				return query;
			},
			order(column: string, options?: { ascending?: boolean }) {
				orderBy = { column, ascending: options?.ascending !== false };
				return query;
			},
			limit(count: number) {
				take = [0, count - 1];
				return query;
			},
			range(from: number, to: number) {
				take = [from, to];
				return query;
			},
			async maybeSingle() {
				const { data, error } = run();
				return { data: data?.[0] ?? null, error };
			},
			// biome-ignore lint/suspicious/noThenProperty: the Supabase builder is awaited the same way.
			then<T, U = never>(resolve: (value: Result) => T, reject?: (reason: unknown) => U) {
				return Promise.resolve().then(run).then(resolve, reject);
			},
		};
		return query;
	}

	job(id: string): Row {
		const row = this.tables.mcp_jobs.find((r) => r.id === id);
		if (!row) throw new Error(`no job ${id}`);
		return row;
	}

	/** A job as other code puts it in the table: pending, for a box. */
	queue(userId: string, tool: string, args: Row): string {
		const id = randomUUID();
		const at = this.stamp();
		const row = { id, user_id: userId, tool, args, status: "pending", attempts: 0, claimed_by: null, progress: null, result: null, error: null, created_at: at, updated_at: at };
		this.tables.mcp_jobs.push(row);
		this.statuses[id] = ["pending"];
		return id;
	}
}

const asDb = (db: FakeDb) => db as unknown as SupabaseClient;

// ─── The provider, faked at `fetch` ──────────────────────────────────────────

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "33333333-3333-4333-8333-333333333333";
const ALICE_KEY = "sk-ant-api03-AAAAbbbbCCCCddddEEEEffff1234";
const BOB_KEY = "sk-ant-api03-GGGGhhhhIIIIjjjjKKKKllll5678";
const MODEL = "claude-opus-5-5";

type Sent = { url: string; key: string | null; prompt: string };
const realFetch = globalThis.fetch;
const savedEnv = { ...process.env };

/** What the "provider" does with the nth question (1-based): a status to answer with, or nothing for a normal answer. */
let onAsk: (n: number, sent: Sent) => number | undefined = () => undefined;

function provider(): Sent[] {
	const sent: Sent[] = [];
	let asked = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const key = new Headers(init?.headers).get("x-api-key");
		const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
		if (url.includes("api.anthropic.com/v1/models")) {
			return json(200, { data: [{ type: "model", id: MODEL, display_name: "Claude Opus 5.5" }], has_more: false });
		}
		if (!url.includes("api.anthropic.com/v1/messages")) throw new Error(`unexpected fetch: ${url}`);
		const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
		const call = { url, key, prompt: body.messages[0].content };
		sent.push(call);
		asked += 1;
		const status = onAsk(asked, call);
		if (status === 401) return json(401, { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${key}` } });
		if (status === 429) return json(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } });
		return json(200, { content: [{ type: "text", text: `Sourdough at home, answer ${asked}` }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 7 } });
	}) as typeof fetch;
	return sent;
}

type World = { db: FakeDb; sent: Sent[]; deps: OwnKeyJobDeps; woken: string[]; clock: { now: number } };

function begin(): World {
	for (const name of ["CREDENTIALS_KEY", "CREDENTIALS_KEY_PREVIOUS", "GHL_SHARED_SECRET", "GHL_WORKFLOW_ACTION_SECRET"]) delete process.env[name];
	process.env.CREDENTIALS_KEY = "first-secret";
	forgetRefusedParts();
	forgetOwnKeyGate();
	onAsk = () => undefined;
	const db = new FakeDb();
	const woken: string[] = [];
	const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) };
	const deps: OwnKeyJobDeps = {
		step: stepQwen38TextJob,
		shapeResult: async (_db, _job, result) => result,
		afterDone: async () => undefined,
		afterError: async () => undefined,
		blocked: async () => false,
		wakeBox: async (job) => {
			woken.push(job.id);
		},
		now: () => clock.now,
		sleep: async () => undefined,
		retryDelaysMs: [0, 0],
	};
	return { db, sent: provider(), deps, woken, clock };
}

function end(): void {
	globalThis.fetch = realFetch;
	for (const name of ["CREDENTIALS_KEY", "CREDENTIALS_KEY_PREVIOUS", "GHL_SHARED_SECRET", "GHL_WORKFLOW_ACTION_SECRET"]) {
		if (savedEnv[name] === undefined) delete process.env[name];
		else process.env[name] = savedEnv[name];
	}
}

async function giveKey(db: FakeDb, userId: string, key: string, use: "contentWriting" | "clipping" = "contentWriting"): Promise<void> {
	await saveOwnKey(asDb(db), userId, "anthropic", key);
	await setOwnKeyUses(asDb(db), userId, { [use]: { provider: "anthropic", model: MODEL } });
}

/** Social captions with everything in the args, so the tool reads no other table. Four prompts. */
const CAPTION_ARGS = {
	inline: true,
	transcript:
		"Today we show how to bake sourdough bread at home with only flour, water and salt. Feed the starter, fold the dough four times, and bake it hot in a covered pot.",
	durationSec: 30,
	clipTitle: "Sourdough at home",
	targetPlatforms: ["tiktok"],
	__workerOnly: true,
};
const TOOL = "generate_social_meta";
const FAR = 10 * 60_000;

/** Everything the job left behind, as text: its row, its answers and the usage rows. */
function written(db: FakeDb): string {
	return JSON.stringify([db.tables.mcp_jobs, db.tables.mcp_job_llm_answers, db.tables.provider_usage]);
}

function assertNoKey(text: string, db: FakeDb, ...keys: string[]): void {
	assert.ok(!text.includes("ciphertext"), "no ciphertext field");
	for (const key of keys) assert.ok(!text.includes(key) && !text.includes(key.slice(0, 16)) && !text.includes(key.slice(-4)), "no key, whole or in part");
	for (const row of db.tables.user_llm_keys) assert.ok(!text.includes(String(row.ciphertext)), "no sealed value");
}

/** Run with console output kept, to read what was logged. */
async function logged<T>(run: () => Promise<T>): Promise<{ value: T; lines: string }> {
	const kept: string[] = [];
	const real = { log: console.log, warn: console.warn, error: console.error };
	const keep = (...parts: unknown[]) => void kept.push(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "));
	console.log = keep;
	console.warn = keep;
	console.error = keep;
	try {
		return { value: await run(), lines: kept.join("\n") };
	} finally {
		Object.assign(console, real);
	}
}

// ─── The key answers ─────────────────────────────────────────────────────────

/** The jobs the owner's own key does not answer (splitOwnKeyJobs' offered minus keyed). */
async function notKeyed<T extends { userId: string; tool: string; args: Record<string, unknown> }>(jobs: T[], db: Parameters<typeof splitOwnKeyJobs>[1]): Promise<T[]> {
	const split = await splitOwnKeyJobs(jobs, db);
	return split.offered.filter((job) => !split.keyed.has(job));
}

test("which queued tools a key answers, and one context size for the tab and the server", () => {
	assert.equal(ownKeyUseForTool("clip_generate_ideas"), "clipping");
	assert.equal(ownKeyUseForTool("generate_social_meta"), "contentWriting");
	for (const tool of ["account_clip_ideas", "director_ask", "translate", "toString", ""]) assert.equal(ownKeyUseForTool(tool), null, tool);
	assert.equal(ownKeyJobUse(TOOL, { [OWN_KEY_OFF_ARG]: "key_refused" }), null, "a job whose key was given up is a box job");
	const root = process.cwd();
	const tab = readFileSync(join(root, "lib/browser-ai/own-key-route.ts"), "utf8");
	assert.ok(!/OWN_KEY_CONTEXT_SIZE\s*=/.test(tab), "the tab does not keep its own number");
	assert.match(tab, /export \{ OWN_KEY_CONTEXT_SIZE \}/);
	assert.match(readFileSync(join(root, "lib/fleet/qwen38-text-job.ts"), "utf8"), /input\.ownKey \? OWN_KEY_CONTEXT_SIZE : QWEN38_CONTEXT/);
	assert.equal(OWN_KEY_CONTEXT_SIZE, 32768);
});

test("a job whose owner chose a key is answered through the key, and no box is asked", async () => {
	const { db, sent, deps, woken } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const jobId = db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const job = { id: jobId, userId: ALICE, tool: TOOL, args: { ...CAPTION_ARGS } };
		const other = { id: "b", userId: BOB, tool: TOOL, args: { ...CAPTION_ARGS } };

		// A box is handed it (stage 4c: its page answers through a one-job pass), with no plan
		// check and no trial credit spent on it.
		const split = await splitOwnKeyJobs([job, other], asDb(db));
		assert.deepEqual([split.offered, [...split.keyed]], [[job, other], [job]]);
		let trialAsked = 0;
		const gate = await splitFleetJobs(
			[job],
			{ instanceId: "clore-1", dedicatedUserId: null },
			async () => false,
			async () => {
				trialAsked += 1;
				return true;
			},
			undefined,
			(jobs) => splitOwnKeyJobs(jobs, asDb(db)),
		);
		assert.deepEqual([gate.allowed, gate.refused, gate.trialJobIds.size, trialAsked], [[job], [], 0, 0]);
		const own = await splitFleetJobs([job], { instanceId: "own-1", dedicatedUserId: ALICE }, async () => true, async () => true, undefined, (jobs) => splitOwnKeyJobs(jobs, asDb(db)));
		assert.deepEqual(own.allowed, [job], "the owner's own box takes it too");

		// The server's runner still answers a job handed to it (HighLevel workflow keys use it; 4d retires it for people's keys).

		const { value: outcome, lines } = await logged(() => runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps }));
		assert.equal(outcome, "done");
		const row = db.job(jobId);
		assert.equal(row.status, "done");
		assert.equal(row.claimed_by, OWN_KEY_HOLDER);
		assert.deepEqual(db.statuses[jobId], ["pending", "running", "done"], "never back in the box queue");
		assert.deepEqual(woken, [], "no box was woken");
		assert.equal((row.progress as Row).progress, 100);

		// Every prompt went to the provider with the owner's key; the answers and the calls are recorded.
		assert.equal(sent.length, 4);
		assert.ok(sent.every((call) => call.key === ALICE_KEY));
		assert.equal(db.tables.mcp_job_llm_answers.length, 4);
		assert.deepEqual(
			db.tables.provider_usage.map((u) => [u.user_id, u.capability, u.model, u.billed_to, u.cost_cents]),
			Array(4).fill([ALICE, "contentWriting", MODEL, "user_key", 0]),
		);
		// What answered is recorded where the copy already names its model.
		const meta = (row.result as { socialMeta: { generated_by: string; platforms: { title: string }[] } }).socialMeta;
		assert.equal(meta.generated_by, MODEL);
		assert.match(meta.platforms[0].title, /Sourdough at home/);

		assertNoKey(written(db), db, ALICE_KEY);
		assertNoKey(lines, db, ALICE_KEY);
	} finally {
		end();
	}
});

test("a job whose owner has no key for that work is left exactly as it was", async () => {
	const { db, sent, deps } = begin();
	try {
		// Bob has no key. Carol has one, for clip ideas only.
		await giveKey(db, CAROL, BOB_KEY, "clipping");
		const asked = sent.length;
		const bobJob = db.queue(BOB, TOOL, { ...CAPTION_ARGS });
		const carolJob = db.queue(CAROL, TOOL, { ...CAPTION_ARGS });
		const before = structuredClone(db.tables.mcp_jobs);

		assert.equal(await ownKeyAnswersTool(asDb(db), BOB, TOOL), false);
		assert.equal(await ownKeyAnswersTool(asDb(db), CAROL, TOOL), false);
		assert.equal(await ownKeyAnswersTool(asDb(db), CAROL, "clip_generate_ideas"), true);
		const jobs = [bobJob, carolJob].map((id) => ({ id, userId: String(db.job(id).user_id), tool: TOOL, args: { ...CAPTION_ARGS } }));
		const split = await splitOwnKeyJobs(jobs, asDb(db));
		assert.deepEqual([split.offered, split.keyed.size], [jobs, 0], "boxes are offered both, as before");

		const swept = await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps });
		assert.deepEqual([swept.seen, swept.taken], [0, 0]);
		assert.deepEqual(db.tables.mcp_jobs, before, "the rows were not touched");
		assert.equal(sent.length, asked, "no provider was asked");
		// With no sealing secret nothing is taken either, whatever the tables hold.
		delete process.env.CREDENTIALS_KEY;
		forgetOwnKeyGate();
		const keyed = { id: "c", userId: CAROL, tool: "clip_generate_ideas", args: {} };
		assert.deepEqual(await notKeyed([keyed], asDb(db)), [keyed]);
	} finally {
		end();
	}
});

test("the key is the one of the job row's user_id, never an account named in its args", async () => {
	const { db, sent, deps } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		await giveKey(db, BOB, BOB_KEY);
		// Bob runs a job on Alice's pipeline: every field that could name Alice does.
		const named = { userId: ALICE, user_id: ALICE, ownerId: ALICE, pipelineOwnerId: ALICE, storage_pool_owner_id: ALICE, teamId: ALICE };
		const bobJob = db.queue(BOB, TOOL, { ...CAPTION_ARGS, ...named });
		// Carol, with no key, does the same.
		const carolJob = db.queue(CAROL, TOOL, { ...CAPTION_ARGS, ...named });
		const asked = sent.length;

		// The server starts neither (stage 4c): both wait for a browser page.
		const swept = await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps });
		assert.deepEqual([swept.taken, sent.length - asked], [0, 0]);
		const bob = { id: bobJob, userId: BOB, tool: TOOL, args: db.job(bobJob).args as Row };
		const carol = { id: carolJob, userId: CAROL, tool: TOOL, args: db.job(carolJob).args as Row };
		assert.deepEqual(await notKeyed([bob, carol], asDb(db)), [carol], "Bob's own key answers his; Carol has none of anyone's");

		// The machine that runs Bob's job is handed a pass for Bob's key, by the row's user_id.
		process.env.WORKER_TOKEN_SECRET ??= "test-worker-secret";
		const { ownKeyGrantForJob, verifyOwnKeyJobPass } = await import("../lib/llm/own-keys/job-pass");
		const grant = await ownKeyGrantForJob(asDb(db), { userId: BOB, jobId: bobJob, tool: TOOL, instanceId: "box-1" });
		assert.equal(verifyOwnKeyJobPass(grant?.pass ?? "")?.userId, BOB);
		assert.equal(await ownKeyGrantForJob(asDb(db), { userId: CAROL, jobId: carolJob, tool: TOOL, instanceId: "box-1" }), null);
		assertNoKey(written(db), db, ALICE_KEY, BOB_KEY);
	} finally {
		end();
	}
});

// ─── The key fails part way ──────────────────────────────────────────────────

test("a key refused part way sends the rest of the job to a box, and the key is marked", async () => {
	const { db, sent, deps, woken } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const jobId = db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const asked = sent.length;
		onAsk = (n) => (n >= 2 ? 401 : undefined);

		const { value: outcome, lines } = await logged(() => runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps }));
		assert.equal(outcome, "box");
		assert.equal(sent.length - asked, 2, "one answer, one refusal, and the key is not tried again");
		const row = db.job(jobId);
		const args = row.args as Row;
		assert.deepEqual([row.status, row.claimed_by, args.__workerOnly, args[OWN_KEY_OFF_ARG]], ["pending", null, true, "key_refused"]);
		assert.deepEqual(db.statuses[jobId], ["pending", "running", "pending"]);
		assert.match(String((row.progress as Row).message), /key was not accepted, so Built In AI is finishing this/);
		assert.deepEqual(woken, [jobId], "a box is woken for it");
		// The key is marked on the account, so later work does not try it either.
		assert.equal(db.tables.user_llm_keys[0].status, "refused");
		assert.equal(await ownKeyAnswersTool(asDb(db), ALICE, TOOL), false);

		// A box may take it now, and the server leaves it alone.
		const job = { id: jobId, userId: ALICE, tool: TOOL, args };
		assert.deepEqual(await notKeyed([job], asDb(db)), [job]);
		assert.deepEqual((await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps })).taken, 0);

		// The box path: the answer the key gave is replayed, the rest is asked of the box, and the result says what happened.
		const answers = await loadJobAnswers(asDb(db), jobId);
		assert.equal(answers.size, 1);
		let step: Qwen38Step = await stepQwen38TextJob({ tool: TOOL, args, userId: ALICE, completions: [], answers });
		let boxAsked = 0;
		while (!step.done && "prompt" in step) {
			boxAsked += 1;
			answers.set(step.promptKey, "From the box");
			step = await stepQwen38TextJob({ tool: TOOL, args, userId: ALICE, completions: [], answers });
		}
		assert.equal(boxAsked, 3, "three prompts were left for the box");
		assert.ok(step.done);
		assert.match(String(step.done && step.result.note), /Your Claude \(Anthropic\) key was not accepted, so Built In AI finished this/);
		assert.equal(sent.length - asked, 2, "the box path asks no provider");

		// The provider's line quoted the key: it reached the account's key row scrubbed, and nothing else.
		assertNoKey(written(db), db, ALICE_KEY);
		assertNoKey(lines, db, ALICE_KEY);
		assertNoKey(JSON.stringify(step), db, ALICE_KEY);
		assert.ok(!String(db.tables.user_llm_keys[0].last_error).includes(ALICE_KEY));
	} finally {
		end();
	}
});

test("a limited key is asked again, and goes to a box only when it stays limited", async () => {
	const first = begin();
	try {
		await giveKey(first.db, ALICE, ALICE_KEY);
		const jobId = first.db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const asked = first.sent.length;
		onAsk = (n) => (n === 2 ? 429 : undefined);
		assert.equal(await runOwnKeyJobNow(asDb(first.db), jobId, { budgetMs: FAR, deps: first.deps }), "done");
		assert.equal(first.sent.length - asked, 5, "four answers and one repeat");
	} finally {
		end();
	}
	const second = begin();
	try {
		await giveKey(second.db, ALICE, ALICE_KEY);
		const jobId = second.db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const asked = second.sent.length;
		onAsk = (n) => (n >= 2 ? 429 : undefined);
		const { value: outcome } = await logged(() => runOwnKeyJobNow(asDb(second.db), jobId, { budgetMs: FAR, deps: second.deps }));
		assert.equal(outcome, "box");
		assert.equal(second.sent.length - asked, 4, "one answer, then three tries of the next prompt");
		const row = second.db.job(jobId);
		assert.deepEqual([row.status, (row.args as Row)[OWN_KEY_OFF_ARG]], ["pending", "rate_limited"]);
		assert.equal(second.db.tables.user_llm_keys[0].status, "ok", "a limit does not mark the key refused");
	} finally {
		end();
	}
});

// ─── Time limits ─────────────────────────────────────────────────────────────

test("a slice that runs out of time leaves the job for the next one, which goes on where it stopped", async () => {
	const { db, sent, deps, clock } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const jobId = db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const asked = sent.length;
		// Each answer takes ten seconds. A 40 s slice stops asking at 30 s.
		onAsk = () => {
			clock.now += 10_000;
			return undefined;
		};
		assert.equal(await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: 40_000, deps }), "idle");
		assert.equal(sent.length - asked, 3);
		const row = db.job(jobId);
		assert.deepEqual([row.status, row.claimed_by, row.result], ["running", OWN_KEY_IDLE, null]);
		assert.match(String((row.progress as Row).message), /3 answers so far/);
		// Still not a box's: running rows are never claimed, and the gate holds the tool for this owner.
		const job = { id: jobId, userId: ALICE, tool: TOOL, args: row.args as Row };
		assert.deepEqual(await notKeyed([job], asDb(db)), []);

		const swept = await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps });
		assert.deepEqual([swept.taken, swept.outcomes], [1, { done: 1 }]);
		assert.equal(sent.length - asked, 4, "the three stored answers were not asked again");
		assert.deepEqual(db.statuses[jobId], ["pending", "running", "done"]);
	} finally {
		end();
	}
});

test("a held job is not taken twice, and one whose slice went quiet is", async () => {
	const { db, deps, clock } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const jobId = db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		const row = db.job(jobId);
		Object.assign(row, { status: "running", claimed_by: OWN_KEY_HOLDER, updated_at: new Date(clock.now - 20_000).toISOString() });
		assert.equal((await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps })).taken, 0, "another slice holds it");
		row.updated_at = new Date(clock.now - 61_000).toISOString();
		const swept = await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps });
		assert.deepEqual([swept.taken, swept.outcomes], [1, { done: 1 }]);
	} finally {
		end();
	}
});

test("a job a tab may take is left for the tab first", async () => {
	const { db, deps, clock } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const { __workerOnly: _box, ...forTab } = CAPTION_ARGS;
		const jobId = db.queue(ALICE, TOOL, forTab);
		db.job(jobId).created_at = new Date(clock.now - 30_000).toISOString();
		assert.equal((await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps })).taken, 0);
		// Past the tab's head start it is still a page's to run (a box's, with a one-job pass): the server never starts it.
		clock.now += 90_000;
		assert.equal((await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps })).taken, 0);
		assert.equal(db.job(jobId).status, "pending");
	} finally {
		end();
	}
});

// ─── Waiting, and losing the job ─────────────────────────────────────────────

test("a job cancelled while the key answers is not written over", async () => {
	const { db, deps } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY);
		const jobId = db.queue(ALICE, TOOL, { ...CAPTION_ARGS });
		onAsk = (n) => {
			if (n === 2) Object.assign(db.job(jobId), { status: "error", error: "Cancelled", claimed_by: null });
			return undefined;
		};
		assert.equal(await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps }), "lost");
		const row = db.job(jobId);
		assert.deepEqual([row.status, row.error, row.result], ["error", "Cancelled", null]);
	} finally {
		end();
	}
});

test("a job that needs a scene timeline waits in the queue for it, and no box takes it meanwhile", async () => {
	const { db, deps } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY, "clipping");
		const tool = "clip_generate_ideas";
		const timeline = db.queue(ALICE, "media_understand", { mode: "describe" });
		db.job(timeline).status = "running";
		const jobId = db.queue(ALICE, tool, { provider: "HighLevel", fileId: "f1", __workerOnly: true });
		// The tool, stood in for: it asks for the timeline until the timeline is done, then answers once.
		const step: OwnKeyJobDeps["step"] = async (input) => {
			if (db.job(timeline).status !== "done") return { done: false, defer: true, visionJobId: timeline };
			const text = await input.ownKey?.answer("Pick the clips", { maxTokens: 50 });
			return { done: true, result: { count: 1, ideas: [{ title: text }], waitedOn: input.args.__visionWait } };
		};
		const waits = { ...deps, step };
		assert.equal(await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: waits }), "parked");
		const parked = db.job(jobId);
		assert.deepEqual(
			[parked.status, parked.claimed_by, (parked.args as Row).__visionWait, (parked.args as Row).__visionWaits],
			["pending", null, timeline, 1],
		);
		const job = { id: jobId, userId: ALICE, tool, args: parked.args as Row };
		assert.deepEqual(await notKeyed([job], asDb(db)), [], "still the key's");

		db.job(timeline).status = "done";
		assert.equal(await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: waits }), "done");
		const done = db.job(jobId);
		assert.equal(done.status, "done");
		assert.equal((done.result as Row).waitedOn, timeline);
		assert.deepEqual(db.tables.provider_usage.map((u) => u.capability), ["clipping"]);

		// Another live job of the account that must finish first (the file's transcription) holds it the same way.
		const held = db.queue(ALICE, tool, { provider: "HighLevel", fileId: "f2", __workerOnly: true });
		assert.equal(await runOwnKeyJobNow(asDb(db), held, { budgetMs: FAR, deps: { ...waits, blocked: async () => true } }), "skipped");
		assert.equal(db.job(held).status, "pending");
	} finally {
		end();
	}
});

test("the tool's own failure fails the job, with no box and nothing about the key", async () => {
	const { db, deps, woken } = begin();
	try {
		await giveKey(db, ALICE, ALICE_KEY, "clipping");
		const jobId = db.queue(ALICE, "clip_generate_ideas", { provider: "HighLevel", fileId: "f1", __workerOnly: true });
		const failed: string[] = [];
		const fails: OwnKeyJobDeps = {
			...deps,
			step: async () => {
				throw new Error("This file has no completed transcript yet. Transcribe it first.");
			},
			afterError: async (_db, job, error) => void failed.push(`${job.id}: ${error}`),
		};
		assert.equal(await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: fails }), "error");
		const row = db.job(jobId);
		assert.deepEqual([row.status, row.error], ["error", "This file has no completed transcript yet. Transcribe it first."]);
		assert.deepEqual(failed, [`${jobId}: This file has no completed transcript yet. Transcribe it first.`]);
		assert.deepEqual(woken, []);
	} finally {
		end();
	}
});

// ─── Where it is wired ───────────────────────────────────────────────────────

// ─── HighLevel workflows: an agency's or a location's own key ───

const AGENCY: WorkflowKeyRef = { scope: "company", id: "co1", provider: "anthropic" };

/** The stamp the workflow action signs for Bob's job (lib/fleet/workflow-stamp.ts). */
function agencyStamp(): Record<string, unknown> {
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	const stamp = workflowKeyArgs(AGENCY, BOB);
	assert.ok(stamp);
	return stamp;
}

function agencyKey(fail?: (n: number) => OwnKeyAccountError | undefined): {
	calls: Array<{ ref: WorkflowKeyRef; prompt: string; use: string; jobId: string }>;
	modelAsks: string[];
	deps: NonNullable<OwnKeyJobDeps["workflowKey"]>;
} {
	const calls: Array<{ ref: WorkflowKeyRef; prompt: string; use: string; jobId: string }> = [];
	const modelAsks: string[] = [];
	return {
		calls,
		modelAsks,
		deps: {
			model: async (_db, _ref, use) => {
				modelAsks.push(use);
				return MODEL;
			},
			label: () => "Claude",
			complete: async (_db, ref, request, _signal, work) => {
				calls.push({ ref, prompt: request.prompt, use: work.use, jobId: work.jobId });
				const err = fail?.(calls.length);
				if (err) throw err;
				return { text: `Sourdough at home, agency answer ${calls.length}` };
			},
		},
	};
}

test("a workflow's job waits for a box, offered keyed; the server never starts it, and a run already going finishes on the agency's key", async () => {
	const { db, sent, deps, woken } = begin();
	try {
		// Bob has no key of his own; the job names the agency's.
		const agency = agencyKey();
		const args = { ...CAPTION_ARGS, ...agencyStamp() };
		const jobId = db.queue(BOB, TOOL, { ...args });
		const job = { id: jobId, userId: BOB, tool: TOOL, args: { ...args } };
		const split = await splitOwnKeyJobs([job], asDb(db));
		assert.deepEqual(split.offered, [job], "a box may take it");
		assert.ok(split.keyed.has(job), "keyed: no plan or credit check");
		// A workflow marker on a tool no key answers on a box page is never offered.
		const other = { id: "x", userId: BOB, tool: "director_ask", args: { ...agencyStamp() } };
		assert.deepEqual((await splitOwnKeyJobs([other], asDb(db))).offered, []);

		const swept = await sweepOwnKeyJobs(asDb(db), { deadline: deps.now() + FAR, deps: { ...deps, workflowKey: agency.deps } });
		assert.equal(swept.taken, 0, "the server never starts it");
		assert.equal(db.job(jobId).status, "pending");

		// A run started here before 2026-12-17 still finishes on the agency's key.
		const outcome = await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: { ...deps, workflowKey: agency.deps } });
		assert.equal(outcome, "done");
		assert.equal(agency.calls.length, 4);
		assert.ok(agency.calls.every((c) => c.ref.id === "co1"));
		// Each call names the kind of work (it picks the scope's model for that job) and the job, for the usage record.
		assert.ok(agency.calls.every((c) => c.use === "contentWriting" && c.jobId === jobId));
		assert.deepEqual([...new Set(agency.modelAsks)], ["contentWriting"]);
		assert.equal(sent.length, 0, "no account key was asked");
		assert.deepEqual(woken, []);
	} finally {
		end();
	}
});

test("a refused agency key fails the workflow's job: it never goes to a box", async () => {
	const { db, deps, woken } = begin();
	try {
		const agency = agencyKey((n) => (n >= 2 ? new OwnKeyAccountError("key_refused", "no") : undefined));
		const jobId = db.queue(BOB, TOOL, { ...CAPTION_ARGS, ...agencyStamp() });
		const outcome = await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: { ...deps, workflowKey: agency.deps } });
		assert.equal(outcome, "error");
		const row = db.job(jobId);
		assert.equal(row.status, "error");
		assert.match(String(row.error), /Claude key connected for HighLevel workflows was not accepted/);
		assert.deepEqual(db.statuses[jobId], ["pending", "running", "error"], "never back in the box queue");
		assert.equal((row.args as Row)[OWN_KEY_OFF_ARG], undefined);
		assert.deepEqual(woken, []);

		// A removed connection fails it before any prompt.
		const gone = agencyKey();
		gone.deps.model = async () => {
			throw new OwnKeyAccountError("no_key", "gone");
		};
		const second = db.queue(BOB, TOOL, { ...CAPTION_ARGS, ...agencyStamp() });
		assert.equal(await runOwnKeyJobNow(asDb(db), second, { budgetMs: FAR, deps: { ...deps, workflowKey: gone.deps } }), "error");
		assert.match(String(db.job(second).error), /was removed/);
		assert.equal(gone.calls.length, 0);
	} finally {
		end();
	}
});

test("a workflow key marker that was not signed here is answered by nobody: no key, no box", async () => {
	const { db, sent, deps, woken } = begin();
	try {
		// Alice has her own key, and types a marker naming the agency's key into her own call.
		await giveKey(db, ALICE, ALICE_KEY);
		agencyStamp();
		const forged = { ...CAPTION_ARGS, [WORKFLOW_KEY_ARG]: { scope: "company", id: "co1", provider: "anthropic" } };
		const jobId = db.queue(ALICE, TOOL, { ...forged });
		const job = { id: jobId, userId: ALICE, tool: TOOL, args: { ...forged } };
		assert.deepEqual(await notKeyed([job], asDb(db)), [], "the key answers it");
		const agency = agencyKey();
		const outcome = await runOwnKeyJobNow(asDb(db), jobId, { budgetMs: FAR, deps: { ...deps, workflowKey: agency.deps } });
		assert.equal(outcome, "error");
		assert.match(String(db.job(jobId).error), /could not be confirmed/);
		assert.equal(agency.calls.length, 0, "the agency's key is never used");
		assert.equal(sent.length, 0, "nor Alice's own key");
		assert.deepEqual(woken, []);

		// Bob's genuine stamp, copied onto Alice's job, is bound to Bob: it does not hold for her either.
		const copied = db.queue(ALICE, TOOL, { ...CAPTION_ARGS, ...agencyStamp() });
		assert.equal(await runOwnKeyJobNow(asDb(db), copied, { budgetMs: FAR, deps: { ...deps, workflowKey: agency.deps } }), "error");
		assert.equal(agency.calls.length, 0);
	} finally {
		end();
	}
});

test("own-key and HighLevel workflow-key jobs queue for a box page; nothing starts on the server", () => {
	const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
	const relay = read("lib/mcp/relay.ts");
	// The relay no longer answers a person's key job on the server (stage 4c).
	assert.doesNotMatch(relay, /ownKeyAnswersJob|"own-key", true/);
	assert.match(relay, /return enqueueForWorker\(supabase, \{ \.\.\.opts, args \}, "workflow-key-box"\);/);
	assert.doesNotMatch(relay, /kickOwnKeyJob/);
	// A workflow key's job is held for the person's own Space like any other job (its page gets the pass).
	assert.match(relay, /A HighLevel workflow's key job too: the Space's page gets the key's pass\.\n\t+const held = await holdForOwnCloud\(/);
	// The fleet gate offers a keyed job with no plan or trial check, before any of them.
	const gate = read("lib/fleet/entitlement-gate.ts");
	assert.match(gate, /ownKeyJobs: \(jobs: T\[\]\) => Promise<\{ offered: T\[\]; keyed: Set<T> \}> = splitOwnKeyJobs,/);
	assert.match(gate, /split\.keyed\.has\(job\) \? \{ allowed: true as const \} : fleetJobAllowed\(/);
	// The sweep starts nothing: it only finishes runs already going.
	assert.match(read("lib/mcp/own-key-jobs.ts"), /const candidates = running;/);
	// The box's controller gets the pass with the job it hands its page; a box page with its claim. The row's args say whose key.
	assert.match(read("app/api/worker/pending/route.ts"), /await ownKeyGrantForJob\(supabase, \{ userId: j\.userId, jobId: j\.jobId, tool: j\.tool, instanceId, args: j\.args \}\)/);
	assert.match(read("app/api/mcp/jobs/route.ts"), /args: data\.args,/);
	assert.match(read("app/api/mcp/jobs/route.ts"), /return ownKeyGrantForJob\(supabase, opts\);/);
	for (const [route, tool] of [
		["app/api/clip-ideas/offload/route.ts", "clip_generate_ideas"],
		["app/api/social-meta/offload/route.ts", "generate_social_meta"],
	]) {
		const source = read(route);
		assert.ok(source.includes(`ownKeyAnswersTool(getServiceSupabase(), userId, "${tool}")`), `${route} asks for the session's account`);
		assert.match(source, /const upgrade = ownKey \? null : await featureGateForRequest\(/);
	}
	// The runner takes the account from the row and hands nothing of the key to the row.
	const runner = read("lib/mcp/own-key-jobs.ts");
	assert.match(runner, /const userId = job\.user_id;/);
	assert.ok(!/ciphertext|\bopen\(|credentials\/seal/.test(runner), "the runner never opens a key");
	assert.match(read("lib/social/meta-llm.ts"), /generated_by: llmSlotActive\(\)\s*\? \(llmSlotAnsweredBy\(\) \?\? "Qwen3\.8-27B"\)/);
});

test("a HighLevel workflow's job is never failed for 'no language machine online': it waits for a box", async () => {
	const { pendingNoRunnerMs } = await import("../lib/mcp/job-staleness");
	const before = process.env.JOB_EXPIRY_V2;
	process.env.JOB_EXPIRY_V2 = "1";
	try {
		assert.ok(pendingNoRunnerMs({ tool: "clip_generate_ideas", args: {} }) !== null, "an ordinary clip job waits on a language machine");
		assert.equal(pendingNoRunnerMs({ tool: "clip_generate_ideas", args: { [WORKFLOW_KEY_ARG]: { id: "c1" } } }), null);
	} finally {
		if (before === undefined) delete process.env.JOB_EXPIRY_V2;
		else process.env.JOB_EXPIRY_V2 = before;
	}
	const src = readFileSync(join(process.cwd(), "lib/mcp/job-staleness.ts"), "utf8");
	assert.match(src, /if \(hasWorkflowKeyArg\(args\)\) return false;/, "and is not resubmitted as a second run of the step");
});

test("upkeep runs the AI-key job sweep, so parked jobs resume on a site without scheduled jobs", () => {
	const src = readFileSync(join(process.cwd(), "lib/fleet/upkeep.ts"), "utf8");
	assert.match(src, /sweepOwnKeyJobs\(supabase, \{ deadline: Date\.now\(\) \+ OWN_KEY_UPKEEP_MS/);
});

test("a HighLevel workflow's clip ideas never wait on browser work (scene reading in a tab or desktop)", () => {
	// The run itself is lib/clip/ideas-run.ts since stage 4b; the server file loads and gates it.
	const src = ["lib/fleet/qwen38-text-job.ts", "lib/clip/ideas-run.ts"].map((p) => readFileSync(join(process.cwd(), p), "utf8")).join("\n");
	assert.match(src, /if \(workflow && gate === "missing"\)/, "an untranscribed file ends with Transcribe it first");
	assert.match(src, /if \(input\.workflow\) return undefined;/, "the optional span timeline is skipped");
	assert.match(src, /if \(frames\.length < 2 && input\.workflow\) \{/, "a speechless file without scenes ends with a reason");
});
