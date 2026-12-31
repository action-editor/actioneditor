/**
 * HighLevel workflows: what can go wrong with machines rented in an agency's or a location's own Clore or
 * SaladCloud account. Nothing rented is forgotten while it is billed, no machine is rented twice, no step waits
 * without an end, and one connection's trouble is not another's.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { workflowMachineArgs, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { cloreAccount, type DbHooks, type Query, type Row, sealedConnection, type Tables, warningsOf, withWorkerImage, workflowDb } from "./helpers/workflow-db";

process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
process.env.WORKER_APP_BASE_URL ??= "https://www.actioneditor.com";
process.env.WORKER_TOKEN_SECRET ??= "worker-secret-for-tests";
// Nothing here may reach a provider: a test that forgets its stand-in fails instead.
globalThis.fetch = (async (url: unknown) => assert.fail(`a test asked ${String(url)}`)) as never;

const BOB = "22222222-2222-4222-8222-222222222222";
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const CO1 = { scope: "company", id: "co1" } as const;
const POOL = workflowPoolId("clore", "editor", "company", "co1");
const POOL2 = workflowPoolId("clore", "editor", "company", "co2");
const SALAD = workflowPoolId("salad", "editor", "company", "co1");
const SALAD_MEDIA = workflowPoolId("salad", "media", "company", "co1");

const iso = (ms: number) => new Date(ms).toISOString();
const machine = (id: string, over: Row = {}): Row => ({
	instance_id: id,
	provider: id.includes("salad") ? "salad" : "clore",
	status: "ready",
	enabled: true,
	last_seen_at: iso(NOW - 5_000),
	rented_at: iso(NOW - 5 * HOUR),
	updated_at: iso(NOW - 5_000),
	price_usd_per_hour: 0.1,
	price_native_per_day: id.includes("salad") ? null : 2.4,
	provider_order_id: id.includes("salad") ? null : "77",
	...over,
});
const step = (id: string, pool: string, over: { on?: string; waitedMs?: number; stampedAt?: number; args?: Row } = {}): Row => ({
	id,
	status: over.on ? "running" : "pending",
	instance_id: over.on ?? null,
	created_at: iso(NOW - (over.waitedMs ?? MIN)),
	args: { ...workflowMachineArgs(pool, BOB, over.stampedAt ?? NOW), ...over.args },
});
const detailsOf = (tables: Tables, i = 0) => tables.ghl_workflow_backends[i].details as Record<string, string>;

/** Upkeep as the site runs it, with an account at Clore in memory. */
async function pools(account: ReturnType<typeof cloreAccount>, hooks?: DbHooks) {
	const { rentPoolClore, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const deps = {
		rentClore: (db: never, o: never) => rentPoolClore(db, { ...(o as object), client: account.client } as never),
		cancelClore: cancelIn(account),
		clore: () => account.client,
		mediaReady: async () => true,
	} as never;
	return { deps, pass: (tables: Tables, now: number) => withWorkerImage(() => runWorkflowPools(workflowDb(tables, hooks), now, deps)) };
}

function cancelIn(account: ReturnType<typeof cloreAccount>) {
	return async (db: never, m: never, key: string, _client: unknown, now: number) => {
		const { cancelPoolClore } = await import("../integrations/highlevel-workflows/pool");
		return cancelPoolClore(db, m, key, account.client, now);
	};
}

test("an order Clore made without saying so is found in its list, and its machine is the one the pool wanted", async () => {
	const { CLAIM_MS, ORDER_LISTED_MS } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	account.answer = "unsaid";
	const { pass } = await pools(account);
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })], worker_instances: [], mcp_jobs: [] };
	await pass(tables, NOW);
	assert.deepEqual([account.live().length, tables.worker_instances.length], [1, 1], "the machine counts as on its way");
	assert.equal(tables.worker_instances[0].provider_order_id ?? null, null);
	await pass(tables, NOW + CLAIM_MS + 1_000);
	assert.equal(tables.worker_instances[0].provider_order_id, String(account.orders[0].id));
	await pass(tables, NOW + ORDER_LISTED_MS + 1_000);
	assert.deepEqual([account.orders.length, tables.worker_instances[0].status], [1, "provisioning"], "no other one is rented");
});

test("an order that was never made blocks its pool for minutes, not for hours", async () => {
	const { ORDER_LISTED_MS } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	account.answer = "lost";
	const { pass } = await pools(account);
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1" })], worker_instances: [], mcp_jobs: [step("s1", POOL)] };
	await pass(tables, NOW);
	account.answer = "made";
	await pass(tables, NOW + ORDER_LISTED_MS - 1_000);
	assert.equal(account.orders.length, 0, "the list may lag");
	// A list that cannot be read says nothing.
	account.listFails = true;
	await pass(tables, NOW + ORDER_LISTED_MS + 1_000);
	assert.equal(account.orders.length, 0);
	account.listFails = false;
	await pass(tables, NOW + ORDER_LISTED_MS + 16_000);
	assert.equal(account.orders.length, 1, "rented now");
	const { monthSpendUsd } = await import("../integrations/highlevel-workflows/pool");
	assert.equal(monthSpendUsd([tables.worker_instances[0]] as never, NOW + HOUR), 0, "nothing is counted for the one that never was");
});

test("two servers that keep up the same pool at once rent one machine", async () => {
	const account = cloreAccount();
	account.whileRenting = () => new Promise((done) => setTimeout(done, 5));
	const { pass } = await pools(account);
	for (const max of ["1", "3"]) {
		account.orders.length = 0;
		const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max })], worker_instances: [], mcp_jobs: [] };
		await Promise.all([pass(tables, NOW), pass(tables, NOW)]);
		assert.equal(account.orders.length, 1, `At most ${max}`);
		assert.equal(detailsOf(tables).claimedAt, undefined, "the right to rent is given back");
	}
	// The right a cut-off pass kept runs out.
	const { CLAIM_MS } = await import("../integrations/highlevel-workflows/pool");
	account.orders.length = 0;
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1", claimedAt: String(NOW - CLAIM_MS + 1_000) })], worker_instances: [], mcp_jobs: [] };
	await pass(tables, NOW);
	assert.equal(account.orders.length, 0);
	await pass(tables, NOW + 1_000);
	assert.equal(account.orders.length, 1);
});

test("a connection removed while a machine is being rented leaves no machine behind", async () => {
	const { closeScopePoolsForUninstall, CANCEL_RETRY_MS, CLAIM_MS } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	const { deps, pass } = await pools(account);
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })], worker_instances: [], mcp_jobs: [] };
	let closing: string[] = [];
	account.whileRenting = async () => {
		closing = (await closeScopePoolsForUninstall(workflowDb(tables), CO1, deps, NOW)).closing;
	};
	await pass(tables, NOW);
	assert.deepEqual(closing, ["clore"], "kept while a machine may still come");
	assert.deepEqual([account.live(), tables.worker_instances[0].status], [[], "terminated"], "given back");
	await pass(tables, NOW + Math.max(CANCEL_RETRY_MS, CLAIM_MS) + 1_000);
	assert.equal(tables.ghl_workflow_backends.length, 0, "then the connection is forgotten");
	assert.equal(account.orders.length, 1, "nothing is rented for it again");
});

test("an uninstall whose first reads fail is finished by upkeep, and rents nothing meanwhile", async () => {
	const { closeScopePoolsForUninstall } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	const { deps, pass } = await pools(account);
	account.orders.push({ id: 77 } as never);
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "2", max: "2" })], worker_instances: [machine(`${POOL}-a`)], mcp_jobs: [step("s1", POOL)] };
	let reads = 0;
	const db = workflowDb(tables, { fail: (q) => q.op === "select" && q.table === "ghl_workflow_backends" && reads++ < 99 && "the database is away" });
	const said = await warningsOf(async () => assert.deepEqual(await closeScopePoolsForUninstall(db, CO1, deps, NOW), { closing: ["clore", "salad"], stillOn: [] }, "whether SaladCloud was connected is not known either"));
	assert.equal(said.length, 2, said.join("\n"));
	assert.equal(tables.ghl_workflow_backends[0].status, "needs_reconnect");
	assert.deepEqual(account.live(), [77]);
	await pass(tables, NOW + 1_000);
	assert.deepEqual([account.live(), account.orders.length, tables.ghl_workflow_backends.length], [[], 1, 0]);
	assert.match(String(tables.mcp_jobs[0].error), /being closed/);
});

