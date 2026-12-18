/**
 * The looks-like index end to end, a tab against a box:
 * the same clips, the windows
 * each side writes, and the same search sentences as each side embeds them.
 *
 * Usage:
 *   TRIAL_DIR=<folder of .mp4 clips> CLIP_CACHE=<folder holding Xenova/clip-vit-base-patch32> npx tsx scripts/clip-window-parity.ts tab
 *   (on a box: scripts/clip-window-parity-box.mjs, which runs the box's own
 *    workers/ai-image-video/src/segment-embed.mjs; copy box-windows.json back)
 *   TRIAL_DIR=<folder> npx tsx scripts/clip-window-parity.ts score
 *
 * tab: a real Chrome, the app's transformers.js build, the 8-bit ViT-B/32 on
 * WebAssembly, the video element's frame on a canvas no wider than 1280, the
 * shared input recipe, the app's own window list and frame choice
 * (lib/source/vision/segments.ts). Writes tab-windows.json.
 *
 * Reads only; nothing leaves the machine but what is copied to the box.
 */

import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { meanUnitVector, segmentEmbedTimes, segmentWindows } from "../lib/source/vision/segments";

const DIR = process.env.TRIAL_DIR ?? "./clip-window-parity";
const CACHE = process.env.CLIP_CACHE ?? "";
const MODEL = "Xenova/clip-vit-base-patch32";
const DIM = 512;
const MAX_SIDE = 1280;

export const QUERIES = [
	"a person talking to the camera",
	"a house being lifted by a crane",
	"text on a white background",
	"two people shaking hands",
	"A close-up of a face",
	"workers inside a factory",
	"the outside of a building at night",
	"a truck on a road",
];

type SideFile = { name: string; durationSec: number; windows: Array<{ t0: number; t1: number; embedding: number[] }> };
type Side = { files: SideFile[]; queries: Array<{ query: string; embedding: number[] }> };

const TYPES: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".mp4": "video/mp4", ".onnx": "application/octet-stream" };

const PAGE = `<!doctype html><meta charset="utf-8"><title>parity</title><script type="module">
const tf = await import('/lib/transformers/transformers.min.js');
const { clipInput } = await import('/shared/clip-input.mjs');
tf.env.allowLocalModels = true; tf.env.allowRemoteModels = false; tf.env.localModelPath = '/models/'; tf.env.useBrowserCache = false;
tf.env.backends.onnx.wasm.wasmPaths = '/lib/transformers/'; tf.env.backends.onnx.wasm.numThreads = 1; tf.env.backends.onnx.wasm.proxy = false;
const tokenizer = await tf.AutoTokenizer.from_pretrained('${MODEL}');
const textModel = await tf.CLIPTextModelWithProjection.from_pretrained('${MODEL}', { dtype: 'q8', device: 'wasm' });
const model = await tf.CLIPVisionModelWithProjection.from_pretrained('${MODEL}', { dtype: 'q8', device: 'wasm' });
const unit = (data) => { const e = data.slice(0, ${DIM}); let n = 0; for (const x of e) n += x * x; n = Math.sqrt(n) || 1; return Array.from(e, (x) => x / n); };
const wait = (el, ev) => new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error(ev + ' timed out')), 30000); el.addEventListener(ev, () => { clearTimeout(t); ok(); }, { once: true }); });
const videos = new Map();
window.open1 = async (src) => {
	const video = document.createElement('video'); video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = src;
	await wait(video, 'loadedmetadata');
	const scale = Math.min(1, ${MAX_SIDE} / Math.max(video.videoWidth, video.videoHeight));
	const even = (x) => Math.max(2, Math.round((x * scale) / 2) * 2);
	const canvas = document.createElement('canvas'); canvas.width = even(video.videoWidth); canvas.height = even(video.videoHeight);
	videos.set(src, { video, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }) });
	return video.duration;
};
window.still = async (src, t) => {
	const v = videos.get(src);
	v.video.currentTime = t;
	await wait(v.video, 'seeked');
	v.ctx.drawImage(v.video, 0, 0, v.canvas.width, v.canvas.height);
	const f = v.ctx.getImageData(0, 0, v.canvas.width, v.canvas.height);
	const out = await model({ pixel_values: new tf.Tensor('float32', clipInput(f.data, f.width, f.height, 4), [1, 3, 224, 224]) });
	return unit(out.image_embeds.data);
};
window.text = async (q) => {
	const out = await textModel(tokenizer([q], { padding: true, truncation: true }));
	return unit(out.text_embeds.data);
};
window.ready = true;
</script>`;

