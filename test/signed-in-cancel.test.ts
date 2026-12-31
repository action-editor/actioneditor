import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const src = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("a signed-in job running in the tab stops on its row's X: the relay learns of the cancel and aborts the handler's signal", () => {
	const relay = src("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(relay, /export type McpRelayHandler = \(\s*args: Record<string, unknown>,\s*onProgress: McpProgress,\s*signal\?: AbortSignal,\s*\) => Promise<unknown>;/);
	// The gate lists the job under its row id and hands the handler the gate's signal.
	assert.match(relay, /label: job\.tool,\s*jobId: job\.id,\s*signal: cancel\.signal,/);
	// The handler runs inside withRelayJob and withJobKeyRoute (its job's id; a box page's own-key pass, lib/llm/own-keys/job-key.ts); the signal is unchanged.
	assert.match(relay, /\(signal\) => \{\s*jobSignal = signal;\s*return withRelayJob\(job\.id, \(\) => withJobKeyRoute\(ownKey, \(\) => handler\(args, toolProgress, signal\)\), job\.tool\);/);
	assert.match(relay, /: withRelayJob\(job\.id, \(\) => withJobKeyRoute\(ownKey, \(\) => handler\(args, toolProgress, cancel\.signal\)\), job\.tool\),/);
	// Every write home can carry the cancel; the heartbeat worker watches too.
	assert.match(relay, /void patchJob\(job\.id, \{ progress: p \}\)\.then\(\(reply\) => \{\s*if \(reply\?\.cancelled\) onCancelled\(\);/);
	// Work this page holds a slot for, and a job it only sent on to the person's Hugging Face studio.
	assert.match(relay, /startOffThreadHeartbeat\(job\.id, job\.tool, onProgress, onCancelled, workClass !== null \|\| sentOn\)/);
	assert.match(relay, /if \(event\.data\?\.event === "cancelled"\) onCancelled\(\);/);
	assert.match(relay, /watchInterval: heartbeat \|\| watch \? CANCEL_WATCH_INTERVAL_MS : 0,/);
	// A stop is not a device failure, and the row ends cancelled either way.
	assert.match(relay, /if \(jobSignal\.aborted \|\| cancel\.signal\.aborted \|\| isGateStop\(err\)\) \{[\s\S]{0,300}await finish\(\{ error: MCP_JOB_CANCELLED, status: "error" \}\);\s*return;/);
	assert.doesNotMatch(relay.slice(relay.indexOf("if (jobSignal.aborted"), relay.indexOf("if (isStaleBundleError(err)) markBundleStale(err);")), /noteJobFailure/);

	const worker = src("public/mcp/job-heartbeat-worker.js");
	assert.match(worker, /if \(reply && reply\.cancelled === true\) sayCancelled\(id\);/);
	assert.match(worker, /fetch\("\/api\/mcp\/jobs\/" \+ encodeURIComponent\(id\), \{ credentials: "include" \}\)/);
	assert.match(worker, /row\.status === "error" && row\.error === CANCELLED/);
	assert.match(worker, /if \(interval > 0\) \{\s*tick\(\);/, "a cancel-only watch sends no heartbeat");

	// The progress PATCH says when the row left the tab's hands and why.
	const route = src("app/api/mcp/jobs/route.ts");
	assert.match(route, /const WRITABLE = \["pending", "running"\];/);
	assert.match(route, /\.in\("status", WRITABLE\)\s*\.select\("id"\)\s*\.maybeSingle\(\);/);
	assert.match(route, /cancelled: isMcpJobCancelled\(typeof now\?\.error === "string" \? now\.error : null\),/);

	// The handlers that run long in the tab take the signal.
	const handlers = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /return understandInTab\(args, onProgress, signal\);/);
	assert.match(handlers, /return compareMediaInTab\(args, onProgress, signal\);/);
	assert.match(handlers, /return qcRenderInTab\(args, onProgress, signal\);/);
	assert.match(handlers, /return momentsIndexInTab\(args, onProgress, signal\);/);
	assert.match(handlers, /return embedCardsInTab\(args, onProgress, signal\);/);
	// Eight, plus the five that can go to a GPU machine or Local AI (compose, generate, animate, scene, upscale),
	// plus the feed and website reads, which copy media into storage after the read,
	// plus clip ideas, whose queued run on the page reads and saves through its job (stage 4b),
	// plus a room and a bake held for the tab, run on the person's Hugging Face (studio-space-blender.md 3c),
	// plus a product's 3D model held the same way (lib/object/mesh-route.ts),
	// plus an interview handed to the person's own cloud machine's page (lib/fleet/own-machine-studio.ts).
	assert.equal((handlers.match(/McpRelayHandler = async \(args, onProgress, signal\) =>/g) ?? []).length, 20);
	assert.match(handlers, /totalDurationSec: manifest\.totalDurationSec,\s*signal,/);
	assert.equal((handlers.match(/patch,\s*onProgress,\s*signal,\s*(?:resume,\s*)?\}\);/g) ?? []).length, 2, "every transcribe handler passes the signal");
	assert.match(src("packages/actioneditor-editor/services/browser-qc.ts"), /\},\s*signal,\s*\);\s*\} else \{/, "the layout review's picture model takes the signal");
});

test("the account bar lists what this computer is doing and its row's X stops a job in this tab at once", async () => {
	const { localWorkNotListed } = await import("../app/(workspace)/workspace/job-queue-panel");
	const item = (key: string, jobId: string | null) => ({
		key,
		jobId,
		label: key,
		detail: null,
		status: "running" as const,
		pct: null,
		cancellable: true,
		cancel: () => {},
		since: 0,
	});
	const kept = localWorkNotListed([item("gate:1", "job-a"), item("gate:2", null), item("gate:3", "job-z")], [{ jobId: "job-a" }]);
	assert.deepEqual(
		kept.map((i) => i.key),
		["gate:2", "gate:3"],
		"a relayed job with a row above is listed once; one whose row is not loaded still shows",
	);
	const { localWorkSubtitle } = await import("../app/(workspace)/workspace/automation-status-bar");
	assert.equal(localWorkSubtitle([{ status: "running" }, { status: "queued" }, { status: "queued" }]), "1 running, 2 queued on this computer");

	const panel = src("app/(workspace)/workspace/job-queue-panel.tsx");
	assert.match(panel, /<LocalWorkSection items=\{localExtra\} \/>/);
	assert.match(panel, /cancelLocalJob\(jobId\);\s*setConfirm\(null\);/, "the row's X also aborts the gate in this tab");
	assert.match(src("components/guest-editor/guest-work-bar.tsx"), /<LocalWorkList items=\{items\} \/>/, "the guest bar shares the list");
	const work = src("packages/actioneditor-editor/services/local-work.ts");
	assert.match(work, /export function cancelLocalJob\(jobId: string\): boolean/);
	assert.match(src("lib/browser-ai/work-gate.ts"), /jobId: this\.active\.jobId \?\? null,/);
});

test("a box stops a cancelled job: the patch reply names the cancel, children die, Comfy is interrupted, the llama request is dropped", async () => {
	const route = src("app/api/worker/jobs/route.ts");
	assert.match(route, /cancelled: row\.status === "error" && isMcpJobCancelled\(typeof row\.error === "string" \? row\.error : null\),/);
	const controller = src("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(reply\?\.cancelled === true && typeof body\?\.jobId === "string"\) \{\s*if \(cancelJob\(body\.jobId\)\)/);
	assert.match(controller, /runWithJobCancel\(job\.jobId, \(\) => runSidecarJob\(job, pool\)\)/);
	assert.match(controller, /await runWithJobCancel\(job\.jobId, \(\) => runComfyJob\(job, pool\)\)/);
	assert.match(controller, /\}, 10_000\);/, "the Comfy beat carries the cancel every 10 s");
	const comfy = src("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(comfy, /const offCancel = onJobCancel\(\(\) => \{\s*void interruptComfy\(\);/);
	assert.match(comfy, /while \(Date\.now\(\) < deadline\) \{\s*throwIfJobCancelled\(\);/);
	assert.match(comfy, /fetch\(`\$\{origin\(\)\}\/interrupt`, \{ method: "POST" \}\)/);
	assert.match(src("workers/ai-image-video/src/llm-runtime.mjs"), /signal\.addEventListener\("abort", onCancel, \{ once: true \}\)/);
	for (const p of [
		"workers/ai-image-video/src/ffmpeg-media.mjs",
		"workers/ai-image-video/src/ffmpeg-stills.mjs",
		"workers/ai-image-video/src/qc-job.mjs",
		"workers/ai-image-video/src/vision-clip-timeline.mjs",
		"workers/ai-image-video/src/comfy-jobs.mjs",
		"workers/ai-image-video/src/blender-spawn.mjs",
	]) {
		const s = src(p);
		const spawns = (s.match(/const child = spawn(?:Ffprobe)?\(/g) ?? []).length;
		assert.equal((s.match(/trackChild\(child\);/g) ?? []).length, spawns, `${p}: every spawn is tracked`);
	}
	for (const p of ["workers/ai-image-video/src/vision-job.mjs", "workers/ai-image-video/src/qc-job.mjs", "workers/ai-image-video/src/vision-clip-timeline.mjs"]) {
		assert.ok((src(p).match(/throwIfJobCancelled\(\);/g) ?? []).length >= 2, `${p}: steps check the cancel`);
	}

	// The module itself, against a real child.
	const { runWithJobCancel, trackChild, cancelJob, throwIfJobCancelled, onJobCancel, isJobCancelledError, jobSignal, _resetJobCancelForTests } =
		await import("../workers/ai-image-video/src/job-cancel.mjs");
	_resetJobCancelForTests();
	const { spawn } = await import("node:child_process");
	let hooks = 0;
	const out = await runWithJobCancel("job-1", async () => {
		const child = trackChild(spawn("sleep", ["30"]));
		onJobCancel(() => {
			hooks += 1;
		});
		const signal = jobSignal();
		assert.ok(signal && !signal.aborted);
		setTimeout(() => assert.equal(cancelJob("job-1"), true), 50);
		const ended = await new Promise<string | number | null>((resolve) => child.on("exit", (code: number | null, sig: string | null) => resolve(sig ?? code)));
		let thrown: unknown = null;
		try {
			throwIfJobCancelled();
		} catch (e) {
			thrown = e;
		}
		return { ended, aborted: signal?.aborted, thrown };
	});
	assert.equal(out.ended, "SIGKILL");
	assert.equal(out.aborted, true);
	assert.equal(hooks, 1);
	assert.ok(isJobCancelledError(out.thrown));
	assert.equal(jobSignal(), null, "outside a job there is no signal");
	assert.equal(cancelJob("job-1"), false, "a finished job is forgotten");
});
