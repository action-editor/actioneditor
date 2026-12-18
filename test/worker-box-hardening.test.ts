/**
 * worker-box-hardening.test.ts — What a worker box accepts from the server and
 * from a job, decided from the box's own environment.
 *
 * - box-guards.mjs: constant-time token checks, Chrome certificate errors only
 *   for a loopback app, job URLs to public hosts only (redirects too), job files
 *   only inside the worker's own job folders, Comfy input names inside Comfy's.
 * - The boot scripts have no built-in model mirror and skip it when unset.
 * - Tokens a box mints carry the purpose the app's /worker/authorize requires.
 * - No operator site as a run-time default in the Space entry or the GPU panel.
 */

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	allowLocalRefFile,
	assertSafeComfyInputName,
	checkRefUrl,
	chromeIgnoreHttpsErrors,
	guardedFetch,
	isAllowedLocalRef,
	isPrivateHost,
	isSafeComfyInputName,
	safeTokenEqual,
	safeTokenIn,
} from "../workers/ai-image-video/src/box-guards.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("tokens compare in constant time and an unset secret never matches", () => {
	assert.equal(safeTokenEqual("abc", "abc"), true);
	assert.equal(safeTokenEqual("abc", "abd"), false);
	assert.equal(safeTokenEqual("abc", "abcd"), false);
	assert.equal(safeTokenEqual("", ""), false);
	assert.equal(safeTokenEqual("x", ""), false);
	assert.equal(safeTokenEqual(null as unknown as string, "x"), false);
	assert.equal(safeTokenIn("k2", ["k1", "k2"]), true);
	assert.equal(safeTokenIn("k3", ["k1", "k2"]), false);
	assert.equal(safeTokenIn("", [""]), false);
});

test("the box's HTTP routes and the vision server compare tokens through safeTokenEqual", () => {
	const rest = read("workers/ai-image-video/src/rest.mjs");
	assert.match(rest, /safeTokenEqual\(bearer\(req\), config\.controlToken\)/);
	assert.match(rest, /safeTokenIn\(key, config\.restApiKeys\)/);
	assert.doesNotMatch(rest, /bearer\(req\) !== config\.controlToken/);
	assert.doesNotMatch(rest, /restApiKeys\.includes\(key\)/);
	const vision = read("workers/vision/src/server.mjs");
	assert.match(vision, /safeTokenEqual\(m\[1\], config\.controlToken\)/);
	assert.doesNotMatch(vision, /m\[1\] === config\.controlToken/);
	assert.match(read("workers/browser-editor-modal/app.py"), /hmac\.compare_digest\(/);
	assert.match(read("workers/browser-editor-space/node-direct/editor-tab.ts"), /sameSecret\(m\[2\], this\.inputToken\)/);
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /function safeEqual\(a, b\) \{\n\tconst left = createHash\("sha256"\)/);
});

test("Chrome ignores certificate errors only when the app is on this machine", () => {
	assert.equal(chromeIgnoreHttpsErrors("https://www.example.com"), false);
	assert.equal(chromeIgnoreHttpsErrors(""), false);
	assert.equal(chromeIgnoreHttpsErrors("not a url"), false);
	assert.equal(chromeIgnoreHttpsErrors("https://localhost:3000"), true);
	assert.equal(chromeIgnoreHttpsErrors("https://127.0.0.1:3443"), true);
	assert.equal(chromeIgnoreHttpsErrors("https://[::1]:3443"), true);
	for (const file of [
		"workers/ai-image-video/src/context-pool.mjs",
		"workers/ai-image-video/scripts/prewarm.mjs",
		"workers/ai-image-video/scripts/spike-webgpu.mjs",
	]) {
		const text = read(file);
		assert.doesNotMatch(text, /ignoreHTTPSErrors:\s*true/, file);
		assert.match(text, /ignoreHTTPSErrors: chromeIgnoreHttpsErrors\(config\.appBaseUrl\)/, file);
	}
});

test("private and metadata hosts are recognised", () => {
	for (const h of ["localhost", "a.localhost", "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "[::1]", "fd00::1", "fe80::1", "metadata.google.internal", "box.local", "::ffff:127.0.0.1", ""]) {
		assert.equal(isPrivateHost(h), true, h);
	}
	for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "api.supabase.co", "2606:4700::1"]) {
		assert.equal(isPrivateHost(h), false, h);
	}
});

