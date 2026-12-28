#!/usr/bin/env node
/**
 * Compares local language models on the app's own prompts, in a real Chrome tab.
 *
 *   node scripts/model-compare/server.mjs [--port 4799] [--results name.jsonl] [--url https://…/model.gguf]
 *
 * Bundles the page (scripts/model-compare/page) with the app's Director, clip
 * and social code, serves it on this computer only, and keeps the plan and the
 * results in .tmp/model-compare (not in git). Open the address it prints in
 * Chrome. README.md says how to choose what runs; report.ts reads the results.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { build } from "esbuild";
import { browserBundleAlias } from "../browser-bundle-alias.mjs";
import { CONTEXT_TOKENS, MODELS } from "./models.mjs";

const HERE = import.meta.dirname;
const ROOT = path.resolve(HERE, "../..");
const OUT = path.join(ROOT, ".tmp/model-compare");
const BUNDLE = path.join(OUT, "page");
const PLAN = path.join(OUT, "plan.json");

const flag = (name) => {
	const at = process.argv.indexOf(`--${name}`);
	return at > 0 ? process.argv[at + 1] : undefined;
};
const RESULTS = path.join(OUT, path.basename(flag("results") ?? "results.jsonl"));
const PORT = Number(flag("port") ?? 4799);

/** The modules the test puts its own in place of: the tool runner, who answers, and this computer's files. */
const SWAPS = new Map([
	["lib/ai-director/run-mcp-tool.ts", "page/editor-sim.ts"],
	["lib/ai-director/director-complete.ts", "page/completer.ts"],
	["packages/actioneditor-editor/services/local-sources.ts", "page/no-local-files.ts"],
].map(([real, own]) => [path.join(ROOT, real), path.join(HERE, own)]));

const swapped = new Set();
const swaps = {
	name: "model-compare-swaps",
	setup(b) {
		b.onResolve({ filter: /(run-mcp-tool|director-complete|local-sources)$/ }, async (args) => {
			if (args.pluginData === "asked") return undefined;
			const found = await b.resolve(args.path, { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: "asked" });
			const own = SWAPS.get(found.path);
			// The stand-in itself still reaches the module it stands in for.
			if (!own || args.importer === own) return found;
			swapped.add(own);
			return { path: own };
		});
	},
};

