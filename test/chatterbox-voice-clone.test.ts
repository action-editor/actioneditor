/**
 * Chatterbox voice-clone coverage.
 *
 * The worker RPC is exercised for real against a fake `Worker` that speaks the
 * same protocol as public/cfs-web/chatterbox-tts.worker.js, so the regressions
 * this file guards (load-failure latch, response routing, speaker-cache keying,
 * abort, reference-audio clamp) are asserted behaviorally rather than by
 * grepping source text.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";
import { chunkTextForChatterbox } from "@/lib/tts/chatterbox-chunk";
import {
	isClonedVoiceId,
	parseCloneVoiceId,
	toCloneVoiceId,
} from "@/lib/tts/cloned-voice-ids";

const root = process.cwd();

// ── Id helpers ───────────────────────────────────────────────────────────────
{
	const uuid = "11111111-1111-4111-8111-111111111111";
	assert.equal(toCloneVoiceId(uuid), `clone:${uuid}`);
	assert.equal(parseCloneVoiceId(`clone:${uuid}`), uuid);
	assert.equal(parseCloneVoiceId("af_heart"), null);
	assert.equal(isClonedVoiceId(`clone:${uuid}`), true);
	assert.equal(isClonedVoiceId("af_heart"), false);
	assert.equal(isClonedVoiceId(""), false);
	assert.equal(isClonedVoiceId(null), false);
}

{
	const avatarVoice = readFileSync(join(root, "lib/avatar/voice.ts"), "utf8");
	assert.match(avatarVoice, /export async function resolveTalkingVoice/);
	assert.match(avatarVoice, /newestOwnedCloneVoiceId/);
	assert.doesNotMatch(
		avatarVoice.split("resolveAvatarVoiceBinding")[1] ?? "",
		/\.insert\(/,
	);
}

// ── Long-script chunking (max_new_tokens ≈ short clips) ──────────────────────
{
	assert.deepEqual(chunkTextForChatterbox(""), []);
	assert.deepEqual(chunkTextForChatterbox("  Hello.  "), ["Hello."]);

	const short = "Short line.";
	assert.deepEqual(chunkTextForChatterbox(short), [short]);

	const sentences = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} is here.`).join(
		" ",
	);
	const chunks = chunkTextForChatterbox(sentences);
	assert.ok(chunks.length >= 2, `expected multiple chunks, got ${chunks.length}`);
	for (const c of chunks) {
		assert.ok(c.length <= 180, `chunk too long (${c.length}): ${c.slice(0, 40)}…`);
	}
	assert.equal(chunks.join(" "), sentences);

	const runOn = "word ".repeat(80).trim();
	const hard = chunkTextForChatterbox(runOn);
	assert.ok(hard.length >= 2);
	for (const c of hard) assert.ok(c.length <= 180);

	// Trailing fragment without terminator is kept (not dropped).
	const trailing = "First sentence. Second without end";
	const trailingChunks = chunkTextForChatterbox(trailing);
	assert.ok(trailingChunks.some((c) => c.includes("Second without end")));
	assert.equal(trailingChunks.join(" "), trailing);
}

// ── Fake worker harness ──────────────────────────────────────────────────────

type WorkerMessage = { type: string; data?: any; requestId?: string };
type Respond = (type: string, data?: unknown, requestId?: string) => void;
type WorkerHandler = (msg: WorkerMessage, respond: Respond) => void | Promise<void>;

const sentToWorker: WorkerMessage[] = [];
let workerHandler: WorkerHandler = () => {};
let workerCount = 0;

class FakeWorker {
	private listeners = new Map<string, Set<(e: unknown) => void>>();

	constructor(_url: string, _opts?: unknown) {
		workerCount++;
	}

	addEventListener(type: string, cb: (e: unknown) => void): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(cb);
	}

	removeEventListener(type: string, cb: (e: unknown) => void): void {
		this.listeners.get(type)?.delete(cb);
	}

	postMessage(msg: WorkerMessage, _transfer?: unknown): void {
		sentToWorker.push(msg);
		const respond: Respond = (type, data, requestId) => {
			this.emit({ type, data, requestId: requestId ?? msg.requestId });
		};
		// Async like a real worker so callers always get a chance to await.
		void Promise.resolve().then(() => workerHandler(msg, respond));
	}

	emit(data: unknown): void {
		for (const cb of this.listeners.get("message") ?? []) cb({ data });
	}

	terminate(): void {}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let encodeSpeakerCalls = 0;
let loadShouldFail = false;
let generateSamples = 2400;
let generateDelayMs = 0;

const defaultHandler: WorkerHandler = async (msg, respond) => {
	switch (msg.type) {
		case "load":
			if (loadShouldFail) {
				loadShouldFail = false;
				respond("error", { message: "model load boom" });
				return;
			}
			respond("load:complete", { device: "webgpu", webgpu: true });
			return;
		case "encode_speaker":
			encodeSpeakerCalls++;
			respond("encode_speaker:complete", { ok: true });
			return;
		case "generate": {
			if (generateDelayMs > 0) await sleep(generateDelayMs);
			respond("generate:complete", {
				waveform: new ArrayBuffer(generateSamples * 4),
				sampleRate: 24000,
			});
			return;
		}
		default:
			return;
	}
};

// Reference-audio decoding stubs (no WebAudio in node).
let stubAudioSeconds = 2;
let stubAudioRate = 24000;

class FakeAudioContext {
	async decodeAudioData(_buf: ArrayBuffer) {
		const length = Math.round(stubAudioSeconds * stubAudioRate);
		return {
			length,
			numberOfChannels: 1,
			sampleRate: stubAudioRate,
			getChannelData: () => new Float32Array(length).fill(0.25),
		};
	}
	async close() {}
}

/** Kept aside so the live RLS check is not answered by the stub below. */
const realFetch = globalThis.fetch;

(globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
(globalThis as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
(globalThis as unknown as { fetch: unknown }).fetch = async () => ({
	ok: true,
	status: 200,
	arrayBuffer: async () => new ArrayBuffer(64),
});

function readSupabaseEnv(): Record<string, string> {
	if (process.env.PUBLIC_SUPABASE_URL && process.env.PUBLIC_SUPABASE_ANON_KEY) {
		return {
			PUBLIC_SUPABASE_URL: process.env.PUBLIC_SUPABASE_URL,
			PUBLIC_SUPABASE_ANON_KEY: process.env.PUBLIC_SUPABASE_ANON_KEY,
		};
	}
	// Local convenience: the suite runs without dotenv, so read .env.local directly.
	const out: Record<string, string> = {};
	try {
		const raw = readFileSync(join(root, ".env.local"), "utf8");
		for (const line of raw.split("\n")) {
			const m = /^\s*(PUBLIC_SUPABASE_URL|PUBLIC_SUPABASE_ANON_KEY)\s*=\s*(.*)$/.exec(
				line,
			);
			if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
		}
	} catch {
		/* no local env file */
	}
	return out;
}

async function main(): Promise<void> {
	// Imported after the globals above exist; the module builds its worker lazily.
	const {
		MAX_CLONE_REFERENCE_SEC,
		concatFloat32,
		decodeAudioTo24kHz,
		ensureChatterboxLoaded,
		ensureSpeakerEncoded,
		generateChatterboxSpeech,
		invalidateSpeakerEncoding,
		isChatterboxLoaded,
		terminateChatterbox,
	} = await import("@/lib/tts/chatterbox-client");

	const resetClient = (): void => {
		terminateChatterbox();
		sentToWorker.length = 0;
		encodeSpeakerCalls = 0;
		loadShouldFail = false;
		generateDelayMs = 0;
		generateSamples = 2400;
		stubAudioSeconds = 2;
		stubAudioRate = 24000;
		workerHandler = defaultHandler;
	};

	// ── Float32 concat with silence gap ────────────────────────────────────────
	{
		const a = new Float32Array([1, 2]);
		const b = new Float32Array([3, 4]);
		const merged = concatFloat32([a, b], 0);
		assert.deepEqual([...merged], [1, 2, 3, 4]);

		const withGap = concatFloat32([a, b], 0.01); // 0.01s @ 24kHz = 240 samples
		assert.equal(withGap.length, 2 + 240 + 2);
		assert.equal(withGap[0], 1);
		assert.equal(withGap[withGap.length - 1], 4);

		// Single input needs no gap; empty input is empty.
		assert.equal(concatFloat32([a], 0.5).length, 2);
		assert.equal(concatFloat32([], 0.5).length, 0);
	}

	// ── A failed model load must not brick every later attempt ────────────────
	{
		resetClient();
		loadShouldFail = true;

		await assert.rejects(() => ensureChatterboxLoaded(), /model load boom/);
		assert.equal(isChatterboxLoaded(), false, "failed load must not report loaded");

		// The regression: the rejected loadPromise used to stay latched, so every
		// later call re-threw the same error until a page reload.
		const result = await ensureChatterboxLoaded();
		assert.equal(result.webgpu, true);
		assert.equal(isChatterboxLoaded(), true);

		// A second call short-circuits instead of re-sending `load`.
		const loadsSent = sentToWorker.filter((m) => m.type === "load").length;
		await ensureChatterboxLoaded();
		assert.equal(sentToWorker.filter((m) => m.type === "load").length, loadsSent);
	}

	// ── A generate error must not clear the load latch ────────────────────────
	{
		resetClient();
		await ensureChatterboxLoaded();
		assert.equal(isChatterboxLoaded(), true);

		workerHandler = async (msg, respond) => {
			if (msg.type === "generate") {
				respond("error", { message: "generate exploded" });
				return;
			}
			await defaultHandler(msg, respond);
		};

		await assert.rejects(
			() =>
				generateChatterboxSpeech("Hello.", {
					speakerId: "voice-a",
					referenceAudioUrl: "https://example.test/a.wav",
				}),
			/generate exploded/,
		);
		// Model stays resident — only load failures reset the latch.
		assert.equal(isChatterboxLoaded(), true, "generate failure must not unload the model");
	}

	// ── Responses are routed by requestId, not by message type ────────────────
	{
		resetClient();
		await ensureChatterboxLoaded();

		workerHandler = async (msg, respond) => {
			if (msg.type === "generate") {
				// A stale/foreign response must be ignored rather than resolving this
				// call with the wrong audio (the old code keyed on "generate:complete").
				respond(
					"generate:complete",
					{ waveform: new ArrayBuffer(4), sampleRate: 24000 },
					"generate:stale",
				);
				respond("generate:complete", {
					waveform: new ArrayBuffer(4800 * 4),
					sampleRate: 24000,
				});
				return;
			}
			await defaultHandler(msg, respond);
		};

		const out = await generateChatterboxSpeech("Hello.", {
			speakerId: "voice-a",
			referenceAudioUrl: "https://example.test/a.wav",
		});
		// 4800 samples @ 24kHz = 0.2s; the decoy response was a single sample.
		assert.equal(out.sampleRate, 24000);
		assert.ok(
			Math.abs(out.duration - 0.2) < 1e-6,
			`expected the matching response to win, got ${out.duration}s`,
		);

		const ids = sentToWorker.filter((m) => m.type === "generate").map((m) => m.requestId);
		assert.equal(ids.length, 1);
		assert.ok(ids[0]?.startsWith("generate:"), `unexpected requestId ${ids[0]}`);
	}

	// ── Speaker cache is keyed on the reference audio, not just the voice id ──
	{
		resetClient();
		await ensureChatterboxLoaded();

		await ensureSpeakerEncoded("voice-a", "https://example.test/a.wav");
		assert.equal(encodeSpeakerCalls, 1);

		// Same voice + same reference → served from cache.
		await ensureSpeakerEncoded("voice-a", "https://example.test/a.wav");
		assert.equal(encodeSpeakerCalls, 1, "identical reference should hit the cache");

		// The regression: after a PATCH swapped reference_audio_url, the old
		// embedding kept being reused because the key was the voice uuid alone.
		await ensureSpeakerEncoded("voice-a", "https://example.test/b.wav");
		assert.equal(encodeSpeakerCalls, 2, "new reference audio must re-encode");

		// Explicit invalidation drops every entry for the voice and tells the worker.
		invalidateSpeakerEncoding("voice-a");
		assert.ok(
			sentToWorker.some((m) => m.type === "invalidate_speaker" && m.data?.id === "voice-a"),
			"invalidateSpeakerEncoding must notify the worker cache",
		);
		await ensureSpeakerEncoded("voice-a", "https://example.test/b.wav");
		assert.equal(encodeSpeakerCalls, 3, "invalidated voice must re-encode");

		// A different voice is independent.
		await ensureSpeakerEncoded("voice-b", "https://example.test/b.wav");
		assert.equal(encodeSpeakerCalls, 4);
	}

	// ── Reference audio is clamped so long recordings cannot OOM the encoder ──
	{
		resetClient();

		stubAudioSeconds = 60;
		stubAudioRate = 48000;
		const long = await decodeAudioTo24kHz("https://example.test/long.wav");
		assert.equal(
			long.length,
			24000 * MAX_CLONE_REFERENCE_SEC,
			"long reference audio must be clamped",
		);

		stubAudioSeconds = 2;
		stubAudioRate = 24000;
		const short = await decodeAudioTo24kHz("https://example.test/short.wav");
		assert.equal(short.length, 48000, "short reference audio must pass through untouched");

		// Explicit override still wins.
		stubAudioSeconds = 30;
		// A window past the opening cannot be reached by decoding from the start —
		// ffmpeg has to cut it out first, and saying so is better than quietly
		// handing back the opening seconds under the caller's chosen offset.
		await assert.rejects(
			() => decodeAudioTo24kHz("https://example.test/long.wav", { startSec: 90 }),
			/ffmpeg is not loaded/,
			"a requested passage is never silently replaced by the opening one",
		);

		const clipped = await decodeAudioTo24kHz("https://example.test/x.wav", { maxSeconds: 1 });
		assert.equal(clipped.length, 24000);
	}

	// ── Abort cancels an in-flight generate ──────────────────────────────────
	{
		resetClient();
		await ensureChatterboxLoaded();

		// Pre-aborted signal fails fast, before any worker traffic.
		await assert.rejects(
			() =>
				generateChatterboxSpeech("Hello.", {
					speakerId: "voice-a",
					referenceAudioUrl: "https://example.test/a.wav",
					signal: AbortSignal.abort(),
				}),
			(err: unknown) => (err as Error)?.name === "AbortError",
		);

		// Aborting while the worker is mid-generate rejects instead of hanging.
		generateDelayMs = 50;
		const controller = new AbortController();
		const pending = generateChatterboxSpeech("Hello.", {
			speakerId: "voice-a",
			referenceAudioUrl: "https://example.test/a.wav",
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 10);
		await assert.rejects(
			() => pending,
			(err: unknown) => (err as Error)?.name === "AbortError",
		);

		// The client recovers for the next job.
		generateDelayMs = 0;
		const ok = await generateChatterboxSpeech("Hello.", {
			speakerId: "voice-a",
			referenceAudioUrl: "https://example.test/a.wav",
		});
		assert.ok(ok.duration > 0);
	}

	// ── Multi-chunk scripts are concatenated with gaps ────────────────────────
	{
		resetClient();
		await ensureChatterboxLoaded();

		const script = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} is here.`).join(
			" ",
		);
		const expectedChunks = chunkTextForChatterbox(script).length;
		assert.ok(expectedChunks >= 2);

		const seen: number[] = [];
		const out = await generateChatterboxSpeech(script, {
			speakerId: "voice-a",
			referenceAudioUrl: "https://example.test/a.wav",
			onChunkProgress: (current, total) => {
				seen.push(current);
				assert.equal(total, expectedChunks);
			},
		});

		assert.deepEqual(
			seen,
			Array.from({ length: expectedChunks }, (_, i) => i + 1),
		);
		assert.equal(sentToWorker.filter((m) => m.type === "generate").length, expectedChunks);
		// generateSamples per chunk plus a 0.12s gap between each.
		const expectedSamples =
			expectedChunks * 2400 + (expectedChunks - 1) * Math.round(24000 * 0.12);
		assert.ok(Math.abs(out.duration - expectedSamples / 24000) < 1e-6);
		assert.equal(out.blob.type, "audio/wav");
		assert.ok(out.blob.size > 44, "wav blob must carry more than a header");
	}

	// ── terminate forces a fresh worker rather than wedging ───────────────────
	{
		resetClient();
		await ensureChatterboxLoaded();
		const before = workerCount;
		terminateChatterbox();
		assert.equal(isChatterboxLoaded(), false);
		await ensureChatterboxLoaded();
		assert.equal(workerCount, before + 1, "terminate must force a fresh worker");
	}

	// ── ORT is vendored locally (no jsDelivr at runtime) ──────────────────────
	{
		// The WebGPU bundle inlines the JSEP glue but still dynamically imports
		// the asyncify loader when it opens a session, so the pair below is what
		// it actually fetches. Asserting the jsep .wasm instead let CI pass while
		// every clone failed at 15% with "no available backend found ... Failed
		// to fetch dynamically imported module".
		for (const file of [
			"ort-wasm-simd-threaded.asyncify.mjs",
			"ort-wasm-simd-threaded.asyncify.wasm",
			"ort.webgpu.bundle.min.mjs",
		]) {
			assert.ok(
				existsSync(join(root, "public/lib/chatterbox", file)),
				`missing ${file} under public/lib/chatterbox/`,
			);
		}
		const worker = readFileSync(join(root, "public/cfs-web/chatterbox-tts.worker.js"), "utf8");
		// The vendored files only matter if the worker points ORT at them, and by
		// name rather than by directory — a prefix leaves ORT to guess the
		// filename, which is how the missing pair stayed invisible until runtime.
		assert.match(worker, /wasmPaths\s*=\s*WASM_PATHS/);
		assert.match(worker, /mjs:\s*`\$\{ORIGIN\}\/lib\/chatterbox\/ort-wasm-simd-threaded\.asyncify\.mjs`/);
		assert.match(worker, /wasm:\s*`\$\{ORIGIN\}\/lib\/chatterbox\/ort-wasm-simd-threaded\.asyncify\.wasm`/);

		// The wasm half has to be the same ORT build as the JS half, or session
		// init dies with `A.getValue is not a function`. The banner is the only
		// version marker in either file, and the sync script reads the same one.
		const bundleBanner = readFileSync(
			join(root, "public/lib/chatterbox/ort.webgpu.bundle.min.mjs"),
			"utf8",
		).slice(0, 2000);
		const bundleVersion = bundleBanner.match(/ONNX Runtime Web v([\w.-]+)/)?.[1];
		assert.ok(bundleVersion, "vendored ORT bundle must carry its version banner");
		const sync = readFileSync(join(root, "scripts/sync-extension-assets.mjs"), "utf8");
		assert.match(
			sync,
			/public\/lib\/chatterbox\/ort-wasm-simd-threaded\.asyncify\.wasm/,
			"sync-extension-assets must vendor the chatterbox asyncify pair",
		);
	}

	// ── The vendored bundle resolves in a module worker ───────────────────────
	{
		// transformers.web.js is the unbundled build and imports ORT by package
		// name. The worker loads it with `import()` inside a module worker, which
		// has no import map, so a bare specifier throws "Failed to resolve module
		// specifier" — voice cloning failed on every surface, browser and Salad
		// alike, while Kokoro (a pre-bundled v3 build) was unaffected. Refreshing
		// the vendored file re-introduces the bare imports, so this guards the
		// rewrite documented in public/lib/chatterbox/README.md.
		const bundle = readFileSync(
			join(root, "public/lib/chatterbox/transformers.web.js"),
			"utf8",
		);
		const bareImports = [
			...bundle.matchAll(/^import\s[^;]*?from\s+"([^".][^"]*)"/gm),
		]
			.map((m) => m[1])
			.filter((specifier) => !specifier.startsWith("/"));
		assert.deepEqual(
			bareImports,
			[],
			`bare import specifiers cannot resolve in a module worker: ${bareImports.join(", ")}`,
		);
		assert.match(
			bundle,
			/from "\.\/ort\.webgpu\.bundle\.min\.mjs"/,
			"ORT is imported from the file vendored next to it",
		);

		// The ORT JS and the ORT .wasm have to come from one build. The .wasm has
		// been copied from the wrong place twice: from Kokoro's much older
		// /lib/transformers/, and (once the WebGPU bundle landed) from the
		// asyncify pair under /lib/ort-asyncify/, which tracks the onnxruntime-web
		// we install rather than the one transformers v4 pins.
		const chatterboxWasm = statSync(
			join(root, "public/lib/chatterbox/ort-wasm-simd-threaded.asyncify.wasm"),
		).size;
		for (const other of [
			"public/lib/transformers/ort-wasm-simd-threaded.jsep.wasm",
			"public/lib/ort-asyncify/ort-wasm-simd-threaded.asyncify.wasm",
		]) {
			assert.notEqual(
				chatterboxWasm,
				statSync(join(root, other)).size,
				`chatterbox's ORT .wasm must come from the version transformers v4 pins, not from ${other}`,
			);
		}
	}

	// ── f16 weights are only chosen when the GPU can compile f16 ──────────────
	{
		const worker = readFileSync(join(root, "public/cfs-web/chatterbox-tts.worker.js"), "utf8");

		// Transformers.js guards the plain `fp16` dtype and nothing else, so
		// `q4f16` loads happily on any WebGPU adapter and then dies on the first
		// generate, when ORT compiles the shader: "Program Cast requires f16 but
		// the device does not support it". Dawn hides shader-f16 on every NVIDIA
		// GPU under Vulkan (crbug.com/42251215), so that is a large share of Linux
		// — and it cost the caller a full model load before failing.
		assert.match(
			worker,
			/adapter\.features\?\.has\("shader-f16"\)/,
			"checkWebGPU must report shader-f16, not just that an adapter exists",
		);
		assert.match(
			worker,
			/useDevice === "webgpu" && !webgpu\.f16\s*\?\s*DTYPE_CONFIGS\.webgpuNoF16/,
			"load must pick the non-f16 dtype when the adapter lacks the feature",
		);

		// Evaluate the shipped table instead of grepping it: what matters is that
		// no entry in the fallback needs f16, whatever the entries are called.
		const literal = worker.match(/const DTYPE_CONFIGS = (\{[\s\S]*?\n\});/)?.[1];
		assert.ok(literal, "DTYPE_CONFIGS must stay a literal this test can read");
		const configs = new Function(`return ${literal}`)() as Record<
			string,
			Record<string, string>
		>;
		assert.equal(configs.webgpu.language_model, "q4f16");
		for (const [session, dtype] of Object.entries(configs.webgpuNoF16)) {
			assert.ok(
				!/f16$/.test(dtype),
				`webgpuNoF16.${session} is ${dtype}, which still needs shader-f16`,
			);
		}

		// The other half: Salad's NVIDIA nodes lift Dawn's blocklist, so they keep
		// the f16 path — and keep loading the only language model in the image
		// (fetch-models.mjs bakes q4f16, not q4).
		assert.match(
			readFileSync(join(root, "workers/ai-image-video/src/config.mjs"), "utf8"),
			/--enable-dawn-features=vulkan_enable_f16_on_nvidia/,
			"the GPU worker must force-enable shader-f16 on NVIDIA",
		);
	}

	// ── Row level security and a deny-all policy on every cloned-voice table ──
	{
		for (const table of ["tts_cloned_voices", "cloned_voice_shares", "cloned_voice_invites"]) {
			assert.ok(schemaHasRls(table), `no row level security on ${table}`);
			assert.ok(
				schemaTableStatements(table).includes(
					`CREATE POLICY "${table}_deny_all" ON "public"."${table}" TO "anon", "authenticated" USING (false) WITH CHECK (false);`,
				),
				`no deny-all policy for ${table}`,
			);
		}
	}

	// ── Live check: the anon key cannot read cloned-voice tables ──────────────
	// Runs only when Supabase credentials are reachable; skipped in bare CI.
	{
		const env = readSupabaseEnv();
		const url = env.PUBLIC_SUPABASE_URL;
		const anon = env.PUBLIC_SUPABASE_ANON_KEY;

		if (!url || !anon) {
			console.log("  (skipped anon RLS check — no Supabase credentials in env or .env.local)");
		} else {
			for (const table of ["tts_cloned_voices", "cloned_voice_shares", "cloned_voice_invites"]) {
				const res = await realFetch(`${url}/rest/v1/${table}?select=id&limit=1`, {
					headers: { apikey: anon, Authorization: `Bearer ${anon}` },
				});
				const body = await res.text();
				const leaked = res.ok && body.trim() !== "[]";
				assert.ok(
					!leaked,
					`anon client could read ${table} (status ${res.status}): ${body.slice(0, 120)}`,
				);
			}
			console.log("  anon RLS: all three cloned-voice tables unreadable with the anon key");
		}
	}
}

let finished = false;

// A never-settled worker RPC drains the event loop and would otherwise exit 0
// without running a single assertion, which reads as a pass in the suite.
process.on("exit", (code) => {
	if (code === 0 && !finished) {
		console.error(
			"chatterbox-voice-clone.test.ts: exited before finishing — a worker RPC never settled",
		);
		process.exitCode = 1;
	}
});

main()
	.then(() => {
		finished = true;
		console.log("chatterbox-voice-clone.test.ts: ok");
	})
	.catch((err) => {
		finished = true;
		console.error(err);
		process.exit(1);
	});
