import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	PAYLOAD_BACKOFF_MS,
	PAYLOAD_VERIFY_MS,
	familyLoadsPayload,
	getImagePayloadStatus,
	payloadBackoffMs,
	resetImagePayloadForTests,
	startImagePayload,
} from "../workers/ai-image-video/src/image-payload.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("load-after-boot stops a parentless loader and its children, and nothing else", async (t) => {
	const script = read("workers/ai-image-video/scripts/load-after-boot.sh");
	const start = script.indexOf("stop_tree() {");
	const end = script.indexOf("\nstop_orphan_loaders\n");
	assert.ok(start > 0 && end > start, "the takeover block is in the script");
	assert.ok(end < script.indexOf('stamp="${WORKER_PAYLOAD_STAMP:-/var/lib/openreel/image-payload.json}"'), "it runs before the stamp check");

	const dir = mkdtempSync(join(tmpdir(), "orphan-loader-"));
	const pids = join(dir, "pids");
	// A stand-in loader with a child, the shape of bash running fetch-models.
	const loader = join(dir, "load-after-boot.sh");
	writeFileSync(loader, `#!/bin/bash\nsleep 60 &\necho "$$ $!" >> "$1"\nwait\n`);
	const takeover = join(dir, "takeover.sh");
	writeFileSync(takeover, `#!/bin/bash\nset -euo pipefail\n${script.slice(start, end)}\nstop_orphan_loaders\n`);

	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const parentOf = (pid: number) => execSync(`ps -o ppid= -p ${pid}`).toString().trim();
	const waitFor = async (ok: () => boolean) => {
		for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
		return ok();
	};
	const readPids = () =>
		existsSync(pids)
			? readFileSync(pids, "utf8").trim().split("\n").map((l) => l.split(" ").map(Number))
			: [];

	// The shell that starts it exits at once, which leaves the loader parentless.
	execSync(`nohup bash "${loader}" "${pids}" >/dev/null 2>&1 &`, { shell: "/bin/bash", stdio: "ignore" });
	assert.ok(await waitFor(() => readPids().length === 1), "the orphan started");
	const [orphan, orphanKid] = readPids()[0];
	// A loader whose parent is alive: the controller's own run.
	const supervised = spawn("bash", [loader, pids], { stdio: "ignore" });
	assert.ok(await waitFor(() => readPids().length === 2), "the supervised loader started");
	const [, supervisedKid] = readPids()[1];
	t.after(() => {
		for (const pid of [orphan, orphanKid, supervised.pid as number, supervisedKid]) {
			try {
				process.kill(pid);
			} catch {}
		}
		rmSync(dir, { recursive: true, force: true });
	});

	// Linux hands an orphan to the nearest subreaper, which is not init on every host.
	if (parentOf(orphan) !== "1") {
		t.skip(`this host reparents orphans to ${parentOf(orphan)}, not init`);
		return;
	}
	const out = execSync(`bash "${takeover}"`).toString();
	assert.match(out, new RegExp(`stopping leftover loader ${orphan}\\b`));
	assert.ok(await waitFor(() => !alive(orphan)), "the orphan is gone");
	assert.ok(await waitFor(() => !alive(orphanKid)), "and so is its download");
	assert.ok(alive(supervised.pid as number), "a loader with a live parent keeps running");
	assert.ok(alive(supervisedKid));
});

test("fetch-models rides the runtime pack and writes through saveAtomically", () => {
	const fetcher = read("workers/ai-image-video/scripts/fetch-models.mjs");
	assert.match(fetcher, /saveAtomically\(Readable\.fromWeb\(res\.body\), dest, size\)/);
	assert.doesNotMatch(fetcher, /createWriteStream/);
	assert.match(read("workers/ai-image-video/src/runtime-pack.mjs"), /n === "scripts\/fetch-models\.mjs"/);
	assert.match(read("lib/fleet/worker-runtime-pack.ts"), /n === "scripts\/fetch-models\.mjs"/);
	assert.match(read(".github/workflows/build-ai-image-video.yml"), /- "!workers\/ai-image-video\/scripts\/fetch-models\.mjs"/);
	assert.doesNotMatch(read(".github/workflows/build-browser-editor.yml"), /^\s*- "workers\/ai-image-video\/scripts\/fetch-models\.mjs"/m);
});

