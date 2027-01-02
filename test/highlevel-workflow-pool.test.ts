import { createRequire } from "node:module";
/**
 * HighLevel workflows on an agency's or a location's own Clore or SaladCloud
 * machines: pool ids
 * and which machines may take a stamped job, the pool's size (keep ready, add
 * one while work waits, extras go when quiet, the monthly cap), the box's
 * environment holding none of our keys, Clore rentals and SaladCloud replicas
 * linking themselves, the action handler stamping the pool, and this site's own
 * pool for paid runs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { machineMayServeUser } from "../lib/fleet/machine-owner";
import {
	isWorkflowPoolId,
	keyedScopeId,
	machineInWorkflowTarget,
	WORKFLOW_HOUSE,
	workflowJobAllowed,
	workflowMachineArgs,
	workflowMachineOf,
	workflowPoolId,
} from "../lib/fleet/workflow-stamp";
import type { PaidAccounts } from "../lib/site/paid-accounts";
import type { WorkflowPrices } from "../lib/site/workflow-paid";
import { fakeTables } from "./helpers/fake-tables";
import { paidRun, playPaidRuns } from "./helpers/paid-runs-db";
import { isLike } from "./helpers/workflow-db";

const require = createRequire(import.meta.url);

process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
process.env.WORKER_APP_BASE_URL ??= "https://www.actioneditor.com";
process.env.WORKER_TOKEN_SECRET ??= "worker-secret-for-tests";
// Nothing here may reach a provider: a test that forgets its stand-in fails instead.
globalThis.fetch = (async (url: unknown) => assert.fail(`a test asked ${String(url)}`)) as never;

const BOB = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const POOL = workflowPoolId("clore", "editor", "company", "co1");

test("a pool's stamp is taken by any machine of that pool, and by nothing else", () => {
	assert.equal(POOL, "wf-clore-c-co1-editor");
	assert.ok(isWorkflowPoolId(POOL));
	assert.ok(!isWorkflowPoolId(`${POOL}-ab12`), "a machine is not a pool");
	assert.ok(!isWorkflowPoolId("wf-hfspace-c-co1"));
	const args = workflowMachineArgs(POOL, BOB, NOW);
	assert.ok(args);
	assert.equal(args.__instanceId, undefined, "a pool is not one machine: no pin");
	assert.equal(args.__workerOnly, true);
	assert.equal(workflowMachineOf(args, BOB, NOW), POOL);

	assert.ok(machineInWorkflowTarget(`${POOL}-ab12`, POOL));
	assert.ok(!machineInWorkflowTarget(`${POOL}x-ab12`, POOL));
	assert.ok(!machineInWorkflowTarget("wf-clore-c-co2-editor-ab12", POOL), "another agency's pool");
	assert.ok(!machineInWorkflowTarget("wf-salad-c-co1-editor-ab12", POOL), "the same agency's other provider");

	assert.ok(workflowJobAllowed({ instanceId: `${POOL}-ab12` }, args, BOB, NOW));
	assert.ok(!workflowJobAllowed({ instanceId: "clore-42" }, args, BOB, NOW), "our boxes never");
	assert.ok(!workflowJobAllowed({ instanceId: `${POOL}-ab12` }, { templateId: "t" }, BOB, NOW), "a pool machine takes only stamped jobs");
	assert.ok(!workflowJobAllowed({ instanceId: `${POOL}-ab12` }, args, "someone-else", NOW), "the stamp is bound to its user");

	const machine = { instanceId: `${POOL}-ab12`, provider: "clore", dedicatedUserId: null };
	assert.ok(!machineMayServeUser(machine, BOB), "owned by no person");
	assert.ok(machineMayServeUser(machine, BOB, { workflowHere: true }));
});

test("the pool's settings: keep 1 and at most 2 by default, checked when typed", async () => {
	const { readPoolSettings, poolSettingsInput } = await import("../integrations/highlevel-workflows/pool");
	assert.deepEqual(readPoolSettings({}), { keep: 1, max: 2, mediaKeep: 0, mediaMax: 1, cap: null, project: "default" });
	assert.deepEqual(readPoolSettings({ keep: "3", max: "1", cap: "50", project: "ae", mediaKeep: "2" }), {
		keep: 3,
		max: 3,
		mediaKeep: 2,
		mediaMax: 2,
		cap: 50,
		project: "ae",
	});
	assert.deepEqual(poolSettingsInput({ apiKey: "x" }), { details: { keep: "1", max: "2", mediaKeep: "0", mediaMax: "1" } });
	assert.deepEqual(poolSettingsInput({ keep: "0", max: "4", cap: "25.5", mediaMax: "0" }), {
		details: { keep: "0", max: "4", mediaKeep: "0", mediaMax: "0", cap: "25.5" },
	});
	assert.ok("error" in poolSettingsInput({ mediaKeep: "2", mediaMax: "1" }));
	assert.ok("error" in poolSettingsInput({ keep: "3", max: "2" }));
	assert.ok("error" in poolSettingsInput({ keep: "11" }));
	assert.ok("error" in poolSettingsInput({ cap: "-5" }));
	assert.ok("error" in poolSettingsInput({ keep: "0", max: "0" }), "at least one machine at most");
	assert.ok("error" in poolSettingsInput({ project: "Bad Name" }));
});

test("the pool's size: keep ready, one more while work waits and all are busy, back when quiet, none over the cap", async () => {
	const { poolTarget } = await import("../integrations/highlevel-workflows/pool");
	const settings = { keep: 1, max: 3, mediaKeep: 0, mediaMax: 1, cap: 50, project: "default" };
	const base = { settings, capped: false, up: 1, starting: 0, busy: 0, waitingSince: null, moreSince: null, activeAt: null, now: NOW };
	const waited = (ms: number) => ({ waitingSince: NOW - ms, moreSince: NOW - ms, activeAt: NOW });
	assert.equal(poolTarget({ ...base, up: 0 }), 1, "keep one rented");
	assert.equal(poolTarget(base), 1);
	assert.equal(poolTarget({ ...base, busy: 1, ...waited(11 * 60_000) }), 2, "busy and a job waited 10 minutes: one more");
	assert.equal(poolTarget({ ...base, busy: 1, ...waited(11 * 60_000), moreSince: null }), 1, "not for a job that one more would not be given");
	assert.equal(poolTarget({ ...base, busy: 1, ...waited(2 * 60_000) }), 1, "not yet");
	assert.equal(poolTarget({ ...base, busy: 0, ...waited(11 * 60_000) }), 1, "an idle machine will take it");
	assert.equal(poolTarget({ ...base, up: 1, starting: 1, busy: 1, ...waited(60 * 60_000) }), 2, "one on its way: wait for it");
	assert.equal(poolTarget({ ...base, up: 3, busy: 3, ...waited(60 * 60_000) }), 3, "never past at most");
	assert.equal(poolTarget({ ...base, up: 3, activeAt: NOW - 10 * 60_000 }), 3, "extras stay a while after work");
	assert.equal(poolTarget({ ...base, up: 3, activeAt: NOW - 31 * 60_000 }), 1, "then go");
	assert.equal(poolTarget({ ...base, capped: true, ...waited(60 * 60_000) }), 0, "over the cap: none");
	assert.equal(poolTarget({ ...base, settings: { ...settings, keep: 0 }, up: 0, ...waited(0) }), 1, "keep 0 still serves a waiting job");
});

test("this month's spend: each machine's price over the hours it ran this month", async () => {
	const { monthSpendUsd } = await import("../integrations/highlevel-workflows/pool");
	const hoursAgo = (h: number) => new Date(NOW - h * 3_600_000).toISOString();
	const spend = monthSpendUsd(
		[
			{ instance_id: "a", status: "ready", enabled: true, price_usd_per_hour: 0.2, rented_at: hoursAgo(10) },
			{ instance_id: "b", status: "terminated", enabled: false, price_usd_per_hour: 0.5, rented_at: hoursAgo(6), updated_at: hoursAgo(2) },
			{ instance_id: "c", status: "ready", enabled: true, price_usd_per_hour: 1, rented_at: "2026-11-01T00:00:00Z" },
			{ instance_id: "d", status: "ready", enabled: true, price_usd_per_hour: null, rented_at: hoursAgo(5) },
		],
		NOW,
	);
	// a: 2.00, b: 2.00, c: from Dec 1 00:00 to Dec 11 12:00 = 252 h → 252.00.
	assert.equal(spend, 256);
	// Rented by the app of before, while an update is under way: $2.40 a day, kept as if it were an hour's price.
	const old = { instance_id: "e", provider: "clore", status: "ready", enabled: true, price_usd_per_hour: 2.4, rented_at: hoursAgo(10) };
	assert.deepEqual([monthSpendUsd([old], NOW), monthSpendUsd([{ ...old, price_usd_per_hour: 0.1, price_native_per_day: 2.4 }], NOW)], [1, 1]);
});

test("their machines get our editor image's settings only: none of our keys", async () => {
	const { workflowBoxEnv, SALAD_START_COMMAND } = await import("../integrations/highlevel-workflows/pool");
	const env = workflowBoxEnv({ instanceId: `${POOL}-ab12`, controlToken: "ct", appBaseUrl: "https://www.actioneditor.com" });
	assert.equal(env.WORKER_INSTANCE_ID, `${POOL}-ab12`);
	assert.equal(env.SALAD_CONTROL_TOKEN, "ct", "its own control token, not our fleet's");
	assert.equal(env.WORKER_BACKGROUND_DRAIN, "0");
	assert.equal(env.LIVESTREAM_ENABLED, "0");
	for (const k of Object.keys(env)) assert.doesNotMatch(k, /RTMP|HF_TOKEN|API_KEY|SECRET/, k);
	// Models never come from this site's storage, which the image names as its mirror: the box is
	// pointed at Hugging Face itself, and what it sends a mirror is not its control token.
	assert.equal(env.HF_MIRROR_BASE, "https://huggingface.co");
	assert.equal(env.MODEL_PROXY_TOKEN, "none");
	assert.deepEqual(SALAD_START_COMMAND.slice(0, 2), ["sh", "-c"]);
	const src = readFileSync(new URL("../integrations/highlevel-workflows/pool.ts", import.meta.url), "utf8");
	assert.doesNotMatch(src, /buildCreateOrderEnv|rentCloreMachine\(/, "never the fleet's own order env");
	assert.match(src, /currency = await cloreCurrency\(client\)/, "their wallet's currency, not ours");
	assert.doesNotMatch(src, /sshKey:/, "our fleet's SSH key stays off their machines");
});

test("SaladCloud: the cheapest class with 8 GB or more at low priority", async () => {
	const { cheapestSaladGpu, gpuClassVramGb } = await import("../integrations/highlevel-workflows/pool");
	assert.equal(gpuClassVramGb("RTX 3060 (12 GB)"), 12);
	assert.equal(gpuClassVramGb("RTX 2060"), 6);
	assert.equal(gpuClassVramGb("RTX 4090"), 24);
	const pick = cheapestSaladGpu([
		{ id: "a", name: "GTX 1660 (6 GB)", prices: [{ priority: "low", price: "0.01" }] },
		{ id: "b", name: "RTX 3060 (12 GB)", prices: [{ priority: "low", price: "0.06" }, { priority: "high", price: "0.1" }] },
		{ id: "c", name: "RTX 3070 (8 GB)", prices: [{ priority: "low", price: "0.05" }] },
		{ id: "d", name: "Mystery card", prices: [{ priority: "low", price: "0.001" }] },
	]);
	assert.deepEqual(pick, { id: "c", name: "RTX 3070 (8 GB)", usdPerHour: 0.05 });
});

/** `unread`: tables that answer a read with an error. */
function fakeDb(tables: Record<string, Record<string, unknown>[]>, unread: string[] = []) {
	const get = (row: Record<string, unknown>, col: string): unknown => {
		const path = col.split(/->>?/);
		// A row from before named keys is the scope's default connection.
		if (path.length === 1) return col === "key_id" ? (row[col] ?? "") : row[col];
		return path.reduce<unknown>((v, k) => (v as Record<string, unknown> | null)?.[k], row) ?? null;
	};
	const from = (name: string) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let patch: Record<string, unknown> | null = null;
		let insert: Record<string, unknown> | null = null;
		let del = false;
		const sorts: Array<{ by: string; up: boolean }> = [];
		let most = 1000;
		const rows = () => {
			const found = (tables[name] ??= []).filter((r) => filters.every((f) => f(r)));
			const order = (a: Record<string, unknown>, b: Record<string, unknown>) =>
				sorts.reduce((so, s) => so || String(get(a, s.by)).localeCompare(String(get(b, s.by))) * (s.up ? 1 : -1), 0);
			return found.sort(order).slice(0, most);
		};
		let answers = false;
		const q = {
			select: () => ((answers = true), q),
			gte: (c: string, v: string) => (filters.push((r) => String(get(r, c) ?? "") >= v), q),
			eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), q),
			neq: (c: string, v: unknown) => (filters.push((r) => get(r, c) !== v), q),
			in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(get(r, c))), q),
			is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), q),
			not: (c: string, op: string, v: unknown) =>
				(filters.push(op === "in" ? (r) => !String(v).replace(/^\(|\)$/g, "").split(",").includes(String(get(r, c))) : (r) => get(r, c) != null), q),
			like: (c: string, pattern: string) => (filters.push((r) => isLike(get(r, c), pattern)), q),
			order: (by: string, o?: { ascending?: boolean }) => (sorts.push({ by, up: o?.ascending !== false }), q),
			limit: (n: number) => ((most = Math.min(n, 1000)), q),
			update: (p: Record<string, unknown>) => ((patch = p), q),
			insert: (p: Record<string, unknown>) => ((insert = p), q),
			delete: () => ((del = true), q),
			maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
			then: (ok: (v: { data: unknown; error: { message: string } | null }) => unknown, no?: (e: unknown) => unknown) => {
				try {
					if (!insert && !patch && !del && unread.includes(name)) return Promise.resolve(ok({ data: null, error: { message: `${name} did not answer` } }));
					if (insert) tables[name].push({ ...insert });
					else if (del) {
						const gone = new Set(rows());
						tables[name] = (tables[name] ?? []).filter((r) => !gone.has(r));
					} else if (patch) {
						const changed = rows();
						for (const r of changed) Object.assign(r, patch);
						return Promise.resolve(ok({ data: answers ? changed : null, error: null }));
					}
					return Promise.resolve(ok({ data: insert ? null : rows(), error: null }));
				} catch (e) {
					return no ? Promise.resolve(no(e)) : Promise.reject(e);
				}
			},
		};
		return q;
	};
	return { from } as never;
}

