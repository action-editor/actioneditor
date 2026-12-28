/**
 * machine-llm.mjs: the writing model and the picture model on a person's own machine with no
 * graphics card, run by llama.cpp's own server instead of inside the machine's browser page.
 *
 * A page runs a model on one thread of narrow WebAssembly instructions. On a free Hugging Face
 * Space (2026-12-25) that took about seven minutes to read one picture, and clip ideas were stopped
 * as stuck. The same model file on the same two processors, run by llama-server, reads a picture in
 * about a minute.
 *
 * Nothing starts until a page asks. The first ask downloads the program (the build the desktop app
 * ships, scripts/desktop/fetch-binaries.mjs) and the model's file. Each is checked against its
 * checksum before it is used, and stays on the machine's disk until the machine is started again. A
 * server nobody has asked anything for IDLE_STOP_MS is stopped, and its memory is free again. When
 * any of this fails, the page loads the model itself, as before
 * (lib/llm/backends/machine-llama-backend.ts).
 *
 * Pages reach it through one exposed function, `__machineLlm` (context-pool.mjs). The server listens
 * on the loopback address with a key made here, so nothing outside the machine can ask it, and it is
 * started without the machine's own environment, which holds the machine's token.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { availableParallelism, setPriority } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { optPath } from "./opt-path.mjs";
import { cpuEditorEnabled } from "./own-cloud.mjs";

/** llama.cpp's own processor build (MIT). Keep in step with "linux-x64" in scripts/desktop/fetch-binaries.mjs. */
export const LLAMA_PROGRAM = {
	tag: "b12359",
	url: "https://github.com/ggml-org/llama.cpp/releases/download/b12359/llama-b12359-bin-ubuntu-x64.tar.gz",
	sha256: "0bc1f091e8916102b6d8f2cf944233a620e90a0f856c72d0ce41150c65c2e72e",
};

const HF = "https://huggingface.co";

/**
 * The models a machine runs this way, by catalog id (lib/llm/backends/model-catalog.ts): the same
 * files a browser downloads, at a fixed revision. Any other model stays in the page.
 */
export const MACHINE_MODELS = {
	"qwen3.5-4b": {
		label: "writing model",
		model: {
			url: `${HF}/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf`,
			bytes: 2_740_937_888,
			sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
		},
	},
	"qwen3-vl-2b": {
		label: "picture model",
		model: {
			url: `${HF}/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/52d6c8ffea26cc873ac5ad116f8631268d7eb503/Qwen3VL-2B-Instruct-Q4_K_M.gguf`,
			bytes: 1_107_409_952,
			sha256: "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae",
		},
		mmproj: {
			url: `${HF}/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/52d6c8ffea26cc873ac5ad116f8631268d7eb503/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf`,
			bytes: 445_053_216,
			sha256: "f9a68fabba69c3b81e153367b2c7521030b0fa8bb0de400c9599c8e6725f9c82",
		},
	},
};

/** A server nobody has asked anything for this long is stopped. */
export const IDLE_STOP_MS = 5 * 60_000;
/** How long a model on this machine's disk may take to load. */
const START_TIMEOUT_MS = 3 * 60_000;
/** An answer with no sign of work for this long is given up, and its server stopped: a fresh one is asked once more. */
const SILENT_MS = 10 * 60_000;
/** More threads than this no longer help one answer. */
const MAX_THREADS = 8;

/** Whether this machine runs its models here: a person's own machine with no graphics card. */
export function machineLlmHere({ env = process.env, platform = process.platform, arch = process.arch } = {}) {
	return cpuEditorEnabled(env) && platform === "linux" && arch === "x64";
}

/**
 * The processors this machine may use. A free Space sees 16 and is allowed two: with a thread for
 * each it sees, a model spends its time waiting for threads that are not running.
 */
export function processorShare({ read = (path) => readFileSync(path, "utf8"), cores = availableParallelism() } = {}) {
	const share = (quota, period) => {
		const q = Number(quota);
		const p = Number(period);
		return q > 0 && p > 0 ? Math.max(1, Math.min(cores, Math.round(q / p))) : null;
	};
	try {
		const [quota, period] = read("/sys/fs/cgroup/cpu.max").trim().split(/\s+/);
		return share(quota, period) ?? cores;
	} catch {
		// An older kernel's layout, below.
	}
	try {
		return share(read("/sys/fs/cgroup/cpu/cpu.cfs_quota_us"), read("/sys/fs/cgroup/cpu/cpu.cfs_period_us")) ?? cores;
	} catch {
		return cores;
	}
}

