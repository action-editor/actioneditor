/**
 * Paid workflow runs on several accounts of this site's own (integrations/highlevel-workflows/house.ts): which account's
 * machine a run gets when it starts, when a waiting step goes on to another account, and when it ends instead.
 *
 * The tables are in memory, behind the client these functions are given and behind the addresses they make their own
 * client for. Whatever else is asked is noted: the machines that are called for a step.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { houseScope } from "../integrations/highlevel-workflows/backend-store";
import { chooseHouseMachine, houseTarget, LATE_LATELY_MS, MINUTES_OUT_MS, moveHouseJobs, RENTED_LATE_MS, RENTED_SLOW_MS, SPACE_LATE_MS } from "../integrations/highlevel-workflows/house";
import type { HouseRow } from "../integrations/highlevel-workflows/paid";
import { GROW_AFTER_MS, RENT_RETRY_MS } from "../integrations/highlevel-workflows/pool";
import { SPACE_QUIET_MS } from "../integrations/highlevel-workflows/space";
import { seal } from "../lib/credentials/seal";
import { WORKFLOW_MACHINE_ARG, WORKFLOW_RUN_ARG, WORKFLOW_TRIED_ARG, workflowMachineArgs, workflowMachineOf, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { accountRef, type PaidAccounts, parseAccountRef } from "../lib/site/paid-accounts";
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
const NOW = Date.now();
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const BOB = "22222222-2222-4222-8222-222222222222";
const ANA = "11111111-1111-4111-8111-111111111111";
const EVE = "33333333-3333-4333-8333-333333333333";

const [CLORE, CLORE_2, SPACE, SPACE_2] = ["clore", "clore:aaaaaaaaaa", "huggingface", "huggingface:bbbbbbbbbb"];
const NOTHING_CHARGED = "Action Editor's machines are not available right now. Nothing was charged.";

const targetOf = (ref: string) => houseTarget(parseAccountRef(ref) as Pick<HouseRow, "provider" | "keyId">);
const refOf = (target: string) => [CLORE, CLORE_2, SPACE, SPACE_2].find((ref) => targetOf(ref) === target) ?? target;

/** Where a Space is called. */
const spaceUrl = (ref: string) => `https://house-${parseAccountRef(ref)?.keyId || "first"}.hf.space`;

/** A connected account. The key of one that rents machines cannot be opened, so none is ever rented. */
const account = (ref: string, details: Record<string, string> = {}, over: Row = {}): Row => {
	const { provider, keyId } = parseAccountRef(ref) as { provider: string; keyId: string };
	const space = provider === "huggingface";
	return {
		company_id: "house", location_id: null, key_id: keyId, key_name: keyId || null, provider, status: "ok", created_at: iso(NOW - 1e9), updated_at: iso(NOW - 1e9),
		secret_sealed: space ? seal("ghl-workflow-backends", `company:${houseScope(keyId).id}:huggingface`, "hf_token") : "x", details: { ...(space ? { machine: targetOf(ref), spaceUrl: spaceUrl(ref) } : {}), ...details }, ...over,
	};
};

/** A machine of an account, up unless something else is said. */
const machine = (ref: string, name = "a", over: Row = {}): Row => {
	const space = ref.startsWith("huggingface");
	return {
		instance_id: space ? targetOf(ref) : `${targetOf(ref)}-${name}`,
		provider: space ? "hf_space" : "clore", status: "ready", enabled: true, max_contexts: 1, contexts: 0, gpu_mode: "idle", image_family: "browser-editor",
		control_url: space ? null : `https://${ref.replace(":", "-")}-${name}.test`, control_token: "machine-token", last_seen_at: iso(NOW - 5_000), rented_at: iso(NOW - 60 * MIN), ...over,
	};
};

interface Step {
	at: string;
	/** Whose. */
	of?: string;
	/** On this machine, or it waits. */
	on?: string;
	waited?: number;
	action?: string;
	args?: Row;
	/** Its run's row, when it is not the usual one. */
	run?: Row;
}

/** The steps' jobs and runs, by the jobs' ids. */
const stepRows = (steps: Record<string, Step>) => ({
	mcp_jobs: Object.entries(steps).map(([id, { at, of = BOB, on, waited = MIN, args }]) => ({
		id, user_id: of, tool: "template_render_video", status: on ? "running" : "pending", instance_id: on ?? null, created_at: iso(NOW - waited), updated_at: iso(NOW - waited),
		args: { templateId: "t1", ...workflowMachineArgs(targetOf(at), of, NOW), [WORKFLOW_RUN_ARG]: `run-${id}`, ...args },
	})),
	paid_runs: Object.entries(steps).map(([id, { at, of = BOB, action = "render_template", run }]) => paidRun({ id: `run-${id}`, action, user_id: of, job_id: id, machine_on: at, unit_micros: 100_000, ...run })),
});

