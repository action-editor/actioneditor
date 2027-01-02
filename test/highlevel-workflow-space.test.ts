/**
 * HighLevel workflows on an agency's or a location's own Hugging Face worker
 * Space: signed job
 * stamps, which machine may take a stamped job (only the scope's Space, never
 * our boxes or anyone else's machine), the Space being made in their account
 * and linking itself with its code, and stamped jobs failing when the Space
 * never comes up.
 */
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { splitFleetJobs } from "../lib/fleet/entitlement-gate";
import { base64url, equalInConstantTime, hmacSha256, sha256 } from "../lib/fleet/hmac-sha256";
import { filterForMachine, filterRowsForMachine, machineMayServeUser } from "../lib/fleet/machine-owner";
import { liveRunnerKinds, toolHasLiveRunner } from "../lib/fleet/lane-liveness";
import { assignForInstance, jobsForInstance } from "../lib/fleet/scheduler";
import { holdArgs } from "../lib/fleet/own-cloud-hosts";
import { OWN_MACHINE_LANGUAGE_ARG } from "../lib/fleet/own-machine-language";
import { runnerKindsFor } from "../lib/mcp/job-lanes";
import { workerJobAccess } from "../lib/fleet/worker-job-access";
import {
	isWorkflowMachineId,
	signWorkflowStamp,
	verifyWorkflowStamp,
	WORKFLOW_HOUSE,
	WORKFLOW_MACHINE_ARG,
	WORKFLOW_STAMP_TTL_MS,
	workflowJobAllowed,
	workflowMachineArgs,
	workflowMachineId,
	workflowPoolId,
	workflowMachineOf,
} from "../lib/fleet/workflow-stamp";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot, siteSettingsLoaded } from "../lib/site/settings";
import { fakeTables } from "./helpers/fake-tables";
import { readSource } from "./helpers/read-source";
import { type DbHooks, type Row, sealedConnection, type Tables, workflowDb } from "./helpers/workflow-db";

const ENV = { GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests" };
process.env.GHL_WORKFLOW_ACTION_SECRET = ENV.GHL_WORKFLOW_ACTION_SECRET;
process.env.WORKER_APP_BASE_URL ??= "https://www.actioneditor.com";
process.env.WORKER_TOKEN_SECRET ??= "worker-secret-for-tests";
process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
// Nothing here may reach a provider: a test that forgets its stand-in fails instead.
globalThis.fetch = (async (url: unknown) => assert.fail(`a test asked ${String(url)}`)) as never;

const BOB = "22222222-2222-4222-8222-222222222222";
const ALICE = "11111111-1111-4111-8111-111111111111";
const SPACE = workflowMachineId("company", "co1");
const OTHER_SPACE = workflowMachineId("location", "loc9");
// The real clock: filterForMachine and the fleet gate check stamps against Date.now(), so a fixed day expires (it did on 2026-12-12).
const NOW = Date.now();

function stamped(userId = BOB, instance = SPACE): Record<string, unknown> {
	const args = workflowMachineArgs(instance, userId, NOW);
	assert.ok(args);
	return { templateId: "t1", ...args };
}

test("the stamp's HMAC-SHA256 (no Node API, so a client bundle can hold it) matches node:crypto", () => {
	const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
	for (const text of ["", "abc", "a".repeat(55), "a".repeat(56), "b".repeat(64), "c".repeat(1000), "naïve – 日本語 🎬"]) {
		assert.equal(hex(sha256(new TextEncoder().encode(text))), createHash("sha256").update(text).digest("hex"), `sha256 of ${text.length}`);
		for (const key of ["k", "workflow-secret-for-tests", "x".repeat(64), "y".repeat(200)]) {
			assert.equal(base64url(hmacSha256(key, text)), createHmac("sha256", key).update(text).digest("base64url"));
		}
	}
	for (const n of [0, 1, 2, 3, 4, 5, 31, 32, 33]) {
		const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + 11) & 255);
		assert.equal(base64url(bytes), Buffer.from(bytes).toString("base64url"));
	}
	assert.ok(equalInConstantTime("abc", "abc"));
	assert.ok(!equalInConstantTime("abc", "abd"));
	assert.ok(!equalInConstantTime("abc", "abcd"));
});

test("stamps: made here for one user, until they expire; anything else counts as none", () => {
	assert.equal(SPACE, "wf-hfspace-c-co1");
	assert.equal(workflowMachineId("location", "a.b/c"), "wf-hfspace-l-abc", "only id characters");
	assert.ok(isWorkflowMachineId(SPACE));
	assert.ok(!isWorkflowMachineId("hfspace-" + BOB));

	const stamp = signWorkflowStamp("machine", { instance: SPACE }, BOB, NOW, ENV);
	assert.ok(stamp);
	assert.deepEqual(verifyWorkflowStamp("machine", stamp, ["instance"], BOB, NOW, ENV), { instance: SPACE });
	assert.equal(verifyWorkflowStamp("machine", stamp, ["instance"], ALICE, NOW, ENV), null, "another user");
	assert.equal(verifyWorkflowStamp("key", stamp, ["instance"], BOB, NOW, ENV), null, "another kind");
	assert.equal(verifyWorkflowStamp("machine", stamp, ["instance"], BOB, NOW + WORKFLOW_STAMP_TTL_MS + 1, ENV), null, "expired");
	assert.equal(verifyWorkflowStamp("machine", { ...stamp, instance: OTHER_SPACE }, ["instance"], BOB, NOW, ENV), null, "changed");
	assert.equal(verifyWorkflowStamp("machine", { ...stamp, exp: stamp.exp + 1 }, ["instance"], BOB, NOW, ENV), null, "lengthened");
	assert.equal(verifyWorkflowStamp("machine", stamp, ["instance"], BOB, NOW, { GHL_WORKFLOW_ACTION_SECRET: "other" }), null, "another site's secret");
	assert.equal(verifyWorkflowStamp("machine", stamp, ["instance"], BOB, NOW, {}), null, "no secret: workflows off");
	assert.equal(signWorkflowStamp("machine", { instance: SPACE }, BOB, NOW, {}), null);

	// A stamp someone typed names nothing.
	const typed = { [WORKFLOW_MACHINE_ARG]: { instance: SPACE, user: BOB, exp: NOW + 1000, sig: "made-up" } };
	assert.equal(workflowMachineOf(typed, BOB, NOW, ENV), null);
	assert.equal(workflowMachineOf(stamped(), BOB, NOW, ENV), SPACE);
});

