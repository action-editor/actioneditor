import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ownersHeldToDedicated } from "../lib/fleet/dedicated";
import {
	holdArgs,
	isOwnCloudProvider,
	OWN_CLOUD_REDIRECT,
	OWN_CLOUD_UNCLAIMED_MS,
	OWN_CLOUD_WAIT_ARG,
	OWN_CLOUD_WAIT_MS,
	ownCloudControlBase,
	ownCloudHeaders,
	ownCloudHoldExpired,
	ownCloudHoldUnclaimed,
	ownCloudInstanceId,
	ownCloudMachineUp,
	releaseHold,
	shouldHoldForOwnCloud,
	spaceAddress,
	spaceTurnedAway,
} from "../lib/fleet/own-cloud-hosts";
import { OWN_MACHINE_STARTING, ownCloudControlTargets, ownCloudRunnerKind, ownCloudRunpodEnv, startOwnCloudControl } from "../lib/fleet/own-cloud";
import { RunpodClient, runpodNeedsStart } from "../lib/fleet/providers/runpod";
import type { MachineView } from "../lib/fleet/types";

const NOW = 1_800_000_000_000;

function machine(over: Partial<MachineView>): MachineView {
	return {
		instanceId: "x",
		provider: "clore",
		status: "ready",
		enabled: true,
		lastSeenAt: NOW - 1_000,
		dedicatedUserId: null,
		imageTag: null,
		...over,
	} as MachineView;
}

test("only the three hosts are own cloud providers", () => {
	assert.equal(isOwnCloudProvider("runpod"), true);
	assert.equal(isOwnCloudProvider("hf_space"), true);
	assert.equal(isOwnCloudProvider("modal"), true);
	for (const p of ["clore", "salad", "manual", "own_gpu", null, undefined]) {
		assert.equal(isOwnCloudProvider(p), false);
	}
	assert.equal(ownCloudInstanceId("hf_space", "u1"), "hfspace-u1");
});

test("a job already pinned is never held; one the machine cannot run is not held", () => {
	assert.equal(shouldHoldForOwnCloud({ args: { __instanceId: "clore-1" }, servesJob: true }), false);
	assert.equal(shouldHoldForOwnCloud({ args: {}, servesJob: false }), false);
	assert.equal(shouldHoldForOwnCloud({ args: {}, servesJob: true }), true);
});

test("hold pins, marks the time, and release gives the job back with its session", () => {
	const held = holdArgs({ __sessionId: "s1", text: "hi" }, "runpod-u1", NOW);
	assert.equal(held.__instanceId, "runpod-u1");
	assert.equal(held.__workerOnly, true);
	assert.equal(held[OWN_CLOUD_WAIT_ARG], NOW);
	assert.equal(ownCloudHoldExpired(held, NOW + OWN_CLOUD_WAIT_MS - 1), false);
	assert.equal(ownCloudHoldExpired(held, NOW + OWN_CLOUD_WAIT_MS), true);
	assert.equal(ownCloudHoldExpired({}, NOW + OWN_CLOUD_WAIT_MS * 10), false);
	const back = releaseHold(held);
	assert.equal(back.__instanceId, undefined);
	assert.equal(back[OWN_CLOUD_WAIT_ARG], undefined);
	assert.equal(back.__sessionId, "s1");
	assert.equal(back.__workerOnly, true);
	assert.equal(back.text, "hi");
});

test("a machine that is up but claims nothing gives its held job back; one busy on another job keeps it", () => {
	const held = holdArgs({}, "hfspace-u1", NOW);
	const late = NOW + OWN_CLOUD_UNCLAIMED_MS;
	// Longer than the wait for a machine that is down.
	assert.ok(OWN_CLOUD_UNCLAIMED_MS > OWN_CLOUD_WAIT_MS);
	assert.equal(ownCloudHoldUnclaimed(held, late - 1, null), false);
	assert.equal(ownCloudHoldUnclaimed(held, late, null), true);
	// It checked in on a job a minute ago: the held job waits its turn.
	assert.equal(ownCloudHoldUnclaimed(held, late, late - 60_000), false);
	// Its last job write is as old as the wait: nothing is running there.
	assert.equal(ownCloudHoldUnclaimed(held, late, late - OWN_CLOUD_UNCLAIMED_MS), true);
	assert.equal(ownCloudHoldUnclaimed({}, late, null), false);
	const sweep = readFileSync(join(process.cwd(), "lib/fleet/own-cloud.ts"), "utf8");
	assert.match(sweep, /if \(up && instanceId && ownCloudHoldExpired\(args, now, OWN_CLOUD_UNCLAIMED_MS\)\)/);
	// A failed read of the machine's jobs gives nothing back.
	assert.match(sweep, /if \(error\) return now;/);
});

