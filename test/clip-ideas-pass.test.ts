import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ideasPassOf, MAX_IDEAS_PASSES, repeatsTakenMoment } from "../lib/clip/ideas-pass";
import { type ClipIdeasPort, type ClipIdeasSource, runClipIdeasOnTranscript, runSpeechlessClipIdeas } from "../lib/clip/ideas-run";
import { laterPassesFromJobs, pickMoreIdeasFile, steerKeyOf } from "../lib/pipeline/agent/more-ideas";

test("a job is the first pass unless it names a later one", () => {
	assert.equal(ideasPassOf({}), 1);
	assert.equal(ideasPassOf({ ideasPass: 1 }), 1);
	assert.equal(ideasPassOf({ ideasPass: "x" }), 1);
	assert.equal(ideasPassOf({ ideasPass: 2 }), 2);
	assert.equal(ideasPassOf(null), 1);
	assert.equal(MAX_IDEAS_PASSES, 3);
});

test("a new idea repeats a taken moment when it shares half of the shorter one", () => {
	const taken = [{ start_sec: 10, end_sec: 30 }];
	assert.equal(repeatsTakenMoment({ start_sec: 20, end_sec: 40 }, taken), true);
	assert.equal(repeatsTakenMoment({ start_sec: 12, end_sec: 18 }, taken), true);
	assert.equal(repeatsTakenMoment({ start_sec: 26, end_sec: 46 }, taken), false);
	assert.equal(repeatsTakenMoment({ start_sec: 30, end_sec: 50 }, taken), false);
	assert.equal(repeatsTakenMoment({ start_sec: 20, end_sec: 40 }, []), false);
});

const list = { where: "account", listId: "L1" };
const file = (fileId: string) => ({ fileId, provider: "ghl", name: fileId, url: `https://x/${fileId}` });

test("later passes count per file for the pipeline's list now, newest first", () => {
	const rows = [
		{ args: { fileId: "a", ideasPass: 3, steerList: list }, result: { count: 0, ideas: [] } },
		{ args: { fileId: "a", ideasPass: 2, steerList: list }, result: { count: 2, ideas: [{}, {}] } },
		{ args: { fileId: "b", ideasPass: 2, steerList: { where: "account", listId: "OLD" } }, result: { ideas: [{}] } },
		{ args: { fileId: "c" }, result: { ideas: [{}] } },
	];
	const later = laterPassesFromJobs(rows, list);
	assert.deepEqual(later.get("a"), { count: 2, lastFound: 0 });
	assert.equal(later.has("b"), false, "a pass made with another list does not count");
	assert.equal(later.has("c"), false, "the first pass is not a later one");
	assert.equal(steerKeyOf(null), null);
	assert.equal(laterPassesFromJobs([{ args: { fileId: "d", ideasPass: 2 }, result: { count: 1 } }], null).get("d")?.count, 1);
});

test("the agent asks again the clipped file asked least, until the cap or a pass that found nothing", () => {
	const footage = [file("a"), file("b"), file("c"), file("d")];
	const base = { footage, transcribedIds: ["a", "b", "c"], analyzedIds: ["a", "b", "c", "d"], remainingQuota: 3 };
	const later = new Map([
		["a", { count: 1, lastFound: 2 }],
		["b", { count: 0, lastFound: null }],
	]);
	// b and c have had only their first pass; b comes first in the kit.
	assert.deepEqual(pickMoreIdeasFile({ ...base, later: new Map([["a", { count: 1, lastFound: 2 }]]) }), { file: file("b"), pass: 2 });
	assert.equal(pickMoreIdeasFile({ ...base, later })?.pass, 2);
	// a is at the cap, b found nothing new, c is done too: nothing left (d has no words).
	const spent = new Map([
		["a", { count: MAX_IDEAS_PASSES - 1, lastFound: 3 }],
		["b", { count: 1, lastFound: 0 }],
		["c", { count: 2, lastFound: 1 }],
	]);
	assert.equal(pickMoreIdeasFile({ ...base, later: spent }), null);
	assert.deepEqual(pickMoreIdeasFile({ ...base, later: new Map([...spent, ["c", { count: 1, lastFound: 1 }]]) }), { file: file("c"), pass: 3 });
	assert.equal(pickMoreIdeasFile({ ...base, later: new Map(), remainingQuota: 0 }), null);
});

