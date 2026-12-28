/**
 * "Your own models" (Settings → AI Models): what a pasted link or a chosen
 * file is found to be before anything is downloaded, the list a browser keeps
 * of them, the quality test that says which jobs a model is offered for, and
 * how a choice of one travels through the preference and to the server.
 *
 * No model and no network: sites are pretend answers, files are made here, and
 * the quality test is put to functions that answer as models did.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";

const stored = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
	getItem: (key: string) => stored.get(key) ?? null,
	setItem: (key: string, value: string) => void stored.set(key, value),
	removeItem: (key: string) => void stored.delete(key),
};

import {
	choiceValidFor,
	defaultBrowserAiPreference,
	normalizeBrowserAiPreference,
	ownModelUses,
	resolveLlmChoice,
	withChoice,
	withoutModel,
} from "../lib/browser-ai/browser-ai-preference";
import {
	findOwnFile,
	findOwnModel,
	type FoundModel,
	lookInsideVersion,
	OwnModelError,
	type OwnModelVersion,
	parseOwnModelAddress,
	refuseVersion,
	suggestVersion,
	toOwnModel,
	warningsFor,
} from "../lib/browser-ai/own-model-check";
import { labelFor } from "../lib/browser-ai/model-manager";
import { CLIP_SECONDS, judgeCaption, judgeClips, judgeDrawing, runOwnModelTest, talkLines } from "../lib/browser-ai/own-model-test";
import { OWN_MODEL_TEST_TEXTS, TALK } from "../lib/browser-ai/own-model-test-texts";
import { GB } from "../lib/browser-ai/types";
import { LOCALES } from "../lib/i18n/locales";
import { ggufFacts, ggufKind, quantFromName, readGgufHeader, textFamilies } from "../lib/llm/backends/gguf-header";
import {
	CPU_MODEL_LIMIT,
	DEFAULT_MODEL_ID,
	directorMcpBrowserModelOk,
	getFallbackModel,
	getModelById,
	getModelsForBackend,
	MODEL_CATALOG,
	parseModelSizeMb,
	pickableModels,
	socialBrowserModelOk,
	structuredOutputModelOk,
} from "../lib/llm/backends/model-catalog";
import {
	directorMinutes,
	forgetOwnModel,
	getOwnModel,
	isOwnFileUrl,
	isOwnModelId,
	listOwnModels,
	OWN_MODEL_JOBS,
	OWN_MODEL_MISSES,
	OWN_MODEL_TEST_VERSION,
	type OwnModel,
	type OwnModelJob,
	type OwnModelTest,
	ownContextSize,
	ownFileUrl,
	ownModelId,
	ownParameterCount,
	ownSizeLabel,
	saveOwnModel,
	subscribeOwnModels,
	withOwnModelJob,
} from "../lib/llm/backends/own-models";
import { getCompatibleModels, OWN_MODEL_SCOPE } from "../lib/llm/backends/task-model-registry";
import type { CompletionOptions } from "../lib/llm/backends/types";
import { parseCapabilities } from "../lib/mcp/device-capability-routing";
import { tabCanWriteLanguage } from "../lib/mcp/language-route";

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const MB = 1024 * 1024;

beforeEach(() => stored.clear());

// ── A GGUF file made here ────────────────────────────────────────────────────

type Value = string | number | boolean | string[];

/** The front of a GGUF file, as llama.cpp writes one. */
function ggufBytes(values: Record<string, Value>, tensors: Array<[string, number[]]> = [], version = 3): Uint8Array<ArrayBuffer> {
	const parts: Buffer[] = [];
	const u32 = (n: number) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(n);
		parts.push(b);
	};
	const u64 = (n: number) => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt(n));
		parts.push(b);
	};
	const text = (s: string) => {
		const b = Buffer.from(s, "utf8");
		u64(b.length);
		parts.push(b);
	};
	parts.push(Buffer.from("GGUF"));
	u32(version);
	u64(tensors.length);
	u64(Object.keys(values).length);
	for (const [key, value] of Object.entries(values)) {
		text(key);
		if (typeof value === "string") {
			u32(8);
			text(value);
		} else if (typeof value === "number") {
			u32(4);
			u32(value);
		} else if (typeof value === "boolean") {
			u32(7);
			parts.push(Buffer.from([value ? 1 : 0]));
		} else {
			u32(9);
			u32(8);
			u64(value.length);
			for (const word of value) text(word);
		}
	}
	for (const [name, size] of tensors) {
		text(name);
		u32(size.length);
		for (const n of size) u64(n);
		u32(2);
		u64(0);
	}
	return new Uint8Array(Buffer.concat(parts));
}

const CHAT_MODEL: Record<string, Value> = {
	"general.architecture": "qwen3",
	"general.type": "model",
	"general.name": "Pretend 4B Instruct",
	"general.file_type": 15,
	"general.license": "apache-2.0",
	"qwen3.context_length": 40960,
	"tokenizer.ggml.tokens": ["a", "é", "日本"],
	"tokenizer.chat_template": "{{ messages }}",
};

test("the front of a GGUF file says what the model is", () => {
	const header = readGgufHeader(ggufBytes(CHAT_MODEL, [["blk.0", [2000, 1_000_000]], ["blk.1", [2_000_000_000]]]));
	assert.ok(header?.complete);
	assert.deepEqual(ggufFacts(header), {
		family: "qwen3",
		type: "model",
		name: "Pretend 4B Instruct",
		contextMax: 40960,
		billions: 4,
		quant: "Q4_K_M",
		license: "apache-2.0",
		chat: true,
	});

	// Cut in the middle of the word list, as the first part of a download is.
	const whole = ggufBytes({ "general.architecture": "llama", "llama.context_length": 8192, "general.size_label": "8x7B", words: Array(500).fill("word") });
	const cut = readGgufHeader(whole.subarray(0, 400));
	assert.equal(cut?.complete, false);
	const facts = ggufFacts(cut!);
	assert.deepEqual([facts.family, facts.contextMax, facts.billions, facts.chat], ["llama", 8192, 56, null], "what came before the cut stands; the chat wording is not known");

	assert.equal(ggufFacts(readGgufHeader(ggufBytes({ "general.architecture": "llama" }))!).chat, false, "read to the end without one: it has none");
	assert.equal(readGgufHeader(new TextEncoder().encode("<!doctype html><title>Sign in</title>")), null);
	assert.equal(readGgufHeader(ggufBytes(CHAT_MODEL, [], 1)), null, "the engine dropped version 1");
	assert.equal(readGgufHeader(ggufBytes(CHAT_MODEL, [], 0x03000000)), null, "a big-endian file");
});