test("a workflow Space takes only the jobs stamped for it; a stamped job goes nowhere else", () => {
	const space = { instanceId: SPACE, provider: "hf_space", dedicatedUserId: null };
	const other = { instanceId: OTHER_SPACE, provider: "hf_space", dedicatedUserId: null };
	const fleet = { instanceId: "clore-1", provider: "clore", dedicatedUserId: null };
	const bobsOwn = { instanceId: `hfspace-${BOB}`, provider: "hf_space", dedicatedUserId: BOB };

	const job = { userId: BOB, args: stamped() };
	const plain = { userId: BOB, args: { templateId: "t1" } };
	const forged = { userId: ALICE, args: { [WORKFLOW_MACHINE_ARG]: { instance: SPACE, user: ALICE, exp: NOW + 1000, sig: "x" }, __instanceId: SPACE } };
	const copied = { userId: ALICE, args: stamped(BOB) };

	assert.deepEqual(filterForMachine(space, [job, plain, forged, copied]), [job], "its stamped job only");
	assert.deepEqual(filterForMachine(other, [job, plain]), [], "another scope's Space: nothing");
	// A stamp that does not verify (typed, expired, another secret) is still a workflow's job: it is
	// not handed to one of our boxes as if it were a plain one.
	assert.deepEqual(filterForMachine(fleet, [job, plain, forged]), [plain], "our boxes never see a stamped job, verified or not");
	assert.deepEqual(filterForMachine(bobsOwn, [job, plain]), [plain], "nor does Bob's own machine");
	assert.deepEqual(
		filterRowsForMachine(space, [{ user_id: BOB, args: job.args }, { user_id: BOB, args: plain.args }]),
		[{ user_id: BOB, args: job.args }],
	);

	// Sessions, sign-in URLs and uploads: only with a stamped job of that user.
	assert.equal(machineMayServeUser(space, BOB), false);
	assert.equal(machineMayServeUser(space, BOB, { pinnedHere: true }), false, "a pin alone is not enough");
	assert.equal(machineMayServeUser(space, BOB, { workflowHere: true }), true);
	// Nothing changes for other machines.
	assert.equal(machineMayServeUser(fleet, ALICE), true);
	assert.equal(machineMayServeUser(bobsOwn, BOB), true);
	assert.equal(machineMayServeUser(bobsOwn, ALICE, { pinnedHere: true }), false);

	assert.equal(workflowJobAllowed(fleet, job.args, BOB), false);
	assert.equal(workflowJobAllowed(space, plain.args, BOB), false);
	assert.equal(workflowJobAllowed(fleet, plain.args, BOB), true);

	// A box posting results or progress for a job.
	assert.equal(workerJobAccess({ instanceId: SPACE, machine: space }, { user_id: BOB, args: job.args, instance_id: SPACE }), "ok");
	assert.equal(workerJobAccess({ instanceId: "clore-1", machine: fleet }, { user_id: BOB, args: job.args, instance_id: "clore-1" }), "refused");
	assert.equal(workerJobAccess({ instanceId: SPACE, machine: space }, { user_id: BOB, args: plain.args }), "refused");
});

test("the scheduler: a stamped job's pin never lapses to another box", () => {
	const old = NOW - 60 * 60_000;
	const job = { id: "j1", userId: BOB, tool: "template_render_video", args: stamped(), createdAt: old };
	assert.deepEqual(jobsForInstance([job], "clore-1", { now: NOW }), []);
	assert.deepEqual(jobsForInstance([job], SPACE, { now: NOW }), [job]);
});

test("the fleet gate: a stamped job runs on its Space with no plan, credit or trial check, and is refused nowhere", async () => {
	const job = { id: "j1", userId: BOB, tool: "template_render_video", args: stamped() };
	let asked = 0;
	const never = async () => {
		asked += 1;
		return false;
	};
	const onSpace = await splitFleetJobs([job], { instanceId: SPACE, dedicatedUserId: null }, never, never, undefined, async (j) => ({ offered: j, keyed: new Set() }));
	assert.deepEqual([onSpace.allowed, onSpace.refused, asked], [[job], [], 0]);
	const onFleet = await splitFleetJobs([job], { instanceId: "clore-1", dedicatedUserId: null }, never, never, undefined, async (j) => ({ offered: j, keyed: new Set() }));
	assert.deepEqual([onFleet.allowed, onFleet.refused, asked], [[], [], 0], "left alone, not failed with an upgrade error");
	const plain = { id: "j2", userId: BOB, tool: "template_render_video", args: {} };
	const plainOnSpace = await splitFleetJobs([plain], { instanceId: SPACE, dedicatedUserId: null }, never, never, undefined, async (j) => ({ offered: j, keyed: new Set() }));
	assert.deepEqual(plainOnSpace.allowed, []);
});

// ─── The Space in their account ───

type Call = { url: string; method: string; body: Record<string, unknown> | null; auth: string | null };

function hf(answers: Record<string, number>): { calls: Call[]; fetch: typeof fetch } {
	const calls: Call[] = [];
	const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push({
			url,
			method: init?.method ?? "GET",
			body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
			auth: new Headers(init?.headers).get("authorization"),
		});
		const key = Object.keys(answers).find((k) => url.endsWith(k));
		return new Response("{}", { status: key ? answers[key] : 200 });
	}) as typeof fetch;
	return { calls, fetch: f };
}