/** Fake timers: every scheduled callback waits in a queue until the test fires it. */
function harness(opts: { missing?: () => string[]; exists?: boolean } = {}) {
	let now = 1_000_000;
	const timers: Array<{ fn: () => void; at: number; id: number }> = [];
	let nextId = 1;
	const spawned: Array<{ env: Record<string, string | undefined>; proc: EventEmitter }> = [];
	const logs: string[] = [];
	resetImagePayloadForTests({
		spawn: (_script: string, env: Record<string, string | undefined>) => {
			const proc = new EventEmitter();
			spawned.push({ env, proc });
			return proc;
		},
		exists: () => opts.exists ?? true,
		missingFiles: () => (opts.missing ? opts.missing() : []),
		setTimeout: (fn: () => void, ms: number) => {
			const id = nextId++;
			timers.push({ fn, at: now + ms, id });
			return id;
		},
		clearTimeout: (id: number) => {
			const i = timers.findIndex((t) => t.id === id);
			if (i >= 0) timers.splice(i, 1);
		},
		now: () => now,
		log: (...a: unknown[]) => logs.push(String(a[0])),
		warn: (...a: unknown[]) => logs.push(String(a[0])),
	});
	return {
		spawned,
		logs,
		timers,
		exit(code: number) {
			const last = spawned[spawned.length - 1];
			last.proc.emit("exit", code);
		},
		/** Fire the next timer and move the clock to it. */
		tick() {
			timers.sort((a, b) => a.at - b.at);
			const t = timers.shift();
			if (!t) throw new Error("no timer pending");
			now = t.at;
			t.fn();
			return t;
		},
		advance(ms: number) {
			now += ms;
		},
		get now() {
			return now;
		},
	};
}

test("backoff: 60 s, 2 min, 5 min, then 10 min for good", () => {
	assert.deepEqual(PAYLOAD_BACKOFF_MS, [60_000, 120_000, 300_000, 600_000]);
	assert.equal(payloadBackoffMs(1), 60_000);
	assert.equal(payloadBackoffMs(2), 120_000);
	assert.equal(payloadBackoffMs(3), 300_000);
	assert.equal(payloadBackoffMs(4), 600_000);
	assert.equal(payloadBackoffMs(9), 600_000);
	assert.equal(payloadBackoffMs(0), 60_000);
	assert.equal(PAYLOAD_VERIFY_MS, 600_000);
	assert.equal(familyLoadsPayload("browser-editor"), true);
	assert.equal(familyLoadsPayload("vision"), true);
	assert.equal(familyLoadsPayload("ai-image-video"), false);
	assert.equal(familyLoadsPayload("transcribe"), false);
	assert.equal(familyLoadsPayload(null), false);
});

test("a family that does not load weights is n/a and spawns nothing", () => {
	const h = harness();
	const s = startImagePayload({ family: "ai-image-video", tier: null, root: "/app", env: {} });
	assert.equal(s.state, "n/a");
	assert.equal(h.spawned.length, 0);
	assert.equal(h.timers.length, 0);
	resetImagePayloadForTests();
});