test("only a model that writes is let in; a family the engine may not know is no reason to refuse", () => {
	assert.equal(ggufKind({ family: "qwen3", type: "model" }), "text");
	assert.equal(ggufKind({ family: "gemma4", type: null }), "text");
	assert.equal(ggufKind({ family: "clip", type: "mmproj" }), "part");
	assert.equal(ggufKind({ family: "llama", type: "adapter" }), "part");
	assert.equal(ggufKind({ family: "nomic-bert", type: null }), "other");
	assert.equal(ggufKind({ family: "next-years-model", type: "model" }), "unknown");

	// The list is what the vendored engine has code for: an upgrade that drops one is seen here.
	const engine = readFileSync(join(ROOT, "public/wllama/wllama.wasm")).toString("latin1");
	assert.deepEqual(textFamilies().filter((family) => !engine.includes(`${family}\0`)), []);
});

test("the packing is read from a file's name", () => {
	const names: Array<[string, string | null]> = [
		["Qwen3-4B-Q4_K_M.gguf", "Q4_K_M"],
		["model-UD-IQ2_M.gguf", "UD-IQ2_M"],
		["qwen2.5-7b-instruct-q5_k_s-00001-of-00002.gguf", "Q5_K_S"],
		["gemma-3-4b.fp16.gguf", "F16"],
		["mistral.gguf", null],
	];
	for (const [name, quant] of names) assert.equal(quantFromName(name), quant, name);
});

// ── What was pasted ──────────────────────────────────────────────────────────

test("a pasted address: a Hugging Face page in any of its forms, a direct link, or nothing", () => {
	const page = (repo: string, more: object = {}) => ({ kind: "huggingface", repo, revision: "main", path: null, quant: null, ...more });
	assert.deepEqual(parseOwnModelAddress(" unsloth/Qwen3-4B-GGUF "), page("unsloth/Qwen3-4B-GGUF"));
	assert.deepEqual(parseOwnModelAddress("hf.co/unsloth/Qwen3-4B-GGUF:Q5_K_M"), page("unsloth/Qwen3-4B-GGUF", { quant: "Q5_K_M" }));
	assert.deepEqual(parseOwnModelAddress("https://huggingface.co/unsloth/Qwen3-4B-GGUF"), page("unsloth/Qwen3-4B-GGUF"));
	assert.deepEqual(parseOwnModelAddress("https://huggingface.co/unsloth/Qwen3-4B-GGUF/tree/v2"), page("unsloth/Qwen3-4B-GGUF", { revision: "v2" }));
	assert.deepEqual(
		parseOwnModelAddress("https://huggingface.co/a/b/resolve/main/sub/b-Q8_0.gguf?download=true"),
		page("a/b", { path: "sub/b-Q8_0.gguf" }),
	);
	assert.deepEqual(parseOwnModelAddress("example.com/x.gguf"), { kind: "link", url: "https://example.com/x.gguf" });
	assert.deepEqual(parseOwnModelAddress("http://example.com/x.gguf"), { kind: "link", url: "https://example.com/x.gguf" }, "this page may not read a plain http one");
	assert.deepEqual(parseOwnModelAddress("http://127.0.0.1:8080/x.gguf"), { kind: "link", url: "http://127.0.0.1:8080/x.gguf" });
	// The engine stores a download under the last part of its address, so that has to be a file name.
	assert.deepEqual(parseOwnModelAddress("https://example.com/get?id=3"), { kind: "link", url: "https://example.com/get?id=3#/get.gguf" });
	for (const nothing of ["", "hello", "two words", "ftp://example.com/a.gguf", "https://huggingface.co/datasets/foo/bar", "https://huggingface.co/blog"]) {
		assert.equal(parseOwnModelAddress(nothing), null, nothing);
	}
});

type Pretend = Record<string, (init?: RequestInit) => Response>;

/** A web made of these answers; anything else is a site that keeps other pages out. */
function web(answers: Pretend) {
	const asked: Array<{ url: string; init?: RequestInit }> = [];
	const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		asked.push({ url, init });
		const answer = answers[`${init?.method === "HEAD" ? "HEAD " : ""}${url}`] ?? answers[url];
		if (!answer) throw new TypeError("Failed to fetch");
		return answer(init);
	}) as typeof globalThis.fetch;
	return { asked, deps: { fetch, online: () => true } };
}

const HF = "https://huggingface.co";
const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status });
const refused = (code: string) => (err: unknown) => err instanceof OwnModelError && err.code === code;

function page(repo: string, info: object, files: Array<[string, number]>): Pretend {
	return {
		[`${HF}/api/models/${repo}`]: json(info),
		[`${HF}/api/models/${repo}/tree/main?recursive=true`]: json(files.map(([path, size]) => ({ type: "file", path, size }))),
	};
}

test("a Hugging Face page: its versions, the one to start with, its facts", async () => {
	const { deps, asked } = web(
		page(
			"maker/Pretend-7B-Instruct-GGUF",
			{ gated: false, cardData: { license: "apache-2.0" }, gguf: { total: 7_000_000_000, architecture: "llama", context_length: 131072, chat_template: "{{ x }}" } },
			[
				["README.md", 900],
				["mmproj-F16.gguf", 900 * MB],
				["Pretend-7B-Instruct-Q8_0.gguf", 7.2 * GB],
				["Pretend-7B-Instruct-Q4_K_M.gguf", 4.1 * GB],
				["Pretend-7B-Instruct-Q2_K.gguf", 2.7 * GB],
				// In two parts, and one of three with a part missing.
				["F16/Pretend-7B-Instruct-F16-00001-of-00002.gguf", 7 * GB],
				["F16/Pretend-7B-Instruct-F16-00002-of-00002.gguf", 6 * GB],
				["BF16/Pretend-7B-Instruct-BF16-00001-of-00003.gguf", 5 * GB],
			],
		),
	);
	const found = await findOwnModel("maker/Pretend-7B-Instruct-GGUF", { deps });
	assert.deepEqual(found.versions.map((v) => [v.quant, v.parts, Math.round((v.bytes / GB) * 10) / 10]), [["Q2_K", 1, 2.7], ["Q4_K_M", 1, 4.1], ["Q8_0", 1, 7.2], ["F16", 2, 13]]);
	assert.equal(found.versions[found.suggested].quant, "Q4_K_M");
	assert.equal(found.versions[found.suggested].url, `${HF}/maker/Pretend-7B-Instruct-GGUF/resolve/main/Pretend-7B-Instruct-Q4_K_M.gguf`);
	assert.deepEqual([found.label, found.license, found.family, found.billions, found.contextMax, found.pageUrl], ["Pretend 7B Instruct", "apache-2.0", "llama", 7, 131072, `${HF}/maker/Pretend-7B-Instruct-GGUF`]);
	for (const { init } of asked) assert.deepEqual([init?.credentials, init?.referrerPolicy], ["omit", "no-referrer"], "nothing about the person goes along");
	assert.equal(asked.length, 2, "a page that states its license: no file is opened for it");

	const named = await findOwnModel(`${HF}/maker/Pretend-7B-Instruct-GGUF/blob/main/Pretend-7B-Instruct-Q8_0.gguf`, { deps });
	assert.equal(named.versions[named.suggested].quant, "Q8_0", "the file that was linked to");
	assert.equal(suggestVersion(found.versions, { quant: "q2_k" }), 0);
});