const source: ClipIdeasSource = {
	status: "done",
	text: "hello there",
	words: [
		{ text: "hello", start: 0, end: 0.5 },
		{ text: "there", start: 0.5, end: 1 },
	],
	vision: [],
	durationSec: 60,
	filename: "talk.mp4",
	transcriptJson: null,
	priorRanges: [{ start_sec: 0, end_sec: 60 }],
	priorIdeas: [
		{ title: "one", start_sec: 0, end_sec: 30 },
		{ title: "two", start_sec: 30, end_sec: 60 },
	],
};

function port(calls: string[]): ClipIdeasPort {
	return {
		timelineFrames: async () => [],
		saveFrames: async () => {},
		spanTimeline: async () => undefined,
		readSignals: async () => ({ speakerTurns: [], centrality: [] }) as never,
		labelCards: async () => ({ cards: [], links: [] }),
		saveAnalysis: async (tagged) => {
			calls.push(`save:${tagged.map((t) => t.title).join("+")}`);
		},
		rebuildLinks: async (tagged) => {
			calls.push(`links:${tagged.length}`);
			return { links: [] };
		},
		fileTimeline: async () => [],
	};
}

test("a later pass keeps the file's saved ideas and links them with its own; the first pass replaces them", async () => {
	const base = { source, workflow: false, waited: null, gaveUp: null, videoUrl: "", mix: { maxClipsBrand: 0 } };
	const later: string[] = [];
	const out = await runClipIdeasOnTranscript({ ...base, args: { ideasPass: 2 }, port: port(later) });
	assert.deepEqual(later.slice(0, 2), ["save:one+two", "links:2"]);
	assert.equal(out.count, 0, "the result is the new ideas only");
	const first: string[] = [];
	await runClipIdeasOnTranscript({ ...base, args: {}, port: port(first) });
	assert.deepEqual(first.slice(0, 2), ["save:", "links:0"]);
});

test("a later pass over a file with no speech skips the scenes its ideas use", async () => {
	await import("../lib/llm/complete-slot-node");
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const frames = [
		{ t: 1, description: "a beach at dawn" },
		{ t: 20, description: "waves on rocks" },
		{ t: 40, description: "a boat" },
	];
	const silent = { ...source, text: "", words: [], vision: frames };
	const input = { mix: { maxClipsBrand: 2, minDurationSec: 5, maxDurationSec: 30 }, workflow: false, waited: null, videoUrl: "https://x/v.mp4" };
	const calls: string[] = [];
	const out = await runWithLlmComplete(async () => "no plan", 8192, () =>
		runSpeechlessClipIdeas({ ...input, args: { ideasPass: 2 }, source: silent, port: port(calls) }),
	);
	assert.equal(out.count, 0, "every scene is inside a saved idea");
	assert.deepEqual(calls, ["save:one+two"]);
	// Cut where the picture changes, because the model gave no plan: they do not pass for the model's.
	const first = await runWithLlmComplete(async () => "no plan", 8192, () => runSpeechlessClipIdeas({ ...input, args: {}, source: silent, port: port([]) }));
	assert.ok(Number(first.count) > 0);
	assert.equal(first.source, "scene-fallback");
});

test("the run and the follow-up ask clipped files again, with the pass on the job", () => {
	for (const path of ["lib/pipeline/agent/dispatch.ts", "lib/pipeline/agent/continue-footage.ts"]) {
		const src = readFileSync(path, "utf8");
		assert.match(src, /planMoreIdeas\(/, path);
		assert.match(src, /\[IDEAS_PASS_ARG\]: /, path);
	}
	const data = readFileSync("lib/clip/ideas-data.ts", "utf8");
	assert.match(data, /priorIdeas: Array\.isArray\(row\?\.clip_analysis_json\)/);
});
