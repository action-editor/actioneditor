/**
 * Where Whisper runs (public/cfs-web/cfs-web-ai.js). With a graphics card it runs on the page, which
 * is where the card can be used. Without one it runs in the background worker: on the page it held the
 * thread for minutes at a time, so a person's free Space answered nothing else while it transcribed
 * (2026-12-26). The real bridge, worker and stt-model.js run here over a stand-in for transformers.js
 * whose model holds its thread for a second and a half, as a minute of speech does for far longer.
 */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { expect, type Page, test } from "@playwright/test";

const HOLD_MS = 1500;

/** Answers as transformers.js does: one word, or none for a silent clip, and says where it ran. */
const TRANSFORMERS = `
export const env = { backends: { onnx: { wasm: {} } } };
export async function pipeline(task, repo, opts) {
	const where = typeof window === "undefined" ? "worker" : "page";
	const asr = async (samples) => {
		const until = performance.now() + ${HOLD_MS};
		while (performance.now() < until) {}
		let loudest = 0;
		for (const s of samples) loudest = Math.max(loudest, Math.abs(s));
		if (loudest < 0.01) return { text: "", chunks: [] };
		return { text: where, chunks: [{ text: " " + where + "/" + opts.device, timestamp: [0.1, 0.4] }] };
	};
	asr.tokenizer = { encode: () => [1, 2, 3] };
	asr.dispose = async () => {};
	return asr;
}
`;

let server: Server;
let origin = "";

test.beforeAll(async () => {
	server = createServer((req, res) => {
		const path = new URL(req.url ?? "/", "http://localhost").pathname;
		const js = (body: string | Buffer) => res.writeHead(200, { "content-type": "text/javascript" }).end(body);
		if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>speech</title>");
		if (path.startsWith("/cfs-web/")) return js(readFileSync(`public${path}`));
		if (path === "/lib/transformers/transformers.min.js") return js(TRANSFORMERS);
		return res.writeHead(404).end();
	});
	await new Promise<void>((done) => server.listen(0, "localhost", done));
	origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => new Promise<void>((done) => void server.close(() => done())));

/** The adapter this page is told of: a card, Chrome's software stand-in, or none. */
type Adapter = { vendor: string; architecture?: string } | null;

async function open(page: Page, adapter: Adapter, machine = false) {
	await page.addInitScript(
		({ adapter, machine }) => {
			const gpu = { requestAdapter: async () => (adapter ? { info: adapter, features: new Set() } : null) };
			Object.defineProperty(Navigator.prototype, "gpu", { value: gpu, configurable: true });
			if (machine) (window as unknown as { __isSaladWorker: boolean }).__isSaladWorker = true;
		},
		{ adapter, machine },
	);
	await page.goto(origin);
	await page.addScriptTag({ url: "/cfs-web/cfs-web-ai.js" });
}

/** Transcribes one second of tone (or silence), and the longest the page went without a turn meanwhile. */
function transcribe(page: Page, loud = true) {
	return page.evaluate(async (loud) => {
		const rate = 16_000;
		const wav = new DataView(new ArrayBuffer(44 + rate * 2));
		const text = (at: number, s: string) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)));
		text(0, "RIFF"); wav.setUint32(4, 36 + rate * 2, true); text(8, "WAVEfmt "); wav.setUint32(16, 16, true);
		wav.setUint16(20, 1, true); wav.setUint16(22, 1, true); wav.setUint32(24, rate, true); wav.setUint32(28, rate * 2, true);
		wav.setUint16(32, 2, true); wav.setUint16(34, 16, true); text(36, "data"); wav.setUint32(40, rate * 2, true);
		if (loud) for (let i = 0; i < rate; i++) wav.setInt16(44 + i * 2, Math.sin(i / 6) * 12_000, true);
		let last = performance.now();
		let longest = 0;
		const beat = setInterval(() => {
			longest = Math.max(longest, performance.now() - last);
			last = performance.now();
		}, 20);
		const w = window as unknown as {
			__CFS_sttGenerate: (b: Blob, o: object) => Promise<{ text: string; words?: Array<{ text: string }>; language?: string }>;
			__CFS_sttDevice?: string;
			__CFS_aiLoaded: () => { stt: boolean };
			__CFS_unloadAi: (kind: string) => Promise<void>;
			__CFS_aiBackendStatus: () => { backend: string };
		};
		const heard = await w.__CFS_sttGenerate(new Blob([wav.buffer], { type: "audio/wav" }), { language: "en" });
		await new Promise((r) => setTimeout(r, 60));
		clearInterval(beat);
		const loaded = w.__CFS_aiLoaded().stt;
		await w.__CFS_unloadAi("stt");
		return { heard, longest, device: w.__CFS_sttDevice, loaded, after: w.__CFS_aiLoaded().stt, backend: w.__CFS_aiBackendStatus().backend };
	}, loud);
}

for (const [name, adapter, machine] of [
	["a machine with no graphics card", null, true],
	["a tab whose Chrome has WebGPU but no adapter", null, false],
	["a machine with only Chrome's software adapter", { vendor: "google", architecture: "swiftshader" }, true],
] as const) {
	test(`${name} transcribes off the page, and the page keeps its turns`, async ({ page }) => {
		await open(page, adapter, machine);
		const got = await transcribe(page);
		expect(got.heard.words?.map((w) => w.text)).toEqual(["worker/wasm"]);
		expect(got.device).toBe("wasm");
		expect(got.longest).toBeLessThan(HOLD_MS / 2);
		// The model is counted while loaded, and its worker goes with it.
		expect(got.loaded).toBe(true);
		expect(got.after).toBe(false);
		expect(got.backend).toBe("uninitialised");
	});
}

test("a graphics card is still used from the page", async ({ page }) => {
	await open(page, { vendor: "nvidia", architecture: "ampere" }, true);
	const got = await transcribe(page);
	expect(got.heard.words?.map((w) => w.text)).toEqual(["page/webgpu"]);
	expect(got.device).toBe("webgpu");
	expect(got.after).toBe(false);
});

test("a stretch with nothing said is an answer in the worker too, not the end of the file", async ({ page }) => {
	await open(page, null, true);
	const got = await transcribe(page, false);
	expect(got.heard.words ?? []).toEqual([]);
	expect(got.heard.text).toBe("");
});
