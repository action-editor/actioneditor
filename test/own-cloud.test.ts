import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ReactModule, { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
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
import { holdForOwnCloud, OWN_MACHINE_STARTING, ownCloudControlTargets, ownCloudRunnerKind, ownCloudRunpodEnv, sealOwnCloudSecret, startOwnCloudControl } from "../lib/fleet/own-cloud";
import { RunpodClient, runpodNeedsStart } from "../lib/fleet/providers/runpod";
import type { MachineView } from "../lib/fleet/types";
import { LOCALES } from "../lib/i18n/locales";
import { publicSite, setPublicSite } from "../lib/site/public-site";
import { ACCOUNT_EDITOR_HOST, setEditorHost } from "../packages/editor-host";
import { mount } from "./helpers/dom";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";
import { callRoute } from "./helpers/route-call";

// tsx compiles packages/actioneditor-editor with the classic JSX transform, which calls the global React.
(globalThis as Record<string, unknown>).React = ReactModule;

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
		env: { WORKER_APP_BASE_URL: "https://www.actioneditor.com", WORKER_TOKEN_SECRET: "worker-secret-for-tests" },
	});
	assert.equal(env.WORKER_IMAGE_FAMILY, "browser-editor");
	assert.equal(env.WORKER_INSTANCE_ID, "runpod-u1");
	assert.equal(env.SALAD_CONTROL_TOKEN, "tok");
	assert.equal(env.FLEET_ENABLE_COMFY, "0");
	assert.equal(env.WORKER_IDLE_EXIT_MS, String(20 * 60_000));
	assert.match(env.WORKER_IDLE_EXIT_CMD, /\/api\/worker\/own-cloud-idle/);
	assert.ok(!Object.keys(env).some((k) => /RUNPOD/i.test(k)));
});

/** A site with its address but no WORKER_TOKEN_SECRET, with its database in memory. `asked`: what RunPod, answered here, was asked. */
function siteWithoutSecret(t: TestContext) {
	const env = { PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-role", GHL_SHARED_SECRET: "example-secret", PUBLIC_APP_URL: "https://video.example.com", WORKER_APP_BASE_URL: undefined, WORKER_TOKEN_SECRET: undefined };
	const before = Object.keys(env).map((name) => [name, process.env[name]] as const);
	const set = ([name, value]: readonly [string, string | undefined]) => {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	};
	const realFetch = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = realFetch;
		before.forEach(set);
	});
	Object.entries(env).forEach(set);
	const db = fakeTables({});
	const asked: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const { host, pathname } = new URL(request.url);
		if (host === "sb.test") return fakeRest(db, request);
		asked.push(`${request.method} ${host}${pathname}`);
		return Response.json({ id: "new-pod", status: "PROVISIONING" });
	}) as typeof fetch;
	return { tables: db.tables, asked };
}

test("while no machine could work for this site, a person's RunPod machine is not deleted for one that cannot be made, and they read why", async (t) => {
	const { tables, asked } = siteWithoutSecret(t);
	const machineNow = () => [tables.own_cloud_connections[0].pod_id, tables.own_cloud_connections[0].gpu];
	Object.assign(tables, {
		own_cloud_connections: [{ user_id: "u1", host: "runpod", instance_id: "runpod-u1", pod_id: "old-pod", gpu: "NVIDIA L4", secret_ciphertext: sealOwnCloudSecret("u1", "runpod", "rp_a_key_of_twenty_characters"), idle_minutes: 15, enabled: true }],
		worker_instances: [{ instance_id: "runpod-u1", provider: "runpod", dedicated_user_id: "u1", control_token: "t", status: "ready", enabled: true }],
	});
	const { PUT } = await import("../app/api/user/own-cloud/route");
	const change = () => callRoute(PUT, "/api/user/own-cloud", { userId: "u1", method: "PUT", body: { host: "runpod", gpu: "NVIDIA GeForce RTX 4090" } });
	const { json } = await change();
	assert.deepEqual([json.error, asked, machineNow()], ["No machine can work for this site until its owner sets WORKER_TOKEN_SECRET (a long random string).", [], ["old-pod", "NVIDIA L4"]]);
	process.env.WORKER_TOKEN_SECRET = "example-worker-secret";
	assert.equal((await change()).status, 200);
	assert.deepEqual([asked, machineNow()], [["POST api.runpod.io/v2/pods/old-pod/action", "POST api.runpod.io/v2/pods"], ["new-pod", "NVIDIA GeForce RTX 4090"]]);
});