// ─── The files ───────────────────────────────────────────────────────────────

const root = () => optPath("/opt/models/llama-cpu");

/** Download to `dest`, which exists only once every byte is there and the checksum matches. */
async function download({ url, sha256 }, dest, onBytes = () => {}) {
	mkdirSync(root(), { recursive: true });
	const part = `${dest}.part`;
	const hash = createHash("sha256");
	let done = 0;
	try {
		const res = await fetch(url, { redirect: "follow" });
		if (!res.ok || !res.body) throw new Error(`the download answered ${res.status}`);
		await pipeline(
			Readable.fromWeb(res.body),
			new Transform({
				transform(chunk, _encoding, next) {
					hash.update(chunk);
					done += chunk.length;
					onBytes(done);
					next(null, chunk);
				},
			}),
			createWriteStream(part),
		);
		if (hash.digest("hex") !== sha256) throw new Error("the downloaded file does not match its checksum");
		renameSync(part, dest);
	} catch (err) {
		rmSync(part, { force: true });
		throw err;
	}
}

/** One download at a time for each file: two pages may ask for the same model at once. */
const underWay = new Map();
function once(key, run) {
	const now = underWay.get(key);
	if (now) return now;
	const task = run().finally(() => underWay.delete(key));
	underWay.set(key, task);
	return task;
}

const fileName = (url) => url.slice(url.lastIndexOf("/") + 1);

async function modelFile(spec, onBytes) {
	const dest = join(root(), fileName(spec.url));
	if (!existsSync(dest)) await once(dest, () => download(spec, dest, onBytes));
	return dest;
}

/** The folder with llama-server and its libraries. */
async function programFolder() {
	const dir = join(root(), LLAMA_PROGRAM.tag);
	if (existsSync(join(dir, "llama-server"))) return dir;
	await once(dir, async () => {
		const archive = join(root(), fileName(LLAMA_PROGRAM.url));
		await download(LLAMA_PROGRAM, archive);
		const unpacked = `${dir}.unpacking`;
		rmSync(unpacked, { recursive: true, force: true });
		mkdirSync(unpacked, { recursive: true });
		const tar = spawnSync("tar", ["-xzf", archive, "-C", unpacked, "--strip-components=1"], { stdio: "ignore" });
		rmSync(archive, { force: true });
		if (tar.status !== 0 || !readdirSync(unpacked).includes("llama-server")) {
			rmSync(unpacked, { recursive: true, force: true });
			throw new Error("the model program could not be unpacked");
		}
		rmSync(dir, { recursive: true, force: true });
		renameSync(unpacked, dir);
	});
	return dir;
}

// ─── The servers, one for each model ─────────────────────────────────────────

/** @type {Map<string, any>} catalog id → the server that is up or coming up */
const servers = new Map();
/** @type {Map<string, { message: string, pct: number }>} catalog id → how far its load is */
const loads = new Map();
let swept = false;

const running = (server) => server.child !== null && server.child.exitCode === null && server.child.signalCode === null;

function stop(server) {
	clearTimeout(server.idle);
	if (servers.get(server.id) === server) servers.delete(server.id);
	if (server.child) server.child.kill("SIGKILL");
}

function stopWhenIdle(server) {
	clearTimeout(server.idle);
	if (servers.get(server.id) !== server) return;
	server.idle = setTimeout(() => {
		if (server.asks > 0) return;
		console.log(`[machine-llm] ${server.id} not used for ${Math.round(IDLE_STOP_MS / 60_000)} minutes; stopping it`);
		stop(server);
	}, IDLE_STOP_MS);
	server.idle.unref?.();
}

/** The controller ends itself to take new code, and starts again: its servers must not outlive it. */
process.once("exit", () => {
	for (const server of servers.values()) server.child?.kill("SIGKILL");
});

/** Servers a controller that was killed left behind hold gigabytes, and nobody can ask them. */
function sweepLeftovers() {
	if (swept) return;
	swept = true;
	try {
		spawnSync("pkill", ["-KILL", "-f", join(root(), LLAMA_PROGRAM.tag, "llama-server")], { stdio: "ignore" });
	} catch {
		// No pkill on this image.
	}
}