async function sealedBackend(provider: "clore" | "salad", details: Record<string, string>, company = "co1") {
	const { seal } = await import("../lib/credentials/seal");
	const { keyMark } = await import("../integrations/highlevel-workflows/pool");
	return {
		company_id: company,
		location_id: null,
		provider,
		secret_sealed: seal("ghl-workflow-backends", `company:${company}:${provider}`, `${provider}-key`),
		// The key is the one its machines were rented with.
		details: { keyMark: keyMark(`${provider}-key`), ...details },
	};
}

const upMachine = (id: string, extra: Record<string, unknown> = {}) => ({
	instance_id: id,
	status: "ready",
	enabled: true,
	contexts: 0,
	last_seen_at: new Date(NOW - 5_000).toISOString(),
	rented_at: new Date(NOW - 3_600_000).toISOString(),
	price_usd_per_hour: 0.2,
	provider_order_id: "77",
	...extra,
});

/** A step's job for a pool: it waits, or runs on the machine `on`. `of`: whose account it runs as. */
const stepJob = (id: string, pool: string, over: { on?: string; waitedMs?: number; of?: string } = {}): Record<string, unknown> => ({
	id,
	user_id: over.of ?? BOB,
	status: over.on ? "running" : "pending",
	instance_id: over.on ?? null,
	created_at: new Date(NOW - (over.waitedMs ?? 60_000)).toISOString(),
	args: workflowMachineArgs(pool, over.of ?? BOB, NOW),
});

/** What is written to the log as a warning while `run` runs. */
async function warnings(run: () => Promise<unknown>): Promise<string[]> {
	const said: string[] = [];
	const warn = console.warn;
	console.warn = (...args: unknown[]) => void said.push(args.join(" "));
	try {
		await run();
	} finally {
		console.warn = warn;
	}
	return said;
}

test("Clore upkeep: rents up to keep ready with their key, cancels extras when quiet", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const rented: string[] = [];
	const cancelled: string[] = [];
	const deps = {
		rentClore: async (_db: unknown, o: { pool: string; apiKey: string }) => {
			rented.push(`${o.pool}:${o.apiKey}`);
			return { instanceId: `${o.pool}-new` };
		},
		cancelClore: async (_db: unknown, m: { instance_id: string }, key: string) => {
			cancelled.push(`${m.instance_id}:${key}`);
		},
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" })],
		worker_instances: [],
		mcp_jobs: [],
	};
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(rented, [`${POOL}:clore-key`], "one kept ready, rented with their key");

	rented.length = 0;
	tables.worker_instances = [upMachine(`${POOL}-a`), upMachine(`${POOL}-b`, { rented_at: new Date(NOW - 600_000).toISOString() })];
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(rented, []);
	assert.deepEqual(cancelled, [`${POOL}-b:clore-key`], "the newest idle extra goes");
});

test("Clore upkeep: past the monthly cap waiting jobs fail saying why and every machine is cancelled, one that runs a job once it has ended", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const cancelled: string[] = [];
	const deps = {
		rentClore: async () => assert.fail("no rentals over the cap"),
		cancelClore: async (_db: unknown, m: { instance_id: string }) => {
			cancelled.push(m.instance_id);
		},
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2", cap: "10" })],
		// 0.2 $/h since Dec 1: about $50 this month.
		worker_instances: [upMachine(`${POOL}-a`, { rented_at: "2026-12-01T00:00:00Z", contexts: 1 }), upMachine(`${POOL}-b`)],
		mcp_jobs: [stepJob("waits", POOL), stepJob("runs", POOL, { on: `${POOL}-b` })],
	};
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(cancelled, [`${POOL}-a`], "a page open on it is no job; the other one is in the middle of a step");
	const note = (tables.ghl_workflow_backends[0].details as Record<string, string>).note;
	assert.match(note, /reached the \$10 cap/);
	assert.equal(tables.mcp_jobs[0].status, "error", "at once: the machine that is still there would take it");
	assert.match(String(tables.mcp_jobs[0].error), /reached this month's \$10 cap/);
	assert.equal(tables.mcp_jobs[1].status, "running");
	// Cancelled (the fake cancel leaves the row as it was): its hours still count toward the month.
	Object.assign(tables.worker_instances[0], { status: "terminated", enabled: false, updated_at: new Date(NOW).toISOString() });
	tables.mcp_jobs[1].status = "done";
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(cancelled, [`${POOL}-a`, `${POOL}-b`], "its job has ended");
});

test("Clore upkeep: a machine is busy while it runs a job, not while a page is open on it", async () => {
	const { QUIET_GRACE_MS, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const [a, b] = [`${POOL}-a`, `${POOL}-b`];
	/** What one pass does with two machines up, a page open on each, the second rented last. */
	const pass = async (jobs: Record<string, unknown>[], machine: Record<string, unknown> = {}, max = "3", details: Record<string, string> = {}) => {
		const did: string[] = [];
		const tables: Record<string, Record<string, unknown>[]> = {
			ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max, ...details })],
			worker_instances: [upMachine(a, { contexts: 1, ...machine }), upMachine(b, { contexts: 1, rented_at: new Date(NOW - 600_000).toISOString() })],
			mcp_jobs: jobs,
		};
		await runWorkflowPools(fakeDb(tables), NOW, {
			rentClore: async (_db: unknown, o: { pool: string }) => (did.push("rented"), { instanceId: `${o.pool}-new` }),
			cancelClore: async (_db: unknown, m: { instance_id: string }) => void did.push(`cancelled ${m.instance_id}`),
		} as never);
		return did;
	};
	assert.deepEqual(await pass([]), [`cancelled ${b}`], "nothing runs: the extra goes, its open page keeps it for nobody");
	const waited = stepJob("waits", POOL, { waitedMs: 11 * 60_000 });
	assert.deepEqual(await pass([waited, stepJob("runs", POOL, { on: a, of: "ann" })]), [], "the idle one takes the waiting step");
	const both = [stepJob("r1", POOL, { on: a, of: "ann" }), stepJob("r2", POOL, { on: b, of: "eve" })];
	assert.deepEqual(await pass([waited, ...both]), ["rented"], "both run one: one more");
	const annsNext = stepJob("next", POOL, { of: "ann", waitedMs: 20 * 60_000 });
	assert.deepEqual(await pass([annsNext, ...both]), [], "all of one account's editor work runs on one machine, so one more would stand idle");
	assert.deepEqual(await pass([annsNext, waited, ...both]), ["rented"], "one more for the step of somebody else that waits behind it");
	// One upkeep has found silent for a quarter of an hour, long after it was rented: given up, but not with a step on it.
	const silent = { rented_at: new Date(NOW - 5 * 3_600_000).toISOString(), last_seen_at: new Date(NOW - 1_200_000).toISOString() };
	const found = { silent: JSON.stringify({ [a]: NOW - QUIET_GRACE_MS }) };
	assert.deepEqual(await pass([], silent, "3", found), [`cancelled ${a}`]);
	assert.deepEqual(await pass([stepJob("runs", POOL, { on: a })], silent, "3", found), []);
	// More steps wait than one read answers: the ones that run are read all the same.
	const many = Array.from({ length: 1000 }, (_, i) => stepJob(`w${i}`, POOL));
	assert.deepEqual(await pass([...many, stepJob("runs", POOL, { on: b })], {}, "1"), [`cancelled ${a}`], "one too many: the idle one, not the newest");
});

