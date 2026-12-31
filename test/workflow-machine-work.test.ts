/**
 * HighLevel workflow machines (ids `wf-…`) are rows of the same fleet table as this site's own
 * boxes, and run only jobs stamped for them (lib/fleet/workflow-stamp.ts). Checked here:
 *
 *   - work with no stamp never picks one, and a stamped job is offered to its own machines only;
 *   - jobs, machines, seats, pages and renders count only for a machine that may take the same jobs:
 *     not a workflow's for this site's boxes, nor one scope's for another's;
 *   - this site's own machines for paid runs (company id `house`) are read like any company's.
 *
 *   pnpm exec tsx --test test/workflow-machine-work.test.ts
 *
 * The database is a fetch stub that answers PostgREST's filters over rows in memory. Every other
 * address it is asked for is a machine's.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { splitFleetJobs } from "../lib/fleet/entitlement-gate";
import { shouldStampEditorVision } from "../lib/fleet/editor-vision-fallback";
import { coverageWarnings, fleetCoverage } from "../lib/fleet/coverage";
import { machinesToOffer, offerJobNow } from "../lib/fleet/job-offer";
import { heldLanesOf, OWN_MACHINE_HOLD_MS } from "../lib/fleet/lane-holds";
import { liveRunnerKinds, toolHasLiveRunner } from "../lib/fleet/lane-liveness";
import { filterForMachine, machineMayServeUser, workflowHereFor, workflowTargetsOf } from "../lib/fleet/machine-owner";
import { pickQwen9ChromeBox } from "../lib/fleet/qwen9-chat";
import { listReadyMachinesFrom, liveOccupancyForUser } from "../lib/fleet/registry";
import { assignForInstance, pickMachineForUser } from "../lib/fleet/scheduler";
import type { MachineView, OccupancyRow } from "../lib/fleet/types";
import { recommendInstanceId, resolveWorkerEnqueuePin } from "../lib/fleet/worker-select";
import { WORKFLOW_HOUSE, workflowMachineArgs, workflowMachineId, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { type JobQueueItem, renderLaneBlocker } from "../lib/mcp/job-queue";
import { coveredByUserPage, livePageRows, pageWait, parkCandidates } from "../lib/mcp/page-runner";
import { clipEmbedTargets } from "../lib/media/search/visual-runner";
import { callRoute } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
process.env.GHL_SHARED_SECRET = "session-secret-for-tests";
process.env.WORKER_TOKEN_SECRET = "worker-secret-for-tests";
process.env.WORKER_APP_BASE_URL = "https://app.test";
process.env.LIVESTREAM_ADMIN_EMAIL = "support@app.test";
// Which plan covers a job is not asked here (lib/fleet/entitlement-gate.ts: logged, never refused).
process.env.ENTITLEMENTS_ENFORCE = "0";
for (const name of ["SALAD_CONTROL_TOKEN", "SALAD_WORKER_CONTROL_URL", "JOB_CLAIM_V2_FAMILIES"]) delete process.env[name];

const BOB = "22222222-2222-4222-8222-222222222222";
const CAROL = "33333333-3333-4333-8333-333333333333";
const now = Date.now();

/** This site's own machines for paid runs, and an agency's. */
const HOUSE_SPACE = workflowMachineId("company", WORKFLOW_HOUSE);
const HOUSE_POOL = workflowPoolId("clore", "editor", "company", WORKFLOW_HOUSE);
const HOUSE_BOX = `${HOUSE_POOL}-ab12cd34`;
const HOUSE_BOX_2 = `${HOUSE_POOL}-ef56ab78`;
const AGENCY_POOL = workflowPoolId("clore", "editor", "company", "co1");
const AGENCY_BOX = `${AGENCY_POOL}-ab12cd34`;

/** The arguments of a job a workflow queued for this machine or pool, for this user. */
function stamped(target = HOUSE_POOL, userId = BOB): Record<string, unknown> {
	const args = workflowMachineArgs(target, userId, now);
	assert.ok(args);
	return { templateId: "t1", ...args };
}

/** A full editor that is up and free, as loadMachines returns it. */
function machine(over: Partial<MachineView> = {}): MachineView {
	return {
		instanceId: "clore-1",
		provider: "clore",
		status: "ready",
		enabled: true,
		controlUrl: "https://ours.test",
		controlToken: "ours-token",
		maxContexts: 2,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: 0.4,
		gpuModel: "RTX 3090",
		gpuArch: "ampere",
		gpuCount: 1,
		vramGb: 24,
		cpuCores: 8,
		cpuModel: null,
		countryCode: "US",
		features: { llm_qwen9b: "pass", webgpu_adapter: "pass", tts_kokoro: "pass", stt_whisper: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: now,
		commissionSeconds: 1200,
		spot: false,
		imageTag: "browser-editor-sha-1",
		imageFamily: "browser-editor",
		llmTier: "qwen9b",
		appVersion: null,
		notes: null,
		livestreamMode: "off",
		dedicatedUserId: null,
		...over,
	} as MachineView;
}

const ours = machine();
const houseBox = machine({ instanceId: HOUSE_BOX, controlUrl: "https://wf.test", controlToken: "wf-token", priceUsdPerHour: 0.1 });

const seat = (userId: string, instanceId: string, over: Partial<OccupancyRow> = {}): OccupancyRow => ({
	userId,
	instanceId,
	occupying: true,
	assignedAt: now,
	lastServedAt: null,
	jobsServedThisTurn: 0,
	jobClass: "chrome_interactive",
	...over,
});

/** An open page: a person's tab, or with `on` the page of the machine it names. */
const page = (userId: string, on: string | null, deviceId = on ? `dev_${on}` : "dev_tab") => ({
	user_id: userId,
	device_id: deviceId,
	user_agent: on ? "salad-headless-worker" : "Mozilla/5.0",
	topic: on ? "salad-worker" : null,
	last_seen_at: new Date(now).toISOString(),
	connected_at: new Date(now).toISOString(),
	disconnected_at: null,
	capabilities: on ? { headless: true, tier: "high", webgpu: true, instanceId: on } : { webgpu: true, tier: "high" },
});

// ─── The database and the machines ───────────────────────────────────────────

type Row = Record<string, unknown>;
let tables: Record<string, Row[]> = {};
/** What was asked of the database and written to it, and which machine addresses were called. */
let reads: URL[] = [];
let writes: Array<{ method: string; table: string; body: unknown }> = [];
let called: string[] = [];
/** While it is set: the reads that do not come back in time. */
let unanswered: ((url: URL) => boolean) | null = null;

/** A column, or a value inside a json one (`args->stamp->>instance`); null where any part is missing. */
function valueAt(row: Row, path: string): unknown {
	let value: unknown = row;
	for (const key of path.split(/->>?/)) value = (value as Row | null | undefined)?.[key];
	return value ?? null;
}

const listed = (given: string) => given.slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, ""));

