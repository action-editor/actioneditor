import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { isTinyTranscriptModel } from "../lib/transcript/stt-model";
import {
	chunkOf,
	chunkTargetKey,
	isTranscriptOwnerId,
	resumeFromChunks,
	runningJobResult,
	transcribePersistUpdates,
	transcribeWriteTarget,
	transcriptPreview,
} from "../lib/fleet/transcribe-persist";
import { ideasTranscriptGate } from "../lib/mcp/tools/transcripts";
import { createTranscribeReady, readyFromNvidiaSmi } from "../workers/transcribe/src/ready.mjs";
import {
	BODY_SAVE_EVERY_MS,
	CHUNK_SEC,
	TRANSCRIBE_MODEL_ID,
	chunkPlan,
	chunkSaveResult,
	createTurnTaker,
	filterWords,
	instanceIdFromEnv,
	joinWords,
	languageOf,
	mergeParts,
	pickNextSession,
	sourcesOf,
	transcriptDocument,
} from "../workers/transcribe/src/merge.mjs";
import { transcribeStatusMessage } from "../lib/transcript/status";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const env = (vars: Record<string, string>) => vars as unknown as NodeJS.ProcessEnv;

test("chunks alternate users until the shorter file is done", () => {
	const sessions = [
		{ userId: "u1", chunks: 7 },
		{ userId: "u2", chunks: 3 },
	];
	const order = [];
	let last = null;
	while (sessions.some((s) => s.chunks > 0)) {
		const open = sessions.filter((s) => s.chunks > 0);
		const next = pickNextSession(open, last);
		order.push(next.userId);
		next.chunks -= 1;
		last = next.userId;
	}
	assert.deepEqual(order, [
		"u1",
		"u2",
		"u1",
		"u2",
		"u1",
		"u2",
		"u1",
		"u1",
		"u1",
		"u1",
	]);
});

test("audio at or under one chunk is not split", () => {
	assert.equal(CHUNK_SEC, 60);
	assert.equal(chunkPlan(30).length, 1);
	assert.equal(chunkPlan(60).length, 1);
	const longer = chunkPlan(61);
	assert.ok(longer.length > 1);
	assert.equal(longer[1].startSec, 50);
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /CHUNK_DURATION_SEC = 60/);
	assert.equal(transcribeStatusMessage("Local Browser", 0, 20), "Local Browser · Chunk 1 of 20");
	assert.equal(transcribeStatusMessage("Cloud", 3, 7), "Cloud · Chunk 4 of 7");
	assert.match(read("workers/transcribe/src/server.mjs"), /Cloud · Chunk/);
	assert.match(read("public/mcp/job-heartbeat-worker.js"), /chunksDone/);
	assert.match(browser, /CHUNK_OVERLAP_SEC = 10/);
});

test("word filter drops empty and inverted times", () => {
	const words = filterWords([
		{ text: "hello", start: 0.1, end: 0.4 },
		{ text: "  ", start: 0.4, end: 0.5 },
		{ text: "nope", start: 1, end: 1 },
		{ word: "there", start: 0.5, end: 0.9 },
	]);
	assert.deepEqual(words, [
		{ text: "hello", start: 0.1, end: 0.4 },
		{ text: "there", start: 0.5, end: 0.9 },
	]);
});

test("split sources merge in global seconds and drop the overlap", () => {
	const doc = mergeParts(
		[
			{
				startSec: 0,
				words: [
					{ text: "hello", start: 0, end: 0.4 },
					{ text: "there", start: 9.2, end: 9.6 },
				],
			},
			{
				startSec: 9,
				words: [
					{ text: "there", start: 0.3, end: 0.7 },
					{ text: "friend", start: 1.2, end: 1.8 },
				],
			},
		],
		12,
	);
	assert.equal(doc.model, TRANSCRIBE_MODEL_ID);
	assert.deepEqual(
		doc.words.map((w) => w.text),
		["hello", "there", "friend"],
	);
	assert.equal(doc.words[2].start, 10.2);
	assert.equal(doc.duration_sec, 12);
	assert.equal(isTinyTranscriptModel(doc.model), false);
});

