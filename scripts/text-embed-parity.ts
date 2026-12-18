/**
 * Card meaning vectors, a tab against a box:
 * 224 card texts made by the store's own card builder
 * (scripts/text-embed-parity-cards.ts) and ten searches, embedded by the
 * tab's recipe and by the box's module, compared number for number, with the
 * time and memory each side took and the top three cards for each search.
 *
 * Usage:
 *   npx tsx scripts/text-embed-parity.ts          texts, tab (Node), box (here), score
 *   npx tsx scripts/text-embed-parity.ts chrome   the worker itself in Chrome, then score
 *   npx tsx scripts/text-embed-parity.ts score    after box-vectors.json came back from a box
 *     (on a box: texts.json beside scripts/text-embed-parity-box.mjs, SRC=<workers/ai-image-video/src>)
 *
 *   TEXT_EMBED_DIR    texts.json and the vectors (default .tmp/text-embed-parity, gitignored)
 *   TEXT_EMBED_CACHE  the two pinned files, laid out as the hub (default <dir>/hub)
 *   ORT_NODE          an onnxruntime-node 1.26.0 package folder, for the box half off a box
 *
 * tab: the wasm build the app serves (public/lib/ort-asyncify), one thread,
 * in Node, and the app's copy of the recipe. chrome: the worker
 * (packages/actioneditor-editor/services/browser-text-embed) bundled with esbuild,
 * in Google Chrome; its memory is the renderer's, from ps. box:
 * scripts/text-embed-parity-box.mjs running workers/ai-image-video/src/text-embed.mjs.
 *
 * Downloads the two pinned files once and checks their SHA-256; nothing else
 * leaves the machine.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	clsVector,
	createTextTokenizer,
	TEXT_EMBED_DIM,
	TEXT_EMBED_FILES,
	TEXT_EMBED_NAME,
	type TextEmbedKind,
	textEmbedFeeds,
	textEmbedFileUrl,
} from "../lib/text-embed/shared/recipe";
import { PARITY_QUERIES, parityCards } from "./text-embed-parity-cards";

const ROOT = resolve(import.meta.dirname, "..");
const DIR = resolve(process.env.TEXT_EMBED_DIR ?? join(ROOT, ".tmp", "text-embed-parity"));
const CACHE = resolve(process.env.TEXT_EMBED_CACHE ?? join(DIR, "hub"));
const ASYNCIFY = join(ROOT, "public", "lib", "ort-asyncify");
const mb = (n: number) => Math.round(n / 1048576);

type Texts = { passages: string[]; queries: string[]; cards: Array<{ id: string; video: string; kind: string; language: string }>; right: string[] };
type Side = {
	side: string;
	runtime: string;
	model: string;
	dim: number;
	passages: number[][];
	queries: number[][];
	plain: number[][];
	timing: { loadMs: number; perTextMs: { median: number; mean: number; max: number } };
	memory: Record<string, number>;
};
type Pinned = (typeof TEXT_EMBED_FILES)[keyof typeof TEXT_EMBED_FILES];

const local = (file: Pinned) => join(CACHE, file.repo, "resolve", file.revision, file.path);
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The two pinned files in the cache, downloaded once, each checked against its SHA-256. */
async function ensureFiles(): Promise<void> {
	for (const file of Object.values(TEXT_EMBED_FILES)) {
		const path = local(file);
		if (!existsSync(path) || statSync(path).size !== file.bytes) {
			console.log(`downloading ${file.repo}/${file.path} (${mb(file.bytes)} MB)`);
			const res = await fetch(textEmbedFileUrl(file));
			if (!res.ok) throw new Error(`HTTP ${res.status} for ${file.path}`);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
		}
		if (sha256(path) !== file.sha256) throw new Error(`${path} is not the pinned file`);
	}
}

