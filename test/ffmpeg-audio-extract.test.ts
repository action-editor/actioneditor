import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

/**
 * Regression tests for audio extraction in public/shared/ffmpeg-local.js.
 *
 * Transcription asked for a whole file's audio by passing durationSec = 0, which
 * `headArgs` turned into `-t 0` — literally "give me zero seconds". FFmpeg wrote a
 * 0-byte m4a and aborted, the helper still reported `{ ok: true }`, and
 * decodeAudioData then failed with an opaque EncodingError, silently dropping
 * every part onto the much slower whole-file WebAudio path.
 */

interface ExtractResult {
	ok: boolean;
	blob?: Blob;
	error?: string;
}

interface FFmpegLocalApi {
	extractSegment: (
		blob: Blob,
		startSec: number,
		durationSec: number,
		opts?: Record<string, unknown>,
	) => Promise<ExtractResult>;
	extractAudioFromVideo: (blob: Blob) => Promise<ExtractResult>;
}

/**
 * Load the browser IIFE in a sandbox with a fake FFmpeg that records the
 * argument lists it is handed and returns a caller-controlled output file.
 */
function loadFFmpegLocal(outputBytes: Uint8Array): {
	api: FFmpegLocalApi;
	execCalls: string[][];
} {
	const execCalls: string[][] = [];

	class FakeFFmpeg {
		loaded = false;
		on() {}
		async load() {
			this.loaded = true;
		}
		async writeFile() {}
		async exec(args: string[]) {
			execCalls.push(args);
			return 0;
		}
		async readFile() {
			return outputBytes;
		}
		async deleteFile() {}
		terminate() {}
	}

	const sandbox: Record<string, unknown> = {
		console,
		Blob,
		Promise,
		Error,
		// The 60s load watchdog must not hold the event loop open.
		setTimeout: (fn: () => void, ms?: number) => {
			const t = setTimeout(fn, ms);
			t.unref?.();
			return t;
		},
		clearTimeout,
		location: { origin: "http://localhost" },
		URL: { createObjectURL: () => "blob:fake" },
		Worker: class {},
		fetch: async () => ({ ok: true, status: 200, text: async () => "// worker" }),
		FFmpegWASM: { FFmpeg: FakeFFmpeg },
	};
	// The IIFE falls back to `self` when `window` is absent, and attaches
	// FFmpegLocal to whatever it is handed.
	sandbox.self = sandbox;

	vm.createContext(sandbox);
	vm.runInContext(
		readFileSync(join(process.cwd(), "public/shared/ffmpeg-local.js"), "utf8"),
		sandbox,
	);

	return { api: sandbox.FFmpegLocal as FFmpegLocalApi, execCalls };
}

const videoBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "video/mp4" });
const nonEmptyOutput = new Uint8Array([9, 9, 9, 9]);

async function main() {
	// ── 1. A non-positive duration must not become `-t 0` ─────────────────────
	{
		const { api, execCalls } = loadFFmpegLocal(nonEmptyOutput);
		const result = await api.extractSegment(videoBlob, 0, 0, { mode: "audio" });

		assert.equal(result.ok, true, "extraction succeeds");
		assert.ok(execCalls.length > 0, "ffmpeg was invoked");
		for (const args of execCalls) {
			assert.ok(
				!args.includes("-t"),
				`durationSec <= 0 means "to the end of input", so -t must be omitted: ${args.join(" ")}`,
			);
		}
	}

	// ── 2. A real duration is still passed through ────────────────────────────
	{
		const { api, execCalls } = loadFFmpegLocal(nonEmptyOutput);
		const result = await api.extractSegment(videoBlob, 5, 30, { mode: "audio" });

		assert.equal(result.ok, true);
		const args = execCalls[0];
		assert.ok(args.includes("-t"), "a positive duration is still bounded by -t");
		assert.equal(args[args.indexOf("-t") + 1], "30");
		assert.equal(args[args.indexOf("-ss") + 1], "5");
	}

	// ── 3. Empty output is a failure, not a silently undecodable blob ─────────
	{
		const { api } = loadFFmpegLocal(new Uint8Array([]));
		const result = await api.extractSegment(videoBlob, 0, 10, { mode: "audio" });

		assert.equal(result.ok, false, "0-byte segment must not report success");
		assert.match(String(result.error), /empty|0 bytes/i);
		assert.equal(result.blob, undefined, "no blob is handed back on failure");
	}

	// ── 4. extractAudioFromVideo: whole track, no -t, loud on empty ───────────
	{
		const { api, execCalls } = loadFFmpegLocal(nonEmptyOutput);
		const result = await api.extractAudioFromVideo(videoBlob);

		assert.equal(result.ok, true);
		assert.equal(result.blob?.size, nonEmptyOutput.length);
		assert.ok(!execCalls[0].includes("-t"), "full-file extraction is never time-bounded");
		assert.ok(execCalls[0].includes("-vn"), "video is dropped");
	}

	{
		const { api } = loadFFmpegLocal(new Uint8Array([]));
		const result = await api.extractAudioFromVideo(videoBlob);

		assert.equal(result.ok, false, "0-byte audio must not report success");
		assert.match(String(result.error), /no audio|0 bytes/i);
	}

	console.log("ffmpeg-audio-extract tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
