/**
 * Phones must not load heavy local models, and clients must not give up on (or
 * lose track of) jobs the server is still running.
 *
 * The pure helpers are tested directly; the wiring inside React components and
 * browser-only modules is checked at the source level, the same way
 * device-capability-routing.test.ts checks the relay.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { readJobPoll } from "../lib/ai-director/background-jobs";
import { browserQwenBlockedReason, browserQwenNote } from "../lib/ai-director/local-fallback";
import {
	adoptPolledJobId,
	isLiveJobStatus,
	TRANSCRIBE_CLIENT_CEILING_MS,
	UNCLAIMED_CLIENT_CEILING_MS,
} from "../lib/job/poll";
import { TRANSCRIBE_STALE_AFTER_MS } from "../lib/mcp/transcribe-job-tools";
import { isMobileUserAgent } from "../lib/device/mobile";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const IPHONE =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID =
	"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";
const MAC =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

test("mobile detection covers iPhone (Whop iOS webview), Android and iPadOS", () => {
	assert.equal(isMobileUserAgent(IPHONE), true);
	assert.equal(isMobileUserAgent(ANDROID), true);
	// iPadOS 13+ reports a Mac UA; touch points give it away.
	assert.equal(isMobileUserAgent(MAC, 5), true);
	assert.equal(isMobileUserAgent(MAC, 0), false);
});

test("the AI Director never loads the 9B model on a phone or without WebGPU", () => {
	assert.match(browserQwenBlockedReason({ isMobile: true, webgpu: true }) ?? "", /phone/);
	// A computer without WebGPU still runs the 4B, on the CPU, and is told so.
	assert.equal(browserQwenBlockedReason({ isMobile: false, webgpu: false }), null);
	assert.match(browserQwenNote({ isMobile: false, webgpu: false }) ?? "", /CPU/);
	assert.equal(browserQwenBlockedReason({ isMobile: false, webgpu: true }), null);
	assert.equal(browserQwenNote({ isMobile: false, webgpu: true }), null);

	// The box / browser fallback lives in director-complete.ts since the
	// storyboard pipeline; director-runtime.ts only routes turns.
	const runtime = read("lib/ai-director/director-complete.ts");
	// Every way to this browser's model (the message is here already, no box, and a failed cloud call) goes through the gate.
	assert.equal(runtime.match(/return answerHere\(opts\)/g)?.length, 3);
	assert.match(runtime, /async function answerHere\([\s\S]{0,140}return completeWithBrowserQwen\(opts\)/);
	assert.equal(runtime.match(/completeWithBrowserQwen\(opts\)/g)?.length, 1);
	assert.ok(!/return completeLocal\(QWEN9B_MODEL_ID, opts\);\n\t\}\n\tif \(!res\.ok\)/.test(runtime));
	// A question nobody waits for is withdrawn server-side.
	assert.match(runtime, /cancelDirectorAsk\(data\.jobId\)/);
	assert.match(runtime, /\/api\/mcp\/jobs\/\$\{encodeURIComponent\(jobId\)\}\?cascade=0/);
	assert.match(runtime, /method: "DELETE"/);
});

test("a phone tab leaves model / GPU jobs for a worker unless pinned to it", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /mobileCannotRun\(job\.tool\)/);
	assert.match(client, /isMobileBrowser\(\)/);
	// A job pinned to this tab's own editor session has nowhere else to run.
	assert.match(client, /!job\.args\?\.__deviceId &&\s*\n\s*!jobSessionId\(job\.args\)/);
});

test("a failed capability probe reports not-capable instead of nothing", () => {
	const realtime = read(
		"app/(workspace)/workspace/media/components/use-page-presence.ts",
	);
	assert.match(realtime, /deviceCapabilities = \{ webgpu: false, isMobile: isMobileBrowser\(\) \}/);
	// A rejected adapter request resolves the probe with `webgpu: null`, and a
	// software adapter (SwiftShader) counts as no GPU either.
	assert.match(realtime, /webgpu: !!probe\.webgpu && !probe\.webgpu\.software/);
});

test("pollers adopt the job id the server reports", () => {
	assert.equal(adoptPolledJobId("a", { jobId: "b" }), "b");
	assert.equal(adoptPolledJobId("a", { jobId: "a" }), "a");
	assert.equal(adoptPolledJobId("a", { jobId: "" }), "a");
	assert.equal(adoptPolledJobId("a", { jobId: 7 }), "a");
	assert.equal(adoptPolledJobId("a", null), "a");
	assert.equal(adoptPolledJobId("a", "b"), "a");

	for (const file of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
		"app/(workspace)/workspace/media/components/clip-ideas-panel.tsx",
		"lib/social/meta-client.ts",
		"lib/transcript/handoff-client.ts",
		"packages/actioneditor-editor/editor/Toolbar.tsx",
		"packages/actioneditor-editor/editor/image-to-template-run.ts",
		"lib/vision/clip-run.ts",
		"packages/actioneditor-editor/services/export-source-prepare.ts",
		"packages/actioneditor-editor/editor/use-mcp-job-progress.ts",
		"lib/bulk-generate/merge-ai-prepare.ts",
		"packages/actioneditor-editor/tour/TourHub.tsx",
	]) {
		assert.match(read(file), /adoptPolledJobId\(/, file);
	}
});

test("readJobPoll follows a retry on an error row instead of reporting the failure", () => {
	const poll = readJobPoll({ status: "error", error: "tab closed", retryJobId: "job-2" });
	assert.deepEqual(poll, { kind: "wait", retryJobId: "job-2" });
	const failed = readJobPoll({ status: "error", error: "bad prompt" });
	assert.equal(failed.kind, "ready");
	if (failed.kind === "ready") assert.equal(failed.error, "bad prompt");
});

test("client ceilings are no shorter than the server's limits", () => {
	assert.ok(TRANSCRIBE_CLIENT_CEILING_MS >= TRANSCRIBE_STALE_AFTER_MS);
	assert.ok(UNCLAIMED_CLIENT_CEILING_MS >= 60 * 60_000);
	assert.equal(isLiveJobStatus("paused"), true);
	assert.equal(isLiveJobStatus("done"), false);

	for (const file of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
	]) {
		const src = read(file);
		assert.ok(!src.includes("Cloud transcription timed out — try again."), file);
		assert.match(src, /TRANSCRIBE_CLIENT_CEILING_MS/, file);
	}
	assert.match(read("lib/transcript/handoff-client.ts"), /TRANSCRIBE_CLIENT_CEILING_MS/);
	assert.match(read("lib/social/meta-client.ts"), /POLL_BUDGET_MS = UNCLAIMED_CLIENT_CEILING_MS/);
	// TourHub says the job is still running rather than going quiet.
	assert.match(read("packages/actioneditor-editor/tour/TourHub.tsx"), /canned\(\s*"stillRunning",\s*\{ tool: tool \|\| t\("thatJob"\), jobId \}/);
	assert.match(read("lib/i18n/messages/en/tourHub.json"), /is still running in the background/);
});

test("the local→cloud transcription handoff carries a split source's parts", () => {
	for (const file of [
		"packages/actioneditor-editor/editor/PipelineSourcesTab.tsx",
	]) {
		const src = read(file);
		assert.match(src, /setManifestParts\(manifest\.parts\)/, file);
		assert.match(
			src,
			/manifestParts && manifestParts\.length > 1\s*\n\s*\? \{ parts: manifestParts, totalDurationSec \}/,
			file,
		);
	}
});