async function writeTexts(): Promise<Texts> {
	const cards = await parityCards();
	const texts: Texts = {
		passages: cards.map((c) => c.text),
		queries: PARITY_QUERIES.map((q) => q.query),
		cards: cards.map(({ id, video, kind, language }) => ({ id, video, kind, language })),
		right: PARITY_QUERIES.map((q) => q.right.source),
	};
	mkdirSync(DIR, { recursive: true });
	writeFileSync(join(DIR, "texts.json"), JSON.stringify(texts));
	return texts;
}

function readJson<T>(name: string): T | null {
	const path = join(DIR, name);
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
}

function timing(loadMs: number, times: number[]): Side["timing"] {
	const s = [...times].sort((a, b) => a - b);
	return {
		loadMs: Math.round(loadMs),
		perTextMs: {
			median: +s[Math.floor(s.length / 2)].toFixed(1),
			mean: +(s.reduce((n, x) => n + x, 0) / s.length).toFixed(1),
			max: +s[s.length - 1].toFixed(1),
		},
	};
}

/** The tab's recipe in Node: onnxruntime-web on the asyncify wasm pair the app serves, one thread. */
async function tab(texts: Texts): Promise<void> {
	// The wasm heap is the WebAssembly.Memory onnxruntime-web makes; keep a hand on it to read its size.
	const memories: WebAssembly.Memory[] = [];
	const Real = WebAssembly.Memory;
	const Counted = function (this: unknown, desc: WebAssembly.MemoryDescriptor) {
		const m = new Real(desc);
		memories.push(m);
		return m;
	} as unknown as typeof WebAssembly.Memory;
	Counted.prototype = Real.prototype;
	(WebAssembly as { Memory: typeof WebAssembly.Memory }).Memory = Counted;
	const heap = () => memories.reduce((n, m) => n + m.buffer.byteLength, 0);

	const ort = await import("onnxruntime-web");
	const env = ort.env as { wasm: { numThreads?: number; wasmPaths?: unknown }; versions?: { web?: string } };
	env.wasm.numThreads = 1;
	env.wasm.wasmPaths = {
		mjs: pathToFileURL(join(ASYNCIFY, "ort-wasm-simd-threaded.asyncify.mjs")).href,
		wasm: pathToFileURL(join(ASYNCIFY, "ort-wasm-simd-threaded.asyncify.wasm")).href,
	};
	const encode = createTextTokenizer(readFileSync(local(TEXT_EMBED_FILES.vocab), "utf8"));
	const rss0 = process.memoryUsage().rss;
	const t0 = performance.now();
	const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(local(TEXT_EMBED_FILES.model))), { executionProviders: ["wasm"] });
	const loadMs = performance.now() - t0;
	const heapLoaded = heap();
	const run = async (text: string, kind: TextEmbedKind) => {
		const f = textEmbedFeeds(encode(text, kind));
		const out = await session.run({
			input_ids: new ort.Tensor("int64", f.input_ids, f.dims),
			attention_mask: new ort.Tensor("int64", f.attention_mask, f.dims),
			token_type_ids: new ort.Tensor("int64", f.token_type_ids, f.dims),
		});
		const hidden = out.last_hidden_state;
		return Array.from(clsVector(hidden.data as Float32Array, hidden.dims));
	};
	await run("warm up", "passage");
	const times: number[] = [];
	const passages: number[][] = [];
	for (const text of texts.passages) {
		const s = performance.now();
		passages.push(await run(text, "passage"));
		times.push(performance.now() - s);
	}
	const queries: number[][] = [];
	const plain: number[][] = [];
	for (const q of texts.queries) {
		queries.push(await run(q, "query"));
		plain.push(await run(q, "passage"));
	}
	// The longest a card can be: 510 pieces.
	const long = await (async () => {
		const s = performance.now();
		await run("word ".repeat(600), "passage");
		return Math.round(performance.now() - s);
	})();
	const side: Side = {
		side: "tab",
		runtime: `onnxruntime-web ${env.versions?.web ?? "?"}, asyncify wasm, 1 thread, Node ${process.versions.node}`,
		model: TEXT_EMBED_NAME,
		dim: TEXT_EMBED_DIM,
		passages,
		queries,
		plain,
		timing: timing(loadMs, times),
		memory: { wasmHeapLoadedMB: mb(heapLoaded), wasmHeapAfterMB: mb(heap()), rssBeforeMB: mb(rss0), rssAfterMB: mb(process.memoryUsage().rss), longestTextMs: long },
	};
	await session.release();
	writeFileSync(join(DIR, "tab-vectors.json"), JSON.stringify(side));
	console.log(`[tab] ${side.runtime}: load ${side.timing.loadMs} ms, ${side.timing.perTextMs.median} ms a card (median), ${long} ms for 512 ids, wasm heap ${side.memory.wasmHeapLoadedMB} MB loaded, ${side.memory.wasmHeapAfterMB} MB after`);
}