/** Whether a row passes one PostgREST filter (`eq.x`, `is.null`, `not.in.(a,b)`), as the database decides it. */
function passes(row: Row, path: string, filter: string): boolean {
	if (filter.startsWith("not.")) {
		const rest = filter.slice(4);
		return rest === "is.null" ? valueAt(row, path) !== null : valueAt(row, path) !== null && !passes(row, path, rest);
	}
	const [, op, given] = filter.match(/^([a-z]+)\.([\s\S]*)$/) ?? [];
	const value = valueAt(row, path);
	if (op === "is") return given === "null" ? value === null : String(value) === given;
	if (value === null) return false;
	const [a, b] = typeof value === "number" ? [value, Number(given)] : [String(value), given];
	if (op === "eq") return a === b;
	if (op === "neq") return a !== b;
	if (op === "gt") return a > b;
	if (op === "gte") return a >= b;
	if (op === "lt") return a < b;
	if (op === "lte") return a <= b;
	if (op === "in") return listed(given).includes(String(value));
	if (op === "like") return new RegExp(`^${given.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".")}$`).test(String(value));
	throw new Error(`the stub does not know the filter ${path}=${filter}`);
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const request = new Request(input, init);
	const url = new URL(request.url);
	if (url.host !== "sb.test") {
		called.push(url.href);
		return Response.json({ ok: true, text: `answered by ${url.host}` });
	}
	const table = url.pathname.replace("/rest/v1/", "");
	const one = request.headers.get("accept")?.includes("pgrst.object");
	const none = () => Response.json({ code: "PGRST116", message: "0 rows", details: "The result contains 0 rows" }, { status: 406 });
	if (request.method !== "GET" && request.method !== "HEAD") {
		writes.push({ method: request.method, table, body: JSON.parse((await request.text()) || "null") });
		// A new row is written; a change finds no row.
		const row = request.method === "POST" ? [{ id: "new" }] : [];
		return one ? (row[0] ? Response.json(row[0]) : none()) : Response.json(row);
	}
	reads.push(url);
	if (unanswered?.(url)) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
	const { order, limit, or, ...filters } = Object.fromEntries(url.searchParams);
	for (const key of ["select", "offset", "columns"]) delete filters[key];
	let rows = (tables[table] ?? []).filter(
		(row) =>
			[...url.searchParams].every(([path, filter]) => !(path in filters) || passes(row, path, filter)) &&
			(!or || or.slice(1, -1).split(",").some((part) => passes(row, part.split(".")[0], part.slice(part.indexOf(".") + 1)))),
	);
	for (const by of (order ?? "").split(",").filter(Boolean).reverse()) {
		const [col, dir] = by.split(".");
		rows = [...rows].sort((a, b) => (a[col] === b[col] ? 0 : a[col] == null ? 1 : b[col] == null ? -1 : (String(a[col]) < String(b[col]) ? -1 : 1) * (dir === "desc" ? -1 : 1)));
	}
	if (limit) rows = rows.slice(0, Number(limit));
	if (one) return rows[0] ? Response.json(rows[0]) : none();
	return new Response(request.method === "HEAD" ? null : JSON.stringify(rows), {
		headers: { "content-type": "application/json", "content-range": `0-${rows.length}/${rows.length}` },
	});
}) as typeof fetch;

/** A machine's row in worker_instances. */
const instance = (m: MachineView, over: Row = {}): Row => ({
	instance_id: m.instanceId,
	provider: m.provider,
	status: m.status,
	enabled: true,
	control_url: m.controlUrl,
	control_token: m.controlToken,
	max_contexts: m.maxContexts,
	gpu_mode: m.gpuMode,
	contexts: 0,
	last_seen_at: new Date(now).toISOString(),
	price_usd_per_hour: m.priceUsdPerHour,
	image_tag: m.imageTag,
	image_family: m.imageFamily,
	llm_tier: m.llmTier,
	livestream_mode: "off",
	dedicated_user_id: null,
	notes: null,
	...over,
});

function seed(machines: MachineView[], more: Record<string, Row[]> = {}): void {
	reads = [];
	writes = [];
	called = [];
	tables = {
		worker_instances: machines.map((m) => instance(m)),
		machine_capabilities: machines.flatMap((m) =>
			Object.entries(m.features).map(([feature, status]) => ({ instance_id: m.instanceId, feature, status, detail: null })),
		),
		...more,
	};
}

// ─── 1. Work with no stamp ───────────────────────────────────────────────────

test("a translation is asked of this site's boxes, never of a workflow machine", async () => {
	const { translateOnFleet } = await import("../lib/translate/on-fleet");
	seed([houseBox, ours]);
	assert.equal(await translateOnFleet({ text: "Hello", source: "en", target: "es" }), "answered by ours.test");
	assert.deepEqual(called, ["https://ours.test/control/translate"]);
	seed([houseBox]);
	await assert.rejects(translateOnFleet({ text: "Hello", source: "en", target: "es" }));
	assert.deepEqual(called, [], "none of ours is up: it is asked of nobody");
});

test("an idle box for work outside a job is one of this site's", async () => {
	const { pickIdleControlBox } = await import("../lib/fleet/ops");
	seed([houseBox, ours]);
	assert.equal((await pickIdleControlBox()).instanceId, "clore-1");
	seed([houseBox]);
	await assert.rejects(pickIdleControlBox(), /No idle GPU box/);
});

test("nobody opens an editor on a workflow machine, by name either", async () => {
	const { useMachineForUser } = await import("../lib/fleet/ops");
	seed([houseBox, ours]);
	await assert.rejects(useMachineForUser({ userId: CAROL, instanceId: HOUSE_BOX }), /HighLevel workflow steps only/);
	assert.deepEqual([called, writes], [[], []], "no seat is written and the machine is not called");
	seed([houseBox]);
	await assert.rejects(useMachineForUser({ userId: CAROL }), /No usable GPU box/);
	seed([houseBox, ours]);
	assert.equal((await useMachineForUser({ userId: CAROL })).instanceId, "clore-1");
});

test("the status list every account reads names no workflow machine", async () => {
	const { loadPublicWorkerStatus } = await import("../lib/fleet/worker-status");
	seed([houseBox, machine({ instanceId: AGENCY_BOX }), ours]);
	const listedBoxes = await loadPublicWorkerStatus({ userId: CAROL });
	assert.deepEqual(listedBoxes.map((m) => m.instanceId), ["clore-1"]);
	assert.doesNotMatch(JSON.stringify(listedBoxes), /wf-/);
});

test("with no box named, a download or a recycle goes to this site's fleet; a box named by support is that one", async () => {
	const { workerTools } = await import("../lib/mcp/tools/worker");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const run = (name: string, args: Row) => {
		const tool = workerTools.find((t) => t.name === name);
		assert.ok(tool?.handler);
		return tool.handler(args, { userId: "support", supabase: getServiceSupabase() } as never) as Promise<Row>;
	};
	const support = { users: [{ id: "support", email: "support@app.test" }] };
	seed([houseBox, ours], support);
	assert.deepEqual((await run("worker_prefetch", { bundle: "flux2-klein" })).queued, ["clore-1"]);
	seed([houseBox, ours], support);
	const all = await run("worker_recycle", {});
	assert.deepEqual([...(all.results as Row[]), ...(all.skipped as Row[])].map((r) => r.instanceId), ["clore-1"]);
	seed([houseBox, ours], support);
	const named = await run("worker_recycle", { instanceId: HOUSE_BOX });
	assert.deepEqual([...(named.results as Row[]), ...(named.skipped as Row[])].map((r) => r.instanceId), [HOUSE_BOX]);
});