test("a failed run is retried with backoff until it exits 0, then verified every 10 minutes", () => {
	const h = harness();
	const s = startImagePayload({ family: "browser-editor", tier: "qwen4b", root: "/app", env: { PATH: "/bin" } });
	assert.equal(s.state, "loading");
	assert.equal(h.spawned.length, 1);
	assert.equal(h.spawned[0].env.WORKER_IMAGE_FAMILY, "browser-editor");
	assert.equal(h.spawned[0].env.WORKER_LLM_TIER, "qwen4b");
	assert.equal(h.spawned[0].env.PATH, "/bin");

	h.exit(1);
	let st = getImagePayloadStatus();
	assert.equal(st.state, "retrying");
	assert.equal(st.attempt, 1);
	assert.equal(st.lastCode, 1);
	assert.equal(st.nextRetryAt, h.now + 60_000);
	assert.equal(h.spawned.length, 1, "nothing runs before the backoff elapses");

	const first = h.tick();
	assert.equal(first.at - (h.now - 60_000), 60_000);
	assert.equal(h.spawned.length, 2, "the retry ran");
	h.exit(2);
	st = getImagePayloadStatus();
	assert.equal(st.attempt, 2);
	assert.equal(st.nextRetryAt, h.now + 120_000);
	h.tick();
	h.exit(1);
	assert.equal(getImagePayloadStatus().nextRetryAt, h.now + 300_000);
	h.tick();
	h.exit(1);
	assert.equal(getImagePayloadStatus().nextRetryAt, h.now + 600_000);
	h.tick();
	h.exit(1);
	assert.equal(getImagePayloadStatus().nextRetryAt, h.now + 600_000, "the last step repeats");
	h.tick();
	assert.equal(h.spawned.length, 6);

	h.exit(0);
	st = getImagePayloadStatus();
	assert.equal(st.state, "ready");
	assert.equal(st.attempt, 0);
	assert.equal(st.lastError, null);
	assert.equal(st.nextRetryAt, null);
	assert.equal(h.timers.length, 1, "one verify timer");
	assert.equal(h.timers[0].at, h.now + PAYLOAD_VERIFY_MS);
	// Nothing missing: the verify re-arms and does not run the script.
	h.tick();
	assert.equal(h.spawned.length, 6);
	assert.equal(h.timers.length, 1);
	resetImagePayloadForTests();
});

test("a file that goes missing after a good load runs the script again", () => {
	let gone: string[] = [];
	const h = harness({ missing: () => gone });
	startImagePayload({ family: "browser-editor", tier: "qwen9b", root: "/app", env: {} });
	h.exit(0);
	assert.equal(getImagePayloadStatus().state, "ready");
	gone = ["mlc-wasm/Qwen3.5-9B-q4f16_1_cs1k-webgpu.wasm"];
	h.tick();
	assert.equal(h.spawned.length, 2, "the verify noticed and re-ran");
	assert.equal(getImagePayloadStatus().state, "loading");
	assert.deepEqual(getImagePayloadStatus().missing, gone);
	// The script exits 0 but the file is still missing: a stamp is not trusted.
	h.exit(0);
	const st = getImagePayloadStatus();
	assert.equal(st.state, "retrying");
	assert.equal(st.attempt, 1);
	assert.match(String(st.lastError), /1 file\(s\) missing/);
	gone = [];
	h.tick();
	h.exit(0);
	assert.equal(getImagePayloadStatus().state, "ready");
	resetImagePayloadForTests();
});

test("a call during a run queues one more run, and a new call cancels a pending backoff", () => {
	const h = harness();
	startImagePayload({ family: "browser-editor", tier: "gemma270m", root: "/app", env: {} });
	// The tier probe upgraded the box while the Gemma load was still running.
	startImagePayload({ family: "browser-editor", tier: "qwen9b", root: "/app", env: {} });
	assert.equal(h.spawned.length, 1, "one run at a time");
	h.exit(0);
	assert.equal(h.spawned.length, 2, "the queued run started when the first ended");
	assert.equal(h.spawned[1].env.WORKER_LLM_TIER, "qwen9b", "the queued run uses the latest tier");
	h.exit(1);
	assert.equal(getImagePayloadStatus().state, "retrying");
	assert.equal(h.timers.length, 1);
	startImagePayload({ family: "browser-editor", tier: "qwen9b", root: "/app", env: {} });
	assert.equal(h.spawned.length, 3, "a fresh request does not wait out the backoff");
	assert.equal(h.timers.length, 0, "the pending retry was cancelled");
	assert.equal(getImagePayloadStatus().nextRetryAt, null);
	resetImagePayloadForTests();
});

