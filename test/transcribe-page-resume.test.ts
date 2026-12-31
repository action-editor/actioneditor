/**
 * A transcription that runs in a page (a person's tab, their Space's Chrome)
 * saves its words after every chunk. A retry has to read them back: the
 * first retry on a CPU Space heard all 13 chunks of a file again after 11
 * were saved, and its first chunk overwrote them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mergeTranscriptParts, transcribeMediaUrl, transcribeMultiPart } from "../lib/transcript/browser";
import {
	failedWithWords,
	PARTS_RESUME_MARK,
	FRESH_ROW_MS,
	loadSavedTranscribeResume,
	localTranscribeResume,
	noteStoppedHere,
	pageTranscribeResume,
	readUnfinished,
	resumeMarks,
	resumeStartChunk,
	STILL_GROWING_MS,
	stoppedHere,
} from "../lib/transcript/page-resume";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");
const words = [
	{ text: "Hello", start: 0.2, end: 0.6 },
	{ text: "there", start: 0.7, end: 1.1 },
];

test("a row that stopped part-way resumes after its saved chunks", () => {
	const resume = pageTranscribeResume({
		transcript_status: "processing",
		transcript_json: { words },
		transcript_chunks_done: 11,
		transcript_chunks_total: 13,
	});
	assert.deepEqual(resume, { startChunk: 11, chunksTotal: 13, words, unit: "chunks", language: null });
});

test("a failed row keeps its saved chunks", () => {
	const resume = pageTranscribeResume({
		transcript_status: "failed",
		transcript_json: { words },
		transcript_chunks_done: 4,
		transcript_chunks_total: 13,
	});
	assert.equal(resume?.startChunk, 4);
});

test("nothing to resume from: finished, no count, every chunk done, or no words", () => {
	const base = { transcript_json: { words }, transcript_chunks_done: 4, transcript_chunks_total: 13 };
	assert.equal(pageTranscribeResume(null), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "done" }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_done: 0 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_total: 0 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_chunks_done: 13 }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_json: null }), null);
	assert.equal(pageTranscribeResume({ ...base, transcript_status: "processing", transcript_json: { words: [] } }), null);
});

test("words with no text or no time are left out, and a row of only those does not resume", () => {
	const mixed = [...words, { text: " ", start: 2, end: 3 }, { text: "x", start: "2", end: 3 }, null];
	const row = { transcript_status: "processing", transcript_chunks_done: 2, transcript_chunks_total: 5 };
	assert.deepEqual(pageTranscribeResume({ ...row, transcript_json: { words: mixed } })?.words, words);
	assert.equal(pageTranscribeResume({ ...row, transcript_json: { words: [{ text: "", start: 0, end: 1 }] } }), null);
});

test("a run keeps saved words only when it can place them", () => {
	const ok = { startChunk: 11, savedWords: 900, savedTotal: 13, totalChunks: 13 };
	assert.equal(resumeStartChunk(ok), 11);
	// The Transcribe button passes no total: the count is taken as this run's.
	assert.equal(resumeStartChunk({ ...ok, savedTotal: undefined }), 11);
	// Saved against another count (a split source's parts, another chunking).
	assert.equal(resumeStartChunk({ ...ok, savedTotal: 3 }), 0);
	// No words to put in front, or a start past the end of the file.
	assert.equal(resumeStartChunk({ ...ok, savedWords: 0 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 14 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 0 }), 0);
	assert.equal(resumeStartChunk({ ...ok, startChunk: 1.5 }), 0);
});

test("the page's transcribe job reads the saved chunks and hands them to the transcriber", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /resume = pageTranscribeResume\(found\)/);
	assert.match(handlers, /opts\.resume\?\.unit === "chunks"/);
	assert.match(handlers, /startChunk: opts\.resume\.startChunk/);
	assert.match(handlers, /partialWords: opts\.resume\.words/);
	assert.match(handlers, /partialChunksTotal: opts\.resume\.chunksTotal/);
	// source_transcribe's single-file run passes what it read.
	assert.match(handlers, /signal,\n\t\tresume,\n\t\}\);/);
});

test("the transcript read says how far a part-done row got", () => {
	const route = read("app/api/external-transcripts/route.ts");
	assert.match(route, /transcript_chunks_done: \(row\.transcript_chunks_done as number\) \?\? 0/);
	assert.match(route, /transcript_chunks_total: \(row\.transcript_chunks_total as number\) \?\? 0/);
});

test("the transcriber starts where resumeStartChunk says", () => {
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /const firstChunk = resumeStartChunk\(/);
	assert.match(browser, /for \(let i = firstChunk; i < totalChunks; i\+\+\)/);
});

test("a split source's save says its counts are parts, and only a split run resumes from it", () => {
	const row = {
		transcript_status: "processing",
		transcript_json: { words, ...PARTS_RESUME_MARK },
		transcript_chunks_done: 2,
		transcript_chunks_total: 4,
	};
	assert.equal(pageTranscribeResume(row)?.unit, "parts");
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /transcript: \{ \.\.\.mergedSoFar, \.\.\.PARTS_RESUME_MARK, languageHeard: mergedSoFar\.language \}/);
	assert.match(handlers, /resume\?\.unit === "parts"\s*\? \{ partsDone: resume\.startChunk, partsTotal: resume\.chunksTotal, words: resume\.words, language: resume\.language \}/);
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /for \(let i = firstPart; i < parts\.length; i\+\+\)/);
});

test("parts merged onto saved words give the transcript all the parts give together", () => {
	const part = (texts: string[], gap = 1) => ({
		model: "m",
		language: "en",
		text: texts.join(" "),
		words: texts.map((text, i) => ({ text, start: i * gap + 0.1, end: i * gap + 0.6 })),
		duration_sec: texts.length * gap,
	});
	// Three 6 s parts, each starting 4 s after the last (2 s shared).
	const parts = [
		{ startSec: 0, overlapSec: 0, result: part(["a", "b", "c", "d", "e", "f"]) },
		{ startSec: 4, overlapSec: 2, result: part(["e", "f", "g", "h", "i", "j"]) },
		{ startSec: 8, overlapSec: 2, result: part(["i", "j", "k", "l", "m", "n"]) },
	];
	const whole = mergeTranscriptParts(parts, 14);
	const saved = mergeTranscriptParts(parts.slice(0, 2), 14);
	const resumed = mergeTranscriptParts(parts.slice(2), 14, saved.words);
	assert.deepEqual(resumed.words.map((w) => w.text), whole.words.map((w) => w.text));
	assert.equal(resumed.text, "a b c d e f g h i j k l m n");
	assert.equal(resumed.duration_sec, 14);
});

test("a retry hears the rest of the file in the language the saved part was heard in", () => {
	// A split source's third part, left to name its own language on a retry,
	// came back as Welsh on a person's Space (an English speech).
	const row = {
		transcript_status: "processing",
		transcript_json: { words, languageHeard: "en" },
		transcript_chunks_done: 2,
		transcript_chunks_total: 5,
	};
	assert.equal(pageTranscribeResume(row)?.language, "en");
	// A save from before the language was kept says nothing: Whisper names it.
	assert.equal(pageTranscribeResume({ ...row, transcript_json: { words, language: "en" } })?.language, null);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /language: opts\.resume\.language,/);
	assert.match(handlers, /\.\.\.\(cp\.language \? \{ languageHeard: cp\.language \} : \{\}\)/);
	const browser = read("lib/transcript/browser.ts");
	assert.match(browser, /language: opts\.language \?\? heard \?\? done\[0\]\?\.result\.language \?\? null/);
});

/** Runs `fn` as a machine's page whose sound decodes to `seconds` of tone and whose Whisper hears a word a second, so no gap is heard again. */
async function asListeningPage(seconds: number, fn: (said: string[]) => Promise<void>): Promise<void> {
	const g = globalThis as unknown as Record<string, unknown>;
	const before = { window: g.window, OfflineAudioContext: g.OfflineAudioContext, fetch: g.fetch };
	const said: string[] = [];
	const samples = new Float32Array(seconds * 16_000).fill(0.2);
	class Decoder {
		async decodeAudioData() {
			return { duration: seconds };
		}
		async close() {}
	}
	class Renderer {
		destination = {};
		createBufferSource() {
			return { buffer: null, connect() {}, start() {} };
		}
		async startRendering() {
			return { getChannelData: () => samples };
		}
	}
	g.window = {
		__isSaladWorker: true,
		location: { origin: "https://example.test" },
		addEventListener() {},
		removeEventListener() {},
		AudioContext: Decoder,
		__CFS_aiLoaded: () => ({ stt: true, tts: false }),
		__CFS_sttGenerate: async (wav: Blob) => {
			said.push("stretch");
			const long = Math.floor((wav.size - 44) / 2 / 16_000);
			return { text: "", words: Array.from({ length: long }, (_, i) => ({ text: `w${i}`, start: i, end: i + 0.8 })), language: "en" };
		},
	};
	g.OfflineAudioContext = Renderer;
	g.fetch = async () => new Response(new Blob([new Uint8Array(64)], { type: "audio/mpeg" }), { status: 200 });
	try {
		await fn(said);
	} finally {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete g[key];
			else g[key] = value;
		}
	}
}