test("Clore upkeep: after this site was away its silent machines are kept, and one is given up only when it stays silent", async () => {
	const { QUIET_GRACE_MS, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const [a, never] = [`${POOL}-a`, `${POOL}-never`];
	const did: string[] = [];
	const deps = {
		rentClore: async (_db: unknown, o: { pool: string }) => (did.push("rented"), { instanceId: `${o.pool}-new` }),
		cancelClore: async (_db: unknown, m: { instance_id: string }) => void did.push(`cancelled ${m.instance_id}`),
	} as never;
	// The site was away for two hours: the machine reported until then.
	const machine: Record<string, unknown> = upMachine(a, { rented_at: new Date(NOW - 48 * 3_600_000).toISOString(), last_seen_at: new Date(NOW - 2 * 3_600_000).toISOString() });
	const tables: Record<string, Record<string, unknown>[]> = { ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" })], worker_instances: [machine], mcp_jobs: [] };
	const passes = async (at: number) => (did.splice(0), await runWorkflowPools(fakeDb(tables), at, deps), [...did]);
	assert.deepEqual(await passes(NOW), [], "neither cancelled nor replaced");
	assert.deepEqual(await passes(NOW + QUIET_GRACE_MS - 1_000), []);
	machine.last_seen_at = new Date(NOW + QUIET_GRACE_MS).toISOString();
	assert.deepEqual(await passes(NOW + QUIET_GRACE_MS + 1_000), [], "it is back");
	// Silent again: its time starts over.
	const again = NOW + 10 * 3_600_000;
	assert.deepEqual(await passes(again), []);
	assert.deepEqual(await passes(again + QUIET_GRACE_MS - 1_000), []);
	assert.deepEqual(await passes(again + QUIET_GRACE_MS), [`cancelled ${a}`, "rented"], "gone: another is rented in its place");
	// One that never reported gets the hours a new machine may need, and no more.
	tables.worker_instances = [upMachine(never, { status: "provisioning", rented_at: new Date(NOW - 4 * 3_600_000).toISOString(), last_seen_at: "1970-01-01T00:00:00Z" })];
	assert.deepEqual(await passes(NOW), [`cancelled ${never}`, "rented"]);
});

test("a pool rents at Clore's real prices a day with no setting for it, and refuses more than its limit", async () => {
	const { rentPoolClore } = await import("../integrations/highlevel-workflows/pool");
	const env = { CLORE_IMAGE: process.env.CLORE_IMAGE, FLEET_MAX_OFFER_USD_PER_HOUR: process.env.FLEET_MAX_OFFER_USD_PER_HOUR, HF_MIRROR_BASE: process.env.HF_MIRROR_BASE };
	process.env.CLORE_IMAGE = "ghcr.io/acme/box:latest";
	delete process.env.HF_MIRROR_BASE;
	try {
		const rent = async (usdPerDay: number, family: "editor" | "media", setting?: string) => {
			if (setting === undefined) delete process.env.FLEET_MAX_OFFER_USD_PER_HOUR;
			else process.env.FLEET_MAX_OFFER_USD_PER_HOUR = setting;
			const offer = {
				id: 9,
				specs: { gpu: "1x NVIDIA GeForce RTX 3090", gpuram: 24, ram: 64, cpu: "16 core", disk: "NVMe disk 247.3GB", net: { down: 200, up: 50, cc: "US" } },
				reliability: 0.95,
				mrl: 168,
				cuda_version: "12.4",
				price: { usd: { on_demand_usd: usdPerDay } },
			};
			const client = { marketplace: async () => [offer], wallets: async () => [], createOrder: async () => ({ id: 77 }) } as never;
			return "instanceId" in (await rentPoolClore(fakeDb({ worker_instances: [] }), { pool: POOL, apiKey: "k", now: NOW, client, family }));
		};
		assert.deepEqual([await rent(1.65, "editor"), await rent(2.83, "editor"), await rent(3.6, "editor")], [true, true, false]);
		assert.deepEqual([await rent(3.6, "media"), await rent(6.5, "media")], [true, false]);
		assert.equal(await rent(2.83, "editor", "0.1"), true, "the site's setting does not lower it");
		assert.equal(await rent(6.5, "media", "8"), true, "and can raise it");
	} finally {
		for (const [name, v] of Object.entries(env)) {
			if (v === undefined) delete process.env[name];
			else process.env[name] = v;
		}
	}
});

test("on a site that names no images of its own a pool's machines run the ones the project publishes, and the site's own fleet still rents nothing", async () => {
	const { prepareSaladGroup, readPoolSettings, rentPoolClore } = await import("../integrations/highlevel-workflows/pool");
	const { parseFleetEnv } = await import("../lib/fleet/env");
	const { rentCloreMachine } = await import("../lib/fleet/rent");
	const env = { CLORE_IMAGE: process.env.CLORE_IMAGE, HF_MIRROR_BASE: process.env.HF_MIRROR_BASE, FLEET_MAX_OFFER_USD_PER_HOUR: process.env.FLEET_MAX_OFFER_USD_PER_HOUR };
	for (const name of Object.keys(env)) delete process.env[name];
	// A copy of the model files of its own names the site's images, not the project's: it is not asked for one.
	process.env.HF_MIRROR_BASE = "https://files.example.com/models";
	const realFetch = globalThis.fetch;
	const asked: string[] = [];
	globalThis.fetch = (async (url: unknown) => (asked.push(String(url)), Response.json({ tag: "browser-editor-sha-1234567" }))) as never;
	try {
		const offer = {
			id: 9,
			specs: { gpu: "1x NVIDIA GeForce RTX 3090", gpuram: 24, ram: 64, cpu: "16 core", disk: "NVMe disk 247.3GB", net: { down: 200, up: 50, cc: "US" } },
			reliability: 0.95,
			mrl: 168,
			cuda_version: "12.4",
			price: { usd: { on_demand_usd: 1.65 } },
		};
		const images: string[] = [];
		const client = { marketplace: async () => [offer], wallets: async () => [], createOrder: async (o: { image: string }) => (images.push(o.image), { id: 77 }) } as never;
		for (const family of ["editor", "media"] as const) assert.ok("instanceId" in (await rentPoolClore(fakeDb({ worker_instances: [] }), { pool: POOL, apiKey: "k", now: NOW, client, family })));
		const salad = (async (_url: string, init?: RequestInit) => {
			if (init?.method === "POST") images.push(JSON.parse(String(init.body)).container.image);
			return Response.json({ items: [{ id: "g1", name: "RTX 3060 (12 GB)", prices: [{ priority: "low", price: "0.04" }] }] });
		}) as unknown as typeof fetch;
		assert.ok("details" in (await prepareSaladGroup({ apiKey: "k", organization: "acme", settings: readPoolSettings({}), scope: { scope: "company", id: "co1" } }, salad)));
		const [editor, media] = ["ghcr.io/action-editor/action-editor-browser-editor:browser-editor", "ghcr.io/action-editor/action-editor-ai-image-video:ai-image-video"];
		assert.deepEqual([images, asked], [[editor, media, editor], []]);

		// A Clore key of the site's own rents nothing it did not rent before.
		const own = { marketplace: () => assert.fail("asked Clore"), createOrder: () => assert.fail("ordered a machine") } as never;
		const cfg = { ...parseFleetEnv(), workerAppBaseUrl: "https://video.example.com" };
		assert.deepEqual(await rentCloreMachine({ cfg, chosen: { offer, vramGb: 24 } as never, now: NOW, ignoreDryRun: true, family: "browser-editor", clore: own, supabase: fakeDb({ worker_instances: [] }) }), {
			error: "no Clore client or CLORE_IMAGE",
		});
	} finally {
		globalThis.fetch = realFetch;
		for (const [name, v] of Object.entries(env)) {
			if (v === undefined) delete process.env[name];
			else process.env[name] = v;
		}
	}
});

test("a site whose machines could not reach it or sign in rents none, and says what is missing", async () => {
	const { prepareSaladGroup, readPoolSettings, rentPoolClore } = await import("../integrations/highlevel-workflows/pool");
	const env = { ...process.env };
	process.env.CLORE_IMAGE = "ghcr.io/acme/box:latest";
	try {
		for (const [name, value, why] of [
			["WORKER_APP_BASE_URL", "http://plain.example.com", /Set PUBLIC_APP_URL to this site's public address/],
			["WORKER_TOKEN_SECRET", "", /Set WORKER_TOKEN_SECRET on this site/],
		] as const) {
			const before = process.env[name];
			process.env[name] = value;
			const tables: Record<string, Record<string, unknown>[]> = { worker_instances: [] };
			const client = { marketplace: () => assert.fail("asked Clore"), createOrder: () => assert.fail("ordered a machine") } as never;
			const clore = await rentPoolClore(fakeDb(tables), { pool: POOL, apiKey: "k", now: NOW, client });
			assert.match("error" in clore ? clore.error : "", why);
			assert.deepEqual(tables.worker_instances, [], "no machine is counted as on its way");

			// Their group on SaladCloud stays as it is.
			const asked: string[] = [];
			const salad = (async (url: string, init?: RequestInit) => {
				asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname.split("/").at(-1)}`);
				return Response.json({ items: [{ id: "g1", name: "RTX 3060 (12 GB)", prices: [{ priority: "low", price: "0.04" }] }] });
			}) as unknown as typeof fetch;
			const group = await prepareSaladGroup({ apiKey: "k", organization: "acme", settings: readPoolSettings({}), scope: { scope: "company", id: "co1" } }, salad);
			assert.match("error" in group ? group.error : "", why);
			assert.ok(asked.length > 0 && asked.every((what) => what.startsWith("GET ")), asked.join(", "));
			process.env[name] = before;
		}
	} finally {
		for (const name of ["CLORE_IMAGE", "WORKER_APP_BASE_URL", "WORKER_TOKEN_SECRET"]) {
			if (env[name] === undefined) delete process.env[name];
			else process.env[name] = env[name];
		}
	}
});

test("an error in one scope's pool is logged with the scope, and the other pools are kept up", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const rented: string[] = [];
	const deps = {
		rentClore: async (_db: unknown, o: { pool: string }) => {
			if (o.pool === POOL) throw new Error("the market answered nonsense");
			rented.push(o.pool);
			return { instanceId: `${o.pool}-new` };
		},
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1" }), await sealedBackend("clore", { keep: "1" }, "co2")],
		worker_instances: [],
		mcp_jobs: [],
	};
	const said = await warnings(() => runWorkflowPools(fakeDb(tables), NOW, deps));
	assert.deepEqual(rented, [workflowPoolId("clore", "editor", "company", "co2")]);
	assert.equal(said.length, 1);
	assert.match(said[0], /clore pool of company co1 .*the market answered nonsense/);
});

test("one connection's pools are looked after by themselves, whichever of them a job waits for", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const co2 = workflowPoolId("clore", "editor", "company", "co2");
	const gone = workflowPoolId("clore", "editor", "company", "co3");
	for (const [only, rents, left] of [
		[co2, [co2], "pending"],
		[workflowPoolId("clore", "media", "company", "co2"), [co2], "pending"],
		[gone, [], "pending"],
		[undefined, [POOL, co2], "error"],
	] as const) {
		const rented: string[] = [];
		const deps = { rentClore: async (_db: unknown, o: { pool: string }) => (rented.push(o.pool), { instanceId: `${o.pool}-new` }) } as never;
		const tables: Record<string, Record<string, unknown>[]> = {
			ghl_workflow_backends: [await sealedBackend("clore", { keep: "1" }), await sealedBackend("clore", { keep: "1" }, "co2")],
			worker_instances: [],
			mcp_jobs: [stepJob("left", gone, { waitedMs: 4 * 3_600_000 })],
		};
		await runWorkflowPools(fakeDb(tables), NOW, deps, only);
		// A step whose connection is gone is ended by the pass that looks at all of them.
		assert.deepEqual([rented.sort(), tables.mcp_jobs[0].status], [[...rents].sort(), left], String(only));
	}
});

test("Clore upkeep: when the jobs or the machines could not be read, nothing is rented or cancelled", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const deps = { rentClore: async () => assert.fail("rented"), cancelClore: async () => assert.fail("cancelled") } as never;
	for (const [unread, why] of [
		["mcp_jobs", /clore pool of company co1 not kept up: jobs not read: mcp_jobs did not answer/],
		["worker_instances", /clore pool of company co1 not kept up: machines not read: worker_instances did not answer/],
	] as const) {
		const tables: Record<string, Record<string, unknown>[]> = {
			// Past its cap: a machine whose job is not known would be cancelled.
			ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2", cap: "10" })],
			worker_instances: [upMachine(`${POOL}-a`, { rented_at: "2026-12-01T00:00:00Z" })],
			mcp_jobs: [stepJob("runs", POOL, { on: `${POOL}-a` })],
		};
		const said = await warnings(() => runWorkflowPools(fakeDb(tables, [unread]), NOW, deps));
		assert.equal(said.filter((s) => why.test(s)).length, 1, said.join("\n"));
	}
});

test("a Clore machine's price is kept by the hour, since Clore lists dollars a day", async () => {
	const { rentPoolClore, monthSpendUsd } = await import("../integrations/highlevel-workflows/pool");
	const env = { CLORE_IMAGE: process.env.CLORE_IMAGE, FLEET_MAX_OFFER_USD_PER_HOUR: process.env.FLEET_MAX_OFFER_USD_PER_HOUR, HF_MIRROR_BASE: process.env.HF_MIRROR_BASE };
	Object.assign(process.env, { CLORE_IMAGE: "ghcr.io/acme/box:latest", FLEET_MAX_OFFER_USD_PER_HOUR: "3" });
	// With no mirror the image's tag is taken as it is, and no registry is asked.
	delete process.env.HF_MIRROR_BASE;
	try {
		const offer = {
			id: 9,
			specs: { gpu: "1x NVIDIA GeForce RTX 3090", gpuram: 24, ram: 64, cpu: "16 core", disk: "NVMe disk 247.3GB", net: { down: 200, up: 50, cc: "US" } },
			reliability: 0.95,
			mrl: 168,
			cuda_version: "12.4",
			price: { usd: { on_demand_usd: 2.4 } },
		};
		const client = { marketplace: async () => [offer], wallets: async () => [], createOrder: async () => ({ id: 77 }) } as never;
		const tables: Record<string, Record<string, unknown>[]> = { worker_instances: [] };
		const rented = await rentPoolClore(fakeDb(tables), { pool: POOL, apiKey: "k", now: NOW, client });
		assert.ok("instanceId" in rented, JSON.stringify(rented));
		const [machine] = tables.worker_instances;
		assert.ok(Math.abs(Number(machine.price_usd_per_hour) - 0.1) < 1e-9, String(machine.price_usd_per_hour));
		assert.ok(Math.abs(Number(machine.price_native_per_day) - 2.4) < 1e-9, "the price a day is kept too: paid_runs.sql corrects the rows without one");
		assert.equal(monthSpendUsd([machine as never], NOW + 24 * 3_600_000), 2.4, "a day of it is the price listed");
	} finally {
		for (const [k, v] of Object.entries(env)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("SaladCloud upkeep: the group's replicas follow the pool's size", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const calls: string[] = [];
	const salad = ((key: string, org: string, project: string) => ({
		setReplicas: async (group: string, n: number) => void calls.push(`replicas ${key} ${org}/${project}/${group} ${n}`),
		start: async (group: string) => void calls.push(`start ${group}`),
		stop: async (group: string) => void calls.push(`stop ${group}`),
	})) as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("salad", { organization: "acme", group: "ae-workflows-c-x", keep: "2", max: "3", replicas: "0" })],
		worker_instances: [],
		mcp_jobs: [],
	};
	await runWorkflowPools(fakeDb(tables), NOW, { salad });
	assert.deepEqual(calls, ["replicas salad-key acme/default/ae-workflows-c-x 2", "start ae-workflows-c-x"]);
	calls.length = 0;
	await runWorkflowPools(fakeDb(tables), NOW, { salad });
	assert.deepEqual(calls, [], "already at size");

	// At the cap: SaladCloud chooses which machine goes, so none does while one of them runs a job.
	const salad1 = `${workflowPoolId("salad", "editor", "company", "co1")}-r1`;
	Object.assign(tables.ghl_workflow_backends[0].details as object, { cap: "10" });
	tables.worker_instances = [upMachine(salad1, { rented_at: "2026-12-01T00:00:00Z" })];
	tables.mcp_jobs = [stepJob("runs", workflowPoolId("salad", "editor", "company", "co1"), { on: salad1 }), stepJob("waits", workflowPoolId("salad", "editor", "company", "co1"))];
	await runWorkflowPools(fakeDb(tables), NOW, { salad });
	assert.deepEqual(calls, []);
	assert.deepEqual(tables.mcp_jobs.map((j) => j.status), ["running", "error"], "and it is given no other one");
	tables.mcp_jobs[0].status = "done";
	// One that SaladCloud moved away an hour ago: its row is still there.
	tables.worker_instances.push(upMachine(`${salad1}-moved`, { last_seen_at: new Date(NOW - 3_600_000).toISOString(), rented_at: new Date(NOW - 7_200_000).toISOString() }));
	await runWorkflowPools(fakeDb(tables), NOW, { salad });
	assert.deepEqual(calls, ["replicas salad-key acme/default/ae-workflows-c-x 0", "stop ae-workflows-c-x"]);
	// The computers it ran on are somebody else's again, as of when they last ran for it.
	assert.deepEqual(
		tables.worker_instances.map((m) => [m.status, m.enabled, m.updated_at]),
		[["terminated", false, new Date(NOW).toISOString()], ["terminated", false, new Date(NOW - 3_600_000).toISOString()]],
	);
});

test("SaladCloud upkeep: a group that could not be stopped keeps its machines", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const salad = (() => ({
		setReplicas: async () => {
			throw new Error("SaladCloud: HTTP 502");
		},
		stop: async () => assert.fail("not reached"),
	})) as never;
	const pool = workflowPoolId("salad", "editor", "company", "co1");
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("salad", { organization: "acme", group: "g", keep: "0", max: "1", replicas: "1" })],
		worker_instances: [upMachine(`${pool}-r1`)],
		mcp_jobs: [],
	};
	await runWorkflowPools(fakeDb(tables), NOW, { salad });
	assert.deepEqual([tables.worker_instances[0].status, tables.worker_instances[0].enabled], ["ready", true]);
	assert.equal((tables.ghl_workflow_backends[0].details as Record<string, string>).replicas, "1");
});

test("a SaladCloud replica links with its scope's code as its own machine of the pool, with no owner", async () => {
	const { linkPoolReplica, newPoolLinkCode } = await import("../integrations/highlevel-workflows/pool");
	const link = newPoolLinkCode();
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("salad", { organization: "acme", linkHash: link.hash, gpuUsdPerHour: "0.05", replicas: "1" })],
		worker_instances: [],
	};
	const db = fakeDb(tables);
	const details = tables.ghl_workflow_backends[0].details as Record<string, string>;
	assert.equal(await linkPoolReplica(db, "aewf_wrong-code-wrong-code-wrong", "3f2a1b9c-0000-4000-8000-000000000001", NOW), null);
	assert.equal(await linkPoolReplica(db, link.code, "", NOW), null, "a replica says which machine it is");
	const linked = await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW);
	assert.ok(linked);
	assert.equal(linked.instanceId, "wf-salad-c-co1-editor-3f2a1b9c00004000");
	const row = tables.worker_instances[0];
	assert.deepEqual([row.provider, row.dedicated_user_id, row.price_usd_per_hour], ["salad", null, 0.05]);
	const secret = process.env.WORKER_TOKEN_SECRET;
	delete process.env.WORKER_TOKEN_SECRET;
	const again = await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW).finally(() => {
		process.env.WORKER_TOKEN_SECRET = secret;
	});
	assert.equal(again?.controlToken, linked.controlToken, "a restart keeps its token, also on a site without WORKER_TOKEN_SECRET");
	assert.equal(tables.worker_instances.length, 1);

	// A computer that the group ran on once kept the code. It links nothing while the group is to run on none, or is being closed.
	for (const now of [{ replicas: "0" }, { replicas: "1", status: "needs_reconnect" }, { replicas: "1", closing: "1" }] as Array<Record<string, string>>) {
		tables.worker_instances = [{ ...row, status: "terminated", enabled: false }];
		const { status = "active", ...changed } = now;
		Object.assign(details, changed);
		tables.ghl_workflow_backends[0].status = status;
		assert.equal(await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW), null, JSON.stringify(now));
		assert.equal(await linkPoolReplica(db, link.code, "aaaabbbb-0000-4000-8000-000000000002", NOW), null, JSON.stringify(now));
		assert.deepEqual(tables.worker_instances.map((m) => [m.status, m.enabled]), [["terminated", false]]);
	}
	// Used again, it is the same machine as before.
	delete details.closing;
	tables.ghl_workflow_backends[0].status = "active";
	const back = await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW);
	assert.equal(back?.instanceId, linked.instanceId);
	assert.deepEqual(tables.worker_instances.map((m) => [m.status, m.enabled]), [["provisioning", true]]);
});

test("the replica's start links, then starts the box with the answer in its environment", async () => {
	const { SALAD_LINK_JS } = await import("../integrations/highlevel-workflows/pool");
	let seen: { auth?: string; body?: string } = {};
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			seen = { auth: req.headers.authorization, body };
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ instanceId: "wf-salad-c-co1-editor-abc", controlToken: "tok'en", appBaseUrl: "https://www.actioneditor.com" }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as { port: number }).port;
	const dir = mkdtempSync(join(tmpdir(), "ae-link-"));
	const script = join(dir, "start.sh");
	// The group's command, with the box's start swapped for printing what it would see.
	writeFileSync(script, 'node -e "$AE_LINK_JS" && . /tmp/ae-link.env && printf "%s|%s|%s|%s" "$SALAD_MACHINE_ID" "$WORKER_INSTANCE_ID" "$SALAD_CONTROL_TOKEN" "$WORKER_APP_BASE_URL"');
	const out = await new Promise<string>((resolve, reject) => {
		const { execFile } = require("node:child_process") as typeof import("node:child_process");
		execFile(
			"sh",
			[script],
			{ env: { ...process.env, AE_LINK_JS: SALAD_LINK_JS, AE_APP_URL: `http://127.0.0.1:${port}/`, AE_LINK_CODE: "aewf_code", SALAD_MACHINE_ID: "machine-1" } },
			(err, stdout) => (err ? reject(err) : resolve(stdout)),
		);
	});
	server.close();
	assert.equal(out, "wf-salad-c-co1-editor-abc|wf-salad-c-co1-editor-abc|tok'en|https://www.actioneditor.com");
	assert.equal(seen.auth, "Bearer aewf_code");
	assert.deepEqual(JSON.parse(seen.body ?? "{}"), { host: "salad", replica: "machine-1" });
	void execFileSync;
});

test("the action handler stamps a render for the scope's Clore pool, and AI media for its media pool", async () => {
	const { RUNNABLE, pickBackends } = await import("../integrations/highlevel-workflows/backends");
	assert.ok(RUNNABLE.has("clore:render") && RUNNABLE.has("salad:voice"));
	assert.ok(RUNNABLE.has("clore:media") && RUNNABLE.has("salad:media"));
	const picked = pickBackends(["render"], [{ scope: "company", provider: "clore", status: "ok" }]);
	assert.deepEqual(picked, { picks: [{ kind: "render", provider: "clore", scope: "company" }] });
	const media = pickBackends(["media"], [{ scope: "company", provider: "salad", status: "ok" }]);
	assert.deepEqual(media, { picks: [{ kind: "media", provider: "salad", scope: "company" }] });

	const { performAction } = await import("../integrations/highlevel-workflows/actions");
	const seen: Array<{ tool: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool: string; args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { status: "running", jobId: "j1" } };
	}) as never;
	await performAction("render_template", { templateId: "t1" }, BOB, {
		supabase: fakeDb({}),
		invoke,
		workflowMachines: { render: POOL },
	});
	assert.equal(seen[0].tool, "template_render_video");
	assert.equal(workflowMachineOf(seen[0].args, BOB), POOL);
	assert.equal(seen[0].args?.__instanceId, undefined);
});

const MEDIA = workflowPoolId("clore", "media", "company", "co1");

test("the media pool: its own sizes, ComfyUI settings, and nothing rented until our image is public", async () => {
	const { familySettings, readPoolSettings, workflowBoxEnv, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	assert.equal(MEDIA, "wf-clore-c-co1-media");
	assert.ok(isWorkflowPoolId(MEDIA));
	assert.ok(!machineInWorkflowTarget(`${POOL}-ab12`, MEDIA), "an editor box never takes AI media");
	const s = readPoolSettings({ keep: "2", max: "3", mediaKeep: "1", mediaMax: "2" });
	assert.deepEqual([familySettings(s, "media").keep, familySettings(s, "media").max], [1, 2]);

	const editor = workflowBoxEnv({ appBaseUrl: "https://a" });
	assert.equal(editor.FLEET_ENABLE_COMFY, "0");
	assert.equal(editor.HF_MIRROR_BASE, "https://huggingface.co");
	const media = workflowBoxEnv({ appBaseUrl: "https://a", family: "media" });
	assert.deepEqual([media.WORKER_IMAGE_FAMILY, media.FLEET_ENABLE_COMFY, media.INSTALL_COMFY_ON_BOOT], ["ai-image-video", "1", "1"]);
	// A ComfyUI box downloads its weights from Hugging Face, never from this site's mirror.
	assert.equal(media.HF_MIRROR_BASE, "https://huggingface.co");
	const poolSrc = readFileSync(new URL("../integrations/highlevel-workflows/pool.ts", import.meta.url), "utf8");
	assert.doesNotMatch(poolSrc, /workflowBoxEnv\(\{[^}]*hfMirrorBase/, "our mirror's address is never handed to their machines");
	assert.equal(media.LIVESTREAM_ENABLED, "0");
	assert.equal(media.WORKER_BACKGROUND_DRAIN, "0");

	// A media step waits; the image is not public: nothing rented, the step fails saying so.
	const rented: string[] = [];
	const args = workflowMachineArgs(MEDIA, BOB, NOW);
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "0", max: "1", mediaKeep: "0", mediaMax: "1" })],
		worker_instances: [],
		mcp_jobs: [{ id: "m1", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args }],
	};
	const deps = (ready: boolean) =>
		({
			mediaReady: async () => ready,
			rentClore: async (_db: unknown, o: { pool: string; family?: string }) => {
				rented.push(`${o.pool}:${o.family}`);
				return { instanceId: `${o.pool}-new` };
			},
			cancelClore: async () => undefined,
		}) as never;
	await runWorkflowPools(fakeDb(tables), NOW, deps(false));
	assert.deepEqual(rented, []);
	assert.equal(tables.mcp_jobs[0].status, "error");
	assert.match(String(tables.mcp_jobs[0].error), /AI images and video on your Clore machines are not available yet/);
	assert.match(String((tables.ghl_workflow_backends[0].details as Record<string, string>).mediaNote), /media image/);

	// Public: one ComfyUI machine is rented for the waiting step (keep 0 still serves work).
	tables.mcp_jobs = [{ id: "m2", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args }];
	await runWorkflowPools(fakeDb(tables), NOW, deps(true));
	assert.deepEqual(rented, [`${MEDIA}:media`]);
	assert.equal(tables.mcp_jobs[0].status, "pending");
	assert.equal((tables.ghl_workflow_backends[0].details as Record<string, string>).mediaNote, undefined);
});