test("a page without a license: the one its file states, and none when neither does", async () => {
	const file = (values: Parameters<typeof ggufBytes>[0]) => () => new Response(ggufBytes(values), { status: 206 });
	const device = { gpu: true, memoryBytes: null, freeBytes: null };
	const seen = async (card: object, answer?: () => Response) => {
		const repo = "maker/Quiet-7B-GGUF";
		const { deps } = web({
			...page(repo, { ...card, gguf: { total: 7_000_000_000, architecture: "llama", context_length: 131072, chat_template: "{{ x }}" } }, [["Quiet-7B-Q4_K_M.gguf", 4.1 * GB]]),
			...(answer ? { [`${HF}/${repo}/resolve/main/Quiet-7B-Q4_K_M.gguf`]: answer } : {}),
		});
		const found = await findOwnModel(repo, { deps });
		return [found.license, warningsFor(found, found.versions[0], device)];
	};
	assert.deepEqual(await seen({}, file({ ...CHAT_MODEL, "general.license": "cc-by-nc-4.0" })), ["cc-by-nc-4.0", ["nonCommercial"]], "and its warning comes before the download");
	assert.deepEqual(await seen({ cardData: { license: "unknown" } }, file(CHAT_MODEL)), ["apache-2.0", []]);
	assert.deepEqual(await seen({}, file({ "general.architecture": "llama" })), [null, []]);
	assert.deepEqual(await seen({}), [null, []], "a file that cannot be opened now is no reason to refuse the page");
});

test("a Hugging Face page that cannot be used says why", async () => {
	const gguf: Array<[string, number]> = [["m-Q4_K_M.gguf", GB]];
	const { deps } = web({
		...page("maker/original", {}, [["model.safetensors", 9 * GB]]),
		[`${HF}/api/models?filter=${encodeURIComponent("gguf,base_model:quantized:maker/original")}&sort=downloads&direction=-1&limit=4`]: json([{ id: "someone/original-GGUF" }, { id: "<script>" }]),
		...page("maker/gated", { gated: "manual" }, gguf),
		...page("maker/search", { gguf: { architecture: "nomic-bert" } }, gguf),
		[`${HF}/api/models/maker/none`]: json({ error: "Repository not found" }, 401),
		[`${HF}/api/models/maker/none/tree/main?recursive=true`]: json({ error: "Repository not found" }, 401),
	});
	await assert.rejects(findOwnModel("maker/original", { deps }), (err) => refused("noGguf")(err) && (err as OwnModelError).detail.pages?.join() === "someone/original-GGUF");
	await assert.rejects(findOwnModel("maker/gated", { deps }), refused("private"));
	await assert.rejects(findOwnModel("maker/search", { deps }), refused("other"));
	await assert.rejects(findOwnModel("maker/none", { deps }), refused("private"));
	await assert.rejects(findOwnModel("no such thing", { deps }), refused("notALink"));
	await assert.rejects(findOwnModel("maker/any", { deps: { fetch: deps.fetch, online: () => false } }), refused("offline"));
});

test("a direct link: the file's own first bytes, and its size", async () => {
	const url = "https://files.example.com/pretend-4b.gguf";
	const front = ggufBytes(CHAT_MODEL, [["blk", [4_000_000_000]]]);
	const ranged = () => new Response(front, { status: 206, headers: { "content-range": `bytes 0-${front.length - 1}/2600000000` } });
	const head = (bytes: number) => () => new Response(null, { status: 200, headers: { "content-length": String(bytes) } });

	const { deps, asked } = web({ [url]: ranged, [`HEAD ${url}`]: head(2_600_000_000) });
	const found = await findOwnModel(url, { deps });
	assert.deepEqual([found.label, found.versions[0].bytes, found.versions[0].quant, found.billions, found.source], ["Pretend 4B Instruct", 2_600_000_000, "Q4_K_M", 4, "link"]);
	assert.equal(new Headers(asked[0].init?.headers).get("range"), "bytes=0-524287", "half a megabyte, not the model");

	// A signed link says no to a HEAD, and the size comes from the first answer.
	const signed = web({ [url]: ranged, [`HEAD ${url}`]: () => new Response(null, { status: 403 }) });
	assert.equal((await findOwnModel(url, signed)).versions[0].bytes, 2_600_000_000);

	await assert.rejects(findOwnModel(url, web({})), refused("blocked"));
	await assert.rejects(findOwnModel(url, web({ [url]: () => new Response("<html>", { status: 200 }), [`HEAD ${url}`]: head(6) })), refused("notGguf"));
	await assert.rejects(findOwnModel(url, web({ [url]: () => new Response("", { status: 404 }) })), refused("notFound"));
	// The engine asks for the head of every part and stops when a site lets no answer through.
	const noHead = web({ [url]: ranged });
	noHead.deps.fetch = ((original) => ((input: RequestInfo | URL, init?: RequestInit) => (init?.method === "HEAD" ? Promise.reject(new TypeError("Failed to fetch")) : original(input, init))) as typeof fetch)(noHead.deps.fetch);
	await assert.rejects(findOwnModel(url, noHead), refused("blocked"));

	const stopped = new AbortController();
	stopped.abort();
	await assert.rejects(findOwnModel(url, { deps: { ...deps, fetch: () => Promise.reject(new Error("aborted")) }, signal: stopped.signal }), /Stopped/);
});

