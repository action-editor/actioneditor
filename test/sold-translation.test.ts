/**
 * Translations sold in another way than HighLevel's workflows, made by this site's own models on one of its machines while
 * the buyer waits (integrations/highlevel-workflows/sold-translation.ts): which machine gets it, what the buyer hears,
 * what is written down of it, and that neither the text nor the translation is kept.
 *
 * The tables are in memory, behind the client these functions are given and behind the addresses they make their own
 * client for. What a machine does with the job is written into its row, as the machine's own calls do.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { houseScope } from "../integrations/highlevel-workflows/backend-store";
import { chooseHouseMachine, houseTarget, partsBegunSoon } from "../integrations/highlevel-workflows/house";
import type { HouseRow } from "../integrations/highlevel-workflows/paid";
import { clearSoldJobs, SOLD_WAIT_MS, translateOnMachine } from "../integrations/highlevel-workflows/sold-translation";
import { seal } from "../lib/credentials/seal";
import { WORKFLOW_RUN_ARG, workflowMachineOf } from "../lib/fleet/workflow-stamp";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { type PaidAccounts, parseAccountRef } from "../lib/site/paid-accounts";
import { dropPaidRun } from "../lib/site/paid-runs";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { paidRun, playPaidRuns } from "./helpers/paid-runs-db";
import { TEST_SUPABASE_URL } from "./helpers/route-call";

Object.assign(process.env, {
	GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests",
	WORKER_TOKEN_SECRET: "worker-secret-for-tests",
	CREDENTIALS_KEY: "credentials-key-for-tests",
	PUBLIC_APP_URL: "https://video.example.com",
	PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL,
	SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests",
});

type Row = Record<string, unknown>;
type Job = Row & { args: Row };
const MIN = 60_000;
const RUN = "44444444-4444-4444-8444-444444444444";
const RETRY = "55555555-5555-4555-8555-555555555555";
const [CLORE, CLORE_2, SPACE] = ["clore", "clore:aaaaaaaaaa", "huggingface"];
const iso = (ago = 0) => new Date(Date.now() - ago).toISOString();
const targetOf = (ref: string) => houseTarget(parseAccountRef(ref) as Pick<HouseRow, "provider" | "keyId">);

const account = (ref: string, over: Row = {}): Row => {
	const { provider, keyId } = parseAccountRef(ref) as { provider: string; keyId: string };
	const details = provider === "huggingface" ? { machine: targetOf(ref), spaceUrl: "https://house-first.hf.space" } : {};
	return {
		company_id: "house", location_id: null, key_id: keyId, key_name: keyId || null, provider, status: "ok", created_at: iso(1e9), updated_at: iso(1e9),
		secret_sealed: provider === "huggingface" ? seal("ghl-workflow-backends", `company:${houseScope(keyId).id}:huggingface`, "hf_token") : "x", details, ...over,
	};
};
const machine = (ref: string, over: Row = {}): Row => ({
	instance_id: ref === SPACE ? targetOf(ref) : `${targetOf(ref)}-a`,
	provider: ref === SPACE ? "hf_space" : "clore", status: "ready", enabled: true, max_contexts: 1, contexts: 0, gpu_mode: "idle", image_family: "browser-editor",
	control_url: ref === SPACE ? null : `https://${ref.replace(":", "-")}.test`, control_token: "machine-token", last_seen_at: iso(5_000), rented_at: iso(60 * MIN), ...over,
});
/** The accounts of this site, as the code that translates is given them. */
const accountsOf = (...refs: string[]) => refs.map((ref) => ({ ...(parseAccountRef(ref) as { provider: string; keyId: string }), details: account(ref).details }) as unknown as HouseRow);