test("SaladCloud's media group is made when first wanted, with its own link code, then sized", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const calls: string[] = [];
	const salad = ((_key: string, _org: string, _project: string) => ({
		setReplicas: async (group: string, n: number) => void calls.push(`replicas ${group} ${n}`),
		start: async (group: string) => void calls.push(`start ${group}`),
		stop: async (group: string) => void calls.push(`stop ${group}`),
	})) as never;
	const prepareSalad = (async (o: { family?: string; settings: { mediaKeep: number } }) => {
		calls.push(`prepare ${o.family} keep ${o.settings.mediaKeep}`);
		return { details: { mediaGroup: "g-media", mediaGpu: "RTX 4090 (24 GB)", mediaGpuUsdPerHour: "0.3", mediaReplicas: "0", mediaLinkHash: "h" } };
	}) as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [
			await sealedBackend("salad", { organization: "acme", group: "g-editor", keep: "1", max: "2", replicas: "1", mediaKeep: "1", mediaMax: "2" }),
		],
		worker_instances: [],
		mcp_jobs: [],
	};
	await runWorkflowPools(fakeDb(tables), NOW, { salad, prepareSalad, mediaReady: async () => true });
	assert.deepEqual(calls, ["prepare media keep 0", "replicas g-media 1", "start g-media"]);
	const d = tables.ghl_workflow_backends[0].details as Record<string, string>;
	assert.deepEqual([d.mediaGroup, d.mediaReplicas, d.replicas], ["g-media", "1", "1"]);
});

