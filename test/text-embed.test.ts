/**
 * Card meaning vectors are one recipe in two files, the app's and the boxes'
 * (lib/text-embed/shared/recipe.ts, workers/ai-image-video/src/text-embed-recipe.mjs):
 * the same text must give the same ids, and so the same vector, from both,
 * or a card embedded in a tab stops meeting a query embedded on a box.
 *
 * No weights and no network. The ids below were frozen from transformers.js
 * 2.17.2 over BAAI/bge-small-en-v1.5's vocab.txt (revision 5c38ec7c), on
 * strings where it and the recipe agree, and the vocabulary is rebuilt from
 * just the pieces they use, each on its real line.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { build, transformSync } from "esbuild";

import * as app from "../lib/text-embed/shared/recipe";
import * as box from "../workers/ai-image-video/src/text-embed-recipe.mjs";

const ROOT = process.cwd();

/** The pinned vocabulary's lines these tests use, by id. */
const PIECES: Record<number, string> = {
	0: "[PAD]", 100: "[UNK]", 101: "[CLS]", 102: "[SEP]", 103: "[MASK]", 999: "!", 1001: "#", 1002: "$", 1003: "%", 1005: "'",
	1006: "(", 1007: ")", 1009: "+", 1010: ",", 1011: "-", 1012: ".", 1013: "/", 1015: "1", 1017: "3", 1019: "5", 1024: ":",
	1026: "<", 1028: ">", 1029: "?", 1030: "@", 1031: "[", 1033: "]", 1034: "^", 1036: "`", 1037: "a", 1038: "b", 1039: "c",
	1041: "e", 1050: "n", 1053: "q", 1055: "s", 1056: "t", 1057: "u", 1060: "x", 1063: "{", 1064: "|", 1065: "}", 1066: "~",
	1097: "æ", 1517: "—", 1755: "京", 1781: "北", 1984: "ﬁ", 1997: "of", 1998: "and", 2005: "for", 2009: "it", 2015: "##s",
	2023: "this", 2024: "are", 2039: "up", 2047: "new", 2048: "two", 2072: "##i", 2088: "world", 2099: "##r", 2100: "##y",
	2102: "##t", 2111: "people", 2123: "don", 2139: "de", 2155: "family", 2180: "won", 2182: "here", 2188: "home", 2240: "line",
	2243: "##k", 2322: "20", 2358: "st", 2361: "##p", 2428: "really", 2480: "##z", 2509: "##3", 2522: "co", 2595: "##x",
	2686: "space", 2729: "care", 2773: "word", 2871: "40", 3204: "month", 3401: "##ce", 3793: "text", 3900: "##ja",
	3910: "founder", 4627: "starts", 4895: "un", 5050: "represent", 5514: "faster", 5522: "tokyo", 5653: "mail", 5910: "##bs",
	6251: "sentence", 6415: "tag", 6575: "searching", 6599: "revenue", 6711: "##sk", 7211: "beijing", 7229: "##nan",
	7592: "hello", 7596: "rocket", 7668: "cafe", 7861: "em", 7882: "relevant", 7957: "kinds", 8566: "##du", 8667: "pipe",
	8780: "##eo", 8909: "id", 10204: "zurich", 10472: "##bing", 12237: "stays", 13746: "resume", 13768: "passages",
	14773: "##graphic", 15743: "naive", 16356: "tick", 16415: "##ø", 16660: "nan", 17180: "brace", 17654: "cooperate",
	21628: "tab", 22480: "approx", 24728: "vu", 25802: "munchen", 27807: "##raße", 29147: "##oj",
};