/** This site with these accounts, oldest first, and what waits for them. `called`: the machines that were asked to take a step. */
function world(accounts: Row[], over: { machines?: Row[]; steps?: Record<string, Step>; saved?: PaidAccounts | null } = {}) {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaidAccounts: over.saved ?? null });
	const db = fakeTables({ ghl_workflow_backends: accounts, worker_instances: over.machines ?? [], ...stepRows(over.steps ?? {}) });
	playPaidRuns(db);
	const called: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const { origin, hostname } = new URL(request.url);
		if (origin === TEST_SUPABASE_URL) return fakeRest(db, request);
		// The pass that lets a call into a Space.
		if (hostname === "huggingface.co") return Response.json({ token: "pass" });
		called.push(hostname);
		const space = accounts.find((a) => (a.details as Row).spaceUrl === origin)?.details as Row | undefined;
		const there = db.tables.worker_instances.find((m) => m.control_url === origin || (space && m.instance_id === space.machine));
		return there ? Response.json({ received: true, instanceId: there.instance_id }) : new Response("", { status: 503 });
	}) as typeof fetch;
	return { db, called };
}

const jobOf = (db: FakeTables, id: string) => db.tables.mcp_jobs.find((j) => j.id === id) as Row & { args: Row };
const stampOf = (j: { args: Row }) => (j.args[WORKFLOW_MACHINE_ARG] as { instance: string }).instance;

/** Where each step is after one look: its account, or the text it ended with. */
async function look(db: FakeTables, only?: Parameters<typeof moveHouseJobs>[2], now = NOW) {
	await moveHouseJobs(db.client, now, only);
	return Object.fromEntries(db.tables.mcp_jobs.map((j) => [j.id, j.status === "error" ? j.error : refOf(stampOf(j as { args: Row }))]));
}

/** Where the step "s" is after one look at this site. */
const oneStep = async (accounts: Row[], step: Step, over: Omit<Parameters<typeof world>[1] & object, "steps"> & { others?: Record<string, Step> } = {}) =>
	(await look(world(accounts, { ...over, steps: { ...over.others, s: step } }).db)).s;

const quiet = (t: { mock: { method: (o: object, name: string, f: () => void) => unknown } }) => t.mock.method(console, "warn", () => {});

test("while this site's settings were never read, no step is moved by what its accounts may do without them", async (t) => {
	quiet(t);
	const { siteSettingsLoaded } = await import("../lib/site/settings");
	const rows = [account(CLORE), account(SPACE)];
	const db = fakeTables({ ghl_workflow_backends: rows, worker_instances: [machine(SPACE)], ...stepRows({ s: { at: CLORE_2 } }) });
	playPaidRuns(db);
	globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
	await assert.rejects(moveHouseJobs(db.client, NOW), /settings could not be read/);
	assert.deepEqual([siteSettingsLoaded(), stampOf(jobOf(db, "s"))], [false, targetOf(CLORE_2)]);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	assert.deepEqual(await look(db), { s: CLORE }, "with them it goes on: its account is there no more");
});

test("each account has machines of its own name", () => {
	assert.deepEqual([CLORE, CLORE_2, SPACE, SPACE_2].map(targetOf), ["wf-clore-c-house-editor", "wf-clore-c-house_aaaaaaaaaa-editor", "wf-hfspace-c-house", "wf-hfspace-c-house-kbbbbbbbbbb"]);
	assert.equal(workflowPoolId("clore", "editor", "company", "house"), targetOf(CLORE));
});

test("a new run goes to the first account that has a machine with nothing to do", async (t) => {
	quiet(t);
	/** The account chosen of those, in this order, for one more run. */
	const chosen = async (accounts: Row[], machines: Row[], steps: Record<string, Step> = {}) => {
		const { db } = world(accounts, { machines, steps });
		const rows = accounts.map((a): HouseRow => ({ provider: a.provider as never, keyId: String(a.key_id), status: "ok", model: null, details: a.details as never }));
		const row = await chooseHouseMachine(db.client, rows, NOW);
		return row && accountRef(row.provider, row.keyId);
	};
	const both = [account(CLORE), account(SPACE)];
	const busy = (at: string, of = ANA): Step => ({ at, of, on: String(machine(at).instance_id) });
	assert.equal(await chosen([], []), null);
	assert.equal(await chosen([account(SPACE)], []), SPACE, "with one account there is nothing to choose, and nothing is read for it");
	assert.equal(await chosen(both, [machine(CLORE), machine(SPACE)]), CLORE);
	assert.equal(await chosen(both, [machine(CLORE), machine(SPACE)], { b: busy(CLORE) }), SPACE);
	assert.equal(await chosen(both, [machine(CLORE), machine(CLORE, "b"), machine(SPACE)], { b: busy(CLORE) }), CLORE, "its second machine is free");
	assert.equal(await chosen(both, [machine(CLORE), machine(SPACE)], { b: busy(CLORE), c: { at: CLORE, of: EVE }, d: busy(SPACE) }), SPACE, "the shorter line");
	assert.equal(await chosen(both, [machine(SPACE)]), CLORE, "none is up at the first: one is rented there, as its owner ordered");
	assert.equal(await chosen([account(CLORE, { rentError: "no balance", rentTriedAt: String(NOW - MIN) }), both[1]], []), SPACE, "a rental was refused a minute ago");
	assert.equal(await chosen([account(CLORE, { rentError: "no balance", rentTriedAt: String(NOW - RENT_RETRY_MS) }), both[1]], []), CLORE, "and may be tried again after ten");
	assert.equal(await chosen([account(CLORE, { rentError: "no balance", rentTriedAt: String(NOW - MIN) }), both[1]], [machine(CLORE)]), CLORE, "one that is up works on");
	assert.equal(await chosen([account(CLORE, { rentTriedAt: String(NOW - MIN) }), both[1]], []), CLORE, "one was rented there a minute ago and given back");
	assert.equal(await chosen([account(SPACE, { lateAt: String(NOW - MIN) }), account(SPACE_2)], []), SPACE_2, "a Space that did not wake a moment ago is asked after the others");
	assert.equal(await chosen([account(SPACE, { lateAt: String(NOW - LATE_LATELY_MS) }), account(SPACE_2)], []), SPACE);
	assert.equal(await chosen([account(SPACE, { lateAt: String(NOW - MIN) }), account(SPACE_2)], [machine(SPACE)]), SPACE, "it is up again");
	const lateRental = [account(CLORE, { lateAt: String(NOW - MIN) }), both[1]];
	assert.deepEqual([await chosen(lateRental, []), await chosen(lateRental, [machine(CLORE)])], [SPACE, CLORE], "the same for one whose rented machine did not come up");
	assert.equal(await chosen([account(CLORE, { rentError: "x", rentTriedAt: String(NOW) }), account(SPACE, { lateAt: String(NOW) })], []), CLORE, "both failed: the first is tried again");
	assert.equal(await chosen([account(CLORE), account(CLORE_2)], [machine(CLORE_2), machine(CLORE, "b", { status: "terminated" })], { b: busy(CLORE_2) }), CLORE, "machines that were given back count for nobody");
});

