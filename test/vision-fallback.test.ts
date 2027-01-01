/**
 * A vision job the backend fails runs in the user's own tab when a
 * connected desktop can hold the models (lib/mcp/vision-fallback.ts): the
 * errored and stale retries are offered to the tab instead of worker-only,
 * and a box-routed job nobody claimed in two minutes is re-stamped in place
 * by the tab's job list. A guest's Director has every tab mode and the
 * compare (lib/ai-director/guest-tools.ts).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tabsTurnIsOver } from "../lib/fleet/quiet";
import type { DeviceCapabilities } from "../lib/mcp/device-capability-routing";
import { TAB_UNDERSTAND_MODES, TAB_VISION_TOOLS } from "../lib/mcp/understand-route";
import {
	deviceHoldsVision,
	TAB_FALLBACK_ARG,
	tabVisionFallbackArgs,
	tabVisionFallbackEligible,
	unclaimedPastFallback,
	VISION_TAB_FALLBACK_MS,
} from "../lib/mcp/vision-fallback";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const GB = 1024 ** 3;

const DESKTOP: DeviceCapabilities = {
	tier: "high",
	cpuCores: 12,
	memoryGb: 32,
	webgpu: true,
	isMobile: false,
	budgetBytes: 12 * GB,
	loadedBytes: 0,
	pressure: "ok",
} as DeviceCapabilities;
const PHONE: DeviceCapabilities = { ...DESKTOP, isMobile: true, webgpu: false, cpuCores: 4, memoryGb: 4, budgetBytes: 1 * GB } as DeviceCapabilities;

const boxArgs = (extra: Record<string, unknown> = {}) => ({
	videoUrl: "https://cdn.example.com/a.mp4",
	__sidecarJob: true,
	...extra,
});

test("every tab vision tool is eligible in a mode the tab answers; the rest stay with the box", () => {
	for (const tool of TAB_VISION_TOOLS) {
		assert.equal(tabVisionFallbackEligible({ tool, args: boxArgs() }), true, tool);
	}
	for (const mode of TAB_UNDERSTAND_MODES) {
		assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ mode }) }), true, mode);
	}
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ clipTimeline: true }) }), true);
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ mode: "segments" }) }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "source_index_vision", args: boxArgs() }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "editor_compose_image", args: boxArgs() }), false);
	// Already the tab's, a plan with no cloud, or pinned to a live box.
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ __browserIndex: true }) }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ __tabOnly: true }) }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ instanceId: "clore-1" }) }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: boxArgs({ __instanceId: "clore-1" }) }), false);
	assert.equal(tabVisionFallbackEligible({ tool: "media_understand", args: null }), true);
});

test("the tab's args drop the box-only marks and keep the request", () => {
	const args = tabVisionFallbackArgs({
		...boxArgs({ mode: "ocr", times: [1, 2] }),
		__workerOnly: true,
		__comfyJob: true,
		__editorVision: "clore-9b",
		__chromeUnderstand: "clore-9b",
	});
	assert.deepEqual(args, {
		videoUrl: "https://cdn.example.com/a.mp4",
		mode: "ocr",
		times: [1, 2],
		__browserIndex: true,
		preferContainer: false,
		[TAB_FALLBACK_ARG]: true,
	});
	assert.equal(TAB_FALLBACK_ARG, "__tabFallback");
	assert.deepEqual(tabVisionFallbackArgs(null), { __browserIndex: true, preferContainer: false, __tabFallback: true });
});

test("a desktop that holds the picture model takes it; a phone or nothing known does not", () => {
	assert.equal(deviceHoldsVision([DESKTOP], "media_understand"), true);
	assert.equal(deviceHoldsVision([DESKTOP], "queue_qc_render"), true);
	assert.equal(deviceHoldsVision([DESKTOP], "editor_compare_media"), true);
	assert.equal(deviceHoldsVision([PHONE], "media_understand"), false);
	assert.equal(deviceHoldsVision([null, PHONE], "media_understand"), false);
	assert.equal(deviceHoldsVision([], "media_understand"), false);
});

test("a box-routed job is offered to the tab after two minutes unclaimed", () => {
	const now = Date.parse("2026-11-01T12:00:00Z");
	assert.equal(VISION_TAB_FALLBACK_MS, 120_000);
	assert.equal(unclaimedPastFallback(new Date(now - 119_000).toISOString(), now), false);
	assert.equal(unclaimedPastFallback(new Date(now - 120_000).toISOString(), now), true);
	assert.equal(unclaimedPastFallback(now - 300_000, now), true);
	assert.equal(unclaimedPastFallback(null, now), false);
	assert.equal(unclaimedPastFallback("not a date", now), false);
});

test("the retries and the tab's job list are wired to the fallback", () => {
	const staleness = read("lib/mcp/job-staleness.ts");
	assert.match(staleness, /const tabArgs = workflowJob \? null : await tabVisionFallback\(supabase, row\.user_id, \{ tool: row\.tool, args: retryArgs \}\);/);
	assert.match(staleness, /const workerArgs = tabArgs \? null : workerRetryArgs\(row, retryArgs, Date\.now\(\)\);[\s\S]{0,400}args: tabArgs \?\? held\?\.args \?\? workerArgs,/);
	assert.match(staleness, /if \(row\.tool === "queue_qc_render" && !tabFallback\) return false;/);
	assert.match(staleness, /const resubmit = canResubmitPending\(row, tabFallback\);/);

	assert.match(staleness, /const tabArgs = await tabVisionFallback\(supabase, userId, \{ tool: String\(j\.tool \?\? ""\), args: unpinned \}\);/);
	assert.match(staleness, /tabArgs \?\? workerRetryArgs\(retrySource, unpinned, now\)/);
	assert.match(staleness, /if \(!tabArgs && isSidecarTool\(/);
	assert.match(staleness, /if \(!tabArgs && shouldStampComfyJob\(/);

	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.match(jobs, /tabVisionFallbackEligible\(j\) && unclaimedPastFallback\(j\.createdAt, now\)/);
	assert.match(jobs, /if \(deviceHoldsVision\(devices, j\.tool\)\)/);
	assert.match(jobs, /\.update\(\{ args, updated_at: new Date\(now\)\.toISOString\(\) \}\)\s*\.eq\("id", j\.id\)\s*\.eq\("status", "pending"\)/);

	// The tab claims a QC or compare only with the offer; a box takes an offered job after its grace.
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /\(job\.tool === "queue_qc_render" \|\| job\.tool === "editor_compare_media"\) &&\s*job\.args\?\.__browserIndex !== true &&\s*!editorVisionHere/);
	const now = Date.now();
	const offered = (seconds: number) => ({ tool: "queue_qc_render", args: { __browserIndex: true }, created_at: new Date(now - seconds * 1000).toISOString() });
	assert.deepEqual([44, 46].map((s) => tabsTurnIsOver(offered(s), now)), [false, true]);

	// One device loader for the relay and the fallback.
	assert.match(read("lib/mcp/relay.ts"), /import \{ onlineDeviceCapabilities \} from "\.\/online-devices";/);
	assert.match(read("lib/mcp/vision-fallback.ts"), /import \{ onlineDeviceCapabilities \} from "\.\/online-devices";/);
	assert.doesNotMatch(read("lib/mcp/relay.ts"), /async function onlineDeviceCapabilities\(/);
});

test("a guest's media_understand has every tab mode and the scene timeline; the compare is a guest tool", async () => {
	const { GUEST_LOCAL_TOOLS, guestLocalTool } = await import("../lib/ai-director/guest-tools");
	const understand = guestLocalTool("media_understand");
	assert.ok(understand);
	const props = (understand.inputSchema as { properties: Record<string, { enum?: string[]; items?: unknown }> }).properties;
	assert.deepEqual(props.mode.enum, [...TAB_UNDERSTAND_MODES]);
	assert.deepEqual(props.mode.enum, ["describe", "ask", "compare", "objects", "ocr"]);
	for (const key of ["clipTimeline", "windows", "keepImages", "times", "fileId", "images", "videoUrl", "question"]) {
		assert.ok(key in props, key);
	}
	assert.deepEqual(props.windows.items, {
		type: "object",
		properties: { fromSec: { type: "number" }, toSec: { type: "number" } },
		required: ["fromSec", "toSec"],
	});
	assert.match(understand.description, /objects \| ocr \| ask \| compare/);
	assert.match(understand.description, /clipTimeline/);

	const compare = guestLocalTool("editor_compare_media");
	assert.ok(compare);
	const compareProps = Object.keys((compare.inputSchema as { properties: Record<string, unknown> }).properties);
	assert.deepEqual(compareProps, ["images", "referenceImage", "minFaceSimilarity", "minBodySimilarity", "requireFace"]);
	assert.deepEqual((compare.inputSchema as { required: string[] }).required, ["images"]);
	// Same fields as the account's tool.
	const editor = readSource("lib/mcp/tools/editor.ts");
	const accountSchema = editor.slice(editor.indexOf('name: "editor_compare_media"'));
	for (const key of compareProps) assert.match(accountSchema.slice(0, 1500), new RegExp(`\\b${key}:`), key);

	// The guest's model may pick both; the guest run goes to the tab handler.
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	const allow: readonly string[] = GUEST_TOOL_ALLOW_LIST;
	assert.ok(allow.includes("media_understand"));
	assert.ok(allow.includes("editor_compare_media"));
	const names = new Set(GUEST_LOCAL_TOOLS.map((t) => t.name));
	for (const tool of ["media_understand", "editor_compare_media"]) assert.ok(names.has(tool), tool);
	const src = read("lib/ai-director/guest-tools.ts");
	assert.match(src, /const \{ compareMediaInTab \} = await import\("@\/packages\/actioneditor-editor\/services\/browser-compare"\);/);
	assert.match(src, /const \{ understandInTab \} = await import\("@\/packages\/actioneditor-editor\/services\/browser-understand"\);/);
	// The guest chat has no workspace: a question goes to the Director, not the pipeline wizard.
	const hub = read("packages/actioneditor-editor/tour/TourHub.tsx");
	assert.match(hub, /const noPipelines = !getEditorHost\(\)\.libraries\.account;/);
	assert.match(hub, /const needsPipeline = helpMode === "do" && !looking && !noPipelines && [\s\S]*?if \(needsPipeline && \(wantsNewPipeline \|\| \(placeLoaded && workPlace\.pipelineCount === 0\)\)\)/);
	assert.match(hub, /if \(needsPipeline && !workPlace\.pipelineId && placeLoaded && workPlace\.pipelineCount > 0\)/);
	// The tab timeline takes the same args as the box's.
	assert.match(read("packages/actioneditor-editor/services/browser-clip-timeline.ts"), /times: args\.times,\s*everySec: args\.everySec,\s*windows: args\.windows,/);
	assert.match(read("packages/actioneditor-editor/services/browser-understand.ts"), /if \(args\.clipTimeline === true\) \{/);
});