test("what an admin saves while a pass runs is kept", async () => {
	const { changePoolDetails } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "2" })], worker_instances: [machine(`${POOL}-a`)], mcp_jobs: [] };
	account.orders.push({ id: 77 } as never);
	let saved = false;
	const { pass } = await pools(account, {
		before: async (q) => {
			if (saved || q.table !== "worker_instances") return;
			saved = true;
			await changePoolDetails(workflowDb(tables), "clore", CO1, () => ({ keep: "0", max: "4", cap: "25" }));
		},
	});
	await pass(tables, NOW);
	assert.ok(saved);
	const { keep, max, cap, spendUsd } = detailsOf(tables);
	assert.deepEqual([keep, max, cap, spendUsd], ["0", "4", "25", "0.5"]);
});

test("a server that never brought our image up is left out for three days", async () => {
	const account = cloreAccount([{ id: 11, usdPerDay: 1.2 }, { id: 12, usdPerDay: 2 }]);
	const { pass } = await pools(account);
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })], worker_instances: [], mcp_jobs: [] };
	const servers = () => account.orders.map((o) => Number(o.server));
	await pass(tables, NOW);
	assert.deepEqual(servers(), [11], "the cheaper one");
	await pass(tables, NOW + 3 * HOUR + 1_000);
	assert.deepEqual([servers(), account.live().length], [[11, 12], 1], "given up, and not rented again");
	// It is asked once more when the three days are over.
	Object.assign(tables.worker_instances[1], { status: "terminated", enabled: false, last_seen_at: iso(NOW + 73 * HOUR), updated_at: iso(NOW + 73 * HOUR) });
	await pass(tables, NOW + 73 * HOUR);
	assert.deepEqual(servers(), [11, 12, 11]);
});

test("a thousand ended rentals hide neither the machine that is up nor the month's spend", async () => {
	const account = cloreAccount();
	const { pass } = await pools(account);
	account.orders.push({ id: 77 } as never);
	const ended = (i: number, at: number): Row => machine(`${POOL}-old${i}`, { status: "terminated", enabled: false, rented_at: iso(at - HOUR), updated_at: iso(at), last_seen_at: iso(at), provider_order_id: String(1_000 + i) });
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })],
		worker_instances: [...Array.from({ length: 1_200 }, (_, i) => ended(i, NOW - 40 * 24 * HOUR)), ended(5_000, NOW - 2 * HOUR), machine(`${POOL}-up`)],
		mcp_jobs: [],
	};
	await pass(tables, NOW);
	assert.deepEqual([account.orders.length, account.cancelled], [1, []]);
	assert.equal(detailsOf(tables).spendUsd, "0.6", "five hours of one, one hour of the other");
});

test("a machine that was told to be quiet is up until that time is over, and what counts from its last report counts from then", async () => {
	const { linkPoolReplica, monthSpendUsd, newPoolLinkCode, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	const { pass } = await pools(account);
	account.orders.push({ id: 77 } as never);
	const silent = async (quietUntil: number) => {
		const tables: Tables = {
			ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })],
			worker_instances: [machine(`${POOL}-up`, { last_seen_at: iso(NOW - 5 * MIN), quiet_until: iso(quietUntil) })],
			mcp_jobs: [],
		};
		await pass(tables, NOW);
		return (detailsOf(tables).silent ?? "").includes(`${POOL}-up`);
	};
	assert.deepEqual([await silent(NOW + MIN), await silent(NOW - 2 * MIN)], [false, true]);
	const replica = (quietUntil: number) => machine(`${SALAD}-aaaaaaaa`, { control_token: "t", price_usd_per_hour: 1, rented_at: iso(NOW - HOUR), last_seen_at: iso(NOW - 35 * MIN), quiet_until: iso(quietUntil) });
	assert.deepEqual([monthSpendUsd([replica(NOW + MIN)] as never, NOW), monthSpendUsd([replica(NOW - 30 * MIN)] as never, NOW)], [1, 0.5]);
	// Back on the same computer: the half hour it ran counts. Gone for a day: retired as of then.
	const link = newPoolLinkCode();
	const salad = async (): Promise<Tables> => ({
		ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", group: "g", keep: "1", max: "1", replicas: "1", linkHash: link.hash, gpuUsdPerHour: "0.1" })],
		worker_instances: [replica(NOW - 30 * MIN)],
		mcp_jobs: [],
	});
	const back = await salad();
	await linkPoolReplica(workflowDb(back), link.code, "aaaaaaaa", NOW);
	assert.equal(back.worker_instances[0].rented_at, iso(NOW - 30 * MIN));
	const gone = await salad();
	await runWorkflowPools(workflowDb(gone), NOW + 24 * HOUR, { salad: saladCloud().api });
	assert.deepEqual([gone.worker_instances[0].status, gone.worker_instances[0].updated_at], ["terminated", iso(NOW - 30 * MIN)]);
	// A step's three hours without a machine count from then.
	const refusing = cloreAccount();
	refusing.answer = "refused";
	const { pass: without } = await pools(refusing);
	const ended = machine(`${POOL}-ended`, { status: "terminated", enabled: false, last_seen_at: iso(NOW - 3 * HOUR - 4 * MIN), quiet_until: iso(NOW - 3 * HOUR + MIN) });
	const waits: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1" })], worker_instances: [ended], mcp_jobs: [step("waits", POOL, { waitedMs: 4 * HOUR })] };
	await without(waits, NOW);
	assert.equal(waits.mcp_jobs[0].status, "pending");
	await without(waits, NOW + 2 * MIN);
	assert.match(String(waits.mcp_jobs[0].error), /came online within 3 hours/);
});

test("one agency's long line hides neither what runs there nor the steps of others", async () => {
	const account = cloreAccount();
	const { pass } = await pools(account);
	account.orders.push({ id: 77 } as never);
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", activeAt: String(NOW - HOUR) }), await sealedConnection("clore", { keep: "0", max: "1" }, { company: "co2" })],
		worker_instances: [machine(`${POOL}-a`)],
		mcp_jobs: [...Array.from({ length: 1_500 }, (_, i) => step(`line${i}`, POOL, { waitedMs: HOUR })), step("runs", POOL, { on: `${POOL}-a` }), step("other", POOL2)],
	};
	await pass(tables, NOW);
	assert.deepEqual(account.cancelled, [], "its machine works");
	assert.equal(tables.worker_instances.filter((m) => String(m.instance_id).startsWith(POOL2)).length, 1, "the other agency's step gets a machine");
});

test("a step's second try waits its own three hours, and nobody waits past the day its stamp is good for", async () => {
	const account = cloreAccount();
	account.answer = "refused";
	const { pass } = await pools(account);
	const DAY = 24 * HOUR;
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1" })],
		worker_instances: [],
		mcp_jobs: [
			step("again", POOL, { waitedMs: 5 * HOUR, args: { __requeuedAt: NOW - 10 * MIN } }),
			step("first", POOL, { waitedMs: 3 * HOUR }),
			step("over", POOL, { waitedMs: DAY, stampedAt: NOW - DAY - 1_000 }),
		],
	};
	await pass(tables, NOW);
	const [again, first, over] = tables.mcp_jobs;
	assert.equal(again.status, "pending");
	assert.match(String(first.error), /came online within 3 hours/);
	assert.match(String(over.error), /waited a day/);
	// A machine is up and works through its line: a step waits its turn, but not longer than a machine may take it.
	const busy: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })],
		worker_instances: [machine(`${POOL}-a`)],
		mcp_jobs: [step("turn", POOL, { waitedMs: 20 * HOUR, stampedAt: NOW - 20 * HOUR }), step("late", POOL, { waitedMs: DAY, stampedAt: NOW - DAY - 1_000 })],
	};
	account.orders.push({ id: 77 } as never);
	await pass(busy, NOW);
	assert.deepEqual(busy.mcp_jobs.map((j) => j.status), ["pending", "error"]);
});

test("after this site was away, steps wait for the machines that come back, not three hours from when they were made", async () => {
	const account = cloreAccount();
	const { pass } = await pools(account);
	account.orders.push({ id: 77 } as never);
	const away = { last_seen_at: iso(NOW - 10 * MIN) };
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })],
		worker_instances: [machine(`${POOL}-a`, away)],
		mcp_jobs: [step("s1", POOL, { waitedMs: 5 * HOUR })],
	};
	await pass(tables, NOW);
	assert.equal(tables.mcp_jobs[0].status, "pending");
});