test("a SaladCloud replica with the media group's code joins the media pool as a ComfyUI machine", async () => {
	const { linkPoolReplica, newPoolLinkCode } = await import("../integrations/highlevel-workflows/pool");
	const editor = newPoolLinkCode();
	const media = newPoolLinkCode();
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [
			await sealedBackend("salad", { organization: "acme", linkHash: editor.hash, mediaLinkHash: media.hash, gpuUsdPerHour: "0.05", replicas: "1", mediaGpuUsdPerHour: "0.3", mediaReplicas: "1" }),
		],
		worker_instances: [],
	};
	const linked = await linkPoolReplica(fakeDb(tables), media.code, "aaaabbbb-cccc", NOW);
	assert.equal(linked?.instanceId, "wf-salad-c-co1-media-aaaabbbbcccc");
	const row = tables.worker_instances[0];
	assert.deepEqual([row.image_family, row.price_usd_per_hour], ["ai-image-video", 0.3]);
	const e = await linkPoolReplica(fakeDb(tables), editor.code, "ddddeeee-ffff", NOW);
	assert.equal(e?.instanceId, "wf-salad-c-co1-editor-ddddeeeeffff");
	// Each group's own number of replicas counts.
	(tables.ghl_workflow_backends[0].details as Record<string, string>).mediaReplicas = "0";
	assert.equal(await linkPoolReplica(fakeDb(tables), media.code, "aaaabbbb-dddd", NOW), null);
	assert.ok(await linkPoolReplica(fakeDb(tables), editor.code, "ddddeeee-aaaa", NOW));
});

test("whether their machines can pull an image: GitHub's anonymous token answers, other registries pass", async () => {
	const { imagePullable } = await import("../integrations/highlevel-workflows/pool");
	const fake = (manifest: number) =>
		(async (url: string) =>
			url.startsWith("https://ghcr.io/token")
				? new Response(JSON.stringify({ token: "anon" }), { status: 200 })
				: new Response(null, { status: manifest })) as never;
	assert.equal(await imagePullable("ghcr.io/acme/pub:tag-1", fake(200), NOW), true);
	assert.equal(await imagePullable("ghcr.io/acme/priv:tag-1", fake(403), NOW), false);
	assert.equal(await imagePullable("ghcr.io/acme/priv:tag-1", fake(200), NOW + 60_000), false, "remembered for 10 minutes");
	assert.equal(await imagePullable("ghcr.io/acme/priv:tag-1", fake(200), NOW + 11 * 60_000), true);
	assert.equal(await imagePullable("docker.io/library/node:22", fake(403), NOW), true);
});

test("a workflow job is never pinned to one of our boxes nor held for the person's own cloud", () => {
	const src = readFileSync(new URL("../lib/mcp/relay.ts", import.meta.url), "utf8");
	assert.match(src, /const workflowJob = args\[WORKFLOW_MACHINE_ARG\] !== undefined;/);
	assert.match(src, /if \(workerOnly && !workflowJob\) \{\n\t\targs\.__workerOnly = true;\n\t\tconst cls = occupancyClassForTool/);
});

test("a pool whose key cannot be opened for five minutes fails its waiting steps saying why, and says so on the settings page", async () => {
	const { KEY_LOST_MS, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const args = workflowMachineArgs(POOL, BOB, NOW);
	const backend = { ...(await sealedBackend("clore", { keep: "1", max: "2" })), secret_sealed: "not-a-sealed-key" };
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [backend],
		worker_instances: [upMachine(`${POOL}-a`, { contexts: 1 })],
		mcp_jobs: [
			{ id: "waits", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args },
			{ id: "runs", status: "running", created_at: new Date(NOW - 120_000).toISOString(), args },
		],
	};
	const deps = { rentClore: async () => assert.fail("nothing is rented without the key"), cancelClore: async () => assert.fail("nor cancelled") } as never;
	const details = () => tables.ghl_workflow_backends[0].details as Record<string, string>;
	for (const at of [NOW, NOW + KEY_LOST_MS - 1]) await runWorkflowPools(fakeDb(tables), at, deps);
	assert.equal(tables.mcp_jobs[0].status, "pending", "a database that does not answer for a moment looks the same");
	assert.equal(details().note, undefined);
	// It opens again: the next time counts from its own start.
	const sealed = backend.secret_sealed;
	tables.ghl_workflow_backends[0].secret_sealed = (await sealedBackend("clore", {})).secret_sealed;
	await runWorkflowPools(fakeDb(tables), NOW + KEY_LOST_MS, deps);
	assert.equal(details().keyLostAt, undefined);
	tables.ghl_workflow_backends[0].secret_sealed = sealed;
	await runWorkflowPools(fakeDb(tables), NOW + KEY_LOST_MS + 1, deps);
	assert.equal(tables.mcp_jobs[0].status, "pending");
	await runWorkflowPools(fakeDb(tables), NOW + 2 * KEY_LOST_MS + 1, deps);
	assert.equal(tables.mcp_jobs[0].status, "error", "not left to wait three hours");
	assert.match(String(tables.mcp_jobs[0].error), /Clore key connected for HighLevel workflows could not be read/);
	assert.equal(tables.mcp_jobs[1].status, "running", "a step already on a machine is left alone");
	assert.match(details().note, /could not be read/);
});

test("this site's own pool keeps no machine ready while paid runs are switched off, and still serves a run that was started", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot, siteSettingsLoaded } = await import("../lib/site/settings");
	const OURS = workflowPoolId("clore", "editor", "company", WORKFLOW_HOUSE);
	const paidRuns = (on: boolean) => setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaid: on, workflowPaidPrices: { render: 20_000 } });
	/** What one pass does for this site's pool and an agency's, each with "Keep ready" 1. */
	const pass = async (tables: { worker_instances?: Record<string, unknown>[]; mcp_jobs?: Record<string, unknown>[] } = {}) => {
		const did: string[] = [];
		const db = fakeDb({
			ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" }, WORKFLOW_HOUSE), await sealedBackend("clore", { keep: "1", max: "2" })],
			worker_instances: [],
			mcp_jobs: [],
			...tables,
		});
		await runWorkflowPools(db, NOW, {
			rentClore: async (_db: unknown, o: { pool: string }) => (did.push(`rented ${o.pool}`), { instanceId: `${o.pool}-new` }),
			cancelClore: async (_db: unknown, m: { instance_id: string }) => void did.push(`cancelled ${m.instance_id}`),
		} as never);
		// The two pools are kept up side by side.
		return did.sort();
	};
	assert.equal(siteSettingsLoaded(), false);
	assert.deepEqual(await pass(), [`rented ${POOL}`, `rented ${OURS}`].sort(), "before the settings are read, the switch is not known to be off");
	paidRuns(true);
	assert.deepEqual(await pass(), [`rented ${POOL}`, `rented ${OURS}`].sort());
	paidRuns(false);
	assert.deepEqual(await pass(), [`rented ${POOL}`]);
	const ready = [upMachine(`${OURS}-a`), upMachine(`${POOL}-a`)];
	assert.deepEqual(await pass({ worker_instances: ready }), [`cancelled ${OURS}-a`], "nor is one kept that is up");
	assert.deepEqual(await pass({ worker_instances: ready, mcp_jobs: [stepJob("runs", OURS, { on: `${OURS}-a` })] }), []);
	assert.deepEqual(await pass({ mcp_jobs: [stepJob("waits", OURS)] }), [`rented ${POOL}`, `rented ${OURS}`].sort(), "one for a run that waits");
});