test("a missing script is retried too, and the vision family passes no tier", () => {
	const h = harness({ exists: false });
	const s = startImagePayload({ family: "vision", tier: "qwen9b", root: "/app", env: {} });
	assert.equal(s.state, "retrying");
	assert.equal(s.tier, null, "the vision image has no language tier");
	assert.match(String(s.lastError), /missing \/app\/scripts\/load-after-boot\.sh/);
	assert.equal(h.spawned.length, 0);
	assert.equal(h.timers.length, 1);
	resetImagePayloadForTests();
});

test("the controller, readiness and the pack use the loop", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /import \{ startImagePayload as startImagePayloadLoop \} from "\.\/image-payload\.mjs";/);
	assert.match(controller, /return startImagePayloadLoop\(\{ family: config\.family, tier: config\.llmTier \}\);/);
	assert.doesNotMatch(controller, /spawn\("bash", \[script\]/);
	assert.match(controller, /void probeEditorTier\("boot"\)\.then\(\(\) => startImagePayload\(\)\);/);
	assert.match(controller, /if \(tier !== before\) startImagePayload\(\);/);
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /payload: getImagePayloadStatus\(\),/);
	assert.match(rest, /vulkan: nvidiaGlStatus\(\),/);
	const gl = read("workers/ai-image-video/src/nvidia-gl-install.mjs");
	assert.match(gl, /export const RETRY_COOLDOWN_MS = 3 \* 60 \* 1000;/);
	assert.match(gl, /export function nvidiaGlStatus\(\)/);
	const stage = read("workers/ai-image-video/scripts/stage-nvidia-gl.sh");
	const mirrorAt = stage.indexOf("/nvidia/driver/resolve/main/");
	const nvidiaAt = stage.indexOf("us.download.nvidia.com");
	assert.ok(mirrorAt > 0 && nvidiaAt > mirrorAt, "the mirror is tried before nvidia.com");
	assert.match(stage, /--retry-all-errors --retry-delay 3 -C -/);
	const payload = read("workers/ai-image-video/scripts/load-after-boot.sh");
	assert.match(payload, /^retry\(\) \{/m);
	assert.match(payload, /retry 5 env MODEL_BAKE=core/);
	assert.match(payload, /retry 5 fetch_wasm Qwen3\.5-9B/);
	assert.match(payload, /retry 5 fetch_wasm Qwen3\.5-4B/);
	// The app's browser translation models; an image built before them has no install-translate.sh and keeps Argos.
	assert.match(payload, /if \[ -f scripts\/install-translate\.sh \]; then\n\t\tretry 5 bash scripts\/install-translate\.sh\n\telse\n\t\tretry 5 bash scripts\/install-argos\.sh\n\tfi/);
	assert.match(payload, /browserEditorMissingFiles\(process\.env\.HF_MODELS_DIR, \{ family: "browser-editor", tier: process\.env\.PAYLOAD_TIER \}\)/);
	assert.match(payload, /not stamping; still missing/);
	const stampAt = payload.indexOf('> "$stamp"');
	const checkAt = payload.indexOf("not stamping");
	assert.ok(checkAt > 0 && stampAt > checkAt, "the stamp is written after the check");
	const workflow = read(".github/workflows/mirror-nvidia-driver.yml");
	assert.match(workflow, /NVIDIA_DRIVER_VERSIONS/);
	assert.match(workflow, /nvidia\/driver\/resolve\/main\/\$\{name\}/);
	assert.match(workflow, /us\.download\.nvidia\.com\/XFree86\/Linux-x86_64\/\$\{ver\}\/\$\{name\}/);
	assert.match(workflow, /x-upsert: true/);
	assert.match(workflow, /cron: "17 6 \* \* 1"/);
	assert.doesNotMatch(workflow, /SUPABASE_SERVICE_ROLE_KEY=\S/, "the key is read from secrets only");
});
