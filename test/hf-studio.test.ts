/**
 * "My Hugging Face" on the public studio Space (lib/compute/hf-studio.ts, the route
 * app/api/compute/huggingface/studio and the editor's hf-studio-runner.ts).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureHfKeepBucket } from "../lib/compute/hf-bucket";
import {
	HF_STUDIO_ORIGIN,
	HfStudioUnsupported,
	hfCanKeepCopy,
	hfKeepBucketCandidates,
	hfKeepBucketFrom,
	hfKeepBucketName,
	hfStudioRunsKind,
	hfStudioTakesInterview,
	nearestStudioRatio,
	readStudioQueue,
	readStudioStream,
	studioFnsCache,
	studioFnsFromConfig,
	studioJoinBody,
	studioQueueUrl,
	studioSessionHash,
	studioClipSeconds,
	studioRequestFor,
	studioUpscaleBudget,
	studioVideoBudget,
	withKeepCopy,
} from "../lib/compute/hf-studio";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

test("settings: each machine job becomes the studio's kind, model and size", () => {
	const gen = studioRequestFor("txt2img", { prompt: "an apple", width: 768, height: 1344 });
	assert.deepEqual(gen, {
		kind: "image",
		params: { prompt: "an apple", model: "qwen", size: "9:16", width: 768, height: 1344, budget: 3 },
	});

	const edit = studioRequestFor("image_edit", { prompt: "red hat", images: ["upload:a", "upload:b"] });
	assert.equal(edit.kind, "edit");
	assert.equal(edit.params.model, "klein");
	assert.equal(edit.params.size, "same");
	assert.deepEqual(edit.params.images, ["upload:a", "upload:b"]);
	assert.equal(studioRequestFor("image_edit", { prompt: "x", images: ["upload:a"], model: "qwen-edit-2511" }).params.model, "qwen");

	const video = studioRequestFor("i2v", { motionPrompt: "walks", images: ["upload:a"], picture: { width: 720, height: 1280 } });
	assert.deepEqual(video.params, { prompt: "walks", start_image: "upload:a", model: "a14b", size: "Portrait 480p", seconds: 5, piece: "5 s", budget: 6 });
	assert.equal(studioRequestFor("i2v", { motionPrompt: "walks", images: ["upload:a"], model: "wan-5b" }).params.model, "Fast");
	assert.equal(studioRequestFor("t2v", { motionPrompt: "waves", width: 1344, height: 768 }).params.start_image, undefined);
});

test("settings: what the studio cannot do is refused before anything is sent", () => {
	assert.throws(() => studioRequestFor("i2v", { motionPrompt: "x", images: ["upload:a"], endImage: true }), HfStudioUnsupported);
	assert.throws(() => studioRequestFor("txt2img", { prompt: "x", removeBackground: true }), HfStudioUnsupported);
	assert.throws(() => studioRequestFor("image_edit", { prompt: "x" }), HfStudioUnsupported);
	assert.throws(() => studioRequestFor("interview", { prompt: "x" }), HfStudioUnsupported);
	assert.throws(() => studioRequestFor("cloned_voice", { lines: [" ", ""], audio: "upload:a" }), /needs words to say/);
	assert.throws(() => studioRequestFor("cloned_voice", { lines: ["Hello."] }), /needs its recording/);
	assert.equal(hfStudioRunsKind("txt2img"), true);
	assert.equal(hfStudioRunsKind("upscale"), true);
	assert.equal(hfStudioRunsKind("remove_background"), false);
	assert.equal(nearestStudioRatio(1000, 1000), "1:1");
	assert.equal(nearestStudioRatio(1920, 1080), "16:9");
});

test("answers: the Gradio stream is read, and only the studio's own files are kept", () => {
	const file = `${HF_STUDIO_ORIGIN}/gradio_api/file=/app/ComfyUI/output/zg/x_img_00001_.png`;
	const answer = readStudioStream(
		`event: complete\ndata: [{"job": "020d3ffc5a", "done": true, "paused": false, "status": "GPU used: 40 s", "files": ["${file}", "https://evil.example/x.png"]}]\n\n`,
	);
	assert.equal(answer.job, "020d3ffc5a");
	assert.equal(answer.done, true);
	assert.deepEqual(answer.files, [file]);
	assert.throws(() => readStudioStream("event: error\ndata: null\n"), /refused the job/);
	assert.throws(() => readStudioStream('event: error\ndata: "No GPU"\n'), /Hugging Face: No GPU/);
});

test("queue calls: a failed call keeps the Space's own words", () => {
	// What the live Space (Gradio 5.49.1) sent for a step of a job it does not have, 2026-12-15.
	// Its /call stream sent `event: error` and `data: null` for the same call.
	const failed = [
		'data: {"msg":"estimation","event_id":"cb7c","rank":0,"queue_size":1,"rank_eta":15.6}',
		'data: {"msg":"process_starts","event_id":"cb7c","eta":15.6}',
		'data: {"msg":"process_completed","event_id":"cb7c","output":{"error":"No such job here: it finished, was stopped, sat unused for 4 hours, or the Space restarted.","duration":10,"visible":true,"title":"Error"},"success":false,"title":"Error"}',
		'data: {"msg":"close_stream","event_id":null}',
	].join("\n\n");
	assert.throws(() => readStudioQueue(failed, "cb7c"), /^Error: Hugging Face: No such job here: it finished/);
	const file = `${HF_STUDIO_ORIGIN}/gradio_api/file=/app/ComfyUI/output/zg/x_img_00001_.png`;
	const done = `data: {"msg":"heartbeat"}\n\ndata: {"msg":"process_completed","event_id":"e1","output":{"data":[{"job":"2f66d3fb2b","done":true,"files":["${file}","https://evil.example/x.png"]}]},"success":true}\n\n`;
	const answer = readStudioQueue(done, "e1");
	assert.equal(answer.job, "2f66d3fb2b");
	assert.deepEqual(answer.files, [file]);
	// Another call's answer is not this one's; a stream that ends without it says so.
	assert.throws(() => readStudioQueue(done, "e2"), /did not answer/);
	assert.throws(() => readStudioQueue('data: {"msg":"process_completed","event_id":"e1","output":{},"success":false}', "e1"), /refused the job/);
	assert.throws(() => readStudioQueue('data: {"msg":"unexpected_error","message":"Queue is full"}', "e1"), /Hugging Face: Queue is full/);

	const fns = studioFnsFromConfig({
		app_id: 2225808469,
		dependencies: [{ id: 3, api_name: "make" }, { id: 73, api_name: "start" }, { id: 74, api_name: "step" }, { id: 75, api_name: "stop" }],
	});
	assert.deepEqual(fns.ids, { start: 73, step: 74, stop: 75 });
	assert.throws(() => studioFnsFromConfig({ app_id: 1, dependencies: [{ id: 73, api_name: "start" }] }), /not ready/);
	const session = studioSessionHash();
	assert.match(session, /^ae[0-9a-f]{16}$/);
	assert.deepEqual(studioJoinBody(fns, "step", ["2f66d3fb2b"], session), {
		data: ["2f66d3fb2b"],
		fn_index: 74,
		session_hash: session,
		event_data: null,
		trigger_id: null,
		simple_format: true,
	});
	assert.equal(studioQueueUrl(session), `${HF_STUDIO_ORIGIN}/gradio_api/queue/data?session_hash=${session}`);
	assert.throws(() => studioQueueUrl("../../x"));
});

test("queue calls: function numbers are read once, and again after the Space restarts", async () => {
	let clock = 0;
	let appId = 1;
	const asked: string[] = [];
	const config = () => ({ app_id: appId, dependencies: [{ id: 10 * appId, api_name: "start" }, { id: 10 * appId + 1, api_name: "step" }, { id: 10 * appId + 2, api_name: "stop" }] });
	const fetchImpl = async (url: string) => {
		asked.push(url.replace(HF_STUDIO_ORIGIN, ""));
		return Response.json(url.endsWith("/config") ? config() : { app_id: appId });
	};
	const fns = studioFnsCache(() => clock);
	assert.equal((await fns(fetchImpl)).ids.step, 11);
	clock = 10_000;
	assert.equal((await fns(fetchImpl)).ids.step, 11);
	assert.deepEqual(asked, ["/config"], "fresh numbers are used without asking");
	clock = 60_000;
	assert.equal((await fns(fetchImpl)).ids.step, 11);
	assert.deepEqual(asked, ["/config", "/gradio_api/app_id"], "the same launch keeps its numbers");
	appId = 2;
	clock = 120_000;
	assert.equal((await fns(fetchImpl)).ids.step, 21);
	assert.deepEqual(asked, ["/config", "/gradio_api/app_id", "/gradio_api/app_id", "/config"], "a restart reads them again");
});

test("route: the token stays on the server; uploads are the person's own", () => {
	const route = read("app/api/compute/huggingface/studio/route.ts");
	// The call itself is sent by lib/compute/hf-studio-call.ts, shared with a person's own Space (stage 4).
	const call = read("lib/compute/hf-studio-call.ts");
	assert.match(call, /getComputeSecrets\(/);
	assert.match(call, /authorization: `Bearer \$\{token\}`/);
	assert.match(route, /sendStudioCall\(connection\.token, fn, data\)/);
	for (const file of [route, call, read("app/api/worker/studio-edit/route.ts")]) {
		assert.doesNotMatch(file, /Response\.json\(\{[^}]*token/, "no answer carries the token");
	}
	assert.match(route, /hfStudioInputPrefix\(userId\)/);
	assert.match(route, /readSessionCookie/);
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	// A connection on the account: our server sends every call; the tab never sees its token.
	const accountWay = runner.slice(runner.indexOf("function accountCall"), runner.indexOf("/** A call this tab sends"));
	assert.ok(accountWay.length > 0);
	assert.doesNotMatch(accountWay, /accessToken|Bearer|authorization/i, "the account's token stays on the server");
	// A connection kept in this browser: its token comes from the vault and goes only to the Space.
	assert.match(runner, /deviceHuggingFaceToken\(vault,/);
	assert.match(read("lib/compute/device.ts"), /getDeviceComputeSecrets\(vault, "huggingface", connection\)/);
	assert.equal((runner.match(/Bearer \$\{token\}/g) ?? []).length, 1);
	assert.match(runner, /fetchImpl\(`\$\{HF_STUDIO_ORIGIN\}\/gradio_api\/queue\/join`, \{\s*method: "POST",\s*headers: \{ authorization: `Bearer \$\{token\}`/);
});

test("routing: Hugging Face runs from the rows, and runMachineJob hands it to the studio", () => {
	const machine = read("packages/actioneditor-editor/services/gpu-machine.ts");
	assert.match(machine, /runner === "huggingface" && hf && \(await hf\(\)\)/);
	assert.match(machine, /if \(config\.runner === "huggingface"\) \{\n\s+const \{ HfMinutesOutError, runStudioJob \}/);
	const routes = read("lib/compute/work-routes.ts");
	assert.match(routes, /RUNNABLE_RUNNERS[^\n]*"huggingface"/);
});

test("keep a copy: our app's own bucket, set by the server only", () => {
	assert.equal(hfKeepBucketName("e8c565a1-23e8-40d5-99a7-dd9d01ff7cfd"), "action-editor", "actioneditor.com's own app");
	assert.equal(hfKeepBucketName("1A2B3C4D-0000-4000-8000-000000000000"), "action-editor-1a2b3c4d", "another site's app: its own name");
	assert.equal(hfKeepBucketName(null), "action-editor", "a pasted token sees every bucket");
	assert.deepEqual(hfKeepBucketCandidates("action-editor").slice(0, 3), ["action-editor", "action-editor-2", "action-editor-3"]);
	assert.equal(hfCanKeepCopy({ method: "oauth", scopes: ["openid", "profile"] }), false, "a sign-in without contribute-repos cannot make the bucket");
	assert.equal(hfCanKeepCopy({ method: "oauth", scopes: ["openid", "contribute-repos"] }), true);
	assert.equal(hfCanKeepCopy({ method: "key" }), true, "a pasted token is used as it is");
	assert.equal(hfKeepBucketFrom({ keepCopy: "1", bucket: "ada/action-editor" }), "ada/action-editor");
	assert.equal(hfKeepBucketFrom({ bucket: "ada/action-editor" }), null, "off");
	assert.equal(hfKeepBucketFrom({ keepCopy: "1", bucket: "../x" }), null);
	const tab = { prompt: "x", save: true, bucket: "someone/else", save_inputs: true };
	assert.deepEqual(withKeepCopy(tab, null), { prompt: "x" }, "the tab cannot ask for saving");
	assert.deepEqual(withKeepCopy(tab, "ada/action-editor"), { prompt: "x", save: true, save_inputs: true, save_settings: true, bucket: "ada/action-editor" });
	const answer = readStudioStream('event: complete\ndata: [{"job": "86c6ad263d", "done": true, "files": [], "saved_to": "ada/action-editor/2026-12-08/112050-image-86c6ad263d"}]\n');
	assert.equal(answer.savedTo, "ada/action-editor/2026-12-08/112050-image-86c6ad263d");
	const route = read("app/api/compute/huggingface/studio/route.ts");
	assert.match(route, /data = \[kind, withKeepCopy\(signed, connection\.bucket\)\]/);
	const store = read("lib/compute/store.ts");
	assert.match(store, /if \(kept\.keepCopy === "1" && tokens\.scopes\.includes\(HF_KEEP_SCOPE\)\) fields\.keepCopy = "1"/, "signing in again keeps the choice");
	assert.match(store, /if \(kept\.bucket\) fields\.bucket = kept\.bucket/, "and the bucket that was made");
});

/** A fake Hub: `visible` answers 200 to a look, `taken` exists but this token cannot see it. */
function fakeHub(visible: string[], taken: string[], refuse = false) {
	const calls: string[] = [];
	const impl = (async (url: string, init?: RequestInit) => {
		const id = decodeURIComponent(url.split("/api/buckets/")[1]);
		const method = init?.method ?? "GET";
		calls.push(`${method} ${id}`);
		if (method === "GET") return new Response(null, { status: visible.includes(id) ? 200 : 404 });
		if (refuse) return new Response(null, { status: 403 });
		return new Response(null, { status: taken.includes(id) ? 409 : 200 });
	}) as typeof fetch;
	return { impl, calls };
}