test("a step whose account may not do it any more goes on to the next one, and ends when there is none", async (t) => {
	quiet(t);
	const spend = { cap: "10", spendUsd: "10", spendMonth: iso(NOW).slice(0, 7) };
	const waits: Step = { at: CLORE };
	const ready = { machines: [machine(CLORE), machine(SPACE)] };
	const off = (ref: string): PaidAccounts => ({ rules: { [ref]: { off: true } } });
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, ready), CLORE, "nothing is wrong: it stays");
	assert.equal(await oneStep([account(SPACE)], waits, ready), SPACE, "removed");
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: off(CLORE) }), SPACE, "switched off");
	assert.equal(await oneStep([account(CLORE, {}, { status: "needs_reconnect" }), account(SPACE)], waits, ready), SPACE, "its key was refused, or it is being closed");
	assert.equal(await oneStep([account(CLORE, spend), account(SPACE)], waits, ready), SPACE, "its rent reached the month's limit");
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: { rules: { [CLORE]: { runs: 1 } } } }), CLORE, "it has as many runs as it may, this one among them");
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: { jobs: { render: [SPACE] } } }), SPACE, "renders now keep to the other");
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: { jobs: { voice: [SPACE] } } }), CLORE, "another job's accounts say nothing of a render");

	// Nowhere else to go. Whoever ends the steps of a removed account, or of one at its limit, does so (pool.ts, space.ts).
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: { rules: { [CLORE]: { off: true }, [SPACE]: { off: true } } } }), NOTHING_CHARGED);
	assert.equal(await oneStep([account(CLORE)], waits, { ...ready, saved: off(CLORE) }), NOTHING_CHARGED, "also with one account");
	assert.equal(await oneStep([account(CLORE), account(SPACE)], waits, { ...ready, saved: { rules: { [CLORE]: { off: true }, [SPACE]: { runs: 1 } } }, others: { o: { at: SPACE, of: ANA } } }), NOTHING_CHARGED, "the other has as many runs as it may");
	assert.equal(await oneStep([account(CLORE), account(SPACE, spend)], waits, { saved: off(CLORE) }), NOTHING_CHARGED);
	assert.equal(await oneStep([account(CLORE), account(SPACE)], { ...waits, on: String(machine(CLORE).instance_id) }, { ...ready, saved: off(CLORE) }), CLORE, "a machine has taken it: it is finished there");
});

test("a step goes on under the same run: another stamp, the run's row, and the machine is called at once", async () => {
	const { db, called } = world([account(CLORE), account(SPACE_2)], { machines: [machine(SPACE_2)], steps: { s: { at: CLORE, args: { __instanceId: "old", instanceId: "old" } } }, saved: { rules: { clore: { off: true } } } });
	const before = structuredClone(jobOf(db, "s"));
	await moveHouseJobs(db.client, NOW);
	const after = jobOf(db, "s");
	assert.equal(workflowMachineOf(after.args, BOB, NOW), targetOf(SPACE_2), "a stamp that counts for this person");
	assert.deepEqual([after.instance_id, after.args.__instanceId, after.args.instanceId, after.status], [targetOf(SPACE_2), targetOf(SPACE_2), undefined, "pending"]);
	assert.deepEqual([after.args.templateId, after.args[WORKFLOW_RUN_ARG], after.args.__requeuedAt, after.created_at], ["t1", "run-s", NOW, before.created_at], "its wait begins anew");
	assert.equal(after.args[WORKFLOW_TRIED_ARG], undefined, "the account it leaves did not fail it");
	assert.deepEqual(db.tables.paid_runs.map((r) => [r.id, r.status, r.machine_on, r.unit_micros]), [["run-s", "held", SPACE_2, 100_000]]);
	assert.deepEqual(called, ["house-bbbbbbbbbb.hf.space"]);

	// To a pool: any machine of it may take the step, so none is named.
	const pool = world([account(SPACE), account(CLORE_2)], { machines: [machine(CLORE_2)], steps: { s: { at: SPACE } }, saved: { rules: { huggingface: { off: true } } } });
	await moveHouseJobs(pool.db.client, NOW);
	const there = jobOf(pool.db, "s");
	assert.deepEqual([stampOf(there), there.instance_id, there.args.__instanceId, pool.db.tables.paid_runs[0].machine_on], [targetOf(CLORE_2), null, undefined, CLORE_2]);
	assert.deepEqual(pool.called, ["clore-aaaaaaaaaa-a.test"]);
});