/** This site with these machines and one run that is paid for. `does`: what its machine does with a job, at each look. */
function world({ accounts = [CLORE], machines = [machine(CLORE)], runs = [], does }: { accounts?: string[]; machines?: Row[]; runs?: Row[]; does?: (job: Job, look: number, db: FakeTables) => void } = {}) {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const db = fakeTables({
		ghl_workflow_backends: accounts.map((ref) => account(ref)), worker_instances: machines, mcp_jobs: [], mcp_job_results: [],
		paid_runs: [paidRun({ id: RUN, way: "x402", payer: "0x1", action: "translate", unit_micros: 10_000, units: 2 }), ...runs],
	});
	db.defaults.mcp_jobs = { started_at: null, result: null, error: null, progress: null };
	playPaidRuns(db);
	/** What was written of the run when its job came. */
	const noted: Row[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const { origin, hostname, pathname } = new URL(request.url);
		if (origin === TEST_SUPABASE_URL) {
			if (request.method === "POST" && pathname.endsWith("/mcp_jobs")) noted.push({ ...run(db) });
			return fakeRest(db, request);
		}
		if (hostname === "huggingface.co") return Response.json({ token: "pass" });
		return new Response("", { status: 503 });
	}) as typeof fetch;
	let looks = 0;
	const timer = setInterval(() => {
		if (db.tables.mcp_jobs.length === 0) return;
		looks += 1;
		for (const job of [...db.tables.mcp_jobs]) does?.(job as Job, looks, db);
	}, 4).unref();
	/** Order it, with the wait cut short. */
	const order = async (over: { signal?: AbortSignal; forMs?: number } = {}) => {
		try {
			const text = { id: RUN, way: "x402", text: "Good morning", source: "en", languages: ["es", "fr"], signal: over.signal };
			return await translateOnMachine(db.client, text, accountsOf(...accounts), { forMs: over.forMs ?? 5_000, lookEveryMs: 5 });
		} finally {
			clearInterval(timer);
		}
	};
	return { db, order, noted };
}
const run = (db: FakeTables) => db.tables.paid_runs.find((r) => r.id === RUN) as Row;
const TEXTS = { results: [{ language: "es", text: "Buenos días" }, { language: "fr", text: "Bonjour" }] };
const begin = (job: Job) => void Object.assign(job, { status: "running", instance_id: "wf-clore-c-house-editor-a", started_at: iso(), updated_at: iso() });
const finish = (job: Job, result: unknown = TEXTS) => void Object.assign(job, { status: "done", result, updated_at: iso() });
const fail = (job: Job, error: string, over: Row = {}) => void Object.assign(job, { status: "error", error, updated_at: iso(), ...over });

test("a machine makes every language as one job of the run's own, and nothing of the text stays", async () => {
	let seen: Job | undefined;
	const { db, order, noted } = world({
		does: (job, look, there) => {
			if (look === 1) {
				seen = structuredClone(job);
				begin(job);
			}
			if (look !== 3) return;
			// A long result is a row of its own, which keeps its job from being deleted.
			finish(job, { __resultRef: RETRY });
			setTimeout(() => there.tables.mcp_job_results.push({ id: RETRY, job_id: job.id, result: TEXTS, bytes: 10 }), 15);
		},
	});
	assert.deepEqual(await order(), TEXTS);
	assert.deepEqual(noted.map((r) => [r.machine_on, r.job_id, r.status]), [["clore", RUN, "held"]], "where it is made was written down before the job was");
	assert.ok(seen);
	assert.deepEqual([seen.id, seen.user_id, seen.tool, seen.status], [RUN, RUN, "translate", "pending"]);
	assert.deepEqual([seen.args.text, seen.args.source, seen.args.languages, seen.args[WORKFLOW_RUN_ARG]], ["Good morning", "en", ["es", "fr"], RUN]);
	assert.equal(workflowMachineOf(seen.args, RUN), targetOf(CLORE), "it is signed for this site's machines alone");
	assert.deepEqual([db.tables.mcp_jobs, db.tables.mcp_job_results], [[], []]);
	assert.deepEqual([run(db).job_id, run(db).machine_on, run(db).ran, run(db).status], [null, "clore", true, "held"], "paying for it is the shop's");
});