function freePort() {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});
}

/**
 * The server's command line.
 * @param {{ model: string, mmproj?: string, port: number, key: string, threads: number, contextTokens: number }} _
 */
export function serverArgs({ model, mmproj, port, key, threads, contextTokens }) {
	return [
		"--model", model,
		...(mmproj ? ["--mmproj", mmproj, "--no-mmproj-offload"] : []),
		"--host", "127.0.0.1",
		"--port", String(port),
		"--api-key", key,
		"--threads", String(threads),
		"--threads-batch", String(threads),
		"--ctx-size", String(contextTokens),
		// A long prompt is read in pieces of this many tokens, and each piece is a sign of work.
		"--batch-size", "512",
		"--ubatch-size", "512",
		"--parallel", "1",
		// Finished prompts kept for the next one that starts the same way. The default is 8 GB.
		"--cache-ram", "1024",
		"--jinja",
		"--no-webui",
		"--offline",
	];
}

/** The context a page asks for, inside what these machines have room for. */
const contextOf = (n) => Math.max(2048, Math.min(16_384, Math.round(Number(n) || 4096)));

async function bringUp(server, spec, contextTokens) {
	const say = (message, pct) => loads.set(server.id, { message, pct });
	sweepLeftovers();
	say(`Loading the ${spec.label}…`, 0.02);
	const dir = await programFolder();
	const files = [spec.model, ...(spec.mmproj ? [spec.mmproj] : [])];
	const total = files.reduce((n, f) => n + f.bytes, 0);
	const gb = (n) => (n / 1e9).toFixed(1);
	const paths = [];
	let before = 0;
	for (const file of files) {
		const start = before;
		paths.push(
			await modelFile(file, (bytes) => {
				const at = start + bytes;
				say(`Downloading the ${spec.label} to this machine: ${gb(at)} of ${gb(total)} GB`, 0.05 + (at / total) * 0.75);
			}),
		);
		before += file.bytes;
	}
	say(`Loading the ${spec.label}…`, 0.85);
	const threads = Math.min(MAX_THREADS, processorShare());
	const port = await freePort();
	const key = randomBytes(24).toString("hex");
	const child = spawn(join(dir, "llama-server"), serverArgs({ model: paths[0], mmproj: paths[1], port, key, threads, contextTokens }), {
		cwd: dir,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root(), LD_LIBRARY_PATH: dir },
		stdio: ["ignore", "ignore", "pipe"],
	});
	Object.assign(server, { child, port, key, threads });
	let last = "";
	child.stderr.on("data", (chunk) => {
		last = (last + chunk).slice(-2000);
	});
	child.once("error", (err) => {
		last += err.message;
	});
	child.once("exit", (code, signal) => {
		server.ended = `the model program stopped (${signal ?? `code ${code}`})`;
		if (servers.get(server.id) !== server) return;
		servers.delete(server.id);
		console.warn(`[machine-llm] ${server.id}: ${server.ended}: ${last.trim().split("\n").slice(-3).join(" | ")}`);
	});
	// A page, a render and the heartbeat go first; the model takes what they leave.
	try {
		setPriority(child.pid, 10);
	} catch {
		// Not allowed here: it runs like any other program.
	}
	const deadline = Date.now() + START_TIMEOUT_MS;
	for (;;) {
		if (!running(server)) throw new Error(server.ended ?? "the model program did not start");
		const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) }).then(
			(r) => r.ok,
			() => false,
		);
		if (ok) break;
		if (Date.now() > deadline) throw new Error(`the ${spec.label} did not load in ${Math.round(START_TIMEOUT_MS / 60_000)} minutes`);
		await new Promise((r) => setTimeout(r, 400));
	}
	console.log(`[machine-llm] ${server.id} is up on ${threads} thread(s), context ${contextTokens}`);
}