test("a person's Space that starts again links on a site without WORKER_TOKEN_SECRET too: its key is good, and no new one would help", async (t) => {
	const { hashKey } = await import("../lib/mcp/api-key");
	Object.assign(siteWithoutSecret(t).tables, {
		api_keys: [{ id: "k1", user_id: "u1", key_hash: hashKey("ec_example"), revoked_at: null }],
		own_cloud_connections: [{ user_id: "u1", host: "hf_space", instance_id: "hfspace-u1", enabled: true }],
		worker_instances: [{ instance_id: "hfspace-u1", provider: "hf_space", dedicated_user_id: "u1", control_token: "machine-key", status: "ready", enabled: true }],
	});
	const { POST } = await import("../app/api/worker/own-cloud-link/route");
	const link = (key: string) => callRoute(POST, "/api/worker/own-cloud-link", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: { host: "hf_space" } });
	assert.deepEqual(await link("ec_example"), { status: 200, json: { instanceId: "hfspace-u1", controlToken: "machine-key", appBaseUrl: "https://video.example.com" } });
	assert.equal((await link("ec_another")).status, 401);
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
	assert.match(relay, /No connection = no change\.\n\t+\/\/ Never a HighLevel workflow's job[^\n]*\n\t\t\tconst held = await holdForOwnCloud\(/);
});