test("each transcribe tool names its table, and a failure has no transcript body", () => {
	assert.equal(
		transcribeWriteTarget("source_transcribe", {
			provider: "HighLevel",
			fileId: "f1",
		})?.table,
		"external_media_transcripts",
	);
	assert.equal(
		transcribeWriteTarget("project_transcribe", {
			projectId: "p1",
			itemId: "i1",
		})?.table,
		"library_items",
	);
	assert.equal(transcribeWriteTarget("source_transcribe", {}) , null);
	const preview = transcriptPreview({
		text: "hello there",
		words: [
			{ text: "hello", start: 0, end: 0.2 },
			{ text: "there", start: 0.2, end: 0.4 },
		],
		duration_sec: 1,
	});
	assert.equal(preview.wordCount, 2);
	assert.equal(preview.textPreview, "hello there");
	assert.equal("transcript" in preview, false);
});

test("opening a job reports the chunk count without replacing stored words", () => {
	const empty = chunkSaveResult(mergeParts([]), 0, 20);
	assert.equal("transcript" in empty, false);
	assert.equal(empty.chunksDone, 0);
	assert.equal(empty.chunksTotal, 20);
	const withWords = chunkSaveResult(
		mergeParts([{ startSec: 0, words: [{ text: "hello", start: 0, end: 0.4 }] }]),
		1,
		20,
	);
	const savedWords = (
		withWords as { transcript?: { words?: unknown[] } }
	).transcript?.words;
	assert.equal(savedWords?.length, 1);
	const opened = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "running",
		result: empty,
		nowIso: "2026-09-24T00:00:00.000Z",
	});
	assert.equal("transcript_json" in opened, false);
	assert.equal("transcript_text" in opened, false);
	assert.equal("transcript_error" in opened, false);
	assert.equal(opened.transcript_chunks_total, 20);
	assert.equal(opened.transcript_status, "processing");
});

test("a finished transcript clears the previous error", () => {
	const saved = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "done",
		result: {
			transcript: {
				text: "hello",
				words: [{ text: "hello", start: 0, end: 0.4 }],
			},
			chunksDone: 2,
			chunksTotal: 2,
		},
		nowIso: "2026-09-24T00:00:00.000Z",
	});
	assert.equal(saved.transcript_error, null);
	assert.equal(saved.transcript_status, "done");
	assert.equal(
		(saved.transcript_json as { text?: string }).text,
		"hello",
	);
	const failed = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "error",
		error: "Cancelled by caller (stuck job)",
		result: {
			transcript: { text: "stale", words: [{ text: "stale", start: 0, end: 0.2 }] },
		},
		nowIso: "2026-09-24T00:00:00.000Z",
	});
	assert.equal(failed.transcript_error, "Cancelled by caller (stuck job)");
	assert.equal("transcript_json" in failed, false);
	const silent = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "error",
		error: "no audio track",
		nowIso: "2026-09-24T00:00:00.000Z",
	});
	assert.equal(silent.transcript_status, "skipped");
	assert.equal(silent.transcript_error, null);
});

test("a non-uuid user id is not written as created_by", () => {
	assert.equal(isTranscriptOwnerId("salad-transcribe-smoke"), false);
	assert.equal(
		isTranscriptOwnerId("11111111-1111-4111-8111-111111111111"),
		true,
	);
	assert.equal(ideasTranscriptGate("processing", 12), "use");
	assert.equal(ideasTranscriptGate("processing", 0), "wait");
	assert.equal(ideasTranscriptGate("done", 3), "use");
	assert.equal(ideasTranscriptGate(undefined, 0), "missing");
});