test("connecting Hugging Face makes a private copy of our worker Space in their account, with a link code", async () => {
	const { prepareWorkflowSpace, HF_WORKER_SPACE, spaceUrlFor, isWorkflowLinkCode } = await import("../integrations/highlevel-workflows/space");
	const env = { WORKER_APP_BASE_URL: "https://www.actioneditor.com", WORKER_TOKEN_SECRET: "worker-secret-for-tests" };
	const none = hf({});
	const refused = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, none.fetch, { ...env, WORKER_APP_BASE_URL: undefined });
	assert.match("error" in refused ? refused.error : "", /^A Space could not link to this site\. Set PUBLIC_APP_URL/);
	assert.deepEqual(none.calls, [], "nothing is made in their account");
	// Without the secret the connection is made all the same: steps keep files in it, and its Space works once the secret is set.
	const made = hf({});
	const out = await prepareWorkflowSpace({ token: "hf_secret_token", account: "acme", scope: "company", id: "co1" }, made.fetch, { ...env, WORKER_TOKEN_SECRET: undefined });
	assert.ok("details" in out);
	assert.equal(made.calls[0].url, `https://huggingface.co/api/spaces/${HF_WORKER_SPACE}/duplicate`);
	assert.equal(made.calls[0].auth, "Bearer hf_secret_token");
	const body = made.calls[0].body as { repository: string; private: boolean; hardware: string; secrets: { key: string; value: string }[]; variables: { key: string; value: string }[] };
	assert.deepEqual([body.repository, body.private, body.hardware], ["acme/action-editor-workflows", true, "cpu-basic"]);
	assert.equal(body.secrets[0].key, "AE_API_KEY");
	assert.ok(isWorkflowLinkCode(body.secrets[0].value));
	// Its models download from Hugging Face itself, not from the mirror our image names (our storage, our bill).
	assert.deepEqual(body.variables, [
		{ key: "AE_APP_URL", value: "https://www.actioneditor.com" },
		{ key: "HF_MIRROR_BASE", value: "https://huggingface.co" },
	]);
	assert.deepEqual(Object.keys(out.details).sort(), ["linkHash", "machine", "space", "spaceUrl"]);
	assert.equal(out.details.machine, SPACE);
	assert.equal(out.details.spaceUrl, "https://acme-action-editor-workflows.hf.space");
	assert.ok(!JSON.stringify(out).includes(body.secrets[0].value), "only a hash of the code is kept");
	assert.equal(spaceUrlFor("Big_Co/my.space"), "https://big-co-my-space.hf.space");

	// A location's Space has its own name, so an agency and its location never share one.
	const loc = hf({});
	await prepareWorkflowSpace({ token: "t", account: "acme", scope: "location", id: "LOC-123" }, loc.fetch, env);
	assert.equal((loc.calls[0].body as { repository: string }).repository, "acme/action-editor-workflows-loc123");
	// So has this site's own, for paid runs: its owner's agency may be connected with the same account.
	const house = hf({});
	const ours = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: WORKFLOW_HOUSE }, house.fetch, env);
	assert.equal((house.calls[0].body as { repository: string }).repository, "acme/action-editor-workflows-house");
	assert.ok("details" in ours);
	assert.deepEqual([ours.details.space, ours.details.machine], ["acme/action-editor-workflows-house", "wf-hfspace-c-house"]);

	// Theirs from an earlier connection, maybe with another site: this site's address before the new code, then a restart.
	const again = hf({ "/duplicate": 409 });
	const refreshed = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, again.fetch, { ...env, WORKER_APP_BASE_URL: "https://video.example.com" });
	assert.ok("details" in refreshed);
	const said = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url.replace("https://huggingface.co/api/spaces/", "")}${c.body?.key ? ` ${c.body.key}` : ""}`);
	const steps = [
		`POST ${HF_WORKER_SPACE}/duplicate`,
		"POST acme/action-editor-workflows/variables AE_APP_URL",
		"POST acme/action-editor-workflows/secrets AE_API_KEY",
		"POST acme/action-editor-workflows/variables HF_MIRROR_BASE",
		"POST acme/action-editor-workflows/restart",
	];
	assert.deepEqual(said(again.calls), steps);
	assert.equal(again.calls[1].body?.value, "https://video.example.com");
	// Neither is kept half done: the person reads that the connection was not made. Without the address no code is sent.
	for (const [refuses, asked] of [["/variables", 2], ["/secrets", 3]] as const) {
		const stuck = hf({ "/duplicate": 409, [refuses]: 500 });
		assert.deepEqual(await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, stuck.fetch, env), {
			error: "Hugging Face answered 500 while making your Space. Try again in a minute.",
		});
		assert.deepEqual(said(stuck.calls), steps.slice(0, asked));
	}

	const readOnly = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, hf({ "/duplicate": 403 }).fetch, env);
	assert.match((readOnly as { error: string }).error, /write access/);
	const free = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, hf({ "/duplicate": 402 }).fetch, env);
	assert.match((free as { error: string }).error, /PRO/);
});

// A database with the two tables the link and the sweep use.
function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
	const get = (row: Record<string, unknown>, col: string): unknown => {
		const path = col.split(/->>?/);
		// A row from before named keys is the scope's default connection.
		if (path.length === 1) return col === "key_id" ? (row[col] ?? "") : row[col];
		return path.reduce<unknown>((at, name) => (at as Record<string, unknown> | null | undefined)?.[name], row) ?? null;
	};
	const from = (name: string) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let patch: Record<string, unknown> | null = null;
		let insert: Record<string, unknown> | null = null;
		let sortBy = "";
		let most: number | undefined;
		const rows = () => {
			const found = (tables[name] ??= []).filter((r) => filters.every((f) => f(r)));
			if (sortBy) found.sort((a, b) => String(get(a, sortBy)).localeCompare(String(get(b, sortBy))));
			return found.slice(0, most);
		};
		const q = {
			select: () => q,
			like: (c: string, pattern: string) => (filters.push((r) => String(get(r, c) ?? "").startsWith(pattern.replace(/%$/, ""))), q),
			order: (c: string) => ((sortBy = c), q),
			eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), q),
			neq: (c: string, v: unknown) => (filters.push((r) => get(r, c) !== v), q),
			is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), q),
			not: (c: string, _op: string, _v: unknown) => (filters.push((r) => get(r, c) != null), q),
			limit: (n: number) => ((most = n), q),
			update: (p: Record<string, unknown>) => ((patch = p), q),
			insert: (p: Record<string, unknown>) => ((insert = p), q),
			maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
			then: (ok: (v: { data: unknown; error: null }) => unknown, no?: (e: unknown) => unknown) => {
				try {
					if (insert) tables[name].push({ ...insert });
					else if (patch) for (const r of rows()) Object.assign(r, patch);
					return Promise.resolve(ok({ data: insert || patch ? null : rows(), error: null }));
				} catch (e) {
					return no ? Promise.resolve(no(e)) : Promise.reject(e);
				}
			},
		};
		return q;
	};
	return { from } as never;
}

test("the Space links with its code as the scope's workflow machine, with no owner; a wrong code links nothing", async () => {
	const { prepareWorkflowSpace, linkWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	const made = hf({});
	const out = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, made.fetch);
	assert.ok("details" in out);
	const code = (made.calls[0].body as { secrets: { value: string }[] }).secrets[0].value;
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [{ company_id: "co1", location_id: null, provider: "huggingface", secret_sealed: "x", details: out.details }],
		worker_instances: [],
	};
	const db = fakeDb(tables);

	assert.equal(await linkWorkflowSpace(db, "aewf_not-the-code-at-all-xxxxxxxx", "https://acme-action-editor-workflows.hf.space"), null);
	assert.equal(await linkWorkflowSpace(db, "ec_a-person-s-api-key", null), null);
	assert.equal(tables.worker_instances.length, 0);

	const linked = await linkWorkflowSpace(db, code, "https://acme-renamed.hf.space");
	assert.ok(linked);
	assert.equal(linked.instanceId, SPACE);
	assert.equal(linked.appBaseUrl, "https://www.actioneditor.com");
	const row = tables.worker_instances[0];
	assert.deepEqual([row.instance_id, row.provider, row.dedicated_user_id, row.enabled, row.image_family], [SPACE, "hf_space", null, true, "browser-editor"]);
	assert.equal(row.control_token, linked.controlToken);
	assert.equal((tables.ghl_workflow_backends[0].details as Record<string, string>).spaceUrl, "https://acme-renamed.hf.space", "its own address, for waking it");

	// A restart links again with the same token, also on a site without WORKER_TOKEN_SECRET: no new code would help it.
	const secret = process.env.WORKER_TOKEN_SECRET;
	delete process.env.WORKER_TOKEN_SECRET;
	const again = await linkWorkflowSpace(db, code, null).finally(() => {
		process.env.WORKER_TOKEN_SECRET = secret;
	});
	assert.equal(again?.controlToken, linked.controlToken);
	assert.equal(tables.worker_instances.length, 1);
});

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const HOUSE_SPACE = workflowMachineId("company", WORKFLOW_HOUSE);
/** A step's job that waits for a Space. */
const waits = (id: string, waitedMs: number, machine = SPACE, over: { stampedAt?: number; args?: Row } = {}): Row => ({
	id,
	status: "pending",
	created_at: iso(NOW - waitedMs),
	args: { templateId: "t1", ...workflowMachineArgs(machine, BOB, over.stampedAt ?? NOW), ...over.args },
});
/** A scope's connected Space. `quietSince`: when upkeep found it silent. */
const connected = (machine = SPACE, quietSince?: number) => {
	const company = machine === HOUSE_SPACE ? WORKFLOW_HOUSE : machine.replace(/^wf-hfspace-c-/, "");
	return sealedConnection("huggingface", { machine, space: "acme/action-editor-workflows", ...(quietSince === undefined ? {} : { quietSince: String(quietSince) }) }, { company });
};
const spaceMachine = (over: Row = {}): Row => ({ instance_id: SPACE, provider: "hf_space", status: "ready", enabled: true, last_seen_at: iso(NOW - 5_000), ...over });
const byId = (tables: Tables) => Object.fromEntries(tables.mcp_jobs.map((j) => [j.id, j]));

test("a step is not refused for want of an address while this server could not read its settings: the address may be one of them", async () => {
	const { loadBackendRows } = await import("../integrations/highlevel-workflows/backend-store");
	const db = fakeTables({ ghl_workflow_backends: [await sealedConnection("huggingface", {})] }).client;
	const wait = async () => (await loadBackendRows(db, "co1", "loc1"))[0].wait;
	const address = process.env.WORKER_APP_BASE_URL;
	delete process.env.WORKER_APP_BASE_URL;
	try {
		assert.deepEqual([siteSettingsLoaded(), await wait()], [false, undefined]);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
		assert.match(String(await wait()), /until its owner sets PUBLIC_APP_URL/);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, address: "https://video.example.com" });
		assert.equal(await wait(), undefined);
	} finally {
		process.env.WORKER_APP_BASE_URL = address;
	}
});

test("a stamped job waits for its sleeping Space and wakes it; after 20 minutes it fails, never handed to our boxes", async () => {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const { sweepWorkflowSpaceJobs, SPACE_START_WAIT_MS } = await import("../integrations/highlevel-workflows/space");
	const tables: Tables = {
		mcp_jobs: [
			waits("young", MIN),
			waits("old", SPACE_START_WAIT_MS + 1),
			waits("paid", SPACE_START_WAIT_MS + 1, HOUSE_SPACE),
			{ id: "plain", status: "pending", created_at: iso(NOW - SPACE_START_WAIT_MS - 1), args: {} },
		],
		worker_instances: [],
		ghl_workflow_backends: [await connected(SPACE, NOW - 5 * MIN), await connected(HOUSE_SPACE, NOW - 5 * MIN)],
	};
	const woken: string[] = [];
	const out = await sweepWorkflowSpaceJobs(workflowDb(tables), NOW, async (id) => woken.push(id));
	assert.deepEqual(out, { waiting: 3, failed: 2 });
	const { old, paid, young, plain } = byId(tables);
	assert.equal(old.status, "error");
	assert.match(String(old.error), /^Your Hugging Face Space for HighLevel workflows did not start within 20 minutes\. Open it on huggingface\.co/);
	// A paid run's reader has no Space to open.
	assert.deepEqual([paid.status, paid.error], ["error", "Action Editor's machines are not available right now. Nothing was charged."]);
	assert.equal(young.status, "pending");
	assert.equal(plain.status, "pending", "other jobs are not this sweep's");
	assert.deepEqual(woken, [SPACE]);
	assert.equal((old.args as Row).__instanceId, SPACE, "the pin was never removed");
});

test("a Space that was told to be quiet is up: nobody restarts it for a step that waits", async () => {
	const { sweepWorkflowSpaceJobs } = await import("../integrations/highlevel-workflows/space");
	for (const [quietUntil, restarted] of [
		[NOW + MIN, []],
		[NOW - 2 * MIN, [SPACE]],
	] as const) {
		const tables: Tables = {
			mcp_jobs: [waits("s", MIN)],
			worker_instances: [spaceMachine({ last_seen_at: iso(NOW - 4 * MIN), quiet_until: iso(quietUntil) })],
			ghl_workflow_backends: [await connected()],
		};
		const woken: string[] = [];
		await sweepWorkflowSpaceJobs(workflowDb(tables), NOW, async (id) => woken.push(id));
		assert.deepEqual([woken, tables.mcp_jobs[0].status], [restarted, "pending"]);
	}
});

test("a Space where a step runs is called every few minutes, so that it does not fall asleep under it", async () => {
	const { sweepWorkflowSpaceJobs } = await import("../integrations/highlevel-workflows/space");
	const other = workflowMachineId("company", "co-long-run");
	const running = (id: string, instance: string): Row => ({ ...waits(id, 40 * MIN, instance), status: "running" });
	const tables: Tables = {
		mcp_jobs: [running("a", other), running("b", other), running("pool", workflowPoolId("clore", "editor", "company", "co1")), { ...waits("over", 40 * MIN, HOUSE_SPACE), status: "done" }],
		worker_instances: [spaceMachine({ instance_id: other, last_seen_at: iso(NOW) })],
		ghl_workflow_backends: [await connected(other)],
	};
	const called: string[] = [];
	const pass = (now: number) => sweepWorkflowSpaceJobs(workflowDb(tables), now, async (id) => called.push(id));
	assert.deepEqual(await pass(NOW), { waiting: 0, failed: 0 });
	assert.deepEqual(called, [other], "once for both of its steps, though it is awake");
	assert.ok(tables.mcp_jobs.every((j) => j.status === (j.id === "over" ? "done" : "running")));
	// The real call is remembered: the next ones are three minutes apart.
	const { wakeWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	await wakeWorkflowSpace(workflowDb(tables), other, NOW, (async () => new Response("ok")) as never);
	await pass(NOW + 3 * MIN - 1_000);
	assert.deepEqual(called, [other]);
	await pass(NOW + 3 * MIN);
	assert.deepEqual(called, [other, other]);
	tables.mcp_jobs = tables.mcp_jobs.map((j) => ({ ...j, status: "done" }));
	await pass(NOW + 30 * MIN);
	assert.equal(called.length, 2, "nothing runs there any more, and it may sleep");
});

test("no scope's long line hides the waiting steps of another scope's Space", async () => {
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	const { sweepWorkflowSpaceJobs, SPACE_START_WAIT_MS } = await import("../integrations/highlevel-workflows/space");
	const other = workflowMachineId("company", "co2");
	const tables: Tables = {
		mcp_jobs: [
			...Array.from({ length: 1_100 }, (_, i) => waits(`line${i}`, 15 * MIN)),
			...Array.from({ length: 250 }, (_, i) => waits(`pool${i}`, 60 * MIN, workflowPoolId("clore", "editor", "company", "co1"))),
			waits("new", MIN, other),
			waits("late", SPACE_START_WAIT_MS, HOUSE_SPACE),
		],
		worker_instances: [spaceMachine()],
		ghl_workflow_backends: [await connected(), await connected(other), await connected(HOUSE_SPACE, NOW - 5 * MIN)],
	};
	const woken: string[] = [];
	// The late one is the oldest, so its line is read first; the other scope's comes after a full read.
	assert.deepEqual(await sweepWorkflowSpaceJobs(workflowDb(tables), NOW, async (id) => woken.push(id)), { waiting: 1_001, failed: 1 });
	assert.deepEqual(woken, [other]);
	assert.ok(tables.mcp_jobs.every((j) => j.id === "late" || j.status === "pending"));
});

test("the 20 minutes count from the second try, and from when the Space was last heard from", async () => {
	const { sweepWorkflowSpaceJobs } = await import("../integrations/highlevel-workflows/space");
	/** What becomes of a step that has waited for 35 minutes. */
	const after = async (over: { machine?: Row; requeuedAt?: number; quietSince?: number; at?: number }) => {
		const tables: Tables = {
			mcp_jobs: [waits("s", 35 * MIN, SPACE, { args: over.requeuedAt === undefined ? {} : { __requeuedAt: over.requeuedAt } })],
			worker_instances: over.machine ? [spaceMachine(over.machine)] : [],
			ghl_workflow_backends: [await connected(SPACE, over.quietSince)],
		};
		await sweepWorkflowSpaceJobs(workflowDb(tables), over.at ?? NOW, async () => undefined);
		return tables.mcp_jobs[0].status;
	};
	const quiet = { quietSince: NOW - 5 * MIN };
	assert.equal(await after(quiet), "error");
	assert.equal(await after({ ...quiet, requeuedAt: NOW - 2 * MIN }), "pending", "its Space was lost, and it was put back");
	assert.equal(await after({ ...quiet, machine: { last_seen_at: iso(NOW - 6 * MIN) } }), "pending", "it restarts");
	assert.equal(await after({ ...quiet, machine: { last_seen_at: iso(NOW - 25 * MIN) } }), "error");
	assert.equal(await after({ ...quiet, machine: { last_seen_at: iso(NOW - 25 * MIN), quiet_until: iso(NOW - 22 * MIN) } }), "error");
	assert.equal(await after({ ...quiet, machine: { last_seen_at: iso(NOW - 25 * MIN), quiet_until: iso(NOW - 6 * MIN) } }), "pending", "it was told to be quiet until then");
	// A Space that was turned off goes on reporting, and takes nothing.
	assert.equal(await after({ ...quiet, machine: { enabled: false } }), "error");
});

test("a Space silent while this site was away gets three minutes to report before a step fails", async () => {
	const { sweepWorkflowSpaceJobs, SPACE_QUIET_MS } = await import("../integrations/highlevel-workflows/space");
	const tables: Tables = {
		mcp_jobs: [waits("s", 50 * MIN)],
		// The last thing found silent was weeks ago, and it has reported since.
		worker_instances: [spaceMachine({ last_seen_at: iso(NOW - 40 * MIN) })],
		ghl_workflow_backends: [await connected(SPACE, NOW - 30 * 24 * 60 * MIN)],
	};
	const pass = (now: number) => sweepWorkflowSpaceJobs(workflowDb(tables), now, async () => undefined);
	await pass(NOW);
	assert.equal(tables.mcp_jobs[0].status, "pending");
	assert.equal((tables.ghl_workflow_backends[0].details as Row).quietSince, String(NOW));
	await pass(NOW + SPACE_QUIET_MS - 1_000);
	assert.equal(tables.mcp_jobs[0].status, "pending");
	const back = structuredClone(tables);
	await pass(NOW + SPACE_QUIET_MS);
	assert.equal(tables.mcp_jobs[0].status, "error");
	// It reports in time: nothing fails, then or when it is silent once more.
	back.worker_instances[0].last_seen_at = iso(NOW + SPACE_QUIET_MS - 1_000);
	await sweepWorkflowSpaceJobs(workflowDb(back), NOW + SPACE_QUIET_MS, async () => undefined);
	await sweepWorkflowSpaceJobs(workflowDb(back), NOW + SPACE_QUIET_MS + 5 * MIN, async () => undefined);
	assert.equal(back.mcp_jobs[0].status, "pending");
	// What an admin saves meanwhile is not written over.
	const saved = structuredClone(back);
	(saved.ghl_workflow_backends[0].details as Row).quietSince = "0";
	await sweepWorkflowSpaceJobs(
		workflowDb(saved, {
			before: (q) => {
				if (q.op === "update" && q.table === "ghl_workflow_backends") saved.ghl_workflow_backends[0].updated_at = iso(NOW + 1);
			},
		}),
		NOW + 60 * MIN,
		async () => undefined,
	);
	assert.equal((saved.ghl_workflow_backends[0].details as Row).quietSince, "0");
});

test("a step ends when its day is over though the Space is up, and when Hugging Face was disconnected", async () => {
	const { sweepWorkflowSpaceJobs } = await import("../integrations/highlevel-workflows/space");
	const DAY = WORKFLOW_STAMP_TTL_MS;
	const up: Tables = { mcp_jobs: [waits("turn", DAY - MIN, SPACE, { stampedAt: NOW - DAY + MIN }), waits("over", DAY + 1, SPACE, { stampedAt: NOW - DAY - 1 })], worker_instances: [spaceMachine()], ghl_workflow_backends: [await connected()] };
	assert.deepEqual(await sweepWorkflowSpaceJobs(workflowDb(up), NOW, async () => assert.fail("it is up")), { waiting: 2, failed: 1 });
	assert.equal(byId(up).turn.status, "pending");
	assert.match(String(byId(up).over.error), /waited a day for your Hugging Face Space/);
	const gone: Tables = { mcp_jobs: [waits("young", 19 * MIN), waits("old", 20 * MIN)], worker_instances: [spaceMachine({ enabled: false })], ghl_workflow_backends: [] };
	assert.equal((await sweepWorkflowSpaceJobs(workflowDb(gone), NOW, async () => assert.fail("nothing to wake"))).failed, 1);
	assert.equal(byId(gone).young.status, "pending", "a key that is being replaced is gone for a moment too");
	assert.match(String(byId(gone).old.error), /^Hugging Face was disconnected before its Space took this step/);
});

test("Spaces are woken side by side, and one that cannot be woken is no trouble for the rest", async () => {
	const { sweepWorkflowSpaceJobs } = await import("../integrations/highlevel-workflows/space");
	const other = workflowMachineId("company", "co2");
	const tables: Tables = { mcp_jobs: [waits("a", MIN), waits("b", MIN, other)], worker_instances: [], ghl_workflow_backends: [await connected(), await connected(other)] };
	let both: (() => void) | undefined;
	const second = new Promise<void>((done) => (both = done));
	const woken: string[] = [];
	const out = await sweepWorkflowSpaceJobs(workflowDb(tables), NOW, async (id) => {
		woken.push(id);
		if (woken.length === 2) both?.();
		await second;
		throw new Error("no answer");
	});
	assert.deepEqual([out, woken.sort()], [{ waiting: 2, failed: 0 }, [SPACE, other]]);
	await assert.rejects(sweepWorkflowSpaceJobs(workflowDb(tables, { fail: (q) => q.table === "ghl_workflow_backends" && "away" }), NOW + 60 * MIN, async () => undefined), /not read/, "nothing fails on what could not be read");
	assert.deepEqual(tables.mcp_jobs.map((j) => j.status), ["pending", "pending"]);
});

test("a database that does not answer is no refusal: the Space's pause is not taken as done, and its link is tried again", async () => {
	const { linkWorkflowSpace, pauseWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	const { linkPoolReplica } = await import("../integrations/highlevel-workflows/pool");
	const away = (table: string) => workflowDb({ ghl_workflow_backends: [], worker_instances: [] }, { fail: (q) => q.table === table && "away" });
	assert.equal(await pauseWorkflowSpace(away("ghl_workflow_backends"), "company", "co1", (async () => assert.fail("asked")) as never), false, "its connection is kept, and pausing is tried again");
	assert.equal(await pauseWorkflowSpace(away("none"), "company", "co1"), true, "no Space to pause");
	const code = `aewf_${"x".repeat(30)}`;
	await assert.rejects(linkWorkflowSpace(away("ghl_workflow_backends"), code, null), /away/);
	await assert.rejects(linkPoolReplica(away("ghl_workflow_backends"), code, "3f2a1b9c00004000"), /away/);
	const known: Tables = { ghl_workflow_backends: [{ ...(await connected()), details: { machine: SPACE, linkHash: createHash("sha256").update(code).digest("hex") } }], worker_instances: [] };
	await assert.rejects(linkWorkflowSpace(workflowDb(known, { fail: (q) => q.table === "worker_instances" && "away" }), code, null), /away/);
	assert.equal(known.worker_instances.length, 0, "no second control token for a machine that may have one");
	// The route says so, and the Space's start asks again after anything but a refusal.
	assert.match(readSource("app/api/worker/own-cloud-link/route.ts"), /status: 503/);
	assert.match(readSource("workers/browser-editor-space/entry.sh"), /curl -fsS --retry 8 /);
});

test("AI images and video: the studio route opens the scope's Hugging Face sign-in for its own Space's machine only", async () => {
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const { seal } = await import("../lib/credentials/seal");
	const { workflowSpaceToken } = await import("../integrations/highlevel-workflows/space");
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [
			{
				company_id: "co1",
				location_id: null,
				provider: "huggingface",
				secret_sealed: seal("ghl-workflow-backends", "company:co1:huggingface", "hf_agency_token"),
				details: { machine: SPACE },
			},
		],
	};
	assert.equal(await workflowSpaceToken(fakeDb(tables), SPACE), "hf_agency_token");
	assert.equal(await workflowSpaceToken(fakeDb(tables), OTHER_SPACE), null, "another scope's machine has no sign-in here");
	assert.equal(await workflowSpaceToken(fakeDb(tables), "clore-123"), null, "not a workflow machine");
	// Sealed for another scope: it does not open.
	tables.ghl_workflow_backends[0].secret_sealed = seal("ghl-workflow-backends", "company:co2:huggingface", "hf_other");
	assert.equal(await workflowSpaceToken(fakeDb(tables), SPACE), null);
});

test("AI images and video: the route takes a workflow call only from a box page, stamped for that user", async () => {
	const fs = await import("node:fs");
	const route = fs.readFileSync(new URL("../app/api/compute/huggingface/studio/route.ts", import.meta.url), "utf8");
	assert.match(route, /const machine = fromBox \? workflowMachineOf\(\{ \[WORKFLOW_MACHINE_ARG\]: stamp \}, userId\) : null;/);
	assert.match(route, /workflow \? \{ token: workflow\.token, bucket: null, savedBucket: null \}/, "the scope's token, no bucket");
	assert.match(route, /if \(!workflow\) \{\s*try \{\s*await ensureStudioBucket\(userId, connection\);/, "no bucket is made in anyone's account for it");
	assert.match(route, /if \(workflow && op !== "inputs" && op !== "call" && op !== "cleanup"\)/);

	// The Space's page: a stamped media call goes to the studio with the stamp, whatever its own settings,
	// and never to the site's cloud generation.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /if \(args\[WORKFLOW_MACHINE_ARG\] !== undefined\) return true;/, "the stamp is an object: any stamp, never only a string");
	assert.match(ops, /return \{ config: \{ \.\.\.HF_STUDIO_CONFIG, workflow \}, local: false \};/);
	const runner = fs.readFileSync(new URL("../packages/actioneditor-editor/services/hf-studio-runner.ts", import.meta.url), "utf8");
	assert.match(runner, /const way: HfStudioWay \| null = workflow != null \? "account" : await hfStudioWay\(fetchImpl\);/);
	const stamp = stamped().__workflowMachine;
	assert.equal(typeof stamp, "object", "what the page receives is the signed object");
});

/** A CPU Space as its heartbeat leaves its row: the light tier, no owner. */
function cpuMachine(over: Record<string, unknown> = {}) {
	return {
		instanceId: SPACE, provider: "hf_space", providerServerId: null, status: "ready", enabled: true, controlUrl: null, controlToken: "t",
		maxContexts: 3, gpuMode: "chrome", contexts: 0, lastSeenAt: NOW, features: { llm_gemma270m: "pass", tts_kokoro: "pass", stt_whisper: "pass" },
		spot: false, imageTag: "browser-editor-sha-1", imageFamily: "browser-editor", llmTier: "gemma270m", dedicatedUserId: null, notes: null, ...over,
	} as never;
}

function offered(machine: never, tool: string, args: Record<string, unknown>, others: never[] = [], list: "interactiveJobs" | "backgroundJobs" = "interactiveJobs"): boolean {
	const out = assignForInstance({
		instanceId: (machine as { instanceId: string }).instanceId, machine, machines: [machine, ...others], occupancy: [],
		interactiveJobs: [], backgroundJobs: [], [list]: [{ id: "j1", userId: BOB, tool, args, createdAt: NOW }],
		now: NOW, quantumJobs: 1, quantumSec: 0, textLlm: true,
	});
	return out.users.length + out.backgroundUsers.length + out.comfyJobs.length + out.transcribeJobs.length > 0;
}

test("a scope's CPU Space is handed its own workflow's voices, transcripts and renders", () => {
	const voice = { ...stamped(), text: "Hello", voiceId: "af_heart" };
	// Its page sends a cloned one to Hugging Face's cards (test/workflow-cloned-voice.test.ts).
	const clone = { ...voice, voiceId: "clone:0b9b1a2e-0000-4000-8000-000000000000" };
	// Found 2026-12-27: these waited for ever, since the light tier refused them and nothing else may take them.
	for (const [what, args] of [["built-in", voice], ["cloned", clone]] as const) assert.equal(offered(cpuMachine(), "ai_preview_voice", args), true, what);
	// The slides of a pipeline's run are spoken like that too, whether the call, the row or the template names the voice.
	const run = { ...stamped(), pipelineId: "p1", mode: "all" };
	for (const voiceId of [undefined, "af_heart", clone.voiceId]) {
		for (const tool of ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]) assert.equal(offered(cpuMachine(), tool, { ...run, voiceId }), true, `${tool} ${voiceId}`);
	}
	for (const tool of ["source_transcribe", "project_transcribe"]) {
		assert.equal(offered(cpuMachine(), tool, stamped()), true, tool);
		assert.equal(offered(cpuMachine(), tool, stamped(), [], "backgroundJobs"), true, `${tool} in the background`);
	}
	// One of our full editors being up takes nothing away from it: that box may not run the job.
	const full = cpuMachine({ instanceId: "clore-1", provider: "clore", llmTier: "qwen9b", features: { llm_qwen9b: "pass", tts_kokoro: "pass", stt_whisper: "pass" } });
	for (const [tool, args] of [["ai_preview_voice", voice], ["ai_preview_voice", clone], ["template_render_video", stamped()], ["source_transcribe", stamped()], ["generate_run", run], ["generate_run", { ...run, voiceId: clone.voiceId }]] as const) {
		assert.equal(offered(cpuMachine(), tool, args, [full]), true, `${tool} with a full editor up`);
		assert.equal(offered(full, tool, args), false, `${tool} never on our box`);
		assert.equal(offered(cpuMachine({ instanceId: OTHER_SPACE }), tool, args), false, `${tool} never on another scope's Space`);
	}
	// The lane tables say the same, so a waiting job is not called one that nothing can run.
	const live = liveRunnerKinds([cpuMachine()], [], NOW);
	const elsewhere = liveRunnerKinds([full, cpuMachine({ instanceId: OTHER_SPACE }), cpuMachine({ instanceId: `hfspace-${BOB}`, dedicatedUserId: BOB })], [], NOW);
	for (const [tool, args] of [["ai_preview_voice", voice], ["ai_preview_voice", clone], ["source_transcribe", stamped()]] as const) {
		assert.ok(runnerKindsFor(tool, args).includes("box_chrome_light"), tool);
		const waits = (kinds: typeof live) => toolHasLiveRunner(tool, args, kinds, { userId: BOB, createdAt: NOW });
		assert.deepEqual([waits(live), waits(elsewhere)], [true, false], tool);
	}
});

