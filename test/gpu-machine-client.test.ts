import { createRequire } from "node:module";
/**
 * The editor's "My GPU machine" client: address and key checks, the multipart form the
 * machine's POST /api/v1/jobs takes, polling, and downloading results with the key.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildJobForm,
  createMachineClient,
  isMachineKey,
  jobResultUrls,
  loadAccountMachine,
  loadMachineConfig,
  machineForJobs,
  machineForKind,
  routedMachine,
  nearestFrame,
  runMachineJob,
  sameMachineConfig,
  machineSynced,
  markMachineSynced,
  reconcileMachine,
  saveAccountMachine,
  missingField,
  normalizeMachineUrl,
  resultFileName,
  saveMachineConfig,
  waitForJob,
  type GpuMachineJob,
  type GpuMachineKind,
} from "../packages/actioneditor-editor/services/gpu-machine";
import { editorCatalog } from "../workers/gpu-panel/panel-host.mjs";
import { decryptMachineKey, encryptMachineKey, parseMachineConnection } from "../lib/gpu/machine-connection";
import { readFileSync } from "node:fs";
import { readSource } from "./helpers/read-source";

const require = createRequire(import.meta.url);

const KEY = "lg_0123456789abcdef0123";

test("addresses become https origins; http only for localhost", () => {
	assert.equal(normalizeMachineUrl("52.91.173.157"), "https://52.91.173.157");
	assert.equal(normalizeMachineUrl(" https://52.91.173.157/panel "), "https://52.91.173.157");
	assert.equal(normalizeMachineUrl("https://host.example:8443/"), "https://host.example:8443");
	assert.equal(normalizeMachineUrl("http://52.91.173.157"), null);
	assert.equal(normalizeMachineUrl("http://localhost:8787"), "http://localhost:8787");
	assert.equal(normalizeMachineUrl("javascript:alert(1)"), null);
	assert.equal(normalizeMachineUrl(""), null);
	assert.ok(isMachineKey(KEY));
	assert.ok(!isMachineKey("ec_abc"));
});

test("the address and key are kept in this browser only when both are valid", () => {
	const store = new Map<string, string>();
	const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
	saveMachineConfig({ url: "https://1.2.3.4", key: KEY }, storage);
	assert.deepEqual(loadMachineConfig(storage), { url: "https://1.2.3.4", key: KEY });
	store.set("ae-gpu-machine", JSON.stringify({ url: "http://1.2.3.4", key: KEY }));
	assert.equal(loadMachineConfig(storage), null);
	saveMachineConfig(null, storage);
	assert.equal(loadMachineConfig(storage), null);
});

// The real catalog the machine serves, from the panel's own JOBS shapes.
const catalog = editorCatalog(
	{
		txt2img: { label: "Text to Image", fields: ["prompt", "aspectRatio", "width", "height", "count", "removeBackground", "reference"] },
		image_edit: { label: "Edit Image", fields: ["prompt", "image", "images", "background", "aspectRatio", "width", "height", "backgroundMode", "removeBackground", "reference"] },
		i2v: { label: "Image to Video", fields: ["image", "endImage", "images", "motionPrompt", "durationSec", "aspectRatio", "width", "height", "backgroundMode"] },
		narrate: { label: "Narration", fields: ["text", "voice", "refAudio"] },
	},
	[["af_heart", "Heart", "American English"]],
) as { kinds: GpuMachineKind[] };
const byKind = (kind: string) => catalog.kinds.find((item) => item.kind === kind)!;

test("the form sends the panel's field names: image, image2, ratio with its size, clamped numbers", () => {
	const image = new File([new Uint8Array([1])], "a.png", { type: "image/png" });
	const more = [new File([new Uint8Array([2])], "b.png"), new File([new Uint8Array([3])], "c.png"), new File([new Uint8Array([4])], "d.png")];
	const form = buildJobForm(byKind("i2v"), { image, images: more, motionPrompt: "walks", durationSec: 9, aspectRatio: "9:16" });
	assert.equal(form.get("kind"), "i2v");
	assert.equal((form.get("image") as File).name, "a.png");
	assert.equal((form.get("image2") as File).name, "b.png");
	assert.equal((form.get("image3") as File).name, "c.png");
	assert.equal(form.get("image4"), null);
	assert.equal(form.get("durationSec"), "5");
	assert.equal(form.get("aspectRatio"), "9:16");
	assert.equal(form.get("width"), "480");
	assert.equal(form.get("height"), "832");
	const still = buildJobForm(byKind("txt2img"), { prompt: "a mug", count: 0, removeBackground: true });
	assert.equal(still.get("prompt"), "a mug");
	assert.equal(still.get("count"), "1");
	assert.equal(still.get("removeBackground"), "1");
	assert.equal(buildJobForm(byKind("txt2img"), { prompt: "x", removeBackground: false }).get("removeBackground"), null);
});

test("a clip's end frame goes beside its start picture, not in its place", () => {
	const { localInfo } = require("../lib/desktop/comfy/job-api") as typeof import("../lib/desktop/comfy/job-api");
	const [start, end] = ["start.png", "end.png"].map((name) => new File([name], name, { type: "image/png" }));
	for (const kind of [localInfo(["i2v"], false).kinds[0] as unknown as GpuMachineKind, byKind("i2v")]) {
		const form = buildJobForm(kind, { image: start, endImage: end, motionPrompt: "walks" });
		assert.deepEqual([(form.get("image") as File).name, (form.get("endImage") as File).name], ["start.png", "end.png"]);
		assert.equal(buildJobForm(kind, { image: start }).has("endImage"), false);
	}
	// Both machines read the field of that name, and the panel offers it.
	assert.match(readFileSync("desktop/src/comfy.ts", "utf8"), /form\.get\("endImage"\)/);
	const panel = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(panel, /if \(files\.endImage\) job\.inputs\.endImagePath = saveUpload\(job, "end", files\.endImage\);/);
	assert.match(panel, /workflow: "i2v",\n\t\tfields: \["image", "endImage",/);
});

test("a job can't run without its image, prompt or script", () => {
	assert.equal(missingField(byKind("txt2img"), {}), "Prompt");
	assert.equal(missingField(byKind("txt2img"), { prompt: "a mug" }), "");
	assert.equal(missingField(byKind("image_edit"), { prompt: "x" }), "Image");
	assert.equal(missingField(byKind("i2v"), { image: new File([], "a.png") }), "");
	assert.equal(missingField(byKind("narrate"), { text: "  " }), "Script");
	// This computer's image-to-video has an optional end frame: the clip runs without one.
	const { localInfo } = require("../lib/desktop/comfy/job-api") as typeof import("../lib/desktop/comfy/job-api");
	const local = localInfo(["i2v"], false).kinds[0] as Parameters<typeof missingField>[0];
	assert.ok(local.fields.some((field) => field.name === "endImage"));
	assert.equal(missingField(local, { image: new File([], "a.png") }), "");
	assert.equal(missingField(local, {}), "Image");
});

test("results: every part, or the one file; names from Content-Disposition", () => {
	const job = { id: "ab12", kind: "txt2img", label: "Text to Image", status: "done", error: null, file: "/api/jobs/ab12/file", files: ["/api/jobs/ab12/file?part=1", "/api/jobs/ab12/file?part=2"], outputName: "out.png", progress: null } as GpuMachineJob;
	assert.deepEqual(jobResultUrls(job), job.files);
	assert.deepEqual(jobResultUrls({ ...job, files: [] }), ["/api/jobs/ab12/file"]);
	assert.deepEqual(jobResultUrls({ ...job, status: "running" }), []);
	assert.equal(resultFileName('inline; filename="mug-2.png"', job, 1, "image/png"), "mug-2.png");
	assert.equal(resultFileName("attachment; filename*=UTF-8''caf%C3%A9.png", job, 0, "image/png"), "café.png");
	assert.equal(resultFileName(null, job, 0, "image/png"), "out.png");
	assert.equal(resultFileName(null, job, 1, "video/mp4"), "txt2img-ab12-2.mp4");
	assert.equal(resultFileName('inline; filename="../../x.png"', job, 0, "image/png"), ".._.._x.png");
});

test("the client sends the key, polls to done, and downloads each part", async () => {
	const calls: { url: string; auth: string; method: string }[] = [];
	let polls = 0;
	const fetchImpl = async (url: string, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		calls.push({ url, auth: headers.get("authorization") || "", method: init?.method || "GET" });
		if (url.endsWith("/api/v1/jobs") && init?.method === "POST") {
			assert.ok(init.body instanceof FormData);
			return Response.json({ id: "ab12", kind: "txt2img", status: "queued", files: [], file: null });
		}
		if (url.endsWith("/api/v1/jobs/ab12")) {
			polls += 1;
			return Response.json(polls < 3
				? { id: "ab12", kind: "txt2img", label: "Text to Image", status: "running", progress: { value: polls, max: 4 }, files: [], file: null }
				: { id: "ab12", kind: "txt2img", label: "Text to Image", status: "done", files: ["/api/jobs/ab12/file?part=1"], file: "/api/jobs/ab12/file", outputName: "x.png" });
		}
		if (url.includes("/api/jobs/ab12/file")) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png", "content-disposition": 'inline; filename="x-1.png"' } });
		return new Response("{}", { status: 404 });
	};
	const client = createMachineClient({ url: "https://1.2.3.4", key: KEY }, fetchImpl);
	const job = await client.submit(byKind("txt2img"), { prompt: "a mug" });
	const updates: string[] = [];
	const done = await waitForJob(client, job.id, { intervalMs: 1, onUpdate: (next) => updates.push(next.status) });
	assert.deepEqual(updates, ["running", "running", "done"]);
	const files = await client.results(done);
	assert.equal(files.length, 1);
	assert.equal(files[0].name, "x-1.png");
	assert.equal(files[0].type, "image/png");
	assert.ok(calls.every((call) => call.auth === `Bearer ${KEY}`));
	assert.equal(calls[0].url, "https://1.2.3.4/api/v1/jobs");
});

test("plain errors: wrong key, unreachable machine, a failed job", async () => {
	const unauthorized = createMachineClient({ url: "https://1.2.3.4", key: KEY }, async () => new Response("{}", { status: 401 }));
	await assert.rejects(unauthorized.info(), /didn't accept that key/);
	const down = createMachineClient({ url: "https://1.2.3.4", key: KEY }, async () => { throw new TypeError("Failed to fetch"); });
	await assert.rejects(down.info(), /trusted certificate/);
	const failing = { job: async () => ({ id: "a", status: "error", error: "Out of memory" }) as GpuMachineJob };
	await assert.rejects(waitForJob(failing, "a", { intervalMs: 1 }), /Out of memory/);
});

test("Settings has a My GPU tab", async () => {
	const { readFileSync } = await import("node:fs");
	const dialog = readFileSync("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx", "utf8");
	assert.match(dialog, /id: "gpu-machine", label: "gpuMachine"/);
	assert.match(readFileSync("lib/i18n/messages/en/editorSettings.json", "utf8"), /"gpuMachine": "My GPU"/);
	assert.match(dialog, /id: "gpu-machine",[^\n]*\s*render: \(\) => \(\s*<>\s*<ComputeConnectionsPanel \/>\s*<GpuMachinePanel \/>\s*<OwnCloudPanel \/>/);
	// The API Keys tab is offered again (2026-12-01) and opens its own panel.
	assert.match(dialog, /id: "api-keys"/);
	assert.match(dialog, /id: "api-keys",[^\n]*\s*render: \(\{ guest \}\) => \([\s\S]*?<KeysPanel[\s\S]*?<OwnAiKeysPanel/);
});

// ─── On the account ──────────────────────────────────────────────────────────

const A = { url: "https://52.91.173.157", key: KEY };
const B = { url: "https://3.3.3.3", key: "lg_fedcba9876543210fedc" };

test("the account's machine wins; a never-shared browser sends its copy up; a shared one drops it", () => {
	assert.deepEqual(reconcileMachine(undefined, A, false), { use: A, upload: false });
	assert.deepEqual(reconcileMachine(undefined, A, true), { use: A, upload: false });
	assert.deepEqual(reconcileMachine(B, A, false), { use: B, upload: false });
	assert.deepEqual(reconcileMachine(B, null, true), { use: B, upload: false });
	assert.deepEqual(reconcileMachine(null, A, false), { use: A, upload: true });
	// Disconnected in another browser: this one's copy goes too.
	assert.deepEqual(reconcileMachine(null, A, true), { use: null, upload: false });
	assert.deepEqual(reconcileMachine(null, null, false), { use: null, upload: false });
});

test("the synced mark round-trips through storage", () => {
	const map = new Map<string, string>();
	const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
	assert.equal(machineSynced(storage), false);
	markMachineSynced(true, storage);
	assert.equal(machineSynced(storage), true);
	markMachineSynced(false, storage);
	assert.equal(machineSynced(storage), false);
});

test("loadAccountMachine: a connection, none, or undefined when the account can't be asked", async () => {
	const answer = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
	assert.deepEqual(await loadAccountMachine(answer(200, { connection: { url: "52.91.173.157/", key: KEY } })), A);
	assert.equal(await loadAccountMachine(answer(200, { connection: null })), null);
	assert.equal(await loadAccountMachine(answer(200, { connection: { url: "http://x.example", key: KEY } })), null);
	assert.equal(await loadAccountMachine(answer(401, { error: "Unauthorized" })), undefined);
	assert.equal(await loadAccountMachine(answer(200, {})), undefined);
	assert.equal(await loadAccountMachine(async () => { throw new Error("offline"); }), undefined);
});

test("saveAccountMachine PUTs the connection and DELETEs on null", async () => {
	const calls: { url: string; method?: string; body?: unknown }[] = [];
	const fetchImpl = async (url: string, init?: RequestInit) => {
		calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		return new Response("{}", { status: 200 });
	};
	assert.equal(await saveAccountMachine(A, fetchImpl), true);
	assert.equal(await saveAccountMachine(null, fetchImpl), true);
	assert.deepEqual(calls, [
		{ url: "/api/user/gpu-machine", method: "PUT", body: A },
		{ url: "/api/user/gpu-machine", method: "DELETE", body: undefined },
	]);
	assert.equal(await saveAccountMachine(A, async () => new Response("{}", { status: 500 })), false);
});

test("the server keeps the key encrypted and checks what it is given", () => {
	const secret = "test-secret";
	const stored = encryptMachineKey(KEY, secret);
	assert.match(stored, /^v1\./);
	assert.ok(!stored.includes(KEY));
	assert.equal(decryptMachineKey(stored, secret), KEY);
	assert.throws(() => decryptMachineKey(stored, "other-secret"));
	assert.throws(() => encryptMachineKey(KEY, ""), /GHL_SHARED_SECRET/);
	assert.deepEqual(parseMachineConnection({ url: "52.91.173.157", key: ` ${KEY} ` }), { ...A, runJobs: true });
	assert.equal((parseMachineConnection({ ...A, runJobs: false }) as { runJobs: boolean }).runJobs, false);
	assert.equal(typeof parseMachineConnection({ url: "http://52.91.173.157", key: KEY }), "string");
	assert.equal(typeof parseMachineConnection({ url: "52.91.173.157", key: "nope" }), "string");
	assert.equal(typeof parseMachineConnection(null), "string");
});

test("the route reads the session cookie only, and the panel syncs with the account", () => {
	const route = readFileSync(new URL("../app/api/user/gpu-machine/route.ts", import.meta.url), "utf8");
	// The person's own sign-in: a worker box's session reads as nobody (lib/auth/person-session.ts).
	assert.match(route, /readPersonSession\(cookieStore\.get\(SESSION_COOKIE\)\?\.value\)/);
	assert.doesNotMatch(route, /resolveRecorderRequestUser/);
	const panel = readFileSync(new URL("../packages/actioneditor-editor/editor/settings/GpuMachinePanel.tsx", import.meta.url), "utf8");
	assert.match(panel, /reconcileMachine\(account, local, machineSynced\(\)\)/);
	assert.match(panel, /saveAccountMachine\(next\)/);
	assert.match(panel, /saveAccountMachine\(null\)/);
	assert.doesNotMatch(panel, /marketplace/i);
});

// ─── Jobs from the editor and from AI agents ─────────────────────────────────

test("connecting is choosing the machine; runJobs false keeps it for the form", () => {
	assert.deepEqual(machineForJobs(A), A);
	assert.equal(machineForJobs({ ...A, runJobs: false }), null);
	assert.equal(machineForJobs(null), null);
	assert.ok(sameMachineConfig(A, { ...A, runJobs: true }));
	assert.ok(!sameMachineConfig(A, { ...A, runJobs: false }));
	const map = new Map<string, string>();
	const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
	saveMachineConfig({ ...A, runJobs: false }, storage);
	assert.deepEqual(loadMachineConfig(storage), { ...A, runJobs: false });
});

test("nearestFrame picks the machine frame closest in shape", () => {
	const frames = [
		{ ratio: "9:16", width: 768, height: 1344 },
		{ ratio: "1:1", width: 1024, height: 1024 },
		{ ratio: "16:9", width: 1344, height: 768 },
	];
	assert.equal(nearestFrame(frames, 1080, 1920), "9:16");
	assert.equal(nearestFrame(frames, 1000, 900), "1:1");
	assert.equal(nearestFrame(frames, 1920, 1080), "16:9");
	assert.equal(nearestFrame([], 1, 1), undefined);
});

test("runMachineJob sends the kind's form, waits, and downloads the files", async () => {
	const sent: { url: string; method?: string; body?: unknown }[] = [];
	let polls = 0;
	const info = {
		machine: "m", host: "h", instanceId: "i-1", ready: { narration: true, comfy: true }, running: false, voices: [],
		kinds: [{ kind: "txt2img", label: "Text to image", output: "image", fields: [
			{ name: "prompt", type: "text", label: "Prompt" },
			{ name: "count", type: "number", label: "Images", min: 1, max: 16 },
			{ name: "aspectRatio", type: "frame", label: "Aspect ratio", options: [{ ratio: "9:16", width: 768, height: 1344 }, { ratio: "1:1", width: 1024, height: 1024 }] },
		] }],
	};
	const fetchImpl = async (url: string, init?: RequestInit) => {
		sent.push({ url, method: init?.method, body: init?.body });
		if (url.endsWith("/api/v1/info")) return new Response(JSON.stringify(info));
		if (url.endsWith("/api/v1/jobs")) return new Response(JSON.stringify({ id: "j1", kind: "txt2img", status: "queued", files: [] }));
		if (url.endsWith("/api/v1/jobs/j1")) {
			polls += 1;
			return new Response(JSON.stringify(polls < 2 ? { id: "j1", kind: "txt2img", status: "running", files: [] } : { id: "j1", kind: "txt2img", status: "done", files: ["/api/jobs/abc/file"] }));
		}
		return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), { headers: { "content-type": "image/png" } });
	};
	const { files, job } = await runMachineJob(A, "txt2img", { prompt: "a fox", count: 2, width: 1080, height: 1920 }, { fetchImpl, intervalMs: 1 });
	assert.equal(job.status, "done");
	assert.equal(files.length, 1);
	assert.equal(files[0].type, "image/png");
	const form = sent.find((c) => c.url.endsWith("/api/v1/jobs"))?.body as FormData;
	assert.equal(form.get("kind"), "txt2img");
	assert.equal(form.get("prompt"), "a fox");
	assert.equal(form.get("count"), "2");
	assert.equal(form.get("aspectRatio"), "9:16");
	// A shape named instead of measured, as a scene's is.
	for (const [asked, frame] of [[{ ratio: "9:16" }, "9:16"], [{ orientation: "landscape" }, "1:1"], [{}, null]] as const) {
		await runMachineJob(A, "txt2img", { prompt: "a fox", ...asked }, { fetchImpl, intervalMs: 1 });
		assert.equal((sent.filter((c) => c.url.endsWith("/api/v1/jobs")).at(-1)?.body as FormData).get("aspectRatio"), frame);
	}
	await assert.rejects(runMachineJob(A, "i2v", {}, { fetchImpl }), /doesn't offer i2v/);
	await assert.rejects(runMachineJob(A, "txt2img", { prompt: " " }, { fetchImpl }), /needs prompt/);
});

test("the tab sends images and video to a connected machine before any plan check, a guest's too", () => {
	const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /editor_generate_image: "txt2img",\s*editor_compose_image: "image_edit",\s*editor_animate_image: "i2v",/);
	assert.match(ops, /tool === "editor_animate_image" && str\(args\.provider\)\.toLowerCase\(\) === "chrome"/);
	const handlers = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	for (const tool of ["editor_compose_image", "editor_generate_image", "editor_animate_image"]) {
		assert.match(handlers, new RegExp(`onOwnMachine\\("${tool}", args, onProgress, signal\\)`));
	}
	const runner = src("lib/ai-director/run-mcp-tool.ts");
	const hook = runner.indexOf("if (!serverOnly && MACHINE_TOOLS.has(tool))");
	assert.ok(hook > 0 && hook < runner.indexOf("if (!getEditorHost().director.accountTools) {\n\t\t\t// A tool over what this browser holds"), "the machine hook runs before the guest gate");
	const panel = src("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.match(panel, /const picked = sameTake \? null : await machineForKind\(mode === "refs" \? "image_edit" : "txt2img"\);/);
	// The row's runner, as machineForKind picks it: Local AI, My GPU or the person's Hugging Face before the site.
	assert.match(panel, /const route = useWorkRoute\(mode === "refs" \? "imageEdit" : "imageGen", mode === "refs" \? "image_edit" : "txt2img"\);/);
	assert.match(panel, /const onOwnMachine = route\.runner !== "site";/);
	const runners = src("packages/actioneditor-editor/services/local-scheduled-runners.ts");
	assert.doesNotMatch(runners, /machineForJobs/, "Run later goes through machineForKind, Local AI first");
	assert.match(src("packages/actioneditor-editor/editor/GenerateVideoPanel.tsx"), /<GpuMachinePanel key="machine" compact initialKind="i2v" \/>/);
});

test("the editor's buttons pick Local AI first when it runs the kind, then My GPU", async () => {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	const stored = new Map<string, string>();
	const localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) };
	let kinds: string[] = ["txt2img"];
	let fails = false;
	const localAi = {
		machine: async () => {
			if (fails) throw new Error("app restarting");
			return { ok: true as const, url: "http://127.0.0.1:47000/local-ai", key: KEY, kinds };
		},
	};
	// The My GPU machine answers (machineAnswers asks its /api/v1/info before a job goes there).
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = (async (url: string) =>
		String(url).endsWith("/api/v1/info")
			? new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } })
			: new Response("{}", { status: 404 })) as typeof fetch;
	try {
		g.window = { localStorage };
		assert.equal(await machineForKind("txt2img"), null, "no desktop app and no machine");
		g.window = { localStorage, actionEditorDesktop: { localAi } };
		assert.deepEqual(await machineForKind("txt2img"), { config: { url: "http://127.0.0.1:47000/local-ai", key: KEY }, local: true });
		assert.equal(await machineForKind("image_edit"), null, "a kind Local AI does not run yet, and no machine");
		stored.set("ae-gpu-machine", JSON.stringify({ url: "https://52.91.173.157", key: KEY }));
		assert.deepEqual(await machineForKind("image_edit"), { config: { url: "https://52.91.173.157", key: KEY }, local: false });
		assert.equal((await machineForKind("txt2img"))?.local, true, "Local AI before My GPU");
		fails = true;
		assert.equal((await machineForKind("txt2img"))?.local, false, "an app that does not answer falls back to My GPU");
		fails = false;
		kinds = [];
		stored.set("ae-gpu-machine", JSON.stringify({ url: "https://52.91.173.157", key: KEY, runJobs: false }));
		assert.equal(await machineForKind("txt2img"), null, "Local AI off and My GPU not taking jobs");
	} finally {
		g.window = before;
		globalThis.fetch = fetchBefore;
	}
});

test("D4: My GPU set up but not answering: the row's choice decides, else nothing runs", async () => {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	const fetchBefore = globalThis.fetch;
	const stored = new Map<string, string>([["ae-gpu-machine", JSON.stringify({ url: "https://10.9.8.7", key: KEY })]]);
	const localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) };
	let answers = false;
	globalThis.fetch = (async (url: string) => {
		if (!answers) throw new TypeError("fetch failed");
		return String(url).endsWith("/api/v1/info")
			? new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } })
			: new Response("{}", { status: 404 });
	}) as typeof fetch;
	const local = async () => null;
	try {
		g.window = { localStorage };
		// The site was chosen for this row: the site (null), credits as the person agreed.
		assert.equal(await routedMachine("imageEdit", local, { imageEditWhenDown: "site" }), null);
		// No choice and nobody to ask (no dialog here): nothing runs, and it says why.
		await assert.rejects(routedMachine("imageEdit", local, {}), /nobody chose between waiting and this site/);
		await assert.rejects(routedMachine("imageEdit", local, { imageEditWhenDown: "ask" }), /nobody chose/);
		// Wait: held until stopped (or until the machine answers).
		const stop = new AbortController();
		const held = routedMachine("imageEdit", local, { imageEditWhenDown: "wait" }, undefined, { signal: stop.signal });
		setTimeout(() => stop.abort(), 20);
		await assert.rejects(held, /Stopped waiting/);
		// A row without the site waits whatever the choice says.
		const stop2 = new AbortController();
		const held2 = routedMachine("imageEdit", local, { imageEditRun: "gpu", imageEditWhenDown: "site" }, undefined, { signal: stop2.signal });
		setTimeout(() => stop2.abort(), 20);
		await assert.rejects(held2, /Stopped waiting/);
		// Once it answers, it takes the job.
		answers = true;
		assert.deepEqual(await routedMachine("imageEdit", local, {}), { config: { url: "https://10.9.8.7", key: KEY }, local: false });
		// Nothing of the person's set up: the site, as before, and no question.
		stored.clear();
		assert.equal(await routedMachine("imageEdit", local, {}), null);
	} finally {
		g.window = before;
		globalThis.fetch = fetchBefore;
	}
});

test("Run on for one job: only the picked runner, never the site in its place; the site pick is the site", async () => {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	const fetchBefore = globalThis.fetch;
	const stored = new Map<string, string>([["ae-gpu-machine", JSON.stringify({ url: "https://10.9.8.8", key: KEY, runJobs: false })]]);
	const localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) };
	let answers = false;
	globalThis.fetch = (async (url: string) => {
		if (!answers) throw new TypeError("fetch failed");
		return String(url).endsWith("/api/v1/info")
			? new Response(JSON.stringify({ kinds: [] }), { status: 200, headers: { "content-type": "application/json" } })
			: new Response("{}", { status: 404 });
	}) as typeof fetch;
	const local = async () => null;
	try {
		g.window = { localStorage };
		// The site for this job, whatever the row says.
		assert.equal(await routedMachine("imageEdit", local, { imageEditRun: "gpu" }, undefined, { pick: "site" }), null);
		// My GPU picked and not answering: said at once, no wait, no site.
		await assert.rejects(routedMachine("imageEdit", local, { imageEditRun: "site" }, undefined, { pick: "gpu" }), /set to run on your GPU machine, which can.t take it now/);
		// Hugging Face picked but not connected (no studio): the same.
		await assert.rejects(routedMachine("imageGen", local, {}, async () => false, { pick: "huggingface" }), /set to run on your Hugging Face/);
		// Picked and answering: it takes the job, even with its old "use it for jobs" switch off.
		answers = true;
		assert.deepEqual(await routedMachine("imageEdit", local, { imageEditRun: "site" }, undefined, { pick: "gpu" }), {
			config: { url: "https://10.9.8.8", key: KEY, runJobs: false },
			local: false,
		});
		// "machine": either of the person's machines, in the row's own runners (a talking scene has no My GPU).
		assert.deepEqual(await routedMachine("imageEdit", local, {}, undefined, { pick: "machine" }), {
			config: { url: "https://10.9.8.8", key: KEY, runJobs: false },
			local: false,
		});
		await assert.rejects(routedMachine("talking", local, {}, undefined, { pick: "machine" }), /this computer.s Local AI, which can.t take it now/);
	} finally {
		g.window = before;
		globalThis.fetch = fetchBefore;
	}
});