test("an account that brings up no machine in time loses the step to the next, and is asked last for a while", async (t) => {
	quiet(t);
	const spaces = [account(SPACE), account(CLORE)];
	const asleep = (waited: number): Step => ({ at: SPACE, waited });
	const known = (silentFor: number) => account(SPACE, { quietSince: String(NOW - silentFor) });
	assert.equal(await oneStep(spaces, asleep(SPACE_LATE_MS + MIN), { machines: [machine(CLORE)] }), SPACE, "nobody has looked at this Space before: this site may have been away");
	assert.equal(await oneStep([known(SPACE_QUIET_MS), spaces[1]], asleep(SPACE_LATE_MS - 1), { machines: [machine(CLORE)] }), SPACE, "it has a little longer");
	assert.equal(await oneStep([known(SPACE_QUIET_MS), spaces[1]], asleep(SPACE_LATE_MS), { machines: [machine(CLORE)] }), CLORE);
	const putBack = { ...asleep(60 * MIN), args: { __requeuedAt: NOW - MIN } };
	assert.equal(await oneStep([known(60 * MIN), spaces[1]], putBack, { machines: [machine(CLORE)] }), SPACE, "it waits since a minute ago, when its machine was lost");
	assert.equal(await oneStep([known(SPACE_QUIET_MS), spaces[1]], asleep(SPACE_LATE_MS), { machines: [machine(CLORE), machine(SPACE)] }), SPACE, "it is up");
	assert.equal(await oneStep([known(SPACE_QUIET_MS), spaces[1]], asleep(SPACE_LATE_MS + MIN), { machines: [machine(CLORE), machine(SPACE, "a", { last_seen_at: iso(NOW - SPACE_LATE_MS + 1) })] }), SPACE, "it was up less than ten minutes ago");

	// What is noted of it: on the step, so that it does not come back, and on the account, so that new runs go elsewhere first.
	const { db } = world([known(5 * MIN), account(SPACE_2)], { machines: [machine(SPACE_2)], steps: { s: asleep(SPACE_LATE_MS) } });
	assert.equal((await look(db)).s, SPACE_2);
	assert.deepEqual([jobOf(db, "s").args[WORKFLOW_TRIED_ARG], (db.tables.ghl_workflow_backends[0].details as Row).lateAt], [[SPACE], String(NOW)]);
	const later = NOW + SPACE_LATE_MS + 5 * MIN;
	(db.tables.ghl_workflow_backends[1].details as Row).quietSince = String(NOW + 5 * MIN);
	Object.assign(db.tables.worker_instances[0], { last_seen_at: iso(NOW) });
	assert.equal((await look(db, undefined, later)).s, SPACE_2, "the second Space does not wake either: the step is not sent back to the first");
	db.tables.worker_instances.push(machine(SPACE, "a", { last_seen_at: iso(later) }));
	assert.equal((await look(db, undefined, later)).s, SPACE, "but it is once that one is up");
	assert.deepEqual(jobOf(db, "s").args[WORKFLOW_TRIED_ARG], [SPACE, SPACE_2]);

	// Rented machines take longer, so a step goes to a free machine after a while, and to one that must be started much later.
	const clores = [account(CLORE), account(CLORE_2)];
	const unrented = (waited: number, over: Parameters<typeof oneStep>[2] = {}) => oneStep(clores, { at: CLORE, waited }, over);
	assert.deepEqual([await unrented(RENTED_SLOW_MS - 1, { machines: [machine(CLORE_2)] }), await unrented(RENTED_SLOW_MS, { machines: [machine(CLORE_2)] })], [CLORE, CLORE_2]);
	const lost = { last_seen_at: iso(NOW - RENTED_LATE_MS), rented_at: iso(NOW - 2 * RENTED_LATE_MS) };
	const back = [account(CLORE, { silent: JSON.stringify({ [`${targetOf(CLORE)}-a`]: NOW - MIN }) }), clores[1]];
	assert.equal(await oneStep(back, { at: CLORE, waited: RENTED_LATE_MS }, { machines: [machine(CLORE, "a", lost), machine(CLORE_2)] }), CLORE, "its machine was found silent a minute ago, after this site was away: it is expected back");
	const working = { machines: [machine(CLORE_2)], others: { o: { at: CLORE_2, of: ANA, on: `${targetOf(CLORE_2)}-a` } } };
	assert.deepEqual([await unrented(RENTED_SLOW_MS, working), await unrented(RENTED_LATE_MS - 1), await unrented(RENTED_LATE_MS, working)], [CLORE, CLORE, CLORE_2]);
	// A Space is one machine, and is woken in minutes: a step does not leave one for a free machine before it is late.
	assert.equal(await oneStep([known(5 * MIN), account(SPACE_2)], asleep(SPACE_LATE_MS - 1), { machines: [machine(SPACE_2)] }), SPACE);
});