test("the version that was chosen is looked into before it is downloaded", async () => {
	const repo = "maker/Pretend-GGUF";
	const { deps } = web({
		...page(repo, {}, [["a-Q4_K_M.gguf", GB], ["b-Q8_0.gguf", 2 * GB]]),
		[`${HF}/${repo}/resolve/main/a-Q4_K_M.gguf`]: () => new Response(ggufBytes(CHAT_MODEL), { status: 206, headers: { "content-range": `bytes 0-9/${GB}` } }),
		[`${HF}/${repo}/resolve/main/b-Q8_0.gguf`]: () => new Response(ggufBytes({ "general.architecture": "llama", "general.type": "adapter" }), { status: 206 }),
	});
	const found = await findOwnModel(repo, { deps });
	const sure = await lookInsideVersion(found, found.versions[0], { deps });
	assert.deepEqual([sure.family, sure.contextMax, sure.license], ["qwen3", 40960, "apache-2.0"], "what the page did not say");
	await assert.rejects(lookInsideVersion(found, found.versions[1], { deps }), refused("part"));
});

test("files from the computer: one file, all parts of a split one, and the same file again", async () => {
	const file = (name: string, values = CHAT_MODEL) => new File([ggufBytes(values, [["blk", [4_000_000_000]]])], name);
	const found = await findOwnFile([file("my model (1).gguf")]);
	assert.deepEqual([found.source, found.label, found.versions[0].quant, found.files?.length], ["file", "Pretend 4B Instruct", "Q4_K_M", 1]);
	assert.ok(isOwnFileUrl(found.versions[0].url));
	assert.equal(ownFileUrl("own-a", "my model (1).GGUF"), "https://own-model.invalid/own-a/my-model-1-.gguf", "a name the engine can store, at an address that can never exist");
	const again = await findOwnFile([file("my model (1).gguf")]);
	const model = toOwnModel(found, found.versions[0], { now: 1 });
	assert.equal(toOwnModel(again, again.versions[0], { now: 2 }).id, model.id, "the same file is the same model");
	assert.ok(isOwnModelId(model.id) && model.url.includes(`/${model.id}/`));

	const split = { ...CHAT_MODEL, "split.count": 2 };
	const parts = [file("big-00002-of-00002.gguf"), file("big-00001-of-00002.gguf", split)];
	assert.deepEqual((await findOwnFile(parts)).files?.map((f) => f.name), ["big-00001-of-00002.gguf", "big-00002-of-00002.gguf"], "in their order, however they were chosen");
	await assert.rejects(findOwnFile([parts[1]]), (err) => refused("missingParts")(err) && (err as OwnModelError).detail.parts === 2);
	await assert.rejects(findOwnFile([file("renamed.gguf", split)]), refused("missingParts"), "the file says so itself");
	await assert.rejects(findOwnFile([new File(["hello"], "notes.txt")]), refused("notGguf"));
	await assert.rejects(findOwnFile([new File(["hello"], "fake.gguf")]), refused("notGguf"));
	await assert.rejects(findOwnFile([file("sight.gguf", { "general.architecture": "clip" })]), refused("part"));
});

const found = (more: Partial<FoundModel> = {}, version: Partial<OwnModelVersion> = {}): FoundModel => ({
	source: "link",
	label: "Pretend 4B",
	pageUrl: null,
	license: "apache-2.0",
	family: "qwen3",
	contextMax: 40960,
	billions: 4,
	chat: true,
	versions: [{ url: "https://example.com/a.gguf", fileName: "a.gguf", bytes: 2.5 * GB, quant: "Q4_K_M", parts: 1, ...version }],
	suggested: 0,
	files: null,
	...more,
});

test("what cannot work is refused, what may go badly is said", () => {
	const device = { gpu: true, memoryBytes: 8 * GB, freeBytes: 50 * GB };
	const warned = (f: FoundModel, d = device) => warningsFor(f, f.versions[0], d);
	assert.deepEqual(warned(found()), []);
	assert.deepEqual(warned(found({ family: "next-years-model" })), ["unknownFamily"]);
	assert.deepEqual(warned(found({ billions: 1 })), ["small"]);
	assert.deepEqual(warned(found({ chat: false })), ["base"]);
	assert.deepEqual(warned(found({ contextMax: 4096 })), ["readsLittle"], "a request to the Director would not fit");
	for (const contextMax of [8192, null]) assert.deepEqual(warned(found({ contextMax })), [], String(contextMax));
	assert.deepEqual(warned(found(), { ...device, memoryBytes: 3 * GB }), ["memory"]);
	assert.deepEqual(warned(found(), { ...device, freeBytes: GB }), ["room"]);
	assert.deepEqual(warned(found(), { gpu: false, memoryBytes: null as never, freeBytes: null as never }), ["slow"], "what the browser does not say is no warning");
	for (const license of ["cc-by-nc-4.0", "mrl", "qwen-research", "Non-Commercial license"]) assert.deepEqual(warned(found({ license })), ["nonCommercial"], license);
	for (const license of ["apache-2.0", "mit", "llama3.2", "gemma", "lfm1.0", null]) assert.deepEqual(warned(found({ license })), [], String(license));

	const noCard = { ...device, gpu: false };
	assert.doesNotThrow(() => refuseVersion(found().versions[0], noCard));
	assert.throws(() => refuseVersion(found({}, { bytes: CPU_MODEL_LIMIT + 1 }).versions[0], noCard), refused("tooBig"));
	assert.doesNotThrow(() => refuseVersion(found({}, { bytes: 9 * GB }).versions[0], device));
	const builtIn = MODEL_CATALOG.find((m) => m.ggufUrl && !m.workerOnly)!;
	assert.throws(() => refuseVersion(found({}, { url: builtIn.ggufUrl! }).versions[0], device), (err) => refused("known")(err) && (err as OwnModelError).detail.label === builtIn.label);
	// In the list too, which leaves it out here: "you have it already" would send the person looking for it.
	const large = found({}, { url: getModelById("gemma-4-e4b")!.ggufUrl!, bytes: 5 * GB }).versions[0];
	assert.throws(() => refuseVersion(large, device), refused("known"));
	assert.throws(() => refuseVersion(large, noCard), refused("tooBig"));
});

// ── The list ─────────────────────────────────────────────────────────────────