/** A "use server" module is network stubs in the browser, as in scripts/check-client-bundle.mjs. */
const serverStubs = {
	name: "use-server-stubs",
	setup(b) {
		b.onLoad({ filter: /\.(t|j)sx?$/ }, (args) => {
			if (args.path.includes(`${path.sep}node_modules${path.sep}`)) return undefined;
			const source = fs.readFileSync(args.path, "utf8");
			if (!/^\s*(\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use server["']/.test(source.slice(0, 2000))) return undefined;
			const names = [...source.matchAll(/export\s+(?:async\s+)?(?:function\*?|const|let)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
			return { contents: names.map((n) => `export const ${n} = () => {};`).join("\n") || "export {};", loader: "js" };
		});
	},
};

async function bundle() {
	fs.rmSync(BUNDLE, { recursive: true, force: true });
	// The engine's scripts as they are now, beside the page: a change to them reaches a run when its page is built again.
	fs.mkdirSync(path.join(BUNDLE, "wllama"), { recursive: true });
	for (const name of ["wllama.esm.js", "llm-worker.js"]) fs.copyFileSync(path.join(ROOT, "public/wllama", name), path.join(BUNDLE, "wllama", name));
	await build({
		entryPoints: [path.join(HERE, "page/entry.ts"), path.join(HERE, "page/prefetch.ts")],
		outdir: BUNDLE,
		bundle: true,
		splitting: true,
		format: "esm",
		platform: "browser",
		target: "chrome137",
		jsx: "automatic",
		alias: browserBundleAlias(ROOT),
		define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
		loader: Object.fromEntries([".css", ".svg", ".png", ".jpg", ".gif", ".webp", ".woff", ".woff2", ".wasm"].map((ext) => [ext, "empty"])),
		absWorkingDir: ROOT,
		logLevel: "error",
		plugins: [swaps, serverStubs],
	});
	const missed = [...SWAPS.values()].filter((own) => !swapped.has(own));
	if (missed.length) throw new Error(`never put in place: ${missed.map((p) => path.relative(ROOT, p)).join(", ")}`);
}

/** A script of public/wllama, as it was when the page was built, with some of its text changed in the copy this server hands out. */
function changed(name, edits) {
	let source = fs.readFileSync(path.join(BUNDLE, "wllama", name), "utf8");
	for (const [from, to] of edits) {
		if (source.split(from).length !== 2) throw new Error(`public/wllama/${name} no longer has exactly one "${from}": update scripts/model-compare/server.mjs`);
		source = source.replace(from, () => to);
	}
	return source;
}

/**
 * public/wllama/llm-worker.js, with the token counts, the time and the engine's
 * memory added to each answer, how often it loaded the model again for it, what
 * the engine says of its caches kept, its last lines when it breaks (an abort
 * reaches the page without its reason), and the plan's own load settings
 * (`load`) put over the app's.
 */
function workerSource(load = {}) {
	const edits = [];
	const edit = (from, to) => edits.push([from, to]);
	edit(
		"{ suppressNativeLog: true },",
		`{
			suppressNativeLog: false,
			logger: {
				debug() {},
				log: keepLine,
				warn: keepLine,
				error: (...args) => { keepLine(...args); console.error(...args); },
			},
		},`,
	);
	edit(
		"let instance = null;",
		`let instance = null;
const memoryLines = [];
const lastLines = [];
function keepLine(...args) {
	const line = args.map(String).join(" ").trim();
	lastLines.push(line.replace(/\\s+/g, " ").slice(0, 300));
	if (lastLines.length > 25) lastLines.shift();
	if (/cache state|cache size|size limit|checkpoint|failed to allocate|bad_alloc|prompt cache|- prompt /i.test(line)) memoryLines.push(line.replace(/\\s+/g, " ").slice(0, 200));
	if (memoryLines.length > 60) memoryLines.shift();
}
const memory = () => ({ heapMb: Math.round((instance?.proxy?.heapBytes ?? 0) / 1048576), lines: memoryLines.splice(0) });
/** The times the model was loaded again for the question at hand. */
let reloads = [];`,
	);
	edit("await load(initData);", "const reloadAt = performance.now();\n\t\t\tawait load(initData);\n\t\t\treloads.push({ was: \"nearly full\", ms: Math.round(performance.now() - reloadAt) });");
	edit("stack: err?.stack || null,", "stack: err?.stack || null,\n\t\t\t\t\tmeta: { reloads, memory: { ...memory(), lines: lastLines.slice() } },");
	edit("if (config?.n_threads != null) loadOpts.n_threads = config.n_threads;", `if (config?.n_threads != null) loadOpts.n_threads = config.n_threads;\n\tObject.assign(loadOpts, ${JSON.stringify(load)});`);
	edit("const response = await answer(request);", "reloads = [];\n\tconst askedAt = performance.now();\n\tconst response = await answer(request);");
	edit(
		'self.postMessage({ type: "result", content, timings: response.timings ?? null, requestId: data.requestId });',
		'self.postMessage({ type: "result", content, timings: response.timings ?? null, requestId: data.requestId, meta: { ms: performance.now() - askedAt - reloads.reduce((n, r) => n + r.ms, 0), reloads, usage: response.usage ?? null, timings: response.timings ?? null, finish: response.choices?.[0]?.finish_reason ?? null, memory: memory() } });',
	);
	return changed("llm-worker.js", edits);
}

const DEFAULT_PLAN = { models: [], suites: ["speed", "director", "intent", "storyboard", "clips", "social", "hindi"], repeats: 1, only: [], rounds: true, firstRoundOnly: [], load: {}, loads: {}, engine: "", leastCharge: 30, keepPrompts: false, paused: false };

function readPlan() {
	const saved = fs.existsSync(PLAN) ? JSON.parse(fs.readFileSync(PLAN, "utf8")) : {};
	const plan = { ...DEFAULT_PLAN, ...saved };
	const row = (want) => {
		if (typeof want === "object") return want;
		const known = MODELS.find((m) => m.id === want);
		if (!known) throw new Error(`no model "${want}" in models.mjs`);
		return known;
	};
	const done = fs.existsSync(RESULTS)
		? fs.readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.kind === "run").map((row) => row.key)
		: [];
	const why = waitingFor(plan.leastCharge);
	return { ...plan, models: plan.models.map(row), contextTokens: CONTEXT_TOKENS, done, paused: plan.paused || why !== "", pausedWhy: why };
}

/** The run waits below this much free disk: the system swaps memory out to it while a large model is loaded. */
const LEAST_DISK_GB = 5;
let waiting = { at: 0, why: "" };
/** The model the page loads next. It says so first, so that the worker it then asks for has that model's settings. */
let loading = "";

/** What the browser cannot tell the page: Chrome reports the same quota however full the disk is. */
function freeDiskGb() {
	const { bavail, bsize } = fs.statfsSync(OUT);
	return (bavail * bsize) / 1e9;
}

/** macOS counts 1 as fine, 2 as tight and 4 as critical, when it starts to close programs. A model is several GB of it. */
function memoryCritical() {
	try {
		return Number(execFileSync("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { encoding: "utf8", timeout: 3000 })) >= 4;
	} catch {
		return false;
	}
}

/**
 * Why the run waits, or "" when nothing stands in its way. Below `leastCharge`
 * percent, and not plugged in, it does: a full comparison empties a laptop.
 */
function waitingFor(leastCharge) {
	if (Date.now() - waiting.at < 20_000) return waiting.why;
	let why = "";
	if (freeDiskGb() < LEAST_DISK_GB) why = `Waiting for disk space: ${freeDiskGb().toFixed(1)} GB is free. The run goes on by itself above ${LEAST_DISK_GB} GB.`;
	else if (process.platform === "darwin" && memoryCritical()) why = "Waiting for memory: this Mac is critically short of it. The run goes on by itself when there is more.";
	else if (process.platform === "darwin") {
		try {
			const text = execFileSync("pmset", ["-g", "batt"], { encoding: "utf8", timeout: 3000 });
			const charge = Number(text.match(/(\d+)%/)?.[1] ?? 100);
			if (/Battery Power/.test(text) && charge < leastCharge) why = `Waiting for power: this Mac is on battery at ${charge}%. Plug it in and the run goes on by itself.`;
		} catch {
			// No reading is no reason to stop.
		}
	}
	if (Boolean(why) !== Boolean(waiting.why)) console.log(`${new Date().toTimeString().slice(0, 8)} ${why || "Going on."}`);
	waiting = { at: Date.now(), why };
	return why;
}

/** Longer than any test takes: past it the page is gone and the computer may sleep. */
const QUIET_MS = 20 * 60_000;
let awake = null;
let quiet;

/** Keep a Mac from sleeping while there is work, and let it sleep while the run waits or is over. */
function keepAwake(on) {
	if (process.platform !== "darwin") return;
	clearTimeout(quiet);
	if (on) quiet = setTimeout(() => keepAwake(false), QUIET_MS);
	if (on === Boolean(awake)) return;
	if (on) awake = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
	else {
		awake.kill();
		awake = null;
	}
}

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm" };

/** A file under `base`, or null when the address reaches outside it. */
function under(base, rest) {
	const file = path.resolve(base, `.${path.posix.normalize(`/${rest}`)}`);
	return file.startsWith(`${base}${path.sep}`) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

function respond(res, status, body, type = "text/plain; charset=utf-8") {
	res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
	res.end(body);
}

function serve(req, res) {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
	const name = decodeURIComponent(url.pathname);
	if (req.method === "POST" && name === "/result") {
		// Only this page writes here: another site's page would send its own origin.
		if (req.headers.origin !== `http://127.0.0.1:${PORT}`) return respond(res, 403, "not from this page");
		const parts = [];
		let size = 0;
		req.on("data", (part) => {
			size += part.length;
			if (size > 20_000_000) req.destroy();
			else parts.push(part);
		});
		req.on("end", () => {
			const row = JSON.parse(Buffer.concat(parts).toString("utf8"));
			fs.appendFileSync(RESULTS, `${JSON.stringify(row)}\n`);
			const words = row.kind === "run" ? `${row.ok ? "pass" : "MISS"} ${row.key} ${Math.round(row.ms / 1000)}s${row.why ? `  ${row.why}` : ""}` : JSON.stringify(row).slice(0, 300);
			console.log(`${new Date().toTimeString().slice(0, 8)} ${words}`);
			respond(res, 200, "saved");
		});
		return undefined;
	}
	if (req.method !== "GET" && req.method !== "HEAD") return respond(res, 405, "no");
	if (name === "/room") return respond(res, 200, JSON.stringify({ freeGb: freeDiskGb() }), TYPES[".json"]);
	if (name === "/plan") {
		const plan = readPlan();
		// The page says how many tests are left, or that a model is on its way.
		keepAwake(!plan.paused && Number(url.searchParams.get("left") ?? 0) > 0);
		return respond(res, 200, JSON.stringify(plan), TYPES[".json"]);
	}
	if (name === "/") return respond(res, 200, fs.readFileSync(path.join(HERE, "page/index.html")), TYPES[".html"]);
	if (name === "/favicon.ico") return respond(res, 204, "");
	if (name === "/loading") {
		loading = url.searchParams.get("model") ?? "";
		return respond(res, 204, "");
	}
	if (name === "/wllama/llm-worker.js") {
		const plan = readPlan();
		return respond(res, 200, workerSource({ ...plan.load, ...plan.loads[loading] }), TYPES[".js"]);
	}
	const engine = name === "/wllama/wllama.wasm" ? readPlan().engine : "";
	const file = name.startsWith("/page/")
		? under(BUNDLE, name.slice(6))
		: name === "/wllama/wllama.esm.js"
			? under(BUNDLE, name)
		: engine
			? under(ROOT, engine)
		: name.startsWith("/wllama/") || name.startsWith("/generated/")
			? under(path.join(ROOT, "public"), name)
			: null;
	if (!file) {
		console.log(`${new Date().toTimeString().slice(0, 8)} not served: ${name}`);
		return respond(res, 404, "not found");
	}
	res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream", "cache-control": "no-store", "content-length": fs.statSync(file).size });
	fs.createReadStream(file).pipe(res);
	return undefined;
}

fs.mkdirSync(OUT, { recursive: true });
const link = flag("url");
if (link) {
	const label = path.basename(new URL(link).pathname).replace(/\.gguf$/i, "");
	fs.writeFileSync(PLAN, `${JSON.stringify({ ...DEFAULT_PLAN, models: [{ id: label.toLowerCase(), label, maker: "your link", parameterCount: "?", sizeGb: 0, ggufUrl: link }] }, null, "\t")}\n`);
} else if (!fs.existsSync(PLAN)) fs.writeFileSync(PLAN, `${JSON.stringify(DEFAULT_PLAN, null, "\t")}\n`);
// A run that goes on after a restart keeps the page it began with: the app's prompts may have changed since.
if (!process.argv.includes("--same-page") || !fs.existsSync(path.join(BUNDLE, "entry.js"))) await bundle();
workerSource();
http.createServer((req, res) => {
	try {
		serve(req, res);
	} catch (err) {
		console.error(err);
		if (!res.headersSent) respond(res, 500, String(err?.message ?? err));
	}
}).listen(PORT, "127.0.0.1", () => console.log(`Open http://127.0.0.1:${PORT}/ in Chrome. Plan: ${path.relative(ROOT, PLAN)}. Results: ${path.relative(ROOT, RESULTS)}.`));
