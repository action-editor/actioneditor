/**
 * The writing and picture models on a person's own machine with no graphics card, run by llama.cpp's
 * server: the machine's half (workers/ai-image-video/src/machine-llm.mjs) against a stand-in program
 * that speaks the server's protocol, and the page's half (lib/llm/backends/machine-llama-backend.ts)
 * against a stand-in machine.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { BINARIES } from "../scripts/desktop/fetch-binaries.mjs";
import { vlmFamily } from "../lib/browser-ai/families/vlm";
import { MachineLlamaBackend, machineLlama } from "../lib/llm/backends/machine-llama-backend";
import { getModelById } from "../lib/llm/backends/model-catalog";
import {
	answerBody,
	askMachineLlm,
	eventReader,
	LLAMA_PROGRAM,
	MACHINE_MODELS,
	machineLlmHere,
	processorShare,
	serverArgs,
	stopMachineModels,
} from "../workers/ai-image-video/src/machine-llm.mjs";

/** A program that starts, checks its key and answers as llama-server does; the prompt says how. */
const STAND_IN = `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const at = (name) => process.argv[process.argv.indexOf(name) + 1];
const note = (line) => fs.appendFileSync(process.env.HOME + "/notes.txt", line + "\\n");
note("started " + Object.keys(process.env).filter((k) => /TOKEN|SECRET/.test(k)).length + " secrets, threads " + at("--threads"));
http.createServer((req, res) => {
	if (req.url === "/health") return res.end("{}");
	if (req.headers.authorization !== "Bearer " + at("--api-key")) { res.statusCode = 401; return res.end("{}"); }
	let raw = "";
	req.on("data", (d) => (raw += d));
	req.on("end", async () => {
		const prompt = JSON.parse(raw).messages.at(-1).content;
		const send = (o) => res.write("data: " + JSON.stringify(o) + "\\n\\n");
		note("asked " + prompt);
		if (prompt === "refuse") { res.statusCode = 400; return res.end(JSON.stringify({ error: { message: "the prompt is too long" } })); }
		res.setHeader("content-type", "text/event-stream");
		send({ choices: [{ delta: {} }], prompt_progress: { total: 900, processed: 512 } });
		if (prompt === "die") return setTimeout(() => process.exit(3), 30);
		if (prompt === "wait") return res.on("close", () => note("let go"));
		if (prompt.startsWith("silent")) {
			// Hangs the first time it is asked, or every time.
			const before = fs.readFileSync(process.env.HOME + "/notes.txt", "utf8").split("asked " + prompt).length - 2;
			if (prompt === "silent always" || before === 0) return;
		}
		await new Promise((r) => setTimeout(r, 120));
		for (const piece of ["it said ", prompt]) send({ choices: [{ delta: { content: piece } }] });
		send({ choices: [{ delta: {}, finish_reason: "stop" }], timings: { prompt_n: 900, prompt_per_second: 15, predicted_n: 2, predicted_per_second: 5 } });
		res.end("data: [DONE]\\n\\n");
	});
}).listen(Number(at("--port")), "127.0.0.1");
`;