test("a workflow's machine writes captions and clip ideas with its own model and translates, on a CPU too, and no other machine is given them", () => {
	const own = { [OWN_MACHINE_LANGUAGE_ARG]: true };
	const steps = [
		["generate_social_meta", { ...stamped(), ...own, queueItemId: "q1" }],
		["clip_generate_ideas", { ...stamped(), ...own, fileId: "f1" }],
		["translate", { ...stamped(), text: "Hello", source: "en", languages: ["es", "fr"] }],
	] as const;
	const full = { provider: "clore", llmTier: "qwen9b", features: { llm_qwen9b: "pass", tts_kokoro: "pass", stt_whisper: "pass" } };
	const ours = cpuMachine({ instanceId: "clore-1", ...full });
	const live = liveRunnerKinds([cpuMachine()], [], NOW);
	const others = liveRunnerKinds([ours, cpuMachine({ instanceId: OTHER_SPACE }), cpuMachine({ instanceId: `hfspace-${BOB}`, dedicatedUserId: BOB })], [], NOW);
	for (const [tool, args] of steps) {
		assert.equal(offered(cpuMachine(), tool, args), true, tool);
		assert.equal(offered(cpuMachine(full), tool, args), true, `${tool} on one with a graphics card`);
		assert.equal(offered(cpuMachine(), tool, args, [ours]), true, `${tool} with a full editor of this site up`);
		assert.equal(offered(ours, tool, args), false, `${tool} never on our box`);
		assert.equal(offered(cpuMachine({ instanceId: OTHER_SPACE }), tool, args), false, `${tool} never on another scope's Space`);
		assert.equal(offered(cpuMachine({ instanceId: `hfspace-${BOB}`, dedicatedUserId: BOB }), tool, args), false, `${tool} never on the linked person's own`);
		const waits = (kinds: typeof live) => toolHasLiveRunner(tool, args, kinds, { userId: BOB, createdAt: NOW });
		assert.deepEqual([waits(live), waits(others)], [true, false], `${tool}: a job that waits knows whether its machine is up`);
	}
	// With neither a key nor that word nothing could write it, and a translation without a stamp is a tab's.
	assert.equal(offered(cpuMachine(), "generate_social_meta", stamped()), false);
	assert.equal(offered(cpuMachine(), "clip_generate_ideas", { ...stamped(), fileId: "f1" }), false);
	assert.equal(offered(cpuMachine(), "translate", { text: "Hello", source: "en", languages: ["es"], __instanceId: SPACE }), false);
});