test("an account of this site's own that its owner switched off keeps no machine and rents none; its other accounts and an agency's go on", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const { seal } = await import("../lib/credentials/seal");
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } = await import("../lib/site/settings");
	const KEY = "aaaaaaaaaa";
	const further = keyedScopeId(WORKFLOW_HOUSE, KEY);
	const [OURS, OURS_2] = [WORKFLOW_HOUSE, further].map((id) => workflowPoolId("clore", "editor", "company", id));
	/** Whose pools one pass keeps, each with "Keep ready" 1 and one machine up, or none. */
	const pass = async (off: string[], up: string[]) => {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaid: true, workflowPaidPrices: { render: 20_000 }, workflowPaidAccounts: { rules: Object.fromEntries(off.map((ref) => [ref, { off: true as const }])) } });
		const did: string[] = [];
		const second = { ...(await sealedBackend("clore", { keep: "1", max: "2" }, WORKFLOW_HOUSE)), key_id: KEY, secret_sealed: seal("ghl-workflow-backends", `company:${further}:clore`, "clore-key") };
		const db = fakeDb({
			ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" }, WORKFLOW_HOUSE), second, await sealedBackend("clore", { keep: "1", max: "2" })],
			worker_instances: up.map((pool) => upMachine(`${pool}-a`)),
			mcp_jobs: [],
		});
		await runWorkflowPools(db, NOW, {
			rentClore: async (_db: unknown, o: { pool: string }) => (did.push(`rented ${o.pool}`), { instanceId: `${o.pool}-new` }),
			cancelClore: async (_db: unknown, m: { instance_id: string }) => void did.push(`cancelled ${m.instance_id}`),
		} as never);
		return did.sort();
	};
	const all = [OURS, OURS_2, POOL];
	assert.deepEqual(await pass([], []), all.map((pool) => `rented ${pool}`).sort());
	assert.deepEqual(await pass([], all), []);
	assert.deepEqual([await pass(["clore"], []), await pass(["clore"], all)], [[OURS_2, POOL].map((pool) => `rented ${pool}`).sort(), [`cancelled ${OURS}-a`]]);
	assert.deepEqual([await pass([`clore:${KEY}`], []), await pass([`clore:${KEY}`], all)], [[OURS, POOL].map((pool) => `rented ${pool}`).sort(), [`cancelled ${OURS_2}-a`]]);
});

test("an account of this site's own at which no run can start keeps no machine ready, and still serves the steps it has", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } = await import("../lib/site/settings");
	const OURS = workflowPoolId("clore", "editor", "company", WORKFLOW_HOUSE);
	const ran = Array.from({ length: 3 }, (_, n) => paidRun({ id: `ran-${n}`, action: "render_template", status: "charged", machine_on: "clore", unit_micros: 100_000 }));
	const sold = ["render", "transcribe", "voice", "copyMachine", "clipsMachine", "translateMachine"] as const;
	const prices: WorkflowPrices = Object.fromEntries(sold.map((job) => [job, 20_000]));
	/** What one pass does for this site's pool and an agency's, each with "Keep ready" 1: with a machine up in both, and with none. */
	const pass = async (saved: PaidAccounts | null, over: { up?: boolean; jobs?: Record<string, unknown>[]; unread?: string; prices?: WorkflowPrices } = {}) => {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaid: true, workflowPaidAccounts: saved, workflowPaidPrices: over.prices ?? prices });
		const did: string[] = [];
		const connected = async (company: string) => ({ ...(await sealedBackend("clore", { keep: "1", max: "2" }, company)), key_id: "" });
		const db = fakeTables({
			ghl_workflow_backends: [await connected(WORKFLOW_HOUSE), { ...(await connected(WORKFLOW_HOUSE)), provider: "huggingface", details: {} }, await connected("co1")],
			worker_instances: over.up ? [upMachine(`${OURS}-a`), upMachine(`${POOL}-a`)] : [],
			mcp_jobs: over.jobs ?? [],
			paid_runs: ran.map((r) => ({ ...r })),
		});
		playPaidRuns(db);
		if (over.unread) delete db.rpc[over.unread];
		await runWorkflowPools(db.client, NOW, {
			clore: () => ({ myOrders: async () => [], cancelOrder: async () => {} }),
			rentClore: async (_db: unknown, o: { pool: string }) => (did.push(`rented ${o.pool}`), { instanceId: `${o.pool}-new` }),
			cancelClore: async (_db: unknown, m: { instance_id: string }) => void did.push(`cancelled ${m.instance_id}`),
		} as never);
		return did.sort();
	};
	const both = [`rented ${POOL}`, `rented ${OURS}`].sort();
	const elsewhere = Object.fromEntries(sold.map((job) => [job, ["huggingface"]]));
	for (const [why, saved] of [["it had as many runs this month as it may", { rules: { clore: { runs: 3 } } }], ["every job keeps to other accounts", { jobs: elsewhere }]] as const) {
		assert.deepEqual([await pass(saved as PaidAccounts), await pass(saved as PaidAccounts, { up: true })], [[`rented ${POOL}`], [`cancelled ${OURS}-a`]], why);
		assert.deepEqual(await pass(saved as PaidAccounts, { jobs: [stepJob("waits", OURS)] }), both, `${why}: one for a step that waits there`);
	}
	assert.deepEqual([await pass({ rules: { clore: { runs: 4 } } }), await pass({ jobs: { render: ["huggingface"] } }), await pass(null)], [both, both, both], "a run can start there");
	assert.deepEqual(await pass({ jobs: elsewhere }, { prices: { ...prices, pipeline: 20_000 } }), both, "a job that got a price, and keeps to no other account, can start there");
	assert.deepEqual(await pass({ rules: { clore: { runs: 3 } } }, { unread: "paid_account_load" }), both, "while it is not known how many it had, nothing changes");
});

test("a step no machine took: the ones who connected Clore read what to do, a customer of this site's own machines that nothing was charged", async () => {
	const { KEY_LOST_MS, runWorkflowPools, POOL_JOB_WAIT_MS } = await import("../integrations/highlevel-workflows/pool");
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } = await import("../lib/site/settings");
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const deps = { mediaReady: async () => false, rentClore: async () => ({ error: "nothing fits" }), cancelClore: async () => true } as never;
	const cases: Array<{ says: RegExp; details?: Record<string, string>; family?: "media"; sealed?: string; waitedMs?: number }> = [
		{ says: /^Your Clore machines .* are being closed \(Clore was disconnected or the app was uninstalled\), so this step did not run/, details: { closing: "1" } },
		{ says: /^The Clore key connected .* could not be read .* Connect Clore again/, sealed: "not-a-sealed-key", details: { keyLostAt: String(NOW - KEY_LOST_MS) } },
		{ says: /^Your Clore machines .* reached this month's \$10 cap, .* Raise the cap/, details: { cap: "10" } },
		{ says: /^AI images and video are off for your Clore machines .* Allow at least one, or connect Hugging Face/, details: { mediaMax: "0" }, family: "media" },
		{ says: /^AI images and video on your Clore machines are not available yet, .* Connect Hugging Face/, family: "media" },
		{ says: /came online within 3 hours, .* Check your Clore account \(balance, available machines\)/, waitedMs: POOL_JOB_WAIT_MS },
	];
	for (const { says, details, family, sealed, waitedMs } of cases) {
		const failed = async (company: string) => {
			const pool = workflowPoolId("clore", family ?? "editor", "company", company);
			const backend = await sealedBackend("clore", { keep: "0", ...details }, company);
			const tables: Record<string, Record<string, unknown>[]> = {
				ghl_workflow_backends: [sealed ? { ...backend, secret_sealed: sealed } : backend],
				// Gone, and about $50 this month, for the cap.
				worker_instances: [
					upMachine(`${pool}-gone`, {
						status: "terminated",
						enabled: false,
						rented_at: "2026-12-01T00:00:00Z",
						last_seen_at: new Date(NOW - POOL_JOB_WAIT_MS).toISOString(),
						updated_at: new Date(NOW).toISOString(),
					}),
				],
				mcp_jobs: [stepJob("waits", pool, { waitedMs })],
			};
			await runWorkflowPools(fakeDb(tables), NOW, deps);
			assert.equal(tables.mcp_jobs[0].status, "error", String(says));
			return String(tables.mcp_jobs[0].error);
		};
		assert.match(await failed("co1"), says);
		assert.equal(await failed(WORKFLOW_HOUSE), "Action Editor's machines are not available right now. Nothing was charged.", String(says));
	}
});

test("a Clore machine is retired only when Clore confirmed the cancel, or no longer lists the order", async () => {
	const { cancelPoolClore, cancelPending, CANCEL_PENDING_NOTE } = await import("../integrations/highlevel-workflows/pool");
	const client = (cancel: () => Promise<void>, orders: () => Promise<Array<{ id: number; expired?: boolean }>>) => ({ cancelOrder: cancel, myOrders: orders }) as never;
	const refuse = async () => {
		throw new Error("Clore /cancel_order → 500");
	};
	const run = async (c: never) => {
		const tables = { worker_instances: [upMachine(`${POOL}-a`) as Record<string, unknown>] };
		const ok = await cancelPoolClore(fakeDb(tables), tables.worker_instances[0] as never, "k", c);
		return { ok, row: tables.worker_instances[0] };
	};
	const taken = await run(client(async () => undefined, async () => assert.fail("not asked")));
	assert.deepEqual([taken.ok, taken.row.status, taken.row.enabled], [true, "terminated", false]);

	// Clore refused and still lists the order: the row stays, off and marked, for upkeep to try again.
	const kept = await run(client(refuse, async () => [{ id: 77 }]));
	assert.deepEqual([kept.ok, kept.row.status, kept.row.enabled], [false, "ready", false]);
	assert.ok(String(kept.row.notes).startsWith(CANCEL_PENDING_NOTE));
	assert.ok(cancelPending(kept.row as never));

	// Refused, but the order is not in their list (or ended there): it is gone.
	assert.equal((await run(client(refuse, async () => []))).row.status, "terminated");
	assert.equal((await run(client(refuse, async () => [{ id: 77, expired: true }]))).row.status, "terminated");
	// Their list could not be read either: not confirmed.
	assert.equal((await run(client(refuse, refuse as never))).row.status, "ready");
});