test("with no editor up, an edit, a render or a session start is held for the person's own machine, which is woken", () => {
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	// An edit or render with no tab open: the ready-editor pin first, then the own machine's hold (first with no plan for ours).
	assert.match(
		relay,
		/const holdForOwn = \(on\?: string\) => holdForOwnCloud\(supabase, \{ userId: opts\.userId, tool: opts\.tool, args: opts\.args \?\? \{\}, on \}\)\.catch\(\(\) => null\);[\s\S]{0,1100}?\n\tif \(!editor\) \{\n\t\tconst own = ownFirst \?\? \(await holdForOwn\(\)\);\n\t\tif \(!own \|\| typeof own\.args\.__instanceId !== "string"\) return null;[\s\S]{0,260}?return enqueueForWorker\(supabase, \{ \.\.\.opts, args: own\.args \}/,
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

test("a voice sample that no tab makes is held for the person's own light Space, but not one of a cloned voice", async () => {
	const [sample] = await sendAfterWorkOn(SPACE, [SPACE], [["ai_preview_voice", { text: "Hello", voiceId: "af_heart", __workerOnly: true }]]);
	assert.deepEqual([sample.args.__instanceId, typeof sample.args[OWN_CLOUD_WAIT_ARG]], [SPACE, "number"]);

	const { client } = fakeTables({
		own_cloud_connections: [{ user_id: "u1", host: "hf_space", instance_id: SPACE, enabled: true }],
		worker_instances: [{ instance_id: SPACE, provider: "hf_space", dedicated_user_id: "u1", status: "ready", enabled: true, last_seen_at: new Date().toISOString(), llm_tier: "gemma270m", image_family: "browser-editor" }],
	});
	const held = async (voiceId: string) => (await holdForOwnCloud(client, { userId: "u1", tool: "ai_preview_voice", args: { text: "Hello", voiceId } }))?.args.__instanceId ?? null;
	assert.deepEqual([await held("af_heart"), await held("clone:0b9b1a2e-0000-4000-8000-000000000000")], [SPACE, null]);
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

/** The steps for a machine made by hand, as a person on this site reads them. */
const handSteps = (locale: string, element: ReactElement) =>
	createElement(IntlProvider, { locale, timeZone: "UTC", messages: { ownCloud: JSON.parse(readFileSync(new URL(`../lib/i18n/messages/${locale}/ownCloud.json`, import.meta.url), "utf8")) }, onError: (e: Error) => { throw e; } } as never, element);
const onSite = (origin: string | null) => setPublicSite({ ...publicSite(), origin });

test("a Space or Modal app made by hand on another site is told that site's address, before its key", async () => {
	const { OwnCloudPanel } = await import("../packages/actioneditor-editor/editor/settings/OwnCloudPanel");
	const steps = (origin: string, locale = "en") => {
		onSite(origin);
		return renderToStaticMarkup(handSteps(locale, createElement(OwnCloudPanel))).replaceAll("&#x27;", "'");
	};
	try {
		for (const locale of LOCALES) {
			const html = steps("https://video.example.com", locale);
			const [address, key, modal] = ["AE_APP_URL</p>", "https://video.example.com</code>", "AE_APP_URL=https://video.example.com</code>"].map((words) => html.indexOf(words));
			assert.ok(address > 0 && key > address, locale);
			assert.ok(html.lastIndexOf("AE_API_KEY") > key && modal > html.lastIndexOf("AE_API_KEY"), locale);
			assert.equal(html.match(/www\.actioneditor\.com/g)?.length, 2, `${locale}: where the key goes without it, for each of the two`);
		}
		assert.match(steps("https://video.example.com"), /If Hugging Face asks for AE_API_KEY while you duplicate the Space, leave it empty for now\..*Then add a secret named AE_API_KEY with an API key of this site/s);
		// A site on this computer too: the machine cannot reach it, but it does not send the key to somebody else's either.
		assert.match(steps("http://localhost:3000"), /<code[^>]*>http:\/\/localhost:3000<\/code>/);
		// On the project's own site the image knows its address, and the steps are as they were.
		const home = steps("https://www.actioneditor.com");
		assert.doesNotMatch(home, /AE_APP_URL|<code/);
		assert.match(home, /When Hugging Face asks, add a secret named AE_API_KEY with an Action Editor API key \(Settings → Connect AI apps\)\./);
	} finally {
		onSite(null);
	}
});

test("a guest's own Space is told whose editor to open, on every site but the project's", async (t) => {
	installMemoryIndexedDb();
	const { OwnSpacePanel } = await import("../packages/actioneditor-editor/editor/settings/OwnSpacePanel");
	setEditorHost({ ...ACCOUNT_EDITOR_HOST, compute: { cloud: false } });
	t.after(() => {
		setEditorHost(ACCOUNT_EDITOR_HOST);
		onSite(null);
	});
	const three = ["Variable: AE_NODE_MODE", "Secret: AE_NODE_KEY", "Variable: AE_TRUSTED_KEYS"];
	for (const [origin, words, more] of [
		["https://video.example.com", "add these four", ["Variable: AE_APP_URL"]],
		["https://www.actioneditor.com", "add these three", []],
		// A Space cannot open a site on this computer, and keeps the editor its image names.
		["http://localhost:3000", "add these three", []],
	] as const)
		await t.test(origin, async (t) => {
			onSite(origin);
			const page = await mount(t, handSteps("en", createElement(OwnSpacePanel)));
			assert.ok(page.root.textContent?.includes(words));
			await page.press(page.button("Make the keys"));
			// The last field, for another computer, is folded away below them.
			const lines = [...page.root.querySelectorAll("code")].map((code) => [code.closest("div")?.previousElementSibling?.textContent, code.textContent]);
			assert.deepEqual(lines.slice(0, 3 + more.length).map(([label]) => label), [...three, ...more]);
			if (more.length) assert.equal(lines[3][1], origin);
		});
});

test("the Space's own page says where it sends the key, and what to do for a site with another address", async () => {
	const asked: string[] = [];
	const site = createServer((req, res) => {
		asked.push(`${req.url} ${req.headers.authorization}`);
		res.writeHead(401).end();
	}).listen(0, "127.0.0.1");
	const free = createServer().listen(0, "127.0.0.1");
	await Promise.all([site, free].map((s) => new Promise((up) => (s.listening ? up(null) : s.once("listening", up)))));
	const [address, port] = [`http://127.0.0.1:${(site.address() as AddressInfo).port}`, (free.address() as AddressInfo).port];
	await new Promise((closed) => free.close(closed));
	/** What the Space's address shows, started with these settings. */
	const page = async (env: Record<string, string>) => {
		const space = spawn("sh", [join(import.meta.dirname, "../workers/browser-editor-space/entry.sh")], { env: { PATH: process.env.PATH, PORT: String(port), AE_APP_URL: address, ...env } as never, stdio: "ignore" });
		try {
			for (let tries = 0; tries < 400; tries++) {
				const answer = await fetch(`http://127.0.0.1:${port}/`).catch(() => null);
				if (answer) return await answer.text();
				await new Promise((later) => setTimeout(later, 50));
			}
			return assert.fail("the page did not come up");
		} finally {
			const gone = new Promise((exit) => space.once("exit", exit));
			space.kill();
			await gone;
		}
	};
	try {
		const setup = await page({});
		assert.ok(setup.includes(`Your copy sends the key to <code>${address}</code>. If your Action Editor site has another address, first open Settings in your copy and add a variable named <code>AE_APP_URL</code>`));
		assert.ok(setup.indexOf("AE_APP_URL") < setup.indexOf("AE_API_KEY"), "the address before the key");
		assert.deepEqual(asked, []);
		assert.equal(await page({ AE_API_KEY: "ec_example" }), `${address} did not accept this machine. If your Action Editor site has another address, set it as the variable AE_APP_URL. Then make a new API key on your site, set it as the secret AE_API_KEY, and restart.\n`);
		assert.deepEqual(asked, ["/api/worker/own-cloud-link Bearer ec_example"]);
	} finally {
		site.close();
	}
});

test("the steps outside the site name the address too, before the key", () => {
	const read = (path: string) => readFileSync(new URL(`../workers/${path}`, import.meta.url), "utf8");
	assert.match(read("browser-editor-modal/app.py"), /modal secret create action-editor AE_APP_URL=<[^>]+> AE_API_KEY=<[^>]+> WAKE_SECRET=</);
	assert.match(read("browser-editor-space/hf-space/README.md"), /If your Action Editor site is not www\.actioneditor\.com, leave `AE_API_KEY` empty while you duplicate\. First add a variable, then the secret:\n\n- `AE_APP_URL`/);
});