test("steps left waiting for a connection that is gone end, but not at first sight", async () => {
	const account = cloreAccount();
	const { pass } = await pools(account);
	const gone = workflowPoolId("clore", "editor", "company", "co3");
	const tables: Tables = { ghl_workflow_backends: [], worker_instances: [], mcp_jobs: [step("s1", gone), step("old", gone, { waitedMs: 3 * HOUR }), step("space", "wf-hfspace-c-co3")] };
	await pass(tables, NOW);
	assert.deepEqual(tables.mcp_jobs.map((j) => j.status), ["pending", "error", "pending"], "a key that is being replaced is gone for a moment too");
	await pass(tables, NOW + MIN);
	assert.match(String(tables.mcp_jobs[0].error), /^Clore was disconnected before one of its machines took this step/);
	assert.equal(tables.mcp_jobs[2].status, "pending", "a Space's step is not this part's");
});

test("a machine that takes a step while it is being let go finishes it first", async () => {
	const account = cloreAccount();
	account.orders.push({ id: 77 } as never, { id: 78 } as never);
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })],
		worker_instances: [machine(`${POOL}-a`), machine(`${POOL}-b`, { provider_order_id: "78", rented_at: iso(NOW - HOUR) })],
		mcp_jobs: [],
	};
	const { pass } = await pools(account, {
		// Between the pass's look at the jobs and the cancel, its page takes one.
		before: (q) => {
			if (q.op === "update" && q.table === "worker_instances" && q.patch?.enabled === false && tables.mcp_jobs.length === 0) tables.mcp_jobs.push(step("late", POOL, { on: `${POOL}-b` }));
		},
	});
	await pass(tables, NOW);
	assert.deepEqual([account.cancelled, tables.worker_instances[1].enabled], [[], false], "off: it takes no other step");
	tables.mcp_jobs[0].status = "done";
	await pass(tables, NOW + 15_000);
	assert.deepEqual(account.cancelled, [78]);
});

test("a machine turned off that reports once more is not counted as rented for good", async () => {
	const account = cloreAccount();
	const { pass } = await pools(account);
	// Cancelled at Clore; its last report came after that and shows it as up again.
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", cap: "5" })],
		worker_instances: [machine(`${POOL}-a`, { enabled: false, status: "ready" })],
		mcp_jobs: [],
	};
	account.cancelFails = true;
	await pass(tables, NOW);
	assert.equal(tables.worker_instances[0].status, "terminated", "Clore no longer lists it");
	await pass(tables, NOW + 48 * HOUR);
	assert.equal(detailsOf(tables).note, undefined, "no cap reached by a machine that is gone");
});

