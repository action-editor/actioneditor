/**
 * The tab Director's plain answers are given what the files say.
 *
 *   tsx --test test/director-file-facts.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { DirectorClipFile } from "../lib/ai-director/clip-sources";
import { asksAboutFiles, FACT_CHARS, FACT_FILES, filesSayFacts } from "../lib/ai-director/file-facts";

const file = (n: number): DirectorClipFile => ({ fileId: `f${n}`, provider: "Local", name: `clip-${n}.mp4` });

test("a question about what a file holds is one to read the files for", () => {
	for (const q of ["Summarize this file", "summarise the interview for me", "What is this video about?", "what does she say about pricing", "Give me a recap", "what did they talk about in the second clip"]) {
		assert.equal(asksAboutFiles(q, 0), true, q);
	}
	for (const q of ["How do I add captions?", "what can you do", "where is the export button"]) assert.equal(asksAboutFiles(q, 0), false, q);
	assert.equal(asksAboutFiles("how long is it", 1), true, "a file named in the message is always read");
});

test("the facts name each file with its words, say which has no transcript, and never throw", async () => {
	const asked: string[] = [];
	const long = "word ".repeat(2000).trim();
	const facts = await filesSayFacts([file(1), file(2), file(3), file(4), file(5)], async (tool, args) => {
		asked.push(`${tool}:${String(args.fileId)}`);
		if (args.fileId === "f1") return { ok: true, result: { fileId: "f1", status: "done", text: "We  open the market\nat nine.", wordCount: 6 } };
		if (args.fileId === "f2") return { ok: true, result: { fileId: "f2", status: "none", note: "Not transcribed yet." } };
		return { ok: true, result: { fileId: "f3", status: "done", text: long } };
	});
	assert.deepEqual(asked, ["source_get_transcript:f1", "source_get_transcript:f2", "source_get_transcript:f3"], `at most ${FACT_FILES} files are read`);
	assert.match(facts, /^WHAT THE FILES SAY /);
	assert.match(facts, /- clip-1\.mp4 \(transcribed\): "We open the market at nine\."/);
	assert.match(facts, /- clip-2\.mp4: not transcribed yet/);
	assert.match(facts, /- clip-3\.mp4 \(transcribed\): "word .*… \(cut here; the rest is not shown\)"/);
	assert.ok(facts.length < FACT_CHARS * 2, "a long transcript is cut");
	assert.match(facts, /\(2 more files not read for this answer\.\)$/);

	assert.equal(await filesSayFacts([], async () => ({ ok: true })), "");
	assert.equal(await filesSayFacts([file(1)], async () => ({ ok: false, error: "gone" })), "");
	assert.equal(
		await filesSayFacts([file(1)], async () => {
			throw new Error("no store");
		}),
		"",
	);
});

test("the tab Director hands the facts to its plain answer, and only for files on This computer", () => {
	const runtime = readFileSync("lib/ai-director/director-runtime.ts", "utf8");
	const at = runtime.indexOf('intent.intent === "question" || intent.intent === "help"');
	const branch = runtime.slice(at, runtime.indexOf("explainDirectorStep({", at) + 600);
	assert.match(branch, /if \(tabDirector\(\)\) \{/);
	assert.match(branch, /\.filter\(\(f\) => f\.provider === "Local"\)/);
	assert.match(branch, /asksAboutFiles\(request, named\.length\)\) facts = await filesSayFacts\(about, invokeDirectorServerTool\)/);
	assert.match(branch, /facts: facts \|\|/);
});
