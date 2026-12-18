/**
 * Are CLIP vectors the same from a browser tab and from a box
 *?
 *
 * Usage:
 *   TRIAL_DIR=<folder> CLIP_CACHE=<folder holding Xenova/clip-vit-base-patch32> npx tsx scripts/clip-parity-trial.ts tab
 *   (copy the folder to a box, run scripts/clip-parity-box.mjs there, copy box-*.bin back)
 *   TRIAL_DIR=<folder> npx tsx scripts/clip-parity-trial.ts score
 *
 * tab: the first 150 s of five videos are saved, and ten moments of each go
 * through the tab's recipe in a real Chrome: the video element's frame drawn
 * to a canvas no wider than 1280 (browser-vision-index/client.ts), then the
 * app's own transformers.js build with the 8-bit ViT-B/32 on WebAssembly
 * (browser-clip/clip.worker.ts). Saved: the vector, the 224×224 numbers the
 * model was given, and the canvas frame as a PNG.
 *
 * score: against the box's three answers for each still.
 *   a. the tab's own model input through the box's runtime (runtime alone)
 *   b. the tab's frame, resized by the box (runtime + resize)
 *   c. the box's own frame from the video (runtime + resize + decoder)
 *
 * Reads only; nothing is sent anywhere but the box.
 */

import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";

const DIR = process.env.TRIAL_DIR ?? "./clip-parity";
const CACHE = process.env.CLIP_CACHE ?? "";
const MODEL = "Xenova/clip-vit-base-patch32";
const WANTED = ["Jordan Hale - 1AH (V2)", "Jordan Hale - 1AV (V1)", "Jordan Hale - 2AH (V1)", "Foldhome Director Marco Bellini Interview", "FOLDHOME AT IBS 2024"];
const TIMES = [4.51, 17.51, 31.51, 44.51, 58.51, 71.51, 85.51, 98.51, 112.51, 125.51];
const DIM = 512;
const MAX_SIDE = 1280;

type Row = Record<string, unknown>;

function mcp(tool: string, args: Row): Row {
	const out = execFileSync("node", ["scripts/mcptool.mjs", tool, JSON.stringify(args)], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 240_000 });
	return JSON.parse(out.slice(out.indexOf("{"))) as Row;
}

const TYPES: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".mp4": "video/mp4", ".html": "text/html", ".onnx": "application/octet-stream" };