test("a missing GPU leaves readiness down", () => {
	assert.equal(readyFromNvidiaSmi("").ok, false);
	assert.equal(readyFromNvidiaSmi("NVIDIA GeForce GTX 1650, 4096 MiB").ok, true);
	const ready = read("workers/transcribe/src/ready.mjs");
	assert.match(ready, /nvidia-smi/);
	assert.match(ready, /warmup/);
	const docker = read("workers/transcribe/Dockerfile");
	assert.match(docker, /ctranslate2==3\.24\.0/);
	assert.match(docker, /faster-whisper==0\.10\.1/);
	assert.match(docker, /nvidia\/cuda:11\.8\.0-cudnn8-runtime/);
	assert.doesNotMatch(docker, /preprocessor_config\.json/);
	assert.match(docker, /ARG WHISPER_REPO=Systran\/faster-whisper-small\n/, "the multilingual model");
	assert.match(docker, /ARG WHISPER_REVISION=[0-9a-f]{40}\n/, "pinned");
	assert.match(docker, /sha256sum -c/, "checked");
	assert.doesNotMatch(docker, /small\.en\//, "small.en is not baked beside it");
	assert.doesNotMatch(docker, /playwright|chromium/i);
});

test("the transcribe image builds on its own workflow", () => {
	const wf = read(".github/workflows/build-transcribe.yml");
	assert.match(wf, /file: \.\/workers\/transcribe\/Dockerfile/);
	assert.equal(wf.match(/file: \.\/.*Dockerfile/g)?.length, 1);
	assert.doesNotMatch(wf, /workers\/ai-image-video\/\*\*/);
	assert.match(wf, /workers\/transcribe\/\*\*/);
	const worker = read(".github/workflows/build-ai-image-video.yml");
	assert.doesNotMatch(worker, /workers\/transcribe/);
});

test("try cloud transcription is worker-only so an open tab cannot claim it", () => {
	const route = readFileSync(
		join(process.cwd(), "app/api/source-transcribe/offload/route.ts"),
		"utf8",
	);
	assert.match(route, /preferContainer: true,[\s\S]{0,400}__workerOnly: true/);
	const relay = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"),
		"utf8",
	);
	assert.match(relay, /if \(job\.args\?\.__workerOnly && !isSaladWorker\(\)\) return false;/);
});

test("the card takes one chunk at a time and turns alternate between users", async () => {
	const turns = createTurnTaker();
	const a = { userId: "u1" };
	const b = { userId: "u2" };
	const order: string[] = [];
	// Two sessions each ask for three turns, as the server does before each chunk.
	const runner = async (session: { userId: string }, chunks: number) => {
		for (let i = 0; i < chunks; i++) {
			await turns.take(session);
			assert.equal(turns.busy, true);
			order.push(session.userId);
			await new Promise((r) => setImmediate(r));
			turns.release();
		}
	};
	await Promise.all([runner(a, 3), runner(b, 2)]);
	assert.deepEqual(order, ["u1", "u2", "u1", "u2", "u1"]);
	assert.equal(turns.busy, false);
	assert.equal(turns.waitingCount, 0);
});

test("a bad url fails before any disk is used, and parts are checked the same way", () => {
	assert.throws(() => sourcesOf({}), /url is required/);
	assert.throws(() => sourcesOf({ url: "not a url" }), /not absolute/);
	assert.throws(() => sourcesOf({ url: "file:///etc/passwd" }), /http\(s\)/);
	assert.throws(
		() => sourcesOf({ parts: [{ url: "https://a/x.mp4", startSec: 0 }, { url: "", startSec: 50 }] }),
		/url is required/,
	);
	assert.deepEqual(sourcesOf({ url: "https://a/x.mp4" }), [{ url: "https://a/x.mp4", startSec: 0 }]);
	assert.deepEqual(
		sourcesOf({ parts: [{ url: "https://a/1.mp4" }, { url: "https://a/2.mp4", startSec: "50" }] }),
		[
			{ url: "https://a/1.mp4", startSec: 0 },
			{ url: "https://a/2.mp4", startSec: 50 },
		],
	);
	const server = read("workers/transcribe/src/server.mjs");
	assert.match(server, /const sources = sourcesOf\(args\);\n\tconst dir = await mkdtemp/, "url check precedes mkdtemp");
	assert.match(server, /await rm\(dir, \{ recursive: true, force: true \}\)\.catch\(\(\) => \{\}\);\n\t\tthrow e;/, "dir removed on throw");
	assert.equal(instanceIdFromEnv(env({ SALAD_MACHINE_ID: "m1" })), "salad-transcribe-m1");
	assert.equal(instanceIdFromEnv(env({ WORKER_INSTANCE_ID: "x", SALAD_MACHINE_ID: "m1" })), "x");
	assert.equal(instanceIdFromEnv(env({})), "salad-transcribe-local");
});