test("a room or a Blender bake counts this site's boxes", async () => {
	const { blenderBoxReady, cuboidFeatureReady } = await import("../lib/sets/generate-room");
	const comfy = { gpuMode: "comfy" as const, imageFamily: "ai-image-video", imageTag: "sha-1", features: { comfy_install: "pass", comfy_set_cuboid: "pass" } } as Partial<MachineView>;
	const media = machine({ instanceId: `${workflowPoolId("clore", "media", "company", WORKFLOW_HOUSE)}-ab12cd34`, ...comfy });
	seed([media]);
	assert.deepEqual([await cuboidFeatureReady(), await blenderBoxReady(CAROL)], [false, false]);
	seed([media, machine(comfy)]);
	assert.deepEqual([await cuboidFeatureReady(), await blenderBoxReady(CAROL)], [true, true]);
});

test("the pure choices pass over a workflow machine too", () => {
	const pick = (machines: MachineView[]) => ({
		chat: pickQwen9ChromeBox({ machines, occupancy: [], now, userId: CAROL })?.instanceId ?? null,
		ready: listReadyMachinesFrom(machines, [], now).map((m) => m.instanceId),
		forUser: pickMachineForUser({ userId: CAROL, feature: null, machines, occupancy: [], now })?.instanceId ?? null,
		recommended: recommendInstanceId({ machines, occupancy: [], now, userId: CAROL }),
	});
	// The workflow machine is first in the list and the cheaper one.
	assert.deepEqual(pick([houseBox, ours]), { chat: "clore-1", ready: ["clore-1"], forUser: "clore-1", recommended: "clore-1" });
	assert.deepEqual(pick([houseBox]), { chat: null, ready: [], forUser: null, recommended: null });

	const clip = { features: { segments_clip: "pass", vision_index: "pass" }, imageFamily: "vision", imageTag: "vision-sha-1", llmTier: null } as Partial<MachineView>;
	const targets = clipEmbedTargets([machine({ ...clip, instanceId: HOUSE_BOX, controlUrl: "https://wf.test" }), machine(clip)], now, (m) => m.controlToken ?? null);
	assert.deepEqual(targets.map((t) => t.url), ["https://ours.test"]);
});

test("support's warnings do not count a workflow machine as cover", () => {
	assert.ok(fleetCoverage([ours], now).some((r) => r.by.includes("clore-1")));
	assert.deepEqual(coverageWarnings([houseBox], now), coverageWarnings([], now));
});

test("a new job is offered to this site's machines, a workflow's only to those its stamp names", async () => {
	const fleet = [
		houseBox,
		machine({ instanceId: HOUSE_BOX_2 }),
		machine({ instanceId: AGENCY_BOX }),
		// SaladCloud gives a replica no address: this one is the site's own group's, filled in by loadMachines.
		machine({ instanceId: `${workflowPoolId("salad", "editor", "company", WORKFLOW_HOUSE)}-ab12cd34`, provider: "salad" }),
		ours,
	];
	const offered = (args: Row | null, max?: number) => machinesToOffer(fleet, ["box_chrome"], now, max, "render", args).map((m) => m.instanceId);
	// Three machines are asked at most: workflow machines used up all three.
	assert.deepEqual(offered({ templateId: "t1" }, 3), ["clore-1"]);
	assert.deepEqual(offered(null, 3), ["clore-1"]);
	assert.deepEqual(offered(stamped()), [HOUSE_BOX, HOUSE_BOX_2]);
	assert.deepEqual(offered(stamped(AGENCY_POOL)), [AGENCY_BOX]);
	assert.deepEqual(offered(stamped(workflowPoolId("salad", "editor", "company", WORKFLOW_HOUSE))), [], "it hears of the job at its own next poll");
	assert.deepEqual(offered({ __workflowMachine: "typed by someone" }), [], "a stamp that names no machine");

	const asks = async (args: Row) => {
		const told = await offerJobNow({ id: "j1", tool: "template_render_video", userId: BOB, args }, { machines: fleet, fetchImpl: (async () => Response.json({ received: true })) as typeof fetch });
		return told.map((r) => r.instanceId);
	};
	assert.deepEqual([await asks({ templateId: "t1" }), await asks(stamped())], [["clore-1"], [HOUSE_BOX, HOUSE_BOX_2]]);
});

// ─── 2. Seats, machines, pages and renders ───────────────────────────────────

test("a person's seat on a workflow machine pins none of their other work to it", () => {
	const seats = [seat(BOB, HOUSE_BOX), seat(CAROL, "clore-1")];
	assert.equal(liveOccupancyForUser(seats, BOB, now), null);
	assert.equal(liveOccupancyForUser(seats, BOB, now, "chrome_interactive"), null);
	assert.equal(liveOccupancyForUser(seats, CAROL, now)?.instanceId, "clore-1");
	const pinned = (userId: string) => resolveWorkerEnqueuePin({ tool: "template_render_video", args: {}, occupancy: seats, userId, now }).pin;
	assert.deepEqual([pinned(BOB), pinned(CAROL)], [null, "clore-1"]);
	assert.equal(pickMachineForUser({ userId: BOB, feature: null, machines: [houseBox, ours], occupancy: seats, now })?.instanceId, "clore-1");
});

test("a workflow step's seat takes the person's own seat from no machine, and their own takes the step's from none", async () => {
	const { applyOccupancyUpdates, loadOccupancy, releaseOccupancy } = await import("../lib/fleet/registry");
	// The table, one row for each user_id and job_class as the database keys it.
	const held = new Map<string, Row>();
	const db = {
		from: () => ({
			select: async () => ({ data: [...held.values()] }),
			upsert: async (row: Row, { onConflict }: { onConflict: string }) => {
				assert.equal(onConflict, "user_id,job_class");
				const key = `${row.user_id} ${row.job_class}`;
				held.set(key, { ...held.get(key), ...row });
			},
			update: (patch: Row) => {
				const where: Array<[string, unknown]> = [];
				const q = {
					eq: (column: string, value: unknown) => {
						where.push([column, value]);
						return q;
					},
					// biome-ignore lint/suspicious/noThenProperty: a write runs when it is awaited, as the real one does.
					then: (ok: (v: unknown) => unknown) => {
						for (const row of held.values()) if (where.every(([column, value]) => row[column] === value)) Object.assign(row, patch);
						return Promise.resolve({ error: null }).then(ok);
					},
				};
				return q;
			},
		}),
	} as never;
	const seats = async () => (await loadOccupancy(db, now)).filter((r) => r.occupying).map((r) => `${r.userId === BOB ? "Bob" : r.userId} on ${r.instanceId}`).sort();
	const sit = (instanceId: string, op: "occupy" | "renew" = "occupy") => applyOccupancyUpdates([{ op, userId: BOB, instanceId, jobsServedThisTurn: 0, jobClass: "chrome_interactive" }], now, db);
	await sit("clore-1");
	await sit(HOUSE_BOX);
	await sit(AGENCY_BOX);
	assert.deepEqual(await seats(), ["Bob on clore-1", `Bob on ${AGENCY_BOX}`, `Bob on ${HOUSE_BOX}`]);
	// One seat at a time in a group: on this site's machines, and in a pool.
	await sit("clore-2");
	await sit(HOUSE_BOX_2);
	assert.deepEqual(await seats(), ["Bob on clore-2", `Bob on ${AGENCY_BOX}`, `Bob on ${HOUSE_BOX_2}`]);
	// Given up on one machine, the others stay; a renewal finds its own.
	await applyOccupancyUpdates([{ op: "yield", userId: BOB, instanceId: HOUSE_BOX_2, lastServedAt: now, jobClass: "chrome_interactive" }], now, db);
	assert.deepEqual(await seats(), ["Bob on clore-2", `Bob on ${AGENCY_BOX}`]);
	await sit(HOUSE_BOX_2, "renew");
	await releaseOccupancy(BOB, db, "chrome_interactive");
	assert.deepEqual(await seats(), [`Bob on ${AGENCY_BOX}`, `Bob on ${HOUSE_BOX_2}`]);
});

