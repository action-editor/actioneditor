/**
 * Where one Run later call runs: the picks a
 * tool has, how a pick is kept on the call and changed from the bar, and the
 * stamps it becomes when the call is made.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ownGpuTakesComfy, ownMachineTakes } from "../lib/fleet/own-gpu";
import { runnerKindsFor } from "../lib/mcp/job-lanes";
import { SCHEDULABLE_TOOLS } from "../lib/mcp/scheduled-calls";
import { updateScheduledCall } from "../lib/mcp/scheduled-calls-edit";
import {
	routedArgs,
	RUN_ON_ARG,
	RunOnError,
	runOnChoicesFor,
	runOnOf,
	withPickedContainer,
	withRunOn,
} from "../lib/mcp/scheduled-run-on";
import type { SupabaseService } from "../lib/mcp/types";
import { runOnLabelKey } from "../app/(workspace)/workspace/scheduled-call-row";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a tool's picks follow where it can run at all", () => {
	assert.deepEqual(runOnChoicesFor("template_render_video"), ["auto", "tab", "cloud"]);
	assert.deepEqual(runOnChoicesFor("generate_social_meta"), ["auto", "tab", "cloud"]);
	assert.deepEqual(runOnChoicesFor("editor_generate_image"), ["auto", "cloud", "machine"]);
	assert.deepEqual(runOnChoicesFor("editor_animate_scene"), ["auto", "cloud", "machine"]);
	// A server tool and a mesh run in one place only.
	assert.deepEqual(runOnChoicesFor("narrate"), []);
	assert.deepEqual(runOnChoicesFor("editor_generate_mesh"), []);
	// Every tool with a pick is one that can be scheduled.
	for (const tool of SCHEDULABLE_TOOLS) {
		const choices = runOnChoicesFor(tool);
		assert.ok(choices.length === 0 || choices[0] === "auto", tool);
	}
	for (const tool of ["template_render_video", "template_render_image", "template_render_gif", "template_render_audio", "clip_generate_ideas", "generate_social_meta", "editor_generate_image", "editor_compose_image", "editor_animate_scene", "editor_upscale_video"]) {
		assert.ok(SCHEDULABLE_TOOLS.has(tool), `${tool} can be scheduled`);
	}
});

test("a pick is kept as __runOn; auto removes it; one the tool lacks is refused", () => {
	assert.deepEqual(withRunOn("template_render_video", { templateId: "t" }, "tab"), { templateId: "t", [RUN_ON_ARG]: "tab" });
	assert.deepEqual(withRunOn("template_render_video", { templateId: "t", [RUN_ON_ARG]: "tab" }, "auto"), { templateId: "t" });
	assert.deepEqual(withRunOn("template_render_video", { templateId: "t", [RUN_ON_ARG]: "tab" }, undefined), { templateId: "t" });
	assert.throws(() => withRunOn("template_render_video", {}, "machine"), RunOnError);
	assert.throws(() => withRunOn("narrate", {}, "cloud"), /one place only/);
	assert.throws(() => withRunOn("editor_generate_image", {}, "tab"), /can run on: auto, cloud, machine/);
	assert.equal(runOnOf("editor_generate_image", { [RUN_ON_ARG]: "machine" }), "machine");
	// A stored pick the tool no longer has reads as auto.
	assert.equal(runOnOf("editor_generate_image", { [RUN_ON_ARG]: "tab" }), "auto");
	assert.equal(runOnOf("narrate", { [RUN_ON_ARG]: "cloud" }), "auto");
	assert.equal(runOnOf("template_render_video", {}), "auto");
});

test("at its time the pick becomes the stamps the queue already reads, and only internal ones", () => {
	const declared = { templateId: "t", width: 1080 };
	assert.deepEqual(routedArgs("template_render_video", declared), declared);
	assert.deepEqual(routedArgs("template_render_video", { ...declared, [RUN_ON_ARG]: "tab" }), {
		...declared,
		__tabOnly: true,
		[RUN_ON_ARG]: "tab",
	});
	assert.deepEqual(routedArgs("template_render_video", { ...declared, [RUN_ON_ARG]: "cloud" }), {
		...declared,
		__workerOnly: true,
		[RUN_ON_ARG]: "cloud",
	});
	assert.deepEqual(routedArgs("editor_generate_image", { prompt: "a cat", [RUN_ON_ARG]: "cloud" }), {
		prompt: "a cat",
		__workerOnly: true,
		__cloudGpu: true,
		[RUN_ON_ARG]: "cloud",
	});
	assert.deepEqual(routedArgs("editor_generate_image", { prompt: "a cat", [RUN_ON_ARG]: "machine" }), {
		prompt: "a cat",
		[RUN_ON_ARG]: "machine",
	});
	// A pick the tool does not have is dropped, not sent on.
	assert.deepEqual(routedArgs("narrate", { text: "hi", [RUN_ON_ARG]: "cloud" }), { text: "hi" });
	// Nothing the tool's own schema would have to accept is added.
	for (const tool of ["template_render_video", "editor_generate_image"]) {
		for (const pick of runOnChoicesFor(tool)) {
			const added = Object.keys(routedArgs(tool, { [RUN_ON_ARG]: pick }));
			assert.ok(added.every((k) => k.startsWith("__")), `${tool} ${pick}: ${added.join()}`);
		}
	}
});

test("the relay's side: a render set to the browser opts out of the container, one set to the cloud asks for it", () => {
	assert.equal(withPickedContainer({ [RUN_ON_ARG]: "tab" }).preferContainer, false);
	assert.equal(withPickedContainer({ [RUN_ON_ARG]: "cloud", __workerOnly: true }).preferContainer, true);
	// An image has no tab path: its arguments are left alone.
	const image = { [RUN_ON_ARG]: "cloud", __workerOnly: true, __cloudGpu: true };
	assert.deepEqual(withPickedContainer(image), image);
	assert.deepEqual(withPickedContainer({ [RUN_ON_ARG]: "machine" }), { [RUN_ON_ARG]: "machine" });
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /const machineOff = machinePickOff\(opts\.args\?\.\[RUN_ON_ARG\]\);\s*if \(\s*machineOff &&\s*!ownMachineTakes\(/, "a machine that is off is said at once");
	assert.match(relay, /\} else if \(tabPickMissing\(opts\.args\?\.\[RUN_ON_ARG\]\)\) \{/, "a browser pick skips every cloud fallback");
	assert.match(relay, /tabPickMissing\(rowArgs\[RUN_ON_ARG\]\) \?\? NEVER_CLAIMED_ERROR/, "an unclaimed browser pick says a tab was not open");
});

test("a job set to the browser is shown to no box; one set to the cloud to no tab", () => {
	const tab = runnerKindsFor("template_render_video", routedArgs("template_render_video", { [RUN_ON_ARG]: "tab" }));
	assert.deepEqual(tab, ["tab"]);
	const cloud = runnerKindsFor("template_render_video", routedArgs("template_render_video", { [RUN_ON_ARG]: "cloud" }));
	assert.ok(cloud.length > 0 && !cloud.includes("tab"), cloud.join());
});

test("a Cloud GPU pick keeps the job off the person's own machine, and other boxes stop leaving it for that machine", () => {
	const mine = {
		instanceId: "gpu-aws-1",
		provider: "own_gpu" as const,
		imageTag: "own-gpu",
		dedicatedUserId: "u1",
		enabled: true,
		status: "ready" as const,
		lastSeenAt: Date.now(),
	};
	const job = { userId: "u1", tool: "editor_generate_image" };
	assert.equal(ownGpuTakesComfy(mine, job), true);
	assert.equal(ownGpuTakesComfy(mine, { ...job, args: { __cloudGpu: true } }), false);
	assert.equal(ownGpuTakesComfy(mine, { ...job, args: { prompt: "a cat" } }), true);
	assert.equal(
		ownMachineTakes([mine] as unknown as Parameters<typeof ownMachineTakes>[0], { ...job, args: { __cloudGpu: true } }, "", Date.now()),
		false,
	);
	// The lane model passes the job's arguments too, so both sides agree.
	assert.match(read("lib/fleet/lane-liveness.ts"), /ownGpuTakesComfy\(machine, \{ userId: job\.userId, tool, args \}\)/);
});

function fakeSupabase(rows: Array<Record<string, unknown>>) {
	const builder = (op: "select" | "update", values?: Record<string, unknown>) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		const run = () => {
			const hit = rows.filter((r) => filters.every((f) => f(r)));
			if (op === "update") for (const r of hit) Object.assign(r, values);
			return { data: hit.map((r) => ({ ...r })), error: null };
		};
		const b: Record<string, unknown> = {
			eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), b),
			in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), b),
			maybeSingle: () => Promise.resolve({ data: run().data[0] ?? null, error: null }),
			select: () => b,
			then: (resolve: (v: unknown) => void) => resolve(run()),
		};
		return b;
	};
	return {
		from: () => ({ select: () => builder("select"), update: (values: Record<string, unknown>) => builder("update", values) }),
	} as unknown as SupabaseService;
}

test("the bar changes where a waiting call runs; editing its fields keeps the pick", async () => {
	const ahead = new Date(Date.now() + 3 * 3_600_000).toISOString();
	const rows: Array<Record<string, unknown>> = [
		{ id: "a", user_id: "u", tool: "editor_generate_image", args: { prompt: "a cat" }, status: "scheduled", scheduled_for: ahead },
		{ id: "n", user_id: "u", tool: "narrate", args: { text: "hi" }, status: "scheduled", scheduled_for: ahead },
	];
	const db = fakeSupabase(rows);
	const set = await updateScheduledCall(db, "u", "a", { runOn: "machine" });
	assert.equal(set.runOn, "machine");
	assert.deepEqual(set.runOnChoices, ["auto", "cloud", "machine"]);
	assert.equal((rows[0].args as Record<string, unknown>)[RUN_ON_ARG], "machine");

	const edited = await updateScheduledCall(db, "u", "a", { args: { prompt: "a dog" } });
	assert.equal(edited.runOn, "machine", "an edit of the fields keeps where it runs");
	assert.equal((rows[0].args as Record<string, unknown>).prompt, "a dog");

	assert.equal((await updateScheduledCall(db, "u", "a", { runOn: "auto" })).runOn, "auto");
	assert.equal(RUN_ON_ARG in (rows[0].args as Record<string, unknown>), false);

	await assert.rejects(updateScheduledCall(db, "u", "a", { runOn: "tab" }), /can run on/);
	await assert.rejects(updateScheduledCall(db, "u", "n", { runOn: "cloud" }), /one place only/);
});

test("a cloud pick beside 'your GPU machine' reads Cloud GPU", () => {
	assert.equal(runOnLabelKey("cloud", ["auto", "cloud", "machine"]), "cloudGpu");
	assert.equal(runOnLabelKey("cloud", ["auto", "tab", "cloud"]), "cloud");
	assert.equal(runOnLabelKey("tab", ["auto", "tab", "cloud"]), "tab");
});

test("Run later offers the pick where the tool has one, and the export keeps going to the cloud unless changed", () => {
	const runLater = read("packages/actioneditor-editor/editor/RunLater.tsx");
	assert.match(runLater, /\[RUN_ON_ARG\]: runOn/);
	assert.match(read("packages/actioneditor-editor/editor/Toolbar.tsx"), /runOn \?\? "cloud",/);
	assert.match(read("packages/actioneditor-editor/editor/ExportDialog.tsx"), /tool: "template_render_video", defaultRunOn: "cloud" as const/);
	assert.match(read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx"), /tool="editor_generate_image"/);
	assert.match(read("packages/actioneditor-editor/editor/ReviewQueueRail.tsx"), /tool="generate_social_meta"/);
});

test("runOn on an MCP call: the picks follow the tool's row, and become the stamps the router reads", async () => {
	const { resolveRunOn, runOnPicksFor, scheduledRunOnFor, takeRunOn, toolTakesRunOn, withRunOnPick } = await import("../lib/mcp/run-on-arg");
	// A row's runners: images take every runner, a talking scene no My GPU, product 3D this computer or the site.
	assert.deepEqual(runOnPicksFor("editor_generate_image"), ["desktop", "gpu", "hf", "cloud", "machine"]);
	assert.deepEqual(runOnPicksFor("editor_animate_scene", { script: "Hi", image: "u" }), ["desktop", "hf", "cloud", "machine"]);
	assert.deepEqual(runOnPicksFor("editor_generate_product_mesh"), ["desktop", "cloud", "machine"]);
	// Renders, writing, transcription and voiceovers: here or the site.
	for (const tool of ["template_render_video", "generate_social_meta", "source_transcribe", "editor_add_voiceover"]) {
		assert.deepEqual(runOnPicksFor(tool), ["tab", "cloud"], tool);
	}
	assert.deepEqual(runOnPicksFor("editor_upscale_video"), ["cloud", "machine"]);
	assert.deepEqual(runOnPicksFor("pipeline_list"), []);
	assert.equal(toolTakesRunOn("editor_animate_scene"), true);
	assert.equal(toolTakesRunOn("pipeline_list"), false);
	// Spellings an agent may use.
	assert.equal(resolveRunOn("editor_generate_image", {}, "HuggingFace"), "hf");
	assert.equal(resolveRunOn("editor_generate_image", {}, "my gpu"), "gpu");
	assert.equal(resolveRunOn("template_render_video", {}, "here"), "tab");
	assert.equal(resolveRunOn("template_render_video", {}, "site"), "cloud");
	assert.equal(resolveRunOn("template_render_video", {}, undefined), "auto");
	assert.throws(() => resolveRunOn("template_render_video", {}, "gpu"), (e: unknown) => e instanceof RunOnError && /can run on: auto, here, site/.test(e.message));
	assert.throws(() => resolveRunOn("editor_interview", {}, "gpu"), RunOnError);
	assert.throws(() => resolveRunOn("pipeline_list", {}, "site"), /runs in one place only/);
	// The stamps.
	assert.deepEqual(withRunOnPick("editor_generate_image", { prompt: "p" }, "site"), { prompt: "p", __workerOnly: true, __cloudGpu: true, [RUN_ON_ARG]: "cloud" });
	assert.deepEqual(withRunOnPick("template_render_video", { id: "t" }, "site"), { id: "t", __workerOnly: true, [RUN_ON_ARG]: "cloud" });
	assert.deepEqual(withRunOnPick("template_render_video", { id: "t" }, "here"), { id: "t", __tabOnly: true, [RUN_ON_ARG]: "tab" });
	assert.deepEqual(withRunOnPick("editor_generate_image", { prompt: "p" }, "desktop"), { prompt: "p", [RUN_ON_ARG]: "desktop", __ownMachines: ["desktop"] });
	assert.deepEqual(withRunOnPick("editor_generate_image", { prompt: "p" }, "hf"), { prompt: "p", __tabOnly: true, [RUN_ON_ARG]: "hf" });
	assert.deepEqual(withRunOnPick("editor_generate_image", { prompt: "p" }, "auto"), { prompt: "p" });
	// A picked machine kind is the only one that may take it on the server.
	const desktopBox = { provider: "own_gpu" as const, dedicatedUserId: "u1", instanceId: "gpu-desktop-u1-mac", features: { local_txt2img: "pass" as const } };
	const awsBox = { provider: "own_gpu" as const, dedicatedUserId: "u1", instanceId: "gpu-aws-u1-box" };
	const job = { userId: "u1", tool: "editor_generate_image", args: withRunOnPick("editor_generate_image", { prompt: "p" }, "gpu") };
	assert.equal(ownGpuTakesComfy(awsBox, job), true);
	assert.equal(ownGpuTakesComfy(desktopBox, job), false);
	// Kept for later: the Run later values; the desktop app and My GPU as "machine", never Hugging Face.
	assert.equal(scheduledRunOnFor("editor_generate_image", {}, "gpu"), "machine");
	assert.equal(scheduledRunOnFor("template_render_video", {}, "here"), "tab");
	assert.throws(() => scheduledRunOnFor("editor_generate_image", {}, "hf"), /cannot be set to run on your Hugging Face/);
	assert.throws(() => scheduledRunOnFor("source_transcribe", {}, "site"), RunOnError);
	// Split off the call, unless the tool has its own runOn.
	assert.deepEqual(takeRunOn({ a: 1, runOn: "site" }), { runOn: "site", rest: { a: 1 } });
	assert.deepEqual(takeRunOn({ a: 1, runOn: "x" }, { properties: { runOn: {} } }), { runOn: undefined, rest: { a: 1, runOn: "x" } });
	// Wired in: tools/list, /api/mcp, the in-app call, and the relay.
	assert.match(read("lib/mcp/registry.ts"), /inputSchema: withRunOnArg\(t\.name,/);
	const route = read("app/api/mcp/route.ts");
	assert.match(route, /const \{ runOn, rest: callArgs \} = takeRunOn\(afterSchedule, tool\.inputSchema\);/);
	assert.match(route, /\? withRunOn\(name, args, scheduledRunOnFor\(name, args, runOn, \{ siteGpu: siteGpuOfferNow\(\) !== "nobody" \}\)\)\s*: withRunOnPick\(name, args, runOn, \{ siteGpu: siteGpuOfferNow\(\) !== "nobody" \}\);/);
	const invoke = read("lib/mcp/invoke-core.ts");
	assert.match(invoke, /args = withRunOnPick\(tool\.name, args, runOn, \{ siteGpu: siteGpuOfferNow\(\) !== "nobody" \}\);/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /if \(opts\.tool === "editor_interview" && \(interviewPick === undefined \|\| interviewPick === "cloud"\)\) \{/);
});