test("the transcript carries the job's language, or the one Whisper heard", () => {
	assert.equal(languageOf(undefined), null, "none named: Whisper listens for it");
	assert.equal(languageOf(" FR "), "fr");
	assert.equal(languageOf("pt-BR"), "pt");
	assert.equal(languageOf("zh_CN"), "zh");
	assert.equal(languageOf("<script>"), null);
	assert.equal(transcriptDocument([], null).language, "en", "no speech says English");
	assert.equal(mergeParts([{ startSec: 0, words: [{ text: "hola", start: 0, end: 1 }] }], null, "es").language, "es");
	assert.equal(TRANSCRIBE_MODEL_ID, "Systran/faster-whisper-small");
	const py = read("workers/transcribe/src/transcribe.py");
	assert.match(py, /sys\.argv\[2\] if len\(sys\.argv\) > 2/, "language is the second argument");
	assert.match(py, /lang == "auto"/, "auto lets Whisper name the language");
	assert.match(py, /is_multilingual/, "an English-only model is not asked for another language");
	assert.match(py, /"requested_language": language/);
	const server = read("workers/transcribe/src/server.mjs");
	assert.match(server, /\["transcribe\.py", wav, language \?\? "auto"\]/);
	assert.match(server, /language: languageOf\(args\.language\)/);
	assert.match(server, /if \(!session\.language && local\.words\?\.length\) session\.language = languageOf\(local\.language\)/, "the first chunk with speech settles the language");
});

test("Chinese and Japanese words join without spaces, other words with one", () => {
	assert.equal(joinWords(["你好,", "我是", "Content", "Rewards", "AI", "的", "COB。"]), "你好,我是Content Rewards AI的COB。");
	assert.equal(joinWords(["こんにちは、", "Content", "です。"]), "こんにちは、Contentです。");
	assert.equal(joinWords(["Hola,", " soy", "Alex"]), "Hola, soy Alex");
	const doc = mergeParts([{ startSec: 0, words: [{ text: "今天", start: 0, end: 0.4 }, { text: "很好", start: 0.4, end: 0.9 }] }], null, "zh");
	assert.equal(doc.text, "今天很好");
	assert.equal(doc.language, "zh");
});

test("one warmup is shared between /readyz and the loop", async () => {
	const calls: string[] = [];
	const gate: { release?: () => void } = {};
	const exec = async (bin: string, args: string[]) => {
		calls.push(`${bin} ${args[0]}`);
		if (bin === "nvidia-smi") return { stdout: "NVIDIA GeForce GTX 1650, 4096 MiB" };
		await new Promise<void>((r) => {
			gate.release = r;
		});
		return { stdout: "{}" };
	};
	const ready = createTranscribeReady({ exec: exec as never });
	const first = ready.transcribeReady();
	const second = ready.transcribeReady();
	await new Promise((r) => setImmediate(r));
	assert.equal(ready.warming, true);
	assert.equal(calls.filter((c) => c.startsWith("python3")).length, 1, "the second caller joins the first warmup");
	gate.release?.();
	assert.deepEqual(await first, { ok: true });
	assert.deepEqual(await second, { ok: true });
	assert.equal(ready.warmed, true);
	await ready.transcribeReady();
	assert.equal(calls.filter((c) => c.startsWith("python3")).length, 1, "a warm model is not warmed again");
});