/** Text and the ids transformers.js gave it. */
const FROZEN: Array<[string, number[]]> = [
	["Hello world.", [101, 7592, 2088, 1012, 102]],
	["Café déjà vu", [101, 7668, 2139, 3900, 24728, 102]],
	["a[SEP]b", [101, 1037, 102, 1038, 102]],
	["[CLS] starts here [MASK] and [unk] stays text", [101, 101, 4627, 2182, 103, 1998, 1031, 4895, 2243, 1033, 12237, 3793, 102]],
	[
		"Q3 revenue up 40% — $20/month, 3.5x faster!!! (really?)",
		[101, 1053, 2509, 6599, 2039, 2871, 1003, 1517, 1002, 2322, 1013, 3204, 1010, 1017, 1012, 1019, 2595, 5514, 999, 999, 999, 1006, 2428, 1029, 1007, 102],
	],
	[
		"don't won't it's U.S.A. e-mail co-founder",
		[101, 2123, 1005, 1056, 2180, 1005, 1056, 2009, 1005, 1055, 1057, 1012, 1055, 1012, 1037, 1012, 1041, 1011, 5653, 2522, 1011, 3910, 102],
	],
	["naïve résumé coöperate Ærøskøbing straße ﬁnance", [101, 15743, 13746, 17654, 1097, 2099, 16415, 6711, 16415, 10472, 2358, 27807, 1984, 7229, 3401, 102]],
	["北京欢迎你 Beijing 东京 Tokyo", [101, 1781, 1755, 100, 100, 100, 7211, 100, 1755, 5522, 102]],
	["emoji 🎉🔥 rocket 🚀 family 👨‍👩‍👧", [101, 7861, 29147, 2072, 100, 7596, 100, 2155, 100, 102]],
	["tab\tnew\nline\r\nnbsp ideographic　space", [101, 21628, 2047, 2240, 1050, 5910, 2361, 8909, 8780, 14773, 2686, 102]],
	[`${"a".repeat(101)} b`, [101, 100, 1038, 102]],
	[
		"C++ and C# are #1 @home ~approx ^caret `tick` |pipe| {braces} <tag>",
		[101, 1039, 1009, 1009, 1998, 1039, 1001, 2024, 1001, 1015, 1030, 2188, 1066, 22480, 1034, 2729, 2102, 1036, 16356, 1036, 1064, 8667, 1064, 1063, 17180, 2015, 1065, 1026, 6415, 1028, 102],
	],
	["x\u0000y�z", [101, 1060, 2100, 2480, 102]],
	["MÜNCHEN Zürich Ñandú", [101, 25802, 10204, 16660, 8566, 102]],
];

/** bge's instruction and "two kinds of people", as transformers.js read them as one text. */
const QUERY_IDS = [101, 5050, 2023, 6251, 2005, 6575, 7882, 13768, 1024, 2048, 7957, 1997, 2111, 102];
const WORD = 2773;

/** A vocab.txt of the real size (30,522 lines), the pieces above on their lines, the rest empty; `bytes` pads it with one more line. */
function vocabText(bytes = 0): string {
	const lines = new Array<string>(30_522).fill("");
	for (const [id, piece] of Object.entries(PIECES)) lines[Number(id)] = piece;
	const text = `${lines.join("\n")}\n`;
	if (!bytes) return text;
	const pad = bytes - Buffer.byteLength(text) - 1;
	assert.ok(pad > 0);
	// "#" is punctuation, so a run of it is never a word or a piece of one.
	return `${text}${"#".repeat(pad)}\n`;
}

test("the app's copy and the boxes' copy are one body", () => {
	const body = (path: string) =>
		transformSync(readFileSync(join(ROOT, path), "utf8"), { loader: "ts", format: "esm", target: "es2022", minifyWhitespace: true }).code;
	const appBody = body("lib/text-embed/shared/recipe.ts");
	assert.ok(appBody.length > 2000);
	assert.equal(body("workers/ai-image-video/src/text-embed-recipe.mjs"), appBody, "edit both files: the boxes' copy is the app's without its types");
});

test("both copies give the ids the reference tokenizer gave", () => {
	const encodeApp = app.createTextTokenizer(vocabText());
	const encodeBox = box.createTextTokenizer(vocabText());
	for (const [text, ids] of FROZEN) {
		assert.deepEqual(encodeApp(text), ids, JSON.stringify(text));
		assert.deepEqual(encodeBox(text), ids, JSON.stringify(text));
	}
});

test("a query carries bge's instruction, a card nothing", () => {
	const encode = app.createTextTokenizer(vocabText());
	assert.equal(app.TEXT_EMBED_QUERY_PREFIX, "Represent this sentence for searching relevant passages: ");
	assert.deepEqual(encode("two kinds of people", "query"), QUERY_IDS);
	assert.deepEqual(encode("two kinds of people"), [101, 2048, 7957, 1997, 2111, 102]);
	assert.deepEqual(encode("two kinds of people", "passage"), encode("two kinds of people"));
	assert.deepEqual(box.createTextTokenizer(vocabText())("two kinds of people", "query"), QUERY_IDS);
});

test("a long text keeps its start and its [SEP]: never more than 512 ids", () => {
	const encode = app.createTextTokenizer(vocabText());
	const words = (n: number) => "word ".repeat(n);
	for (const n of [510, 511, 600, 20_000]) {
		const ids = encode(words(n));
		assert.equal(ids.length, Math.min(n, 510) + 2, `${n} words`);
		assert.equal(ids[0], 101);
		assert.equal(ids[ids.length - 1], 102);
		assert.ok(ids.slice(1, -1).every((id) => id === WORD));
	}
	assert.equal(encode(words(509)).length, 511);
	const query = encode(words(600), "query");
	assert.equal(query.length, app.TEXT_EMBED_MAX_IDS);
	assert.deepEqual(query.slice(0, 9), QUERY_IDS.slice(0, 9), "the instruction is never what is cut");
	assert.equal(query[511], 102);
	assert.deepEqual(encode(""), [101, 102]);
	assert.deepEqual(encode("   \n\t "), [101, 102]);
});