test("Clore upkeep: an order that Clore still lists ten minutes after it took the cancel is cancelled again, and each is looked for once", async () => {
	const { runWorkflowPools, ORDER_LISTED_MS } = await import("../integrations/highlevel-workflows/pool");
	const cancelled: string[] = [];
	let lists = 0;
	let orders: Array<{ id: number; expired?: boolean }> | null = null;
	const deps = {
		rentClore: async () => assert.fail("the pool is at its size"),
		cancelClore: async (_db: unknown, m: Record<string, unknown>, _key: string, _client: unknown, now: number) => {
			cancelled.push(String(m.instance_id));
			Object.assign(m, { status: "terminated", enabled: false, updated_at: new Date(now).toISOString() });
			return true;
		},
		clore: () => ({
			myOrders: async () => {
				lists++;
				if (!orders) throw new Error("Clore /my_orders → 502");
				return orders;
			},
		}),
	} as never;
	const ended = (id: string, agoMs: number, over: Record<string, unknown> = {}) =>
		upMachine(`${POOL}-${id}`, { status: "terminated", enabled: false, provider_order_id: id, updated_at: new Date(NOW - agoMs).toISOString(), ...over });
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" })],
		// One that is up, two that were given back, one just now, and one whose order was never made.
		worker_instances: [upMachine(`${POOL}-up`), ended("81", ORDER_LISTED_MS + 60_000), ended("82", ORDER_LISTED_MS + 30_000), ended("83", 60_000), ended("84", ORDER_LISTED_MS + 5_000, { provider_order_id: null })],
		mcp_jobs: [],
	};
	const pass = (at: number) => {
		tables.worker_instances[0].last_seen_at = new Date(NOW + at - 5_000).toISOString();
		return runWorkflowPools(fakeDb(tables), NOW + at, deps);
	};
	const state = () => tables.worker_instances.map((m) => m.status);
	await pass(0);
	assert.deepEqual([lists, cancelled], [1, []], "a list that cannot be read shows nothing, and is asked for again");

	// 81 is gone, 82 goes on running. 83 ended too lately to be missing from the list.
	orders = [{ id: 77 }, { id: 81, expired: true }, { id: 82 }, { id: 83 }];
	await pass(15_000);
	assert.deepEqual([lists, cancelled], [2, [`${POOL}-82`]]);
	assert.deepEqual(state(), ["ready", "terminated", "terminated", "terminated", "terminated"]);
	// Until the next one is due, Clore is not asked.
	await pass(30_000);
	assert.equal(lists, 2);

	// 83 is due, and gone. 82 is due again, ten minutes after its second cancel.
	orders = [{ id: 77 }, { id: 82 }];
	await pass(ORDER_LISTED_MS);
	assert.deepEqual([lists, cancelled.length], [3, 1]);
	await pass(ORDER_LISTED_MS + 15_000);
	assert.deepEqual([lists, cancelled], [4, [`${POOL}-82`, `${POOL}-82`]]);
	orders = [{ id: 77 }];
	await pass(2 * ORDER_LISTED_MS + 15_000);
	await pass(3 * ORDER_LISTED_MS);
	assert.deepEqual([lists, cancelled.length], [5, 2], "each end is looked for once");
});

test("Clore upkeep: a machine found running again after its end is off, counts as theirs, and is not taken for a working one", async () => {
	const { runWorkflowPools, ORDER_LISTED_MS, CANCEL_PENDING_NOTE, cancelPending } = await import("../integrations/highlevel-workflows/pool");
	const seen: Record<string, unknown>[] = [];
	const deps = {
		rentClore: async () => assert.fail("one is up"),
		cancelClore: async (_db: unknown, m: Record<string, unknown>) => {
			seen.push({ ...m });
			return false;
		},
		clore: () => ({ myOrders: async () => [{ id: 77 }, { id: 91 }] }),
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "1" })],
		worker_instances: [
			upMachine(`${POOL}-up`, { price_usd_per_hour: 0, price_native_per_day: 0 }),
			upMachine(`${POOL}-91`, { status: "terminated", enabled: false, provider_order_id: "91", price_usd_per_hour: 0.2, price_native_per_day: 4.8, rented_at: new Date(NOW - 3 * 3_600_000).toISOString(), updated_at: new Date(NOW - ORDER_LISTED_MS).toISOString() }),
		],
		mcp_jobs: [],
	};
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	const [, again] = tables.worker_instances;
	assert.deepEqual([again.status, again.enabled, again.notes], ["unhealthy", false, `${CANCEL_PENDING_NOTE}: Clore still lists its order`]);
	assert.ok(cancelPending(again as never));
	assert.equal(seen.length, 1);
	const details = tables.ghl_workflow_backends[0].details as Record<string, string>;
	assert.equal(details.spendUsd, "0.6", "three hours: it was billed all along");
	assert.match(details.cancelError, /did not confirm the cancel of 1 machine/);
});

test("Clore upkeep: an unconfirmed cancel is tried again every few minutes, not on every pass, and the admin is told", async () => {
	const { runWorkflowPools, CANCEL_PENDING_NOTE, CANCEL_RETRY_MS } = await import("../integrations/highlevel-workflows/pool");
	const asked: string[] = [];
	let confirm = false;
	const deps = {
		rentClore: async () => assert.fail("the pool is at its size"),
		cancelClore: async (_db: unknown, m: Record<string, unknown>) => {
			asked.push(String(m.instance_id));
			if (confirm) Object.assign(m, { status: "terminated", enabled: false });
			else Object.assign(m, { enabled: false, notes: `${CANCEL_PENDING_NOTE}: Clore did not answer` });
			return confirm;
		},
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" })],
		worker_instances: [upMachine(`${POOL}-a`), upMachine(`${POOL}-b`, { rented_at: new Date(NOW - 600_000).toISOString() })],
		mcp_jobs: [],
	};
	const details = () => tables.ghl_workflow_backends[0].details as Record<string, string>;
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(asked, [`${POOL}-b`]);
	assert.equal(tables.worker_instances[1].status, "ready", "not written off: it may still be billing them");
	assert.match(details().cancelError, /did not confirm the cancel of 1 machine/);

	// The next passes inside the window ask Clore nothing more.
	await runWorkflowPools(fakeDb(tables), NOW + 15_000, deps);
	await runWorkflowPools(fakeDb(tables), NOW + 60_000, deps);
	assert.deepEqual(asked, [`${POOL}-b`], "one attempt, not one per pass");
	assert.match(details().cancelError, /did not confirm/);

	confirm = true;
	await runWorkflowPools(fakeDb(tables), NOW + CANCEL_RETRY_MS + 1_000, deps);
	assert.deepEqual(asked, [`${POOL}-b`, `${POOL}-b`]);
	assert.equal(tables.worker_instances[1].status, "terminated");
	assert.equal(details().cancelError, undefined);
});

test("Clore upkeep: a refused rental is not asked for again for ten minutes, and the reason stays shown", async () => {
	const { runWorkflowPools, RENT_RETRY_MS } = await import("../integrations/highlevel-workflows/pool");
	let tries = 0;
	let refuse = true;
	const deps = {
		rentClore: async (_db: unknown, o: { pool: string }) => {
			tries++;
			return refuse ? { error: "Clore refused the rental: not enough balance" } : { instanceId: `${o.pool}-new` };
		},
		cancelClore: async () => true,
	} as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" })],
		worker_instances: [],
		mcp_jobs: [],
	};
	const details = () => tables.ghl_workflow_backends[0].details as Record<string, string>;
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.equal(tries, 1);
	assert.match(details().rentError, /not enough balance/);
	for (const later of [15_000, 60_000, RENT_RETRY_MS - 1_000]) await runWorkflowPools(fakeDb(tables), NOW + later, deps);
	assert.equal(tries, 1, "no rental asked for on every upkeep pass");
	assert.match(details().rentError, /not enough balance/, "the last failure stays on the settings page");
	assert.equal(tables.worker_instances.length, 0, "and no row is left behind for a rental that never was");

	refuse = false;
	await runWorkflowPools(fakeDb(tables), NOW + RENT_RETRY_MS + 1_000, deps);
	assert.equal(tries, 2);
	assert.deepEqual([details().rentError, details().rentTriedAt], [undefined, undefined]);

	// A rental Clore refuses leaves no worker row (the real rent, with a client that refuses the order).
	const src = readFileSync(new URL("../integrations/highlevel-workflows/pool.ts", import.meta.url), "utf8");
	assert.match(src, /const \{ error: gone \} = await supabase\.from\("worker_instances"\)\.delete\(\)\.eq\("instance_id", instanceId\);/);
});

test("closing a pool: SaladCloud rows are retired only when the group's delete was taken; without the key nothing is written off", async () => {
	const { closePool, cancelPending, closeScopePoolsForUninstall } = await import("../integrations/highlevel-workflows/pool");
	const SALAD = workflowPoolId("salad", "editor", "company", "co1");
	const scope = { scope: "company" as const, id: "co1" };
	const details = { organization: "acme", group: "g-editor" };
	const make = () => ({ worker_instances: [upMachine(`${SALAD}-r1`) as Record<string, unknown>] });
	const removed: string[] = [];
	const salad = (fail: boolean) =>
		(() => ({
			remove: async (g: string) => {
				if (fail) throw new Error("SaladCloud: HTTP 500");
				removed.push(g);
			},
		})) as never;

	let t = make();
	assert.deepEqual(await closePool(fakeDb(t), "salad", scope, "key", details, { salad: salad(false) }), { left: 0 });
	assert.deepEqual([removed, t.worker_instances[0].status], [["g-editor"], "terminated"]);

	t = make();
	assert.deepEqual(await closePool(fakeDb(t), "salad", scope, "key", details, { salad: salad(true) }), { left: 1 });
	assert.ok(cancelPending(t.worker_instances[0] as never), "kept, off and marked");

	// No readable key: the group cannot be deleted, so its machines are not recorded as gone.
	t = make();
	assert.deepEqual(await closePool(fakeDb(t), "salad", scope, null, details, { salad: salad(false) }), { left: 1 });
	assert.equal(t.worker_instances[0].status, "ready");

	// Clore without a key: the same.
	const c = { worker_instances: [upMachine(`${POOL}-a`) as Record<string, unknown>] };
	assert.deepEqual(await closePool(fakeDb(c), "clore", scope, null, {}, { cancelClore: async () => assert.fail("no key to cancel with") } as never), { left: 1 });
	assert.ok(cancelPending(c.worker_instances[0] as never));

	// The machines could not be read: that is not "none". The connection stays, says why, and upkeep closes it later.
	const connection = await sealedBackend("clore", { keep: "1" });
	const db = { ghl_workflow_backends: [connection], worker_instances: [upMachine(`${POOL}-a`) as Record<string, unknown>] };
	const only = { provider: "clore" as const, why: "Disconnected" };
	const note = () => (db.ghl_workflow_backends[0].details as Record<string, string>).note;
	const said = await warnings(async () => assert.deepEqual(await closeScopePoolsForUninstall(fakeDb(db, ["worker_instances"]), scope, {}, NOW, only), { closing: ["clore"], stillOn: [] }));
	assert.match(said.join(), /machines not read/);
	assert.equal(note(), "Disconnected: your Clore machines for HighLevel workflows are being closed.");
	// Read, and Clore does not confirm the cancel.
	assert.deepEqual(await closeScopePoolsForUninstall(fakeDb(db), scope, { cancelClore: async () => false } as never, NOW, only), { closing: ["clore"], stillOn: [] });
	assert.match(note(), /^Disconnected, and Clore did not confirm that a machine was closed\. /);
	assert.equal(db.ghl_workflow_backends.length, 1);
});