test("a warmup that fails is retried on the next readiness check", async () => {
	let fail = true;
	const exec = async (bin: string) => {
		if (bin === "nvidia-smi") return { stdout: "NVIDIA GeForce GTX 1650, 4096 MiB" };
		if (fail) throw Object.assign(new Error("boom"), { stderr: "CUDA init failed" });
		return { stdout: "{}" };
	};
	const ready = createTranscribeReady({ exec: exec as never });
	assert.deepEqual(await ready.transcribeReady(), { ok: false, reason: "CUDA init failed" });
	assert.equal(ready.warmed, false);
	fail = false;
	assert.deepEqual(await ready.transcribeReady(), { ok: true });
});

test("the transcribe server runs on the shared Salad job loop", () => {
	const server = read("workers/transcribe/src/server.mjs");
	assert.match(server, /from "\.\.\/\.\.\/ai-image-video\/src\/salad-job-loop\.mjs"/);
	assert.match(server, /createSaladJobLoop\(\{/);
	assert.match(server, /pendingKeys: \["transcribeJobs"\]/);
	assert.match(server, /family: "transcribe"/);
	assert.match(server, /onShutdown: async \(job\)/, "a replaced replica saves where each file is");
	assert.match(server, /if \(saved\?\.ok === false\) return "unsaved"/, "a failed PATCH is not a claim");
	assert.match(server, /trackChild\(pending\.child\)/, "a cancel reaches ffmpeg and Python");
	assert.match(server, /Cloud · Chunk/);
	assert.match(server, /resume: skipping/);
	for (const gone of ["setInterval(", "process.exit", 'status: "error"', "res.json().catch"]) {
		assert.equal(server.includes(gone), false, `${gone} belongs to the shared loop now`);
	}
});

test("the transcribe image is Salad-only and copies the shared loop", () => {
	const docker = read("workers/transcribe/Dockerfile");
	assert.doesNotMatch(docker, /> \/root\/onstart\.sh|chmod 755 \/root\/onstart\.sh/, "no Clore restart hook");
	assert.match(docker, /workers\/ai-image-video\/src\/salad-job-loop\.mjs workers\/ai-image-video\/src\/job-cancel\.mjs workers\/ai-image-video\/src\/drain-policy\.mjs \/opt\/transcribe\/ai-image-video\/src\//);
	assert.match(docker, /WORKDIR \/opt\/transcribe\/transcribe\/src/, "the repo layout, so ../../ai-image-video/src resolves");
	assert.match(docker, /echo transcribe > \/opt\/ec\/image-family/);
	assert.match(docker, /WORKER_IMAGE_FAMILY=transcribe/);
	assert.match(docker, /STOPSIGNAL SIGTERM/);
	assert.match(docker, /CMD \["node", "server\.mjs"\]/);
	const wf = read(".github/workflows/build-transcribe.yml");
	for (const file of [
		"workers/ai-image-video/src/salad-job-loop.mjs",
		"workers/ai-image-video/src/job-cancel.mjs",
		"workers/ai-image-video/src/drain-policy.mjs",
		"workers/ai-image-video/src/wake-cadence.mjs",
	]) {
		assert.ok(wf.includes(`"${file}"`), `${file} triggers the build`);
	}
	assert.match(wf, /WORKER_IMAGE_TAG=transcribe-sha-\$\{\{ steps\.pin\.outputs\.short \}\}/);
	const group = JSON.parse(read("workers/transcribe/salad-container-group.json"));
	assert.equal(group.container.environment_variables.WORKER_IMAGE_FAMILY, "transcribe");
	// Only the loop's own imports: the job loop must not pull the controller's modules into this image.
	const loop = read("workers/ai-image-video/src/salad-job-loop.mjs");
	const imports = [...loop.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
	assert.deepEqual(imports, ["./claim-v2-client.mjs", "./drain-policy.mjs", "./job-cancel.mjs", "./wake-cadence.mjs"]);
	const policy = read("workers/ai-image-video/src/drain-policy.mjs");
	assert.deepEqual([...policy.matchAll(/from "([^"]+)"/g)].map((m) => m[1]), []);
	const cancel = read("workers/ai-image-video/src/job-cancel.mjs");
	assert.deepEqual([...cancel.matchAll(/from "([^"]+)"/g)].map((m) => m[1]), ["node:async_hooks"]);
});

test("the first transcript on a fresh page loads the model before reading its id", async () => {
	const { ensureTimestampedStt } = await import("../lib/transcript/stt-model");
	const w: Record<string, unknown> = {};
	await ensureTimestampedStt(w, async () => {
		// What the bridge script does: the function exists, the id does not yet.
		w.__CFS_sttGenerate = () => {};
		w.__CFS_preloadAi = async () => {
			w.__CFS_sttModelId = "onnx-community/whisper-small.en_timestamped";
			return { ok: true, model: w.__CFS_sttModelId };
		};
	});
	assert.equal(w.__CFS_sttModelId, "onnx-community/whisper-small.en_timestamped");
	const failing = { __CFS_sttGenerate: () => {}, __CFS_preloadAi: async () => { throw new Error("no adapter"); } };
	await assert.rejects(ensureTimestampedStt(failing, async () => {}), /speech model failed to load: no adapter/);
	const tiny = { __CFS_sttGenerate: () => {}, __CFS_preloadAi: async () => ({ ok: true, model: "Xenova/whisper-tiny.en" }) };
	await assert.rejects(ensureTimestampedStt(tiny, async () => {}), /speech model failed to load/);
	await ensureTimestampedStt({ __CFS_sttGenerate: () => {} }, async () => {});
});

test("each fresh-page STT failure names the step that failed", async () => {
	const { ensureTimestampedStt, describeLoadError } = await import("../lib/transcript/stt-model");
	// The scripts never defined the bridge.
	await assert.rejects(ensureTimestampedStt({}, async () => {}), /failed to load: the speech scripts did not load on this page$/);
	// The preload answered without the timestamped model.
	const tiny = { __CFS_sttGenerate: () => {}, __CFS_preloadAi: async () => ({ ok: true, model: "Xenova/whisper-tiny.en" }) };
	await assert.rejects(ensureTimestampedStt(tiny, async () => {}), /ok=true model=Xenova\/whisper-tiny\.en$/);
	const empty = { __CFS_sttGenerate: () => {}, __CFS_preloadAi: async () => ({ ok: false }) };
	await assert.rejects(ensureTimestampedStt(empty, async () => {}), /ok=false model=none$/);
	// ONNX Runtime's wasm can throw a bare number or an Error with no message.
	const code = { __CFS_sttGenerate: () => {}, __CFS_preloadAi: async () => { throw 12345; } };
	await assert.rejects(ensureTimestampedStt(code, async () => {}), /failed to load: error code 12345$/);
	assert.equal(describeLoadError(new Error("")), "Error with no message");
	assert.equal(describeLoadError(""), "an empty error");
});

test("loadAsrPipeline names the model it tried and what it threw", async () => {
	const { loadAsrPipeline } = await import("../public/cfs-web/stt-model.js");
	await assert.rejects(
		loadAsrPipeline(async () => {
			throw 777;
		}),
		/failed to load: error code 777 \(onnx-community\/whisper-small_timestamped on (?:wasm|webgpu)\)$/,
	);
	await assert.rejects(
		loadAsrPipeline(async () => {
			throw new Error("");
		}),
		/failed to load: Error with no message \(onnx-community\/whisper-small_timestamped on (?:wasm|webgpu)\)$/,
	);
});

test("a chunk save carries only that chunk's words unless the body is due", () => {
	const merged = mergeParts([{ startSec: 0, words: [{ text: "hello", start: 0, end: 0.4 }] }]);
	const lean = chunkSaveResult(merged, 3, 20, {
		chunk: { index: 2, startSec: 100, words: [{ text: "hi", start: 1, end: 1.3 }, { text: "", start: 2, end: 3 }] },
		withBody: false,
	}) as { chunksDone: number; chunk?: unknown; transcript?: { words: unknown[] } };
	assert.equal("transcript" in lean, false);
	assert.deepEqual(lean.chunk, { index: 2, startSec: 100, words: [{ text: "hi", start: 1, end: 1.3 }] });
	const full = chunkSaveResult(merged, 3, 20, {
		chunk: { index: 2, startSec: 100, words: [] },
		withBody: true,
	}) as { transcript?: { words: unknown[] } };
	assert.equal(full.transcript?.words.length, 1);
	assert.equal(BODY_SAVE_EVERY_MS, 5 * 60_000);
	// A lean save leaves the stored transcript body alone and parses as a chunk row.
	const updates = transcribePersistUpdates({ tool: "source_transcribe", status: "running", result: lean });
	assert.equal("transcript_json" in updates, false);
	assert.equal(updates.transcript_chunks_done, 3);
	assert.deepEqual(chunkOf(lean)?.index, 2);
	assert.equal(chunkOf({ chunksDone: 1 }), null);
	assert.equal(chunkOf({ chunk: { index: -1, words: [] } }), null);
});

test("the job row keeps the counts, not the words, while a file runs", () => {
	assert.deepEqual(
		runningJobResult({ chunksDone: 4, chunksTotal: 9, chunk: { index: 3 }, transcript: { words: [1] } }),
		{ chunksDone: 4, chunksTotal: 9 },
	);
	assert.equal(runningJobResult(undefined), undefined);
});

test("resume joins the stored body and the chunk rows after it, stopping at a gap", () => {
	const base = { chunksDone: 1, words: [{ text: "a", start: 0, end: 0.5 }, { text: "b", start: 49, end: 49.5 }] };
	const rows = [
		// Chunk 1 starts at 50 s; its first word overlaps chunk 0's tail.
		{ chunk_index: 1, start_sec: 50, words: [{ text: "c", start: 0.1, end: 0.6 }, { text: "d", start: 5, end: 5.4 }] },
		{ chunk_index: 2, start_sec: 100, words: [{ text: "e", start: 1, end: 1.2 }] },
		{ chunk_index: 4, start_sec: 200, words: [{ text: "z", start: 1, end: 1.2 }] },
	];
	const r = resumeFromChunks(base, rows);
	assert.equal(r.chunksDone, 3);
	assert.deepEqual(r.words.map((w) => w.text), ["a", "b", "c", "d", "e"]);
	assert.equal(r.words[3].start, 55);
	// The overlap rule drops a word the previous piece already covered.
	const dup = resumeFromChunks(null, [
		{ chunk_index: 0, start_sec: 0, words: [{ text: "x", start: 50, end: 52 }] },
		{ chunk_index: 1, start_sec: 50, words: [{ text: "x", start: 0, end: 2 }, { text: "y", start: 3, end: 4 }] },
	]);
	assert.deepEqual(dup.words.map((w) => w.text), ["x", "y"]);
	assert.equal(resumeFromChunks(null, [{ chunk_index: 1, start_sec: 0, words: [] }]).chunksDone, 0);
	assert.deepEqual(chunkTargetKey({ table: "external_media_transcripts", match: { provider: "P", provider_file_id: "f" } }), {
		target_table: "external_media_transcripts",
		target_key: '{"provider":"P","provider_file_id":"f"}',
	});
});

test("wiring: the server saves each chunk alone and the route strips the job result", () => {
	const server = read("workers/transcribe/src/server.mjs");
	assert.match(server, /const chunk = \{\n\t\tindex: session\.next,\n\t\tstartSec: slice\.globalStart,\n\t\twords: local\.words,/);
	assert.match(server, /chunk != null && now - session\.lastBodyAt >= BODY_SAVE_EVERY_MS/);
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /update\.result = runningJobResult\(body\.result\)/);
	const persist = read("lib/fleet/transcribe-persist.ts");
	assert.match(persist, /from\("transcribe_chunks"\)\.upsert/);
});