const PAGE = `<!doctype html><meta charset="utf-8"><title>parity</title><script type="module">
const tf = await import('/lib/transformers/transformers.min.js');
const { clipInput } = await import('/shared/clip-input.mjs');
tf.env.allowLocalModels = true; tf.env.allowRemoteModels = false; tf.env.localModelPath = '/models/'; tf.env.useBrowserCache = false;
tf.env.backends.onnx.wasm.wasmPaths = '/lib/transformers/'; tf.env.backends.onnx.wasm.numThreads = 1; tf.env.backends.onnx.wasm.proxy = false;
const processor = await tf.AutoProcessor.from_pretrained('${MODEL}');
const model = await tf.CLIPVisionModelWithProjection.from_pretrained('${MODEL}', { dtype: 'q8', device: 'wasm' });
const b64 = (buf) => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return btoa(s); };
const wait = (el, ev) => new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error(ev + ' timed out')), 30000); el.addEventListener(ev, () => { clearTimeout(t); ok(); }, { once: true }); });
const videos = new Map();
window.still = async (src, t) => {
	let v = videos.get(src);
	if (!v) {
		const video = document.createElement('video'); video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = src;
		await wait(video, 'loadedmetadata');
		const scale = Math.min(1, ${MAX_SIDE} / Math.max(video.videoWidth, video.videoHeight));
		const even = (x) => Math.max(2, Math.round((x * scale) / 2) * 2);
		const canvas = document.createElement('canvas'); canvas.width = even(video.videoWidth); canvas.height = even(video.videoHeight);
		const full = document.createElement('canvas'); full.width = video.videoWidth; full.height = video.videoHeight;
		v = { video, canvas, ctx: canvas.getContext('2d', { willReadFrequently: true }), full, fullCtx: full.getContext('2d', { willReadFrequently: true }) };
		videos.set(src, v);
	}
	v.video.currentTime = t;
	await wait(v.video, 'seeked');
	v.ctx.drawImage(v.video, 0, 0, v.canvas.width, v.canvas.height);
	const frame = v.ctx.getImageData(0, 0, v.canvas.width, v.canvas.height);
	const image = new tf.RawImage(new Uint8ClampedArray(frame.data.buffer), frame.width, frame.height, 4);
	const inputs = await processor(image);
	const unit = (out) => { const e = out.image_embeds.data.slice(0, ${DIM}); let n = 0; for (const x of e) n += x * x; n = Math.sqrt(n) || 1; return Float32Array.from(e, (x) => x / n); };
	const shared = async (f) => unit(await model({ pixel_values: new tf.Tensor('float32', clipInput(f.data, f.width, f.height, 4), [1, 3, 224, 224]) }));
	const vec = unit(await model(inputs));
	// The shared recipe: on the frame the tab uses today (no wider than 1280), and on the video's own size.
	const small = await shared(frame);
	v.fullCtx.drawImage(v.video, 0, 0, v.full.width, v.full.height);
	const native = await shared(v.fullCtx.getImageData(0, 0, v.full.width, v.full.height));
	return { width: frame.width, height: frame.height, dims: inputs.pixel_values.dims, vec: b64(vec.buffer), small: b64(small.buffer), native: b64(native.buffer), png: v.full.toDataURL('image/png').split(',')[1] };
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
	mkdirSync(DIR, { recursive: true });
	const meta: Array<{ v: number; t: number }> = [];
	let count = 0;
	for (const want of WANTED) {
		const out = join(DIR, `v${count}.mp4`);
		if (!existsSync(out)) {
			const hit = ((mcp("media_search", { q: want, sources: ["name"], limit: 8 }).results ?? []) as Row[]).find((r) => String(r.name ?? "").includes(want) && r.url);
			if (!hit) {
				console.log(`not found: ${want}`);
				continue;
			}
			execFileSync("ffmpeg", ["-y", "-v", "error", "-i", String(hit.url), "-t", "150", "-c", "copy", "-an", "-movflags", "+faststart", out], { timeout: 600_000 });
		}
		const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { encoding: "utf8" }).trim());
		for (const t of TIMES) if (t < dur - 1) meta.push({ v: count, t });
		count++;
	}
	const { chromium } = await import("@playwright/test");
	const { port, close } = await serve();
	const browser = await chromium.launch({ channel: "chrome", headless: true });
	const page = await browser.newPage();
	page.on("console", (m) => {
		if (m.type() === "error") console.log(`page: ${m.text()}`);
	});
	await page.goto(`http://127.0.0.1:${port}/`);
	await page.waitForFunction("window.ready === true", undefined, { timeout: 180_000 });
	const vectors = Buffer.alloc(meta.length * DIM * 4);
	const small = Buffer.alloc(meta.length * DIM * 4);
	const native = Buffer.alloc(meta.length * DIM * 4);
	const started = Date.now();
	for (const [i, m] of meta.entries()) {
		const r = (await page.evaluate(`window.still('/v/v${m.v}.mp4', ${m.t})`)) as { width: number; height: number; dims: number[]; vec: string; small: string; native: string; png: string };
		Buffer.from(r.vec, "base64").copy(vectors, i * DIM * 4);
		Buffer.from(r.small, "base64").copy(small, i * DIM * 4);
		Buffer.from(r.native, "base64").copy(native, i * DIM * 4);
		writeFileSync(join(DIR, `f${i}.png`), Buffer.from(r.png, "base64"));
		if (i === 0) console.log(`frame ${r.width}×${r.height}, model input ${r.dims.join("×")}`);
	}
	console.log(`${meta.length} stills in the tab, ${Math.round((Date.now() - started) / meta.length)} ms each`);
	console.log(`Chrome ${browser.version()}`);
	await browser.close();
	close();
	writeFileSync(join(DIR, "tab-vectors.bin"), vectors);
	writeFileSync(join(DIR, "tab-shared-1280.bin"), small);
	writeFileSync(join(DIR, "tab-shared-native.bin"), native);
	writeFileSync(join(DIR, "meta.json"), JSON.stringify(meta));
}