test("a file that is not a BERT vocab.txt is refused", () => {
	assert.throws(() => app.createTextTokenizer("hello\nworld\n"), /not a BERT vocab\.txt/);
	assert.throws(() => box.createTextTokenizer(""), /not a BERT vocab\.txt/);
});

test("one text a run: [1, n] int64, every mask 1, every type 0", () => {
	for (const recipe of [app, box]) {
		const f = recipe.textEmbedFeeds([101, 7592, 102]);
		assert.deepEqual(f.dims, [1, 3]);
		assert.ok(f.input_ids instanceof BigInt64Array);
		assert.deepEqual([...f.input_ids], [101n, 7592n, 102n]);
		assert.deepEqual([...f.attention_mask], [1n, 1n, 1n]);
		assert.deepEqual([...f.token_type_ids], [0n, 0n, 0n]);
	}
});

test("the vector is the [CLS] position of the last layer, unit length", () => {
	const dim = app.TEXT_EMBED_DIM;
	const one = new Float32Array(3 * dim).fill(9);
	one.fill(0, 0, dim);
	one[0] = 3;
	one[1] = 4;
	for (const recipe of [app, box]) {
		const v = recipe.clsVector(one, [1, 3, dim]);
		assert.equal(v.length, dim);
		assert.ok(Math.abs(v[0] - 0.6) < 1e-7 && Math.abs(v[1] - 0.8) < 1e-7);
		assert.ok(v.slice(2).every((x: number) => x === 0), "only the first position counts");
	}
	// The second text of a batch of two starts at its own first position.
	const two = new Float32Array(2 * 3 * dim);
	two[3 * dim + 5] = -2;
	const second = app.clsVector(two, [2, 3, dim], 1);
	assert.equal(second[5], -1);
	assert.ok(app.clsVector(new Float32Array(dim), [1, 1, dim]).every((x) => x === 0), "a zero vector stays zero, no NaN");
	assert.throws(() => app.clsVector(new Float32Array(3 * 512), [1, 3, 512]), /expected 384/);
	assert.deepEqual(app.unitVector([0, 5, 0]), box.unitVector([0, 5, 0]));
});

test("one pinned revision, its files by size and SHA-256", () => {
	for (const file of Object.values(app.TEXT_EMBED_FILES)) {
		assert.equal(file.repo, app.TEXT_EMBED_MODEL);
		assert.match(file.revision, /^[0-9a-f]{40}$/);
		assert.match(file.sha256, /^[0-9a-f]{64}$/);
		assert.ok(file.bytes > 0);
	}
	assert.equal(app.TEXT_EMBED_FILES.model.path, "onnx/model.onnx", "the fp32 weights: the 8-bit ones do not give a tab and a box the same vector");
	assert.equal(
		app.textEmbedFileUrl(app.TEXT_EMBED_FILES.model),
		"https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/5c38ec7c405ec4b44b94cc5a9bb96e735b38267a/onnx/model.onnx",
	);
	assert.equal(app.textEmbedFileUrl(app.TEXT_EMBED_FILES.vocab, "http://127.0.0.1:9/hub/"), `http://127.0.0.1:9/hub/BAAI/bge-small-en-v1.5/resolve/${app.TEXT_EMBED_FILES.vocab.revision}/vocab.txt`);
	assert.equal(app.TEXT_EMBED_NAME, "BAAI/bge-small-en-v1.5#fp32-cls-r1");
	assert.equal(box.TEXT_EMBED_NAME, app.TEXT_EMBED_NAME);
});

