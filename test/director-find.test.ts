/**
 * "Find the shot with the coffee cup" asked of the Director is a search over
 * the media (media_search), answered as a list of moments without a model
 * call, and the beat board reads its evidence from the same search.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gatherEvidence } from "../lib/ai-director/evidence";
import { directorAskForReply } from "../lib/ai-director/choice-prompts";
import type { DirectorClipFile } from "../lib/ai-director/clip-sources";
import {
	detectFindRequest,
	detectLookRequest,
	FIND_LIMIT,
	FIND_MAX_LINES,
	findReply,
	findSearchArgs,
	findSpan,
	mediaSearchOutputOf,
	runFindTurn,
} from "../lib/ai-director/look";
import { mergeLocalLibraryHits, rawToolResult } from "../lib/ai-director/run-mcp-tool";
import { emptyClipSpec } from "../lib/clip/clip-spec";
import type { MomentHit } from "../lib/media/search/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const VIDEO: DirectorClipFile = { fileId: "v1", provider: "HighLevel", sourceId: "conn-1", name: "kitchen.mp4", url: "https://x.test/kitchen.mp4" };
const LOCAL: DirectorClipFile = { fileId: "f1", provider: "Local", name: "clip.mp4", contentType: "video/mp4" };

function moment(over: Partial<MomentHit> = {}): MomentHit {
	return {
		provider: "HighLevel",
		fileId: "v1",
		sourceId: "conn-1",
		name: "kitchen.mp4",
		url: null,
		t0: 42.3,
		t1: 47.6,
		score: 1.6,
		matchedOn: ["transcript", "caption"],
		snippet: "a man pours coffee into a cup",
		stillUrl: null,
		...over,
	};
}

/** A fake clock: sleep moves it, so a 45 s wait takes no time. */
function clock() {
	let t = 0;
	return {
		now: () => t,
		sleep: async (ms: number) => {
			t += ms;
		},
	};
}

test("a search for a moment is a find, with the thing to find and no asking words", () => {
	assert.deepEqual(detectFindRequest("find the shot with the coffee cup"), { query: "coffee cup", visual: false, scope: "pipeline" });
	assert.deepEqual(detectFindRequest("Where does she say \u201cfree shipping\u201d?"), { query: "free shipping", visual: false, scope: "pipeline" });
	assert.deepEqual(detectFindRequest("which video shows the kitchen"), { query: "kitchen", visual: false, scope: "pipeline" });
	assert.deepEqual(detectFindRequest("search my files for the logo reveal"), { query: "logo reveal", visual: false, scope: "all" });
	assert.deepEqual(detectFindRequest("find clips of dogs playing"), { query: "dogs playing", visual: false, scope: "pipeline" });
	assert.deepEqual(detectFindRequest("show me where the dog jumps"), { query: "dog jumps", visual: false, scope: "pipeline" });
	assert.equal(detectFindRequest("Can you find the clip where she mentions the discount code?")?.query, "discount code");
	assert.equal(detectFindRequest("find every time he talks about pricing")?.query, "pricing");
	assert.equal(detectFindRequest("in which clip does the dog appear")?.query, "dog");
	assert.equal(detectFindRequest("is there a shot with the logo")?.query, "logo");
	assert.equal(detectFindRequest("find beach footage")?.query, "beach");
	assert.equal(detectFindRequest("when does the chef use the knife")?.query, "chef knife");
	// Words said keep their "and": a second step is "and add it", not "and save".
	assert.equal(detectFindRequest("where does she say buy now and save")?.query, "buy now and save");
	// The place between the noun and the thing, and what to report after it.
	assert.deepEqual(detectFindRequest("Find the moment in my files where a senior citizen is at a bazaar, and tell me the file and time."), {
		query: "senior citizen is at a bazaar",
		visual: false,
		scope: "all",
	});
	assert.equal(detectFindRequest("find the clip in my videos with the red car")?.query, "red car");
	assert.equal(detectFindRequest("find the part on this computer where she mentions the discount code")?.query, "discount code");
	assert.equal(detectFindRequest("find the shot with the coffee cup and tell me which file")?.query, "coffee cup");
	assert.equal(detectFindRequest("find the shot with the coffee cup, then show me the timestamp")?.query, "coffee cup");
	assert.equal(detectFindRequest("find where the hosts show me the files")?.query, "hosts show me the files");
});

test("a request to make something, a look, or footage from elsewhere is not a find", () => {
	for (const text of [
		"make a clip of the coffee cup",
		"make a clip of the part where she says free shipping",
		"describe this video",
		"what is in this video",
		"What's in this video?",
		"find the scene cuts in this video",
		"find clip ideas",
		"find the best clips",
		"which video should I use",
		"which clip is the best",
		"where is the export button",
		"when does the video start",
		"find stock footage of beaches",
		"find the shot with the dog and add it to the timeline",
		"get clips from the interview",
		"find 5 clips",
		"How do I add captions?",
		"2",
		"BACKGROUND JOB done tool=media_search jobId=j",
		"find the shot at https://x.test/a.mp4",
	]) {
		assert.equal(detectFindRequest(text, [LOCAL]), null, text);
	}
});