test("machine up needs ready/degraded, enabled and a fresh heartbeat", () => {
	assert.equal(ownCloudMachineUp(machine({}), NOW), true);
	assert.equal(ownCloudMachineUp(machine({ status: "provisioning" }), NOW), false);
	assert.equal(ownCloudMachineUp(machine({ enabled: false }), NOW), false);
	assert.equal(ownCloudMachineUp(machine({ lastSeenAt: NOW - 10 * 60_000 }), NOW), false);
});

test("an own cloud box does not hold its owner; a Clore dedicated box still does", () => {
	const held = ownersHeldToDedicated(
		[
			machine({ instanceId: "runpod-a", provider: "runpod", dedicatedUserId: "a" }),
			machine({ instanceId: "clore-b", provider: "clore", dedicatedUserId: "b" }),
			machine({ instanceId: "gpu-aws-c", provider: "own_gpu", dedicatedUserId: "c" }),
		],
		NOW,
	);
	assert.deepEqual([...held], ["b"]);
});

test("runner kind before the first heartbeat: RunPod full, Space light", () => {
	const conn = {
		userId: "u",
		instanceId: "i",
		podId: null,
		gpu: null,
		wakeUrl: null,
		secretCiphertext: null,
		idleMinutes: 15,
		enabled: true,
		lastWakeAt: null,
		lastError: null,
	};
	assert.equal(ownCloudRunnerKind({ ...conn, host: "runpod" }, null), "box_chrome");
	assert.equal(ownCloudRunnerKind({ ...conn, host: "hf_space" }, null), "box_chrome_light");
	assert.equal(ownCloudRunnerKind({ ...conn, host: "modal" }, null), "box_chrome_light");
	assert.equal(ownCloudRunnerKind({ ...conn, host: "modal", gpu: "L4" }, null), "box_chrome");
});

test("RunPod pod env is the editor box env plus stop-when-idle, with no RunPod key", () => {
	const env = ownCloudRunpodEnv({
		instanceId: "runpod-u1",
		controlToken: "tok",
		idleMinutes: 20,
		env: { WORKER_APP_BASE_URL: "https://www.actioneditor.com" },
	});
	assert.equal(env.WORKER_IMAGE_FAMILY, "browser-editor");
	assert.equal(env.WORKER_INSTANCE_ID, "runpod-u1");
	assert.equal(env.SALAD_CONTROL_TOKEN, "tok");
	assert.equal(env.FLEET_ENABLE_COMFY, "0");
	assert.equal(env.WORKER_IDLE_EXIT_MS, String(20 * 60_000));
	assert.match(env.WORKER_IDLE_EXIT_CMD, /\/api\/worker\/own-cloud-idle/);
	assert.ok(!Object.keys(env).some((k) => /RUNPOD/i.test(k)));
});

test("RunPod client sends the user's key and the v2 action body", async () => {
	const calls: { url: string; init: RequestInit }[] = [];
	const fake = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response(JSON.stringify({ id: "p1", status: "EXITED" }), { status: 200 });
	}) as unknown as typeof fetch;
	const c = new RunpodClient("rp_key_123", fake);
	const pod = await c.getPod("p1");
	assert.equal(runpodNeedsStart(pod.status), true);
	await c.action("p1", "start");
	assert.equal(calls[1]?.url, "https://api.runpod.io/v2/pods/p1/action");
	assert.equal(JSON.parse(String(calls[1]?.init.body)).action, "start");
	assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, "Bearer rp_key_123");
	assert.equal(runpodNeedsStart("RUNNING"), false);
});

