/**
 * The editor's hand-off of captions to the desktop app
 * (lib/desktop/native-transcribe.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MachineUnavailableError, setMachineFallback, withBrowserAllowed } from "../lib/desktop/machine-fallback";
import { transcribeBlobWithDesktop, transcribeWithDesktop } from "../lib/desktop/native-transcribe";

type Call = { url: string; init?: RequestInit };
const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };

function install(endpoint: unknown, answer: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const before = { window: g.window, fetch: g.fetch };
	g.window = { actionEditorDesktop: { stt: { endpoint: async () => endpoint } } };
	g.fetch = (async (url: string, init?: RequestInit) => {
		const call = { url: String(url), init };
		calls.push(call);
		return answer(call);
	}) as typeof fetch;
	return {
		calls,
		restore() {
			g.window = before.window;
			g.fetch = before.fetch;
		},
	};
}

const OK = { ok: true, url: "http://127.0.0.1:5000/stt", key: "k9", model: "whisper.cpp base.en" };

test("outside the desktop app it answers null without fetching anything", async () => {
	let fetched = false;
	const before = g.fetch;
	g.fetch = (async () => {
		fetched = true;
		return new Response("");
	}) as typeof fetch;
	try {
		assert.equal(await transcribeWithDesktop({ url: "https://example.test/a.mp4" }), null);
		assert.equal(fetched, false);
	} finally {
		g.fetch = before;
	}
});

test("the media is fetched, posted with the key, and the words come back", async () => {
	const env = install(OK, (call) =>
		call.url === OK.url
			? Response.json({
					model: "whisper.cpp base.en",
					language: "en",
					text: "hello there",
					words: [{ text: "hello", start: 0.1, end: 0.4 }, { text: "there", start: 0.5, end: 0.9 }, { text: 5 }, null],
					duration_sec: 1.2,
				})
			: new Response(new Uint8Array([1, 2, 3])),
	);
	try {
		const phases: string[] = [];
		const out = await transcribeWithDesktop({ url: "blob:media", onProgress: (p) => phases.push(p.phase) });
		assert.deepEqual(out, {
			model: "whisper.cpp base.en",
			language: "en",
			text: "hello there",
			words: [
				{ text: "hello", start: 0.1, end: 0.4 },
				{ text: "there", start: 0.5, end: 0.9 },
			],
			duration_sec: 1.2,
		});
		assert.deepEqual(env.calls.map((c) => c.url), ["blob:media", OK.url]);
		assert.equal(env.calls[1].init?.method, "POST");
		assert.equal((env.calls[1].init?.headers as Record<string, string>).authorization, "Bearer k9");
		assert.equal((env.calls[1].init?.body as Blob).size, 3);
		assert.deepEqual([...new Set(phases)], ["fetching", "transcribing"]);
	} finally {
		env.restore();
	}
});

test("by default a machine that cannot make captions stops with its reason; nothing runs in the browser", async () => {
	setMachineFallback("stop");
	let env = install({ ok: false, error: "no captions model is on this computer" }, () => new Response(""));
	try {
		await assert.rejects(transcribeWithDesktop({ url: "blob:media" }), (err: unknown) => {
			assert.ok(err instanceof MachineUnavailableError);
			assert.equal(err.work, "captions");
			assert.match(err.message, /no captions model is on this computer/);
			assert.match(err.message, /Nothing was run in the browser/);
			return true;
		});
		assert.equal(env.calls.length, 0);
	} finally {
		env.restore();
	}
	env = install(OK, () => new Response("gone", { status: 404 }));
	try {
		await assert.rejects(transcribeWithDesktop({ url: "blob:media" }), MachineUnavailableError);
		// "Run in this browser this time" lets one run through.
		assert.equal(await withBrowserAllowed(() => transcribeWithDesktop({ url: "blob:media" })), null);
		await assert.rejects(transcribeWithDesktop({ url: "blob:media" }), MachineUnavailableError);
	} finally {
		env.restore();
	}
});

test("with the browser allowed (Settings → AI Models), a missing program or model, a failed fetch and a refused request all answer null", async () => {
	setMachineFallback("browser");
	let env = install({ ok: false, error: "no captions model is on this computer" }, () => new Response(""));
	try {
		assert.equal(await transcribeWithDesktop({ url: "blob:media" }), null);
		assert.equal(env.calls.length, 0);
	} finally {
		env.restore();
	}
	env = install(OK, () => new Response("gone", { status: 404 }));
	try {
		assert.equal(await transcribeWithDesktop({ url: "blob:media" }), null);
	} finally {
		env.restore();
	}
	env = install(OK, (call) => (call.url === OK.url ? new Response("wrong key", { status: 401 }) : new Response("x")));
	try {
		assert.equal(await transcribeWithDesktop({ url: "blob:media" }), null);
	} finally {
		env.restore();
	}
});

test("audio the editor already holds is posted as it is, with nothing fetched first", async () => {
	const env = install(OK, () => Response.json({ words: [{ text: "hi", start: 0, end: 0.3 }] }));
	try {
		const blob = new Blob([new Uint8Array([7, 8, 9])], { type: "audio/wav" });
		const out = await transcribeBlobWithDesktop(blob);
		assert.deepEqual(out?.words, [{ text: "hi", start: 0, end: 0.3 }]);
		assert.equal(out?.model, OK.model);
		assert.equal(env.calls.length, 1);
		assert.equal(env.calls[0].url, OK.url);
		assert.equal(env.calls[0].init?.body, blob);
		assert.equal((env.calls[0].init?.headers as Record<string, string>).authorization, "Bearer k9");
	} finally {
		env.restore();
	}
	setMachineFallback("browser");
	const missing = install({ ok: false, error: "no model" }, () => new Response(""));
	try {
		assert.equal(await transcribeBlobWithDesktop(new Blob(["x"])), null);
		assert.equal(missing.calls.length, 0);
	} finally {
		missing.restore();
	}
	assert.equal(await transcribeBlobWithDesktop(new Blob(["x"])), null);
});

test("a known language goes to the app with the audio, and the language the app heard comes back", async () => {
	const env = install(OK, (call) => Response.json({ language: call.url.endsWith("?language=ja") ? "ja" : "fr", words: [{ text: "は", start: 0, end: 0.2 }] }));
	try {
		const told = await transcribeBlobWithDesktop(new Blob(["x"]), undefined, "ja-JP");
		assert.equal(env.calls[0].url, `${OK.url}?language=ja`);
		assert.equal(told?.language, "ja");
		const heard = await transcribeBlobWithDesktop(new Blob(["x"]));
		assert.equal(env.calls[1].url, OK.url, "nothing named: the app listens for the language");
		assert.equal(heard?.language, "fr");
	} finally {
		env.restore();
	}
});

test("everything that listens through generateSTT asks the app's program before the tab's Whisper", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../lib/editor/service-bridge.ts", import.meta.url), "utf8");
	const body = src.slice(src.indexOf("export async function generateSTT("));
	const native = body.indexOf("transcribeBlobWithDesktop(audioBlob, undefined, opts.language");
	const tab = body.indexOf("window.__CFS_sttGenerate(audioBlob");
	assert.ok(native > 0 && tab > native);
});

test("a cancel is thrown as an AbortError, not turned into a fallback", async () => {
	const controller = new AbortController();
	const env = install(OK, () => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	try {
		await assert.rejects(transcribeWithDesktop({ url: "blob:media", signal: controller.signal }), (err: Error) => err.name === "AbortError");
	} finally {
		env.restore();
	}
});

test("captions are the app's own only when its program and model are there; a yes is remembered, a no is asked again", async () => {
	const { desktopCaptionsReady } = await import("../lib/desktop/native-transcribe");
	const realWindow = g.window;
	try {
		g.window = undefined;
		assert.equal(await desktopCaptionsReady(), false, "a browser");
		g.window = { actionEditorDesktop: {} };
		assert.equal(await desktopCaptionsReady(), false, "an app from before the native programs");
		let asked = 0;
		let answer: { ok: boolean; error?: string } = { ok: false, error: "the captions model is not on this computer" };
		g.window = { actionEditorDesktop: { stt: { endpoint: async () => (asked++, answer) } } };
		assert.equal(await desktopCaptionsReady(), false);
		assert.equal(await desktopCaptionsReady(), false);
		assert.equal(asked, 2, "a no is asked again");
		g.window = { actionEditorDesktop: { stt: { endpoint: async () => Promise.reject(new Error("no answer")) } } };
		assert.equal(await desktopCaptionsReady(), false);
		answer = { ok: true };
		g.window = { actionEditorDesktop: { stt: { endpoint: async () => (asked++, answer) } } };
		assert.equal(await desktopCaptionsReady(), true);
		assert.equal(await desktopCaptionsReady(), true);
		assert.equal(asked, 3, "a yes is remembered");
	} finally {
		g.window = realWindow;
	}
});

test("the download notice and the note under This computer follow that answer", async () => {
	const { readFileSync } = await import("node:fs");
	const button = readFileSync("components/transcribe-button.tsx", "utf8");
	assert.match(button, /!localStorage\.getItem\(MODEL_READY_KEY\) && !\(await desktopCaptionsReady\(\)\)/);
	assert.match(button, /\{t\("modelDownloadNotice"\)\}/);
	assert.match(readFileSync("lib/i18n/messages/en/pipelineSources.json", "utf8"), /"modelDownloadNotice": "The Whisper model will download on first use: about 240 MB, or about 560 MB when it runs on your graphics card\."/, "the browser keeps its notice, with the sizes of small.en");
	const sources = readFileSync("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx", "utf8");
	assert.match(sources, /\{t\("transcriptionYourChoice"\)\}/);
	const messages = readFileSync("lib/i18n/messages/en/pipelineSources.json", "utf8");
	assert.match(messages, /"transcriptionYourChoice": "Nothing is transcribed until you press Transcribe\. Pick where under Run on\."/);
});

test("the app reads the language from the request, and anything else means listen for it", async () => {
	const { requestedLanguage } = await import("../lib/desktop/node/whisper-run");
	assert.deepEqual(
		["/stt?language=pt-BR", "/stt?language=ja", "/stt", "/stt?language=", "/stt?language=../x", "/stt?language=en;rm", undefined].map(requestedLanguage),
		["pt", "ja", "auto", "auto", "auto", "auto", "auto"],
	);
});