test("a person's own CPU Space makes built-in voices for its owner, when the job is held for it", () => {
	const OWN = `hfspace-${BOB}`;
	const own = (over: Record<string, unknown> = {}) => cpuMachine({ instanceId: OWN, dedicatedUserId: BOB, ...over });
	const plain = { text: "Hello", voiceId: "af_heart" };
	const held = holdArgs(plain, OWN, NOW);
	const full = cpuMachine({ instanceId: "clore-1", provider: "clore", llmTier: "qwen9b", features: { llm_qwen9b: "pass", tts_kokoro: "pass", stt_whisper: "pass" } });
	assert.equal(offered(own(), "ai_preview_voice", held), true);
	assert.equal(offered(own(), "ai_preview_voice", plain), false, "not held for it");
	assert.equal(offered(own({ dedicatedUserId: "someone-else" }), "ai_preview_voice", held), false);
	assert.equal(offered(own(), "ai_preview_voice", { ...held, voiceId: "clone:0b9b1a2e-0000-4000-8000-000000000000" }), false, "a cloned voice needs a graphics card");
	assert.equal(offered(full, "ai_preview_voice", held), false, "held for the Space");
	// The lane tables say the same.
	assert.ok(runnerKindsFor("ai_preview_voice", held).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("ai_preview_voice", { ...held, voiceId: "clone:x" }).includes("box_chrome_light"));
	const live = liveRunnerKinds([own()], [], NOW);
	const servedFor = (userId: string, args: Record<string, unknown>) => toolHasLiveRunner("ai_preview_voice", args, live, { userId, createdAt: NOW });
	assert.deepEqual([servedFor(BOB, held), servedFor(BOB, plain)], [true, true]);
	assert.deepEqual([servedFor(BOB, { ...plain, voiceId: "clone:x" }), servedFor("someone-else", plain)], [false, false]);
});

