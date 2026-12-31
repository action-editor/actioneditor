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
import { runnerKindsFor } from "../lib/mcp/job-lanes";
import { workerJobAccess } from "../lib/fleet/worker-job-access";
import {
	isWorkflowMachineId,
	signWorkflowStamp,
	verifyWorkflowStamp,
	WORKFLOW_MACHINE_ARG,
	WORKFLOW_STAMP_TTL_MS,
	workflowJobAllowed,
	workflowMachineArgs,
	workflowMachineId,
	workflowMachineOf,
} from "../lib/fleet/workflow-stamp";
import { readSource } from "./helpers/read-source";

const ENV = { GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests" };
process.env.GHL_WORKFLOW_ACTION_SECRET = ENV.GHL_WORKFLOW_ACTION_SECRET;
process.env.WORKER_APP_BASE_URL ??= "https://www.actioneditor.com";
process.env.WORKER_TOKEN_SECRET ??= "worker-secret-for-tests";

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
	const made = hf({});
	const out = await prepareWorkflowSpace({ token: "hf_secret_token", account: "acme", scope: "company", id: "co1" }, made.fetch, env);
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

	// Theirs from an earlier connection: a new code, then a restart.
	const again = hf({ "/duplicate": 409 });
	const refreshed = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, again.fetch, env);
	assert.ok("details" in refreshed);
	assert.deepEqual(
		again.calls.map((c) => `${c.method} ${c.url.replace("https://huggingface.co/api", "")}`),
		[
			`POST /spaces/${HF_WORKER_SPACE}/duplicate`,
			"POST /spaces/acme/action-editor-workflows/secrets",
			"POST /spaces/acme/action-editor-workflows/variables",
			"POST /spaces/acme/action-editor-workflows/restart",
		],
	);

	const readOnly = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, hf({ "/duplicate": 403 }).fetch, env);
	assert.match((readOnly as { error: string }).error, /write access/);
	const free = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, hf({ "/duplicate": 402 }).fetch, env);
	assert.match((free as { error: string }).error, /PRO/);
});

// A database with the two tables the link and the sweep use.
function fakeDb(tables: Record<string, Record<string, unknown>[]>, refuses: (table: string) => boolean = () => false) {
	const get = (row: Record<string, unknown>, col: string): unknown => {
		const m = /^(\w+)->>(\w+)$/.exec(col);
		// A row from before named keys is the scope's default connection.
		if (!m) return col === "key_id" ? (row[col] ?? "") : row[col];
		const obj = row[m[1]] as Record<string, unknown> | null;
		return obj?.[m[2]] ?? null;
	};
	const from = (name: string) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let patch: Record<string, unknown> | null = null;
		let insert: Record<string, unknown> | null = null;
		let gone = false;
		const rows = () => (tables[name] ??= []).filter((r) => filters.every((f) => f(r)));
		const q = {
			select: () => q,
			eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), q),
			neq: (c: string, v: unknown) => (filters.push((r) => get(r, c) !== v), q),
			is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), q),
			not: (c: string, _op: string, _v: unknown) => (filters.push((r) => get(r, c) != null), q),
			in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(get(r, c))), q),
			order: () => q,
			limit: () => q,
			update: (p: Record<string, unknown>) => ((patch = p), q),
			insert: (p: Record<string, unknown>) => ((insert = p), q),
			delete: () => ((gone = true), q),
			maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
			then: (ok: (v: { data: unknown; error: null }) => unknown, no?: (e: unknown) => unknown) => {
				try {
					if (refuses(name)) return Promise.resolve(ok({ data: null, error: { message: "database away" } as never }));
					if (insert) tables[name].push({ ...insert });
					else if (patch) for (const r of rows()) Object.assign(r, patch);
					else if (gone) tables[name] = rows().length ? tables[name].filter((r) => !rows().includes(r)) : tables[name];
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
	const out = await prepareWorkflowSpace({ token: "t", account: "acme", scope: "company", id: "co1" }, made.fetch, { WORKER_APP_BASE_URL: "https://www.actioneditor.com", WORKER_TOKEN_SECRET: "worker-secret-for-tests" });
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

	// A restart links again with the same token.
	const again = await linkWorkflowSpace(db, code, null);
	assert.equal(again?.controlToken, linked.controlToken);
	assert.equal(tables.worker_instances.length, 1);
});