/** The box's module, as a box runs it, in a child process. */
function box(): void {
	const run = spawnSync(process.execPath, [join(ROOT, "scripts", "text-embed-parity-box.mjs")], {
		cwd: DIR,
		stdio: "inherit",
		env: { ...process.env, SRC: join(ROOT, "workers", "ai-image-video", "src"), TEXT_EMBED_ONNX: local(TEXT_EMBED_FILES.model), TEXT_EMBED_VOCAB: local(TEXT_EMBED_FILES.vocab) },
	});
	if (run.status !== 0) throw new Error("the box half failed (off a box, ORT_NODE names an onnxruntime-node 1.26.0 package folder)");
}

const TYPES: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".html": "text/html", ".txt": "text/plain", ".onnx": "application/octet-stream" };

const PAGE = `<!doctype html><meta charset="utf-8"><title>text embed parity</title><script type="module">
const worker = new Worker('/text-embed.worker.js', { type: 'module' });
const pending = new Map(); let n = 0;
worker.onmessage = (e) => { const m = e.data; if (m.type === 'progress') return; const p = pending.get(m.id); if (!p) return; pending.delete(m.id); m.type === 'error' ? p.reject(new Error(m.message)) : p.resolve(m); };
const ask = (msg) => new Promise((resolve, reject) => { const id = 'p' + ++n; pending.set(id, { resolve, reject }); worker.postMessage({ ...msg, id }); });
window.load = async () => { const t = performance.now(); await ask({ type: 'load', base: location.origin + '/hub' }); return performance.now() - t; };
window.embed = async (texts, kind) => { const out = []; const times = []; for (const text of texts) { const t = performance.now(); const m = await ask({ type: 'embed', texts: [text], kind }); times.push(performance.now() - t); out.push(Array.from(new Float32Array(m.vectors))); } return { out, times }; };
window.ready = true;
</script>`;

/**
 * The worker itself in Google Chrome, bundled as the app bundles it, the
 * files served from the cache. Two launches on one profile: the first
 * downloads into Cache Storage; the second loads from it, as every later
 * visit does, and is the one measured.
 */