test("what a machine could not do is said with its reason, and nothing is charged", async () => {
	const said = async (does: (job: Job, look: number, db: FakeTables) => void) => {
		const { db, order } = world({ does });
		const answer = await order();
		return [answer, run(db).ran, db.tables.mcp_jobs.map((j) => j.status)] as const;
	};
	const [failed, ran, jobs] = await said((job, look) => (look === 1 ? begin(job) : fail(job, "The translation model did not load.", { attempts: 9 })));
	assert.deepEqual([failed, ran, jobs], [{ refusal: "The translation model did not load. Nothing was charged." }, true, ["error"]], "upkeep takes its job away");
	// A language is missing, or empty.
	for (const results of [[TEXTS.results[0]], [TEXTS.results[0], { language: "fr", text: " " }], undefined]) {
		const [short] = await said((job) => finish(job, { results }));
		assert.deepEqual(short, { refusal: "The translation came back empty. Nothing was charged." });
	}
	// No machine at all: nothing is written of one, and there is no job.
	const { db, order } = world({ accounts: [CLORE], machines: [] });
	assert.deepEqual(await order(), { refusal: "Action Editor's machines are not available right now. Nothing was run or charged." });
	assert.deepEqual([run(db).machine_on, run(db).job_id, db.tables.mcp_jobs], [null, null, []]);
});

test("a job that the queue runs again is waited for under its new id", async () => {
	const { db, order } = world({
		does: (job, look, there) => {
			if (look === 1) begin(job);
			// The machine was lost; the queue takes the job again, and then writes the new one's id on it.
			if (look === 2 && job.id === RUN) fail(job, "fetch failed", { attempts: 0 });
			if (look === 4 && job.id === RUN) {
				job.args.__retried = true;
				job.args.__retryJobId = RETRY;
				there.tables.mcp_jobs.push({ ...structuredClone(job), id: RETRY, status: "pending", error: null, attempts: 1, args: { ...job.args, __retryJobId: undefined } });
			}
			if (look > 5 && job.id === RETRY && job.status === "pending") finish(Object.assign(job, { started_at: iso() }));
		},
	});
	assert.deepEqual(await order(), TEXTS);
	assert.deepEqual([db.tables.mcp_jobs, run(db).job_id], [[], null], "both are deleted");
});

test("a buyer who waited long enough hears whose fault it is, and only a run that a machine worked for in vain counts against them", async (t) => {
	let now = Date.now();
	t.mock.method(Date, "now", () => now);
	/** The machine begins after so many seconds, or never. */
	const after = async (seconds: number | null) => {
		const { db, order } = world({
			does: (job, look) => {
				if (look === 1 && seconds !== null) {
					now += seconds * 1_000;
					begin(job);
				}
				if (look === 6) now += SOLD_WAIT_MS;
			},
		});
		const answer = (await order({ forMs: SOLD_WAIT_MS })) as { refusal: string; countsFor?: "nobody" };
		await dropPaidRun(db.client, RUN, answer.refusal, answer.countsFor);
		const [job] = db.tables.mcp_jobs;
		assert.deepEqual([job.status, job.error, run(db).job_id], ["error", MCP_JOB_CANCELLED, RUN], "the machine hears from its row that it is over, so that stays until upkeep comes");
		return [answer.refusal, run(db).ran, run(db).counts_for];
	};
	const asleep = "Action Editor's machine did not begin in time: it was asleep, or has other work. Order it again in a few minutes. Nothing was charged.";
	assert.deepEqual(await after(null), [asleep, false, "all"], "nothing was done, so it counts for nobody by itself");
	assert.deepEqual(await after(100), ["Action Editor's machine began late, and did not finish the translation in time. Order it again now. Nothing was charged.", true, "nobody"]);
	assert.deepEqual(await after(5), ["The translation was not finished in time. Order a shorter text, or fewer languages at once. Nothing was charged.", true, "all"]);
});

test("a buyer who hangs up is not worked for any longer", async () => {
	const line = new AbortController();
	const { db, order } = world({
		does: (job, look) => {
			if (look === 1) begin(job);
			if (look === 3) line.abort();
		},
	});
	assert.deepEqual(await order({ signal: line.signal }), { refusal: "The buyer's connection ended before the translation was there." });
	assert.deepEqual(db.tables.mcp_jobs.map((j) => [j.status, j.error]), [["error", MCP_JOB_CANCELLED]]);
	assert.equal(run(db).ran, true);
});