test("a refused rental sends the step on at once, unless all others failed too", async (t) => {
	quiet(t);
	const refused = (ref: string, ago = MIN) => account(ref, { rentError: "not enough balance", rentTriedAt: String(NOW - ago) });
	assert.equal(await oneStep([refused(CLORE), account(SPACE)], { at: CLORE, waited: 0 }), SPACE);
	const { db } = world([refused(CLORE), account(SPACE)], { steps: { s: { at: CLORE, waited: 0 } } });
	await moveHouseJobs(db.client, NOW);
	assert.deepEqual([jobOf(db, "s").args[WORKFLOW_TRIED_ARG], (db.tables.ghl_workflow_backends[0].details as Row).lateAt], [[CLORE], undefined], "a refusal says so itself, and only as long as it holds");
	assert.equal(await oneStep([refused(CLORE), refused(CLORE_2)], { at: CLORE, waited: 0 }), CLORE, "neither gets a machine: it waits where it is");
	assert.equal(await oneStep([refused(CLORE), account(SPACE)], { at: CLORE, waited: 0 }, { machines: [machine(CLORE, "a", { status: "provisioning", last_seen_at: null })] }), CLORE, "one is on its way there");
	assert.equal(await oneStep([refused(CLORE), account(SPACE)], { at: CLORE, waited: 0, of: BOB }, { machines: [machine(CLORE)], others: { o: { at: CLORE, of: ANA, on: `${targetOf(CLORE)}-a` } } }), SPACE, "one is up and at work, and the Space has nothing to do");
	// It failed this step before and could be asked again by now: only when it has a machine.
	const back: Step = { at: SPACE, waited: SPACE_LATE_MS, args: { [WORKFLOW_TRIED_ARG]: [CLORE] } };
	const late = [account(SPACE, { quietSince: String(NOW - 5 * MIN) }), account(CLORE)];
	assert.deepEqual([await oneStep(late, back), await oneStep(late, back, { machines: [machine(CLORE)] })], [SPACE, CLORE]);
});

test("a step that others are before goes to a machine with nothing to do", async (t) => {
	quiet(t);
	const both = [account(CLORE), account(SPACE)];
	const working = (at: string, of: string, name = "a"): Step => ({ at, of, on: at.startsWith("clore") ? `${targetOf(at)}-${name}` : targetOf(at) });
	const up = [machine(CLORE), machine(SPACE)];
	assert.equal(await oneStep(both, { at: CLORE }, { machines: up }), CLORE, "it is next");
	assert.equal(await oneStep(both, { at: CLORE }, { machines: up, others: { o: working(CLORE, ANA) } }), SPACE);
	assert.equal(await oneStep(both, { at: CLORE }, { machines: up, others: { o: working(CLORE, BOB) } }), SPACE, "one person's steps run one after another on one machine: the second goes elsewhere too");
	assert.equal(await oneStep(both, { at: CLORE }, { machines: [...up, machine(CLORE, "b")], others: { o: working(CLORE, ANA) } }), CLORE, "a second machine of the pool takes it next");
	assert.equal(await oneStep(both, { at: CLORE }, { machines: [...up, machine(CLORE, "b")], others: { o: working(CLORE, BOB) } }), SPACE, "but not one of the same person");
	assert.equal(await oneStep(both, { at: CLORE }, { machines: up, others: { o: working(CLORE, ANA), p: working(SPACE, EVE) } }), CLORE, "both are at work");
	assert.equal(await oneStep(both, { at: CLORE }, { machines: up, others: { o: working(CLORE, ANA), p: working(SPACE, BOB) } }), CLORE, "and the other would not take a second step of this person");
	const pool = { machines: [...up, machine(CLORE, "b")], others: { o: working(SPACE, ANA), p: working(CLORE, BOB) } };
	assert.equal(await oneStep(both, { at: SPACE }, pool), SPACE, "nor would a pool, which has another machine free");
	assert.equal(await oneStep(both, { at: SPACE, of: EVE }, pool), CLORE, "as it does for somebody else");
	const coming = machine(CLORE, "b", { status: "provisioning", last_seen_at: null });
	assert.equal(await oneStep(both, { at: CLORE }, { machines: [...up, coming], others: { o: working(CLORE, ANA) } }), CLORE, "one that is on its way takes it next");

	// Two steps wait behind one that runs, and one machine is free: it gets the older of them.
	const { db } = world(both, { machines: up, steps: { runs: working(CLORE, ANA), young: { at: CLORE, of: BOB, waited: MIN }, old: { at: CLORE, of: EVE, waited: 2 * MIN } } });
	assert.deepEqual(await look(db), { runs: CLORE, young: CLORE, old: SPACE });
	assert.deepEqual((db.tables.paid_runs as Row[]).map((r) => [r.id, r.machine_on]), [["run-runs", CLORE], ["run-young", CLORE], ["run-old", SPACE]]);
	assert.equal(jobOf(db, "old").args[WORKFLOW_TRIED_ARG], undefined);

	// None is free: a machine is started at another account as late as its own pool would add one, and not when that will.
	const second = [account(CLORE, { max: "1" }), account(CLORE_2)];
	const full = { machines: [machine(CLORE)], others: { o: working(CLORE, ANA) } };
	const behind = (waited: number): Step => ({ at: CLORE, waited });
	assert.deepEqual([await oneStep(second, behind(GROW_AFTER_MS - 1), full), await oneStep(second, behind(GROW_AFTER_MS), full)], [CLORE, CLORE_2]);
	assert.equal(await oneStep([account(CLORE, { max: "2" }), account(CLORE_2)], behind(GROW_AFTER_MS), full), CLORE, "its own pool adds one now");
	assert.equal(await oneStep([account(CLORE, { max: "2" }), account(CLORE_2)], behind(GROW_AFTER_MS), { ...full, others: { o: working(CLORE, BOB) } }), CLORE_2, "which this person's second step would not get");
	assert.equal(await oneStep(second, behind(GROW_AFTER_MS), { ...full, others: { ...full.others, p: { at: CLORE_2, of: EVE } } }), CLORE, "one is being started there for somebody else");
});