const ownTest = (passed: readonly OwnModelJob[]): OwnModelTest => ({
	v: OWN_MODEL_TEST_VERSION,
	at: 5,
	jobs: Object.fromEntries(OWN_MODEL_JOBS.map((job) => [job, passed.includes(job)])) as Record<OwnModelJob, boolean>,
	why: {},
	readPerSec: 72,
	writePerSec: 16.7,
});

function own(more: Partial<OwnModel> = {}): OwnModel {
	const url = more.url ?? "https://example.com/pretend.gguf";
	return {
		id: ownModelId(url),
		label: "Pretend 4B",
		source: "link",
		url,
		pageUrl: null,
		bytes: 2.7 * GB,
		contextMax: 40960,
		family: "qwen3",
		billions: 4,
		quant: "Q4_K_M",
		license: "apache-2.0",
		addedAt: 1,
		test: null,
		allow: [],
		...more,
	};
}

test("the list keeps what it is given, drops what is no model, and says when it changes", () => {
	let heard = 0;
	const stop = subscribeOwnModels(() => heard++);
	assert.deepEqual(listOwnModels(), []);
	assert.ok(saveOwnModel(own()));
	assert.deepEqual(listOwnModels(), [own()]);
	assert.equal(listOwnModels(), listOwnModels(), "the same array until it changes: React reads it on every render");
	assert.ok(saveOwnModel(own({ test: ownTest(["clips"]) })));
	assert.equal(listOwnModels().length, 1, "the same link is the same model");
	assert.equal(heard, 2);
	forgetOwnModel(own().id);
	assert.equal(getOwnModel(own().id), undefined);
	assert.equal(heard, 3);
	stop();

	const kept = own({ url: "https://example.com/kept.gguf" });
	stored.set("ec.ownModels", JSON.stringify([null, 3, { id: "qwen3-0.6b", url: kept.url, bytes: 1 }, { ...kept, url: "javascript:alert(1)" }, { ...kept, pageUrl: "javascript:alert(1)", test: { v: 0 }, allow: ["clips", "cooking"] }, kept]));
	assert.deepEqual(listOwnModels(), [{ ...kept, allow: ["clips"] }]);
	stored.set("ec.ownModels", "{");
	assert.deepEqual(listOwnModels(), []);

	for (let i = 0; i < 40; i++) assert.ok(saveOwnModel(own({ url: `https://example.com/${i}.gguf` })));
	assert.equal(saveOwnModel(own({ url: "https://example.com/41.gguf" })), false, "the list is full");
});

test("an own model stands in the catalog's lists on this device, and never in for another model", () => {
	saveOwnModel(own());
	const { id } = own();
	const entry = getModelById(id);
	assert.deepEqual([entry?.label, entry?.sizeLabel, entry?.parameterCount, entry?.contextSize, entry?.ggufUrl], ["Pretend 4B", "~2.7 GB", "4B", 8192, own().url]);
	assert.equal(Math.round(parseModelSizeMb(entry!)), Math.round(2.7 * 1024), "its size counts in the budget like any other's");
	assert.ok(pickableModels().some((m) => m.id === id) && getModelsForBackend("wllama").some((m) => m.id === id));
	assert.ok(!MODEL_CATALOG.some((m) => m.id === id), "the built-in list stays as it is");
	assert.equal(getFallbackModel(id), undefined, "when it does not run, no other model answers under its name");
	for (const m of MODEL_CATALOG) assert.notEqual(getFallbackModel(m.id)?.id, id);

	assert.equal(ownContextSize(2048), 2048);
	assert.equal(ownContextSize(null), 4096);
	assert.deepEqual([ownParameterCount(0.27), ownParameterCount(3.96), ownParameterCount(26.4), ownParameterCount(0)], ["270M", "4B", "26B", "?"]);
	assert.equal(ownSizeLabel(420 * MB), "~420 MB");

	// The panel of what is in memory, and the notices that name a model.
	assert.deepEqual([labelFor("llm", id), labelFor("llm", `wllama:${id}`), labelFor("llm", "wllama:qwen3.5-4b")], ["Pretend 4B", "Pretend 4B", "qwen3.5-4b"]);
	forgetOwnModel(id);
	assert.equal(labelFor("llm", id), id);
});

test("which jobs it is offered for: its size, then its test, then the person's word", () => {
	const offered = (model: OwnModel) => {
		stored.clear();
		saveOwnModel(model);
		return [directorMcpBrowserModelOk(model.id), structuredOutputModelOk(model.id), socialBrowserModelOk(model.id), getCompatibleModels("svgGraphics").some((m) => m.id === model.id)];
	};
	assert.deepEqual(offered(own()), [true, true, true, true], "not tested: the size the built-in ones need");
	assert.deepEqual(offered(own({ billions: 1.7 })), [false, false, false, false]);
	assert.deepEqual(offered(own({ billions: 1.7, test: ownTest(["posts", "clips"]) })), [false, true, true, false], "a small one that passed");
	assert.deepEqual(offered(own({ billions: 8, test: ownTest([]) })), [false, false, false, false], "a large one that failed");
	assert.deepEqual(offered(own({ billions: 7, contextMax: 4096 })), [false, true, true, true], "one that reads too little at once for the Director");
	assert.deepEqual(offered(withOwnModelJob(own({ billions: 7, contextMax: 4096 }), "director", true)), [true, true, true, true], "unless the person says so");

	const failed = own({ test: ownTest(["clips"]) });
	const allowed = withOwnModelJob(failed, "director", true);
	assert.deepEqual(allowed.allow, ["director"]);
	assert.deepEqual(offered(allowed), [true, true, false, false]);
	assert.deepEqual(withOwnModelJob(allowed, "director", false).allow, []);
	assert.deepEqual(withOwnModelJob(failed, "clips", true).allow, [], "what it passed needs no word");
	assert.deepEqual(offered(withOwnModelJob(own({ billions: 1.7 }), "posts", true)), [false, false, true, false], "one word does not open the other jobs");

	// The lists in Settings follow: a model of theirs stands in a job's list when it may do the job.
	offered(failed);
	const listed = (["clipping", "contentWriting", "svgGraphics"] as const).filter((c) => getCompatibleModels(c).some((m) => m.id === failed.id));
	assert.deepEqual(listed, ["clipping"]);
	assert.ok(getCompatibleModels("clipping").some((m) => m.id === "qwen3-0.6b"), "the built-in ones stay in it whatever their size");
	const minutes = (readPerSec: number | null, writePerSec: number | null) => directorMinutes({ readPerSec, writePerSec });
	assert.deepEqual([minutes(72, 16.7)?.from, minutes(39, 12)?.from, minutes(24, 10.7)?.from], [2, 4, 6], "the minutes measured for three built-in models with four clips");
	assert.deepEqual(minutes(61, 16.7), { from: 2, to: 6 }, "a 7B model took 5.6 minutes with 23 clips");
	assert.deepEqual([minutes(900, 60), minutes(900, 3)], [{ from: 0, to: 1 }, { from: 1, to: 2 }]);
	assert.equal(minutes(null, null), null);
});