test("a Clore key of another account: the machines rented with the earlier one are ended, or named", async () => {
	const { leaveCloreAccount } = await import("../integrations/highlevel-workflows/pool");
	const world = async () => ({
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1", keyMark: "earlier" })],
		worker_instances: [machine(`${POOL}-a`), machine(`${POOL}-lost`, { provider_order_id: "78", enabled: false })],
		mcp_jobs: [],
	}) as Tables;
	const [old, other] = [cloreAccount(), cloreAccount()];
	old.orders.push({ id: 77 } as never, { id: 78 } as never);
	const deps = { clore: (key: string) => (key === "new-key" ? other.client : old.client), cancelClore: cancelIn(old) } as never;

	// Another key of the same account: nothing changes hands.
	const same = await world();
	await leaveCloreAccount(workflowDb(same), CO1, "same-account-key", deps, NOW);
	assert.deepEqual([old.live(), same.worker_instances[0].status], [[77, 78], "ready"]);

	// Another account: ended with the old key, before it is thrown away.
	const moved = await world();
	await leaveCloreAccount(workflowDb(moved), CO1, "new-key", deps, NOW);
	assert.deepEqual([old.live(), moved.worker_instances.map((m) => m.status)], [[], ["terminated", "terminated"]]);

	// Clore does not say what the new key's account has: the key is not replaced on a guess.
	other.listFails = true;
	await assert.rejects(leaveCloreAccount(workflowDb(await world()), CO1, "new-key", deps, NOW), /502/);
	other.listFails = false;

	// The old key works no more, or the key was changed in the person's own settings: the page names the orders.
	const linked = await world();
	const { pass } = await pools(other);
	await pass(linked, NOW);
	assert.match(detailsOf(linked).otherAccountNote, /sign in to that Clore account and end orders #77, #78\.$/);
	assert.deepEqual(linked.worker_instances.slice(0, 2).map((m) => m.status), ["terminated", "terminated"]);
	assert.equal(other.orders.length, 1, "and this account rents its own");
	assert.deepEqual(other.cancelled, []);
	await pass(linked, NOW + 29 * 24 * HOUR);
	assert.ok(detailsOf(linked).otherAccountNote);
	await pass(linked, NOW + 31 * 24 * HOUR);
	assert.equal(detailsOf(linked).otherAccountNote, undefined, "told for a month");

	// While Clore does not list the new key's orders, nothing is rented or cancelled; steps do not wait for ever.
	const unlisted = cloreAccount();
	unlisted.listFails = true;
	const silent = await world();
	silent.mcp_jobs = [step("old", POOL, { waitedMs: 3 * HOUR }), step("young", POOL)];
	await (await pools(unlisted)).pass(silent, NOW);
	assert.match(detailsOf(silent).note, /did not list the orders of the key that was connected last/);
	assert.deepEqual([silent.worker_instances[0].status, unlisted.orders, unlisted.cancelled], ["ready", [], []]);
	assert.deepEqual(silent.mcp_jobs.map((j) => j.status), ["error", "pending"]);
});

test("an order whose number never came back is ended with the earlier key too, or named by its server", async () => {
	const { leaveCloreAccount } = await import("../integrations/highlevel-workflows/pool");
	/** Clore made the order and its answer was lost. */
	const unsaid = (agoMs: number) => machine(`${POOL}-a`, { status: "provisioning", provider_order_id: null, provider_server_id: "11", rented_at: iso(NOW - agoMs), last_seen_at: iso(0) });
	const world = async (agoMs: number) => ({ ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", keyMark: "earlier" })], worker_instances: [unsaid(agoMs)], mcp_jobs: [] }) as Tables;
	const [old, other] = [cloreAccount(), cloreAccount()];
	old.orders.push({ id: 500, server: 11 } as never);
	const replaced = await world(MIN);
	await leaveCloreAccount(workflowDb(replaced), CO1, "new-key", { clore: () => other.client, cancelClore: cancelIn(old) } as never, NOW);
	assert.deepEqual([old.live(), replaced.worker_instances[0].status], [[], "terminated"]);

	const linked = await world(HOUR);
	await (await pools(other)).pass(linked, NOW);
	assert.match(detailsOf(linked).otherAccountNote, /end order on server 11\.$/);
	assert.equal(linked.worker_instances[0].status, "terminated");
});

test("an order that Clore does not list a few minutes after it was made is neither another account's nor gone", async () => {
	const { cancelPoolClore, ORDER_LISTED_MS } = await import("../integrations/highlevel-workflows/pool");
	const account = cloreAccount();
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1", keyMark: "earlier" })], worker_instances: [machine(`${POOL}-a`, { rented_at: iso(NOW - 2 * MIN) })], mcp_jobs: [] };
	const { pass } = await pools(account);
	await pass(tables, NOW);
	assert.deepEqual([tables.worker_instances[0].status, detailsOf(tables).otherAccountNote, detailsOf(tables).keyMark, account.orders.length], ["ready", undefined, "earlier", 0], "it is looked at again, and none is rented beside it");
	await pass(tables, NOW + ORDER_LISTED_MS);
	assert.match(detailsOf(tables).otherAccountNote, /end order #77\.$/);

	account.cancelFails = true;
	const young: Tables = { worker_instances: [machine(`${POOL}-b`, { rented_at: iso(NOW - 2 * MIN) })] };
	const cancel = (now: number) => cancelPoolClore(workflowDb(young), young.worker_instances[0] as never, "k", account.client, now);
	assert.deepEqual([await cancel(NOW), young.worker_instances[0].status !== "terminated"], [false, true], "Clore took no cancel, so it may be billed");
	assert.deepEqual([await cancel(NOW + ORDER_LISTED_MS), young.worker_instances[0].status], [true, "terminated"]);
});

test("the same key saved again, and a connection from before keys were marked, say nothing about another account", async () => {
	const { keyMark } = await import("../integrations/highlevel-workflows/pool");
	// Clore ended the order (an empty balance, the host gone), and its row is not retired yet.
	for (const [details, saveAgain] of [[{ keyMark: keyMark(NEW_KEY) }, true], [{}, true], [{}, false]] as Array<[Record<string, string>, boolean]>) {
		const account = cloreAccount();
		const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", ...details }, { key: NEW_KEY })], worker_instances: [machine(`${POOL}-a`)], mcp_jobs: [] };
		const { deps, pass } = await pools(account);
		if (saveAgain) assert.equal(await saveKey(tables, "clore", { apiKey: NEW_KEY }, { deps }), null);
		await pass(tables, NOW);
		assert.deepEqual([detailsOf(tables).otherAccountNote, detailsOf(tables).keyMark], [undefined, keyMark(NEW_KEY)]);
	}
});

test("a machine that is turned off and still reports keeps no step waiting past the three hours", async () => {
	const account = cloreAccount();
	account.orders.push({ id: 77 } as never);
	account.cancelFails = true;
	account.answer = "refused";
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1" })],
		worker_instances: [machine(`${POOL}-off`, { enabled: false, notes: "cancel not confirmed: Clore /cancel_order → 401" })],
		mcp_jobs: [step("s1", POOL, { waitedMs: 3 * HOUR + MIN })],
	};
	await (await pools(account)).pass(tables, NOW);
	assert.equal(tables.mcp_jobs[0].status, "error");
	assert.match(String(tables.mcp_jobs[0].error), /came online within 3 hours/);
});

/** SaladCloud's groups in memory. */
function saladCloud() {
	const cloud = {
		groups: new Map<string, { replicas: number; running: boolean }>(),
		calls: [] as string[],
		fails: new Set<string>(),
		api: ((_key: string, organization: string, project: string) => {
			const did = (what: string, group: string) => {
				cloud.calls.push(`${what} ${organization}/${project}/${group}`);
				if (cloud.fails.has(what)) throw new Error("SaladCloud: HTTP 503");
			};
			const at = (group: string) => `${organization}/${project}/${group}`;
			return {
				getGroup: async (group: string) => {
					const g = cloud.groups.get(at(group));
					return g ? { replicas: g.replicas, current_state: { status: g.running ? "running" : "stopped" } } : null;
				},
				setReplicas: async (group: string, n: number) => {
					did(`replicas ${n}`, group);
					const g = cloud.groups.get(at(group));
					if (g) g.replicas = n;
				},
				start: async (group: string) => {
					did("start", group);
					const g = cloud.groups.get(at(group));
					if (g) g.running = true;
				},
				stop: async (group: string) => {
					did("stop", group);
					const g = cloud.groups.get(at(group));
					if (g) g.running = false;
				},
				remove: async (group: string) => {
					did("remove", group);
					cloud.groups.delete(at(group));
				},
			};
		}) as never,
	};
	return cloud;
}

test("SaladCloud: a start that failed is tried again, and the page says why", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const cloud = saladCloud();
	cloud.groups.set("acme/default/g", { replicas: 0, running: false });
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", group: "g", keep: "0", max: "1", replicas: "0" })], worker_instances: [], mcp_jobs: [step("s1", SALAD)] };
	const pass = (now: number) => runWorkflowPools(workflowDb(tables), now, { salad: cloud.api });
	cloud.fails.add("start");
	await pass(NOW);
	assert.match(detailsOf(tables).rentError, /HTTP 503/);
	cloud.fails.clear();
	await pass(NOW + 15_000);
	assert.deepEqual([cloud.groups.get("acme/default/g"), detailsOf(tables).rentError, detailsOf(tables).replicas], [{ replicas: 1, running: true }, undefined, "1"]);
	// A start whose answer was lost did start it.
	Object.assign(detailsOf(tables), { replicas: "0" });
	cloud.fails.add("start");
	await pass(NOW + 30_000);
	assert.equal(detailsOf(tables).rentError, undefined);
});

test("SaladCloud: a group is made smaller when no replica runs a job, or after an hour of waiting for that", async () => {
	const { runWorkflowPools, SHRINK_WAIT_MS } = await import("../integrations/highlevel-workflows/pool");
	const cloud = saladCloud();
	cloud.groups.set("acme/default/g", { replicas: 3, running: true });
	const replica = (n: number) => machine(`${SALAD}-replica0000000${n}`);
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", group: "g", keep: "1", max: "1", replicas: "3" })],
		worker_instances: [replica(1), replica(2), replica(3)],
		mcp_jobs: [step("runs", SALAD, { on: String(replica(1).instance_id) })],
	};
	const pass = async (now: number) => {
		for (const m of tables.worker_instances) m.last_seen_at = iso(now - 1_000);
		await runWorkflowPools(workflowDb(tables), now, { salad: cloud.api });
	};
	await pass(NOW);
	await pass(NOW + SHRINK_WAIT_MS - 1_000);
	assert.deepEqual(cloud.calls, []);
	await pass(NOW + SHRINK_WAIT_MS);
	assert.deepEqual(cloud.calls, ["replicas 1 acme/default/g"], "two that nobody needs are not billed for as long as there is work");
	assert.equal(detailsOf(tables).smallerSince, undefined);
	// The hour is counted anew the next time.
	Object.assign(detailsOf(tables), { replicas: "2" });
	await pass(NOW + 5 * HOUR);
	assert.equal(cloud.calls.length, 1);
	tables.mcp_jobs[0].status = "done";
	await pass(NOW + 5 * HOUR + 15_000);
	assert.equal(cloud.calls.length, 2, "at once when nothing runs");
});

test("SaladCloud: the month's spend counts a replica while it ran, wherever it was moved to", async () => {
	const { linkPoolReplica, monthSpendUsd, newPoolLinkCode, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const quiet = machine(`${SALAD}-aaaaaaaa`, { control_token: "t", rented_at: iso(NOW - 10 * HOUR), last_seen_at: iso(NOW - 8 * HOUR) });
	assert.equal(monthSpendUsd([quiet] as never, NOW), 0.2, "two hours, not ten");
	assert.equal(monthSpendUsd([{ ...quiet, last_seen_at: "1970-01-01T00:00:00Z" }] as never, NOW), 0.3, "never reported: the three hours a start may take");
	// It comes back on the same computer after six hours: what it ran counts, the time it was away does not.
	const link = newPoolLinkCode();
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", group: "g", keep: "1", max: "1", replicas: "1", linkHash: link.hash, gpuUsdPerHour: "0.1" })],
		worker_instances: [quiet],
		mcp_jobs: [],
	};
	const linked = await linkPoolReplica(workflowDb(tables), link.code, "aaaaaaaa", NOW);
	assert.equal(linked?.instanceId, `${SALAD}-aaaaaaaa`);
	Object.assign(tables.worker_instances[0], { status: "ready", last_seen_at: iso(NOW + HOUR) });
	assert.equal(monthSpendUsd(tables.worker_instances as never, NOW + HOUR), 0.3);
	// A replica that was moved: the old row stays for a day, and hides nothing of the pool's size.
	tables.worker_instances.push(machine(`${SALAD}-bbbbbbbb`, { rented_at: iso(NOW), last_seen_at: iso(NOW + HOUR) }));
	tables.worker_instances[0].last_seen_at = iso(NOW - HOUR);
	const cloud = saladCloud();
	await runWorkflowPools(workflowDb(tables), NOW + HOUR, { salad: cloud.api });
	assert.deepEqual(cloud.calls, []);
	await runWorkflowPools(workflowDb(tables), NOW + 24 * HOUR, { salad: cloud.api });
	assert.deepEqual([tables.worker_instances[0].status, tables.worker_instances[0].updated_at], ["terminated", iso(NOW - HOUR)], "retired as of its last report");
});

test("SaladCloud: another organization or project ends the groups of the earlier one, or names them", async () => {
	const { leaveSaladProject } = await import("../integrations/highlevel-workflows/pool");
	const world = async () => ({
		ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", project: "one", group: "g", mediaGroup: "g-media", keep: "1", max: "1" })],
		worker_instances: [machine(`${SALAD}-aaaaaaaa`), machine(`${SALAD_MEDIA}-bbbbbbbb`)],
	}) as Tables;
	const cloud = saladCloud();
	for (const group of ["g", "g-media"]) cloud.groups.set(`acme/one/${group}`, { replicas: 1, running: true });
	assert.deepEqual(await leaveSaladProject(workflowDb(await world()), CO1, { organization: "acme", project: "one" }, { salad: cloud.api }, NOW), {});
	assert.equal(cloud.groups.size, 2, "the same place: its groups are made anew there");
	const tables = await world();
	assert.deepEqual(await leaveSaladProject(workflowDb(tables), CO1, { organization: "acme", project: "two" }, { salad: cloud.api }, NOW), {});
	assert.deepEqual([cloud.groups.size, tables.worker_instances.map((m) => m.status)], [0, ["terminated", "terminated"]]);
	cloud.fails.add("remove");
	const left = await leaveSaladProject(workflowDb(await world()), CO1, { organization: "other", project: "one" }, { salad: cloud.api }, NOW);
	assert.match(left.otherAccountNote, /open project one of organization acme in SaladCloud's portal and delete g, g-media\.$/);
	assert.equal(left.otherAccountAt, String(NOW));
	assert.deepEqual(await leaveSaladProject(workflowDb({ ghl_workflow_backends: [] }), CO1, { organization: "acme", project: "one" }, { salad: cloud.api }, NOW), {}, "nothing connected before");
});

test("AI images and video: a registry that does not answer closes no pool", async () => {
	const { imagePullable, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const MEDIA = workflowPoolId("clore", "media", "company", "co1");
	const account = cloreAccount();
	account.orders.push({ id: 77 } as never);
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", mediaKeep: "1", mediaMax: "1" })],
		worker_instances: [machine(`${MEDIA}-a`)],
		mcp_jobs: [step("s1", MEDIA)],
	};
	const pass = (ready: boolean | null) =>
		runWorkflowPools(workflowDb(tables), NOW, { rentClore: async () => assert.fail("rented"), cancelClore: cancelIn(account), clore: () => account.client, mediaReady: async () => ready } as never);
	await pass(null);
	assert.deepEqual([account.cancelled, tables.mcp_jobs[0].status, detailsOf(tables).mediaNote], [[], "pending", undefined]);
	await pass(false);
	assert.deepEqual([account.cancelled, detailsOf(tables).mediaNote], [[77], "AI images and video on these machines wait for our media image to be published; nothing is rented for them yet."]);

	const answers = (status: number) => (async () => new Response(JSON.stringify({ token: "t" }), { status })) as never;
	const image = "ghcr.io/acme/private-box:latest";
	assert.equal(await imagePullable(image, answers(503), NOW), null, "nobody could say");
	assert.equal(await imagePullable(image, answers(200), NOW), true);
	assert.equal(await imagePullable(image, answers(429), NOW + HOUR), true, "its last answer stands");
	assert.equal(await imagePullable(image, answers(403), NOW + 2 * HOUR), false);
});

test("a Clore that does not answer one agency holds up its pool only", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const rented: string[] = [];
	let answer: (() => void) | undefined;
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" }), await sealedConnection("clore", { keep: "1", max: "1" }, { company: "co2" })],
		worker_instances: [],
		mcp_jobs: [],
	};
	const run = runWorkflowPools(workflowDb(tables), NOW, {
		rentClore: async (_db: unknown, o: { pool: string }) => {
			if (o.pool === POOL) await new Promise<void>((done) => (answer = done));
			rented.push(o.pool);
			return { instanceId: `${o.pool}-new` };
		},
	} as never);
	while (!answer || rented.length === 0) await new Promise((done) => setTimeout(done, 1));
	assert.deepEqual(rented, [POOL2]);
	answer();
	await run;
	const { CloreClient } = await import("../lib/fleet/providers/clore");
	let limit: AbortSignal | null | undefined;
	const real = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		limit = init?.signal;
		return new Response(JSON.stringify({ code: 0, orders: [] }));
	}) as never;
	try {
		await new CloreClient("k").myOrders();
	} finally {
		globalThis.fetch = real;
	}
	assert.ok(limit instanceof AbortSignal, "no request to Clore waits for ever");
});