test("a job URL must be http(s) on a public host unless the app itself is local", () => {
	const prod = { WORKER_APP_BASE_URL: "https://app.example.com" };
	assert.equal(checkRefUrl("https://cdn.example.org/a.png", prod).ok, true);
	assert.equal(checkRefUrl("http://169.254.169.254/latest/meta-data/", prod).ok, false);
	assert.equal(checkRefUrl("http://127.0.0.1:8188/view?filename=x.png&type=output", prod).ok, false);
	assert.equal(checkRefUrl("http://localhost:3000/control/recycle", prod).ok, false);
	assert.equal(checkRefUrl("file:///etc/passwd", prod).ok, false);
	assert.equal(checkRefUrl("https://user:pw@cdn.example.org/a.png", prod).ok, false);
	assert.equal(checkRefUrl("/tmp/x.png", prod).ok, false);
	// The app's own host, an allowed host, and local development.
	assert.equal(checkRefUrl("https://app.example.com/api/x", prod).ok, true);
	assert.equal(checkRefUrl("http://10.0.0.5/x.png", { ...prod, WORKER_REF_ALLOW_HOSTS: "10.0.0.5" }).ok, true);
	assert.equal(checkRefUrl("http://127.0.0.1:54321/storage/x.png", { WORKER_APP_BASE_URL: "http://localhost:3000" }).ok, true);
});

test("guardedFetch checks every redirect", async () => {
	const env = { WORKER_APP_BASE_URL: "https://app.example.com" };
	const seen: string[] = [];
	const hops: Record<string, Response> = {
		"https://a.example.org/1": new Response(null, { status: 302, headers: { location: "https://b.example.org/2" } }),
		"https://b.example.org/2": new Response("ok", { status: 200 }),
		"https://c.example.org/bad": new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }),
	};
	const fetchImpl = (async (url: string, init: RequestInit) => {
		assert.equal(init.redirect, "manual");
		seen.push(url);
		const res = hops[url];
		if (!res) throw new Error(`unexpected ${url}`);
		return res;
	}) as unknown as typeof fetch;
	const ok = await guardedFetch("https://a.example.org/1", {}, { env, fetchImpl });
	assert.equal(await ok.text(), "ok");
	assert.deepEqual(seen, ["https://a.example.org/1", "https://b.example.org/2"]);
	await assert.rejects(guardedFetch("https://c.example.org/bad", {}, { env, fetchImpl }), /refused a job URL/);
	await assert.rejects(guardedFetch("http://127.0.0.1:8188/view", {}, { env, fetchImpl }), /refused a job URL/);
});

test("a job may name only files in the worker's own job folders", () => {
	const env = {} as NodeJS.ProcessEnv;
	const jobDir = mkdtempSync(join(tmpdir(), "openreel-hardening-"));
	const otherDir = mkdtempSync(join(tmpdir(), "elsewhere-hardening-"));
	try {
		const still = join(jobDir, "left.png");
		writeFileSync(still, "png");
		const secret = join(otherDir, "secret.txt");
		writeFileSync(secret, "s");
		assert.equal(isAllowedLocalRef(still, env), true);
		assert.equal(isAllowedLocalRef(jobDir, env), false, "the folder itself is not a file a job names");
		assert.equal(isAllowedLocalRef(secret, env), false);
		assert.equal(isAllowedLocalRef("/etc/passwd", env), false);
		assert.equal(isAllowedLocalRef("/proc/self/environ", env), false);
		assert.equal(isAllowedLocalRef(join(jobDir, "..", "..", "etc", "passwd"), env), false);
		assert.equal(isAllowedLocalRef("relative.png", env), false);
		assert.equal(isAllowedLocalRef(join(jobDir, "missing.png"), env), false);
		// A link out of a job folder is followed and refused.
		const link = join(jobDir, "link.png");
		symlinkSync(secret, link);
		assert.equal(isAllowedLocalRef(link, env), false);
		// An extra root from the box's env, and a file the worker wrote itself.
		assert.equal(isAllowedLocalRef(secret, { WORKER_LOCAL_REF_ROOTS: otherDir }), true);
		const written = join(otherDir, "written.png");
		writeFileSync(written, "png");
		assert.equal(isAllowedLocalRef(written, env), false);
		allowLocalRefFile(written);
		assert.equal(isAllowedLocalRef(written, env), true);
	} finally {
		rmSync(jobDir, { recursive: true, force: true });
		rmSync(otherDir, { recursive: true, force: true });
	}
});