test("nothing widens for other light machines, or for a cloned voice without a workflow's Space", () => {
	const plain = { text: "Hello", voiceId: "af_heart" };
	const clone = { text: "Hello", voiceId: "clone:0b9b1a2e-0000-4000-8000-000000000000" };
	// A rented pool's own machines have a graphics card; one that has none is not handed a cloned voice.
	const pool = workflowPoolId("clore", "editor", "company", "co1");
	const pooled = { ...clone, ...workflowMachineArgs(pool, BOB, NOW) };
	assert.equal(offered(cpuMachine({ instanceId: `${pool}-a`, provider: "clore" }), "ai_preview_voice", pooled), false);
	assert.equal(offered(cpuMachine({ instanceId: `${pool}-a`, provider: "clore", llmTier: "qwen9b", features: { llm_qwen9b: "pass", tts_kokoro: "pass" } }), "ai_preview_voice", pooled), true);
	assert.equal(offered(cpuMachine({ instanceId: `${pool}-a`, provider: "clore" }), "generate_run", { ...pooled, pipelineId: "p1" }), false, "nor a run whose slides it is to speak");
	assert.equal(offered(cpuMachine(), "ai_preview_voice", { ...clone, __instanceId: SPACE }), false, "a cloned one with no stamp");
	assert.equal(offered(cpuMachine(), "ai_preview_voice", { ...clone, __workflowMachine: { instance: SPACE } }), false, "or with one that nobody signed");
	assert.equal(offered(cpuMachine(), "ai_preview_voice", { ...plain, __instanceId: SPACE }), false, "a job with no stamp");
	assert.equal(offered(cpuMachine({ instanceId: "salad-light", provider: "salad" }), "ai_preview_voice", plain), false, "our shared light box");
	assert.equal(offered(cpuMachine({ instanceId: "salad-light", provider: "salad" }), "source_transcribe", { fileId: "f" }), false);
	assert.ok(!runnerKindsFor("ai_preview_voice", plain).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("ai_preview_voice", clone).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("ai_preview_voice", pooled).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("source_transcribe", { fileId: "f" }).includes("box_chrome_light"));
});