test("a step that a machine which is up does not take goes to one with nothing to do after a while", async (t) => {
	quiet(t);
	const [clores, spaces] = [[account(CLORE), account(CLORE_2)], [account(SPACE), account(SPACE_2)]];
	const idle = (...at: string[]) => ({ machines: at.map((ref) => machine(ref)) });
	const next = (waited: number, at = CLORE): Step => ({ at, waited });
	assert.deepEqual([await oneStep(clores, next(RENTED_SLOW_MS - 1), idle(CLORE, CLORE_2)), await oneStep(clores, next(RENTED_SLOW_MS), idle(CLORE, CLORE_2))], [CLORE, CLORE_2]);
	assert.deepEqual([await oneStep(spaces, next(RENTED_SLOW_MS - 1, SPACE), idle(SPACE, SPACE_2)), await oneStep(spaces, next(RENTED_SLOW_MS, SPACE), idle(SPACE, SPACE_2))], [SPACE, SPACE_2], "a Space too");
	assert.equal(await oneStep(clores, next(5 * RENTED_LATE_MS), idle(CLORE)), CLORE, "no machine is started for it: the one that is there may just have become free");
	assert.equal(await oneStep(clores, next(RENTED_SLOW_MS), { ...idle(CLORE, CLORE_2), others: { o: { at: CLORE_2, of: ANA, on: `${targetOf(CLORE_2)}-a` } } }), CLORE, "the other has work");
	// Nor does a step that no machine takes go back and forth: each account has it once.
	const { db } = world([...clores, account(SPACE)], { ...idle(CLORE, CLORE_2, SPACE), steps: { s: next(RENTED_SLOW_MS) } });
	const places: string[] = [];
	for (let n = 0; n < 6; n++) {
		const now = NOW + n * RENTED_SLOW_MS;
		for (const m of db.tables.worker_instances) m.last_seen_at = iso(now - 5_000);
		places.push((await look(db, undefined, now)).s);
	}
	assert.deepEqual(places, [CLORE_2, SPACE, SPACE, SPACE, SPACE, SPACE]);
	assert.deepEqual([jobOf(db, "s").args[WORKFLOW_TRIED_ARG], (db.tables.ghl_workflow_backends[0].details as Row).lateAt], [[CLORE, CLORE_2], undefined], "and a machine that is up is not a late one");
});

test("two servers look after the accounts at once: a step that one of them has sent on is not ended by the other", async (t) => {
	quiet(t);
	const { endSteps } = await import("../integrations/highlevel-workflows/space");
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const saved: PaidAccounts = { rules: { [CLORE]: { off: true } } };
	const is = (db: FakeTables) => [refOf(stampOf(jobOf(db, "s"))), jobOf(db, "s").status, jobOf(db, "s").args[WORKFLOW_TRIED_ARG]];
	// The second one still has it on its list of the first account's. With a third account it would go on there, as if the second had failed it.
	for (const more of [[], [account(SPACE)]]) {
		const { db } = world([account(CLORE), account(CLORE_2), ...more], { machines: [machine(CLORE_2), machine(SPACE)], steps: { s: { at: CLORE } }, saved });
		assert.equal((await look(db)).s, CLORE_2);
		assert.equal(await endSteps(db.client, targetOf(CLORE), ["s"], "why", NOW), 0);
		assert.deepEqual(is(db), [CLORE_2, "pending", undefined]);
	}
	// It goes on between the moment that the second one found no place for it and the moment that it ends it.
	for (const second of [(c: FakeTables["client"]) => endSteps(c, targetOf(CLORE), ["s"], "why", NOW), (c: FakeTables["client"]) => moveHouseJobs(c, NOW)]) {
		const { db } = world([account(CLORE)], { steps: { s: { at: CLORE } }, saved });
		const { from } = db.client;
		let looks = 0;
		db.client.from = (table: string) => {
			if (table === "mcp_jobs" && ++looks === 2) jobOf(db, "s").args = { ...jobOf(db, "s").args, ...workflowMachineArgs(targetOf(CLORE_2), BOB, NOW) };
			return from(table);
		};
		await second(db.client);
		assert.deepEqual([looks, ...is(db)], [2, CLORE_2, "pending", undefined]);
	}

	// Whole passes: the second has read what waits where, and before it goes on the first does all of its work.
	const clore = () => ({ myOrders: async () => [], cancelOrder: async () => {} }) as never;
	const key = (keyId: string) => ({ secret_sealed: seal("ghl-workflow-backends", `company:${houseScope(keyId).id}:clore`, "clore-key") });
	const both = world([account(CLORE, {}, key("")), account(CLORE_2, {}, key("aaaaaaaaaa"))], { machines: [machine(CLORE_2)], steps: { s: { at: CLORE } }, saved });
	const first = async () => {
		await moveHouseJobs(both.db.client, NOW);
		await runWorkflowPools(both.db.client, NOW, { clore, mediaReady: async () => true });
	};
	let read = false;
	let went: Promise<void> | null = null;
	const second = {
		...both.db.client,
		from: (table: string) => {
			const q = both.db.client.from(table);
			read ||= table === "mcp_jobs";
			if (table !== "worker_instances" || !read || went) return q;
			went = first();
			const { then } = q;
			q.then = (ok: never, no: never) => went?.then(() => then.call(q, ok, no));
			return q;
		},
	};
	await runWorkflowPools(second as never, NOW, { clore, mediaReady: async () => true });
	assert.ok(went);
	assert.deepEqual(is(both.db), [CLORE_2, "pending", undefined]);
});