test("the GPU panel's job and output folders are allowed on the panel only", () => {
	const data = mkdtempSync(join(tmpdir(), "panel-data-"));
	try {
		mkdirSync(join(data, "jobs", "j1"), { recursive: true });
		const upload = join(data, "jobs", "j1", "image.png");
		writeFileSync(upload, "png");
		writeFileSync(join(data, "worker.env"), "SALAD_CONTROL_TOKEN=x");
		assert.equal(isAllowedLocalRef(upload, {}), false);
		const panel = { EC_PANEL_DIR: data, COMFY_DIR: join(data, "comfy") };
		assert.equal(isAllowedLocalRef(upload, panel), true);
		assert.equal(isAllowedLocalRef(join(data, "worker.env"), panel), false, "the link file stays private");
	} finally {
		rmSync(data, { recursive: true, force: true });
	}
});

test("Comfy input names stay inside Comfy's input folder", () => {
	assert.equal(isSafeComfyInputName("input-1.png"), true);
	assert.equal(isSafeComfyInputName("sub/ref1.png"), true);
	for (const bad of ["../output/x.png", "a/../../x.png", "/etc/passwd", "C:\\x.png", "", "a\0b"]) {
		assert.equal(isSafeComfyInputName(bad), false, bad);
	}
	assert.throws(() => assertSafeComfyInputName("../x.png"), /outside the input folder/);
});

test("job pictures go through the guards on every reader", () => {
	const runtime = read("workers/ai-image-video/src/comfy-runtime.mjs");
	assert.match(runtime, /const res = await guardedFetch\(src\);/);
	assert.match(runtime, /assertAllowedLocalRef\(src\);/);
	assert.match(runtime, /allowLocalRefFile\(path\);/);
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.doesNotMatch(jobs, /readFile\(join\(comfyInputDir\(\), image\)\)/);
	assert.match(read("workers/ai-image-video/src/interview-job.mjs"), /readFile\(assertAllowedLocalRef\(ref\)\)/);
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /res = await guardedFetch\(url, \{ signal: AbortSignal\.timeout\(60_000\) \}\);/);
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /if \(local\) return readFileSync\(assertAllowedLocalRef\(local\)\);/);
	assert.match(panel, /const res = await guardedFetch\(url\);/);
	assert.match(panel, /allowLocalRefRoots\(\[/);
});