async function chrome(texts: Texts): Promise<void> {
	const { build } = await import("esbuild");
	const bundle = await build({
		entryPoints: [join(ROOT, "packages/actioneditor-editor/services/browser-text-embed/text-embed.worker.ts")],
		bundle: true,
		write: false,
		platform: "browser",
		format: "esm",
		target: "es2022",
		alias: { "@": ROOT },
		logLevel: "silent",
		absWorkingDir: ROOT,
	});
	const workerJs = bundle.outputFiles[0].text;
	const server = createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
		if (url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
		if (url === "/favicon.ico") return void res.writeHead(204).end();
		if (url === "/text-embed.worker.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(workerJs);
		const [root, rest] = url.startsWith("/hub/") ? [CACHE, url.slice(5)] : url.startsWith("/lib/ort-asyncify/") ? [ASYNCIFY, url.slice(18)] : [null, ""];
		const path = root ? normalize(join(root, rest)) : "";
		if (!root || !path.startsWith(root) || !existsSync(path)) return void res.writeHead(404).end();
		res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream", "content-length": statSync(path).size });
		createReadStream(path).pipe(res);
	});
	await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
	const port = (server.address() as { port: number }).port;
	const { chromium } = await import("@playwright/test");
	const profile = join(DIR, "chrome-profile");
	rmSync(profile, { recursive: true, force: true });
	/** The resident memory of this profile's largest renderer (the page and its worker share one), from ps. */
	const rendererMB = () => {
		const rows = spawnSync("ps", ["-axo", "pid=,ppid=,rss=,command="], { encoding: "utf8" })
			.stdout.split("\n")
			.map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
			.filter((m): m is RegExpExecArray => m !== null);
		const browserPid = rows.find((m) => m[4].includes(`--user-data-dir=${profile}`) && !m[4].includes("--type="))?.[1];
		let kb = 0;
		for (const m of rows) if (m[2] === browserPid && m[4].includes("--type=renderer")) kb = Math.max(kb, Number(m[3]));
		return Math.round(kb / 1024);
	};
	const open = async () => {
		const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true });
		const page = context.pages()[0] ?? (await context.newPage());
		page.on("console", (m) => {
			if (m.type() === "error") console.log(`page: ${m.text()}`);
		});
		await page.goto(`http://127.0.0.1:${port}/`);
		await page.waitForFunction("window.ready === true");
		return { context, page };
	};
	try {
		const first = await open();
		const coldMs = (await first.page.evaluate("window.load()")) as number;
		const cold = rendererMB();
		await first.context.close();
		const { context, page } = await open();
		const version = /Chrome\/([\d.]+)/.exec((await page.evaluate("navigator.userAgent")) as string)?.[1] ?? "?";
		const before = rendererMB();
		const loadMs = (await page.evaluate("window.load()")) as number;
		const loaded = rendererMB();
		const embed = async (list: string[], kind: TextEmbedKind) =>
			(await page.evaluate(`window.embed(${JSON.stringify(list)}, ${JSON.stringify(kind)})`)) as { out: number[][]; times: number[] };
		await embed(["warm up"], "passage");
		const cards = await embed(texts.passages, "passage");
		const asked = await embed(texts.queries, "query");
		const plain = await embed(texts.queries, "passage");
		const after = rendererMB();
		await context.close();
		const side: Side = {
			side: "chrome",
			runtime: `the worker on onnxruntime-web (asyncify wasm), Chrome ${version}`,
			model: TEXT_EMBED_NAME,
			dim: TEXT_EMBED_DIM,
			passages: cards.out,
			queries: asked.out,
			plain: plain.out,
			timing: timing(loadMs, cards.times),
			memory: { firstLoadMs: Math.round(coldMs), rendererFirstLoadMB: cold, rendererBeforeMB: before, rendererLoadedMB: loaded, rendererAfterMB: after },
		};
		writeFileSync(join(DIR, "chrome-vectors.json"), JSON.stringify(side));
		console.log(
			`[chrome] ${side.runtime}: first load ${Math.round(coldMs)} ms (local server, SHA-256, into Cache Storage; renderer ${cold} MB after it); from the cache ${side.timing.loadMs} ms, ${side.timing.perTextMs.median} ms a card (median); renderer ${before} MB before, ${loaded} MB loaded, ${after} MB after the cards`,
		);
	} finally {
		server.close();
		rmSync(profile, { recursive: true, force: true });
	}
}

const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

/** The nearest 16-bit number (ties to even), as the store keeps a vector. */
function half(x: number): number {
	if (x === 0 || !Number.isFinite(x)) return x;
	const a = Math.abs(x);
	let e = Math.max(-14, Math.floor(Math.log2(a)));
	if (e > -14 && 2 ** e > a) e -= 1;
	const step = 2 ** (e - 10);
	const q = a / step;
	const low = Math.floor(q);
	const r = q - low === 0.5 ? (low % 2 === 0 ? low : low + 1) : Math.round(q);
	return Math.sign(x) * r * step;
}