test("a buyer who waits gets a machine that is awake with nothing to do, then one that can be up in minutes, and none is rented for them", async () => {
	const chosen = async (accounts: string[], machines: Row[], runs: Row[] = []) => {
		const { db } = world({ accounts, machines, runs });
		const row = await chooseHouseMachine(db.client, accountsOf(...accounts), Date.now(), true);
		return row && `${row.provider}${row.keyId ? `:${row.keyId}` : ""}`;
	};
	const busy = (on: string) => paidRun({ id: RETRY, machine_on: on, job_id: "other", action: "render_template" });
	// First in the owner's order, but nothing of it is up: only a Space wakes up in time.
	assert.equal(await chosen([CLORE, SPACE], []), SPACE);
	assert.equal(await chosen([CLORE, SPACE, CLORE_2], [machine(CLORE_2)]), CLORE_2);
	assert.equal(await chosen([SPACE, CLORE], [machine(SPACE), machine(CLORE)]), SPACE, "both are awake: the owner's order");
	assert.equal(await chosen([SPACE, CLORE], [machine(SPACE), machine(CLORE)], [busy(SPACE)]), CLORE, "the first one has work");
	assert.equal(await chosen([CLORE], []), null);
	assert.equal(await chosen([CLORE], [machine(CLORE, { status: "terminated" })]), null);
	// The same is what the shop goes by before it asks for a payment.
	const begun = async (accounts: string[], machines: Row[], saved: PaidAccounts | null = null) => {
		const { db } = world({ accounts, machines });
		const { loadHouse } = await import("../integrations/highlevel-workflows/backend-store");
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaidAccounts: saved });
		return [...(await partsBegunSoon(db.client, await loadHouse(db.client, "x402"), ["translateMachine", "translateAi"]))];
	};
	assert.deepEqual([await begun([CLORE], []), await begun([CLORE], [machine(CLORE)]), await begun([SPACE], [])], [[], ["translateMachine"], ["translateMachine"]]);
	// Its owner keeps the machine for HighLevel's runs.
	assert.deepEqual(await begun([CLORE], [machine(CLORE)], { rules: { clore: { ways: ["highlevel"] } } }), []);
});

test("upkeep deletes the jobs whose buyers are gone, and ends the runs whose server stopped", async () => {
	const old = { created_at: iso(SOLD_WAIT_MS + 3 * MIN) };
	const ids = ["failed", "stopped", "never-begun", "still-waited-for", "of-highlevel"];
	const sold = (id: string, over: Row = {}) => paidRun({ id, way: "x402", payer: "0x1", action: "translate", unit_micros: 10_000, job_id: id, machine_on: "clore", ...old, ...over });
	const job = (id: string, over: Row = {}): Row => ({ id, user_id: id, tool: "translate", status: "error", args: { text: "Good morning" }, started_at: iso(MIN), created_at: iso(MIN), updated_at: iso(MIN), ...over });
	const { db } = world({
		runs: [
			sold("failed", { status: "released", ran: true }),
			sold("stopped"),
			sold("never-begun"),
			sold("still-waited-for", { created_at: iso(MIN) }),
			sold("of-highlevel", { way: "highlevel" }),
		],
	});
	db.tables.mcp_jobs = [job("failed"), job("stopped", { status: "running" }), job("never-begun", { status: "pending", started_at: null }), job("still-waited-for", { status: "running" }), job("of-highlevel", { status: "running" })];
	db.tables.mcp_job_results = [{ id: "r1", job_id: "failed" }, { id: "r2", job_id: "of-highlevel" }];
	await clearSoldJobs(db.client);
	assert.deepEqual(db.tables.mcp_jobs.map((j) => j.id), ["still-waited-for", "of-highlevel"]);
	assert.deepEqual(db.tables.mcp_job_results.map((r) => r.id), ["r2"]);
	assert.deepEqual(
		ids.map((id) => db.tables.paid_runs.find((r) => r.id === id) as Row).map((r) => [r.id, r.job_id, r.status, r.ran]),
		[["failed", null, "released", true], ["stopped", null, "released", true], ["never-begun", null, "released", false], ["still-waited-for", "still-waited-for", "held", false], ["of-highlevel", "of-highlevel", "held", false]],
	);
	// A database from before paid runs has nothing to clear.
	const older = { from: () => new Proxy({}, { get: (_t, name) => (name === "then" ? (done: (v: unknown) => void) => done({ data: null, error: { code: "42P01", message: "no table" } }) : () => older.from()) }) } as { from: () => object };
	await clearSoldJobs(older as never);
});