/** The server for a model, started when it is not up. Rejects when this machine cannot run it. */
export function startMachineModel(id, contextTokens) {
	const up = servers.get(id);
	if (up) return up.ready;
	const spec = Object.hasOwn(MACHINE_MODELS, id) ? MACHINE_MODELS[id] : null;
	if (!spec) return Promise.reject(new Error(`this machine has no program for ${id}`));
	const server = { id, child: null, port: 0, key: "", threads: 0, asks: 0, turn: Promise.resolve(), idle: null, ended: null, silent: false, ready: null };
	server.ready = bringUp(server, spec, contextOf(contextTokens))
		.then(() => {
			stopWhenIdle(server);
			return server;
		})
		.catch((err) => {
			stop(server);
			throw err;
		})
		.finally(() => loads.delete(id));
	servers.set(id, server);
	return server.ready;
}

/** Stop every server now (tests, and nothing else). */
export function stopMachineModels() {
	for (const server of [...servers.values()]) stop(server);
}

// ─── The answers ─────────────────────────────────────────────────────────────

/** @type {Map<string, { read: number, readTotal: number, wrote: number, stopped: boolean, request: any }>} */
const answers = new Map();

/** Reads a server-sent stream: whole events, however the bytes were cut. */
export function eventReader(onEvent) {
	let rest = "";
	return (chunk) => {
		rest += chunk;
		const lines = rest.split("\n");
		rest = lines.pop() ?? "";
		for (const line of lines) {
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (!data || data === "[DONE]") continue;
			try {
				onEvent(JSON.parse(data));
			} catch {
				// Not an event this reads.
			}
		}
	};
}

/**
 * What the server is sent for a page's ask.
 * @param {Record<string, any>} ask
 * @returns {Record<string, any>}
 */
export function answerBody(ask) {
	const pictures = (Array.isArray(ask.images) ? ask.images : []).filter((b64) => typeof b64 === "string" && b64);
	const prompt = String(ask.prompt ?? "");
	const body = {
		messages: [
			...(ask.systemPrompt ? [{ role: "system", content: String(ask.systemPrompt) }] : []),
			{
				role: "user",
				// The pictures go in front of the words, in the order the prompt names them.
				content: pictures.length
					? [...pictures.map((b64) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } })), { type: "text", text: prompt }]
					: prompt,
			},
		],
		max_tokens: Number(ask.maxTokens) > 0 ? Math.round(Number(ask.maxTokens)) : 2048,
		temperature: Number.isFinite(Number(ask.temperature)) ? Number(ask.temperature) : 0.3,
		chat_template_kwargs: { enable_thinking: ask.thinking === true },
		stream: true,
		return_progress: true,
	};
	if (ask.schema && typeof ask.schema === "object" && !Array.isArray(ask.schema)) {
		body.response_format = { type: "json_schema", json_schema: { name: "out", schema: ask.schema } };
	}
	return body;
}

function askServer(server, body, at) {
	const payload = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		let text = "";
		let refused = null;
		let finished = false;
		let timings = null;
		let heardAt = Date.now();
		const silent = setInterval(() => {
			if (Date.now() - heardAt < SILENT_MS) return;
			server.silent = true;
			stop(server);
			req.destroy(new Error("the model gave no sign of work for ten minutes"));
		}, 15_000);
		const fail = (err) => {
			clearInterval(silent);
			// A server that died is known a moment after its connection breaks: say that, not "aborted".
			setTimeout(() => reject(server.ended && !server.silent ? new Error(server.ended) : err), 250);
		};
		const req = http.request(
			{
				hostname: "127.0.0.1",
				port: server.port,
				path: "/v1/chat/completions",
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": Buffer.byteLength(payload),
					authorization: `Bearer ${server.key}`,
				},
			},
			(res) => {
				res.setEncoding("utf8");
				let raw = "";
				const read = eventReader((event) => {
					if (event.error) refused = String(event.error.message ?? "the model refused the prompt");
					if (event.prompt_progress) {
						at.read = Number(event.prompt_progress.processed) || 0;
						at.readTotal = Number(event.prompt_progress.total) || 0;
					}
					const choice = event.choices?.[0];
					if (typeof choice?.delta?.content === "string" && choice.delta.content) {
						text += choice.delta.content;
						at.wrote++;
					}
					if (choice?.finish_reason) finished = true;
					if (event.timings) timings = event.timings;
				});
				res.on("data", (chunk) => {
					heardAt = Date.now();
					if (res.statusCode === 200) read(chunk);
					else raw = (raw + chunk).slice(0, 4000);
				});
				res.on("error", fail);
				res.on("end", () => {
					if (res.statusCode !== 200) {
						let said = "";
						try {
							said = String(JSON.parse(raw).error?.message ?? "");
						} catch {
							// Not JSON: the status says it.
						}
						fail(new Error(said || `the model program answered ${res.statusCode}`));
					} else if (refused) fail(new Error(refused));
					else if (!finished) fail(new Error("the answer was cut short"));
					else {
						clearInterval(silent);
						if (timings) {
							const perSecond = (n) => (Number.isFinite(n) ? n.toFixed(1) : "?");
							console.log(
								`[machine-llm] ${server.id} read ${timings.prompt_n} tokens (${perSecond(timings.prompt_per_second)}/s, ${timings.cache_n ?? 0} kept), wrote ${timings.predicted_n} (${perSecond(timings.predicted_per_second)}/s)`,
							);
						}
						resolve(text);
					}
				});
			},
		);
		at.request = req;
		req.on("error", fail);
		req.end(payload);
	});
}