/** A poll of this machine, with these machines up, seats held and jobs waiting. */
function turn(on: MachineView, fleet: MachineView[], jobs: Array<{ id: string; userId: string; tool: string; args: Row; createdAt?: number }>, occupancy: OccupancyRow[] = []) {
	return assignForInstance({
		instanceId: on.instanceId,
		machine: on,
		machines: fleet,
		occupancy,
		interactiveJobs: jobs.map((j) => ({ createdAt: now - 60_000, ...j })),
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
		textLlm: true,
	});
}

/** Whom that poll is given. */
function given(...poll: Parameters<typeof turn>): string[] {
	const out = turn(...poll);
	return [...out.users, ...out.backgroundUsers].map((u) => u.userId);
}

test("the scheduler gives a machine turns by the machines and seats that may take the same jobs", () => {
	const light = machine({ instanceId: "salad-light", provider: "salad", llmTier: "gemma270m", features: { llm_gemma270m: "pass", tts_kokoro: "pass" } });
	const edit = { id: "e1", userId: CAROL, tool: "editor_state", args: {} };
	// A light editor leaves edits to a full one that is up. Another's workflow machine is no such editor.
	assert.deepEqual(given(light, [light], [edit]), [CAROL]);
	assert.deepEqual(given(light, [light, houseBox], [edit]), [CAROL]);

	// The person's step has a seat on the workflow machine: their own render still gets one here.
	const own = { id: "r1", userId: BOB, tool: "template_render_video", args: { templateId: "t2" } };
	assert.deepEqual(given(ours, [houseBox, ours], [own], [seat(BOB, HOUSE_BOX)]), [BOB]);
	// And the other way round.
	const step = { id: "w1", userId: BOB, tool: "template_render_video", args: stamped() };
	assert.deepEqual(given(houseBox, [houseBox, ours], [step], [seat(BOB, "clore-1")]), [BOB]);
	assert.deepEqual(given(ours, [houseBox, ours], [step]), [], "the step runs on no box of the fleet");
	assert.deepEqual(given(houseBox, [houseBox, ours], [own]), [], "and that machine runs nothing else");

	// One scope's machines are no more another's. Bob has a step on the agency's machine too.
	const agencyBox = machine({ instanceId: AGENCY_BOX });
	assert.deepEqual(given(houseBox, [houseBox, agencyBox], [step], [seat(BOB, AGENCY_BOX)]), [BOB]);
	assert.deepEqual(given(houseBox, [houseBox, machine({ instanceId: HOUSE_BOX_2 })], [step], [seat(BOB, HOUSE_BOX_2)]), [], "another machine of the pool has him");
	// Carol's step is done and her page holds the only seat: Bob's waits for no free seat elsewhere.
	const full = { ...houseBox, maxContexts: 1 };
	const gives = (others: MachineView[]) => turn(full, [full, ...others], [step], [seat(CAROL, HOUSE_BOX)]).occupancyUpdates.map((u) => [u.op, u.userId]);
	assert.deepEqual(gives([]), [["yield", CAROL]]);
	assert.deepEqual(gives([agencyBox, ours]), [["yield", CAROL]]);
	assert.deepEqual(gives([machine({ instanceId: HOUSE_BOX_2 })]), [["renew", CAROL]], "the pool's other machine has one free");
});

test("a vision job waits only for a machine that may answer it before an editor's Chrome takes it", () => {
	const job = { id: "v1", tool: "media_understand", args: {}, createdAt: now - 60_000 };
	const sees = { features: { llm_qwen38_vision: "pass" }, imageFamily: "vision", imageTag: "vision-sha-1", llmTier: null } as Partial<MachineView>;
	const stamps = (others: MachineView[]) => shouldStampEditorVision({ machine: ours, job, machines: [ours, ...others], now });
	const replica = machine({ ...sees, instanceId: "salad-vision", provider: "salad" });
	assert.equal(stamps([]), true);
	assert.equal(stamps([machine({ ...sees, instanceId: HOUSE_BOX })]), true);
	assert.equal(stamps([replica]), false, "a replica of ours gets it first");
	// The same for a workflow's job on its own machine.
	const step = { ...job, userId: BOB, args: stamped() };
	const stampsStep = (others: MachineView[]) => shouldStampEditorVision({ machine: houseBox, job: step, machines: [houseBox, ...others], now });
	assert.equal(stampsStep([replica, machine({ ...sees, instanceId: AGENCY_BOX })]), true);
	assert.equal(stampsStep([machine({ ...sees, instanceId: HOUSE_BOX_2 })]), false, "another machine of its pool gets it first");
});

test("a page on a workflow machine is a page for that machine's jobs and for nothing else", () => {
	const tab = page(BOB, null);
	const onHouse = page(BOB, HOUSE_BOX);
	const rows = [tab, onHouse, page(BOB, "clore-1")] as never[];
	const ids = (args?: Row) => livePageRows(rows, BOB, now, args).map((r) => (r as { device_id: string }).device_id);
	assert.deepEqual(ids(), ["dev_tab", "dev_clore-1"]);
	assert.deepEqual(ids({ templateId: "t1" }), ["dev_tab", "dev_clore-1"]);
	assert.deepEqual(ids(stamped()), [`dev_${HOUSE_BOX}`]);
	assert.deepEqual(ids(stamped(AGENCY_POOL)), [], "another scope's job");
	assert.deepEqual(ids(stamped(HOUSE_POOL, CAROL)), [], "a stamp for somebody else is none");

	const ask = (open: unknown[], args: Row) => ({ tool: "template_render_video", args, rows: open as never, userId: BOB, now });
	// Bob's own render: with only that page open nobody of his can take it, so it goes to a cloud editor now.
	assert.equal(pageWait(ask([onHouse], { templateId: "t1" })), "no-tab");
	assert.equal(pageWait(ask([onHouse, tab], { templateId: "t1" })), "page");
	assert.equal(coveredByUserPage(ask([onHouse], { templateId: "t1", __workerOnly: true })), false);
	assert.equal(coveredByUserPage(ask([page(BOB, "clore-1")], { templateId: "t1", __workerOnly: true })), true);
	// The step: only the page of a machine it may run on.
	assert.equal(coveredByUserPage(ask([onHouse], stamped())), true);
	assert.equal(coveredByUserPage(ask([tab, page(BOB, "clore-1")], stamped())), false);
	assert.equal(pageWait(ask([tab, page(BOB, "clore-1")], stamped())), "no-tab");
	// And no tab of Bob's sets an edit aside for it.
	const editing = { ...ask([tab], { templateId: "t1" }), held: [{ deviceId: "dev_tab", templateId: "t9" }] };
	assert.deepEqual(parkCandidates(editing).map((c) => c.deviceId), ["dev_tab"]);
	assert.deepEqual(parkCandidates({ ...editing, args: stamped() }), []);
});