test("the box module embeds through the shared recipe, one text a run", async () => {
	const embed = await import("../workers/ai-image-video/src/text-embed.mjs");
	const dir = mkdtempSync(join(tmpdir(), "text-embed-"));
	try {
		const files = { TEXT_EMBED_ONNX: join(dir, "model.onnx"), TEXT_EMBED_VOCAB: join(dir, "vocab.txt") };
		const env = files as unknown as NodeJS.ProcessEnv;
		assert.equal(embed.textEmbedReady(env), false, "nothing on disk");
		writeFileSync(files.TEXT_EMBED_ONNX, "");
		truncateSync(files.TEXT_EMBED_ONNX, app.TEXT_EMBED_FILES.model.bytes);
		writeFileSync(files.TEXT_EMBED_VOCAB, vocabText());
		assert.equal(embed.textEmbedReady(env), false, "a vocabulary of the wrong size");
		writeFileSync(files.TEXT_EMBED_VOCAB, vocabText(app.TEXT_EMBED_FILES.vocab.bytes));
		assert.equal(embed.textEmbedReady(env), true);

		type Fed = Record<string, { type: string; data: BigInt64Array; dims: number[] }>;
		const runs: Fed[] = [];
		class Tensor {
			constructor(
				public type: string,
				public data: BigInt64Array,
				public dims: number[],
			) {}
		}
		const ort = {
			Tensor,
			InferenceSession: {
				create: async (path: string, opts: { executionProviders: unknown[] }) => {
					assert.equal(path, files.TEXT_EMBED_ONNX);
					assert.deepEqual(opts.executionProviders, ["cpu"]);
					return {
						inputNames: ["input_ids", "attention_mask", "token_type_ids"],
						outputNames: ["last_hidden_state"],
						inputMetadata: [],
						run: async (feeds: Fed) => {
							runs.push(feeds);
							const n = feeds.input_ids.dims[1];
							// The first position says which word came first and how long the text was.
							const data = new Float32Array(n * 384).fill(7);
							data.fill(0, 0, 384);
							data[0] = Number(feeds.input_ids.data[1]);
							data[1] = n;
							return { last_hidden_state: { data, dims: [1, n, 384] } };
						},
						release: async () => {},
					};
				},
			},
		};
		const out = await embed.embedTexts(["Hello world.", "Café déjà vu"], { ort, env });
		assert.equal(out.model, app.TEXT_EMBED_NAME);
		assert.equal(out.dim, 384);
		assert.equal(out.vectors.length, 2 * 384);
		assert.equal(runs.length, 2, "one run a text");
		assert.deepEqual(runs[0].input_ids.dims, [1, 5]);
		assert.equal(runs[0].input_ids.type, "int64");
		assert.deepEqual([...runs[0].input_ids.data], [101n, 7592n, 2088n, 1012n, 102n]);
		assert.deepEqual([...runs[0].attention_mask.data], [1n, 1n, 1n, 1n, 1n]);
		assert.deepEqual([...runs[0].token_type_ids.data], [0n, 0n, 0n, 0n, 0n]);
		const norm = Math.hypot(7592, 5);
		assert.ok(Math.abs(out.vectors[0] - 7592 / norm) < 1e-6 && Math.abs(out.vectors[1] - 5 / norm) < 1e-6);
		assert.ok(Math.abs(out.vectors[384] - 7668 / Math.hypot(7668, 6)) < 1e-6, "the second text's vector follows the first");
		const asked = await embed.embedTexts(["two kinds of people"], { ort, env, kind: "query" });
		assert.deepEqual([...runs[2].input_ids.data].map(Number), QUERY_IDS);
		assert.equal(asked.vectors.length, 384);
		await embed.releaseTextEmbed();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the tab's worker and its client bundle for a browser: no Node module, no onnxruntime-node", async () => {
	const nodeOnly = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
	const reachedNode: string[] = [];
	const result = await build({
		entryPoints: [
			join(ROOT, "packages/actioneditor-editor/services/browser-text-embed/text-embed.worker.ts"),
			join(ROOT, "packages/actioneditor-editor/services/browser-text-embed/client.ts"),
		],
		bundle: true,
		write: false,
		outdir: "out",
		platform: "browser",
		format: "esm",
		target: "es2022",
		alias: { "@": ROOT },
		metafile: true,
		logLevel: "silent",
		absWorkingDir: ROOT,
		plugins: [
			{
				name: "node-only",
				setup(b) {
					b.onResolve({ filter: /.*/ }, (a) => {
						if (!nodeOnly.has(a.path)) return undefined;
						reachedNode.push(`${a.path} from ${relative(ROOT, a.importer)}`);
						return { path: a.path, external: true };
					});
				},
			},
		],
	});
	assert.deepEqual(reachedNode, []);
	const inputs = Object.keys(result.metafile.inputs);
	assert.ok(inputs.some((p) => p.includes("onnxruntime-web")), "the worker runs onnxruntime-web");
	assert.ok(!inputs.some((p) => p.includes("onnxruntime-node") || p.includes("workers/ai-image-video/")), "nothing of the box's");
	assert.ok(inputs.includes("lib/text-embed/shared/multilingual.ts"), "the tab's recipe");
	assert.ok(!inputs.includes("lib/text-embed/shared/recipe.ts"), "not the boxes' bge recipe");
});