test("named keys: each has its own Space, machine, sealed token and saved-files account, and uninstalling pauses them all", async () => {
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const { seal } = await import("../lib/credentials/seal");
	const { keyedScopeId, splitKeyedScopeId } = await import("../lib/fleet/workflow-stamp");
	const { pauseWorkflowSpace, workflowSpaceRepo, workflowSpaceToken } = await import("../integrations/highlevel-workflows/space");
	const { workflowSaveCredentials } = await import("../integrations/highlevel-workflows/save");
	const KEY = "a1b2c3d4e5";
	const id = keyedScopeId("co1", KEY);
	assert.deepEqual(splitKeyedScopeId(id), { id: "co1", keyId: KEY });
	assert.deepEqual(splitKeyedScopeId("co1"), { id: "co1", keyId: "" });
	assert.equal(keyedScopeId("co1", ""), "co1", "the default connection keeps its plain id");
	assert.equal(workflowMachineId("company", id), `wf-hfspace-c-co1-k${KEY}`);
	assert.equal(workflowSpaceRepo("acme", "company", id), `acme/action-editor-workflows-k${KEY}`);
	assert.notEqual(workflowSpaceRepo("acme", "company", id), workflowSpaceRepo("acme", "company", "co1"));
	assert.equal(workflowSpaceRepo("acme", "company", keyedScopeId(WORKFLOW_HOUSE, KEY)), `acme/action-editor-workflows-house-k${KEY}`);

	const row = (keyId: string, token: string) => ({
		company_id: "co1",
		location_id: null,
		key_id: keyId,
		provider: "huggingface",
		status: "ok",
		secret_sealed: seal("ghl-workflow-backends", `company:${keyedScopeId("co1", keyId)}:huggingface`, token),
		details: { space: workflowSpaceRepo("acme", "company", keyedScopeId("co1", keyId)), machine: workflowMachineId("company", keyedScopeId("co1", keyId)) },
	});
	const db = fakeDb({ ghl_workflow_backends: [row("", "hf_default"), row(KEY, "hf_named")], worker_instances: [] });
	assert.equal(await workflowSpaceToken(db, SPACE), "hf_default");
	assert.equal(await workflowSpaceToken(db, workflowMachineId("company", id)), "hf_named");
	const whoami = async (token: string) => token;
	assert.equal((await workflowSaveCredentials(db, { scope: "company", id }, { whoami })).namespace, "hf_named");
	assert.equal((await workflowSaveCredentials(db, { scope: "company", id: "co1" }, { whoami })).namespace, "hf_default");
	await assert.rejects(workflowSaveCredentials(db, { scope: "company", id: keyedScopeId("co1", "zzzzzzzzzz") }, { whoami }), /No Hugging Face account/, "a removed key saves nowhere, not in the default account");

	const paused: string[] = [];
	const fetchImpl = (async (url: string) => {
		paused.push(String(url));
		return new Response("{}", { status: 200 });
	}) as never;
	const { listNamedKeys } = await import("../integrations/highlevel-workflows/backend-store");
	for (const k of ["", ...(await listNamedKeys(db, { scope: "company", id: "co1" }, "huggingface")).map((n) => n.keyId)]) {
		assert.ok(await pauseWorkflowSpace(db, "company", keyedScopeId("co1", k), fetchImpl));
	}
	assert.equal(paused.length, 2);
	assert.ok(paused.some((u) => u.includes(`-k${KEY}/pause`)));
});

// The last one in this file: the settings, once read, stay so.
/** Hugging Face with an account for each token; `pause` is what it answers to a pause. */
function hfAccounts(accounts: Record<string, string>, pause = 200) {
	const calls: Call[] = [];
	const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input).replace("https://huggingface.co/api/", "");
		const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
		calls.push({ url, method: init?.method ?? "GET", body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null, auth: token });
		if (url.endsWith("/pause")) return new Response("{}", { status: pause });
		return Response.json({ name: accounts[token], isPro: true, auth: { accessToken: { role: "write" } } });
	}) as typeof fetch;
	return {
		fetch: f,
		/** The link code of the Space that was made last. */
		code: () => String((calls.findLast((c) => c.url.endsWith("/duplicate"))?.body?.secrets as { value: string }[])[0].value),
		paused: () => calls.filter((c) => c.url.endsWith("/pause")).map((c) => `${c.url} ${c.auth}`),
	};
}
const [ACME_TOKEN, OTHER_TOKEN] = ["hf_acmeacmeacmeacmeacmeacmeacmeac", "hf_otherotherotherotherotherother"];