test("a person's devices are their own: a workflow machine's page is not one", async () => {
	const { onlineDeviceCapabilities } = await import("../lib/mcp/online-devices");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	seed([], { device_sessions: [page(BOB, HOUSE_BOX), page(BOB, null), page(CAROL, null)] });
	assert.deepEqual(await onlineDeviceCapabilities(getServiceSupabase(), BOB), [{ webgpu: true, tier: "high" }]);
});

test("the device a remote app means is the person's newest own page, though a workflow's page is newer", async () => {
	const { getActiveDeviceForUser } = await import("../lib/mcp/relay");
	const seen = (row: ReturnType<typeof page>, secondsAgo: number) => ({ ...row, last_seen_at: new Date(now - secondsAgo * 1000).toISOString() });
	seed([], { device_sessions: [seen(page(BOB, HOUSE_BOX), 0), seen(page(BOB, null, "dev_older"), 40), seen(page(BOB, null), 20)] });
	assert.equal(await getActiveDeviceForUser(BOB), "dev_tab");
	// With no page of theirs open, the newest one they had.
	seed([], { device_sessions: [seen(page(BOB, HOUSE_BOX), 0), seen(page(BOB, null, "dev_older"), 7200), seen(page(BOB, null), 3600)] });
	assert.equal(await getActiveDeviceForUser(BOB), "dev_tab");
	seed([], { device_sessions: [page(BOB, HOUSE_BOX)] });
	assert.equal(await getActiveDeviceForUser(BOB), null);
	// The relay's own look-up, whether any page is open, goes by the same rule.
	const relay = readFileSync(new URL("../lib/mcp/relay.ts", import.meta.url), "utf8");
	const anyOpen = relay.slice(relay.indexOf("async function hasOnlineSession("), relay.indexOf("async function hasPageRunner("));
	assert.match(anyOpen, /return pagesSharingWorkWith\(null, data \?\? \[\]\)\.length > 0;/);
});

test("a workflow step's picture does not move the person's editing to its machine", async () => {
	const { isEditorSessionOnWorker, resolveEditorSessionDevice } = await import("../lib/mcp/editor-session");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const picture = (deviceId: string, minutesAgo: number, args: Row = {}): Row => ({ ...waiting(BOB, args, minutesAgo, "editor_generate_image"), status: "done", claimed_by: deviceId });
	/** The page the person's next edit goes to, and whether their next render goes to the cloud with it. */
	const follows = async (...jobs: Row[]) => {
		seed([], { mcp_jobs: jobs, device_sessions: [page(BOB, HOUSE_BOX), page(BOB, "clore-1"), page(BOB, null)] });
		return [await resolveEditorSessionDevice(getServiceSupabase(), BOB), await isEditorSessionOnWorker(getServiceSupabase(), BOB)];
	};
	const steps = picture(`dev_${HOUSE_BOX}`, 10, stamped());
	assert.deepEqual(await follows(steps), [null, false]);
	assert.deepEqual(await follows(steps, picture("dev_tab", 20)), ["dev_tab", false]);
	assert.deepEqual(await follows(steps, picture("dev_clore-1", 20)), ["dev_clore-1", true], "a cloud editor of their own");
});

test("the leased claim waits only for a page that could take the machine's jobs", async () => {
	const { defaultClaimV2Deps } = await import("../lib/fleet/claim-v2");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	seed([], { device_sessions: [page(BOB, HOUSE_BOX), page(CAROL, "clore-1")] });
	const presence = async (instanceId: string) => {
		const { online, onlineWorker } = await defaultClaimV2Deps(getServiceSupabase()).loadPresence([BOB, CAROL], now, instanceId);
		return [[...online], [...onlineWorker]];
	};
	assert.deepEqual(await presence("clore-1"), [[CAROL], [CAROL]]);
	assert.deepEqual(await presence(HOUSE_BOX), [[BOB], [BOB]]);
	assert.deepEqual(await presence(HOUSE_BOX_2), [[BOB], [BOB]], "any machine of the pool may take a job stamped for the pool");
	assert.deepEqual(await presence(AGENCY_BOX), [[], []]);
	assert.deepEqual(await presence(HOUSE_SPACE), [[], []]);
});

test("a job with no stamp has no runner on a workflow machine, nor on a page there", () => {
	const alive = (args: Row, machines: MachineView[], pages: unknown[] = []) =>
		toolHasLiveRunner("template_render_video", args, liveRunnerKinds(machines, pages as never, now), { userId: BOB, createdAt: now });
	assert.equal(alive({ templateId: "t1" }, [houseBox]), false);
	assert.equal(alive({ templateId: "t1", __instanceId: HOUSE_BOX }, [houseBox]), false, "pinned to it by name");
	assert.equal(alive({ templateId: "t1" }, [], [page(BOB, HOUSE_BOX)]), false);
	assert.equal(alive({ templateId: "t1", __deviceId: `dev_${HOUSE_BOX}` }, [], [page(BOB, HOUSE_BOX)]), false);
	assert.equal(alive({ templateId: "t1" }, [ours]), true);
	assert.equal(alive({ templateId: "t1" }, [], [page(BOB, "clore-1")]), true);
	assert.equal(alive(stamped(), [houseBox]), true);
});

test("a kind of work held back from a workflow machine is given again after 30 minutes", () => {
	const holds = [{ lane: "render", reason: "failed_in_a_row", jobId: null, tool: null, at: now }];
	const later = now + OWN_MACHINE_HOLD_MS;
	for (const instanceId of [HOUSE_SPACE, HOUSE_BOX, AGENCY_BOX]) {
		assert.deepEqual(heldLanesOf(holds, { instanceId, provider: "clore", now: later - 1 }), ["render"], instanceId);
		assert.deepEqual(heldLanesOf(holds, { instanceId, provider: "clore", now: later }), [], instanceId);
	}
	assert.deepEqual(heldLanesOf(holds, { instanceId: "clore-1", provider: "clore", now: later }), ["render"], "a box of ours: until Admin lifts it");
});

test("a render waits only for one that runs on the same machines", () => {
	const render = (id: string, args: Row, status = "pending", minute = 0): JobQueueItem => ({
		id,
		tool: "template_render_video",
		status,
		args,
		queuePosition: null,
		createdAt: new Date(now + minute * 60_000).toISOString(),
		priority: 0,
	});
	const step = render("step", stamped(), "running");
	const own = render("own", { templateId: "t2" }, "running");
	assert.equal(renderLaneBlocker(render("own 2", { templateId: "t3" }), [step]), null);
	assert.equal(renderLaneBlocker(render("step 2", stamped()), [own]), null);
	assert.equal(renderLaneBlocker(render("own 2", { templateId: "t3" }), [step, own])?.id, "own", "one of a person's own at a time, as before");
	assert.equal(renderLaneBlocker(render("step 2", stamped()), [step, own])?.id, "step");
	assert.equal(renderLaneBlocker(render("agency's", stamped(AGENCY_POOL)), [step, own]), null, "nor does one scope's step for another's");
});