test("between two stretches of a file, and two parts of a split one, other work has its turn", async () => {
	await asListeningPage(150, async (said) => {
		const whole = await transcribeMediaUrl({
			url: "https://example.test/talk.mp3",
			mediaType: "audio",
			language: "en",
			onChunkComplete: () => void said.push("saved"),
			betweenChunks: async () => void said.push("turn"),
		});
		const stretches = said.filter((s) => s === "stretch").length;
		assert.ok(stretches >= 3, `${stretches} stretches`);
		// After each stretch is saved, and not after the last one: the file is done then.
		assert.deepEqual(said, Array.from({ length: stretches }, (_, i) => (i + 1 < stretches ? ["stretch", "saved", "turn"] : ["stretch", "saved"])).flat());
		assert.ok(whole.words.length >= 149, `${whole.words.length} words`);

		said.length = 0;
		await transcribeMultiPart(
			[{ url: "https://example.test/a.mp3", startSec: 0 }, { url: "https://example.test/b.mp3", startSec: 150 }],
			{ mediaType: "audio", language: "en", betweenChunks: async () => void said.push("turn") },
		);
		assert.equal(said.filter((s) => s === "turn").length, 2 * (stretches - 1) + 1);
	});
});

test("on a machine the page's transcribe jobs give those turns to the jobs waiting for it", () => {
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.equal(handlers.match(/betweenChunks: letWaitingJobsRun,/g)?.length, 2, "a whole file and a split one");
	assert.match(handlers, /async function letWaitingJobsRun\(\): Promise<void> \{\n\tconst \{ runWaitingJobs \} = await import\("\.\/mcp-relay-client"\);\n\tawait runWaitingJobs\(\);/);
	const relay = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	const body = relay.slice(relay.indexOf("export async function runWaitingJobs()"));
	assert.ok(body.indexOf("await giveWay();") > 0 && body.indexOf("await giveWay();") < body.indexOf("await lendWork("), "an edit's own page goes first");
});

test("the Transcribe button's saves say what they count and the language, and read back so", async () => {
	const g = globalThis as unknown as Record<string, unknown>;
	const before = g.fetch;
	const asked: string[] = [];
	let row: Record<string, unknown> = {};
	g.fetch = async (url: string) => {
		asked.push(url);
		return Response.json({ items: { "a b": row } });
	};
	const saved = (progress: Parameters<typeof resumeMarks>[0], status = "processing") => ({
		transcript_status: status,
		transcript_json: { words, ...resumeMarks(progress) },
		transcript_chunks_done: 2,
		transcript_chunks_total: 3,
	});
	try {
		const file = { provider: "HighLevel", fileId: "a b", sourceId: "loc" };
		row = saved({ unit: "parts", language: "en" });
		const parts = await loadSavedTranscribeResume(file);
		assert.deepEqual([parts?.unit, parts?.startChunk, parts?.chunksTotal, parts?.language], ["parts", 2, 3, "en"]);
		const query = new URL(asked[0], "https://example.test").searchParams;
		assert.deepEqual([query.get("provider"), query.get("fileIds"), query.get("sourceId")], ["HighLevel", "a b", "loc"]);
		// A run that failed keeps its words; one that finished is heard afresh.
		row = saved({ language: "ja" }, "failed");
		const chunks = await loadSavedTranscribeResume(file);
		assert.deepEqual([chunks?.unit, chunks?.language], ["chunks", "ja"]);
		row = saved({ language: "en" }, "done");
		assert.equal(await loadSavedTranscribeResume(file), null);
		g.fetch = async () => {
			throw new Error("offline");
		};
		assert.equal(await loadSavedTranscribeResume(file), null, "nothing to read: from the start");
	} finally {
		g.fetch = before;
	}
	const local = localTranscribeResume({ words, chunksDone: 2, chunksTotal: 3, ...resumeMarks({ language: "es" }) });
	assert.deepEqual([local?.unit, local?.startChunk, local?.language], ["chunks", 2, "es"]);
	assert.equal(localTranscribeResume(null), null);
});

test("a resumed run hears only what is left, in the language already heard: a whole file and a split one", async () => {
	await asListeningPage(150, async (said) => {
		const w = (globalThis as unknown as { window: { __CFS_sttGenerate: (wav: Blob, opts?: { language?: string | null }) => Promise<unknown> } }).window;
		const hear = w.__CFS_sttGenerate;
		const languages: unknown[] = [];
		w.__CFS_sttGenerate = (wav, opts) => {
			languages.push(opts?.language ?? null);
			return hear(wav, opts);
		};
		const saves: Array<{ done: number; language?: string | null }> = [];
		const spoken = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `s${i}`, start: i, end: i + 0.8 }));
		await transcribeMediaUrl({
			url: "https://example.test/talk.mp3",
			mediaType: "audio",
			startChunk: 1,
			partialChunksTotal: 3,
			partialWords: spoken(60),
			language: "fr",
			onChunkComplete: (cp) => void saves.push({ done: cp.chunksDone, language: cp.language }),
		});
		assert.deepEqual(saves, [{ done: 2, language: "fr" }, { done: 3, language: "fr" }]);
		assert.ok(languages.length === 2 && languages.every((l) => l === "fr"), String(languages));

		said.length = 0;
		languages.length = 0;
		const partsSaved: number[] = [];
		const merged = await transcribeMultiPart(
			[{ url: "https://example.test/a.mp3", startSec: 0 }, { url: "https://example.test/b.mp3", startSec: 150 }],
			{
				mediaType: "audio",
				resume: { partsDone: 1, partsTotal: 2, words: spoken(150), language: "fr" },
				onPartComplete: (_, i) => void partsSaved.push(i),
			},
		);
		assert.deepEqual(partsSaved, [1], "the first part is not heard again");
		assert.ok(languages.length === 3 && languages.every((l) => l === "fr"), String(languages));
		assert.equal(merged.words[0].text, "s0");
		assert.ok(merged.words.length >= 299, `${merged.words.length} words`);
	});
});