test("a stamped job waits for its sleeping Space and wakes it; after 20 minutes it fails, never handed to our boxes", async () => {
	const { sweepWorkflowSpaceJobs, SPACE_START_WAIT_MS } = await import("../integrations/highlevel-workflows/space");
	const tables: Record<string, Record<string, unknown>[]> = {
		mcp_jobs: [
			{ id: "young", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args: stamped() },
			{ id: "old", status: "pending", created_at: new Date(NOW - SPACE_START_WAIT_MS - 1).toISOString(), args: stamped() },
			{ id: "plain", status: "pending", created_at: new Date(NOW - SPACE_START_WAIT_MS - 1).toISOString(), args: {} },
		],
		worker_instances: [],
	};
	const woken: string[] = [];
	const out = await sweepWorkflowSpaceJobs(fakeDb(tables), NOW, async (id) => woken.push(id));
	assert.deepEqual(out, { waiting: 2, failed: 1 });
	const byId = Object.fromEntries(tables.mcp_jobs.map((j) => [j.id, j]));
	assert.equal(byId.old.status, "error");
	assert.match(String(byId.old.error), /Hugging Face Space for HighLevel workflows did not start within 20 minutes/);
	assert.equal(byId.young.status, "pending");
	assert.equal(byId.plain.status, "pending", "other jobs are not this sweep's");
	assert.deepEqual(woken, [SPACE]);
	assert.equal((byId.old.args as Record<string, unknown>).__instanceId, SPACE, "the pin was never removed");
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

test("a scope's CPU Space is handed its own workflow's voice, transcripts and renders", () => {
	const voice = { ...stamped(), text: "Hello", voiceId: "af_heart" };
	// Found 2026-12-27: these waited for ever, since the light tier refused them and nothing else may take them.
	assert.equal(offered(cpuMachine(), "ai_preview_voice", voice), true);
	for (const tool of ["source_transcribe", "project_transcribe"]) {
		assert.equal(offered(cpuMachine(), tool, stamped()), true, tool);
		assert.equal(offered(cpuMachine(), tool, stamped(), [], "backgroundJobs"), true, `${tool} in the background`);
	}
	// One of our full editors being up takes nothing away from it: that box may not run the job.
	const full = cpuMachine({ instanceId: "clore-1", provider: "clore", llmTier: "qwen9b", features: { llm_qwen9b: "pass", tts_kokoro: "pass", stt_whisper: "pass" } });
	for (const [tool, args] of [["ai_preview_voice", voice], ["template_render_video", stamped()], ["source_transcribe", stamped()]] as const) {
		assert.equal(offered(cpuMachine(), tool, args, [full]), true, `${tool} with a full editor up`);
		assert.equal(offered(full, tool, args), false, `${tool} never on our box`);
		assert.equal(offered(cpuMachine({ instanceId: OTHER_SPACE }), tool, args), false, `${tool} never on another scope's Space`);
	}
	// The lane tables say the same, so a waiting job is not called one that nothing can run.
	assert.ok(runnerKindsFor("ai_preview_voice", voice).includes("box_chrome_light"));
	assert.ok(runnerKindsFor("source_transcribe", stamped()).includes("box_chrome_light"));
	const live = liveRunnerKinds([cpuMachine()], [], NOW);
	for (const [tool, args] of [["ai_preview_voice", voice], ["source_transcribe", stamped()]] as const) {
		assert.equal(toolHasLiveRunner(tool, args, live, { userId: BOB, createdAt: NOW }), true, tool);
	}
});

test("nothing widens for other light machines, or for a cloned voice", () => {
	const plain = { text: "Hello", voiceId: "af_heart" };
	const clone = { ...stamped(), text: "Hello", voiceId: "clone:0b9b1a2e-0000-4000-8000-000000000000" };
	assert.equal(offered(cpuMachine(), "ai_preview_voice", clone), false, "a cloned voice needs a graphics card");
	assert.equal(offered(cpuMachine(), "ai_preview_voice", { ...plain, __instanceId: SPACE }), false, "a job with no stamp");
	assert.equal(offered(cpuMachine({ instanceId: "salad-light", provider: "salad" }), "ai_preview_voice", plain), false, "our shared light box");
	assert.equal(offered(cpuMachine({ instanceId: "salad-light", provider: "salad" }), "source_transcribe", { fileId: "f" }), false);
	assert.ok(!runnerKindsFor("ai_preview_voice", plain).includes("box_chrome_light"));
	assert.ok(!runnerKindsFor("ai_preview_voice", clone).includes("box_chrome_light"));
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

test("a Hugging Face account that is replaced or removed keeps no key to the scope's machine", async () => {
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const { linkWorkflowSpace } = await import("../integrations/highlevel-workflows/space");
	const { saveWorkflowBackend } = await import("../integrations/highlevel-workflows/settings");
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_locations: [{ id: "l1", location_id: "loc1", connection_id: "c1", user_id: BOB, is_active: true }],
		ghl_connections: [{ id: "c1", user_id: BOB, company_id: "co1" }],
		ghl_connection_users: [],
		ghl_workflow_backends: [],
		worker_instances: [],
	};
	let away = false;
	const db = fakeDb(tables, (table) => away && table === "worker_instances");
	const names: Record<string, string> = { hf_acmeacmeacmeacmeacmeacmeacmeac: "acme", hf_otherotherotherotherotherother: "other" };
	let code = "";
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith("/duplicate")) code = (JSON.parse(String(init?.body)) as { secrets: { value: string }[] }).secrets[0].value;
		const token = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
		return Response.json({ name: names[token], isPro: true, auth: { accessToken: { role: "write" } } });
	}) as typeof fetch;
	const agencyAdmin = { role: "admin", type: "agency", companyId: "co1", activeLocation: "loc1" };
	const save = (token: string | null) => saveWorkflowBackend("loc1", agencyAdmin, { scope: "company", provider: "huggingface", values: token ? { token } : null } as never, BOB, db, fetchImpl);
	const [ACME, OTHER] = Object.keys(names);
	const machine = () => tables.worker_instances[0];

	assert.equal(await save(ACME), null);
	const first = await linkWorkflowSpace(db, code, null);
	assert.ok(first);
	assert.equal((await linkWorkflowSpace(db, code, null))?.controlToken, first.controlToken, "a restart keeps its key");

	// Another account: the first one's Space is told nothing, and what it knows is refused from now on.
	const firstCode = code;
	assert.equal(await save(OTHER), null);
	assert.deepEqual([machine().enabled, machine().status, machine().control_token === first.controlToken], [false, "terminated", false]);
	assert.ok(String(machine().control_token).length >= 24, "never empty: then the site's shared key would count");
	assert.equal(await linkWorkflowSpace(db, firstCode, null), null);
	const second = await linkWorkflowSpace(db, code, null);
	assert.ok(second);
	assert.deepEqual([machine().enabled, machine().status, machine().control_token, second.controlToken === first.controlToken], [true, "provisioning", second.controlToken, false]);

	// Removed; and never said to be done while the key still counts.
	away = true;
	assert.match(String(await save(null)), /^Hugging Face is still connected/);
	assert.equal(tables.ghl_workflow_backends.length, 1);
	assert.match(String(await save(ACME)), /^The account is saved, but .* Connect the same account again/);
	away = false;
	assert.equal(await save(null), null);
	assert.deepEqual([tables.ghl_workflow_backends, machine().enabled, machine().control_token === second.controlToken], [[], false, false]);
});