// ─── The poll ────────────────────────────────────────────────────────────────

let made = 0;
const waiting = (userId: string, args: Row, minutesAgo: number, tool = "template_render_video"): Row => ({
	id: `job-${++made}`,
	user_id: userId,
	tool,
	args,
	status: "pending",
	created_at: new Date(now - minutesAgo * 60_000).toISOString(),
	updated_at: new Date(now - minutesAgo * 60_000).toISOString(),
	queue_position: null,
	attempts: 0,
	instance_id: null,
	error: null,
	result: null,
	progress: null,
	started_at: null,
	claimed_by: null,
});

/** What a machine is answered when it polls: the people to open a page for, and the jobs its own loop runs. */
async function answered(m: MachineView, more = "") {
	const { GET } = await import("../app/api/worker/pending/route");
	const url = `https://app.test/api/worker/pending?instanceId=${m.instanceId}&contexts=0&maxContexts=2&gpuMode=chrome&textLlm=1${more}`;
	const res = await GET(new AppRequest(url, { headers: { authorization: `Bearer ${m.controlToken}` } }));
	const body = (await res.json()) as { users?: Array<{ userId: string }>; backgroundUsers?: Array<{ userId: string }>; comfyJobs?: Array<{ jobId: string }>; error?: string };
	assert.equal(res.status, 200, JSON.stringify(body));
	return body;
}

test("a translation is handed to the loop of the machine it is stamped for, once that machine's program knows such jobs", async () => {
	const args = { ...stamped(), templateId: undefined, text: "Hello", source: "en", languages: ["es", "fr"] };
	const asks = async (m: MachineView, query = "&translate=1") => ((await answered(m, query)).comfyJobs ?? []).map((j) => j.jobId);
	const job = waiting(BOB, args, 1, "translate");
	const light = machine({ instanceId: HOUSE_SPACE, provider: "hf_space", controlUrl: null, controlToken: "space-token", llmTier: "gemma270m", features: { llm_gemma270m: "pass", tts_kokoro: "pass", stt_whisper: "pass" } });
	const forSpace = waiting(BOB, { ...args, ...workflowMachineArgs(HOUSE_SPACE, BOB, now) }, 1, "translate");
	const machines = [houseBox, ours, light, machine({ instanceId: AGENCY_BOX, controlToken: "agency-token" })];
	seed(machines, { mcp_jobs: [job, forSpace] });
	assert.deepEqual([await asks(houseBox), await asks(light)], [[job.id], [forSpace.id]]);
	assert.deepEqual([await asks(ours), await asks(machines[3])], [[], []], "no other machine sees it");
	// A program from before that would take it for a ComfyUI job. It takes the site's newer code first, which this answer names.
	const older = await answered(houseBox);
	assert.deepEqual([older.comfyJobs ?? [], older.users ?? []], [[], []]);
	assert.ok("runtimeRev" in older);
});

/** The people a machine is given work for when it polls. */
async function poll(m: MachineView): Promise<string[]> {
	const { users = [], backgroundUsers = [] } = await answered(m);
	return [...users, ...backgroundUsers].map((u) => u.userId);
}

test("many waiting jobs of one kind do not hide the other kind's from its machine", async () => {
	const general = waiting(CAROL, { templateId: "t2" }, 5);
	const step = waiting(BOB, stamped(), 5);
	const agencys = waiting(BOB, stamped(AGENCY_POOL), 5);
	// Older than all three, and more than one scan reads.
	const pileOfSteps = Array.from({ length: 150 }, () => waiting(BOB, stamped(AGENCY_POOL), 60));
	const pileOfOthers = Array.from({ length: 150 }, () => waiting(CAROL, { templateId: "t2" }, 60));

	seed([houseBox, ours], { mcp_jobs: [...pileOfSteps, general] });
	assert.deepEqual(await poll(ours), [CAROL]);
	seed([houseBox, ours], { mcp_jobs: [...pileOfOthers, ...pileOfSteps, step] });
	assert.deepEqual(await poll(houseBox), [BOB], "nor one scope's the other scope's");
	seed([houseBox, ours], { mcp_jobs: [general, agencys] });
	assert.deepEqual(await poll(houseBox), [], "nothing here is stamped for it");
	seed([houseBox, ours], { mcp_jobs: [step, agencys] });
	assert.deepEqual(await poll(ours), []);
});

/** What Bob's own tab is shown, or with `on` the page that machine opened for him, and whether its claim takes a lease. */
async function shown(on: string | null) {
	const { GET } = await import("../app/api/mcp/jobs/route");
	const { SESSION_COOKIE, signSessionCookie } = await import("../lib/ghl/sso");
	const { BOX_PAGE_COOKIE, signBoxPageNote } = await import("../lib/auth/box-session");
	const cookie = `${SESSION_COOKIE}=${signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: 3600 })}; ${BOX_PAGE_COOKIE}=${signBoxPageNote({ userId: BOB, instanceId: on ?? "" })}`;
	const { status, json } = await callRoute(GET, `/api/mcp/jobs?${on ? `worker=1&instanceId=${on}` : "worker=0"}`, on ? { headers: { cookie } } : { userId: BOB });
	assert.equal(status, 200, JSON.stringify(json));
	return { ids: (json.jobs as Row[]).map((j) => j.id), leased: "claimV2" in json };
}

test("many waiting jobs of one kind do not hide the other kind's from a page that would run them, and the jobs panel lists both", async () => {
	const own = waiting(BOB, { templateId: "t2" }, 5);
	const step = waiting(BOB, stamped(), 5);
	// More than one list reads, and ahead of both.
	const steps = Array.from({ length: 150 }, () => waiting(BOB, stamped(), 60));
	const agencys = Array.from({ length: 150 }, () => waiting(BOB, stamped(AGENCY_POOL), 60));
	const files = Array.from({ length: 150 }, (_, i) => waiting(BOB, { provider: "HighLevel", fileId: `f${i}` }, 60, "source_transcribe"));
	try {
		for (const leased of [false, true]) {
			if (leased) process.env.JOB_CLAIM_V2_FAMILIES = "tab,box_chrome";
			seed([houseBox, ours], { mcp_jobs: [...steps, own] });
			assert.deepEqual(await shown(null), { ids: [own.id], leased });
			assert.deepEqual(await shown("clore-1"), { ids: [own.id], leased });
			seed([houseBox, ours], { mcp_jobs: [...files, ...agencys, step] });
			assert.deepEqual(await shown(HOUSE_BOX), { ids: [step.id], leased });
		}
	} finally {
		delete process.env.JOB_CLAIM_V2_FAMILIES;
	}

	// The panel is of everything the person has waiting, and the order they drag it into may mix the two.
	const { GET: panel } = await import("../app/api/mcp/jobs/queue/route");
	const { reorderOwnedJobs } = await import("../lib/mcp/job-queue-server");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	seed([houseBox, ours], { mcp_jobs: [own, step] });
	const { json } = await callRoute(panel, "/api/mcp/jobs/queue", { userId: BOB });
	assert.deepEqual((json.jobs as Row[]).map((j) => j.jobId), [own.id, step.id]);
	assert.deepEqual(await reorderOwnedJobs(getServiceSupabase(), { userId: BOB, orderedIds: [String(step.id), String(own.id)] }), { ok: true });
});

