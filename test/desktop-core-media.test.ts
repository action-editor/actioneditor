/**
 * The editor's second FFmpeg module (FFmpegFallback in actioneditor-core) hands
 * its work to the computer's own FFmpeg when the desktop app offers it, and
 * the client that sends the files (lib/desktop/native-media.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { coreMediaConverter, nativeJoin, resetNativeMedia } from "../lib/desktop/native-media";
import {
	FFmpegFallback,
	type NativeMediaConverter,
	PROXY_PRESETS,
	proxyPresetNameFor,
	setNativeMediaConverter,
} from "../packages/actioneditor-core/src/media/ffmpeg-fallback";

/** An FFmpegFallback whose WebAssembly side says so when it is reached. */
function fallback() {
	const ff = new FFmpegFallback();
	(ff as unknown as { load: () => Promise<void> }).load = async () => {
		throw new Error("reached the WebAssembly path");
	};
	return ff;
}

function converter(answer: (op: string) => Blob | null) {
	const calls: Array<{ op: string; params?: Record<string, string>; size: number }> = [];
	const native: NativeMediaConverter = {
		convert: async (op, file, params) => {
			calls.push({ op, params, size: file.size });
			return answer(op);
		},
		join: async (segments, format) => {
			calls.push({ op: `join:${format}`, size: segments.length });
			return answer("join");
		},
	};
	return { native, calls };
}

const input = new Blob(["source"], { type: "video/quicktime" });
const mp4 = new Blob(["converted"], { type: "video/mp4" });

test("with a converter, the re-encode, working copies, stills and joins run on the computer", async () => {
	const { native, calls } = converter(() => mp4);
	setNativeMediaConverter(native);
	try {
		const ff = fallback();
		let done = 0;
		assert.equal(await ff.transcodeToCompatible(input, (p) => { if (p.phase === "complete") done++; }), mp4);
		assert.equal(await ff.transcodeToMp4(input), mp4);
		assert.equal(await ff.generateProxy(input), mp4);
		assert.equal(await ff.generateProxyWithPreset(input, "low"), mp4);
		assert.equal(await ff.generateProxyWithPreset(input, "high"), mp4);
		assert.equal(await ff.extractFrame(input, 12.3456789), mp4);
		assert.equal(await ff.extractFrame(input, -4, "png"), mp4);
		assert.equal(await ff.concatenateSegments([input, input, input], "mp4"), mp4);
		assert.equal(done, 1);
		assert.deepEqual(calls.map((c) => c.op), ["compatible-mp4", "compatible-mp4", "proxy-medium", "proxy-low", "proxy-high", "frame-jpg", "frame-png", "join:mp4"]);
		assert.deepEqual(calls[5].params, { t: "12.346" });
		assert.deepEqual(calls[6].params, { t: "0.000" });
	} finally {
		setNativeMediaConverter(null);
	}
});

test("what the computer's FFmpeg cannot make stays in the window", async () => {
	const { native, calls } = converter(() => mp4);
	setNativeMediaConverter(native);
	try {
		const ff = fallback();
		await assert.rejects(ff.transcodeToCompatible(input, undefined, { format: "webm" }), /WebAssembly path/);
		await assert.rejects(ff.transcodeToCompatible(input, undefined, { videoCodec: "libvpx-vp9" }), /WebAssembly path/);
		await assert.rejects(ff.generateProxy(input, { scale: 0.33 }), /WebAssembly path/);
		await assert.rejects(ff.extractFrame(input, Number.NaN), /WebAssembly path/);
		assert.deepEqual(calls, []);
	} finally {
		setNativeMediaConverter(null);
	}
});

test("a converter that answers null, nothing, or throws falls back; with none, nothing changes", async () => {
	for (const answer of [() => null, () => new Blob([]), () => { throw new Error("gone"); }]) {
		setNativeMediaConverter(converter(answer as () => Blob | null).native);
		const ff = fallback();
		await assert.rejects(ff.transcodeToCompatible(input), /WebAssembly path/);
		await assert.rejects(ff.generateProxyWithPreset(input, "medium"), /WebAssembly path/);
		await assert.rejects(ff.concatenateSegments([input, input]), /WebAssembly path/);
	}
	setNativeMediaConverter(null);
	await assert.rejects(fallback().transcodeToCompatible(input), /WebAssembly path/);
});

test("only a preset's own numbers name a preset", () => {
	assert.equal(proxyPresetNameFor(PROXY_PRESETS.low), "low");
	assert.equal(proxyPresetNameFor({ ...PROXY_PRESETS.high }), "high");
	assert.equal(proxyPresetNameFor({ ...PROXY_PRESETS.medium, crf: 20 }), null);
});

test("a join sends each piece in order, then asks for the result", async () => {
	const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
	const realFetch = g.fetch;
	const seen: string[] = [];
	g.window = { actionEditorDesktop: { media: { endpoint: async () => ({ ok: true, url: "http://127.0.0.1:5/media", key: "k1", operations: ["join", "frame-jpg"] }) } } };
	g.fetch = (async (url: string, init: { headers: Record<string, string>; body?: Blob }) => {
		assert.equal(init.headers.authorization, "Bearer k1");
		seen.push(`${new URL(url).pathname.replace(/join\/[0-9a-f]{32}\//, "join/ID/")}${new URL(url).search} ${init.body ? await init.body.text() : "-"}`);
		return url.includes("/finish") ? new Response("joined", { headers: { "content-type": "video/mp4" } }) : new Response('{"pieces":1}');
	}) as unknown as typeof fetch;
	try {
		resetNativeMedia();
		const out = await nativeJoin([new Blob(["a"]), new Blob(["b"])], "mp4");
		assert.equal(await out?.text(), "joined");
		assert.deepEqual(seen, ["/media/join/ID/add?format=mp4 a", "/media/join/ID/add?format=mp4 b", "/media/join/ID/finish?format=mp4 -"]);
		const core = coreMediaConverter();
		assert.ok(core);
		await core.convert("frame-jpg", new Blob(["v"]), { t: "1.500" });
		assert.equal(seen.at(-1), "/media/frame-jpg?t=1.500 v");
		// An operation this computer does not offer is not sent.
		assert.equal(await core.convert("proxy-low", new Blob(["v"])), null);
		assert.equal(seen.length, 4);
	} finally {
		g.fetch = realFetch;
		delete g.window;
		resetNativeMedia();
	}
	assert.equal(coreMediaConverter(), null);
});