// ── The preference ───────────────────────────────────────────────────────────

const desktop = { isMobile: false, ramBudgetBytes: 6 * GB };

test("a choice of an own model is kept where nothing is known of it, and used only where it is", () => {
	const { id } = own();
	const chosen = withChoice(defaultBrowserAiPreference(desktop), "clipping", { modelId: id, backendId: "wllama" });
	assert.equal(getModelById(id), undefined);
	const saved = normalizeBrowserAiPreference(JSON.parse(JSON.stringify(chosen)), desktop);
	assert.equal(saved?.overrides.clipping?.modelId, id, "our server and another computer hand it back unchanged");
	assert.ok(saved);
	assert.equal(choiceValidFor("clipping", { modelId: id, backendId: "wllama" }), false);
	assert.notEqual(resolveLlmChoice("clipping", { pref: saved }).modelId, id, "and use a model they have");
	saveOwnModel(own());
	assert.equal(resolveLlmChoice("clipping", { pref: saved }).modelId, id);
	saveOwnModel(own({ test: ownTest(["posts"]) }));
	assert.equal(resolveLlmChoice("svgGraphics", { pref: withChoice(saved, "svgGraphics", { modelId: id, backendId: "wllama" }) }).modelId === id, false, "it cannot draw");
});

test("the job boxes: what a model does now, and taking it out again", () => {
	const model = own({ test: ownTest(["clips", "posts", "drawing"]) });
	saveOwnModel(model);
	const choice = { modelId: model.id, backendId: "wllama" as const };
	const start = defaultBrowserAiPreference(desktop);
	assert.deepEqual(ownModelUses(model, start, "builtin"), { director: false, clips: false, posts: false, drawing: false });
	const clips = withChoice(start, OWN_MODEL_SCOPE.clips, choice);
	assert.deepEqual(ownModelUses(model, clips, model.id), { director: true, clips: true, posts: false, drawing: false });
	assert.deepEqual(ownModelUses(model, withoutModel(clips, model.id, { scope: "clipping" }), "builtin"), { director: false, clips: false, posts: false, drawing: false });

	// Chosen for everything: one job goes back to its own default, the others stay.
	const all = withChoice(start, "primary", choice);
	assert.deepEqual(ownModelUses(model, all, "builtin"), { director: false, clips: true, posts: true, drawing: true });
	const less = withoutModel(all, model.id, { scope: "contentWriting" });
	assert.deepEqual(ownModelUses(model, less, "builtin"), { director: false, clips: true, posts: false, drawing: true });
	assert.equal(less.overrides.contentWriting?.modelId, DEFAULT_MODEL_ID);

	// Removed: nothing names it any more.
	const gone = withoutModel(withChoice(all, "director", choice), model.id, { device: desktop });
	assert.ok(!JSON.stringify(gone).includes(model.id));
	assert.equal(gone.primary.modelId, start.primary.modelId);
});

test("an AI app gets posts from the tab when the person's own model there may write them", () => {
	const tab = { isMobile: false, ready: [`llm:wllama:${own().id}`], budgetBytes: 6 * GB, loadedBytes: 3 * GB, llmBytes: 3 * GB, pressure: "ok" as const };
	assert.equal(tabCanWriteLanguage("generate_social_meta", tab), false, "the server cannot look it up");
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...tab, llmWrites: true }), true);
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...tab, llmWrites: false }), false);
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...tab, ready: ["llm:wllama:qwen3-0.6b"], llmWrites: true }), false, "a built-in one goes by the server's own list");
	assert.equal(parseCapabilities({ ...tab, llmWrites: true })?.llmWrites, true);
	assert.match(read("app/api/presence/route.ts"), /"llmWrites"/);
	assert.match(read("app/(workspace)/workspace/media/components/use-page-presence.ts"), /if \(isOwnModelId\(own\)\) out\.llmWrites = socialBrowserModelOk\(own\);/);
});

// ── The quality test ─────────────────────────────────────────────────────────

type Answers = Partial<Record<"intent" | "tool" | "fields" | "left" | "clips" | "post" | "draw", string>>;

/** A model that answers as told, by the question it is asked. */
function pretend(answers: Answers) {
	const asked: string[] = [];
	const prompts: Record<string, string> = {};
	const complete = async (prompt: string, opts: CompletionOptions) => {
		const system = opts.systemPrompt ?? "";
		const kind = system.includes("You sort a request")
			? "intent"
			: prompt.includes("DONE SO FAR")
				? "left"
				: prompt.includes("FIELDS:")
					? "fields"
					: prompt.includes("TIMELINE")
						? "tool"
						: system.includes("short social clips")
							? "clips"
							: prompt.includes("<svg") || system.includes("SVG")
								? "draw"
								: "post";
		asked.push(kind);
		prompts[kind] = prompt;
		assert.equal(opts.temperature, 0, "the same answers when it is tested again");
		opts.onTimings?.({ prompt_n: 700, prompt_ms: 10_000, predicted_n: 50, predicted_ms: 5_000 });
		return answers[kind] ?? "I cannot help with that.";
	};
	return { asked, prompts, complete };
}

/** What is said in the first good moment of the talk. */
const goodLines = (code: string) => OWN_MODEL_TEST_TEXTS[code].talk.slice(TALK.good[0][0] - 1, TALK.good[0][1]);

/** What a good model says, in a language. */
const good = (code: string): Required<Answers> => ({
	intent: '{"intent":"edit","lengthSeconds":null,"wantsVoice":null,"sourceHint":null}',
	tool: '{"tool":"editor_set_text","question":null}',
	fields: JSON.stringify({ clipId: "text-1766739920114-k3v9x1a7b", text: `${OWN_MODEL_TEST_TEXTS[code].newTitle}.` }),
	left: '{"remaining":null,"tool":null}',
	clips: JSON.stringify({ clips: TALK.good.map(([fromLine, toLine]) => ({ fromLine, toLine, hook: "a", title: "b" })) }),
	post: `${goodLines(code)[0]} 🌱 ${goodLines(code)[2]}`,
	draw: '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg"><rect x="10" y="40" width="80" height="50" fill="none" stroke="#0f766e"/><path d="M5 40 L50 5 L95 40 Z" fill="none" stroke="#0f766e"/></svg>',
});

