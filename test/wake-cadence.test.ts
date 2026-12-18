/**
 * The poll loop a machine runs and the site can wake
 * (workers/ai-image-video/src/wake-cadence.mjs), used by the box controller
 * and the AWS panel. A machine hears of work from its own polls and from the
 * site's POST /control/wake; it opens no socket to the site or to Supabase.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { websocketFlags } from "../workers/ai-image-video/src/comfy-ws.mjs";
import { createWakeableLoop } from "../workers/ai-image-video/src/wake-cadence.mjs";

function fakeTimers() {
	let t = 0;
	let seq = 0;
	const timers = new Map<number, { at: number; fn: () => void }>();
	return {
		now: () => t,
		setTimeout: ((fn: () => void, ms: number) => {
			const id = ++seq;
			timers.set(id, { at: t + Math.max(0, ms), fn });
			return id;
		}) as unknown as typeof setTimeout,
		clearTimeout: ((id: number) => {
			timers.delete(id);
		}) as unknown as typeof clearTimeout,
		pendingAt: () => [...timers.values()].map((x) => x.at).sort((a, b) => a - b),
		async advance(ms: number) {
			const end = t + ms;
			for (;;) {
				for (let i = 0; i < 10; i++) await Promise.resolve();
				const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
				if (!next || next[1].at > end) break;
				timers.delete(next[0]);
				t = next[1].at;
				next[1].fn();
				for (let i = 0; i < 10; i++) await Promise.resolve();
			}
			t = end;
			for (let i = 0; i < 10; i++) await Promise.resolve();
		},
	};
}

test("machine: a wake pulls the next poll forward, at most one a second", async () => {
	const clock = fakeTimers();
	const runs: number[] = [];
	const loop = createWakeableLoop({
		run: async () => {
			runs.push(clock.now());
		},
		delay: () => 300_000,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		now: clock.now,
	});
	loop.start(15_000);
	await clock.advance(15_000);
	assert.deepEqual(runs, [15_000]);
	await clock.advance(10_000);
	loop.wake();
	await clock.advance(0);
	assert.deepEqual(runs, [15_000, 25_000]);
	loop.wake();
	loop.wake();
	await clock.advance(500);
	assert.deepEqual(runs, [15_000, 25_000], "the gap holds the second wake");
	await clock.advance(500);
	assert.deepEqual(runs, [15_000, 25_000, 26_000]);
	await clock.advance(300_000);
	assert.deepEqual(runs, [15_000, 25_000, 26_000, 326_000]);
	loop.stop();
	await clock.advance(1_000_000);
	assert.equal(runs.length, 4);
});

test("machine: a wake during a poll, or while its delay is worked out, runs one more", async () => {
	const clock = fakeTimers();
	const runs: number[] = [];
	let release: () => void = () => {};
	let releaseDelay: (ms: number) => void = () => {};
	let n = 0;
	const loop = createWakeableLoop({
		run: () => {
			runs.push(clock.now());
			n++;
			if (n === 1)
				return new Promise<void>((r) => {
					release = r;
				});
			return Promise.resolve();
		},
		delay: () =>
			n === 2
				? new Promise<number>((r) => {
						releaseDelay = r;
					})
				: 300_000,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		now: clock.now,
	});
	loop.start(0);
	await clock.advance(0);
	assert.equal(runs.length, 1);
	loop.wake();
	await clock.advance(5_000);
	release();
	await clock.advance(0);
	assert.equal(runs.length, 2, "the wake during the first poll ran a second");
	loop.wake();
	releaseDelay(300_000);
	await clock.advance(1_000);
	assert.equal(runs.length, 3, "the wake while the delay was pending was kept");
	loop.stop();
});

test("machine: the Node 20 WebSocket flag, for ComfyUI's progress socket and the panel's Chrome session", () => {
	const allowed = new Set(["--experimental-websocket"]);
	assert.deepEqual(websocketFlags(false, allowed), ["--experimental-websocket"]);
	assert.deepEqual(websocketFlags(true, allowed), []);
	assert.deepEqual(websocketFlags(false, new Set()), []);
	assert.match(readFileSync("workers/ai-image-video/src/boot.mjs", "utf8"), /spawn\(process\.execPath, \[\.\.\.websocketFlags\(\), ENTRY\]/);
	assert.match(readFileSync("workers/aws/ai-image-video/panel.Dockerfile", "utf8"), /^ENV NODE_OPTIONS=--experimental-websocket$/m);
});

test("machine: the controller and the AWS panel poll on their own interval, and a wake pulls the poll forward", () => {
	const controller = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");
	assert.match(controller, /drainLoop = createWakeableLoop\(/);
	assert.match(controller, /delay: \(\) => busyDrainIntervalMs\(pool\)/);
	assert.match(controller, /onControlWake\(\(\) => drainLoop\?\.wake\(\)\)/);
	assert.match(controller, /\}, config\.heartbeatMs\);/);
	const panel = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(panel, /const ACCOUNT_POLL_MS = 15_000;/);
	assert.match(panel, /delay: \(\) => ACCOUNT_POLL_MS/);
	assert.equal((panel.match(/running = false;\n\t*setTimeout\(pump, 50\);\n\t*wakeAccountJobs\(\);/g) ?? []).length, 2, "a finished job polls at once");
});

test("no machine opens a Realtime socket, and no reply names one", () => {
	assert.equal(existsSync("workers/ai-image-video/src/lane-wake.mjs"), false);
	assert.equal(existsSync("lib/fleet/wake-cadence.ts"), false);
	for (const file of [
		"workers/ai-image-video/src/wake-cadence.mjs",
		"workers/ai-image-video/src/controller.mjs",
		"workers/ai-image-video/src/salad-job-loop.mjs",
		"workers/ai-image-video/src/claim-v2-client.mjs",
		"workers/gpu-panel/gpu-panel.mjs",
		"desktop/src/comfy-fleet.ts",
	]) {
		assert.doesNotMatch(readFileSync(file, "utf8"), /realtime\/v1|phx_join|lane-wake/i, file);
	}
	assert.doesNotMatch(readFileSync("workers/ai-image-video/src/wake-cadence.mjs", "utf8"), /^import /m, "the panel image copies it alone");
	const pending = readFileSync("app/api/worker/pending/route.ts", "utf8");
	assert.doesNotMatch(pending, /\bpoll:/);
	for (const file of ["lib/fleet/claim-v2.ts", "lib/fleet/claim-v2-flags.ts", "app/api/worker/claim/route.ts"]) {
		assert.doesNotMatch(readFileSync(file, "utf8"), /\bwake:|realtime/i, file);
	}
});