test("an answer of Clore's with no list of orders is not a list with none, unless Clore says that all is well", async () => {
	const { CloreClient } = await import("../lib/fleet/providers/clore");
	const real = globalThis.fetch;
	const ordersOf = async (answer: unknown) => {
		globalThis.fetch = (async () => new Response(typeof answer === "string" ? answer : JSON.stringify(answer))) as never;
		try {
			return await new CloreClient("k").myOrders();
		} finally {
			globalThis.fetch = real;
		}
	};
	// Machines missing from the list are taken as ended, or as another account's.
	for (const odd of ["<html>busy</html>", { ok: true }, {}, [], { orders: null }, { orders: "later" }]) await assert.rejects(ordersOf(odd), /no readable answer/, JSON.stringify(odd));
	assert.deepEqual(await ordersOf({ code: 0 }), []);
	assert.deepEqual(await ordersOf({ code: 0, orders: [] }), []);
	assert.deepEqual((await ordersOf({ orders: [{ id: 7 }] })).map((o) => o.id), [7]);
});

test("which of Clore's answers to an order say that nothing was rented", async () => {
	const { CloreClient, cloreRefusedOrder } = await import("../lib/fleet/providers/clore");
	const real = globalThis.fetch;
	const order = { id: 1, image: "i", command: "c", sshPassword: "abcdefgh12345678", currency: "CLORE-Blockchain" };
	const refused = async (answer: () => Response) => {
		globalThis.fetch = (async () => answer()) as never;
		try {
			await new CloreClient("k").createOrder(order);
		} catch (e) {
			return cloreRefusedOrder(e);
		} finally {
			globalThis.fetch = real;
		}
	};
	// Only a refusal is sure. After anything else the order may be there, and is billed.
	assert.equal(await refused(() => Response.json({ code: 6, error: "not enough balance" })), true);
	assert.equal(await refused(() => new Response("no", { status: 400 })), true);
	assert.equal(await refused(() => Response.json({ code: 1 })), false, "Clore's own database failed");
	assert.equal(await refused(() => new Response("no", { status: 502 })), false);
	assert.equal(await refused(() => { throw new Error("no answer"); }), false);
});

// ── Connecting, replacing and removing a key, as the settings page and /admin save it ───────────────────────────────

const CLORE_OK = (async () => Response.json({ code: 0, wallets: [] })) as unknown as typeof fetch;
const NEW_KEY = "the-new-clore-key-1";

/** One save. Answers what the person reads, or null. */
async function saveKey(tables: Tables, provider: "clore" | "salad" | "huggingface", values: Row | null, over: { deps?: object; fetch?: typeof fetch; hooks?: DbHooks } = {}): Promise<string | null> {
	const { saveScopeBackend } = await import("../integrations/highlevel-workflows/settings");
	return withWorkerImage(() => saveScopeBackend(workflowDb(tables, over.hooks), { scope: CO1, name: null }, provider, values, BOB, over.fetch ?? CLORE_OK, null, over.deps as never));
}

test("without WORKER_TOKEN_SECRET no key of rented machines is saved, but a Hugging Face account is, and its token is replaced: steps keep files there", async () => {
	const asked: string[] = [];
	const provider = (async (url: string, init?: RequestInit) => {
		asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
		return Response.json({ name: "acme", isPro: true, auth: { accessToken: { role: "write" } } });
	}) as unknown as typeof fetch;
	const earlier = await sealedConnection("huggingface", { space: "acme/earlier" }, { status: "needs_reconnect" });
	const tables: Tables = { ghl_workflow_backends: [earlier], worker_instances: [] };
	const secret = process.env.WORKER_TOKEN_SECRET;
	delete process.env.WORKER_TOKEN_SECRET;
	try {
		for (const [name, values] of [["clore", { apiKey: NEW_KEY }], ["salad", { apiKey: "salad-key-1", organization: "acme" }]] as const) {
			assert.equal(await saveKey(tables, name, values, { fetch: provider }), "The key was not saved. No machine can work for this site until its owner sets WORKER_TOKEN_SECRET (a long random string).", name);
		}
		assert.deepEqual([asked, tables.ghl_workflow_backends.length], [[], 1], "nobody was asked and nothing is kept");
		assert.equal(await saveKey(tables, "huggingface", { token: "hf_abcdefghijklmnopqrstuvwxyz012345" }, { fetch: provider }), null);
	} finally {
		process.env.WORKER_TOKEN_SECRET = secret;
	}
	assert.deepEqual([tables.ghl_workflow_backends.length, tables.ghl_workflow_backends[0].status, detailsOf(tables).space], [1, "ok", "acme/action-editor-workflows"]);
});