test("keep a copy: the bucket is made when the switch turns on, skipping names this sign-in cannot use", async () => {
	const fresh = fakeHub([], []);
	assert.deepEqual(await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor" }, fresh.impl), { ok: true, bucket: "ada/action-editor", created: true });

	const mine = fakeHub(["ada/action-editor"], []);
	assert.deepEqual(await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor" }, mine.impl), { ok: true, bucket: "ada/action-editor", created: false }, "this app's own bucket is reused");
	assert.deepEqual(mine.calls, ["GET ada/action-editor"]);

	// Another site's app made ada/action-editor-1a2b3c4d: invisible here, so the next name.
	const taken = fakeHub([], ["ada/action-editor-1a2b3c4d"]);
	const next = await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor-1a2b3c4d" }, taken.impl);
	assert.deepEqual(next, { ok: true, bucket: "ada/action-editor-1a2b3c4d-2", created: true });

	const before = fakeHub(["ada/action-editor-3"], []);
	assert.equal((await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor", prefer: "ada/action-editor-3" }, before.impl)).ok, true);
	assert.deepEqual(before.calls, ["GET ada/action-editor-3"], "switching on again reuses the bucket kept before");

	const all = fakeHub([], hfKeepBucketCandidates("action-editor").map((n) => `ada/${n}`));
	assert.equal((await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor" }, all.impl)).ok, false);
	const no = await ensureHfKeepBucket({ token: "t", namespace: "ada", name: "action-editor" }, fakeHub([], [], true).impl);
	assert.equal(no.ok === false && no.reason, "refused");
});

test("keep a copy: a job that finished without its copy turns keeping off, with the Space's reason", () => {
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /if \(keepBucket && \(!answer\.savedTo \|\| unsavedNote\)\)/);
	assert.match(runner, /op: "keepCopyFailed"/);
	const route = read("app/api/compute/huggingface/studio/route.ts");
	assert.match(route, /await failHfKeepCopy\(getServiceSupabase\(\), userId, message\)/);
	assert.match(route, /keepCopy \? \{ keepCopy \} : \{\}/);
});

test("video: 5 to 60 seconds in 5 s pieces, 480p or 720p, with a budget to match", () => {
	assert.equal(studioClipSeconds(undefined), 5);
	assert.equal(studioClipSeconds(2), 5);
	assert.equal(studioClipSeconds(12), 15);
	assert.equal(studioClipSeconds(90), 60);
	assert.equal(studioVideoBudget(5, false), 6);
	assert.equal(studioVideoBudget(20, true), 20);
	const long = studioRequestFor("i2v", { motionPrompt: "walks", images: ["upload:a"], picture: { width: 1280, height: 720 }, seconds: 18, hd: true });
	assert.equal(long.params.size, "Landscape 720p");
	assert.equal(long.params.seconds, 20);
	assert.equal(long.params.budget, studioVideoBudget(20, true));
});

test("talking scene: the still and the tab's speech go to the studio's talk", () => {
	const req = studioRequestFor("talking_scene", { images: ["upload:a"], audio: "upload:s", motionPrompt: "nods", seconds: 12, picture: { width: 720, height: 1280 } });
	assert.equal(req.kind, "talk");
	assert.deepEqual(
		{ image: req.params.image, audio: req.params.audio, prompt: req.params.prompt, shape: req.params.shape, quality: req.params.quality },
		{ image: "upload:a", audio: "upload:s", prompt: "nods", shape: "portrait", quality: "fast" },
	);
	assert.throws(() => studioRequestFor("talking_scene", { images: ["upload:a"] }), HfStudioUnsupported, "no speech");
	assert.equal(hfStudioRunsKind("talking_scene"), true);
});

test("street interview: lines, people, place and voices as the studio takes them", () => {
	const args = {
		leftPrompt: "a reporter in a red coat",
		rightImageUrl: "https://example.com/b.png",
		backgroundPrompt: "a busy market",
		leftVoice: "af_heart",
		rightVoice: "bm_george",
		aspectRatio: "9:16",
		lines: [
			{ who: "left", text: "What brings you here?" },
			{ who: "right", text: "Je cherche des pommes.", translation: "I am looking for apples." },
		],
	};
	assert.equal(hfStudioTakesInterview(args), true);
	const req = studioRequestFor("interview", { interview: args });
	assert.equal(req.kind, "interview");
	assert.equal(req.params.script, "A: What brings you here?\nB: I am looking for apples.");
	assert.equal(req.params.left, "a reporter in a red coat");
	assert.equal(req.params.right_image, "https://example.com/b.png");
	assert.equal(req.params.place, "a busy market");
	assert.equal(req.params.voice_b, "bm_george");
	assert.equal(req.params.shape, "portrait");
	assert.equal(req.params.translate, false);
	assert.equal(hfStudioTakesInterview({ ...args, leftEngine: "chatterbox" }), false, "a cloned voice");
	assert.equal(hfStudioTakesInterview({ ...args, rightImageUrl: "blob:x" }), false, "a picture the Space cannot fetch");
	assert.equal(hfStudioTakesInterview({ ...args, fromJobId: "j1" }), false);
	assert.equal(hfStudioTakesInterview({ ...args, lines: [] }), false);
	// The tool's own field, as the Street Interview panel sends it.
	const { lines, ...rest } = args;
	const asBeats = { ...rest, beats: lines.map((line) => ({ ...line, motion: "", start: "plate", shot: "auto" })) };
	assert.equal(hfStudioTakesInterview(asBeats), true);
	assert.equal(studioRequestFor("interview", { interview: asBeats }).params.script, "A: What brings you here?\nB: I am looking for apples.");
});

test("guests: the Space takes its own uploads as inputs", () => {
	const app = read("workers/zerogpu-studio/app.py");
	assert.match(app, /def _uploads_dir\(\):[\s\S]*GRADIO_TEMP_DIR/);
	assert.match(app, /def _local_dirs\(\):[\s\S]*return \[os\.path\.realpath\(OUT\), _uploads_dir\(\)\]/);
	assert.match(app, /if any\(path\.startswith\(d \+ os\.sep\) for d in _local_dirs\(\)\)/);
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /way === "device"\) \{\s*names = await uploadToSpace/);
	assert.match(runner, /return deviceConnection\(\) \? "device" : null/);
});

test("copies: a failed copy says so at once, not only on the card", () => {
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /toast\.warning\(libraryTextText\("hfStudio\.keepCopyStopped"\)/);
});

/** A localStorage and key vault for the device side (lib/compute/device.ts reads the global). */
function deviceStage() {
	const items = new Map<string, string>();
	(globalThis as { localStorage?: unknown }).localStorage = {
		getItem: (k: string) => items.get(k) ?? null,
		setItem: (k: string, v: string) => void items.set(k, v),
		removeItem: (k: string) => void items.delete(k),
	};
	const secrets = new Map<string, string>();
	const vault = {
		saveSecret: async (id: string, _label: string, value: string) => void secrets.set(id, value),
		getSecret: async (id: string) => secrets.get(id) ?? null,
		deleteSecret: async (id: string) => void secrets.delete(id),
		isSessionUnlocked: () => true,
	};
	return { vault, done: () => delete (globalThis as { localStorage?: unknown }).localStorage };
}

test("guests keep copies: the tab makes the bucket with the browser's own sign-in, and signing in again keeps it", async () => {
	const { listDeviceComputeConnections, saveDeviceHuggingFaceOAuth } = await import("../lib/compute/device");
	const { failDeviceKeepCopy, turnOnDeviceKeepCopy } = await import("../lib/compute/hf-keep-device");
	const { vault, done } = deviceStage();
	try {
		const tokens = (scopes: string[]) => ({ accessToken: "t", refreshToken: null, expiresAt: null, scopes });
		await saveDeviceHuggingFaceOAuth(vault, tokens(["openid", "inference-api"]) as never, { name: "ada" } as never);
		const refused = await turnOnDeviceKeepCopy(vault, { hfClientId: "e8c565a1-23e8-40d5-99a7-dd9d01ff7cfd" }, fakeHub([], []).impl);
		assert.equal(refused.ok === false && refused.code, "needs_scope", "a sign-in that may not make a bucket");

		await saveDeviceHuggingFaceOAuth(vault, tokens(["openid", "contribute-repos"]) as never, { name: "ada" } as never);
		const hub = fakeHub([], []);
		const on = await turnOnDeviceKeepCopy(vault, { hfClientId: "e8c565a1-23e8-40d5-99a7-dd9d01ff7cfd" }, hub.impl);
		assert.deepEqual(on, { ok: true, bucket: "ada/action-editor" });
		assert.deepEqual(hub.calls, ["GET ada/action-editor", "POST ada/action-editor"]);
		const hf = () => listDeviceComputeConnections().find((c) => c.provider === "huggingface");
		assert.equal(hfKeepBucketFrom(hf()?.fields), "ada/action-editor");

		await saveDeviceHuggingFaceOAuth(vault, tokens(["openid", "contribute-repos"]) as never, { name: "ada" } as never);
		assert.equal(hfKeepBucketFrom(hf()?.fields), "ada/action-editor", "signing in again keeps keeping");

		failDeviceKeepCopy("Could not save to your bucket");
		assert.equal(hfKeepBucketFrom(hf()?.fields), null);
		assert.equal(hf()?.fields.keepCopyError, "Could not save to your bucket");
		assert.equal(hf()?.fields.bucket, "ada/action-editor", "the name stays for next time");
	} finally {
		done();
	}
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /const params = way === "device" \? withKeepCopy\(request\.params, deviceBucket\) : request\.params;/);
	assert.match(runner, /failDeviceKeepCopy\(note\)/);
});

test("the Space only computes: a job's inputs go when it ends, its results an hour later", () => {
	const app = read("workers/zerogpu-studio/app.py");
	assert.match(app, /RESULTS_KEEP_S = 3600/);
	assert.match(app, /API_JOBS\.pop\(job, None\)\n\s+_api_job_ended\(job, run, j\.get\("saver"\), last\)/, "a job that ends");
	assert.match(app, /API_JOBS\.pop\(job, None\)\n\s+_failed\(j, request\)\n\s+_api_job_ended\(job, j\["run"\], j\.get\("saver"\), j\["last"\]\)/, "a job that fails, once its record is written");
	assert.match(app, /if INPUT_DROP and not \(saver and getattr\(saver, "pending_start", None\)\)/, "inputs a bucket copy still waits for stay");
	assert.equal((app.match(/^\s+_sweep\(\)$/gm) ?? []).length, 2, "start and step sweep");
});

test("saved jobs: a bucket's files become jobs, newest first, found by job id, folder or link", async () => {
	const { groupSavedJobs, listSavedJobs, savedFileLink, savedJobDetails, savedJobQuery } = await import("../lib/compute/hf-saved-jobs");
	const files = [
		"2026-12-08/115128-image-1fa5bef17d/job.json",
		"2026-12-08/115128-image-1fa5bef17d/outputs/1fa5bef17d_img_00001_.png",
		"2026-12-10/110129-edit-72398b14e7/inputs/1-guest-pic.png",
		"2026-12-10/110129-edit-72398b14e7/job.json",
		"2026-12-10/110129-edit-72398b14e7/outputs/72398b14e7_edit_00001_.png",
		"2026-12-10/110129-edit-72398b14e7/settings.json",
		"notes.txt",
	].map((path) => ({ type: "file", path }));
	const jobs = groupSavedJobs(files);
	assert.deepEqual(
		jobs.map((j) => [j.folder, j.id, j.kind, j.startedAt, j.outputs.length, j.inputs.length, j.hasSettings]),
		[
			["2026-12-10/110129-edit-72398b14e7", "72398b14e7", "edit", "2026-12-10T11:01:29Z", 1, 1, true],
			["2026-12-08/115128-image-1fa5bef17d", "1fa5bef17d", "image", "2026-12-08T11:51:28Z", 1, 0, false],
		],
	);
	assert.equal(savedJobQuery(" 72398b14e7 "), "72398b14e7");
	assert.equal(savedJobQuery("2026-12-10/110129-edit-72398b14e7"), "72398b14e7");
	assert.equal(savedJobQuery("https://huggingface.co/buckets/ada/action-editor/tree/2026-12-10/110129-edit-72398b14e7/"), "72398b14e7");

	// Two pages, as the Hub sends them (Link: rel="next").
	const seen: string[] = [];
	const hub = (async (url: string, init?: RequestInit) => {
		seen.push(url);
		assert.equal((init?.headers as Record<string, string>).authorization, "Bearer t");
		const page2 = url.includes("cursor=2");
		return new Response(JSON.stringify(page2 ? files.slice(3) : files.slice(0, 3)), {
			status: 200,
			headers: page2 ? {} : { link: '<https://huggingface.co/api/buckets/ada/action-editor/tree?recursive=true&cursor=2>; rel="next"' },
		});
	}) as typeof fetch;
	assert.equal((await listSavedJobs({ token: "t", bucket: "ada/action-editor" }, hub)).length, 2);
	assert.equal(seen[0], "https://huggingface.co/api/buckets/ada/action-editor/tree?recursive=true");
	assert.deepEqual((await listSavedJobs({ token: "t", bucket: "ada/action-editor", id: "1fa5bef17d" }, hub)).map((j) => j.kind), ["image"]);
	const refused = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
	await assert.rejects(listSavedJobs({ token: "t", bucket: "ada/x" }, refused), /cannot read ada\/x/);

	// The account's token stays on our server: the tab gets the file host's short-lived address.
	const redirect = (async (url: string, init?: RequestInit) => {
		assert.equal(init?.redirect, "manual");
		assert.match(url, /\/buckets\/ada\/action-editor\/resolve\/2026-12-10%2F110129-edit-72398b14e7%2Fjob\.json$/);
		return new Response(null, { status: 302, headers: { location: "https://cdn.example/abc?sig=1" } });
	}) as typeof fetch;
	assert.equal(await savedFileLink({ token: "t", bucket: "ada/action-editor", path: "2026-12-10/110129-edit-72398b14e7/job.json" }, redirect), "https://cdn.example/abc?sig=1");

	const details = savedJobDetails('{"title":"raincoat","state":"done","gpu_seconds":25}', '{"prompt":"raincoat","save":true,"bucket":"ada/action-editor"}');
	assert.deepEqual(details, { title: "raincoat", state: "done", gpuSeconds: 25, settings: { prompt: "raincoat" } });

	// Finished results only: an interview's joined clip, a video's joined clip, a talking scene's last piece.
	const { savedJobResults } = await import("../lib/compute/hf-saved-jobs");
	const out = (kind: string, names: string[]) => savedJobResults({ kind, outputs: names.map((n) => `d/f/outputs/${n}`) }).map((p) => p.split("/").pop());
	assert.deepEqual(out("interview", ["a_interview_1.mp4", "a_iv_place_00001_.png", "a_line0_c0_video_00001_.mp4"]), ["a_interview_1.mp4"]);
	assert.deepEqual(out("video", ["a_seg0_00001_.mp4", "a_video_v1.mp4"]), ["a_video_v1.mp4"]);
	assert.deepEqual(out("talk", ["a_talk_c0_video_00001_.mp4", "a_talk_c1_video_00001_.mp4"]), ["a_talk_c1_video_00001_.mp4"]);
	assert.deepEqual(out("edit", ["a_edit_00001_.png", "a_edit_00002_.png"]), ["a_edit_00001_.png", "a_edit_00002_.png"]);
	assert.deepEqual(out("video", ["odd.mp4"]), ["odd.mp4"], "nothing named as a result: keep all");
	// The Space's upload links are dead after the job: the copy in inputs/ is named instead.
	const swapped = savedJobDetails(
		null,
		'{"images":["https://x.hf.space/gradio_api/file=/tmp/gradio/abc/guest-pic.png","https://x.hf.space/gradio_api/file=/tmp/gradio/def/gone.png"],"prompt":"p"}',
		["2026-12-10/110129-edit-72398b14e7/inputs/1-guest-pic.png"],
	);
	assert.deepEqual(swapped.settings, { images: ["2026-12-10/110129-edit-72398b14e7/inputs/1-guest-pic.png"], prompt: "p" });

	const route = read("app/api/compute/huggingface/studio/route.ts");
	assert.match(route, /if \(op === "saved" \|\| op === "savedJob"\) return savedJobs\(userId, body \?\? \{\}\);/);
	assert.doesNotMatch(route.slice(route.indexOf("async function savedJobs")), /token[^,;]*\}, \{ headers: NO_STORE \}/, "no answer carries the token");
});

test("storage before generation: a kept job starts only once the bucket has it, and makes nothing more while results are unsaved", async () => {
	const app = read("workers/zerogpu-studio/app.py");
	const start = app.slice(app.indexOf("def api_start"), app.indexOf("def api_step"));
	assert.match(start, /if params\.get\("save"\) and \(why or job\["saver"\] is None or job\["saver"\]\.error\):/);
	assert.match(start, /API_JOBS\.pop\(run\.id, None\)[\s\S]*"refused": True, "files": \[\][\s\S]*"status": f"Not started/, "an answer: Gradio drops an error's message");
	assert.ok(start.indexOf("Not started") < start.indexOf('out = {"job"'), "refused before the job is handed out");
	const step = app.slice(app.indexOf("def api_step"), app.indexOf("def api_stop"));
	assert.ok(step.indexOf('"save_blocked": True') < step.indexOf("state = _advance(j)"), "the gate comes before the next GPU call");
	assert.match(step, /if saver is not None and not j\["run"\]\.stop:/, "stop still ends the job and keeps what is finished");
	assert.match(app, /self\.guarded\("the results", \[\(p, "outputs\/" \+ os\.path\.basename\(p\)\) for p in new\] \+ \[self\._meta_item\(\)\]\)/, "job.json grows with each output");
	assert.match(app, /if saver is not None and saver\.error and saver\.unsaved\(_files_in\(last\)\):[\s\S]{0,120}return/, "unsaved results are not deleted after the hour");

	const { readStudioStream } = await import("../lib/compute/hf-studio");
	const answer = readStudioStream(
		`event: complete\ndata: ${JSON.stringify([{ job: "j1", done: false, save_blocked: true, save_error: "HfHubHTTPError: 403", files: [] }])}`,
	);
	assert.equal(answer.saveBlocked, true);
	assert.equal(answer.saveError, "HfHubHTTPError: 403");

	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /if \(answer\.saveBlocked\) \{[\s\S]*?\+\+blocked <= SAVE_RETRIES[\s\S]*?answer = await call\("stop", \[answer\.job\], opts\.signal\);\s*break;/);
});

test("the bucket is not optional: made at connect, and no Hugging Face job starts without it", () => {
	const panel = read("packages/actioneditor-editor/editor/settings/ComputeConnectionsPanel.tsx");
	assert.doesNotMatch(panel, /type="checkbox"[\s\S]{0,200}hfKeepBucketFrom/, "no switch to turn it off");
	// Connecting is one piece of code, used by Settings → Keys and by "Sign in again" on My GPU.
	const connect = read("packages/actioneditor-editor/editor/settings/compute-connect.ts");
	assert.match(connect, /signInWithHuggingFace\(\{ clientId: opts\.clientId, scopes: hfSignInScopes\(had\) \}\);\s*let bucketError/, "connect asks for the bucket permission (hfSignInScopes always holds it)");
	assert.match(connect, /callCompute\("PUT", \{ provider: "huggingface", oauth: oauthBody\(tokens\), keepCopy: true, \.\.\.opts\.as \}\)/);
	assert.match(connect, /bucketError = await makeDeviceBucketNow\(v, opts\.clientId\);/, "a guest's bucket is made at connect too");
	assert.match(connect, /callCompute\("PATCH", \{ provider: "huggingface", keepCopy: true, connection \}\)/, "a pasted token gets its bucket too");
	const keys = read("packages/actioneditor-editor/editor/settings/KeysPanel.tsx");
	for (const src of [keys, panel]) assert.match(src, /connectHuggingFaceSignIn\(/);
	assert.match(keys, /connectComputeKey\(/);
	assert.match(panel, /t\("bucketMake"\)/);

	const route = read("app/api/compute/huggingface/studio/route.ts");
	const start = route.slice(route.indexOf('if (fn === "start")'));
	assert.ok(start.indexOf("await ensureStudioBucket(userId, connection)") < start.indexOf("withKeepCopy(signed, connection.bucket)"));
	const call = read("lib/compute/hf-studio-call.ts");
	assert.match(call, /if \(connection\.bucket\) return connection\.bucket;/);
	assert.match(call, /setHfKeepCopy\(getServiceSupabase\(\), userId, true/, "one try to make it");
	assert.match(call, /"no_bucket"/);
	// A person's own Space's wall fixes are saved to the bucket before they start too.
	assert.match(read("app/api/worker/studio-edit/route.ts"), /withKeepCopy\(data\[1\] as Record<string, unknown>, await ensureStudioBucket\(forUser, connection\)\)/);

	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.ok(
		runner.indexOf('if (way === "device" && !hfKeepBucketFrom(') < runner.indexOf("names = await uploadToSpace("),
		"a guest's job is refused before its inputs are sent",
	);
});

test("Hugging Face sign-in: a newer sign-in quietly ends one still waiting; another sign-in's answer is ignored", () => {
	const oauth = read("lib/compute/hf-oauth.ts");
	assert.match(oauth, /if \(d\.state !== state\) return;/, "another sign-in's answer is not an error");
	assert.doesNotMatch(oauth, /did not match this window/);
	assert.ok(oauth.indexOf("endWaiting?.(new HfSignInReplaced())") > oauth.indexOf('window.open("about:blank"'), "the popup opens first, still inside the click");
	const panel = read("packages/actioneditor-editor/editor/settings/ComputeConnectionsPanel.tsx");
	assert.match(panel, /replaced = e instanceof HfSignInReplaced;\s*if \(!replaced\) toast\.error/);
	assert.match(panel, /disabled=\{busy != null && busy !== "huggingface-oauth"\} onClick=\{\(\) => void connectHf\(where\)\}/);
	const keys = read("packages/actioneditor-editor/editor/settings/KeysPanel.tsx");
	assert.match(keys, /replaced = e instanceof HfSignInReplaced;\s*if \(!replaced && !\(e instanceof Cancelled\)\) setNote/);
	assert.match(keys, /disabled=\{busy && !signingIn\}/);
});

test("a locked key vault asks for the master password on the page instead of failing the job", () => {
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	const token = runner.slice(runner.indexOf("async function deviceToken("));
	assert.ok(token.indexOf('askToUnlock({ provider: "Hugging Face", signal })') < token.indexOf("throw new Error(\"Unlock your key vault"), "asks before giving up");
	assert.match(token, /forgetUnlockDeclines\(\);/, "each press asks again");
	assert.match(runner, /deviceCall\(fetchImpl, await deviceToken\(opts\.signal\)\)/, "stopping the job stops the wait");
});

test("upscale: a video (or a still) goes to the studio's Real-ESRGAN, with a budget for its length", () => {
	assert.deepEqual(studioRequestFor("upscale", { video: "upload:v", scale: 2, seconds: 45 }), {
		kind: "upscale",
		params: { video: "upload:v", scale: 2, budget: 6 },
	});
	// A still when there is no video; the scale held to 1.1–4.
	assert.deepEqual(studioRequestFor("upscale", { images: ["upload:p"], scale: 9 }).params, { image: "upload:p", scale: 4, budget: 3 });
	assert.equal(studioRequestFor("upscale", { video: "upload:v" }).params.scale, 2);
	assert.throws(() => studioRequestFor("upscale", {}), HfStudioUnsupported);
	assert.equal(studioUpscaleBudget(undefined, true), 7, "unknown length: the Space's 60 s cap");
	assert.equal(studioUpscaleBudget(600, true), 20, "never past 20 minutes");

	// The runner sends the video as a video, and the route takes it.
	const runner = read("packages/actioneditor-editor/services/hf-studio-runner.ts");
	assert.match(runner, /const sourceVideo = kindName === "upscale" && values\.image instanceof File && values\.image\.type\.startsWith\("video\/"\)/);
	assert.match(runner, /video: sourceVideo \? names\[pictures\.length\] : undefined,/);
	const route = read("app/api/compute/huggingface/studio/route.ts");
	assert.match(route, /"video\/mp4": "mp4"/);
	assert.match(route, /const KINDS = new Set\(\[[^\]]*"upscale"[^\]]*\]\)/);

	// The Space: the kind, its pinned weights, and the same model choice as the boxes and the desktop app.
	const app = read("workers/zerogpu-studio/app.py");
	assert.match(app, /if kind == "upscale":/);
	assert.match(app, /"realesr-animevideov3": \("https:\/\/github\.com\/xinntao\/Real-ESRGAN\/releases\/download\/v0\.2\.5\.0\/realesr-animevideov3\.pth",\s*"b8a8376811077954d82ca3fcf476f1ac3da3e8a68a4f4d71363008000a18b75d"\)/);
	assert.match(app, /return "realesrgan-x4plus" if not video and scale >= 4 else "realesr-animevideov3"/);
	const desktop = read("lib/desktop/comfy/upscale.ts");
	assert.match(desktop, /if \(!video && scale === 4\) return \{ model: "realesrgan-x4plus", scale: 4 \};\n\treturn \{ model: "realesr-animevideov3", scale \};/);
	assert.match(app, /UPSCALE_MAX_LONG = 3840/);
});

test("a sleeping studio Space is woken and waited for, a broken one says so", async () => {
	const { studioStageStep } = await import("../lib/compute/hf-studio");
	assert.equal(studioStageStep("RUNNING"), "ready");
	assert.equal(studioStageStep("SLEEPING"), "wake");
	assert.equal(studioStageStep("RUNNING_APP_STARTING"), "wait");
	assert.equal(studioStageStep("RUNTIME_ERROR"), "down");
	assert.equal(studioStageStep(undefined), "ready", "no answer from Hugging Face: try the job");

	const { studioAwake } = await import("../packages/actioneditor-editor/services/hf-studio-runner");
	let clock = 0;
	const stages = ["SLEEPING", "RUNNING_APP_STARTING", "RUNNING"];
	const asked: string[] = [];
	let waking = 0;
	const fetchImpl = async (url: string) => {
		asked.push(url.includes("huggingface.co/api") ? "runtime" : url.replace(HF_STUDIO_ORIGIN, ""));
		return url.includes("huggingface.co/api") ? Response.json({ stage: stages.shift() ?? "RUNNING" }) : Response.json({ app_id: 1 });
	};
	await studioAwake(fetchImpl, () => waking++, { now: () => clock, sleep: async (ms) => void (clock += ms) });
	assert.deepEqual(asked, ["runtime", "/gradio_api/app_id", "runtime", "runtime"], "woken once, then waited for");
	assert.equal(waking, 2);

	await assert.rejects(
		studioAwake(async () => Response.json({ stage: "RUNTIME_ERROR" }), () => {}),
		/not running \(RUNTIME_ERROR\)/,
	);
	clock = 0;
	await assert.rejects(
		studioAwake(async () => Response.json({ stage: "BUILDING" }), () => {}, { now: () => clock, sleep: async (ms) => void (clock += ms) }),
		/did not start in 10 minutes/,
	);
	// Hugging Face's API not answering does not hold the job up.
	await studioAwake(async () => {
		throw new Error("offline");
	}, () => assert.fail("no waking"));
});

test("exact picture sizes: the app and the Space round a size the same way", async () => {
	const { studioExactSize } = await import("../lib/compute/hf-studio");
	assert.deepEqual(studioExactSize(1000, 700), { width: 992, height: 688 }, "steps of 16, rounded down");
	assert.deepEqual(studioExactSize(3000, 3000), { width: 1248, height: 1248 }, "over 1.5 megapixels: scaled down, same shape");
	assert.deepEqual(studioExactSize(100, 4000), { width: 256, height: 2048 }, "each side 256 to 2048");
	assert.equal(studioExactSize(undefined, 512), null);
	assert.equal(studioExactSize(0, 512), null);
	// An edit given a size draws at it; without one it keeps picture 1's shape.
	const edit = studioRequestFor("image_edit", { prompt: "x", images: ["upload:a"], width: 1080, height: 1350 });
	assert.deepEqual([edit.params.size, edit.params.width, edit.params.height], ["4:5", 1072, 1344]);

	// The Space's own function, run on the same sizes.
	const app = read("workers/zerogpu-studio/app.py");
	const fn = /EXACT_SIDE = [\s\S]*?\n(?=\n\ndef make_image)/.exec(app)?.[0];
	assert.ok(fn, "exact_size is in the Space");
	const sizes = [
		[1000, 700],
		[3000, 3000],
		[100, 4000],
		[1080, 1920],
		[1456, 624],
		[2048, 2048],
		[333, 777],
	];
	const { execFileSync } = await import("node:child_process");
	const script = `import math, json\n${fn}\nprint(json.dumps([exact_size(w, h) for w, h in ${JSON.stringify(sizes)}] + [exact_size(None, 5), exact_size("x", 5)]))`;
	const fromSpace = JSON.parse(execFileSync("python3", ["-I", "-c", script], { encoding: "utf8" })) as Array<[number, number] | null>;
	assert.deepEqual(
		fromSpace,
		[...sizes.map(([w, h]) => {
			const s = studioExactSize(w, h);
			return s ? [s.width, s.height] : null;
		}), null, null],
	);
});

test("room and object_bake: Blender's jobs, with no seed and nothing drawn", () => {
	const room = { id: "r1", name: "Kitchen", kind: "room", storey: 0, sizeMeters: { x: 4, y: 2.6, z: 3 }, photos: [{ url: "https://m.test/far.jpg", face: "PosZ" }] };
	assert.equal(hfStudioRunsKind("room"), true);
	assert.equal(hfStudioRunsKind("object_bake"), true);
	assert.deepEqual(studioRequestFor("room", { room, seed: 7 }), { kind: "room", params: { room } });
	assert.throws(() => studioRequestFor("room", { room: { ...room, sizeMeters: { x: 4, y: 0, z: 3 } } }), HfStudioUnsupported);
	assert.throws(() => studioRequestFor("room", {}), HfStudioUnsupported);
	assert.deepEqual(studioRequestFor("object_bake", { source: "https://app.test/api/storage/output/t", ops: ["recenter", "unitScale"], seed: 3 }), {
		kind: "object_bake",
		params: { source: "https://app.test/api/storage/output/t", ops: ["recenter", "unitScale"] },
	});
	assert.throws(() => studioRequestFor("object_bake", { source: "file:///x.glb" }), HfStudioUnsupported);
});

test("an answer that goes silent is given up, and one that keeps coming is read to its end", async () => {
	const { readAlive } = await import("@/packages/actioneditor-editor/services/hf-studio-runner");
	const stream = (parts: string[], close: boolean) =>
		new Response(
			new ReadableStream({
				async start(c) {
					for (const part of parts) {
						await new Promise((r) => setTimeout(r, 30));
						c.enqueue(new TextEncoder().encode(part));
					}
					if (close) c.close();
				},
			}),
		);
	assert.equal(await readAlive(stream(["a", "b", "c", "d"], true), 80), "abcd", "longer in all than the limit");
	await assert.rejects(readAlive(stream(["a"], false), 80), /stopped answering/);
});