test("look and find never both claim a message, whichever is asked first", () => {
	// Describe phrasing: the look takes it, the find does not.
	for (const text of ["describe this video", "What's in this video?", "Find the scene cuts in this video", "What is the person holding in this video at 3s and 12s?"]) {
		assert.ok(detectLookRequest(text, [LOCAL]), text);
		assert.equal(detectFindRequest(text, [LOCAL]), null, text);
	}
	// Search phrasing over a picked video: the find takes it, and the look yields.
	for (const text of ["find the shot that looks like a sunset", "is there a shot with the logo", "which clip is the dog in"]) {
		assert.ok(detectFindRequest(text, [LOCAL]), text);
		assert.equal(detectLookRequest(text, [LOCAL]), null, text);
	}
	// The router asks the look first, then the find, both before any flow.
	const runtime = read("lib/ai-director/director-runtime.ts");
	const lookAt = runtime.indexOf("detectLookRequest(request, opts.files)");
	const findAt = runtime.indexOf("detectFindRequest(findText, picked)");
	assert.ok(lookAt > 0 && findAt > lookAt, "look before find");
	assert.ok(findAt < runtime.indexOf("await runStoryboardTurn({"), "find before the storyboard");
});

test("a search no pattern caught is still a search: the model names it, and the thing to find", async () => {
	const { validateIntent } = await import("../lib/ai-director/storyboard-schema");
	assert.deepEqual(validateIntent({ intent: "find", sourceHint: "a senior citizen at a bazaar" }), { intent: "find", sourceHint: "a senior citizen at a bazaar" });
	assert.match(read("lib/ai-director/intent.ts"), /find \(look in their own videos and files[^)]*sourceHint\)/);
	// It runs the find, before the help text answers.
	const runtime = read("lib/ai-director/director-runtime.ts");
	const soughtAt = runtime.indexOf('intent.intent === "find"');
	assert.ok(soughtAt > 0 && soughtAt < runtime.indexOf('intent.intent === "question" || intent.intent === "help"'), "find before help");
	assert.match(runtime.slice(soughtAt, soughtAt + 500), /runFindTurn\(\s*\{ query: sought/);
});

test("looks like, similar to and resembles ask for the looks-like pass; a spoken phrase never does", () => {
	assert.deepEqual(detectFindRequest("find the shot that looks like a sunset"), { query: "sunset", visual: true, scope: "pipeline" });
	assert.deepEqual(detectFindRequest("find shots similar to the beach scene"), { query: "beach", visual: true, scope: "pipeline" });
	assert.equal(detectFindRequest("find the clip that resembles the logo")?.visual, true);
	assert.equal(detectFindRequest("find the shot with the coffee cup")?.visual, false);
	assert.equal(detectFindRequest("where does she say it looks like rain")?.visual, false);
});

test("the scope: picked files, the pipeline, or everything", () => {
	assert.equal(detectFindRequest("find the shot with the coffee cup", [VIDEO])?.scope, "picked");
	assert.equal(detectFindRequest("find the logo in this video", [VIDEO])?.scope, "picked");
	assert.equal(detectFindRequest("find the logo in this video")?.scope, "pipeline", "nothing picked: the pipeline");
	assert.equal(detectFindRequest("find the shot with the logo in my pipeline", [VIDEO])?.scope, "pipeline");
	assert.equal(detectFindRequest("which of my videos mentions free shipping", [VIDEO])?.scope, "all");
	const picked = findSearchArgs({ query: "logo", visual: false, scope: "picked" }, { picked: [VIDEO, VIDEO], pipelineId: "p1" });
	assert.deepEqual(picked, { q: "logo", fileIds: ["v1"], limit: FIND_LIMIT }, "the files, not the pipeline: the server would intersect them");
	assert.deepEqual(findSearchArgs({ query: "logo", visual: true, scope: "pipeline" }, { pipelineId: "p1" }), {
		q: "logo",
		pipelineId: "p1",
		visual: true,
		limit: 12,
	});
	assert.deepEqual(findSearchArgs({ query: "logo", visual: false, scope: "all" }, { picked: [VIDEO], pipelineId: "p1" }), { q: "logo", limit: 12 });
});

test("the reply lists moments best first in m:ss, eight at most, and offers to open one or keep it", () => {
	assert.equal(findSpan(42.3, 47.6), "0:42–0:48");
	assert.equal(findSpan(3725, 3725.2), "1:02:05");
	assert.equal(findSpan(61, 61), "1:01");
	const reply = findReply({ results: [], moments: [moment()] }, { query: "coffee cup" });
	assert.equal(
		reply,
		[
			"Found 1 moment for \u201ccoffee cup\u201d:",
			"1. kitchen.mp4 0:42–0:48 — a man pours coffee into a cup (spoken + caption)",
			"Say a number to open that moment, or to add it as a clip idea (clip_add_idea).",
		].join("\n"),
	);
	// The chat shows no picker under it.
	assert.equal(directorAskForReply(reply), null);
	const many = Array.from({ length: 11 }, (_, i) => moment({ fileId: `v${i}`, name: `take ${i}.mp4`, t0: i * 10, t1: i * 10 + 4, matchedOn: ["ocr"], snippet: `**SALE** ${i}` }));
	const long = findReply({ results: [], moments: many }, { query: "sale" });
	const numbered = long.split("\n").filter((l) => /^\d+\. /.test(l));
	assert.equal(numbered.length, FIND_MAX_LINES);
	assert.match(long, /^Found 11 moments for \u201csale\u201d, the best 8 here:/);
	assert.match(numbered[0], /^1\. take 0\.mp4 0:00–0:04 — SALE 0 \(on screen\)$/);
	const guest = findReply({ results: [], moments: [moment()] }, { guest: true });
	assert.doesNotMatch(guest, /clip_add_idea/);
	assert.match(guest, /Say a number to open that moment\.$/);
});

test("nothing found says what makes a file searchable, unless the search was cut short", () => {
	const none = findReply({ results: [], moments: [] }, { query: "llama" });
	assert.match(none, /^Nothing matched \u201cllama\u201d\. /);
	assert.match(none, /source_index_vision/);
	assert.match(findReply({ results: [], moments: [] }, { guest: true }), /Vision Index/);
	const cut = findReply({ results: [], moments: [], truncated: true }, { query: "llama" });
	assert.match(cut, /in the files searched/);
	assert.doesNotMatch(cut, /source_index_vision/);
	// The older tool's files-only shape still reads.
	const files = findReply(
		{ results: [{ id: "a", source: "shared", fileId: "a", name: "promo.mp4", url: null, matchedOn: "name", provider: "SharedStorage" }] },
		{ query: "promo" },
	);
	assert.match(files, /^Found 1 file for \u201cpromo\u201d:\n1\. promo\.mp4 \(file name\)\nSay a number to open that file\.$/);
	assert.deepEqual(mediaSearchOutputOf({ results: [] }), { results: [], moments: [] });
	assert.deepEqual(mediaSearchOutputOf(null), { results: [], moments: [] });
});

test("a find turn searches once, keeps the ids for the follow-up, and calls no model", async () => {
	const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const statuses: string[] = [];
	const turn = await runFindTurn(
		{ query: "coffee cup", visual: false, scope: "picked" },
		{
			transcript: "earlier",
			picked: [VIDEO],
			pipelineId: "p1",
			guest: false,
			onStatus: (s) => statuses.push(s),
			invoke: async (tool, args) => {
				calls.push({ tool, args });
				return { ok: true, result: { results: [], moments: [moment()] } };
			},
		},
	);
	assert.deepEqual(calls, [{ tool: "media_search", args: { q: "coffee cup", fileIds: ["v1"], limit: 12 } }]);
	assert.deepEqual(statuses, ["Searching for \u201ccoffee cup\u201d…"]);
	assert.equal(turn.waiting, true);
	assert.equal(turn.slideDraft, null);
	assert.match(turn.reply, /^Found 1 moment/);
	const [first, found] = turn.transcript.split("\n");
	assert.equal(first, "earlier");
	assert.match(found, /^FOUND \(media_search \u201ccoffee cup\u201d\): /);
	assert.deepEqual(JSON.parse(found.slice(found.indexOf("["))), [
		{ n: 1, provider: "HighLevel", fileId: "v1", sourceId: "conn-1", name: "kitchen.mp4", t0: 42.3, t1: 47.6 },
	]);
	const failed = await runFindTurn(
		{ query: "cup", visual: false, scope: "all" },
		{ transcript: "", guest: false, invoke: async () => ({ ok: false, error: "media_search failed (500)." }) },
	);
	assert.equal(failed.reply, "I couldn't search for \u201ccup\u201d: media_search failed (500).");
	assert.equal(failed.waiting, false);
});

test("an account's find also asks its cards by meaning, within the same files, and a guest's does not", async () => {
	const asked: Array<{ query: string; at: unknown }> = [];
	const meaning = async (query: string, at: { pipelineId?: string | null; fileIds?: readonly string[] }) => {
		asked.push({ query, at });
		return [moment({ fileId: "v2", name: "market.mp4", t0: 3, t1: 8, score: 0.5, matchedOn: ["meaning"], snippet: "An old man at a street market." })];
	};
	const turn = await runFindTurn(
		{ query: "senior citizen at a bazaar", visual: false, scope: "pipeline" },
		{ transcript: "", pipelineId: "p1", guest: false, meaning, invoke: async () => ({ ok: true, result: { results: [], moments: [] } }) },
	);
	assert.deepEqual(asked, [{ query: "senior citizen at a bazaar", at: { pipelineId: "p1", fileIds: undefined } }]);
	assert.match(turn.reply, /^Found 1 moment for \u201csenior citizen at a bazaar\u201d in this pipeline's Sources:\n1\. market\.mp4 0:03–0:08 — An old man at a street market\. \(means the same\)/);
	assert.equal(turn.waiting, true, "a moment found by meaning alone is an answer, so the search does not widen");

	const picked = await runFindTurn(
		{ query: "bazaar", visual: false, scope: "picked" },
		{ transcript: "", picked: [VIDEO], guest: false, meaning, invoke: async () => ({ ok: true, result: { results: [], moments: [moment()] } }) },
	);
	assert.deepEqual(asked[1], { query: "bazaar", at: { pipelineId: null, fileIds: ["v1"] } });
	assert.match(picked.reply, /^Found 2 moments/);

	// A failed meaning search leaves the words' answer whole; a guest's own search already covers its cards.
	const broken = await runFindTurn(
		{ query: "cup", visual: false, scope: "all" },
		{ transcript: "", guest: false, meaning: async () => Promise.reject(new Error("offline")), invoke: async () => ({ ok: true, result: { results: [], moments: [moment()] } }) },
	);
	assert.match(broken.reply, /^Found 1 moment/);
	const before = asked.length;
	await runFindTurn({ query: "cup", visual: false, scope: "all" }, { transcript: "", guest: true, meaning, invoke: async () => ({ ok: true, result: { results: [], moments: [] } }) });
	assert.equal(asked.length, before);
	const look = readFileSync("lib/ai-director/look.ts", "utf8");
	assert.match(look, /if \(typeof window === "undefined"\) return \[\];/, "outside a page there is no model to make the search's vector");
	assert.match(look, /searchAccountCardsByMeaning\(query, undefined, \{ possible: true, \.\.\.at \}\)/, "the search box's own path, narrowed as the find is");
	const service = readFileSync("packages/actioneditor-editor/services/account-meaning-search.ts", "utf8");
	assert.match(service, /embedMeaningQueryQuietly\(words/, "never asks to download the model");
	assert.match(service, /\.\.\.withinBody\(within\) \}, signal\)/);
	const route = readFileSync("app/api/cards/search/route.ts", "utf8");
	assert.equal(route.match(/recentReachableKeys\(supabase, userId, within\)/g)?.length, 2, "the pipeline or the files narrow what the server names, with a store or without");
});

test("a looks-like search waits on its job, follows a retry, and merges the moments with their names", async () => {
	const { now, sleep } = clock();
	const polled: string[] = [];
	const turn = await runFindTurn(
		{ query: "sunset", visual: true, scope: "pipeline" },
		{
			transcript: "",
			pipelineId: "p1",
			guest: false,
			now,
			sleep,
			invoke: async (tool, args) => {
				if (tool === "media_search") {
					assert.deepEqual(args, { q: "sunset", pipelineId: "p1", visual: true, limit: 12 });
					return {
						ok: true,
						result: {
							results: [{ id: "x", source: "ghl", fileId: "v1", name: "kitchen.mp4", url: null, matchedOn: "caption", provider: "HighLevel" }],
							moments: [moment({ t0: 5, t1: 8, score: 0.9, matchedOn: ["caption"], snippet: "orange sky" })],
							visual: { status: "running", jobId: "job-1", model: "clip", skippedFiles: 0 },
						},
					};
				}
				assert.equal(tool, "mcp_job_status");
				polled.push(String(args.jobId));
				if (polled.length === 1) return { ok: true, result: { status: "error", error: "tab closed", retryJobId: "job-2" } };
				if (polled.length === 2) return { ok: true, result: { jobId: "job-2", status: "running" } };
				return {
					ok: true,
					result: {
						jobId: "job-2",
						status: "done",
						result: {
							ok: true,
							crossFile: true,
							moments: [
								// Same file and start as a text moment: kept once.
								{ provider: "HighLevel", fileId: "v1", name: "v1", t0: 5, t1: 9, score: 0.6, matchedOn: ["visual"], snippet: "looks like sunset" },
								{ provider: "HighLevel", fileId: "v1", name: "v1", t0: 30, t1: 33, score: 0.7, matchedOn: ["visual"], snippet: "looks like sunset" },
							],
						},
					},
				};
			},
		},
	);
	assert.deepEqual(polled, ["job-1", "job-2", "job-2"]);
	assert.match(turn.reply, /^Found 2 moments/);
	assert.match(turn.reply, /\n2\. kitchen\.mp4 0:30–0:33 — looks like sunset \(looks like\)\n/);
	assert.doesNotMatch(turn.reply, /still running/);
});

test("a looks-like job still running after the wait is said, not dropped", async () => {
	const { now, sleep } = clock();
	let polls = 0;
	const turn = await runFindTurn(
		{ query: "sunset", visual: true, scope: "all" },
		{
			transcript: "",
			guest: false,
			now,
			sleep,
			invoke: async (tool) => {
				if (tool === "media_search") {
					return { ok: true, result: { results: [], moments: [], visual: { status: "running", jobId: "job-9", model: "clip", skippedFiles: 1 } } };
				}
				polls += 1;
				return { ok: true, result: { status: "pending" } };
			},
		},
	);
	assert.ok(polls >= 2 && polls <= 16, `polled ${polls} times in 45 s`);
	assert.match(turn.reply, /^Nothing matched \u201csunset\u201d in words yet\. The looks-like pass is still running \(job job-9\)/);
	assert.doesNotMatch(turn.reply, /source_index_vision/, "the looks-like pass may still find it");
	assert.equal(turn.waiting, false);
	// No looks-like index anywhere: said, once.
	const none = await runFindTurn(
		{ query: "sunset", visual: true, scope: "all" },
		{ transcript: "", guest: true, invoke: async () => ({ ok: true, result: { results: [], moments: [], visual: { status: "none", reason: "no file has a sentence index" } } }) },
	);
	assert.match(none.reply, /The looks-like pass did not run: no file has a sentence index$/);
});

test("evidence comes from one media_search per term, sorted back per file", async () => {
	const spec = emptyClipSpec();
	spec.brandTerms = ["FOLDHOME"];
	spec.hookSubjects = ["Elon Musk"];
	spec.beats = [
		{ id: "hook", label: "Hook", startSec: 0, endSec: 2, requires: { subjectsAny: ["Elon Musk"], visualAny: ["home unfolding"] } },
		{ id: "brand", label: "Brand", startSec: 2, endSec: 8, requires: { onScreenAny: ["FOLDHOME"] } },
	];
	const files: DirectorClipFile[] = Array.from({ length: 7 }, (_, i) => ({ fileId: `c${i}`, provider: "HighLevel", name: `take${i}.mp4` }));
	const statuses: string[] = [];
	const searched: Array<Record<string, unknown>> = [];
	const { now, sleep } = clock();
	const sources = await gatherEvidence(
		files,
		spec,
		async (file) => (file.fileId === "c0" ? { durationSec: 30, words: [{ text: "foldhome", start: 1, end: 1.4 }] } : null),
		(s) => statuses.push(s),
		{
			now,
			sleep,
			invoke: async (tool, args) => {
				if (tool === "mcp_job_status") {
					return {
						ok: true,
						result: { status: "done", result: { moments: [moment({ provider: "HighLevel", fileId: "c1", t0: 20, t1: 24, score: 0.7, matchedOn: ["visual"], snippet: "looks like home unfolding" })] } },
					};
				}
				searched.push(args);
				const q = String(args.q);
				const at = (over: Partial<MomentHit>) => moment({ provider: "HighLevel", sourceId: "box:1", ...over });
				if (q === "FOLDHOME") {
					return {
						ok: true,
						result: {
							results: [],
							moments: [
								at({ fileId: "c0", t0: 3, t1: 5, matchedOn: ["ocr"], snippet: "FOLDHOME homes", score: 0.8 }),
								at({ fileId: "c1", t0: 9, t1: 9, matchedOn: ["entity", "ocr"], snippet: "logo: FOLDHOME (0.91)", score: 1.95 }),
								at({ fileId: "elsewhere", t0: 1, t1: 2, matchedOn: ["ocr"], snippet: "FOLDHOME" }),
							],
						},
					};
				}
				if (q === "home unfolding") {
					return {
						ok: true,
						result: {
							results: [],
							moments: [at({ fileId: "c1", t0: 10, t1: 14, matchedOn: ["caption"], snippet: "a house unfolds on a lot", score: 0.9 })],
							visual: { status: "running", jobId: "vis-1", model: "clip", skippedFiles: 0 },
						},
					};
				}
				return { ok: true, result: { results: [], moments: [at({ fileId: "c2", t0: 1, t1: 1, matchedOn: ["entity"], snippet: "person: Elon Musk", score: 0.8 })] } };
			},
		},
	);
	// Brand first, each term once, the visual pass only for the visual term.
	assert.deepEqual(
		searched.map((a) => [a.q, a.visual ?? false, (a.sources as string[]).includes("visual")]),
		[
			["FOLDHOME", false, false],
			["home unfolding", true, true],
			["Elon Musk", false, false],
		],
	);
	for (const args of searched) {
		assert.deepEqual(args.fileIds, ["c0", "c1", "c2", "c3", "c4", "c5"], "the first six files");
		assert.equal(args.limit, 100);
		assert.ok(!(args.sources as string[]).includes("transcript"), "words come from the transcript");
	}
	assert.ok(statuses.includes("Searching FOLDHOME…") && statuses.includes("Searching Elon Musk…"));
	assert.equal(sources.length, 6);
	const [c0, c1, c2] = sources;
	assert.deepEqual(c0.words, [{ text: "foldhome", start: 1, end: 1.4 }]);
	assert.equal(c0.durationSec, 30);
	assert.deepEqual(c0.textLines, [{ text: "FOLDHOME homes", t0: 3, t1: 5 }]);
	assert.deepEqual(c1.textLines, [{ text: "logo: FOLDHOME (0.91)", t0: 9, t1: 9 }]);
	assert.deepEqual(c1.entities, [{ kind: "logo", label: "FOLDHOME", tSec: 9, score: 1 }]);
	assert.deepEqual(c1.visionHits, [
		{ query: "home unfolding", t0: 10, t1: 14, score: 0.9 },
		{ query: "home unfolding", t0: 20, t1: 24, score: 0.7 },
	]);
	assert.deepEqual(c2.entities, [{ kind: "person", label: "Elon Musk", tSec: 1, score: 0.8 }]);
	assert.deepEqual(c2.textLines, []);
});

test("evidence terms are capped at six, brand, then on-screen text, then looks, then people", async () => {
	const spec = emptyClipSpec();
	spec.brandTerms = ["A1", "A2"];
	spec.hookSubjects = ["P1"];
	spec.beats = [
		{ id: "b1", label: "One", startSec: 0, endSec: 4, requires: { onScreenAny: ["O1", "a1"], visualAny: ["V1", "V2"], subjectsAny: ["P2"] } },
		{ id: "b2", label: "Two", startSec: 4, endSec: null, requires: { onScreenAny: ["O2"] } },
	];
	const asked: string[] = [];
	await gatherEvidence([{ fileId: "x", provider: "HighLevel", name: "x.mp4" }], spec, async () => null, undefined, {
		invoke: async (_tool, args) => {
			asked.push(String(args.q));
			return { ok: false, error: "offline" };
		},
	});
	assert.deepEqual(asked, ["A1", "A2", "O1", "O2", "V1", "V2"]);
	assert.deepEqual(await gatherEvidence([], spec, async () => null), []);
	// The evidence pass keeps no per-file vision calls of its own.
	const flow = read("lib/ai-director/evidence.ts");
	assert.doesNotMatch(flow, /"source_list_text"|"source_list_entities"|"source_search_vision"/);
});

test("the Director may pick both search tools, signed in or not", async () => {
	const { BROWSER_TOOL_ALLOW_LIST, GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	for (const name of ["media_search", "media_find_similar"]) {
		assert.ok((BROWSER_TOOL_ALLOW_LIST as readonly string[]).includes(name), name);
		assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes(name), name);
	}
	assert.ok((BROWSER_TOOL_ALLOW_LIST as readonly string[]).includes("clip_add_idea"), "the reply's clip idea offer");
	const { guestLocalTool } = await import("../lib/ai-director/guest-tools");
	const search = guestLocalTool("media_search");
	const similar = guestLocalTool("media_find_similar");
	assert.ok(search && similar);
	assert.equal(search.inputSchema.required?.[0], "q");
	assert.equal(similar.inputSchema.required?.[0], "fileId");
	await assert.rejects(() => search.run({}), /q is required/);
	await assert.rejects(() => similar.run({}), /fileId is required/);
});

function searchCalls(answers: Array<{ results: unknown[]; moments: unknown[] }>) {
	const calls: Array<Record<string, unknown>> = [];
	const invoke = async (_tool: string, args: Record<string, unknown>) => {
		calls.push(args);
		return { ok: true, result: answers[Math.min(calls.length - 1, answers.length - 1)] };
	};
	return { calls, invoke };
}
const NOTHING = { results: [], moments: [] };

test("a find that names no place says it searched the pipeline, and stops there on a hit", async () => {
	const { calls, invoke } = searchCalls([{ results: [], moments: [moment()] }]);
	const turn = await runFindTurn(detectFindRequest("find the shot with the coffee cup")!, { transcript: "", pipelineId: "p1", guest: false, invoke });
	assert.equal(calls.length, 1);
	assert.equal(calls[0].pipelineId, "p1");
	assert.match(turn.reply, /^Found 1 moment for “coffee cup” in this pipeline's Sources:/);
});

test("a find that names no place widens to everything on a miss, and the reply says so", async () => {
	const { calls, invoke } = searchCalls([NOTHING, { results: [], moments: [moment()] }]);
	const turn = await runFindTurn(detectFindRequest("find the shot with the coffee cup")!, { transcript: "", pipelineId: "p1", guest: false, invoke });
	assert.equal(calls.length, 2);
	assert.equal(calls[0].pipelineId, "p1");
	assert.equal("pipelineId" in calls[1], false, "the second search covers everything");
	assert.match(turn.reply, /^Nothing in this pipeline's Sources, so I searched everything\.\nFound 1 moment for “coffee cup” across all your files:/);
	assert.equal(turn.waiting, true, "the follow-up reads the wider search's ids");
	assert.match(turn.transcript, /FOUND/);

	const empty = searchCalls([NOTHING]);
	const miss = await runFindTurn(detectFindRequest("find the shot with the coffee cup")!, { transcript: "", pipelineId: "p1", guest: false, invoke: empty.invoke });
	assert.equal(empty.calls.length, 2);
	assert.match(miss.reply, /Nothing matched “coffee cup” across all your files\./);
	assert.doesNotMatch(miss.reply, /To look everywhere/);
});

test("a find that named its place stays there, and says how to look everywhere", async () => {
	const pinned = detectFindRequest("find the shot with the logo in my pipeline")!;
	assert.equal(pinned.pinned, true);
	const named = searchCalls([NOTHING]);
	const miss = await runFindTurn(pinned, { transcript: "", pipelineId: "p1", guest: false, invoke: named.invoke });
	assert.equal(named.calls.length, 1);
	assert.match(miss.reply, /^Nothing matched “logo” in this pipeline's Sources\. To look everywhere, say “search all my files for logo”\./);
	const offered = detectFindRequest("search all my files for logo");
	assert.equal(offered?.scope, "all", "the phrase the reply offers does what it says");
	assert.equal(offered?.query, "logo");

	const picked = searchCalls([NOTHING]);
	const attached = await runFindTurn(detectFindRequest("find the shot with the logo", [VIDEO])!, { transcript: "", picked: [VIDEO], pipelineId: "p1", guest: false, invoke: picked.invoke });
	assert.equal(picked.calls.length, 1, "attached files are not widened past");
	assert.match(attached.reply, /in the attached files\. To look everywhere/);
});

test("a find with no pipeline, or a guest's, runs one search and names what it covered", async () => {
	const none = searchCalls([NOTHING]);
	const noPipeline = await runFindTurn(detectFindRequest("find the shot with the logo")!, { transcript: "", guest: false, invoke: none.invoke });
	assert.equal(none.calls.length, 1);
	assert.match(noPipeline.reply, /^Nothing matched “logo” across all your files\./);

	const local = searchCalls([NOTHING]);
	const guest = await runFindTurn(detectFindRequest("find the shot with the logo")!, { transcript: "", pipelineId: "p1", guest: true, invoke: local.invoke });
	assert.equal(local.calls.length, 1, "this computer is already everything a guest has");
	assert.match(guest.reply, /^Nothing matched “logo” on this computer\./);
});

test("files not searched and too many matches read differently", () => {
	const hit = { results: [], moments: [moment()] };
	assert.match(findReply({ ...hit, truncated: true }, { query: "x" }), /Some files were not searched/);
	const more = findReply({ ...hit, moreMatches: true }, { query: "x" });
	assert.match(more, /More matched than I ranked/);
	assert.doesNotMatch(more, /not searched/);
	assert.equal(mediaSearchOutputOf({ ...hit, moreMatches: true }).moreMatches, true);
});

test("a file the message names is the one searched or clipped, not every file", async () => {
	const { filesNamedIn, withoutFileNames } = await import("../lib/ai-director/named-files");
	const files = [
		{ fileId: "f1", provider: "Local", name: "interview-169.mp4" },
		{ fileId: "f2", provider: "Local", name: "interview-1.mp4" },
		{ fileId: "f3", provider: "Local", name: "beach.mov" },
	];
	assert.deepEqual(filesNamedIn("Find the best moments in interview-169.mp4", files).map((f) => f.fileId), ["f1"]);
	assert.deepEqual(filesNamedIn("clip interview-169 please", files).map((f) => f.fileId), ["f1"]);
	assert.deepEqual(filesNamedIn("find where she says free shipping", files), []);
	// A short bare name is an ordinary word: "beach" alone does not name beach.mov.
	assert.deepEqual(filesNamedIn("find the beach shots", files), []);
	assert.deepEqual(filesNamedIn("find the shots in beach.mov", files).map((f) => f.fileId), ["f3"]);
	const named = filesNamedIn("find where she says free shipping in interview-169.mp4", files);
	const text = withoutFileNames("find where she says free shipping in interview-169.mp4", named);
	assert.equal(text, "find where she says free shipping");
	const req = detectFindRequest(text, named);
	assert.equal(req?.query, "free shipping");
	const { pinNamedFiles } = await import("../lib/ai-director/agent-loop");
	assert.deepEqual(pinNamedFiles({ q: "x" }, named, new Set(["q", "fileIds"])), { q: "x", fileIds: ["f1"] });
	assert.deepEqual(
		pinNamedFiles({ fileId: "f2", sourceVideoUrl: "blob:x" }, named, new Set(["fileId", "provider", "sourceVideoUrl", "sourceVideoName"])),
		{ fileId: "f1", provider: "Local", sourceVideoName: "interview-169.mp4" },
	);
	assert.deepEqual(pinNamedFiles({ text: "hi" }, named, new Set(["text"])), { text: "hi" });
	const runtime = read("lib/ai-director/director-runtime.ts");
	assert.match(runtime, /scope: "picked" as const, pinned: true/);
});

test("the tab Director's replies show no slideshow choices; an account's still do", async () => {
	const { directorAskForReply } = await import("../lib/ai-director/choice-prompts");
	const reply = "Done. Want me to add a voiceover that reads the slides?";
	assert.equal(directorAskForReply(reply)?.kind, "voice");
	assert.equal(directorAskForReply(reply, { slideChoices: false }), null);
	assert.equal(directorAskForReply("Which video should I use?", { slideChoices: false })?.kind, "file");
	assert.match(read("packages/actioneditor-editor/tour/TourHub.tsx"), /directorAskForReply\(shown, \{ slideChoices: !tabDirector\(\) \}\)/);
});

test("a slideshow from the tab Director is built from the Generate Ideas Now designs and opened", async () => {
	const { GUEST_TOOL_ALLOW_LIST } = await import("../lib/ai-director/agent-loop");
	assert.ok((GUEST_TOOL_ALLOW_LIST as readonly string[]).includes("editor_make_slideshow"));
	const tools = read("lib/ai-director/guest-tools.ts");
	assert.match(tools, /name: "editor_make_slideshow"[\s\S]*ideaTemplate\(/);
	const loop = read("lib/ai-director/agent-loop.ts");
	assert.match(loop, /madeBy !== "editor_make_slideshow"[\s\S]*runDirectorMcpTool\("editor_open"/);
	// The storyboard flow needs slide_plan on our server: the tab Director never enters it.
	assert.match(read("lib/ai-director/director-runtime.ts"), /tabDirector\(\) \? null : await runStoryboardTurn\(/);
});

test("a new slideshow request is told apart from an edit to slides already made", async () => {
	const { wantsNewSlideshow } = await import("../lib/ai-director/slide-deck");
	for (const yes of ["Make a slideshow from my notes: warm up first.", "turn my notes into a slide deck", "Create slides about kettlebell safety", "I want a slideshow on squats"]) {
		assert.ok(wantsNewSlideshow(yes), yes);
	}
	for (const no of ["change slide 3 to say hello", "add a slide at the end", "make the slides blue", "import my deck.pptx", "make a video from my PowerPoint", "delete the last slide"]) {
		assert.ok(!wantsNewSlideshow(no), no);
	}
	assert.match(read("lib/ai-director/director-runtime.ts"), /wantsNewSlideshow\(request\)\) \{[\s\S]*?tool: "editor_make_slideshow"/);
});

test("a Director reply never tells the person a tool name or an id", async () => {
	const { withoutToolTalk } = await import("../lib/ai-director/agent-loop");
	const tools = ["editor_begin", "pipeline_create", "source_add_website"];
	// Seen from Qwen 3.5 4B for a guest (2026-12-21).
	assert.equal(
		withoutToolTalk(
			'The "Web Test" pipeline has been successfully created and is ready to use. You can now pass the pipeline ID to `editor_begin` or `editor_save_template` to attach a video to it.',
			tools,
			"Done.",
		),
		'The "Web Test" pipeline has been successfully created and is ready to use.',
	);
	assert.equal(
		withoutToolTalk("Please provide a pipeline ID (e.g., 'local_123') so I can add the website.", tools, "Which video?"),
		"Which video?",
	);
	assert.equal(withoutToolTalk("Added a lower third. It reads Alex Rivera, Coach.", tools, "x"), "Added a lower third. It reads Alex Rivera, Coach.");
	assert.equal(withoutToolTalk("The site does not let a browser read it; use the desktop app.", tools, "x"), "The site does not let a browser read it; use the desktop app.");
});

test("a guest is never asked for a pipeline: the tools use the open one or make one", () => {
	const tools = readFileSync("lib/ai-director/guest-tools.ts", "utf8");
	for (const name of ["source_add_rss_feed", "source_add_website"]) {
		const at = tools.indexOf(`name: "${name}"`);
		const block = tools.slice(at, tools.indexOf("run: async", at));
		assert.match(block, /required: \["url"\]/, `${name} does not require pipelineId`);
		assert.match(block, /Never ask the person for an id/);
	}
	assert.match(tools, /const pipeline = await guestToolPipeline\(args\.pipelineId\);\n\t\t\tconst added = await createLocalSite/);
	const pipelines = readFileSync("packages/actioneditor-editor/services/local-pipelines.ts", "utf8");
	assert.match(pipelines, /export async function localPipelineForTool/);
	assert.match(pipelines, /readActiveRail\("pipeline", "guest"\)/);
	const loop = readFileSync("lib/ai-director/agent-loop.ts", "utf8");
	assert.match(loop, /a pipeline never is: the tools use the one open in this browser, or make one/);
	// The Director's header names a guest's pipeline, and the Director is told it.
	const hub = readFileSync("packages/actioneditor-editor/tour/TourHub.tsx", "utf8");
	assert.match(hub, /workPlace\.pipelineName \?\? guestPipeline\?\.name \?\? t\("noPipeline"\)/);
	assert.match(hub, /WORKING IN pipelineId=\$\{guestPipeline\.id\}/);
});

test("a guest who picks Built In AI is asked for a free account, not silently switched back", () => {
	const picker = readFileSync("packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker.tsx", "utf8");
	assert.match(picker, /if \(guestDirector && e\.target\.value === BUILTIN_AI_ID\) \{\n\s*requestSignup\("cloud_compute", "cloud"/);
});

test("a search of an account and of this computer together is whole for an AI app, however long it is", async () => {
	const found = (provider: string, count: number) => ({ results: [], moments: Array.from({ length: count }, (_, i) => moment({ provider, fileId: `${provider}-${i}`, name: `${provider} ${i}.mp4`, score: 1 - i / 100 })) });
	const server = { ok: true, summary: "", detail: `media_search: ${JSON.stringify(found("HighLevel", 3))}` };
	const run = await mergeLocalLibraryHits("media_search", { query: "coffee" }, server, async () => found("Local", 30));
	assert.ok(run.detail.length < 4000, "the chat's own line of it is a short one");
	// An AI app reads this, and got a note instead of the moments.
	assert.equal(mediaSearchOutputOf(rawToolResult(run)).moments.length, 33);
	const alone = await mergeLocalLibraryHits("media_search", { query: "coffee" }, { ok: false, summary: "No.", detail: "" }, async () => found("Local", 2));
	assert.deepEqual([alone.ok, mediaSearchOutputOf(rawToolResult(alone)).moments.length], [true, 2]);
});