test("a Space's address is kept only as an https origin on hf.space", () => {
	assert.equal(spaceAddress("https://me-worker.hf.space"), "https://me-worker.hf.space");
	assert.equal(spaceAddress("https://me-worker.hf.space/some/path?x=1"), "https://me-worker.hf.space");
	for (const bad of [
		"http://me-worker.hf.space",
		"https://hf.space",
		"https://.hf.space",
		"https://evil.example/me-worker.hf.space",
		"https://me-worker.hf.space.evil.example",
		"https://user:pw@me-worker.hf.space",
		"https://me-worker.hf.space:8443",
		"https://huggingface.co/spaces/me/worker",
		"",
		null,
		42,
	]) {
		assert.equal(spaceAddress(bad), null, String(bad));
	}
});

test("only a Space is called at its address; Modal's wake URL and RunPod are not boxes", () => {
	assert.equal(ownCloudControlBase({ host: "hf_space", wakeUrl: "https://me-worker.hf.space" }), "https://me-worker.hf.space");
	assert.equal(ownCloudControlBase({ host: "hf_space", wakeUrl: "https://huggingface.co/spaces/me/worker" }), null);
	assert.equal(ownCloudControlBase({ host: "hf_space", wakeUrl: null }), null);
	assert.equal(ownCloudControlBase({ host: "modal", wakeUrl: "https://me--wake.modal.run" }), null);
	assert.equal(ownCloudControlBase({ host: "runpod", wakeUrl: null }), null);
});

test("the link route keeps a Space's address on its connection, never in control_url", async () => {
	const { readFileSync } = await import("node:fs");
	const route = readFileSync(new URL("../app/api/worker/own-cloud-link/route.ts", import.meta.url), "utf8");
	assert.match(route, /host === "hf_space" \? spaceAddress\(body\.controlUrl\)/);
	assert.doesNotMatch(route, /control_url/);
	const entry = readFileSync(new URL("../workers/browser-editor-space/entry.sh", import.meta.url), "utf8");
	assert.match(entry, /controlUrl.*https:\/\/\$SPACE_HOST/);
});

test("translation asks the user's own Space before the fleet", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../lib/translate/on-fleet.ts", import.meta.url), "utf8");
	assert.match(src, /\[\.\.\.own, \.\.\.fleet\]/);
	for (const caller of ["../lib/mcp/tools/ai-models.ts", "../app/api/ai-content/translate/route.ts"]) {
		assert.match(readFileSync(new URL(caller, import.meta.url), "utf8"), /translateOnFleet\(\{ text, source, target, userId/);
	}
});

/** The two tables a call to someone's own Space reads. */
function ownSpaceDb(conn: Record<string, unknown>, box: Record<string, unknown> | null, updates: Array<Record<string, unknown>> = []) {
	const rows: Record<string, unknown[]> = {
		own_cloud_connections: [{ user_id: "u1", host: "hf_space", instance_id: "hfspace-u1", wake_url: "https://me-worker.hf.space", enabled: true, ...conn }],
		worker_instances: box ? [{ instance_id: "hfspace-u1", provider: "hf_space", dedicated_user_id: "u1", control_token: "machine-key", status: "ready", enabled: true, ...box }] : [],
	};
	return {
		from(table: string) {
			const chain = {
				select: () => chain,
				eq: () => chain,
				update: (row: Record<string, unknown>) => (updates.push({ table, ...row }), chain),
				maybeSingle: async () => ({ data: rows[table]?.[0] ?? null, error: null }),
				// biome-ignore lint/suspicious/noThenProperty: a Supabase builder is awaited.
				then: (resolve: (v: unknown) => unknown) => resolve({ data: rows[table] ?? [], error: null }),
			};
			return chain;
		},
	} as never;
}

/** Hugging Face as a private Space's owner sees it; `stage` is the Space's state. */
function hubFetch(calls: string[], stage = "SLEEPING"): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url = String(input);
		calls.push(url);
		const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		if (url.endsWith("/api/whoami-v2")) return json({ name: "me" });
		if (url.includes("/api/spaces?author=")) return json([{ id: "me/worker" }]);
		if (url.includes("/jwt?")) return json({ token: "short.pass" });
		if (url.endsWith("/runtime")) return json({ stage });
		return json({});
	}) as typeof fetch;
}

async function withFetch<T>(impl: typeof fetch, run: () => Promise<T>): Promise<T> {
	const real = globalThis.fetch;
	globalThis.fetch = impl;
	try {
		return await run();
	} finally {
		globalThis.fetch = real;
	}
}