/** A machine whose program and model file are already on its disk. */
async function onMachine<T>(run: (notes: () => string) => Promise<T>): Promise<T> {
	const opt = mkdtempSync(path.join(tmpdir(), "machine-llm-"));
	const root = path.join(opt, "models", "llama-cpu");
	mkdirSync(path.join(root, LLAMA_PROGRAM.tag), { recursive: true });
	writeFileSync(path.join(root, LLAMA_PROGRAM.tag, "llama-server"), STAND_IN);
	chmodSync(path.join(root, LLAMA_PROGRAM.tag, "llama-server"), 0o755);
	writeFileSync(path.join(root, "Qwen3.5-4B-Q4_K_M.gguf"), "");
	const before = { opt: process.env.EC_OPT_ROOT, token: process.env.WORKER_CONTROL_TOKEN };
	process.env.EC_OPT_ROOT = opt;
	process.env.WORKER_CONTROL_TOKEN = "stand-in";
	try {
		return await run(() => (existsSync(path.join(root, "notes.txt")) ? readFileSync(path.join(root, "notes.txt"), "utf8") : ""));
	} finally {
		stopMachineModels();
		for (const [name, value] of [["EC_OPT_ROOT", before.opt], ["WORKER_CONTROL_TOKEN", before.token]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(opt, { recursive: true, force: true });
	}
}

const ask = (id: string, prompt: string) => askMachineLlm({ op: "answer", id, model: "qwen3.5-4b", contextTokens: 8192, prompt }) as Promise<{ ok: boolean; text?: string; error?: string; stopped?: boolean }>;
const until = async (ready: () => boolean) => {
	for (let i = 0; i < 400 && !ready(); i++) await new Promise((r) => setTimeout(r, 10));
	assert.ok(ready(), "it never came");
};

test("only a person's own machine with no graphics card runs its models this way", () => {
	const at = (env: Record<string, string>, platform = "linux", arch = "x64") => machineLlmHere({ env, platform: platform as NodeJS.Platform, arch: arch as NodeJS.Architecture });
	assert.equal(at({ WORKER_CPU_EDITOR: "1" }), true);
	assert.equal(at({}), false);
	assert.equal(at({ WORKER_CPU_EDITOR: "1" }, "linux", "arm64"), false);
	assert.equal(at({ WORKER_CPU_EDITOR: "1" }, "darwin"), false);
	const pool = readFileSync("workers/ai-image-video/src/context-pool.mjs", "utf8");
	assert.match(pool, /if \(machineLlmHere\(\)\) await context\.exposeBinding\("__machineLlm", \(\{ page \}, ask\) => askMachineLlm\(ask, page\)\);/);
});

test("it uses the processors the machine is allowed, not the ones it sees", () => {
	const from = (files: Record<string, string>, cores = 16) =>
		processorShare({
			cores,
			read: (p: string) => {
				if (files[p] === undefined) throw new Error("no such file");
				return files[p];
			},
		});
	assert.equal(from({ "/sys/fs/cgroup/cpu.max": "200000 100000\n" }), 2);
	assert.equal(from({ "/sys/fs/cgroup/cpu.max": "50000 100000\n" }), 1);
	assert.equal(from({ "/sys/fs/cgroup/cpu.max": "max 100000\n" }, 8), 8);
	assert.equal(from({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "400000\n", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" }), 4);
	assert.equal(from({ "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1\n", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000\n" }, 6), 6);
	assert.equal(from({}, 4), 4);
});

test("the program is the desktop app's build, and the models are the files a browser downloads", () => {
	const desktop = BINARIES["linux-x64"].find((b: { name: string }) => b.name === "llama");
	assert.deepEqual({ url: LLAMA_PROGRAM.url, sha256: LLAMA_PROGRAM.sha256 }, { url: desktop?.url, sha256: desktop?.sha256 });
	const file = (url?: string) => url?.replace(/\/resolve\/[^/]+\//, "/");
	for (const [id, spec] of Object.entries(MACHINE_MODELS) as Array<[string, { model: { url: string }; mmproj?: { url: string } }]>) {
		const entry = getModelById(id);
		assert.equal(entry?.backend, "wllama", id);
		assert.equal(file(spec.model.url), file(entry?.ggufUrl), id);
		assert.equal(file(spec.mmproj?.url), file(entry?.mmprojUrl), id);
		assert.match(spec.model.url, /\/resolve\/[0-9a-f]{40}\//, "a fixed revision");
	}
	const args = serverArgs({ model: "/m.gguf", port: 9, key: "k", threads: 2, contextTokens: 8192 });
	assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1", "nobody outside the machine");
	assert.ok(!args.includes("--mmproj"));
	assert.ok(serverArgs({ model: "/m.gguf", mmproj: "/p.gguf", port: 9, key: "k", threads: 2, contextTokens: 4096 }).includes("--mmproj"));
});

test("a prompt is sent as the browser sends it, and the stream is read however it is cut", () => {
	const plain = answerBody({ prompt: "p", systemPrompt: "s", temperature: 0, schema: { type: "object" } });
	assert.deepEqual(plain.messages, [{ role: "system", content: "s" }, { role: "user", content: "p" }]);
	assert.equal(plain.temperature, 0, "a temperature of 0 is kept");
	assert.deepEqual(plain.chat_template_kwargs, { enable_thinking: false });
	assert.deepEqual(plain.response_format, { type: "json_schema", json_schema: { name: "out", schema: { type: "object" } } });
	const pictures = answerBody({ prompt: "p", images: ["AAA", ""] });
	assert.deepEqual(pictures.messages[0].content, [
		{ type: "image_url", image_url: { url: "data:image/jpeg;base64,AAA" } },
		{ type: "text", text: "p" },
	]);
	const got: unknown[] = [];
	const read = eventReader((event: unknown) => got.push(event));
	for (const cut of ['data: {"a"', ':1}\n\nda', 'ta: {"b":2}\n', "\ndata: [DONE]\n\n", ": ping\n"]) read(cut);
	assert.deepEqual(got, [{ a: 1 }, { b: 2 }]);
});

test("the machine answers, says how far it is, and gives the program none of its own secrets", async () => {
	await onMachine(async (notes) => {
		assert.deepEqual(await askMachineLlm({ op: "start", model: "qwen3.5-4b", contextTokens: 8192 }), { ok: true });
		const answer = ask("a", "hello");
		let far: unknown = null;
		await until(() => {
			void askMachineLlm({ op: "work", id: "a" }).then((at) => {
				far = at ?? far;
			});
			return (far as { read?: number } | null)?.read === 512;
		});
		assert.deepEqual(await answer, { ok: true, text: "it said hello" });
		assert.equal(await askMachineLlm({ op: "work", id: "a" }), null, "over");
		assert.match(notes(), /^started 0 secrets, threads \d/);
		assert.deepEqual(await ask("r", "refuse"), { ok: false, error: "the prompt is too long" });
		assert.equal(notes().match(/started/g)?.length, 1, "one program for them all");
	});
});

test("an answer ends with the page that asked for it, and the next page has the model", async () => {
	await onMachine(async (notes) => {
		const page = new EventEmitter();
		const from = (id: string, prompt: string) => askMachineLlm({ op: "answer", id, model: "qwen3.5-4b", contextTokens: 8192, prompt }, page as never) as Promise<Record<string, unknown>>;
		assert.deepEqual(await from("a", "hello"), { ok: true, text: "it said hello" });
		assert.equal(page.eventNames().length, 0, "nothing is left on a page once it has its answer");
		const lost = from("w", "wait");
		await until(() => notes().includes("asked wait"));
		page.emit("domcontentloaded");
		assert.deepEqual(await lost, { ok: false, stopped: true, error: "Stopped" });
		await until(() => notes().includes("let go"));
		assert.deepEqual(await from("b", "again"), { ok: true, text: "it said again" });
	});
});

test("prompts wait their turn, a cancel lets the model go, and a program that died is started again", async () => {
	await onMachine(async (notes) => {
		const first = ask("w", "wait");
		await until(() => notes().includes("asked wait"));
		const second = ask("n", "next");
		const third = ask("x", "never");
		await new Promise((r) => setTimeout(r, 80));
		assert.ok(!notes().includes("asked next"), "one at a time");
		assert.deepEqual(await askMachineLlm({ op: "cancel", id: "x" }), { ok: true });
		assert.deepEqual(await askMachineLlm({ op: "cancel", id: "w" }), { ok: true });
		assert.deepEqual(await first, { ok: false, stopped: true, error: "Stopped" });
		assert.deepEqual(await second, { ok: true, text: "it said next" });
		assert.equal((await third).stopped, true);
		assert.ok(notes().includes("let go"), "the program was told to stop");
		assert.ok(!notes().includes("asked never"), "a cancelled one is never asked");
		assert.match((await ask("d", "die")).error ?? "", /the model program stopped \(code 3\)/);
		assert.deepEqual(await ask("b", "back"), { ok: true, text: "it said back" });
		assert.equal(notes().match(/started/g)?.length, 2);
	});
});

test("a program that goes silent under a prompt is started anew and asked once more, with the prompts behind it", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
	const asked = (notes: () => string, prompt: string) => notes().split(`asked ${prompt}\n`).length - 1;
	const tenMinutes = async () => {
		// The question is on its way: the program has it before the clock runs.
		await new Promise((r) => setTimeout(r, 50));
		t.mock.timers.tick(10 * 60_000 + 15_000);
	};
	await onMachine(async (notes) => {
		const first = ask("s", "silent once");
		await until(() => asked(notes, "silent once") === 1);
		const behind = ask("n", "next");
		await tenMinutes();
		assert.deepEqual(await first, { ok: true, text: "it said silent once" });
		assert.deepEqual(await behind, { ok: true, text: "it said next" }, "it was no fault of this one");
		assert.equal(notes().match(/started/g)?.length, 2);

		const always = ask("a", "silent always");
		for (const n of [1, 2]) {
			await until(() => asked(notes, "silent always") === n);
			await tenMinutes();
		}
		assert.deepEqual(await always, { ok: false, error: "the model gave no sign of work for ten minutes, and again after it was started anew" });
		assert.deepEqual(await ask("b", "back"), { ok: true, text: "it said back" }, "the next prompt has a fresh one");
	});
});

test("a model it has no file for, and anything it does not know, are answered with why", async () => {
	assert.deepEqual(await askMachineLlm({ op: "start", model: "qwen3-0.6b" }), { ok: false, error: "this machine has no program for qwen3-0.6b" });
	assert.deepEqual(await askMachineLlm({ op: "start", model: "constructor" }), { ok: false, error: "this machine has no program for constructor" });
	assert.equal((await askMachineLlm({ op: "format" }) as { ok: boolean }).ok, false);
	assert.equal((await askMachineLlm(undefined) as { ok: boolean }).ok, false);
	assert.deepEqual(await askMachineLlm({ op: "cancel", id: "nobody" }), { ok: false });
	assert.equal(await askMachineLlm({ op: "loading", model: "qwen3.5-4b" }), null);
});

// ─── The page's half ─────────────────────────────────────────────────────────

type Ask = Record<string, unknown> & { op: string };

async function onPage<T>(machine: ((ask: Ask) => unknown) | null, run: (asks: Ask[]) => Promise<T>): Promise<T> {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	const asks: Ask[] = [];
	g.window = machine
		? {
				__machineLlm: async (what: Ask) => {
					asks.push(what);
					return machine(what);
				},
			}
		: {};
	try {
		return await run(asks);
	} finally {
		if (before === undefined) delete g.window;
		else g.window = before;
	}
}

test("a page on such a machine asks the machine; any other page has no such thing", async () => {
	assert.equal(machineLlama(), null);
	await onPage(null, async () => assert.equal(machineLlama(), null));
	await onPage(
		(what) => (what.op === "start" ? { ok: true } : { ok: true, text: "a picture of a mug" }),
		async (asks) => {
			const backend = new MachineLlamaBackend();
			await backend.initialize("qwen3-vl-2b");
			const said = await backend.complete("what is it", { systemPrompt: "look", images: [new Uint8Array([1, 2, 3]).buffer, new ArrayBuffer(0)], maxTokens: 50, temperature: 0, schema: { type: "object" } });
			assert.equal(said, "a picture of a mug");
			assert.deepEqual(asks[0], { op: "start", model: "qwen3-vl-2b", contextTokens: 4096 });
			const { id, ...sent } = asks[1];
			assert.equal(typeof id, "string");
			assert.deepEqual(sent, {
				op: "answer",
				model: "qwen3-vl-2b",
				contextTokens: 4096,
				prompt: "what is it",
				systemPrompt: "look",
				maxTokens: 50,
				temperature: 0,
				thinking: false,
				schema: { type: "object" },
				images: ["AQID"],
			});
			assert.equal(vlmFamily.share?.enabled?.("qwen3-vl-2b"), false, "every page asks the machine itself");
		},
	);
});

test("a stop reaches the machine, its refusal is the answer's reason, and slow work is told", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let read = 0;
	await onPage(
		(what) => {
			if (what.op === "start") return { ok: true };
			if (what.op === "work") return { read, wrote: 0 };
			if (what.op === "cancel") return { ok: true };
			return what.prompt === "refuse" ? { ok: false, error: "the prompt is too long" } : new Promise(() => {});
		},
		async (asks) => {
			const backend = new MachineLlamaBackend();
			await backend.initialize("qwen3.5-4b");
			await assert.rejects(backend.complete("refuse"), /the prompt is too long/);
			const stop = new AbortController();
			let worked = 0;
			const answer = backend.complete("slow", { signal: stop.signal, onWork: () => worked++ });
			const look = async (at: number) => {
				read = at;
				t.mock.timers.tick(2_000);
				await new Promise((r) => setImmediate(r));
			};
			await look(512);
			await look(512);
			assert.equal(worked, 1, "a model that stands still is not at work");
			await look(1024);
			assert.equal(worked, 2);
			stop.abort();
			await assert.rejects(answer, /Stopped/);
			const slow = asks.find((a) => a.prompt === "slow");
			assert.equal(asks.at(-1)?.op, "cancel");
			assert.equal(asks.at(-1)?.id, slow?.id);
			const sent = asks.length;
			await assert.rejects(backend.complete("the next field", { signal: stop.signal }), /Stopped/);
			await assert.rejects(new MachineLlamaBackend().initialize("qwen3.5-4b", undefined, stop.signal), /Stopped/);
			assert.equal(asks.length, sent, "a stopped job asks the machine nothing more");
		},
	);
});

test("the engine and the picture family build it only where the machine has the program", () => {
	const engine = readFileSync("lib/llm/engine.ts", "utf8");
	assert.match(engine, /if \(id === "wllama" && machineLlama\(\)\) return new MachineLlamaBackend\(\);/);
	const vlm = readFileSync("lib/browser-ai/families/vlm.ts", "utf8");
	assert.match(vlm, /const next = machineLlama\(\) \? new MachineLlamaBackend\(\) : new \(await import\("\.\.\/\.\.\/llm\/backends\/wllama-backend"\)\)\.WllamaBackend\(\);/);
	const backend = readFileSync("lib/llm/backends/machine-llama-backend.ts", "utf8");
	assert.match(backend, /this\.inPage = new WllamaBackend\(\);/, "a model it cannot run loads in the page as before");
});