test("the test's texts: every language of the app, the same lines, and no number said", () => {
	assert.deepEqual(Object.keys(OWN_MODEL_TEST_TEXTS).sort(), [...LOCALES].sort());
	for (const [code, t] of Object.entries(OWN_MODEL_TEST_TEXTS)) {
		assert.equal(t.talk.length, TALK.lines, code);
		assert.ok(t.retitle.includes(t.newTitle) && t.addText.includes(t.newText), `${code}: the request holds the words word for word`);
		assert.ok(!/\p{Nd}/u.test(t.talk.join(" ")), `${code}: a number in the post was made up only when none was said`);
		const lines = talkLines(t.talk, code);
		const seconds = (from: number, to: number) => lines[to - 1].end - lines[from - 1].start;
		const { minSec, maxSec } = CLIP_SECONDS;
		for (const [from, to] of TALK.good) assert.ok(seconds(from, to) >= minSec && seconds(from, to) <= maxSec, `${code}: lines ${from}-${to} are ${seconds(from, to).toFixed(1)} s, a clip's length`);
		const [first, second] = TALK.good;
		assert.ok(seconds(1, first[1]) > maxSec, `${code}: the first moment with all of the sound check, ${seconds(1, first[1]).toFixed(1)} s, is too long`);
		assert.ok(seconds(second[0], TALK.lines) > maxSec, `${code}: so is the second with all of the goodbye, ${seconds(second[0], TALK.lines).toFixed(1)} s`);
	}
});

test("a good model passes all four jobs in every language, in seven questions", async () => {
	for (const code of LOCALES) {
		const { complete, asked, prompts } = pretend(good(code));
		const steps: string[] = [];
		const out = await runOwnModelTest({ complete, language: code, now: () => 7, onStep: (step, of, job) => steps.push(`${step}/${of} ${job}`) });
		assert.deepEqual(out, { v: OWN_MODEL_TEST_VERSION, at: 7, jobs: { director: true, clips: true, posts: true, drawing: true }, why: {}, readPerSec: 70, writePerSec: 10 }, code);
		assert.deepEqual(asked, ["intent", "tool", "fields", "left", "clips", "post", "draw"]);
		assert.deepEqual(steps, ["1/7 director", "2/7 director", "3/7 director", "4/7 director", "5/7 clips", "6/7 posts", "7/7 drawing"]);
		assert.match(prompts.clips, /\{"clips":\[\{"fromLine":7,"toLine":10,[^{}]*\}\]\}$/, `${code}: the example is not the sound check, which a good model gave back`);
		assert.ok(prompts.left.includes(`${JSON.stringify(OWN_MODEL_TEST_TEXTS[code].newText)},"status":"already added"`), `${code}: the text shows in the timeline as the Director shows it after a step`);
	}
});

test("each way weak models went wrong is seen, and settles its job only", async () => {
	const why = async (wrong: Answers) => (await runOwnModelTest({ complete: pretend({ ...good("en"), ...wrong }).complete, language: "en" })).why;
	assert.deepEqual(await why({ intent: '{"intent":"question","lengthSeconds":null,"wantsVoice":null,"sourceHint":null}' }), { director: "misread" });
	assert.deepEqual(await why({ tool: '{"tool":null,"question":"Which title?"}' }), { director: "wrongEdit" }, "asked back");
	assert.deepEqual(await why({ tool: '{"tool":"editor_add_text","question":null}' }), { director: "wrongEdit" }, "a second title");
	const title = '"clipId":"text-1766739920114-k3v9x1a7b","text":"Winter sale starts Monday"';
	assert.deepEqual(await why({ fields: `{${title.replace("text-1766739920114-k3v9x1a7b", "track-1766739920101-p0d4m2c8q")}}` }), { director: "wrongEdit" }, "the track's id for the clip's");
	assert.deepEqual(await why({ fields: `{${title},"color":"#000000"}` }), { director: "wrongEdit" }, "a colour nobody asked for");
	assert.deepEqual(await why({ fields: `{${title.replace("Winter", "Big winter")}}` }), { director: "wrongEdit" }, "other words");
	assert.deepEqual(await why({ left: '{"remaining":"add the text","tool":"editor_add_text"}' }), { director: "repeats" });
	assert.deepEqual(await why({ clips: '{"clips":[]}' }), { clips: "noClips" });
	assert.deepEqual(await why({ clips: '{"clips":[{"fromLine":1,"toLine":5,"hook":"a","title":"b"}]}' }), { clips: "smallTalk" });
	assert.deepEqual(await why({ post: goodLines("es").join(" ") }), { posts: "language" });
	assert.deepEqual(await why({ post: "Water your plants only when the soil feels dry. (71 characters)" }), { posts: "chatter" });
	assert.deepEqual(await why({ post: "3 tips that keep your kitchen plants alive for good" }), { posts: "invented" });
	assert.deepEqual(await why({ post: "Okay." }), { posts: "noAnswer" });
	assert.deepEqual(await why({ draw: "Here is a house." }), { drawing: "noDrawing" });

	const { complete, asked } = pretend({ ...good("en"), intent: "no idea" });
	const out = await runOwnModelTest({ complete, language: "en" });
	assert.deepEqual([out.jobs.director, out.why.director], [false, "noAnswer"]);
	assert.ok(!asked.includes("tool"), "one wrong answer settles a job: the rest of it is not asked");
});