function serve(): Promise<{ port: number; close: () => void }> {
	const roots: Array<[string, string]> = [
		["/lib/transformers/", join(process.cwd(), "public/lib/transformers")],
		["/models/", CACHE],
		["/v/", DIR],
		["/shared/", join(process.cwd(), "workers/ai-image-video/src")],
	];
	const server = createServer((req, res) => {
		const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
		if (path === "/") {
			res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
			return;
		}
		const root = roots.find(([prefix]) => path.startsWith(prefix));
		const file = root ? normalize(join(root[1], path.slice(root[0].length))) : "";
		if (!root || !file.startsWith(root[1]) || !existsSync(file) || !statSync(file).isFile()) {
			res.writeHead(404).end();
			return;
		}
		const size = statSync(file).size;
		const type = TYPES[extname(file)] ?? "application/octet-stream";
		const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
		if (range) {
			const start = Number(range[1]);
			const end = range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
			res.writeHead(206, { "content-type": type, "content-range": `bytes ${start}-${end}/${size}`, "accept-ranges": "bytes", "content-length": end - start + 1 });
			createReadStream(file, { start, end }).pipe(res);
			return;
		}
		res.writeHead(200, { "content-type": type, "accept-ranges": "bytes", "content-length": size });
		createReadStream(file).pipe(res);
	});
	return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ port: (server.address() as { port: number }).port, close: () => server.close() })));
}

