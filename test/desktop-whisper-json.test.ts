/**
 * whisper.cpp's full JSON read into the editor's words
 * (lib/desktop/whisper-json.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseWhisperJson } from "../lib/desktop/whisper-json";

const tok = (text: string, from: number, to: number) => ({ text, offsets: { from, to }, id: 1, p: 0.9 });

test("pieces are joined into words, and marker tokens are skipped", () => {
	const out = parseWhisperJson({
		result: { language: "en" },
		transcription: [
			{
				text: " And so my fellow Americans,",
				offsets: { from: 0, to: 2400 },
				tokens: [
					tok("[_BEG_]", 0, 0),
					tok(" And", 320, 500),
					tok(" so", 500, 740),
					tok(" my", 740, 900),
					tok(" fellow", 900, 1300),
					tok(" Amer", 1300, 1700),
					tok("icans", 1700, 2200),
					tok(",", 2200, 2400),
					tok("[_TT_120]", 2400, 2400),
				],
			},
			{
				text: " ask not.",
				offsets: { from: 2400, to: 3600 },
				tokens: [tok(" ask", 2500, 2900), tok(" not", 2900, 3300), tok(".", 3300, 3600), tok("<|endoftext|>", 3600, 3600)],
			},
		],
	});
	assert.equal(out.language, "en");
	assert.equal(out.text, "And so my fellow Americans, ask not.");
	assert.deepEqual(
		out.words.map((w) => w.text),
		["And", "so", "my", "fellow", "Americans,", "ask", "not."],
	);
	assert.deepEqual(out.words[4], { text: "Americans,", start: 1.3, end: 2.2 });
	assert.deepEqual(out.words[0], { text: "And", start: 0.32, end: 0.5 });
	assert.deepEqual(out.words.at(-1), { text: "not.", start: 2.9, end: 3.3 });
});

test("a word the decoder gave no length lasts until the next word, a fifth of a second at most", () => {
	const out = parseWhisperJson({
		transcription: [{ text: " for you now", tokens: [tok(" for", 7000, 7000), tok(" you", 7010, 7500), tok(" now", 9000, 9000), tok(" then", 9900, 10000)] }],
	});
	assert.deepEqual(out.words[0], { text: "for", start: 7, end: 7.01 });
	assert.deepEqual(out.words[2], { text: "now", start: 9, end: 9.2 });
});

test("a segment with no tokens spreads its words across its own times", () => {
	const out = parseWhisperJson(JSON.stringify({ transcription: [{ text: " one two three four", offsets: { from: 1000, to: 3000 } }] }));
	assert.deepEqual(out.words, [
		{ text: "one", start: 1, end: 1.5 },
		{ text: "two", start: 1.5, end: 2 },
		{ text: "three", start: 2, end: 2.5 },
		{ text: "four", start: 2.5, end: 3 },
	]);
	assert.equal(out.language, "");
});

test("times never run backwards and odd input does not throw", () => {
	const out = parseWhisperJson({
		transcription: [{ text: " a b", tokens: [tok(" a", 1000, 1200), tok(" b", 900, 800), tok(" c", Number.NaN, 5)] }],
	});
	assert.deepEqual(out.words, [
		{ text: "a", start: 1, end: 1.2 },
		{ text: "b", start: 1, end: 1 },
	]);
	assert.deepEqual(parseWhisperJson({}), { language: "", text: "", words: [] });
	assert.deepEqual(parseWhisperJson(null), { language: "", text: "", words: [] });
	assert.throws(() => parseWhisperJson("not json"));
});

test("Chinese and Japanese come back a word per token, punctuation on the word before, and an English name whole", () => {
	const zh = parseWhisperJson({
		result: { language: "zh" },
		transcription: [
			{
				text: "您好,我是 Gen10 Rewards AI 的 COB。",
				tokens: [tok("[_BEG_]", 0, 0), tok("您", 0, 200), tok("好", 200, 400), tok(",", 400, 450), tok("我是", 500, 800), tok(" Gen", 800, 1000), tok("10", 1000, 1200), tok(" Re", 1200, 1400), tok("wards", 1400, 1600), tok(" AI", 1600, 1800), tok(" 的", 1800, 1900), tok(" CO", 1900, 2100), tok("B", 2100, 2200), tok("。", 2200, 2300)],
			},
		],
	});
	assert.deepEqual(zh.words.map((w) => w.text), ["您", "好,", "我是", "Gen10", "Rewards", "AI", "的", "COB。"]);
	assert.equal(zh.text, "您好,我是Gen10 Rewards AI的COB。");
	const ja = parseWhisperJson({
		result: { language: "ja" },
		transcription: [
			{
				text: "こんにちは。ContentRewards AIのネズミです。",
				tokens: ["こんにちは", "。", "C", "ont", "ent", "Re", "wards", " AI", "の", "ネ", "ズ", "ミ", "です", "。"].map((t, i) => tok(t, i * 100, i * 100 + 100)),
			},
		],
	});
	assert.deepEqual(ja.words.map((w) => w.text), ["こんにちは。", "Content", "Rewards", "AI", "の", "ネ", "ズ", "ミ", "です。"]);
	assert.deepEqual(ja.words[1], { text: "Content", start: 0.2, end: 0.5 });
});

test("English keeps a name in pieces as one word, and Hindi joins its pieces at the spaces", () => {
	const en = parseWhisperJson({ result: { language: "en" }, transcription: [{ text: " McDonald", tokens: [tok(" Mc", 0, 200), tok("Donald", 200, 600)] }] });
	assert.deepEqual(en.words.map((w) => w.text), ["McDonald"]);
	const hi = parseWhisperJson({ result: { language: "hi" }, transcription: [{ text: " नमस्ते मैं", tokens: [" न", "म", "स", "्", "त", "े", " म", "ै", "ं"].map((t, i) => tok(t, i * 100, i * 100 + 100)) }] });
	assert.deepEqual(hi.words.map((w) => w.text), ["नमस्ते", "मैं"]);
});

test("from the file's bytes, a character split across two tokens is joined back", () => {
	// 宴 is E5 AE B4: whisper.cpp can write E5 AE in one token and B4 in the next.
	const bytes = (s: string) => Array.from(new TextEncoder().encode(s));
	const latin = (b: number[]) => String.fromCharCode(...b);
	const yan = bytes("宴");
	const json = `{"result":{"language":"zh"},"transcription":[{"text":"${latin(bytes("的宴見。"))}","tokens":[{"text":"${latin(bytes("的"))}","offsets":{"from":0,"to":100}},{"text":"${latin(yan.slice(0, 2))}","offsets":{"from":100,"to":200}},{"text":"${latin(yan.slice(2))}","offsets":{"from":200,"to":300}},{"text":"${latin(bytes("見"))}","offsets":{"from":300,"to":400}},{"text":"${latin(bytes("。"))}","offsets":{"from":400,"to":450}}]}]}`;
	const file = Uint8Array.from(json, (c) => c.charCodeAt(0));
	const out = parseWhisperJson(file);
	assert.deepEqual(out.words.map((w) => w.text), ["的", "宴", "見。"]);
	assert.equal(out.text, "的宴見。");
	// Plain UTF-8 bytes of an ordinary file read the same way.
	const plain = parseWhisperJson(new TextEncoder().encode(JSON.stringify({ result: { language: "fr" }, transcription: [{ text: " Bonjour à tous", tokens: [tok(" Bonjour", 0, 400), tok(" à", 400, 500), tok(" tous", 500, 900)] }] })));
	assert.deepEqual(plain.words.map((w) => w.text), ["Bonjour", "à", "tous"]);
	assert.equal(plain.language, "fr");
});