function load(file: string, n: number): Float32Array[] {
	const buf = readFileSync(join(DIR, file));
	const all = new Float32Array(buf.buffer, buf.byteOffset, n * DIM);
	return Array.from({ length: n }, (_, i) => all.subarray(i * DIM, (i + 1) * DIM));
}

function dot(a: Float32Array, b: Float32Array): number {
	let s = 0;
	for (let i = 0; i < DIM; i++) s += a[i] * b[i];
	return s;
}

function score() {
	const meta = JSON.parse(readFileSync(join(DIR, "meta.json"), "utf8")) as Array<{ v: number; t: number }>;
	const n = meta.length;
	const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))];
	const refs: Array<[string, string]> = [
		["tab-vectors.bin", "the tab as it is today (canvas no wider than 1280, the library's resize)"],
		["tab-shared-1280.bin", "the tab with the shared resize, from its 1280 canvas"],
		["tab-shared-native.bin", "the tab with the shared resize, from the video's own size"],
	];
	const tests: Array<[string, string]> = [
		["box-b.bin", "b. the tab's full-size frame through the box (runtime alone, against the third tab recipe)"],
		["box-c.bin", "c. the box's own frame from the video"],
		["box-d.bin", "d. as c, asked for one frame earlier"],
	];
	console.log(`${n} stills`);
	for (const [ref, refLabel] of refs) {
		const tabVecs = load(ref, n);
		// For scale: how alike two different stills are, inside the tab's own vectors.
		const sameVideo: number[] = [];
		const otherVideo: number[] = [];
		for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) (meta[i].v === meta[j].v ? sameVideo : otherVideo).push(dot(tabVecs[i], tabVecs[j]));
		console.log(`\n== ${refLabel}`);
		console.log(`   for scale, two different stills: same video median ${pct(sameVideo, 0.5).toFixed(3)} (highest ${Math.max(...sameVideo).toFixed(3)}), other video median ${pct(otherVideo, 0.5).toFixed(3)}`);
		let cScores: number[] = [];
		for (const [file, label] of tests) {
			if (!existsSync(join(DIR, file))) continue;
			const box = load(file, n);
			const same = tabVecs.map((v, i) => dot(v, box[i]));
			let top = 0;
			const margins: number[] = [];
			for (let i = 0; i < n; i++) {
				let rival = -2;
				for (let j = 0; j < n; j++) if (j !== i) rival = Math.max(rival, dot(tabVecs[i], box[j]));
				if (same[i] > rival) top++;
				margins.push(same[i] - rival);
			}
			const worst = same.map((s, i) => ({ s, i })).sort((a, b) => a.s - b.s).slice(0, 2);
			console.log(`   ${label}`);
			console.log(`      same still: lowest ${Math.min(...same).toFixed(4)}, 10th percentile ${pct(same, 0.1).toFixed(4)}, median ${pct(same, 0.5).toFixed(4)}; nearest of the ${n}: ${top}; smallest lead ${Math.min(...margins).toFixed(4)}; lowest: ${worst.map((w) => `video ${meta[w.i].v} at ${meta[w.i].t} s ${w.s.toFixed(4)}`).join(", ")}`);
			if (file === "box-c.bin") cScores = same;
			if (file === "box-d.bin" && cScores.length) {
				// The two sides do not always land on the same frame at a time; the better of the two asks shows what is left once they do.
				const best = same.map((v, i) => Math.max(v, cScores[i]));
				console.log(`   the better of c and d for each still: lowest ${Math.min(...best).toFixed(4)}, 10th percentile ${pct(best, 0.1).toFixed(4)}, median ${pct(best, 0.5).toFixed(4)}; c is the better one for ${same.filter((v, i) => cScores[i] > v).length} of ${n}`);
			}
		}
	}
}

(process.argv[2] === "score" ? Promise.resolve(score()) : tab()).then(
	() => process.exit(0),
	(e) => {
		console.error(e instanceof Error ? (e.stack ?? e.message) : e);
		process.exit(1);
	},
);