test("uninstall: the scope's pools are closed with its own keys, its Space paused and its connections forgotten", async () => {
	const { forgetWorkflowScope } = await import("../integrations/highlevel-workflows/uninstall");
	const { seal } = await import("../lib/credentials/seal");
	const cancelled: string[] = [];
	const hfCalls: string[] = [];
	const fetchHf = (async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
		hfCalls.push(`${init?.method} ${url} ${init?.headers?.authorization}`);
		return new Response("{}", { status: 200 });
	}) as never;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [
			await sealedBackend("clore", { keep: "1", max: "2" }),
			{
				company_id: "co1",
				location_id: null,
				provider: "huggingface",
				secret_sealed: seal("ghl-workflow-backends", "company:co1:huggingface", "hf-token"),
				details: { space: "acme/action-editor-workflows", machine: "wf-hfspace-c-co1" },
			},
			{ company_id: "co1", location_id: null, provider: "openai", secret_sealed: "x", details: {} },
			// Another agency's, and a location's own: not this scope's.
			{ company_id: "co2", location_id: null, provider: "openai", secret_sealed: "x", details: {} },
			{ company_id: "co1", location_id: "loc9", provider: "openai", secret_sealed: "x", details: {} },
		],
		worker_instances: [upMachine(`${POOL}-a`), { instance_id: "wf-hfspace-c-co1", status: "ready", enabled: true }],
		ghl_workflow_subscriptions: [],
		mcp_jobs: [],
	};
	const pool = {
		cancelClore: async (_db: unknown, m: Record<string, unknown>, key: string) => {
			cancelled.push(`${m.instance_id}:${key}`);
			Object.assign(m, { status: "terminated", enabled: false });
			return true;
		},
	} as never;
	const out = await forgetWorkflowScope(fakeDb(tables), { scope: "company", id: "co1" }, { pool, fetch: fetchHf });
	assert.deepEqual(out, { kept: [] });
	assert.deepEqual(cancelled, [`${POOL}-a:clore-key`], "cancelled in their account, with their key");
	assert.deepEqual(hfCalls, ["POST https://huggingface.co/api/spaces/acme/action-editor-workflows/pause Bearer hf-token"]);
	assert.equal(tables.worker_instances[1].enabled, false, "the Space's machine takes nothing more");
	assert.deepEqual(
		tables.ghl_workflow_backends.map((r) => `${r.company_id}/${r.location_id}/${r.provider}`),
		["co2/null/openai", "co1/loc9/openai"],
		"only this scope's connections are forgotten",
	);
});

test("uninstall: a pool Clore did not confirm closed keeps its connection, and upkeep finishes the close", async () => {
	const { forgetWorkflowScope } = await import("../integrations/highlevel-workflows/uninstall");
	const { runWorkflowPools, CANCEL_PENDING_NOTE, CANCEL_RETRY_MS } = await import("../integrations/highlevel-workflows/pool");
	let confirm = false;
	let asked = 0;
	const pool = {
		rentClore: async () => assert.fail("a closing pool rents nothing"),
		cancelClore: async (_db: unknown, m: Record<string, unknown>) => {
			asked++;
			if (confirm) Object.assign(m, { status: "terminated", enabled: false });
			else Object.assign(m, { enabled: false, notes: `${CANCEL_PENDING_NOTE}: Clore did not answer` });
			return confirm;
		},
	} as never;
	const args = workflowMachineArgs(POOL, BOB, NOW);
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2" }), { company_id: "co1", location_id: null, provider: "openai", secret_sealed: "x", details: {} }],
		worker_instances: [upMachine(`${POOL}-a`)],
		ghl_workflow_subscriptions: [],
		mcp_jobs: [{ id: "j1", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args }],
	};
	const out = await forgetWorkflowScope(fakeDb(tables), { scope: "company", id: "co1" }, { pool, fetch: (async () => new Response("{}")) as never });
	assert.deepEqual(out, { kept: ["clore"] });
	assert.equal(tables.ghl_workflow_backends.length, 1, "the AI key is forgotten; the Clore key stays: it is the only way to cancel");
	const row = tables.ghl_workflow_backends[0];
	assert.deepEqual([row.provider, row.status, (row.details as Record<string, string>).closing], ["clore", "needs_reconnect", "1"]);
	assert.match((row.details as Record<string, string>).note, /did not confirm/);
	assert.equal(tables.worker_instances[0].status, "ready", "not recorded as gone");

	// Upkeep: nothing rented for a closing pool, its waiting step fails, and the close waits its turn.
	const started = Number((row.details as Record<string, string>).closeTriedAt);
	await runWorkflowPools(fakeDb(tables), started + 30_000, pool);
	assert.equal(asked, 1, "not asked again on every pass");
	assert.match(String(tables.mcp_jobs[0].error), /app was uninstalled/);
	confirm = true;
	await runWorkflowPools(fakeDb(tables), started + CANCEL_RETRY_MS + 1_000, pool);
	assert.equal(asked, 2);
	assert.equal(tables.worker_instances[0].status, "terminated");
	assert.equal(tables.ghl_workflow_backends.length, 0, "forgotten once its machines are confirmed gone");
});

test("a page is listed, and may claim, what its machine may run: a workflow machine its own steps only, any other page none of them", async () => {
	const { callRoute, restDatabase, TEST_SUPABASE_URL } = await import("./helpers/route-call");
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service-role", GHL_SHARED_SECRET: "workflow-pool-test-secret" });
	const { BOX_PAGE_COOKIE, signBoxPageNote } = await import("../lib/auth/box-session");
	const { SESSION_COOKIE, signSessionCookie } = await import("../lib/ghl/sso");
	const { GET, POST } = await import("../app/api/mcp/jobs/route");
	// A list also starts the upkeep pass when one is due, which fails a step whose pool it cannot find: have it over with.
	const { runUpkeepSoon } = await import("../lib/fleet/upkeep");
	restDatabase({});
	runUpkeepSoon();
	await new Promise((done) => setTimeout(done, 500));
	const made = new Date(Date.now() - 5_000).toISOString();
	const job = (id: string, args: Record<string, unknown>) => ({ id, user_id: BOB, tool: "template_render_video", status: "pending", args, created_at: made, updated_at: made, attempts: 0 });
	const step = workflowMachineArgs(POOL, BOB) as Record<string, unknown>;
	const jobs = () => [
		job("own", { templateId: "t1" }),
		job("step", { templateId: "t2", ...step }),
		job("typed", { templateId: "t3", __workerOnly: true, __workflowMachine: { instance: POOL, user: BOB, exp: Date.now() + 60_000, sig: "typed" } }),
	];
	const on = (instance_id: string, enabled = true) => ({ instance_id, enabled, status: "ready" });
	const others = `${workflowPoolId("clore", "editor", "company", "co2")}-ab12`;
	let machines = [on(`${POOL}-ab12`), on(others)];
	/** What a page is offered, and which of the three it gets when it asks for each all the same. */
	const page = async (instanceId: string, note = instanceId) => {
		const cookie = instanceId
			? `${SESSION_COOKIE}=${signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: 3600 })}; ${BOX_PAGE_COOKIE}=${signBoxPageNote({ userId: BOB, instanceId: note })}`
			: `${SESSION_COOKIE}=${signSessionCookie(BOB)}`;
		const as = { headers: { cookie } };
		const world = () => restDatabase({ mcp_jobs: jobs(), pipeline_configs: [], worker_instances: machines });
		world();
		const listed = await callRoute(GET, `/api/mcp/jobs?worker=${instanceId ? 1 : 0}${instanceId ? `&instanceId=${instanceId}` : ""}`, as);
		const taken: string[] = [];
		for (const { id } of jobs()) {
			world();
			const answer = await callRoute(POST, "/api/mcp/jobs", { ...as, method: "POST", body: { jobId: id, deviceId: "d1", worker: Boolean(instanceId), instanceId } });
			if (answer.json.reason !== "workflow-machine" && answer.json.reason !== "worker-only") taken.push(id);
		}
		return [(listed.json.jobs as Array<{ id: string }>).map((j) => j.id), taken];
	};
	assert.deepEqual(await page(`${POOL}-ab12`), [["step"], ["step"]], "a machine of the pool");
	assert.deepEqual(await page("clore-42"), [["own"], ["own"]], "one of this site's boxes, open as the same user");
	assert.deepEqual(await page(""), [["own"], ["own"]], "the person's own tab");
	assert.deepEqual(await page("clore-42", `${POOL}-ab12`), [["step"], ["step"]], "the session says which machine it is, not the page");
	assert.deepEqual(await page(others), [[], []], "another agency's");
	machines = [on(`${POOL}-ab12`, false)];
	assert.deepEqual(await page(`${POOL}-ab12`), [[], []], "turned off: it is cancelled once the job it runs is over, so it takes no other");
	machines = [];
	assert.deepEqual(await page(`${POOL}-ab12`), [[], []], "a machine that is gone");
	// The page filters the same way before it asks (it cannot check the signature).
	const client = readFileSync(new URL("../packages/actioneditor-editor/services/mcp-relay-client.ts", import.meta.url), "utf8");
	assert.match(client, /if \(hasWorkflowMachineArg\(job\.args\)\) \{[\s\S]{0,260}if \(!machineInWorkflowTarget\(workerInstanceId\(\) \?\? "", target\)\) return false;/);
});

test("a pool's job is not expired by the plain hour, never resubmitted, and its retry is not held for the person's own machine", async () => {
	const { isPendingUnclaimed, pendingUnclaimedMs, pendingNoRunnerMs, PENDING_UNCLAIMED_MS, WORKFLOW_PENDING_UNCLAIMED_MS } = await import("../lib/mcp/job-staleness");
	const { POOL_JOB_WAIT_MS } = await import("../integrations/highlevel-workflows/pool");
	const { SPACE_START_WAIT_MS } = await import("../integrations/highlevel-workflows/space");
	const args = workflowMachineArgs(POOL, BOB, NOW) as Record<string, unknown>;
	assert.ok(WORKFLOW_PENDING_UNCLAIMED_MS > POOL_JOB_WAIT_MS && WORKFLOW_PENDING_UNCLAIMED_MS > SPACE_START_WAIT_MS, "the scope's own upkeep fails it first");
	assert.equal(pendingUnclaimedMs("template_render_video", args), WORKFLOW_PENDING_UNCLAIMED_MS);
	assert.equal(pendingUnclaimedMs("template_render_video", {}), PENDING_UNCLAIMED_MS);
	assert.equal(pendingNoRunnerMs({ tool: "template_render_video", args }), null, "our fleet's liveness says nothing about their machines");
	const row = (ageMs: number, a: Record<string, unknown>) => ({ status: "pending", tool: "template_render_video", args: a, created_at: new Date(NOW - ageMs).toISOString(), updated_at: new Date(NOW - ageMs).toISOString() });
	assert.equal(isPendingUnclaimed(row(2 * 3_600_000, args), NOW), false, "two hours in, the pool may still bring a machine up");
	assert.equal(isPendingUnclaimed(row(2 * 3_600_000, {}), NOW), true);
	// A line of a hundred videos takes a machine most of a day.
	assert.equal(isPendingUnclaimed(row(23 * 3_600_000, args), NOW), false, "a machine may still take it: its stamp is good for a day");
	assert.equal(isPendingUnclaimed(row(WORKFLOW_PENDING_UNCLAIMED_MS + 60_000, args), NOW), true, "the backstop when its connection is gone");

	const staleness = readFileSync(new URL("../lib/mcp/job-staleness.ts", import.meta.url), "utf8");
	assert.match(staleness, /if \(hasWorkflowKeyArg\(args\) \|\| hasWorkflowMachineArg\(args\)\) return false;/);
	assert.match(staleness, /workerArgs && row\.user_id && !workflowJob\s*\? await holdForOwnCloud\(/);
	// Wherever a job is held for a person's own cloud machine, a workflow's job is not.
	const { holdForOwnCloud } = await import("../lib/fleet/own-cloud");
	const noDb = { from: () => assert.fail("a workflow job reads no connection") } as never;
	assert.equal(await holdForOwnCloud(noDb, { userId: BOB, tool: "template_render_video", args }), null);
	assert.equal(await holdForOwnCloud(noDb, { userId: BOB, tool: "generate_social_meta", args: { __workflowKey: { scope: "company" } } }), null);
});
