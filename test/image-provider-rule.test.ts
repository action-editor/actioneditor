/**
 * Phase 2 of the browser AI plan: who makes an AI picture.
 *
 * The rule is pure (lib/mcp/image-provider-rule.ts); the rest is source-level,
 * checking the relay applies it to both image tools, the fleet classifiers let
 * a chrome animation reach the tab, the tool definitions say so, and the editor
 * hides its Local tab on a plan that includes Comfy. What no picture or scene may
 * be asked to show, and the account's nudity level, run through the relay itself:
 * they hold for a HighLevel workflow's job too.
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { isChromeImageGen } from "../lib/fleet/browser-editor-replica";
import { shouldStampComfyJob } from "../lib/fleet/features";
import { workflowMachineArgs, workflowPoolId } from "../lib/fleet/workflow-stamp";
import { fleetFeatureForJob } from "../lib/job/requirements";
import type { DeviceCapabilities } from "../lib/mcp/device-capability-routing";
import { editorTools } from "../lib/mcp/tools/editor";
import { validateToolArgs } from "../lib/mcp/validate-args";
import { IMAGE_EDIT_IS_COMPOSE, providerRefusal, resolveImageProvider, tabCanGenerate, wantsImageEdit } from "../lib/mcp/image-provider-rule";
import { readSource } from "./helpers/read-source";
import { type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const gpuDesktop: DeviceCapabilities = { webgpu: true, isMobile: false, tier: "high", cpuCores: 8, memoryGb: 16 };
const phone: DeviceCapabilities = { webgpu: true, isMobile: true };
const noGpu: DeviceCapabilities = { webgpu: false, isMobile: false };
const worker: DeviceCapabilities = { webgpu: true, headless: true };

const base = { tool: "editor_generate_image", requested: "auto" as const, enforced: true, trialLeft: false };

test("an account with the comfy grant always gets Comfy, whatever its tab can do", () => {
	const d = resolveImageProvider({ ...base, entitled: true, devices: [gpuDesktop] });
	assert.equal(d.provider, "comfy");
	// Even with no tab at all: it waits for a box rather than rendering locally.
	assert.equal(resolveImageProvider({ ...base, entitled: true, devices: [] }).provider, "comfy");
	assert.equal(resolveImageProvider({ ...base, tool: "editor_animate_image", entitled: true, devices: [gpuDesktop] }).provider, "comfy");
});

test("without the grant, a free credit still goes to Comfy; after that the tab takes an animation and a picture is refused", () => {
	assert.equal(resolveImageProvider({ ...base, entitled: false, trialLeft: true, devices: [gpuDesktop] }).provider, "comfy");
	const d = resolveImageProvider({ ...base, tool: "editor_animate_image", entitled: false, devices: [gpuDesktop] });
	assert.equal(d.provider, "chrome");
	assert.match(d.reason, /desktop GPU/);
	// No engine draws a picture in a tab (SD-Turbo was removed), whatever the desktop can do.
	const picture = resolveImageProvider({ ...base, entitled: false, devices: [gpuDesktop] });
	assert.equal(picture.provider, "refuse");
	assert.match(picture.reason, /no credit is left/);
	assert.equal(resolveImageProvider({ ...base, entitled: false, enforced: false, devices: [gpuDesktop] }).provider, "comfy");
});

test("no grant, no credit, no capable tab: refused once gates enforce, the box in shadow mode", () => {
	for (const devices of [[], [phone], [noGpu], [worker]]) {
		const d = resolveImageProvider({ ...base, entitled: false, devices });
		assert.equal(d.provider, "refuse", `devices ${JSON.stringify(devices)}`);
	}
	assert.equal(resolveImageProvider({ ...base, entitled: false, enforced: false, devices: [] }).provider, "comfy");
});

test("an explicit provider is honoured, except Comfy on a plan without it once enforced", () => {
	assert.equal(resolveImageProvider({ ...base, tool: "editor_animate_image", requested: "chrome", entitled: true, devices: [] }).provider, "chrome");
	// chrome on a picture is read as no choice: the plan decides, and the plan's answer is Comfy.
	assert.equal(resolveImageProvider({ ...base, requested: "chrome", entitled: true, devices: [gpuDesktop] }).provider, "comfy");
	assert.equal(resolveImageProvider({ ...base, requested: "chrome", entitled: false, devices: [gpuDesktop] }).provider, "refuse");
	assert.equal(resolveImageProvider({ ...base, requested: "comfy", entitled: false, devices: [gpuDesktop] }).provider, "refuse");
	assert.equal(resolveImageProvider({ ...base, requested: "comfy", entitled: false, trialLeft: true, devices: [] }).provider, "comfy");
	assert.equal(resolveImageProvider({ ...base, requested: "comfy", entitled: false, enforced: false, devices: [] }).provider, "comfy");
});

test("tabCanGenerate wants a user's desktop with a GPU; the worker and a phone do not count, unknown rows fail open", () => {
	assert.equal(tabCanGenerate("editor_generate_image", [worker]), false);
	assert.equal(tabCanGenerate("editor_generate_image", [phone]), false);
	assert.equal(tabCanGenerate("editor_generate_image", [{ ...gpuDesktop, pressure: "critical" }]), false);
	assert.equal(tabCanGenerate("editor_generate_image", [gpuDesktop]), true);
	assert.equal(tabCanGenerate("editor_generate_image", [null]), true);
});

test("the refusal reads like the fleet gate's, so the upgrade chip picks it up", () => {
	assert.match(providerRefusal("editor_generate_image", "x"), /^upgrade_required:comfy: An AI picture/);
	assert.match(providerRefusal("editor_animate_image", "x"), /^upgrade_required:comfy: Animating a picture/);
});

test("a chrome animation is the tab's job, not a Comfy job; an unresolved one still is", () => {
	assert.equal(shouldStampComfyJob("editor_animate_image", { provider: "chrome" }), false);
	assert.equal(shouldStampComfyJob("editor_animate_image", { provider: "comfy" }), true);
	assert.equal(shouldStampComfyJob("editor_animate_image", {}), true);
	assert.equal(shouldStampComfyJob("editor_generate_image", { provider: "chrome" }), false);
	assert.equal(fleetFeatureForJob("editor_animate_image", { provider: "comfy" }), "comfy");
	assert.equal(isChromeImageGen("editor_animate_image", { provider: "chrome" }), true);
	assert.equal(isChromeImageGen("editor_animate_image", { provider: "comfy" }), false);
});

test("the relay applies the rule to both image tools and never enqueues provider:comfy on its own", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /async function applyImageProviderRule\(/);
	assert.match(relay, /resolveImageProvider\(\{ tool: opts\.tool, requested, entitled, trialLeft, enforced, devices, ownMachine \}\)/);
	assert.match(relay, /hasFeatureFor\(opts\.userId, "comfy"/);
	assert.match(relay, /trialAvailable\(opts\.userId, "comfy_generation"\)/);
	assert.match(relay, /throw new McpToolError\(providerRefusal\(opts\.tool, decision\.reason\), 402\)/);
	assert.equal((relay.match(/const ruled = await applyImageProviderRule\(supabase, opts\);/g) ?? []).length, 2, "generate_image and animate_image");
	assert.ok(!/enqueueForWorker\(supabase, opts, "provider:comfy"\)/.test(relay), "the old unconditional comfy enqueue is gone");
});

test("the tab takes a chrome animation and leaves the rest to Comfy", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /\(job\.tool === "editor_animate_image" &&\s*\n?\s*String\(job\.args\?\.provider \?\? ""\)\.toLowerCase\(\) !== "chrome"\)/);
});

test("the tool definitions carry provider on both tools and stay under the discovery cap", () => {
	const editor = readSource("lib/mcp/tools/editor.ts");
	const animate = editor.slice(editor.indexOf('name: "editor_animate_image"'));
	assert.match(animate.slice(0, 6000), /provider: \{\s*type: "string",\s*enum: \["chrome", "comfy", \.\.\.ACCOUNT_PROVIDER_IDS\]/);
	assert.match(editor, /nothing is drawn in the browser tab/);
	assert.doesNotMatch(editor, /SD-Turbo/);
});

test("the Generate Image window has no Local tab, and an edit asked of editor_generate_image is refused with the tool that does one", () => {
	const panel = read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.doesNotMatch(panel, /localOffered|generate-image-tab-local|local-image-gen/);
	assert.match(panel, /type GenMode = "text" \| "refs";/);
	assert.equal(wantsImageEdit({ initImage: "https://x/y.png" }), true);
	assert.equal(wantsImageEdit({ restyle: true }), true);
	assert.equal(wantsImageEdit({ mode: "restyle" }), true);
	// Any spelling, and the repair layer leaves these keys for the relay to refuse (it once made restyle into style: "true").
	assert.equal(wantsImageEdit({ reStyle: "true" }), true);
	assert.equal(wantsImageEdit({ init_image: "m1" }), true);
	const generate = editorTools.find((t) => t.name === "editor_generate_image");
	assert.ok(generate);
	for (const sent of [{ prompt: "a street", restyle: true }, { prompt: "a street", reStyle: "true" }, { prompt: "a street", init_image: "m1" }]) {
		const fixed = validateToolArgs(generate, { ...sent });
		assert.equal(wantsImageEdit((fixed as { args?: Record<string, unknown> }).args ?? sent), true, JSON.stringify(fixed));
	}
	assert.equal(wantsImageEdit({ prompt: "a cat", initImage: " " }), false);
	assert.match(IMAGE_EDIT_IS_COMPOSE, /editor_compose_image/);
	assert.match(read("lib/mcp/relay.ts"), /if \(wantsImageEdit\(opts\.args\)\) throw new McpToolError\(IMAGE_EDIT_IS_COMPOSE, 400\);/);
});

test("the user's own GPU machine takes pictures and animations on any plan, before credits or the tab", () => {
	const free = { ...base, entitled: false, trialLeft: true, ownMachine: true };
	assert.deepEqual(resolveImageProvider({ ...free, devices: [] }), { provider: "comfy", reason: "the user's own GPU machine takes it" });
	assert.equal(resolveImageProvider({ ...free, tool: "editor_animate_image", devices: [gpuDesktop] }).provider, "comfy");
	assert.equal(resolveImageProvider({ ...free, trialLeft: false, requested: "comfy", devices: [] }).provider, "comfy");
	// A camera move asked for in the tab stays there.
	assert.equal(resolveImageProvider({ ...free, tool: "editor_animate_image", requested: "chrome", devices: [gpuDesktop] }).provider, "chrome");
	const relay = read("lib/mcp/relay.ts");
	// The job's arguments go with it: one set to a cloud GPU (`__cloudGpu`, lib/mcp/scheduled-run-on.ts) is not the machine's.
	assert.match(relay, /ownMachineTakes\(\s*await loadMachinesFor\(supabase, opts\.userId\),\s*\{ userId: opts\.userId, tool: opts\.tool, args: opts\.args \},\s*"",\s*now,\s*\)/);
	assert.match(relay, /resolveImageProvider\(\{ tool: opts\.tool, requested, entitled, trialLeft, enforced, devices, ownMachine \}\)/);
	assert.match(relay, /if \(!entitled && enforced && !ownMachine\)/);
});

test("a HighLevel workflow's picture or scene is refused for what every other is, and checked as strictly", async () => {
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service-role", GHL_WORKFLOW_ACTION_SECRET: "workflow-secret-for-tests" });
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const realFetch = globalThis.fetch;
	const stamped = workflowMachineArgs(workflowPoolId("clore", "media", "company", "co1"), "u1");
	const scene = { characters: [{ id: "a", name: "A", description: "a woman in a red coat" }] };
	const refused = /^Child-related prompts are not allowed for (image|video) generation\.$/;
	/** What the relay said and what it queued, for an account with this nudity level. */
	const send = async (tool: string, args: DbRow, level?: string) => {
		const tables: Record<string, DbRow[]> = {
			mcp_jobs: [],
			device_ai_preferences: level ? [{ user_id: "u1", browser_ai: { nudenetCloud: level }, updated_at: "2026-12-29T00:00:00Z" }] : [],
		};
		restDatabase(tables);
		const said = await dispatchBrowserJob({ userId: "u1", tool, args, handoff: true, claimTimeoutMs: 0 } as never).then(
			() => "queued",
			(err: Error & { status?: number }) => `${err.status} ${err.message}`,
		);
		return { said, queued: tables.mcp_jobs.map((r) => r.args as DbRow) };
	};
	try {
		for (const stamp of [stamped, {}]) {
			for (const [tool, args] of [
				["editor_generate_image", { prompt: "a child on a beach" }],
				["editor_compose_image", { prompt: "a child on a beach", refs: ["https://files.test/a.png"] }],
				["editor_animate_scene", { ...scene, prompt: "a child on a beach", segments: [{ speaker: "a", text: "Hello" }] }],
			] as Array<[string, DbRow]>) {
				const { said, queued } = await send(tool, { ...args, ...stamp });
				assert.match(said.replace(/^400 /, ""), refused, `${tool}: ${said}`);
				assert.deepEqual(queued, [], tool);
			}
		}
		for (const tool of ["editor_generate_image", "editor_compose_image"]) {
			const args = { prompt: "a red cube on a table", refs: ["https://files.test/a.png"], ...stamped };
			assert.deepEqual((await send(tool, args, "strict")).queued.map((a) => a.__nudenetStrict), [true], tool);
			assert.deepEqual((await send(tool, args)).queued.map((a) => a.__nudenetStrict), [undefined], tool);
		}
	} finally {
		globalThis.fetch = realFetch;
	}
});
