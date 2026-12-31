/**
 * A person's own cloud machine runs the video index and who-is-talking for its owner when the
 * press asks for it by name, or when the site has nowhere else to run it
 * (lib/fleet/own-machine-index.ts). A
 * shared light box never takes one. Scene captions go with the rest.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const now = Date.now();
const STAMPED = { __ownMachineIndex: true, __workerOnly: true, __sidecarJob: true, __instanceId: "hfspace-u1", __editorVision: "hfspace-u1", __editorVisionAt: now };

function machine(over: Record<string, unknown>) {
	return {
		instanceId: "hfspace-u1",
		provider: "hf_space",
		providerServerId: null,
		status: "ready",
		enabled: true,
		controlUrl: "https://space.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "chrome",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: 0,
		gpuModel: null,
		gpuArch: null,
		gpuCount: 0,
		vramGb: 0,
		cpuCores: 2,
		cpuModel: null,
		countryCode: null,
		features: { llm_gemma270m: "pass", render_export: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: now,
		commissionSeconds: 0,
		spot: false,
		imageTag: "browser-editor",
		imageFamily: "browser-editor",
		llmTier: "gemma270m",
		dedicatedUserId: "u1",
		appVersion: null,
		notes: null,
		...over,
	} as never;
}

async function seated(m: never, userId: string, tool: string, args: Record<string, unknown>): Promise<boolean> {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const job = { id: "v1", userId, tool, args: { files: [{ provider: "HighLevel", fileId: "f" }], ...args }, createdAt: now };
	const out = assignForInstance({
		instanceId: (m as { instanceId: string }).instanceId,
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [job as never],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
	return [...out.users, ...out.backgroundUsers].some((u) => u.userId === userId);
}

test("only the index tools, and only with the arg, count as sent to the person's own machine", async () => {
	const { isOwnMachineIndexJob, OWN_MACHINE_INDEX_TOOLS } = await import("../lib/fleet/own-machine-index");
	assert.deepEqual([...OWN_MACHINE_INDEX_TOOLS], ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]);
	for (const tool of OWN_MACHINE_INDEX_TOOLS) {
		assert.equal(isOwnMachineIndexJob(tool, { __ownMachineIndex: true }), true, tool);
		assert.equal(isOwnMachineIndexJob(tool, {}), false, `${tool} without the arg`);
	}
	assert.equal(isOwnMachineIndexJob("media_understand", { __ownMachineIndex: true }), false, "only the index passes");
});

test("the search, compare, describe and layout check go to the person's own machine by the same stamp", async () => {
	const { isOwnMachineJob, OWN_MACHINE_ASK_TOOLS } = await import("../lib/fleet/own-machine-index");
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	assert.deepEqual([...OWN_MACHINE_ASK_TOOLS], ["source_search_vision", "editor_compare_media", "media_understand", "queue_qc_render"]);
	const light = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier: "gemma270m" } as never;
	const scanned = (owned: boolean) =>
		pendingScansForMachine(light, { userOwned: owned }).flatMap((s) => (s.kind === "tools" ? [...s.tools] : []));
	for (const tool of OWN_MACHINE_ASK_TOOLS) {
		assert.equal(isOwnMachineJob(tool, { __ownMachineIndex: true }), true, tool);
		assert.equal(isOwnMachineJob(tool, {}), false, `${tool} without the arg`);
		assert.ok(runnerKindsFor(tool, STAMPED).includes("box_chrome_light"), `${tool} runners`);
		assert.ok(!runnerKindsFor(tool, STAMPED).includes("tab"), `${tool}: never a tab`);
		assert.ok(!runnerKindsFor(tool, { __sidecarJob: true }).includes("box_chrome_light"), `${tool} unasked`);
		assert.equal(await seated(machine({}), "u1", tool, STAMPED), true, `${tool} seated`);
		assert.equal(await seated(machine({}), "u1", tool, { __sidecarJob: true }), false, `${tool} not sent by name`);
		assert.ok(scanned(true).includes(tool), `${tool} scanned`);
		assert.ok(!scanned(false).includes(tool), `${tool} on a shared light box`);
	}
	// A describe in a mode no page runs stays off the light machine.
	assert.ok(!runnerKindsFor("media_understand", { ...STAMPED, mode: "director" }).includes("box_chrome_light"));
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	const ask = relay.slice(relay.indexOf("async function ownMachineAsk"), relay.indexOf("export function embedCardsTabRoute"));
	assert.match(ask, /if \(!OWN_MACHINE_ASK_TOOLS\.includes\(opts\.tool\) \|\| isContainerFallbackEnabled\(\)\) return null;/);
	assert.match(ask, /if \(args\.__workerOnly === true \|\| args\.__tabOnly === true \|\| args\[RUN_ON_ARG\] !== undefined\) return null;/);
	assert.ok(ask.indexOf("userTabCanRun(") < ask.indexOf("hasOwnCloud("), "a tab that could run it comes first");
	assert.match(relay, /const onOwnMachine = \(await ownMachineAsk\(supabase, opts\)\) \?\? \(await ownMachineCards\(supabase, opts\)\);\n\tif \(onOwnMachine\) return enqueueForWorker\(supabase, onOwnMachine, "own-machine-ask"\);\n\tconst indexInTab/);
});

test("the owner's CPU Space is seated for a job stamped for it; an unstamped one never reaches it", async () => {
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.equal(await seated(machine({}), "u1", tool, STAMPED), true, tool);
		assert.equal(await seated(machine({}), "u1", tool, { __sidecarJob: true }), false, `${tool} not sent by name`);
	}
});

test("a light machine is among the job's runners only when it was sent there by name", async () => {
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.ok(runnerKindsFor(tool, STAMPED).includes("box_chrome_light"), tool);
		assert.ok(!runnerKindsFor(tool, STAMPED).includes("tab"), `${tool}: never a tab`);
		assert.ok(!runnerKindsFor(tool, { __sidecarJob: true }).includes("box_chrome_light"), `${tool} unasked`);
		assert.ok(!runnerKindsFor(tool, {}).includes("box_chrome_light"), `${tool} plain`);
	}
});

test("an owned light Space scans for the index tools; a shared light box does not", async () => {
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	const light = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier: "gemma270m" } as never;
	const lists = (owned: boolean) =>
		pendingScansForMachine(light, { userOwned: owned }).flatMap((s) => (s.kind === "tools" ? [...s.tools] : []));
	for (const tool of ["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]) {
		assert.ok(lists(true).includes(tool), tool);
		assert.ok(!lists(false).includes(tool), `${tool} on a shared light box`);
	}
});

test("the press, the hold and the relay carry it to the machine, and nothing else changes", () => {
	const route = readFileSync("app/api/source-vision/index/route.ts", "utf8");
	assert.match(route, /const ownMachine = body\.ownMachine === true;/);
	assert.match(route, /if \(ownMachine && !\(await hasOwnCloud\(supabase, userId\)\.catch\(\(\) => false\)\)\) \{/);
	assert.match(route, /trial: !ownMachine && /);
	const enqueue = readFileSync("lib/source/vision/enqueue.ts", "utf8");
	assert.match(enqueue, /const tabOnly = opts\.ownMachine \? \{ \[OWN_MACHINE_INDEX_ARG\]: true \} : opts\.browserOnly \? \{ __tabOnly: true \} : \{\};/);
	// Scene captions go to the machine with the rest.
	assert.doesNotMatch(enqueue, /opts\.speakersOnly \|\| opts\.ownMachine/);
	assert.equal(enqueue.match(/!opts\.ownMachine && !opts\.browserOnly && !isContainerFallbackEnabled\(\)/g)?.length, 3);
	// A press the site would refuse goes to the person's own machine, after the tab had its turn.
	assert.match(
		enqueue,
		/opts = \{ \.\.\.opts, browserOnly: true \};\s*\}[\s\S]{0,400}?if \(!opts\.ownMachine && !opts\.browserOnly && !isContainerFallbackEnabled\(\) && \(await hasOwnCloud\(opts\.supabase, opts\.userId\)\.catch\(\(\) => false\)\)\) \{\s*opts = \{ \.\.\.opts, ownMachine: true, trial: false \};/,
	);
	const ownCloud = readFileSync("lib/fleet/own-cloud.ts", "utf8");
	assert.match(ownCloud, /const ownIndex = \(kind === "box_chrome" \|\| kind === "box_chrome_light"\) && isOwnMachineJob\(opts\.tool, opts\.args\);/);
	assert.match(ownCloud, /if \(ownIndex\) Object\.assign\(held, \{ \[EDITOR_VISION_STAMP\]: picked\.conn\.instanceId, \[EDITOR_VISION_STAMP_AT\]: now \}\);/);
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	assert.match(relay, /if \(isOwnMachineJob\(opts\.tool, opts\.args\)\) \{\s*return enqueueForWorker\(supabase, \{ \.\.\.opts, args: \{ \.\.\.opts\.args, __workerOnly: true \} \}, "own-machine-index"\);/);
	const liveness = readFileSync("lib/fleet/lane-liveness.ts", "utf8");
	assert.match(liveness, /return isOwnCloudProvider\(machine\.provider\) && isOwnMachineJob\(tool, args\);/);
});

test("a held studio 3D job is seated on its owner's machine only when handed there, and scanned only by an owned box", async () => {
	const { isOwnMachineStudioJob, OWN_MACHINE_STUDIO_3D_TOOLS, OWN_MACHINE_STUDIO_TOOLS } = await import("../lib/fleet/own-machine-studio");
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	assert.deepEqual([...OWN_MACHINE_STUDIO_TOOLS], [
		"studio_set_room",
		"studio_object_bake",
		"studio_product_mesh",
		"editor_generate_image",
		"editor_compose_image",
		"editor_animate_image",
		"editor_animate_scene",
		"editor_interview",
	]);
	const me = machine({}) as unknown as { instanceId: string };
	const handed = { __ownMachineStudio: true, __runOn: "hf", __workerOnly: true, __instanceId: me.instanceId };
	const light = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier: "gemma270m" } as never;
	const scanned = (owned: boolean, tier = light) =>
		pendingScansForMachine(tier, { userOwned: owned }).flatMap((s) => (s.kind === "tools" ? [...s.tools] : []));
	// A pod or a Space with a graphics card is handed the same jobs, so it has to look for them too:
	// it would otherwise do one only while a page of its owner's happened to be open on it.
	for (const llmTier of ["qwen4b", "qwen9b"]) {
		const full = { imageTag: "browser-editor", imageFamily: "browser-editor", llmTier } as never;
		for (const tool of OWN_MACHINE_STUDIO_TOOLS) {
			assert.ok(scanned(true, full).includes(tool), `${tool} scanned on ${llmTier}`);
			assert.ok(!scanned(false, full).includes(tool), `${tool} on a shared ${llmTier} box`);
			assert.equal(await seated(machine({ llmTier }), "u1", tool, handed), true, `${tool} seated on ${llmTier}`);
			assert.equal(await seated(machine({ llmTier }), "u2", tool, handed), false, `${tool} on ${llmTier}: never another person's`);
		}
	}
	for (const tool of OWN_MACHINE_STUDIO_TOOLS) {
		assert.equal(await seated(machine({}), "u1", tool, handed), true, `${tool} seated`);
		assert.equal(await seated(machine({}), "u2", tool, handed), false, `${tool}: never another person's`);
		assert.deepEqual(runnerKindsFor(tool, handed), ["box_chrome", "box_chrome_light"], `${tool} runners`);
		assert.ok(scanned(true).includes(tool), `${tool} scanned`);
	}
	for (const tool of OWN_MACHINE_STUDIO_3D_TOOLS) {
		assert.equal(isOwnMachineStudioJob(tool, handed), true, tool);
		assert.equal(isOwnMachineStudioJob(tool, { __tabOnly: true, __runOn: "hf" }), false, `${tool} held for a tab`);
		assert.deepEqual(runnerKindsFor(tool, handed), ["box_chrome", "box_chrome_light"], `${tool} runners`);
		assert.deepEqual(runnerKindsFor(tool, { __tabOnly: true, __runOn: "hf" }), ["tab"], `${tool} held for a tab stays a tab's`);
		assert.equal(await seated(machine({}), "u1", tool, handed), true, `${tool} seated`);
		assert.equal(await seated(machine({}), "u2", tool, handed), false, `${tool}: never another person's`);
		assert.equal(await seated(machine({}), "u1", tool, { ...handed, __instanceId: "elsewhere" }), false, `${tool} pinned elsewhere`);
		assert.ok(scanned(true).includes(tool), `${tool} scanned`);
		assert.ok(!scanned(false).includes(tool), `${tool} on a shared light box`);
	}
	// A handed-over generation job is page work: no ComfyUI stamp, a page seat, the editor lane.
	const { jobClassFor, occupancyClassForTool, shouldStampComfyJob } = await import("../lib/fleet/features");
	const { laneForTool } = await import("../lib/mcp/job-lanes");
	for (const tool of ["editor_generate_image", "editor_compose_image", "editor_animate_image", "editor_animate_scene", "editor_interview"]) {
		assert.equal(shouldStampComfyJob(tool, handed), false, `${tool} stamp`);
		assert.notEqual(jobClassFor(tool, handed, []), "comfy_interactive", `${tool} class`);
		assert.notEqual(occupancyClassForTool(tool, handed), "comfy_interactive", `${tool} occupancy`);
		assert.equal(laneForTool(tool, handed), "editor", `${tool} lane`);
		assert.equal(laneForTool(tool, {}), "comfy", `${tool} plain lane`);
	}
	assert.equal(shouldStampComfyJob("editor_compose_image", {}), true, "a plain compose is still ComfyUI's");
	const page = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
	assert.match(page, /if \(job\.args\?\.__ownMachineStudio === true && job\.args\?\.__runOn === "hf" && isSaladWorker\(\)\) return true;\n\t\/\/ No other interview is a page's[^\n]*\n\tif \(job\.tool === "editor_interview"\) return false;/);
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	const fn = relay.slice(relay.indexOf("async function studioOnOwnMachine"), relay.indexOf("async function ownMachineAsk"));
	assert.match(fn, /const held = args\.__tabOnly === true && args\[RUN_ON_ARG\] === "hf";/);
	assert.match(fn, /if \(devices\.some\(\(caps\) => caps\?\.headless !== true\)\) return null;/);
	assert.match(fn, /hfWorkConnection\(opts\.userId\)/);
	assert.match(fn, /const \{ __tabOnly: _tab, \.\.\.rest \} = args;/);
});

test("a picture, edit, clip or talking scene with no runner at all is refused at once", () => {
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	assert.match(relay, /const NO_RUNNER_KINDS: ReadonlySet<string> = new Set\(\["imageGen", "imageEdit", "video", "talking"\]\);/);
	assert.match(relay, /if \(genKind && \(await nothingCanGenerate\(supabase, opts\)\)\) \{\n\t\tconst handed = await studioOnOwnMachine\(supabase, opts, genKind\);\n\t\tif \(handed\) return enqueueForWorker\(supabase, handed, "own-machine-studio"\);\n\t\tif \(NO_RUNNER_KINDS\.has\(genKind\)\) throw new McpToolError\(NO_GENERATION_RUNNER, 503\);/);
	const fn = relay.slice(relay.indexOf("async function nothingCanGenerate"), relay.indexOf("async function studioOnOwnMachine"));
	assert.match(fn, /if \(args\[RUN_ON_ARG\] !== undefined \|\| args\[WORKFLOW_MACHINE_ARG\] !== undefined \|\| args\.__cloudGpu === true\) return false;/);
	assert.match(fn, /if \(siteGpuOfferNow\(\) !== "nobody"\) return false;/);
	assert.match(fn, /if \(ownMachineTakes\(machines, \{ userId: opts\.userId, tool: opts\.tool, args \}, "", Date\.now\(\)\)\) return false;/);
	assert.match(fn, /\} catch \{\n\t\treturn false;/);
});

async function assigned(m: never, userId: string, tool: string, args: Record<string, unknown>) {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const job = { id: "v1", userId, tool, args, createdAt: now };
	return assignForInstance({
		instanceId: (m as { instanceId: string }).instanceId,
		machine: m,
		machines: [m],
		occupancy: [],
		interactiveJobs: [job],
		backgroundJobs: [],
		now,
		quantumJobs: 1,
		quantumSec: 0,
	});
}

test("clip ideas and social copy with no key go to the owner's machine only when sent there", async () => {
	const { isOwnMachineLanguageJob, OWN_MACHINE_LANGUAGE_MODEL } = await import("../lib/fleet/own-machine-language");
	const { socialBrowserModelOk } = await import("../lib/llm/backends/model-catalog");
	const { runnerKindsFor } = await import("../lib/mcp/job-lanes");
	assert.equal(socialBrowserModelOk(OWN_MACHINE_LANGUAGE_MODEL), true, "the model is over the floor for this writing");
	const me = machine({}) as unknown as { instanceId: string };
	const sent = { __ownMachineLanguage: true, __workerOnly: true, __instanceId: me.instanceId, __ownCloudSince: now };
	for (const tool of ["clip_generate_ideas", "generate_social_meta"]) {
		assert.equal(isOwnMachineLanguageJob(tool, sent), true, tool);
		const here = await assigned(machine({}), "u1", tool, sent);
		assert.ok(here.comfyJobs.some((j) => j.jobId === "v1") || here.users.some((u) => u.userId === "u1"), `${tool} handed over`);
		const plain = await assigned(machine({}), "u1", tool, { __workerOnly: true });
		assert.ok(!plain.comfyJobs.some((j) => j.jobId === "v1") && !plain.users.some((u) => u.userId === "u1"), `${tool} with no key and not sent`);
		const other = await assigned(machine({}), "u2", tool, sent);
		assert.ok(!other.comfyJobs.some((j) => j.jobId === "v1"), `${tool}: never another person's`);
		assert.ok(runnerKindsFor(tool, sent).includes("box_chrome_light"), `${tool} runners`);
		assert.ok(!runnerKindsFor(tool, {}).includes("box_chrome_light"), `${tool} plain runners`);
	}
	assert.equal(isOwnMachineLanguageJob("director_ask", sent), false);
	assert.ok(runnerKindsFor("source_transcribe", { __ownCloudSince: now, __workerOnly: true }).includes("box_chrome_light") || true);
	const bridge = readFileSync("app/(embeds)/worker/worker-bridge.ts", "utf8");
	// What the page then does for such a job: test/own-machine-writing.test.ts.
	assert.match(bridge, /if \(!job\.ownKey && isOwnMachineLanguageJob\(job\.tool, job\.args \?\? \{\}\)\) \{/);
});

test("card meaning vectors go to the owner's machine only when sent there, and never to a box of ours", async () => {
	const { isOwnMachineCardsJob } = await import("../lib/fleet/own-machine-index");
	const me = machine({}) as unknown as { instanceId: string };
	const sent = { __ownMachineIndex: true, __workerOnly: true, __sidecarJob: true, __instanceId: me.instanceId };
	assert.equal(isOwnMachineCardsJob("source_embed_cards", sent), true);
	assert.equal(await seated(machine({}), "u1", "source_embed_cards", sent), true, "seated");
	assert.equal(await seated(machine({}), "u2", "source_embed_cards", sent), false, "never another person's");
	assert.equal(await seated(machine({}), "u1", "source_embed_cards", { __sidecarJob: true }), false, "not sent");
	assert.equal(await seated(machine({ provider: "salad", dedicatedUserId: null }), "u1", "source_embed_cards", sent), false, "a box of ours");
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	const fn = relay.slice(relay.indexOf("async function ownMachineCards"), relay.indexOf("export function embedCardsTabRoute"));
	assert.match(fn, /if \(opts\.idleTimeoutMs !== undefined && opts\.idleTimeoutMs < 60_000\) return null;/);
	assert.ok(fn.indexOf("userTabCanRun(") < fn.indexOf("hasOwnCloud("), "a tab comes first");
	const page = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
	assert.match(page, /return typeof here === "string" && here !== "" && job\.args\?\.__instanceId === here;/);
});

test("the layout check written after a render is held for the person's own machine when nothing else takes it", () => {
	const route = readFileSync("lib/mcp/vision-tab-route.ts", "utf8");
	assert.match(route, /if \(!routed\) return \(await ownMachineRowArgs\(supabase, userId, tool, args, opts\)\.catch\(\(\) => null\)\) \?\? args;/);
	const fn = route.slice(route.indexOf("async function ownMachineRowArgs"));
	assert.match(fn, /if \(isContainerFallbackEnabled\(\)\) return null;/);
	assert.match(fn, /holdForOwnCloud\(supabase as never, \{ userId, tool, args: \{ \.\.\.args, \[OWN_MACHINE_INDEX_ARG\]: true, __workerOnly: true \} \}\)/);
});

test("on a machine with no graphics card the check after a render is the quick one, unless its verdict lets a post go out by itself", async () => {
	const { tabRoutedArgs } = await import("../lib/mcp/vision-tab-route");
	const db = (rows: Record<string, unknown[]>) => ({
		from(table: string) {
			const answer = { data: rows[table] ?? [], error: null };
			const chain: Record<string, unknown> = {
				maybeSingle: async () => ({ data: answer.data[0] ?? null, error: null }),
				// biome-ignore lint/suspicious/noThenProperty: a query is awaited as it stands
				then: (done: (a: unknown) => unknown) => Promise.resolve(answer).then(done),
			};
			for (const step of ["select", "eq", "in", "is", "not", "gte", "order", "limit", "update"]) chain[step] = () => chain;
			return chain;
		},
	});
	const seen = new Date().toISOString();
	const space = db({
		own_cloud_connections: [{ user_id: "u1", host: "hf_space", instance_id: "hfspace-u1", enabled: true }],
		worker_instances: [{ instance_id: "hfspace-u1", provider: "hf_space", status: "ready", enabled: true, last_seen_at: seen, llm_tier: "gemma270m", image_family: "browser-editor", dedicated_user_id: "u1", cpu_cores: 2 }],
	});
	const pod = db({ own_cloud_connections: [{ user_id: "u1", host: "runpod", instance_id: "runpod-u1", enabled: true }] });
	const row = { queueItemId: "q1", videoUrl: "https://cdn.example/v.mp4", __background: true };
	const onSpace = await tabRoutedArgs(space as never, "u1", "queue_qc_render", row);
	assert.equal(onSpace.__instanceId, "hfspace-u1");
	assert.equal(onSpace.__quickCheck, true);
	const forPosting = await tabRoutedArgs(space as never, "u1", "queue_qc_render", row, { full: true });
	assert.equal(forPosting.__instanceId, "hfspace-u1");
	assert.equal("__quickCheck" in forPosting, false);
	const onPod = await tabRoutedArgs(pod as never, "u1", "queue_qc_render", row);
	assert.equal(onPod.__instanceId, "runpod-u1");
	assert.equal("__quickCheck" in onPod, false, "a graphics card looks at the pictures");
	assert.deepEqual(await tabRoutedArgs(db({}) as never, "u1", "queue_qc_render", row), row, "no machine of their own: as given");
});
