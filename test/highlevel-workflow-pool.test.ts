import { createRequire } from "node:module";
/**
 * HighLevel workflows on an agency's or a location's own Clore or SaladCloud
 * machines: pool ids
 * and which machines may take a stamped job, the pool's size (keep ready, add
 * one while work waits, extras go when quiet, the monthly cap), the box's
 * environment holding none of our keys, Clore rentals and SaladCloud replicas
 * linking themselves, and the action handler stamping the pool.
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
	machineInWorkflowTarget,
	workflowJobAllowed,
	workflowMachineArgs,
	workflowMachineOf,
	workflowPoolId,
} from "../lib/fleet/workflow-stamp";

const require = createRequire(import.meta.url);

process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
process.env.WORKER_APP_BASE_URL ??= "https://www.actioneditor.com";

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
	const base = { settings, capped: false, up: 1, starting: 0, busy: 0, waitingSince: null, activeAt: null, now: NOW };
	assert.equal(poolTarget({ ...base, up: 0 }), 1, "keep one rented");
	assert.equal(poolTarget(base), 1);
	assert.equal(poolTarget({ ...base, busy: 1, waitingSince: NOW - 11 * 60_000, activeAt: NOW }), 2, "busy and a job waited 10 minutes: one more");
	assert.equal(poolTarget({ ...base, busy: 1, waitingSince: NOW - 2 * 60_000, activeAt: NOW }), 1, "not yet");
	assert.equal(poolTarget({ ...base, busy: 0, waitingSince: NOW - 11 * 60_000, activeAt: NOW }), 1, "an idle machine will take it");
	assert.equal(poolTarget({ ...base, up: 1, starting: 1, busy: 1, waitingSince: NOW - 60 * 60_000, activeAt: NOW }), 2, "one on its way: wait for it");
	assert.equal(poolTarget({ ...base, up: 3, busy: 3, waitingSince: NOW - 60 * 60_000, activeAt: NOW }), 3, "never past at most");
	assert.equal(poolTarget({ ...base, up: 3, activeAt: NOW - 10 * 60_000 }), 3, "extras stay a while after work");
	assert.equal(poolTarget({ ...base, up: 3, activeAt: NOW - 31 * 60_000 }), 1, "then go");
	assert.equal(poolTarget({ ...base, capped: true, waitingSince: NOW - 60 * 60_000 }), 0, "over the cap: none");
	assert.equal(poolTarget({ ...base, settings: { ...settings, keep: 0 }, up: 0, waitingSince: NOW }), 1, "keep 0 still serves a waiting job");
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
});

test("their machines get our editor image's settings only: none of our keys", async () => {
	const { workflowBoxEnv, SALAD_START_COMMAND } = await import("../integrations/highlevel-workflows/pool");
	const env = workflowBoxEnv({ instanceId: `${POOL}-ab12`, controlToken: "ct", appBaseUrl: "https://www.actioneditor.com" });
	assert.equal(env.WORKER_INSTANCE_ID, `${POOL}-ab12`);
	assert.equal(env.SALAD_CONTROL_TOKEN, "ct", "its own control token, not our fleet's");
	assert.equal(env.WORKER_BACKGROUND_DRAIN, "0");
	assert.equal(env.LIVESTREAM_ENABLED, "0");
	for (const k of Object.keys(env)) assert.doesNotMatch(k, /RTMP|HF_TOKEN|API_KEY|SECRET|MIRROR/, k);
	assert.deepEqual(SALAD_START_COMMAND.slice(0, 2), ["sh", "-c"]);
	const src = readFileSync(new URL("../integrations/highlevel-workflows/pool.ts", import.meta.url), "utf8");
	assert.doesNotMatch(src, /buildCreateOrderEnv|rentCloreMachine\(/, "never the fleet's own order env");
	assert.match(src, /currency: await cloreCurrency\(client\)/, "their wallet's currency, not ours");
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

function fakeDb(tables: Record<string, Record<string, unknown>[]>) {
	const get = (row: Record<string, unknown>, col: string): unknown => {
		const m = /^(\w+)->>(\w+)$/.exec(col);
		if (!m) return row[col];
		const obj = row[m[1]] as Record<string, unknown> | null;
		return obj?.[m[2]] ?? null;
	};
	const from = (name: string) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let patch: Record<string, unknown> | null = null;
		let insert: Record<string, unknown> | null = null;
		const rows = () => (tables[name] ??= []).filter((r) => filters.every((f) => f(r)));
		const q = {
			select: () => q,
			eq: (c: string, v: unknown) => (filters.push((r) => get(r, c) === v), q),
			neq: (c: string, v: unknown) => (filters.push((r) => get(r, c) !== v), q),
			in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(get(r, c))), q),
			is: (c: string, v: unknown) => (filters.push((r) => (get(r, c) ?? null) === v), q),
			not: (c: string, _op: string, _v: unknown) => (filters.push((r) => get(r, c) != null), q),
			like: (c: string, pattern: string) => (filters.push((r) => String(get(r, c) ?? "").startsWith(pattern.replace(/%$/, ""))), q),
			limit: () => q,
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

async function sealedBackend(provider: "clore" | "salad", details: Record<string, string>) {
	const { seal } = await import("../lib/credentials/seal");
	return {
		company_id: "co1",
		location_id: null,
		provider,
		secret_sealed: seal("ghl-workflow-backends", `company:co1:${provider}`, `${provider}-key`),
		details,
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

test("Clore upkeep: past the monthly cap everything is cancelled and waiting jobs fail saying why", async () => {
	const { runWorkflowPools } = await import("../integrations/highlevel-workflows/pool");
	const cancelled: string[] = [];
	const deps = {
		rentClore: async () => assert.fail("no rentals over the cap"),
		cancelClore: async (_db: unknown, m: { instance_id: string }) => {
			cancelled.push(m.instance_id);
		},
	} as never;
	const args = workflowMachineArgs(POOL, BOB, NOW);
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("clore", { keep: "1", max: "2", cap: "10" })],
		// 0.2 $/h since Dec 1: about $50 this month.
		worker_instances: [upMachine(`${POOL}-a`, { rented_at: "2026-12-01T00:00:00Z", contexts: 1 })],
		mcp_jobs: [{ id: "j1", status: "pending", created_at: new Date(NOW - 60_000).toISOString(), args }],
	};
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.deepEqual(cancelled, [`${POOL}-a`], "even a busy machine: the cap is the cap");
	const note = (tables.ghl_workflow_backends[0].details as Record<string, string>).note;
	assert.match(note, /reached the \$10 cap/);
	// Cancelled (the fake cancel leaves the row as it was): its hours still count toward the month.
	Object.assign(tables.worker_instances[0], { status: "terminated", enabled: false, updated_at: new Date(NOW).toISOString() });
	await runWorkflowPools(fakeDb(tables), NOW, deps);
	assert.equal(tables.mcp_jobs[0].status, "error");
	assert.match(String(tables.mcp_jobs[0].error), /reached this month's \$10 cap/);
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
});

test("a SaladCloud replica links with its scope's code as its own machine of the pool, with no owner", async () => {
	const { linkPoolReplica, newPoolLinkCode } = await import("../integrations/highlevel-workflows/pool");
	const link = newPoolLinkCode();
	const tables: Record<string, Record<string, unknown>[]> = {
		ghl_workflow_backends: [await sealedBackend("salad", { organization: "acme", linkHash: link.hash, gpuUsdPerHour: "0.05" })],
		worker_instances: [],
	};
	const db = fakeDb(tables);
	assert.equal(await linkPoolReplica(db, "aewf_wrong-code-wrong-code-wrong", "3f2a1b9c-0000-4000-8000-000000000001", NOW), null);
	assert.equal(await linkPoolReplica(db, link.code, "", NOW), null, "a replica says which machine it is");
	const linked = await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW);
	assert.ok(linked);
	assert.equal(linked.instanceId, "wf-salad-c-co1-editor-3f2a1b9c00004000");
	const row = tables.worker_instances[0];
	assert.deepEqual([row.provider, row.dedicated_user_id, row.price_usd_per_hour], ["salad", null, 0.05]);
	const again = await linkPoolReplica(db, link.code, "3f2a1b9c-0000-4000-8000-000000000001", NOW);
	assert.equal(again?.controlToken, linked.controlToken, "a restart keeps its token");
	assert.equal(tables.worker_instances.length, 1);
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

	const editor = workflowBoxEnv({ appBaseUrl: "https://a", hfMirrorBase: "https://mirror" });
	assert.equal(editor.FLEET_ENABLE_COMFY, "0");
	assert.equal(editor.HF_MIRROR_BASE, undefined);
	const media = workflowBoxEnv({ appBaseUrl: "https://a", family: "media", hfMirrorBase: "https://mirror" });
	assert.deepEqual([media.WORKER_IMAGE_FAMILY, media.FLEET_ENABLE_COMFY, media.INSTALL_COMFY_ON_BOOT], ["ai-image-video", "1", "1"]);
	assert.equal(media.HF_MIRROR_BASE, "https://mirror");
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
			await sealedBackend("salad", { organization: "acme", linkHash: editor.hash, mediaLinkHash: media.hash, gpuUsdPerHour: "0.05", mediaGpuUsdPerHour: "0.3" }),
		],
		worker_instances: [],
	};
	const linked = await linkPoolReplica(fakeDb(tables), media.code, "aaaabbbb-cccc", NOW);
	assert.equal(linked?.instanceId, "wf-salad-c-co1-media-aaaabbbbcccc");
	const row = tables.worker_instances[0];
	assert.deepEqual([row.image_family, row.price_usd_per_hour], ["ai-image-video", 0.3]);
	const e = await linkPoolReplica(fakeDb(tables), editor.code, "ddddeeee-ffff", NOW);
	assert.equal(e?.instanceId, "wf-salad-c-co1-editor-ddddeeeeffff");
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
