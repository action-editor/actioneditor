/**
 * The editor's hand-off of conversions to the desktop app's FFmpeg
 * (lib/desktop/native-media.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { installNativeFfmpeg, nativeConvert, resetNativeMedia } from "../lib/desktop/native-media";

const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
type Call = { url: string; init?: RequestInit };

function install(endpoint: unknown, answer: (call: Call) => Response) {
	resetNativeMedia();
	const calls: Call[] = [];
	let asked = 0;
	const before = { window: g.window, fetch: g.fetch };
	g.window = {
		actionEditorDesktop: {
			media: {
				endpoint: async () => {
					asked++;
					return endpoint;
				},
			},
		},
	};
	g.fetch = (async (url: string, init?: RequestInit) => {
		const call = { url: String(url), init };
		calls.push(call);
		return answer(call);
	}) as typeof fetch;
	return {
		calls,
		asked: () => asked,
		restore() {
			g.window = before.window;
			g.fetch = before.fetch;
			resetNativeMedia();
		},
	};
}

const OK = { ok: true, url: "http://127.0.0.1:5000/media", key: "k7", operations: ["m4a", "audio-m4a"] };
const input = new Blob([new Uint8Array([1, 2, 3, 4])]);

test("in a browser nothing is wrapped and nothing is converted", async () => {
	const local = { convertToMp4: async () => ({ ok: true }) };
	const original = local.convertToMp4;
	installNativeFfmpeg(local);
	assert.equal(local.convertToMp4, original);
	assert.equal(await nativeConvert("m4a", input), null);
});

test("a conversion on offer is posted with the key and its file comes back; the endpoint is asked once", async () => {
	const env = install(OK, () => new Response(new Uint8Array([9, 9])));
	try {
		const out = await nativeConvert("m4a", input);
		assert.equal(out?.size, 2);
		await nativeConvert("audio-m4a", input);
		assert.equal(env.asked(), 1);
		assert.deepEqual(env.calls.map((c) => c.url), ["http://127.0.0.1:5000/media/m4a", "http://127.0.0.1:5000/media/audio-m4a"]);
		assert.equal(env.calls[0].init?.method, "POST");
		assert.equal((env.calls[0].init?.headers as Record<string, string>).authorization, "Bearer k7");
		assert.equal((env.calls[0].init?.body as Blob).size, 4);
	} finally {
		env.restore();
	}
});

test("the wrapped functions use the app when they can and the tab's own function when they cannot", async () => {
	const env = install(OK, (call) => (call.url.endsWith("/m4a") ? new Response(new Uint8Array([7])) : new Response("no", { status: 500 })));
	try {
		const tab: string[] = [];
		const tabDid = (name: string) => {
			tab.push(name);
			return { ok: true, blob: new Blob([`tab-${name}`]) };
		};
		const local: Record<string, unknown> = {
			convertToMp4: async () => tabDid("mp4"),
			convertToM4a: async () => tabDid("m4a"),
			extractAudioFromVideo: async () => tabDid("audio"),
			extractSegment: () => "untouched",
		};
		const segment = local.extractSegment;
		installNativeFfmpeg(local);
		installNativeFfmpeg(local);
		assert.equal(local.extractSegment, segment);
		type Fn = (blob: Blob, onProgress?: (m: string) => void) => Promise<{ ok: boolean; blob?: Blob }>;

		const said: string[] = [];
		const m4a = await (local.convertToM4a as Fn)(input, (m) => said.push(m));
		assert.equal(m4a.blob?.size, 1);
		assert.deepEqual(said, ["Conversion complete."]);
		assert.deepEqual(tab, []);

		// "mp4" is not on offer on this computer: no request, straight to the tab.
		const before = env.calls.length;
		const mp4 = await (local.convertToMp4 as Fn)(input);
		assert.equal(await mp4.blob?.text(), "tab-mp4");
		assert.equal(env.calls.length, before);

		// On offer but the app's FFmpeg failed: the tab does it.
		const audio = await (local.extractAudioFromVideo as Fn)(input);
		assert.equal(await audio.blob?.text(), "tab-audio");
		assert.deepEqual(tab, ["mp4", "audio"]);
	} finally {
		env.restore();
	}
});