test("a call to a private Space carries the machine's key and a pass, which is kept while it lasts", async () => {
	const calls: string[] = [];
	// It keeps checking in for the hours this looks at.
	const up = ownSpaceDb({}, { last_seen_at: new Date(NOW + 2 * 60 * 60_000).toISOString() });
	await withFetch(hubFetch(calls), async () => {
		const [target] = await ownCloudControlTargets(up, "u1", NOW, async () => "hf_tok");
		assert.deepEqual(target, { instanceId: "hfspace-u1", url: "https://me-worker.hf.space", token: "machine-key", pass: "short.pass" });
		assert.deepEqual(ownCloudHeaders(target), { Authorization: "Bearer machine-key", "Content-Type": "application/json", Cookie: "spaces-jwt=short.pass" });
		const asked = calls.length;
		await ownCloudControlTargets(up, "u1", NOW + 60_000, async () => "hf_tok");
		assert.equal(calls.length, asked, "the same pass a minute later");
		await ownCloudControlTargets(up, "u1", NOW + 11 * 60_000, async () => "hf_tok");
		assert.ok(calls.length > asked, "a new one before the old one runs out");
	});
	// No sign-in on the account: the call goes out as before, for a public Space.
	const [open] = await ownCloudControlTargets(up, "u1", NOW + 60 * 60_000, async () => null);
	assert.equal(open.pass, null);
	assert.deepEqual(ownCloudHeaders(open), { Authorization: "Bearer machine-key", "Content-Type": "application/json" });
});

test("no code of the site asks fetch for redirect \"error\": its runtime throws on it before calling (2026-12-26)", () => {
	assert.equal(OWN_CLOUD_REDIRECT, "manual");
	const root = join(import.meta.dirname, "..");
	const found: string[] = [];
	for (const dir of ["lib", "app", "src"]) {
		for (const file of readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })) {
			if (/\.tsx?$/.test(file) && /redirect:\s*["']error["']/.test(readFileSync(join(root, dir, file), "utf8"))) found.push(`${dir}/${file}`);
		}
	}
	assert.deepEqual(found, []);
});

test("Hugging Face's own refusal is told from the machine's", () => {
	assert.equal(spaceTurnedAway(new Response("<html>404</html>", { status: 404, headers: { "content-type": "text/html; charset=utf-8" } })), true);
	assert.equal(spaceTurnedAway(new Response("", { status: 404 })), true);
	assert.equal(spaceTurnedAway(Response.json({ error: "no such route" }, { status: 404 })), false);
	assert.equal(spaceTurnedAway(Response.json({ error: "unauthorized" }, { status: 401 })), false);
});

test("a machine found asleep is asked to start, and the person is told to try again", async () => {
	const asleep = { last_seen_at: new Date(NOW - 60 * 60_000).toISOString() };
	const visits: string[] = [];
	const updates: Array<Record<string, unknown>> = [];
	await withFetch(hubFetch(visits), async () => {
		assert.equal(await startOwnCloudControl(ownSpaceDb({}, asleep, updates), "u1", NOW, async () => "hf_tok"), OWN_MACHINE_STARTING);
	});
	assert.ok(visits.some((u) => u.endsWith("/api/spaces/me/worker/restart")));
	assert.equal(updates.filter((u) => u.table === "own_cloud_connections").length, 1);
	// Asked half a minute ago: not asked again, and the same answer.
	const again: string[] = [];
	await withFetch(hubFetch(again), async () => {
		const recent = { last_wake_at: new Date(NOW - 30_000).toISOString() };
		assert.equal(await startOwnCloudControl(ownSpaceDb(recent, asleep), "u1", NOW, async () => "hf_tok"), OWN_MACHINE_STARTING);
		assert.match(
			String(await startOwnCloudControl(ownSpaceDb({ ...recent, last_error: "Your Space is paused on Hugging Face." }, asleep), "u1", NOW, async () => "hf_tok")),
			/could not be started: Your Space is paused/,
		);
	});
	assert.deepEqual(again, []);
	// Up, switched off, or not a machine the app can call: nothing to start and nothing to say.
	assert.equal(await startOwnCloudControl(ownSpaceDb({}, { last_seen_at: new Date(NOW).toISOString() }), "u1", NOW), null);
	assert.equal(await startOwnCloudControl(ownSpaceDb({ enabled: false }, asleep), "u1", NOW), null);
	assert.equal(await startOwnCloudControl(ownSpaceDb({ host: "runpod", wake_url: null }, asleep), "u1", NOW), null);
});