test("steps are looked at in upkeep, and right after a rental was refused for one", async (t) => {
	quiet(t);
	const { runWorkflowUpkeep, startWorkflowMachine } = await import("../integrations/highlevel-workflows");
	const kept = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps: { s: { at: CLORE } }, saved: { rules: { [CLORE]: { off: true } } } });
	await runWorkflowUpkeep(kept.db.client);
	assert.equal(stampOf(jobOf(kept.db, "s")), targetOf(SPACE));

	// Its key can be opened, so one is looked for at Clore, which does not answer.
	const opened = account(CLORE_2, {}, { secret_sealed: seal("ghl-workflow-backends", `company:${houseScope("aaaaaaaaaa").id}:clore`, "clore-key") });
	const { db, called } = world([opened, account(SPACE)], { steps: { s: { at: CLORE_2, waited: 0 } } });
	// A minute later: an account is not tried twice within ten seconds, and the tests above did.
	await startWorkflowMachine(db.client, targetOf(CLORE_2), NOW + MIN);
	assert.ok(called.some((host) => /clore/.test(host)), "it was tried");
	assert.deepEqual([stampOf(jobOf(db, "s")), jobOf(db, "s").args[WORKFLOW_TRIED_ARG]], [targetOf(SPACE), [CLORE_2]], "the next account, without waiting for the next pass");
});

test("steps wait on when nobody could read where they could go, and end when there is nowhere", async (t) => {
	quiet(t);
	const { endSteps } = await import("../integrations/highlevel-workflows/space");
	const { db } = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps: { s: { at: CLORE }, theirs: { at: CLORE } } });
	const { from } = db.client;
	const away = new Proxy({}, { get: (_t, name) => (name === "then" ? (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "no answer" } }).then(ok) : () => away) });
	db.client.from = (name: string) => (name === "worker_instances" ? away : from(name));
	assert.equal(await endSteps(db.client, targetOf(CLORE), ["s"], "why", NOW), 0);
	assert.equal(jobOf(db, "s").status, "pending");
	db.client.from = from;
	assert.equal(await endSteps(db.client, targetOf(CLORE), ["s"], "why", NOW), 0);
	assert.deepEqual([jobOf(db, "s").status, stampOf(jobOf(db, "s"))], ["pending", targetOf(SPACE)]);
	// An agency's own machines: its steps never go to this site's.
	assert.equal(await endSteps(db.client, "wf-clore-c-co1-editor", ["theirs"], "why", NOW), 1);
	assert.deepEqual([jobOf(db, "theirs").status, jobOf(db, "theirs").error], ["error", "why"]);
});

test("a cloned voice goes to a Space only while its account has graphics-card minutes, as far as is known", async (t) => {
	quiet(t);
	const cloned: Step = { at: CLORE, action: "narrate", args: { voiceId: "clone:my-voice" } };
	const saved: PaidAccounts = { rules: { [CLORE]: { off: true } } };
	const machines = [machine(SPACE), machine(CLORE_2)];
	const ranOut = (ago: number) => account(SPACE, { minutesOutAt: String(NOW - ago) });
	const from = (step: Step, ...others: Row[]) => oneStep([account(CLORE), ...others], step, { saved, machines });
	assert.equal(await from(cloned, account(SPACE)), SPACE);
	assert.equal(await from(cloned, ranOut(MINUTES_OUT_MS)), SPACE, "asked again after an hour");
	assert.equal(await from(cloned, ranOut(MIN)), NOTHING_CHARGED);
	assert.equal(await oneStep([account(CLORE), ranOut(MIN), account(CLORE_2)], cloned, { saved: { ...saved, order: [SPACE] }, machines }), CLORE_2);
	assert.equal(await from({ ...cloned, args: { voiceId: "af_heart" } }, ranOut(MIN)), SPACE, "a built-in voice takes no graphics card");
	// One that waits at the Space goes on to an account that can make it, and waits on while there is none.
	const waits: Step = { ...cloned, at: SPACE };
	assert.equal(await oneStep([ranOut(MIN), account(CLORE)], waits, { machines: [machine(SPACE), machine(CLORE)] }), CLORE);
	assert.equal(await oneStep([ranOut(MIN), account(CLORE)], { ...waits, args: { voiceId: "af_heart" } }, { machines: [machine(SPACE), machine(CLORE)] }), SPACE);
	assert.equal(await oneStep([ranOut(MIN), account(SPACE_2, { minutesOutAt: String(NOW) })], waits, { machines: [machine(SPACE), machine(SPACE_2)] }), SPACE);
});