async function tab() {
	if (!CACHE) throw new Error("CLIP_CACHE is required");
	const clips = readdirSync(DIR).filter((f) => f.endsWith(".mp4")).sort();
	const { chromium } = await import("@playwright/test");
	const { port, close } = await serve();
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	const page = await browser.newPage();
	page.on("console", (m) => {
		if (m.type() === "error") console.log(`page: ${m.text()}`);
	});
	await page.goto(`http://127.0.0.1:${port}/`);
	await page.waitForFunction("window.ready === true", undefined, { timeout: 180_000 });
	const out: Side = { files: [], queries: [] };
	const started = Date.now();
	let stills = 0;
	for (const name of clips) {
		const src = `/v/${name}`;
		const durationSec = (await page.evaluate(`window.open1(${JSON.stringify(src)})`)) as number;
		const windows: SideFile["windows"] = [];
		for (const w of segmentWindows(durationSec)) {
			const flat: number[] = [];
			const times = segmentEmbedTimes(w);
			for (const t of times) {
				// The tab never seeks past the last frame (browser-segments.ts).
				const at = Math.min(t, Math.max(0, durationSec - 0.05));
				flat.push(...((await page.evaluate(`window.still(${JSON.stringify(src)}, ${at})`)) as number[]));
				stills++;
			}
			windows.push({ t0: w.t0, t1: w.t1, embedding: meanUnitVector(flat, DIM, times.length) });
		}
		out.files.push({ name, durationSec, windows });
		console.log(`${name}: ${durationSec.toFixed(2)} s, ${windows.length} windows`);
	}
	for (const query of QUERIES) out.queries.push({ query, embedding: (await page.evaluate(`window.text(${JSON.stringify(query)})`)) as number[] });
	console.log(`${stills} stills in the tab, ${Math.round((Date.now() - started) / Math.max(1, stills))} ms each; Chrome ${browser.version()}`);
	await browser.close();
	close();
	writeFileSync(join(DIR, "tab-windows.json"), JSON.stringify(out));
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

function stats(values: number[]): string {
	const s = [...values].sort((a, b) => a - b);
	const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
	return `n ${s.length}  lowest ${s[0].toFixed(4)}  5% ${at(0.05).toFixed(4)}  median ${at(0.5).toFixed(4)}  highest ${s[s.length - 1].toFixed(4)}`;
}

function score() {
	const tabSide = JSON.parse(readFileSync(join(DIR, "tab-windows.json"), "utf8")) as Side;
	const boxSide = JSON.parse(readFileSync(join(DIR, "box-windows.json"), "utf8")) as Side;
	const same: number[] = [];
	const tabAll: Array<{ key: string; e: number[] }> = [];
	const boxAll: Array<{ key: string; e: number[] }> = [];
	for (const file of tabSide.files) {
		const other = boxSide.files.find((f) => f.name === file.name);
		if (!other) {
			console.log(`${file.name}: not in the box's answer`);
			continue;
		}
		const mine = new Map(file.windows.map((w) => [w.t0, w]));
		const pairs = other.windows.filter((w) => mine.has(w.t0));
		console.log(`${file.name}: tab ${file.windows.length} windows (${file.durationSec.toFixed(2)} s), box ${other.windows.length} (${other.durationSec.toFixed(2)} s), ${pairs.length} at the same starts`);
		const sims = pairs.map((w) => dot(w.embedding, (mine.get(w.t0) as { embedding: number[] }).embedding));
		console.log(`   same window, tab against box: ${stats(sims)}`);
		same.push(...sims);
		for (const w of pairs) {
			tabAll.push({ key: `${file.name}@${w.t0}`, e: (mine.get(w.t0) as { embedding: number[] }).embedding });
			boxAll.push({ key: `${file.name}@${w.t0}`, e: w.embedding });
		}
	}
	console.log(`\nAll windows, tab against box: ${stats(same)}`);
	// Does a box-made window find its own tab-made twin first among every window?
	let first = 0;
	for (const b of boxAll) {
		let best = { key: "", s: -2 };
		for (const t of tabAll) {
			const s = dot(b.e, t.e);
			if (s > best.s) best = { key: t.key, s };
		}
		if (best.key === b.key) first++;
	}
	console.log(`A box window's nearest tab window is its own twin: ${first} of ${boxAll.length}`);
	// The sentences.
	const textSims: number[] = [];
	let sameTop = 0;
	let overlap = 0;
	for (const q of tabSide.queries) {
		const other = boxSide.queries.find((x) => x.query === q.query);
		if (!other) continue;
		textSims.push(dot(q.embedding, other.embedding));
		// Each side searching its own windows, and the box's sentence over the tab's windows.
		const rank = (e: number[], pool: typeof tabAll) => pool.map((w) => ({ key: w.key, s: dot(e, w.e) })).sort((a, b) => b.s - a.s).slice(0, 5).map((x) => x.key);
		const tabTop = rank(q.embedding, tabAll);
		const mixedTop = rank(other.embedding, tabAll);
		const boxTop = rank(other.embedding, boxAll);
		if (tabTop[0] === boxTop[0]) sameTop++;
		overlap += tabTop.filter((k) => boxTop.includes(k)).length;
		console.log(`   "${q.query}": sentence ${dot(q.embedding, other.embedding).toFixed(4)}; first hit tab ${tabTop[0]}, box ${boxTop[0]}, box sentence on tab windows ${mixedTop[0]}`);
	}
	console.log(`Sentences, tab against box: ${stats(textSims)}`);
	console.log(`Same first hit on both sides: ${sameTop} of ${textSims.length}; of the first five hits, ${overlap} of ${textSims.length * 5} shared`);
}

const mode = process.argv[2];
(mode === "tab" ? tab() : Promise.resolve(score())).then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? (e.stack ?? e.message) : e);
		process.exit(1);
	},
);