test("a transcript that could not be saved fails its job, which the queue then runs again; progress that was not kept does not", async () => {
	const { defaultMcpRelayHandlers } = await import("../packages/actioneditor-editor/services/mcp-relay-handlers");
	const { isRetryableBrowserError } = await import("../lib/mcp/retryable");
	const wait = globalThis.setTimeout;
	/** The job of a one-minute file whose saves the server answers with `code`: what it sent, and how it ended. */
	const run = async (code: (status: string, nth: number) => number) => {
		const sent: string[] = [];
		let ended = "";
		await asListeningPage(60, async () => {
			const g = globalThis as unknown as Record<string, unknown>;
			const media = g.fetch as () => Promise<Response>;
			g.fetch = async (url: string, init?: { method?: string; body?: string }) => {
				if (!String(url).startsWith("/api/external-transcripts")) return media();
				if (init?.method !== "PATCH") return Response.json({ items: {} });
				const { status } = JSON.parse(String(init.body)) as { status: string };
				sent.push(status);
				return Response.json({}, { status: code(status, sent.filter((s) => s === status).length) });
			};
			// The two waits between its tries take no time here.
			globalThis.setTimeout = ((fn: () => void, ms?: number) => wait(fn, ms === 2_000 || ms === 4_000 ? 0 : ms)) as never;
			try {
				const args = { provider: "url", fileId: "f1", url: "https://example.test/talk.mp3", mediaType: "audio" };
				const result = (await defaultMcpRelayHandlers.source_transcribe(args, () => undefined, new AbortController().signal)) as { ok?: boolean };
				ended = result.ok ? "done" : "no answer";
			} catch (e) {
				ended = (e as Error).message;
			} finally {
				globalThis.setTimeout = wait;
			}
		});
		return { ended, done: sent.filter((s) => s === "done").length };
	};
	const never = await run((status) => (status === "done" ? 500 : 200));
	assert.deepEqual(never, { ended: "The transcript could not be saved.", done: 3 });
	assert.ok(isRetryableBrowserError(never.ended));
	assert.deepEqual(await run((status, nth) => (status === "done" && nth < 3 ? 503 : 200)), { ended: "done", done: 3 });
	assert.deepEqual(await run((status) => (status === "processing" ? 500 : 200)), { ended: "done", done: 1 });
});