test("steps that have to leave: each to the next account, and those that none may do are named, whatever they are", async (t) => {
	quiet(t);
	const steps: Record<string, Step> = {
		render: { at: CLORE },
		// Its run was let go, or it is the follow-up of a step whose machine is gone.
		over: { at: CLORE, run: { status: "released" } },
		child: { at: CLORE, args: { __parentJobId: "render" } },
		taken: { at: CLORE, of: ANA, on: `${targetOf(CLORE)}-a` },
		stays: { at: CLORE, of: EVE },
	};
	const { db } = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps });
	const left = await moveHouseJobs(db.client, NOW, { must: ["render", "over", "child", "taken", "gone"] });
	assert.deepEqual(left, ["over", "child"], "the caller ends these");
	assert.deepEqual(Object.fromEntries(db.tables.mcp_jobs.map((j) => [j.id, refOf(stampOf(j as { args: Row }))])), { render: SPACE, over: CLORE, child: CLORE, taken: CLORE, stays: CLORE });
	assert.deepEqual(jobOf(db, "render").args[WORKFLOW_TRIED_ARG], [CLORE], "and it is not sent back there");
	const off = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps: { s: { at: CLORE } }, saved: { rules: { [SPACE]: { off: true } } } });
	assert.deepEqual(await moveHouseJobs(off.db.client, NOW, { must: ["s"] }), ["s"], "the other account is switched off");
	const alone = world([account(CLORE)], { machines: [machine(CLORE)], steps });
	assert.deepEqual(await moveHouseJobs(alone.db.client, NOW, { must: ["render", "child"] }), ["render", "child"], "with one account there is nowhere else");
	// Looked at by itself, the follow-up of a step stays with the machine that does that step.
	const usual = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps, saved: { rules: { [CLORE]: { off: true } } } });
	assert.deepEqual([(await look(usual.db)).child, (await look(usual.db)).render], [CLORE, SPACE]);
});

test("only the steps of one machine or pool are looked at when that is what was asked", async (t) => {
	quiet(t);
	const { db } = world([account(SPACE_2)], { machines: [machine(SPACE_2)], steps: { a: { at: CLORE }, b: { at: SPACE, of: ANA } } });
	assert.deepEqual(await look(db, { target: targetOf(SPACE) }), { a: CLORE, b: SPACE_2 });
	assert.deepEqual(await look(db), { a: SPACE_2, b: SPACE_2 });
});

test("a step that a machine takes at that moment, or that another server moved, is left alone", async (t) => {
	quiet(t);
	for (const meanwhile of [(j: Row) => (j.status = "running"), (j: Row) => (j.args = { ...(j.args as Row), ...workflowMachineArgs(targetOf(SPACE_2), BOB, NOW) }), (j: Row) => (j.status = "canceled")]) {
		const { db, called } = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps: { s: { at: CLORE } }, saved: { rules: { [CLORE]: { off: true } } } });
		const { from } = db.client;
		let reads = 0;
		db.client.from = (table: string) => {
			// Read first, written after it.
			if (table === "mcp_jobs" && ++reads === 2) meanwhile(jobOf(db, "s"));
			return from(table);
		};
		await moveHouseJobs(db.client, NOW);
		const { args } = jobOf(db, "s");
		assert.notEqual(stampOf({ args }), targetOf(SPACE));
		assert.deepEqual([db.tables.paid_runs[0].machine_on, called], [CLORE, []], "nor its run's row, and no machine is called");
	}
});

test("what cannot be read moves nothing, and is said", async (t) => {
	quiet(t);
	// The database moved one step and its answer was lost: the others go on, and are offered.
	const steps: Record<string, Step> = { lost: { at: CLORE, waited: 2 * MIN }, s: { at: CLORE, of: ANA } };
	const half = world([account(CLORE), account(CLORE_2)], { machines: [machine(CLORE_2)], steps, saved: { rules: { [CLORE]: { off: true } } } });
	const { from: ask } = half.db.client;
	let writes = 0;
	half.db.client.from = (table: string) => {
		const q = ask(table);
		const { update } = q;
		if (table === "mcp_jobs") q.update = (...a: unknown[]) => {
			const answer = update.apply(q, a);
			const { then } = answer;
			if (++writes === 1) answer.then = (ok: (v: unknown) => unknown, no: never) => then.call(answer, () => ok({ data: null, error: { message: "no answer" } }), no);
			return answer;
		};
		return q;
	};
	await moveHouseJobs(half.db.client, NOW);
	assert.deepEqual(["lost", "s"].map((id) => refOf(stampOf(jobOf(half.db, id)))), [CLORE_2, CLORE_2]);
	assert.deepEqual([writes, half.called], [2, ["clore-aaaaaaaaaa-a.test"]]);
	for (const table of ["mcp_jobs", "ghl_workflow_backends", "worker_instances", "paid_runs"]) {
		const { db } = world([account(CLORE), account(SPACE)], { machines: [machine(SPACE)], steps: { s: { at: CLORE } }, saved: { rules: { [CLORE]: { off: true } } } });
		const { from } = db.client;
		const away = new Proxy({}, { get: (_t, name) => (name === "then" ? (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "no answer" } }).then(ok) : () => away) });
		db.client.from = (name: string) => (name === table ? away : from(name));
		await assert.rejects(moveHouseJobs(db.client, NOW), /no answer/, table);
		assert.deepEqual([jobOf(db, "s").status, stampOf(jobOf(db, "s"))], ["pending", targetOf(CLORE)]);
	}
});
