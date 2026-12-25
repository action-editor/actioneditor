import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownersHeldToDedicated } from "../lib/fleet/dedicated";
import {
	holdArgs,
	isOwnCloudProvider,
	OWN_CLOUD_UNCLAIMED_MS,
	OWN_CLOUD_WAIT_ARG,
	OWN_CLOUD_WAIT_MS,
	ownCloudControlBase,
	ownCloudHoldExpired,
	ownCloudHoldUnclaimed,
	ownCloudInstanceId,
	ownCloudMachineUp,
	releaseHold,
	shouldHoldForOwnCloud,
	spaceAddress,
} from "../lib/fleet/own-cloud-hosts";
import { ownCloudRunnerKind, ownCloudRunpodEnv } from "../lib/fleet/own-cloud";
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