/** A scope whose Space in the account "acme" is linked. */
async function linkedSpace(id = "co1", over: { pause?: number; hooks?: DbHooks } = {}) {
	const { saveScopeBackend } = await import("../integrations/highlevel-workflows/settings");
	const { linkWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	const tables: Tables = { ghl_workflow_backends: [], worker_instances: [] };
	const db = workflowDb(tables, over.hooks);
	const site = hfAccounts({ [ACME_TOKEN]: "acme", [OTHER_TOKEN]: "other" }, over.pause);
	const save = (values: Row | null) => saveScopeBackend(db, { scope: { scope: "company", id }, name: null }, "huggingface", values, BOB, site.fetch, null);
	const link = (code: string, url: string | null = null) => linkWorkflowSpace(db, code, url);
	assert.equal(await save({ token: ACME_TOKEN }), null);
	const code = site.code();
	const linked = await link(code, "https://acme-one.hf.space");
	assert.ok(linked);
	const machine = () => tables.worker_instances[0];
	assert.deepEqual([tables.worker_instances.length, machine().enabled, machine().control_token], [1, true, linked.controlToken]);
	return { tables, site, save, link, machine, code, token: linked.controlToken };
}

for (const [whose, id, repo] of [
	["an agency's", "co1", "acme/action-editor-workflows"],
	["this site's own", WORKFLOW_HOUSE, "acme/action-editor-workflows-house"],
]) {
	test(`another Hugging Face account: ${whose} earlier Space loses its key and its code and is paused; the new one starts with a key of its own`, async () => {
		const { site, save, link, machine, code, token } = await linkedSpace(id);
		assert.equal(await save({ token: OTHER_TOKEN }), null);
		assert.deepEqual([machine().enabled, machine().status], [false, "terminated"], "off until the new account's Space links");
		assert.notEqual(machine().control_token, token, "what the first account's Space knows is refused from now on");
		assert.ok(String(machine().control_token).length >= 24, "and never empty: then the site's shared key would count");
		assert.equal(await link(code, "https://acme-one.hf.space"), null, "its code links nothing any more");
		assert.equal(machine().enabled, false);
		assert.deepEqual(site.paused(), [`spaces/${repo}/pause ${ACME_TOKEN}`], "in the first account, with that account's token");

		const fresh = await link(site.code(), "https://other-two.hf.space");
		assert.ok(fresh);
		assert.notEqual(fresh.controlToken, token);
		assert.deepEqual([machine().enabled, machine().status, machine().control_token], [true, "provisioning", fresh.controlToken]);
		assert.equal((await link(site.code()))?.controlToken, fresh.controlToken, "a restart keeps its key");
	});
}

test("the same Hugging Face account connected again: a new key for its Space, and nothing is paused", async () => {
	const { site, save, link, machine, code, token } = await linkedSpace();
	assert.equal(await save({ token: ACME_TOKEN }), null);
	assert.deepEqual([site.paused(), machine().enabled], [[], false]);
	assert.equal(await link(code), null);
	const again = await link(site.code());
	assert.ok(again);
	assert.deepEqual([again.controlToken !== token, machine().enabled, machine().control_token], [true, true, again.controlToken]);
});

test("Remove pauses the Space in their account; when Hugging Face does not confirm it, the connection is gone all the same and the Space is named", async () => {
	const ok = await linkedSpace();
	assert.equal(await ok.save(null), null);
	assert.deepEqual([ok.site.paused(), ok.tables.ghl_workflow_backends, ok.machine().enabled], [[`spaces/acme/action-editor-workflows/pause ${ACME_TOKEN}`], [], false]);
	assert.notEqual(ok.machine().control_token, ok.token);
	assert.equal(await ok.link(ok.code), null);

	const unsure = await linkedSpace("co1", { pause: 500 });
	assert.equal(
		await unsure.save(null),
		"Hugging Face is disconnected and its Space gets no more work, but Hugging Face did not confirm that the Space is paused. If it runs on paid hardware, pause it there: huggingface.co/spaces/acme/action-editor-workflows",
	);
	assert.deepEqual([unsure.tables.ghl_workflow_backends, unsure.machine().enabled], [[], false]);
});

test("a Space that could not be turned off here: Remove leaves the connection, a new account is told to connect again", async () => {
	let away = false;
	const hooks: DbHooks = { fail: (q) => away && q.table === "worker_instances" && q.op === "update" && "database away" };
	const kept = await linkedSpace("co1", { hooks });
	away = true;
	assert.match(String(await kept.save(null)), /^Hugging Face is still connected: /);
	assert.deepEqual([kept.tables.ghl_workflow_backends.length, kept.site.paused(), kept.machine().enabled], [1, [], true]);

	assert.match(String(await kept.save({ token: OTHER_TOKEN })), /^Hugging Face is connected, but .*Connect the same account again in a minute\.$/);
	assert.deepEqual([(kept.tables.ghl_workflow_backends[0].details as Row).space, kept.machine().control_token], ["other/action-editor-workflows", kept.token]);
	assert.deepEqual(kept.site.paused(), [`spaces/acme/action-editor-workflows/pause ${ACME_TOKEN}`], "paused now: its token is replaced, so nothing can do it later");
	away = false;
	assert.equal(await kept.save({ token: OTHER_TOKEN }), null);
	assert.notEqual(kept.machine().control_token, kept.token, "connecting it again shuts the first Space out");
});

test("two agencies on this site with one Hugging Face account: each gets a Space of its own", async () => {
	const { saveScopeBackend } = await import("../integrations/highlevel-workflows/settings");
	const { linkWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	const tables: Tables = { ghl_workflow_backends: [], worker_instances: [] };
	/** The next read of the connections that fails: the first one is of the agency's own. */
	let fails = 0;
	const db = workflowDb(tables, { fail: (q) => fails > 0 && q.table === "ghl_workflow_backends" && q.op === "select" && --fails === 0 && "database away" });
	const site = hfAccounts({ [ACME_TOKEN]: "acme" });
	const save = (id: string, token: string | null) => saveScopeBackend(db, { scope: { scope: "company", id }, name: null }, "huggingface", token ? { token } : null, BOB, site.fetch, null);
	const spaceOf = (id: string) => (tables.ghl_workflow_backends.find((r) => r.company_id === id)?.details as Row | undefined)?.space;

	assert.equal(await save("co1", ACME_TOKEN), null);
	const first = site.code();
	assert.equal(await save("Co-2xyz", ACME_TOKEN), null);
	const second = site.code();
	assert.deepEqual([spaceOf("co1"), spaceOf("Co-2xyz")], ["acme/action-editor-workflows", "acme/action-editor-workflows-co2xyz"]);
	assert.equal((await linkWorkflowSpace(db, first, null))?.instanceId, workflowMachineId("company", "co1"));
	assert.equal((await linkWorkflowSpace(db, second, null))?.instanceId, workflowMachineId("company", "Co-2xyz"));
	// Each keeps its own, also when the other one is gone.
	assert.equal(await save("co1", null), null);
	assert.deepEqual(site.paused(), [`spaces/acme/action-editor-workflows/pause ${ACME_TOKEN}`]);
	assert.equal(await save("Co-2xyz", ACME_TOKEN), null);
	assert.deepEqual([spaceOf("Co-2xyz"), site.paused().length], ["acme/action-editor-workflows-co2xyz", 1]);

	// As two connections from before may be: one Space in both, which works for one of them.
	assert.equal(await save("co1", ACME_TOKEN), null);
	(tables.ghl_workflow_backends.find((r) => r.company_id === "Co-2xyz")?.details as Row).space = "acme/action-editor-workflows";
	assert.equal(await save("Co-2xyz", ACME_TOKEN), null);
	assert.deepEqual([spaceOf("Co-2xyz"), site.paused().length], ["acme/action-editor-workflows-co2xyz", 1], "it moves to one of its own, and the other's goes on");

	for (const at of [1, 2]) {
		fails = at;
		assert.match(String(await save("co3", ACME_TOKEN)), /^The key was not saved: .*database did not answer\. Try again in a minute\.$/, `read ${at}`);
	}
});