test("the Transcribe button hands on what was saved, each kind of file its own", () => {
	const button = read("components/transcribe-button.tsx");
	assert.match(button, /await loadResume\?\.\(controller\.signal\)/, "read at the press");
	assert.match(button, /partList && resume\?\.unit === "parts" \? resume : null/);
	assert.match(button, /!partList && resume\?\.unit === "chunks" \? resume : null/);
	assert.match(button, /partsDone: savedParts\.startChunk,/);
	assert.match(button, /partialChunksTotal: savedChunks\.chunksTotal,\s*language: savedChunks\.language,/);
	assert.match(button, /unit: "parts",\s*language: mergedSoFar\.language,/);
	const list = read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(list, /transcript: \{ \.\.\.partial, \.\.\.resumeMarks\(progress\) \}/);
	for (const src of [list, read("packages/actioneditor-editor/editor/LocalTranscribeControl.tsx")]) assert.match(src, /loadResume=\{loadResume\}/);
});

test("the previewer tells words of a stopped run from a finished transcript and from one still arriving", () => {
	const row = (status: string, n: number) => ({ status, words: n, chunksDone: 2, chunksTotal: 5 });
	assert.deepEqual(readUnfinished(row("done", 40), null, 1000), { unfinished: null, growth: null });
	const opened = readUnfinished(row("processing", 40), null, 1_000_000);
	assert.deepEqual(opened.unfinished, { done: 2, total: 5, growing: false }, "a first read offers Resume");
	const same = readUnfinished(row("processing", 40), opened.growth, 1_003_000);
	assert.equal(same.unfinished?.growing, false);
	const grew = readUnfinished(row("processing", 55), same.growth, 1_006_000);
	assert.equal(grew.unfinished?.growing, true, "more words since: another machine is on it");
	assert.equal(readUnfinished(row("processing", 55), grew.growth, 1_006_000 + STILL_GROWING_MS - 1).unfinished?.growing, true);
	assert.equal(readUnfinished(row("processing", 55), grew.growth, 1_006_000 + STILL_GROWING_MS).unfinished?.growing, false, "quiet for long: it stopped");
	assert.equal(readUnfinished(row("failed", 70), grew.growth, 1_007_000).unfinished?.growing, false);
	const none = readUnfinished(row("processing", 0), null, 1_000_000);
	assert.equal(none.unfinished, null, "a job with no words yet is only running");
	assert.equal(readUnfinished(row("processing", 12), none.growth, 1_050_000).unfinished?.growing, true);
});