test("the boot scripts carry no operator mirror and skip the mirror when unset", () => {
	const payload = read("workers/ai-image-video/scripts/load-after-boot.sh");
	const stage = read("workers/ai-image-video/scripts/stage-nvidia-gl.sh");
	for (const [name, text] of [["load-after-boot.sh", payload], ["stage-nvidia-gl.sh", stage]] as const) {
		assert.ok(!/supabase\.co/.test(text), `${name} names a Supabase project`);
	}
	assert.match(payload, /^export HF_MIRROR_BASE="\$\{HF_MIRROR_BASE:-\}"$/m);
	assert.match(payload, /\[ -n "\$HF_MIRROR_BASE" \]/);
	assert.match(stage, /^MIRROR="\$\{HF_MIRROR_BASE:-\}"$/m);
	assert.match(stage, /\{ \[ -n "\$MIRROR" \] && fetch_run "\$\{MIRROR\}\/nvidia\/driver/);
	// Nothing else a box runs names a Supabase project either.
	for (const file of ["workers/gpu-panel/bootstrap-gpu.sh", "workers/vision/Dockerfile", "workers/browser-editor/Dockerfile", "workers/ai-image-video/Dockerfile"]) {
		assert.ok(!/supabase\.co/.test(read(file)), file);
	}
});

test("the box's own worker token says what it is for, in the format the app verifies", async () => {
	process.env.WORKER_TOKEN_SECRET = "test-secret";
	process.env.WORKER_INSTANCE_ID = "clore-test-1";
	const { mintWorkerToken, WORKER_AUTHORIZE_PURPOSE } = await import("../workers/ai-image-video/src/worker-token.mjs");
	const { config } = await import("../workers/ai-image-video/src/config.mjs");
	const saved = config.workerTokenSecret;
	config.workerTokenSecret = "test-secret";
	try {
		const token = mintWorkerToken({ userId: "u1", pipelineId: "p1" });
		const [body, sig] = token.split(".");
		assert.equal(sig, createHmac("sha256", "test-secret").update(body).digest("base64url"));
		const claims = JSON.parse(Buffer.from(body, "base64url").toString());
		assert.equal(claims.purpose, "worker-authorize");
		assert.equal(WORKER_AUTHORIZE_PURPOSE, "worker-authorize");
		assert.equal(claims.instanceId, "clore-test-1");
		assert.equal(claims.userId, "u1");
		const without = JSON.parse(
			Buffer.from(mintWorkerToken({ userId: "u1", instanceId: null }).split(".")[0], "base64url").toString(),
		);
		assert.equal("instanceId" in without, false);
		// The app's verifier accepts it (purpose and machine claim are what it checks).
		const { verifyWorkerToken } = await import("../lib/mcp/worker-auth");
		const verified = verifyWorkerToken(mintWorkerToken({ userId: "u1", instanceId: null }));
		assert.equal(verified?.userId, "u1");
	} finally {
		config.workerTokenSecret = saved;
		delete process.env.WORKER_INSTANCE_ID;
		delete process.env.WORKER_TOKEN_SECRET;
	}
});

test("no operator site is a run-time default for an own-cloud box or the GPU panel", () => {
	const entry = read("workers/browser-editor-space/entry.sh");
	assert.match(entry, /^app="\$\{AE_APP_URL:-\}"$/m);
	assert.doesNotMatch(entry, /AE_APP_URL:-https/);
	const space = read("workers/browser-editor-space/Dockerfile");
	assert.match(space, /^ARG BASE_IMAGE$/m);
	assert.match(space, /^ARG AE_APP_URL=""\nENV AE_APP_URL=\$\{AE_APP_URL\}$/m);
	const workflow = read(".github/workflows/build-browser-editor-space.yml");
	assert.match(workflow, /AE_APP_URL=\$\{\{ vars\.AE_APP_URL \|\|/);
	const panel = read("workers/gpu-panel/gpu-panel.mjs");
	assert.match(panel, /const APP_ORIGIN = \(process\.env\.EC_APP_ORIGIN \|\| ""\)/);
	const connections = read("workers/gpu-panel/connections.mjs");
	assert.doesNotMatch(connections, /EC_ACTION_EDITOR_ORIGIN \|\| "https/);
	assert.match(read("workers/aws/ai-image-video/panel.Dockerfile"), /^ARG EC_APP_ORIGIN=""\nENV EC_APP_ORIGIN=\$\{EC_APP_ORIGIN\}$/m);
	assert.match(read("workers/aws/ai-image-video/build-ami.sh"), /--build-arg EC_APP_ORIGIN="\$EC_APP_ORIGIN"/);
	assert.match(read("workers/gpu-panel/on_start.sh"), /^APP="\$\{WORKER_APP_BASE_URL:-\}"$/m);
});

test("the GPU panel's sign-in refuses clearly without a site", async () => {
	const { createConnections, actionEditorOrigin } = await import("../workers/gpu-panel/connections.mjs");
	assert.equal(actionEditorOrigin({}), "");
	assert.equal(actionEditorOrigin({ EC_APP_ORIGIN: "https://ae.example.com/" }), "https://ae.example.com");
	const dir = mkdtempSync(join(tmpdir(), "panel-conn-"));
	try {
		const calls: string[] = [];
		const fetchImpl = (async (url: string) => {
			calls.push(url);
			return Response.json({ client_id: "c1" }, { status: 201 });
		}) as unknown as typeof fetch;
		const none = createConnections(dir, { fetchImpl, origin: "" });
		await assert.rejects(none.actionEditorStart("https://1.2.3.4/cb"), /no Action Editor site set/);
		assert.equal(calls.length, 0);
		const set = createConnections(dir, { fetchImpl, origin: "https://ae.example.com" });
		const url = await set.actionEditorStart("https://1.2.3.4/cb");
		assert.match(String(url), /^https:\/\/ae\.example\.com\/api\/oauth\/authorize\?/);
		assert.deepEqual(calls, ["https://ae.example.com/api/oauth/register"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