test("clip ideas wait for a transcription of their file, whichever machine that one is for", async () => {
	const file = { provider: "HighLevel", fileId: "file-1" };
	const ideas = (args: Row = {}) => waiting(BOB, { ...args, ...file, __workerOnly: true }, 4, "clip_generate_ideas");
	const transcription = (args: Row = {}, userId = BOB) => waiting(userId, { ...file, ...args }, 5, "source_transcribe");
	/** Whether the ideas are given while this transcription waits: to the machine that polls, and to a page that asks. */
	const handed = async (m: MachineView, wanted: Row, transcribing?: Row) => {
		seed([houseBox, ours], { mcp_jobs: [...(transcribing ? [transcribing] : []), wanted] });
		const polled = ((await answered(m)).comfyJobs ?? []).some((j) => j.jobId === wanted.id);
		const listed = async () => (await shown(m === ours ? null : m.instanceId)).ids.includes(wanted.id);
		const page = await listed();
		process.env.JOB_CLAIM_V2_FAMILIES = "tab,box_chrome";
		try {
			assert.equal(await listed(), page, "a page that takes leases is told the same");
		} finally {
			delete process.env.JOB_CLAIM_V2_FAMILIES;
		}
		return { polled, page };
	};
	const given = { polled: true, page: true };
	const held = { polled: false, page: false };
	for (const [m, args, others] of [[ours, {}, stamped()], [houseBox, stamped(), {}]] as const) {
		assert.deepEqual(await handed(m, ideas(args)), given, m.instanceId);
		assert.deepEqual(await handed(m, ideas(args), transcription()), held, `${m.instanceId}: the person's own`);
		assert.deepEqual(await handed(m, ideas(args), transcription(stamped())), held, `${m.instanceId}: a step's`);
		assert.deepEqual(await handed(m, ideas(args), transcription(stamped(AGENCY_POOL))), held, `${m.instanceId}: a step's of an agency`);
		assert.deepEqual(await handed(m, ideas(args), { ...transcription(others), status: "running" }), held, `${m.instanceId}: one that runs`);
		assert.deepEqual(await handed(m, ideas(args), { ...transcription(others), status: "paused" }), held, `${m.instanceId}: one that is paused`);
		assert.deepEqual(await handed(m, ideas(args), transcription({ ...stamped(AGENCY_POOL), fileId: "file-2" })), given, `${m.instanceId}: of another file`);
		assert.deepEqual(await handed(m, ideas(args), transcription(stamped(AGENCY_POOL, CAROL), CAROL)), given, `${m.instanceId}: another person's`);
		// No machine takes a step's any more after a day, and nothing ends a transcription that waits.
		const waited = (hours: number) => waiting(BOB, { ...file, ...others }, hours * 60, "source_transcribe");
		assert.deepEqual(await handed(m, ideas(args), waited(23)), held, m.instanceId);
		assert.deepEqual(await handed(m, ideas(args), waited(25)), given, m.instanceId);
		// Whether one waits is not known: the next look asks again.
		unanswered = (url) => url.searchParams.has("args->>fileId");
		try {
			assert.deepEqual(await handed(m, ideas(args)), held, `${m.instanceId}: the transcriptions cannot be read`);
		} finally {
			unanswered = null;
		}
	}
	// Every machine polls all the time: what waits for other machines is read only when a job here waits for a transcription.
	const extra = () => reads.filter((url) => url.searchParams.has("args->>fileId")).length;
	seed([houseBox, ours], { mcp_jobs: [waiting(BOB, { templateId: "t2" }, 5), transcription()] });
	assert.deepEqual([await poll(ours), extra()], [[BOB], 0]);
	seed([houseBox, ours], { mcp_jobs: [ideas()] });
	await poll(ours);
	assert.equal(extra(), 1);
	// The id of a link or a web page is its whole address: many of them do not fit into the address of one read.
	const links = Array.from({ length: 60 }, (_, i) => ({ provider: "Link", fileId: `https://files.test/${i}.mp4?key=${"x1y2z3a4".repeat(50)}` }));
	const wanted = links.map((link) => waiting(BOB, { ...link, __workerOnly: true }, 4, "clip_generate_ideas"));
	const steps = [1, 58].map((i) => waiting(BOB, { ...stamped(AGENCY_POOL), ...links[i] }, 5, "source_transcribe"));
	seed([houseBox, ours], { mcp_jobs: [...wanted, ...steps] });
	const { ids } = await shown(null);
	assert.deepEqual(wanted.flatMap((job, i) => (ids.includes(String(job.id)) ? [] : [i])), [1, 58]);
	assert.ok(Math.max(...reads.map((url) => url.href.length)) < 8_000, "no address is longer than a database takes");
});

test("jobs that cannot be due yet do not keep anybody else's from being ended when no machine takes it", async () => {
	const { sweepStalledJobs } = await import("../lib/mcp/job-staleness");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	/** How many of these jobs the sweep ends. No machine is up. */
	const ended = async (rows: Row[]) => {
		seed([], { mcp_jobs: rows });
		await sweepStalledJobs(getServiceSupabase());
		return writes.filter((w) => w.table === "mcp_jobs" && (w.body as Row).status === "error").length;
	};
	const hours = (n: number) => n * 60;
	// More than one pass reads.
	const many = (row: () => Row) => Array.from({ length: 1_100 }, row);
	const own = waiting(CAROL, { prompt: "x", __workerOnly: true, __retried: true }, hours(2), "editor_generate_svg");
	try {
		for (const v2 of ["0", "1"]) {
			process.env.JOB_EXPIRY_V2 = v2;
			assert.equal(await ended([own]), 1, `JOB_EXPIRY_V2=${v2}`);
			assert.equal(await ended([...many(() => waiting(BOB, stamped(), hours(3))), own]), 1, `JOB_EXPIRY_V2=${v2}: behind steps`);
			assert.equal(await ended([...many(() => waiting(BOB, { fileId: "f" }, hours(3), "source_transcribe")), own]), 1, `JOB_EXPIRY_V2=${v2}: behind transcriptions`);
			assert.equal(await ended([waiting(BOB, { ...stamped(), __retried: true }, hours(25))]), 1, `JOB_EXPIRY_V2=${v2}: a step's own day is over`);
		}
	} finally {
		delete process.env.JOB_EXPIRY_V2;
	}
});

test("a poll waits for a person's page only when that page could take the job", async () => {
	// Half a minute old: a page of the person's own that can take the job has two minutes to do it.
	const own = () => waiting(BOB, { templateId: "t2", __workerOnly: true }, 0.5);
	const step = () => waiting(BOB, stamped(), 0.5);
	const background = () => waiting(BOB, { templateId: "t2", __background: true }, 0.5);
	for (const job of [own, background]) {
		seed([houseBox, ours], { mcp_jobs: [job()], device_sessions: [page(BOB, HOUSE_BOX)] });
		assert.deepEqual(await poll(ours), [BOB], "their page on the workflow machine takes no job of theirs");
		seed([houseBox, ours], { mcp_jobs: [job()], device_sessions: [page(BOB, "clore-2")] });
		assert.deepEqual(await poll(ours), [], "their page on another box of ours does");
	}
	seed([houseBox, ours], { mcp_jobs: [step()], device_sessions: [page(BOB, "clore-2")] });
	assert.deepEqual(await poll(houseBox), [BOB]);
	seed([houseBox, ours], { mcp_jobs: [step()], device_sessions: [page(BOB, HOUSE_BOX_2)] });
	assert.deepEqual(await poll(houseBox), [], "the page of another machine of the pool takes the step");
});