test("a model that reads too little at once is not asked the Director's questions", async () => {
	const steps: string[] = [];
	const { complete, asked } = pretend(good("en"));
	const out = await runOwnModelTest({ complete, language: "en", contextSize: 4096, onStep: (step, of, job) => steps.push(`${step}/${of} ${job}`) });
	assert.deepEqual([out.jobs, out.why], [{ director: false, clips: true, posts: true, drawing: true }, { director: "readsLittle" }]);
	assert.deepEqual([steps, asked], [["1/3 clips", "2/3 posts", "3/3 drawing"], ["clips", "post", "draw"]]);
	assert.equal((await runOwnModelTest({ complete: pretend(good("en")).complete, language: "en", contextSize: 8192 })).jobs.director, true);
	assert.match(read("lib/browser-ai/own-model-run.ts"), /contextSize: ownContextSize\(model\.contextMax\)/);
	assert.match(read("lib/ai-director/director-complete.ts"), /if \(chat && isTooLongError\(err\)\) throw new Error\(tooLongReply/, "and a long timeline on any model is said in plain words");
});

test("what is no fault in a post, a pick or a drawing", () => {
	assert.equal(judgeCaption("1. Touch the soil first\n2. Then water it", "en"), null, "a list's own numbers");
	assert.equal(judgeCaption("1️⃣ Touch the soil first\n2️⃣ Then water it", "en"), null);
	assert.equal(judgeCaption("Touch the soil first, then water (yes, really) #plants #美しい", "en"), null);
	const picked = (...spans: Array<[number, number]>) => judgeClips(spans.map(([fromLine, toLine]) => ({ fromLine, toLine, hook: "", title: "" })));
	assert.equal(picked([4, 6]), null, "one of the two is enough");
	assert.equal(picked([2, 7], [10, 13]), null, "a second one that opens early");
	assert.equal(picked([4, 13]), "smallTalk", "both moments and the chat between them");
	assert.equal(picked([2, 7], [8, 13]), "smallTalk", "none that is a moment alone");
	assert.equal(picked([4, 7], [8, 9]), "smallTalk", "one that is only chat");
	assert.equal(picked([5, 5]), "smallTalk", "one line of it");
	assert.equal(picked([7, 10]), "smallTalk", "the question's own example, given back");
	const drawn = (shapes: string, group = "") => judgeDrawing(`<svg viewBox="0 0 9 9"${group}>${shapes}</svg>`);
	assert.equal(drawn('<rect fill="none" stroke="#0f766e"/>'), "noDrawing", "one shape is no house");
	assert.equal(drawn('<rect fill="#0f766e"/><rect fill="#0F766E" stroke="#0f766e"/>'), "noDrawing", "a door in the wall's colour cannot be seen (Qwen 3.5 4B)");
	assert.equal(drawn("<rect/><path/>"), "noDrawing", "all black");
	assert.equal(drawn("<rect/><path/>", ' fill="none" stroke="black"'), null, "lines, said once for all of them");
	assert.equal(drawn('<rect style="fill: #0f766e"/><rect style="fill:#fff"/>'), null, "two colours");
	assert.equal(drawn('<path fill="none" stroke="red"/><rect fill="red"/>'), null);
});

test("a model that is too slow, never answers, or is stopped", async () => {
	const never = (_prompt: string, opts: CompletionOptions) => new Promise<string>((_, reject) => opts.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
	const slow = await runOwnModelTest({ complete: never, language: "en", limitMs: 20 });
	assert.deepEqual(slow.why, { director: "slow", clips: "slow", posts: "slow", drawing: "slow" }, "nobody waits for five more like it");
	assert.deepEqual([slow.readPerSec, slow.writePerSec], [null, null]);

	await assert.rejects(runOwnModelTest({ complete: () => Promise.reject(new Error("this chat template is not supported")), language: "en" }), /chat template/, "the engine's own words, not four bad marks");

	const stop = new AbortController();
	setTimeout(() => stop.abort(), 10);
	await assert.rejects(runOwnModelTest({ complete: never, language: "en", signal: stop.signal }), /^Error: Stopped$/);
	assert.equal((await runOwnModelTest({ complete: pretend(good("en")).complete, language: "nl" })).jobs.clips, true, "a language the app does not have is tested in English");
});

// ── The card ─────────────────────────────────────────────────────────────────

test("the card has a sentence for everything it can be told", () => {
	const texts = (JSON.parse(read("lib/i18n/messages/en/aiModels.json")) as { ownModels: Record<string, Record<string, string>> }).ownModels;
	const codes = (file: string, type: string) => {
		const body = new RegExp(`type ${type} =([^;]+);`).exec(read(file))?.[1] ?? "";
		return [...body.replace(/\/\*\*[\s\S]*?\*\//g, "").matchAll(/"(\w+)"/g)].map((m) => m[1]);
	};
	const check = "lib/browser-ai/own-model-check.ts";
	for (const code of codes(check, "OwnModelProblem")) assert.ok(texts.problems[code], `problems.${code}`);
	for (const code of codes(check, "OwnModelWarning")) assert.ok(texts.warnings[code], `warnings.${code}`);
	for (const code of codes("lib/browser-ai/own-model-run.ts", "OwnModelRunProblem")) assert.ok(texts.failures[code], `failures.${code}`);
	assert.ok(codes(check, "OwnModelProblem").length > 10 && codes("lib/browser-ai/own-model-run.ts", "OwnModelRunProblem").length > 5);
	for (const miss of OWN_MODEL_MISSES) assert.ok(texts.misses[miss], `misses.${miss}`);
	for (const job of OWN_MODEL_JOBS) assert.ok(texts.jobs[job], `jobs.${job}`);
	// The license is between the person and the model's maker (AGENTS.md of lib/browser-ai): the card shows it, or that there is none, on every model.
	const facts = read("packages/actioneditor-editor/components/browser-ai/OwnModels.tsx").split("function ModelFacts(")[1].split("\nfunction ")[0];
	assert.ok(facts.includes('model.license || t("ownModels.noLicense")') && facts.includes('t("ownModels.licenseYours")'));
});

test("the card is on the AI Models page, and the test has a name in the list of running work", () => {
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.ok(panel.indexOf("<OwnModels />") > panel.indexOf('<BrowserAiModelPicker scope="director" variant="full" />'));
	assert.match(read("lib/browser-ai/own-model-run.ts"), /OWN_MODEL_WORK_LABEL = "model test"/);
	assert.match(read("packages/actioneditor-editor/services/local-work.ts"), /"model test": "Testing a model"/);
	assert.match(read("lib/i18n/use-work-labels.ts"), /"Testing a model": "modelTest"/);
	const card = read("packages/actioneditor-editor/components/browser-ai/OwnModels.tsx");
	assert.ok(!/from "@\/lib\/browser-ai\/own-model-(?:check|run|test)";/.test(card.replace(/import type [^;]+;/g, "")), "what checks and runs models comes with the first use, not with Settings");
	assert.ok(!/\/api\//.test(card + read("lib/browser-ai/own-model-check.ts").replace(/\$\{HF\}\/api\//g, "")), "our server is not asked to read the web for a person");
});