function stopAnswer(at) {
	at.stopped = true;
	at.request?.destroy(new Error("Stopped"));
}

/** What a page does when nobody in it waits for an answer any more: closed, crashed or loaded anew. */
const PAGE_GONE = ["close", "crash", "domcontentloaded"];

async function answer(ask, page) {
	const id = String(ask.id ?? "");
	const at = { read: 0, readTotal: 0, wrote: 0, stopped: false, request: null };
	answers.set(id, at);
	// A new build reloads the page under its job, and the job runs again: the first answer would
	// keep the model busy for minutes with the second one waiting behind it.
	const gone = () => stopAnswer(at);
	for (const event of PAGE_GONE) page?.on(event, gone);
	try {
		for (let silences = 0; ; ) {
			// A server that was stopped for want of work, or for its silence, is started again here.
			const server = await startMachineModel(ask.model, ask.contextTokens);
			server.asks++;
			clearTimeout(server.idle);
			// One prompt at a time: one that waits its turn here is not taken for a model gone silent.
			const before = server.turn;
			let done = () => {};
			server.turn = new Promise((resolve) => {
				done = resolve;
			});
			try {
				await before;
				if (at.stopped) throw new Error("Stopped");
				if (server.silent) continue;
				if (server.ended) throw new Error(server.ended);
				return { ok: true, text: await askServer(server, answerBody(ask), at) };
			} catch (err) {
				if (at.stopped || !server.silent) throw err;
				if (++silences === 2) throw new Error(`${err.message}, and again after it was started anew`);
				console.warn(`[machine-llm] ${server.id}: ${err.message}; starting it again`);
			} finally {
				done();
				server.asks--;
				if (server.asks === 0) stopWhenIdle(server);
			}
		}
	} catch (err) {
		return at.stopped ? { ok: false, stopped: true, error: "Stopped" } : { ok: false, error: String(err?.message ?? err) };
	} finally {
		for (const event of PAGE_GONE) page?.off(event, gone);
		answers.delete(id);
	}
}

/**
 * What a page may ask (the page's half: lib/llm/backends/machine-llama-backend.ts). Nothing here
 * throws: a page reads why from `error`. `page` is the one that asks: an answer ends with it.
 *
 * - start: bring the model up. `{ ok: true }` when it answers prompts.
 * - loading: how far that is, while it is under way.
 * - answer: one prompt, with an `id` the next two name.
 * - work: how much of it is read and written so far.
 * - cancel: stop it.
 */
export async function askMachineLlm(ask, page) {
	switch (ask?.op) {
		case "start":
			try {
				await startMachineModel(ask.model, ask.contextTokens);
				return { ok: true };
			} catch (err) {
				return { ok: false, error: String(err?.message ?? err) };
			}
		case "loading":
			return loads.get(String(ask.model)) ?? null;
		case "answer":
			return answer(ask, page);
		case "work": {
			const at = answers.get(String(ask.id));
			return at ? { read: at.read, readTotal: at.readTotal, wrote: at.wrote } : null;
		}
		case "cancel": {
			const at = answers.get(String(ask.id));
			if (!at) return { ok: false };
			stopAnswer(at);
			return { ok: true };
		}
		default:
			return { ok: false, error: "nothing this machine's model program does" };
	}
}