test("an agency has one Clore account and may have several named keys of others; this site's own can be several of each it may be of", async () => {
	const { namedScope } = await import("../integrations/highlevel-workflows/settings");
	const { HOUSE_SCOPE } = await import("../integrations/highlevel-workflows/backend-store");
	const added = async (scope: typeof CO1 | typeof HOUSE_SCOPE, provider: string) => {
		const target = await namedScope(workflowDb({ ghl_workflow_backends: [] }), scope, provider as never, { name: "Second", values: { apiKey: "x" } });
		return "error" in target ? target.error : target.scope.id.replace(/[a-z0-9]{10}$/, "KEY");
	};
	const NO = "Only Claude, OpenAI, Gemini and Hugging Face keys can have names.";
	assert.deepEqual([await added(CO1, "clore"), await added(CO1, "salad"), await added(CO1, "huggingface"), await added(CO1, "anthropic")], [NO, NO, "co1~KEY", "co1~KEY"]);
	assert.deepEqual([await added(HOUSE_SCOPE, "clore"), await added(HOUSE_SCOPE, "salad"), await added(HOUSE_SCOPE, "huggingface")], ["house~KEY", NO, "house~KEY"]);
});

test("another Clore key: the sizes, the cap and the notes stay, and what is rented in the other account ends first", async () => {
	const [old, other] = [cloreAccount(), cloreAccount()];
	old.orders.push({ id: 77 } as never);
	const deps = { clore: (key: string) => (key === NEW_KEY ? other.client : old.client), cancelClore: cancelIn(old) };
	const chosen = { keep: "0", max: "4", mediaKeep: "0", mediaMax: "0", cap: "25" };
	const says = { spendUsd: "7.5", spendMonth: "2026-12", otherAccountNote: "End order #5 there.", otherAccountAt: String(NOW) };
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("clore", { ...chosen, ...says, keyMark: "earlier", rentError: "not enough balance", rentTriedAt: String(NOW), claimedAt: "1" })],
		worker_instances: [machine(`${POOL}-a`)],
	};

	// Clore does not say what the new key's account has: nothing is saved on a guess.
	other.listFails = true;
	const was = structuredClone(tables);
	assert.match(String(await saveKey(tables, "clore", { apiKey: NEW_KEY }, { deps })), /^The key was not saved: .*502\)\. Try again in a minute\.$/);
	assert.deepEqual([tables, old.live()], [was, [77]]);
	other.listFails = false;

	assert.equal(await saveKey(tables, "clore", { apiKey: NEW_KEY }, { deps }), null);
	// The mark of the earlier key stays until a pass has looked where the machines are.
	assert.deepEqual(detailsOf(tables), { ...chosen, ...says, keyMark: "earlier" }, "what upkeep found out with the earlier key goes with it");
	assert.deepEqual([old.live(), tables.worker_instances[0].status, tables.ghl_workflow_backends[0].hint], [[], "terminated", "…ey-1"]);
	// What is typed counts. An empty cap is none; any other empty field is not an answer.
	assert.equal(await saveKey(tables, "clore", { apiKey: NEW_KEY, keep: "1", max: "", cap: "" }, { deps }), null);
	const { cap: _none, ...kept } = chosen;
	assert.deepEqual(detailsOf(tables), { ...kept, keep: "1", ...says, keyMark: "earlier" });
	assert.match(String(await saveKey(tables, "clore", { apiKey: NEW_KEY, keep: "5" }, { deps })), /not below Keep ready/);
	// The first key of a scope starts at the usual sizes.
	const first: Tables = { ghl_workflow_backends: [], worker_instances: [] };
	assert.equal(await saveKey(first, "clore", { apiKey: NEW_KEY }), null);
	assert.deepEqual(detailsOf(first), { keep: "1", max: "2", mediaKeep: "0", mediaMax: "1" });
});

test("a Clore key replaced while a machine is rented with the earlier one: that machine is given back", async () => {
	const [old, other] = [cloreAccount(), cloreAccount()];
	const { keyMark, rentPoolClore, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const clore = (key: string) => (key === NEW_KEY ? other.client : old.client);
	const deps = {
		clore,
		rentClore: (db: never, o: { apiKey: string }) => rentPoolClore(db, { ...o, client: clore(o.apiKey) } as never),
		cancelClore: (db: never, m: never, key: string, _c: unknown, now: number) => cancelIn(key === NEW_KEY ? other : old)(db, m, key, _c, now),
		mediaReady: async () => true,
	};
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })], worker_instances: [], mcp_jobs: [] };
	old.whileRenting = () => saveKey(tables, "clore", { apiKey: NEW_KEY }, { deps });
	const pass = (now: number) => withWorkerImage(() => runWorkflowPools(workflowDb(tables), now, deps as never));
	await pass(NOW);
	assert.deepEqual([old.orders.length, old.live(), other.orders.length], [1, [], 0]);
	assert.deepEqual(detailsOf(tables), { keep: "1", max: "1", mediaKeep: "0", mediaMax: "1", spendUsd: "0", spendMonth: new Date(NOW).toISOString().slice(0, 7), keyMark: keyMark("clore-key") }, "nothing the pass finds out after that is written to the new connection");
	await pass(NOW + 15_000);
	assert.deepEqual([old.orders.length, other.live().length], [1, 1], "the next pass rents with the new key");
});

test("a key replaced at any moment of a pass: the pass ends, and does nothing more with what it had read", async () => {
	const { rentPoolClore, runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	/** One pass, during which the key is replaced before the first query that `when` picks. */
	const race = async (when: (q: Query, tables: Tables) => boolean, details: Record<string, string>, values: Row = {}, machines: Row[] = []) => {
		const [old, other] = [cloreAccount(), cloreAccount()];
		const account = (key: string) => (key === NEW_KEY ? other : old);
		const deps = {
			clore: (key: string) => account(key).client,
			rentClore: (db: never, o: { apiKey: string }) => rentPoolClore(db, { ...o, client: account(o.apiKey).client } as never),
			cancelClore: (db: never, m: never, key: string, c: unknown, now: number) => cancelIn(account(key))(db, m, key, c, now),
			mediaReady: async () => true,
		};
		const connection = await sealedConnection("clore", details, details.closing ? { status: "needs_reconnect" } : {});
		const tables: Tables = { ghl_workflow_backends: [connection], worker_instances: machines, mcp_jobs: [step("s1", POOL)] };
		let saved = false;
		const before = async (q: Query) => {
			if (saved || !when(q, tables)) return;
			saved = true;
			assert.equal(await saveKey(tables, "clore", { apiKey: NEW_KEY, ...values }, { deps }), null);
		};
		await withWorkerImage(() => runWorkflowPools(workflowDb(tables, { before }), NOW, deps as never));
		assert.ok(saved);
		return { rented: [old.orders.length, other.orders.length], tables };
	};
	// The earlier connection had reached its cap, and the new one has a higher one.
	const ended = machine(`${POOL}-gone`, { status: "terminated", enabled: false, provider_order_id: null });
	const { tables } = await race((q) => q.table === "worker_instances", { keep: "0", max: "1", cap: "0.1" }, { cap: "50" }, [ended]);
	assert.deepEqual([tables.mcp_jobs[0].status, detailsOf(tables).note], ["pending", undefined], "no step fails by a cap that is gone");
	// Just before a machine is rented: `spendUsd` is what the pass writes before that.
	const late = await race((q, t) => q.table === "ghl_workflow_backends" && q.op === "select" && detailsOf(t).spendUsd !== undefined, { keep: "1", max: "1" });
	assert.deepEqual([late.rented, detailsOf(late.tables).claimedAt], [[0, 0], undefined], "nothing is rented with the earlier key");
	// Read as being closed, and connected again since.
	const again = await race((q) => q.table === "mcp_jobs" && q.op === "update", { keep: "1", max: "1", closing: "1" });
	assert.deepEqual([again.tables.ghl_workflow_backends[0]?.status, detailsOf(again.tables).closing], ["ok", undefined], "it is not closed again");
});

test("orders of another account are let go of only once the page names them", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "0", max: "1", keyMark: "earlier" })], worker_instances: [machine(`${POOL}-a`)], mcp_jobs: [] };
	// Disconnected while this key's account is asked what it has: the note can no longer be written.
	const myOrders = async () => {
		Object.assign(tables.ghl_workflow_backends[0], { status: "needs_reconnect", details: { ...detailsOf(tables), closing: "1" } });
		return [];
	};
	const said = await warningsOf(() => withWorkerImage(() => runWorkflowPools(workflowDb(tables), NOW, { clore: () => ({ myOrders }) } as never)));
	assert.match(said.join(), /the connection was changed meanwhile/);
	assert.deepEqual([tables.worker_instances[0].status, detailsOf(tables).otherAccountNote], ["ready", undefined]);
});