function stats(values: number[], digits = 6): string {
	const s = [...values].sort((a, b) => a - b);
	const at = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
	return `n ${s.length}  lowest ${s[0].toFixed(digits)}  5% ${at(0.05).toFixed(digits)}  median ${at(0.5).toFixed(digits)}`;
}

/** Cosines, the largest difference in any number, and how many numbers still differ once the store rounds them to 16 bits. */
function compare(name: string, a: Side, b: Side): void {
	for (const key of ["passages", "queries", "plain"] as const) {
		const cos = a[key].map((v, i) => dot(v, b[key][i]));
		let worst = 0;
		let same = 0;
		let numbers = 0;
		let halfApart = 0;
		for (const [i, v] of a[key].entries()) {
			const w = b[key][i];
			if (v.every((x, d) => x === w[d])) same++;
			for (let d = 0; d < v.length; d++) {
				worst = Math.max(worst, Math.abs(v[d] - w[d]));
				numbers++;
				if (half(v[d]) !== half(w[d])) halfApart++;
			}
		}
		console.log(
			`${name} ${key.padEnd(8)} cosine ${stats(cos)}; largest difference ${worst.toExponential(1)}; same vectors ${same}/${cos.length}; in 16 bits ${halfApart} of ${numbers} numbers differ`,
		);
	}
}

function score(texts: Texts): void {
	const tabSide = readJson<Side>("tab-vectors.json");
	const boxSide = readJson<Side>("box-vectors.json");
	const chromeSide = readJson<Side>("chrome-vectors.json");
	console.log(`\n${texts.passages.length} card texts (${texts.cards.filter((c) => c.language !== "en").length} not in English), ${texts.queries.length} searches`);
	if (tabSide && boxSide) compare("tab vs box   ", tabSide, boxSide);
	if (chromeSide && boxSide) compare("chrome vs box", chromeSide, boxSide);
	if (chromeSide && tabSide) compare("chrome vs tab", chromeSide, tabSide);
	const ref = boxSide ?? tabSide ?? chromeSide;
	if (!ref) return;
	console.log(`\nTop three cards for each search (${ref.side}'s vectors), with bge's query instruction and without:`);
	const hits = { query: [0, 0], plain: [0, 0] };
	for (const [qi, query] of texts.queries.entries()) {
		const right = new RegExp(texts.right[qi], "i");
		console.log(`\n"${query}"`);
		for (const key of ["queries", "plain"] as const) {
			const ranked = ref.passages.map((v, i) => ({ i, s: dot(v, ref[key][qi]) })).sort((x, y) => y.s - x.s).slice(0, 3);
			const tally = hits[key === "queries" ? "query" : "plain"];
			if (right.test(texts.passages[ranked[0].i])) tally[0]++;
			if (ranked.some((r) => right.test(texts.passages[r.i]))) tally[1]++;
			console.log(`  ${key === "queries" ? "with   " : "without"}`);
			for (const r of ranked) {
				const card = texts.cards[r.i];
				const line = texts.passages[r.i].split("\n")[0].slice(0, 96);
				console.log(`    ${right.test(texts.passages[r.i]) ? "right" : "     "} ${r.s.toFixed(3)} ${card.video}/${card.kind}: ${line}`);
			}
		}
	}
	console.log(`\nRight card first: ${hits.query[0]}/10 with the instruction, ${hits.plain[0]}/10 without; in the top three: ${hits.query[1]}/10 and ${hits.plain[1]}/10.`);
}

async function main(): Promise<void> {
	const mode = process.argv[2] ?? "all";
	await ensureFiles();
	const texts = mode === "score" ? (readJson<Texts>("texts.json") ?? (await writeTexts())) : await writeTexts();
	if (mode === "all" || mode === "tab") await tab(texts);
	if (mode === "all" || mode === "box") box();
	if (mode === "chrome") await chrome(texts);
	score(texts);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