test("the previewer's button saves as it goes, carries on from there, and never takes part of a transcript for all of it", () => {
	const control = read("packages/actioneditor-editor/editor/PreviewTranscribeControl.tsx");
	assert.match(control, /loadResume=\{\(signal\) => loadSavedTranscribeResume\(\{ provider, fileId, sourceId \}, signal\)\}/);
	assert.match(control, /onChunkComplete=\{[\s\S]*?status: "processing"[\s\S]*?\.\.\.resumeMarks\(p\)[\s\S]*?chunksDone: p\.chunksDone/);
	const dialog = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(dialog, /: !unfinished && \(words\.length > 0 \|\| !!fallbackText\);/);
	assert.match(dialog, /rowControl=\{sequenceTranscribing \? null : rowTranscribe\}/);
});

test("a row another machine wrote lately offers no Resume, one stopped in this browser does", () => {
	const row = { status: "processing", words: 40, chunksDone: 2, chunksTotal: 5 };
	assert.equal(readUnfinished({ ...row, ageMs: 20_000 }, null, 1_000_000).unfinished?.growing, true, "told at the first read");
	assert.equal(readUnfinished({ ...row, ageMs: FRESH_ROW_MS }, null, 1_000_000).unfinished?.growing, false, "left long ago");
	assert.equal(readUnfinished({ ...row, ageMs: 20_000, stopped: true }, null, 1_000_000).unfinished?.growing, false);
	const g = globalThis as { localStorage?: unknown };
	const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	const kept = new Map<string, string>();
	Object.defineProperty(g, "localStorage", {
		configurable: true,
		value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
	});
	try {
		assert.equal(stoppedHere("GHL", "f1", 2), false);
		noteStoppedHere("GHL", "f1", 2);
		assert.equal(stoppedHere("GHL", "f1", 2), true);
		assert.equal(stoppedHere("GHL", "f1", 3), false, "another machine has carried on");
		assert.equal(stoppedHere("GHL", "f2", 2), false);
		noteStoppedHere("GHL", "f1", null);
		assert.equal(stoppedHere("GHL", "f1", 2), false);
	} finally {
		if (had) Object.defineProperty(globalThis, "localStorage", had);
		else Reflect.deleteProperty(g, "localStorage");
	}
});

test("a paused run whose job was cancelled still shows its words and offers Resume", () => {
	// Live, 2026-12-27: Pause cancelled the job, the row went to failed with 316 words, and the previewer said "No transcript for this file yet".
	const row = { transcript_status: "failed", transcript_json: { words }, transcript_chunks_done: 2, transcript_chunks_total: 13 };
	assert.equal(failedWithWords(row), true);
	assert.equal(failedWithWords({ ...row, transcript_json: { words: [] } }), false);
	assert.equal(failedWithWords({ ...row, transcript_status: "done" }), false);
	assert.equal(failedWithWords(null), false);
	assert.deepEqual(readUnfinished({ status: "failed", words: 316, chunksDone: 2, chunksTotal: 13, ageMs: 1000 }, null, 1_000_000).unfinished, { done: 2, total: 13, growing: false });
	assert.match(read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx"), /transcriptHasWordTimings\(item\) \|\| failedWithWords\(item\)/);
	assert.match(read("app/api/external-transcripts/route.ts"), /transcript_updated_at: \(row\.transcript_updated_at as string \| null\) \?\? null/, "the previewer goes by it");
});