test("a machine is not given a paid job that failed after the run was let go, an agency's own still", async () => {
	const failedJob = (target: string, secondsAgo: number, over: Row = {}): Row => ({
		...waiting(BOB, stamped(target), 5),
		status: "error",
		error: "Failed to fetch",
		instance_id: `${target}-ab12cd34`,
		// Whoever takes a job writes this too (claim_mcp_jobs_v2).
		started_at: new Date(Date.now() - (secondsAgo + 60) * 1000).toISOString(),
		updated_at: new Date(Date.now() - secondsAgo * 1000).toISOString(),
		...over,
	});
	/** What the poll marked as taken for a second try. The stub finds no row to change, so no new job is made. */
	const taken = async (m: MachineView, job: Row) => {
		seed([houseBox, machine({ instanceId: AGENCY_BOX, controlUrl: "https://agency.test", controlToken: "agency-token" })], { mcp_jobs: [job] });
		await poll(m);
		return writes.filter((w) => w.table === "mcp_jobs" && w.method === "PATCH" && (w.body as { args?: Row }).args?.__retried === true).length;
	};
	const agencyBox = machine({ instanceId: AGENCY_BOX, controlUrl: "https://agency.test", controlToken: "agency-token" });
	assert.equal(await taken(houseBox, failedJob(HOUSE_POOL, 10)), 1);
	assert.equal(await taken(houseBox, failedJob(HOUSE_POOL, 200)), 0, "its price was let go, or is about to be");
	assert.equal(await taken(agencyBox, failedJob(AGENCY_POOL, 200)), 1);
	assert.equal(await taken(agencyBox, failedJob(AGENCY_POOL, 200, { instance_id: null, started_at: null })), 0, "nobody began it: its pool ended it");
});

// ─── The page says it is there ───────────────────────────────────────────────

test("a page's row names the workflow machine its session names, and no machine the page only says", async () => {
	const { POST } = await import("../app/api/presence/route");
	const { SESSION_COOKIE, signSessionCookie } = await import("../lib/ghl/sso");
	const { BOX_PAGE_COOKIE, BOX_SESSION_LIFETIME_SECONDS, signBoxPageNote } = await import("../lib/auth/box-session");
	const box = signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS });
	const note = (instanceId: string, userId = BOB) => signBoxPageNote({ userId, instanceId, now });
	const stored = async (session: string, noteCookie: string | null, says: string | null, action = "heartbeat", capabilities: Row | null = { headless: true, tier: "high", webgpu: true }) => {
		seed([houseBox, ours]);
		const cookie = [`${SESSION_COOKIE}=${session}`, ...(noteCookie ? [`${BOX_PAGE_COOKIE}=${noteCookie}`] : [])].join("; ");
		const body = { action, deviceId: "dev_box", userAgent: "salad-headless-worker", ...(capabilities ? { capabilities: { ...capabilities, ...(says ? { instanceId: says } : {}) } } : {}) };
		const res = await POST(new AppRequest("https://app.test/api/presence", { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) }));
		assert.equal(res.status, 200);
		// Not the clean-up of old rows a connect also starts, which may end during the next call.
		const row = writes.find((w) => w.table === "device_sessions" && w.method === "POST")?.body as { capabilities?: Row } | undefined;
		assert.ok(row);
		return row.capabilities ? (row.capabilities.instanceId ?? null) : undefined;
	};
	for (const action of ["connect", "heartbeat"]) assert.equal(await stored(box, note(HOUSE_BOX), HOUSE_BOX, action), HOUSE_BOX, action);
	assert.equal(await stored(box, note(HOUSE_BOX), AGENCY_BOX), HOUSE_BOX, "whatever the page says");
	assert.equal(await stored(box, note(HOUSE_BOX), null), HOUSE_BOX);
	assert.equal(await stored(box, null, HOUSE_BOX), null, "no note");
	assert.equal(await stored(box, note(HOUSE_BOX, CAROL), HOUSE_BOX), null, "a note for another account");
	assert.equal(await stored(signSessionCookie(BOB), note(HOUSE_BOX), HOUSE_BOX), null, "a person's own sign-in");
	assert.equal(await stored(box, note("clore-1"), "clore-1"), null, "a box of ours names none, as before");
	assert.equal(await stored(box, note(HOUSE_BOX), HOUSE_BOX, "heartbeat", null), undefined, "a call with no snapshot leaves the one there is");
});

// ─── 6. This site's own machines for paid runs ───────────────────────────────

test("the house is a company like any other: its machines run the jobs stamped for them, whoever the user is", async () => {
	assert.deepEqual([HOUSE_SPACE, HOUSE_BOX], ["wf-hfspace-c-house", "wf-clore-c-house-editor-ab12cd34"]);
	assert.deepEqual(workflowTargetsOf(HOUSE_SPACE), [HOUSE_SPACE]);
	assert.deepEqual(workflowTargetsOf(HOUSE_BOX), [HOUSE_BOX, HOUSE_POOL]);
	assert.deepEqual(workflowTargetsOf(AGENCY_BOX), [AGENCY_BOX, AGENCY_POOL]);

	for (const [id, target, company] of [
		[HOUSE_SPACE, HOUSE_SPACE, "hf_space"],
		[HOUSE_BOX, HOUSE_POOL, "clore"],
		[workflowMachineId("company", "co1"), workflowMachineId("company", "co1"), "hf_space"],
		[AGENCY_BOX, AGENCY_POOL, "clore"],
	] as const) {
		const here = { instanceId: id, provider: company, dedicatedUserId: null };
		const mine = stamped(target);
		assert.equal(workflowHereFor(here, mine, BOB), true, id);
		assert.equal(workflowHereFor(here, mine, CAROL), false, `${id}: the stamp is for the step's user`);
		assert.equal(workflowHereFor(here, { templateId: "t1", __instanceId: id }, BOB), false, `${id}: a pin is no stamp`);
		assert.equal(machineMayServeUser(here, BOB), false, id);
		assert.equal(machineMayServeUser(here, BOB, { workflowHere: true }), true, id);
		// Each machine keeps the job of its own scope and drops the other's and the one with no stamp.
		const other = target === HOUSE_SPACE || target === HOUSE_POOL ? stamped(AGENCY_POOL) : stamped(HOUSE_POOL);
		const jobs = [mine, other, { templateId: "t1" }].map((args, i) => ({ id: String(i), userId: BOB, tool: "template_render_video", args }));
		assert.deepEqual(filterForMachine(here, jobs).map((j) => j.id), ["0"], id);
	}

	// Handing the job over looks nobody up: no company, key or plan is read for it.
	const asked: string[] = [];
	const nobody = { from: (table: string) => { asked.push(table); throw new Error(`read ${table}`); } };
	const job = { id: "w1", userId: BOB, tool: "template_render_video", args: stamped(), createdAt: now };
	const split = await splitFleetJobs([job], houseBox, { supabase: nobody } as never);
	assert.deepEqual([split.allowed.map((j) => j.id), split.refused, asked], [["w1"], [], []]);
});