test("an export too large for the tab goes to the person's own machine before any plan or render-box check", () => {
	const route = readFileSync(join(import.meta.dirname, "..", "app/api/editor/export/offload/route.ts"), "utf8");
	const own = route.indexOf("const ownMachine = await hasOwnCloud(");
	assert.ok(own > 0, "the route asks whether the person has their own machine");
	assert.ok(own < route.indexOf("featureGateForRequest(request"), "before the plan's cloud gate");
	assert.ok(own < route.indexOf("isContainerFallbackEnabled()"), "and before our render boxes' switch");
	assert.match(route, /if \(!ownMachine\) \{\n\t\tconst upgrade = await featureGateForRequest/);
	// The relay then holds the render for that machine and wakes it.
	const relay = readFileSync(join(import.meta.dirname, "..", "lib/mcp/relay.ts"), "utf8");
	assert.match(relay, /No connection = no change\.\n\t+\/\/ A HighLevel workflow's key job too[^\n]*\n\t\t\tconst held = await holdForOwnCloud\(/);
});

test("with no editor up, an edit, a render or a session start is held for the person's own machine, which is woken", () => {
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	// An edit or render with no tab open: the ready-editor pin first, then the own machine's hold.
	assert.match(
		relay,
		/readyBrowserEditor\(machines\.filter\(proven\), now\);\n\tif \(!editor\) \{[\s\S]{0,400}?const own = await holdForOwnCloud\(supabase, \{ userId: opts\.userId, tool: opts\.tool, args: opts\.args \?\? \{\} \}\)\.catch\(\(\) => null\);\n\t\tif \(!own \|\| typeof own\.args\.__instanceId !== "string"\) return null;[\s\S]{0,260}?return enqueueForWorker\(supabase, \{ \.\.\.opts, args: own\.args \}/,
	);
	// A session start no page could open: the own machine before the "no cloud editor" refusal.
	const start = relay.slice(relay.indexOf("async function sessionStartWithoutPage"), relay.indexOf("async function cloudEditorRefusesUser"));
	assert.ok(start.indexOf("holdForOwnCloud(") > 0 && start.indexOf("holdForOwnCloud(") < start.indexOf("isContainerFallbackEnabled()"));
	assert.match(start, /host: own\.args\.__instanceId,\n\t\t\targs: own\.args,/);
	assert.match(relay, /const start = named\?\.host \? named : pageless\?\.host \? \{ host: pageless\.host, args: pageless\.args \} : null;/);
	// A parked session that lives on the machine asks it to start.
	assert.match(relay, /if \(session\.surface === "worker"\) \{\n\t\tawait nudgeWorkerOnline\(opts, session\);[\s\S]{0,160}?await wakeOwnCloudOf\(supabase, opts\.userId\)\.catch\(\(\) => \{\}\);/);
	const own = readFileSync(join(process.cwd(), "lib/fleet/own-cloud.ts"), "utf8");
	assert.match(own, /export async function wakeOwnCloudOf[\s\S]{0,260}?if \(!picked \|\| \(picked\.machine && ownCloudMachineUp\(picked\.machine, now\)\)\) return false;/);
});

const SPACE = ownCloudInstanceId("hf_space", "u1");
const POD = ownCloudInstanceId("runpod", "u1");

/**
 * Sends jobs through the relay right after this person had one of every kind on `lastOn`, with a
 * stand-in for the database, and returns each row queued with the note its caller gets.
 */
async function sendAfterWorkOn(lastOn: string, connected: string[], jobs: [string, Record<string, unknown>][]) {
	const before = { fetch: globalThis.fetch, url: process.env.PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
	const seen = new Date().toISOString();
	const tables: Record<string, Record<string, unknown>[]> = {
		worker_user_assignments: ["chrome_interactive", "chrome_background", "llm_interactive"].map((job_class) => ({
			user_id: "u1",
			instance_id: lastOn,
			occupying: true,
			assigned_at: seen,
			last_served_at: seen,
			job_class,
		})),
		own_cloud_connections: connected.map((id) => ({ user_id: "u1", host: id === POD ? "runpod" : "hf_space", instance_id: id, enabled: true })),
		worker_instances: connected.map((id) => ({
			instance_id: id,
			provider: id === POD ? "runpod" : "hf_space",
			status: "ready",
			enabled: true,
			last_seen_at: seen,
			llm_tier: id === POD ? "9b" : "gemma270m",
			image_family: "browser-editor",
			dedicated_user_id: "u1",
		})),
	};
	const out: { args: Record<string, unknown>; instanceId: unknown; note: string }[] = [];
	const reply = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
	process.env.PUBLIC_SUPABASE_URL = "http://db.test";
	process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const table = url.pathname.split("/").pop() ?? "";
		if (table === "mcp_jobs" && init?.method === "POST") {
			const row = JSON.parse(String(init.body)) as { args: Record<string, unknown>; instance_id: unknown };
			out.push({ args: row.args, instanceId: row.instance_id, note: "" });
			return reply({ id: `job-${out.length}` });
		}
		const only = url.searchParams.get("instance_id")?.replace(/^eq\./, "");
		return reply((tables[table] ?? []).filter((row) => !only || only.startsWith("in.") || row.instance_id === only));
	}) as typeof fetch;
	try {
		const { dispatchBrowserJob } = await import("../lib/mcp/relay");
		for (const [tool, args] of jobs) {
			const handle = (await dispatchBrowserJob({ userId: "u1", tool, args, claimTimeoutMs: 0 })) as { note?: string };
			out[out.length - 1].note = handle.note ?? "";
		}
		// The offers to machines go out after the reply.
		await new Promise((done) => setTimeout(done, 30));
	} finally {
		globalThis.fetch = before.fetch;
		if (before.url === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = before.url;
		if (before.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
		else process.env.SUPABASE_SERVICE_ROLE_KEY = before.key;
	}
	return out;
}

const TRANSCRIPT: [string, Record<string, unknown>] = ["source_transcribe", { provider: "HighLevel", fileId: "f1", __workerOnly: true }];

test("a job sent right after another on the person's own cloud machine is held for that machine, and the caller is told so", async () => {
	const [job] = await sendAfterWorkOn(SPACE, [POD, SPACE], [TRANSCRIPT]);
	assert.equal(job.instanceId, SPACE, "the machine their last job ran on, not the first of their machines");
	assert.equal(job.args.__instanceId, SPACE);
	assert.equal(typeof job.args[OWN_CLOUD_WAIT_ARG], "number", "given back when the machine goes away");
	assert.match(job.note, /^Not started yet: waiting for your own cloud machine/);
	// A machine they disconnected meanwhile keeps nothing.
	const [gone] = await sendAfterWorkOn(SPACE, [], [TRANSCRIPT]);
	assert.equal(gone.instanceId, null);
	assert.equal(gone.args.__instanceId, undefined);
});

test("a job sent to the person's own cloud machine goes there, whatever box their last job ran on", async () => {
	for (const lastOn of ["clore-1", SPACE]) {
		const [ask, copy] = await sendAfterWorkOn(lastOn, [SPACE], [
			["media_understand", { __ownMachineIndex: true }],
			["generate_social_meta", { queueItemId: "q1", __ownMachineLanguage: true }],
		]);
		assert.equal(ask.args.__editorVision, SPACE, `after one on ${lastOn}: the stamp its page takes a picture job by`);
		for (const job of [ask, copy]) {
			assert.equal(job.instanceId, SPACE, `after one on ${lastOn}`);
			assert.equal(typeof job.args[OWN_CLOUD_WAIT_ARG], "number");
			assert.match(job.note, /^Not started yet: waiting for your own cloud machine/);
		}
	}
	// Any other job still follows the box their last one ran on.
	const [other] = await sendAfterWorkOn("clore-1", [SPACE], [TRANSCRIPT]);
	assert.equal(other.instanceId, "clore-1");
	assert.equal(other.args[OWN_CLOUD_WAIT_ARG], undefined);
	assert.match(other.note, /^Queued on the cloud render worker/);
});