/** SaladCloud over HTTP, for the save itself. `reach`: the organizations each key may use. */
function saladHttp(cloud: ReturnType<typeof saladCloud>, reach: Record<string, string[]>): typeof fetch {
	return (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
		const [, organization, project, name] = /organizations\/([^/]+)(?:\/projects\/([^/]+)\/containers(?:\/([^/]+))?)?/.exec(url) as string[];
		if (!(reach[init.headers["Salad-Api-Key"]] ?? []).includes(organization)) return Response.json({ title: "Forbidden" }, { status: 403 });
		if (url.endsWith("/gpu-classes")) return Response.json({ items: [{ id: "a", name: "RTX 3070 (8 GB)", prices: [{ priority: "low", price: "0.05" }] }] });
		if (init.method === "POST") {
			const group = JSON.parse(String(init.body)) as { name: string; replicas: number };
			cloud.calls.push(`create ${organization}/${project}/${group.name}`);
			if (cloud.fails.has("create")) return Response.json({ title: "No capacity" }, { status: 503 });
			cloud.groups.set(`${organization}/${project}/${group.name}`, { replicas: group.replicas, running: group.replicas > 0 });
			if (cloud.fails.has("the answer to create")) throw new Error("The operation was aborted due to timeout");
			return Response.json(group, { status: 201 });
		}
		assert.equal(init.method, "DELETE");
		cloud.calls.push(`remove ${organization}/${project}/${name}`);
		if (cloud.fails.has(`remove ${organization}/${project}/${name}`)) return Response.json({ title: "Try again later" }, { status: 503 });
		return new Response(null, { status: cloud.groups.delete(`${organization}/${project}/${name}`) ? 202 : 404 });
	}) as unknown as typeof fetch;
}

test("SaladCloud connected again: a wrong name costs nobody the machines they have, and nothing is left running elsewhere", async () => {
	const { saladGroupName } = await import("../integrations/highlevel-workflows/pool");
	const [g, media] = [saladGroupName(CO1), saladGroupName(CO1, "media")];
	const [oldKey, newKey] = ["salad-key", "the-new-salad-key-1"];
	const world = async () => {
		const cloud = saladCloud();
		for (const group of [g, media]) cloud.groups.set(`acme/one/${group}`, { replicas: 2, running: true });
		const tables: Tables = {
			ghl_workflow_backends: [
				await sealedConnection("salad", { organization: "acme", project: "one", group: g, replicas: "2", linkHash: "h1", mediaGroup: media, mediaReplicas: "2", mediaLinkHash: "h2", keep: "2", max: "3", mediaKeep: "0", mediaMax: "2", cap: "40" }),
			],
			worker_instances: [machine(`${SALAD}-aaaaaaaa`), machine(`${SALAD_MEDIA}-bbbbbbbb`)],
		};
		return { cloud, tables, fetch: saladHttp(cloud, { [oldKey]: ["acme"], [newKey]: ["acme", "other"] }) };
	};
	const groups = (cloud: ReturnType<typeof saladCloud>) => [...cloud.groups.keys()].sort();

	// A name the key does not reach. SaladCloud's keys cannot be checked before.
	const typo = await world();
	const was = structuredClone(typo.tables);
	assert.equal(await saveKey(typo.tables, "salad", { apiKey: newKey, organization: "acmee" }, typo), "SaladCloud: Forbidden");
	assert.deepEqual([typo.tables, groups(typo.cloud)], [was, [`acme/one/${g}`, `acme/one/${media}`].sort()]);

	// The same place: the project, the sizes and the cap stay, and both groups are made anew.
	const same = await world();
	assert.equal(await saveKey(same.tables, "salad", { apiKey: newKey, organization: "acme" }, same), null);
	assert.deepEqual(groups(same.cloud), [`acme/one/${g}`]);
	const { linkHash, ...now } = detailsOf(same.tables);
	assert.match(linkHash, /^[0-9a-f]{64}$/);
	assert.deepEqual(now, { organization: "acme", project: "one", keep: "2", max: "3", mediaKeep: "0", mediaMax: "2", cap: "40", group: g, gpu: "RTX 3070 (8 GB)", gpuUsdPerHour: "0.05", replicas: "2" });

	// A media group that SaladCloud did not delete is still looked after.
	const stays = await world();
	stays.cloud.fails.add(`remove acme/one/${media}`);
	assert.equal(await saveKey(stays.tables, "salad", { apiKey: newKey, organization: "acme" }, stays), null);
	assert.deepEqual([detailsOf(stays.tables).mediaGroup, detailsOf(stays.tables).mediaReplicas, detailsOf(stays.tables).mediaLinkHash], [media, "2", "h2"]);

	// Another organization: the new group first, then the earlier ones go, with the key that reaches them.
	const moved = await world();
	assert.equal(await saveKey(moved.tables, "salad", { apiKey: newKey, organization: "other", project: "two" }, moved), null);
	assert.deepEqual([groups(moved.cloud), moved.tables.worker_instances.map((m) => m.status)], [[`other/two/${g}`], ["terminated", "terminated"]]);
	assert.ok(moved.cloud.calls.indexOf(`create other/two/${g}`) < moved.cloud.calls.indexOf(`remove acme/one/${g}`), moved.cloud.calls.join("\n"));
	assert.deepEqual([detailsOf(moved.tables).mediaGroup, detailsOf(moved.tables).otherAccountNote], [undefined, undefined]);

	// One of the earlier ones that SaladCloud did not delete is named.
	const left = await world();
	left.cloud.fails.add(`remove acme/one/${g}`);
	assert.equal(await saveKey(left.tables, "salad", { apiKey: newKey, organization: "other" }, left), null);
	assert.match(detailsOf(left.tables).otherAccountNote, /open project one of organization acme/);
	assert.deepEqual(groups(left.cloud), [`acme/one/${g}`, `other/one/${g}`]);

	// The connection could not be saved: the group made for it goes again.
	const unsaved = await world();
	const problem = await saveKey(unsaved.tables, "salad", { apiKey: newKey, organization: "other" }, { ...unsaved, hooks: { fail: (q) => q.table === "ghl_workflow_backends" && q.op === "update" && "the database is away" } });
	assert.equal(problem, "the database is away");
	assert.ok(!groups(unsaved.cloud).includes(`other/one/${g}`), groups(unsaved.cloud).join());
	const unread = await world();
	const hidden = await saveKey(unread.tables, "salad", { apiKey: newKey, organization: "other" }, { ...unread, hooks: { fail: (q) => q.table === "worker_instances" && "the database is away" } });
	assert.match(String(hidden), /^The key was not saved: .*the database is away\)/);
	assert.ok(!groups(unread.cloud).includes(`other/one/${g}`), groups(unread.cloud).join());
});

test("SaladCloud: a group whose making was not answered is deleted, and one that could not be made again is made by upkeep", async () => {
	const { prepareSaladGroup, runWorkflowPools, saladGroupName } = await import("../integrations/highlevel-workflows/pool");
	const g = saladGroupName(CO1);
	const typed = { apiKey: "the-new-salad-key-1", organization: "acme" };
	const cloud = saladCloud();
	const http = saladHttp(cloud, { [typed.apiKey]: ["acme"], "salad-key": ["acme"] });
	const first: Tables = { ghl_workflow_backends: [], worker_instances: [] };
	cloud.fails.add("the answer to create");
	assert.equal(await saveKey(first, "salad", { ...typed, keep: "2" }, { fetch: http }), "The operation was aborted due to timeout");
	assert.deepEqual([[...cloud.groups.keys()], first.ghl_workflow_backends], [[], []], "nobody pays for a group that nothing here knows");
	cloud.fails.add(`remove acme/default/${g}`);
	// SaladCloud took the first delete, as there was nothing, and refuses the second.
	let deletes = 0;
	const later = ((url: string, init: RequestInit) => {
		if (init.method === "DELETE" && deletes++ === 0) return Promise.resolve(new Response(null, { status: 404 }));
		return http(url, init);
	}) as unknown as typeof fetch;
	assert.match(String(await saveKey(first, "salad", { ...typed, keep: "2" }, { fetch: later })), new RegExp(`The container group ${g} may be there all the same, and billed`));
	cloud.fails.clear();
	cloud.groups.clear();

	// A new key of the same organization, and SaladCloud refuses the group: the earlier one is gone by then.
	cloud.groups.set(`acme/default/${g}`, { replicas: 1, running: true });
	const tables: Tables = {
		ghl_workflow_backends: [await sealedConnection("salad", { organization: "acme", project: "default", group: g, replicas: "1", linkHash: "h1", keep: "1", max: "2", mediaKeep: "0", mediaMax: "0" })],
		worker_instances: [],
		mcp_jobs: [],
	};
	cloud.fails.add("create");
	assert.equal(await saveKey(tables, "salad", typed, { fetch: http }), "SaladCloud: No capacity");
	assert.deepEqual([[...cloud.groups.keys()], detailsOf(tables).group, detailsOf(tables).rentError], [[], undefined, "SaladCloud: No capacity"], "the page says why there are no machines");
	cloud.fails.clear();
	const prepareSalad = (group: never) => prepareSaladGroup(group, http);
	await withWorkerImage(() => runWorkflowPools(workflowDb(tables), Date.now() + HOUR, { prepareSalad, salad: cloud.api } as never));
	assert.deepEqual([[...cloud.groups.keys()], detailsOf(tables).group, detailsOf(tables).rentError], [[`acme/default/${g}`], g, undefined]);
});

test("other sizes stay though a pass writes at the same moment, and a connection that is being closed takes none", async () => {
	const { changePoolDetails, resizePool } = await import("../integrations/highlevel-workflows/pool");
	const tables: Tables = { ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "2", mediaKeep: "0", mediaMax: "0", cap: "25" })] };
	let raced = false;
	const db = workflowDb(tables, {
		before: async (q) => {
			if (raced || q.op !== "update") return;
			raced = true;
			await changePoolDetails(workflowDb(tables), "clore", CO1, () => ({ spendUsd: "9" }));
		},
	});
	assert.equal(await resizePool(db, "clore", CO1, { keep: "0", max: "3", cap: "" }), null);
	const sized = { keep: "0", max: "3", mediaKeep: "0", mediaMax: "0", spendUsd: "9" };
	assert.deepEqual([raced, detailsOf(tables)], [true, sized]);
	assert.match(String(await resizePool(workflowDb(tables), "clore", CO1, { keep: "9" })), /not below Keep ready/);
	const away = (op: string) => workflowDb(tables, { fail: (q) => q.op === op && "the database is away" });
	for (const op of ["select", "update"]) assert.match(String(await resizePool(away(op), "clore", CO1, { max: "1" })), /^The sizes were not saved \(.*the database is away\)\. Try again in a minute\.$/);
	assert.deepEqual(detailsOf(tables), sized);
	Object.assign(tables.ghl_workflow_backends[0], { status: "needs_reconnect", details: { ...sized, closing: "1" } });
	assert.equal(await resizePool(workflowDb(tables), "clore", CO1, { max: "1" }), "Connect it first.");
	assert.equal(await resizePool(workflowDb({}), "clore", CO1, { max: "1" }), "Connect it first.");
});

test("a connection is removed: the page says so only when that is so, and a key saved meanwhile is not removed with it", async () => {
	const account = cloreAccount();
	const world = async (): Promise<Tables> => ({ ghl_workflow_backends: [await sealedConnection("clore", { keep: "1", max: "1" })], worker_instances: [machine(`${POOL}-a`)] });
	const deps = { clore: () => account.client, cancelClore: cancelIn(account) };
	const away = await world();
	const was = structuredClone(away);
	let answer: string | null = null;
	await warningsOf(async () => (answer = await saveKey(away, "clore", null, { deps, hooks: { fail: () => "the database is away" } })));
	assert.match(String(answer), /^Clore is still connected and its machines go on: /);
	assert.deepEqual(away, was);

	// Turned off, and Clore does not confirm the cancel.
	account.orders.push({ id: 77 } as never);
	account.cancelFails = true;
	const kept = await world();
	assert.match(String(await saveKey(kept, "clore", null, { deps })), /^Clore did not confirm that every machine was cancelled\. The connection is turned off and kept/);
	assert.deepEqual([kept.ghl_workflow_backends[0].status, detailsOf(kept).closing], ["needs_reconnect", "1"]);
	account.cancelFails = false;
	assert.equal(await saveKey(kept, "clore", null, { deps }), null);
	assert.deepEqual([kept.ghl_workflow_backends, account.live()], [[], []]);

	// The person whose key it is put another account's there: the page names what cannot be ended with it.
	const linked = await world();
	Object.assign(linked.ghl_workflow_backends[0], { details: { ...detailsOf(linked), keyMark: "earlier" } });
	assert.match(String(await saveKey(linked, "clore", null, { deps })), /^Clore is disconnected\. .* sign in to that Clore account and end order #77\.$/);
	assert.deepEqual([linked.ghl_workflow_backends, linked.worker_instances[0].status], [[], "terminated"]);

	// Connected again while the close was under way, from the page or in a pass.
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const again = async (close: (tables: Tables, deps: object) => Promise<unknown>, details: Record<string, string>) => {
		const tables = await world();
		Object.assign(tables.ghl_workflow_backends[0], { details: { ...detailsOf(tables), ...details }, ...(details.closing ? { status: "needs_reconnect" } : {}) });
		const cancelClore = async (db: never, m: never, key: string, c: unknown, now: number) => {
			assert.equal(await saveKey(tables, "clore", { apiKey: NEW_KEY }, { deps: { ...deps, cancelClore: cancelIn(account) } }), null);
			return cancelIn(account)(db, m, key, c, now);
		};
		account.orders.length = 0;
		account.orders.push({ id: 77 } as never);
		await close(tables, { ...deps, cancelClore });
		const [row] = tables.ghl_workflow_backends;
		assert.deepEqual([tables.ghl_workflow_backends.length, row?.status, detailsOf(tables).closing, detailsOf(tables).note], [1, "ok", undefined, undefined]);
	};
	await again((tables, d) => saveKey(tables, "clore", null, { deps: d }), {});
	await again((tables, d) => runWorkflowPools(workflowDb({ ...tables, mcp_jobs: [] }), NOW, d), { closing: "1" });
});

test("a page is shown what a person reads of a connection, never what upkeep keeps for itself", async () => {
	const { loadHouseViews } = await import("../integrations/highlevel-workflows/backend-store");
	const shown = { keep: "1", max: "2", cap: "5", spendUsd: "1.2", spendMonth: new Date().toISOString().slice(0, 7), gpu: "RTX 3070", organization: "acme", project: "one", note: "n", rentError: "r", cancelError: "c", otherAccountNote: "o", closing: "1", model: "m", "model:clipping": "m2" };
	const own = { linkHash: "h", mediaLinkHash: "h", keyMark: "k", claimedAt: "1", silent: "{}", mediaSilent: "{}", quietSince: "1", smallerSince: "1", otherAccountAt: "1", closeTriedAt: "1", keyLostAt: "1", rentTriedAt: "1", group: "g", replicas: "1", machine: "wf-x", linkedUser: BOB, spaceUrl: "https://x" };
	const seen = async (more: Record<string, string>) => (await loadHouseViews(workflowDb({ ghl_workflow_backends: [await sealedConnection("clore", { ...shown, ...own, ...more }, { company: "house" })] })))[0].details;
	assert.deepEqual(await seen({}), shown);
	const { spendUsd: _old, ...rest } = shown;
	assert.deepEqual(await seen({ spendMonth: "2026-01" }), { ...rest, spendMonth: "2026-01" }, "another month's rent is not shown as this month's");
});

test("an agency's AI key is replaced: the model chosen for each job stays, if the new key can use it", async () => {
	const { saveScopeBackend } = await import("../integrations/highlevel-workflows/settings");
	const real = globalThis.fetch;
	const key = "sk-ant-api03-the-new-key-of-the-agency-1";
	const chosen = { model: "claude-old", "model:clipping": "claude-haiku-9", "model:translation": "claude-old" };
	const replace = async (answer: () => Response, hooks: DbHooks = {}) => {
		const tables: Tables = { ghl_workflow_backends: [{ ...(await sealedConnection("clore", chosen)), provider: "anthropic" }] };
		globalThis.fetch = (async () => answer()) as never;
		try {
			const problem = await saveScopeBackend(workflowDb(tables, hooks), { scope: CO1, name: null }, "anthropic", { apiKey: key }, BOB);
			return [problem, detailsOf(tables)];
		} finally {
			globalThis.fetch = real;
		}
	};
	const lists = () => Response.json({ data: [{ id: "claude-opus-9", type: "model", display_name: "Opus" }, { id: "claude-haiku-9", type: "model", display_name: "Haiku" }], has_more: false });
	assert.deepEqual(await replace(lists), [null, { model: "claude-opus-9", "model:clipping": "claude-haiku-9" }]);
	const { model: _default, ...jobs } = chosen;
	assert.deepEqual(await replace(() => Response.json({}, { status: 503 })), [null, jobs], "nobody can say now what the key can use");
	const [problem, details] = await replace(lists, { fail: (q) => q.op === "select" && "the database is away" });
	assert.match(String(problem), /^The key was not saved: /);
	assert.deepEqual(details, chosen);
});
