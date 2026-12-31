import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ClipIdeasPort, type ClipIdeasSource, runClipIdeasOnTranscript } from "../lib/clip/ideas-run";

const source: ClipIdeasSource = {
	status: "done",
	text: "hello there",
	words: [
		{ text: "hello", start: 0, end: 0.5 },
		{ text: "there", start: 0.5, end: 1 },
	],
	vision: [],
	durationSec: 1,
	filename: "talk.mp4",
	transcriptJson: null,
	priorRanges: [],
};

function fakePort(calls: string[], over: Partial<ClipIdeasPort> = {}): ClipIdeasPort {
	return {
		timelineFrames: async (id) => {
			calls.push(`timeline:${id}`);
			return [{ t: 0.5, description: "a desk" }];
		},
		saveFrames: async (frames) => {
			calls.push(`saveFrames:${frames.length}`);
		},
		spanTimeline: async () => {
			calls.push("spanTimeline");
			return undefined;
		},
		readSignals: async () => {
			calls.push("signals");
			return { speakerTurns: [], centrality: [] } as never;
		},
		labelCards: async () => {
			calls.push("cards");
			return { cards: [], links: [] };
		},
		saveAnalysis: async (tagged, frames) => {
			calls.push(`save:${tagged.length}:${frames ? frames.length : "none"}`);
		},
		rebuildLinks: async () => {
			calls.push("links");
			return { links: ["L"] };
		},
		fileTimeline: async () => {
			calls.push("fileTimeline");
			return [
				{ t: 1, description: "a beach at dawn" },
				{ t: 20, description: "waves on rocks" },
			];
		},
		...over,
	};
}

const base = { args: {}, source, workflow: false, waited: null, gaveUp: null, videoUrl: "" };

test("the run reads through its port, saves the ideas, links them, then labels the cards", async () => {
	const calls: string[] = [];
	const out = await runClipIdeasOnTranscript({ ...base, mix: { maxClipsBrand: 0 }, port: fakePort(calls) });
	assert.deepEqual(calls, ["signals", "save:0:none", "links", "cards"]);
	assert.equal(out.count, 0);
	assert.deepEqual(out.links, ["L"]);
});

test("in a workflow, a question the key fails on after the ideas are saved does not fail the job, and this site's own key is asked none", async () => {
	const { OwnKeyError } = await import("../lib/llm/own-keys/client");
	const { asExtra, jobKeyFor, withJobKey } = await import("../lib/llm/own-keys/job-key");
	/** The key fails on this question, as completeViaJobKey leaves it. */
	const failed = () => {
		const key = jobKeyFor("clipping");
		assert.ok(key);
		key.failed = new OwnKeyError("out of credit", "rate_limited", 429);
		return key.failed;
	};
	const run = async (key: Record<string, unknown>) => {
		const calls: string[] = [];
		const labelCards = async () => {
			calls.push("cards");
			throw failed();
		};
		const out = await withJobKey({ pass: "p", use: "clipping", provider: "anthropic", model: "m", workflow: true, ...key }, () =>
			runClipIdeasOnTranscript({ ...base, workflow: true, mix: { maxClipsBrand: 0 }, port: fakePort(calls, { labelCards }) }),
		);
		assert.equal(out.count, 0);
		return calls;
	};
	assert.deepEqual(await run({}), ["signals", "save:0:none", "links", "cards"]);
	assert.deepEqual(await run({ house: true }), ["signals", "save:0:none", "links"]);
	// One that failed before the ideas were saved still ends the job.
	const claim = { pass: "p", use: "clipping", provider: "anthropic", model: "m", workflow: true };
	await assert.rejects(withJobKey(claim, async () => (failed(), await asExtra("clipping", async () => "fine"))), /out of credit/);
});

/** The least a JSON schema allows: a model that always answers, and says nothing. */
function leastOf(schema: Record<string, unknown>): unknown {
	if (Array.isArray(schema.enum)) return schema.enum[0];
	if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties as Record<string, Record<string, unknown>>).map(([k, v]) => [k, leastOf(v)]));
	if (schema.type === "array") return Array.from({ length: Math.max(1, Number(schema.minItems ?? 0)) }, () => leastOf(schema.items as Record<string, unknown>));
	if (schema.type === "integer" || schema.type === "number") return schema.minimum ?? 1;
	return schema.type === "boolean" ? false : "a line";
}

/** A model that picks two moments from every part of the talk it is shown, and tells what it was asked. */
function pickingModel(asked: Array<{ most: number }>) {
	return async (_prompt: string, opts?: { schema?: Record<string, unknown> }) => {
		const clips = (opts?.schema?.properties as { clips?: { maxItems: number; items: { properties: { fromLine: { minimum: number; maximum: number } } } } } | undefined)?.clips;
		if (!clips) return opts?.schema ? JSON.stringify(leastOf(opts.schema)) : "KEEP";
		asked.push({ most: clips.maxItems });
		const { minimum, maximum } = clips.items.properties.fromLine;
		const half = Math.floor((minimum + maximum) / 2);
		return JSON.stringify({ clips: [[minimum, minimum + 6], [half, half + 6]].map(([fromLine, toLine]) => ({ fromLine, toLine, hook: "a hook", title: "A title" })) });
	};
}

/** A talk of so many words, ten to a sentence and four seconds long each. */
const talkOf = (count: number) => Array.from({ length: count }, (_, i) => ({ text: i % 10 === 9 ? `word${i}.` : `word${i}`, start: i * 0.4, end: i * 0.4 + 0.35 }));

test("the finder's steps reach the run's port, with the clip it is at", async () => {
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const steps: string[] = [];
	const port = fakePort([], {
		onFinding: (at) => {
			steps.push(at.clip ? `${at.phase} ${at.clip.n} of ${at.clip.total}` : `${at.phase} part ${at.done + 1} of ${at.total}`);
		},
	});
	await runWithLlmComplete(pickingModel([]), 8192, () =>
		runClipIdeasOnTranscript({ ...base, source: { ...source, words: talkOf(150), durationSec: 60 }, mix: { maxClipsBrand: 2, minDurationSec: 8, maxDurationSec: 40 }, port }),
	);
	assert.match(steps[0], /^analyzing part 1 of \d+$/);
	const scoring = steps.filter((s) => s.startsWith("scoring "));
	assert.deepEqual(scoring.slice(0, 2), ["scoring 1 of 2", "scoring 2 of 2"], steps.join(" | "));
	assert.ok(steps.some((s) => /^quality [12] of 2$/.test(s)), steps.join(" | "));
});

test("a slow model reads the talk once, is asked for the picks the count needs, and stops at the ideas", async () => {
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const words = talkOf(4000);
	const run = async (slowModel: boolean) => {
		const calls: string[] = [];
		const asked: Array<{ most: number }> = [];
		const out = await runWithLlmComplete(pickingModel(asked), 8192, () =>
			runClipIdeasOnTranscript({ ...base, source: { ...source, words, durationSec: 1600 }, mix: { maxClipsBrand: 3, minDurationSec: 8, maxDurationSec: 60 }, port: fakePort(calls), slowModel }),
		);
		return { calls, asked, count: out.count };
	};
	const [slow, usual] = [await run(true), await run(false)];
	// 1,500 words a part, 300 of them shared with the part before: the talk once, then the same shifted by half.
	assert.equal(slow.asked.length, 4);
	assert.equal(usual.asked.length, 7);
	assert.deepEqual([...new Set(slow.asked.map((a) => a.most))], [3], "nine picks for the six that are scored, over four parts");
	assert.deepEqual([...new Set(usual.asked.map((a) => a.most))], [10]);
	assert.equal(slow.count, 3, "as many ideas as were wanted");
	assert.equal(usual.count, 3);
	assert.ok(slow.calls.includes("links") && !slow.calls.includes("cards"));
	assert.ok(usual.calls.includes("cards"));
	const page = readFileSync("packages/actioneditor-editor/services/clip-ideas-browser-run.ts", "utf8");
	assert.match(page, /const slowModel = isOwnMachineLanguageJob\("clip_generate_ideas", args\) && \(await stillsTakeMinutesHere\(\)\.catch\(\(\) => false\)\);/);
	assert.match(page, /pairs\.length === 0 \|\| slowModel \|\| onlyWhatIsAsked\("clipping", workflow\)\)/);
});

test("a paid run whose machine's model failed saves no ideas cut at the pauses, and asks nothing once its ideas are saved", async () => {
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const { forceWorkerTaskModel } = await import("../lib/llm/engine");
	const { modelThatMustAnswer } = await import("../lib/llm/workflow-writer");
	// With a pause after every sentence, where clips can be cut without a model.
	const words = talkOf(300).map((w, i) => ({ ...w, start: w.start + Math.floor(i / 10) * 0.6, end: w.end + Math.floor(i / 10) * 0.6 }));
	const talk = { ...source, words, durationSec: 140 };
	const mix = { maxClipsBrand: 2, minDurationSec: 8, maxDurationSec: 40 };
	const run = async (how: "answered" | "failed" | "gone", over: { workflow: boolean }) => {
		const calls: string[] = [];
		const writer = modelThatMustAnswer("Nothing was charged.");
		const restore = forceWorkerTaskModel(["clipping"], { modelId: "m", backendId: "wllama", ...(over.workflow ? writer : {}) });
		const picks = pickingModel([]);
		try {
			const out = await runWithLlmComplete(
				async (prompt: string, opts?: { schema?: Record<string, unknown> }) => {
					writer.onAnswer(how);
					if (how !== "answered") throw new Error("the engine died");
					return picks(prompt, opts);
				},
				8192,
				() => runClipIdeasOnTranscript({ ...base, ...over, source: talk, mix, port: fakePort(calls) }),
			);
			return { count: out.count, calls };
		} catch (e) {
			return { failed: (e as Error).message, calls };
		} finally {
			restore();
		}
	};
	const fine = await run("answered", { workflow: true });
	assert.deepEqual([fine.count, fine.calls.filter((c) => /^(save|links|cards)/.test(c))], [2, ["save:2:none", "links"]], "no labels for the cards");
	for (const how of ["failed", "gone"] as const) {
		const { failed, calls } = await run(how, { workflow: true });
		assert.deepEqual([failed, calls.some((c) => c.startsWith("save"))], ["Nothing was charged.", false], how);
	}
	// A person's own run goes on with the ideas cut at the pauses, as before.
	const own = await run("failed", { workflow: false });
	assert.ok(Number(own.count) > 0 && own.calls.some((c) => c.startsWith("save")), JSON.stringify(own));
});

test("a timeline it waited on is read and kept; one it gave up on is used if it finished", async () => {
	const calls: string[] = [];
	await runClipIdeasOnTranscript({ ...base, waited: "T1", mix: { maxClipsBrand: 0 }, port: fakePort(calls) });
	assert.deepEqual(calls.slice(0, 2), ["timeline:T1", "saveFrames:1"]);
	assert.match(calls.join(","), /save:0:1/);

	const late: string[] = [];
	await runClipIdeasOnTranscript({
		...base,
		gaveUp: "T2",
		mix: { maxClipsBrand: 0 },
		port: fakePort(late, {
			timelineFrames: async () => {
				late.push("still running");
				throw new Error("wait");
			},
		}),
	});
	assert.deepEqual(late.slice(0, 2), ["still running", "signals"], "a timeline still running is not waited on");
});

test("card ideas read the cards first and do not label them twice", async () => {
	const calls: string[] = [];
	await runClipIdeasOnTranscript({ ...base, mix: { maxClipsBrand: 2, cardIdeas: true }, port: fakePort(calls) }).catch(() => {});
	assert.equal(calls.filter((c) => c === "cards").length, 1);
	assert.equal(calls[1], "cards");
});

test("the data route answers only for a running clip-ideas job of the signed-in account", async () => {
	const { clipIdeasJobFor, clipIdeasJobAction } = await import("../lib/clip/ideas-job-data");
	const row = { id: "j1", user_id: "u1", tool: "clip_generate_ideas", status: "running", args: { provider: "HighLevel", fileId: "f1" } };
	const db = (r: unknown) =>
		({
			from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: r }) }) }) }),
		}) as never;
	assert.equal((await clipIdeasJobFor(db(row), "u1", "j1")).id, "j1");
	await assert.rejects(clipIdeasJobFor(db(row), "u2", "j1"), /not yours/);
	await assert.rejects(clipIdeasJobFor(db({ ...row, tool: "editor_export_video" }), "u1", "j1"), /not yours/);
	await assert.rejects(clipIdeasJobFor(db({ ...row, status: "done" }), "u1", "j1"), /cancelled or already finished/);
	await assert.rejects(clipIdeasJobFor(db(null), "u1", "j1"), /not yours/);
	await assert.rejects(clipIdeasJobFor(db(row), "u1", ""), /jobId is required/);
	await assert.rejects(clipIdeasJobAction(db(row), "u1", { jobId: "j1", action: "drop-table" }), /Unknown action/);
});

test("a queued job's clip ideas run on the page through the shared core; the file comes from the job", () => {
	const read = (p: string) => readFileSync(p, "utf8");
	const data = read("lib/clip/ideas-job-data.ts");
	assert.match(data, /const \{ provider, fileId \} = fileOf\(row\);/);
	assert.doesNotMatch(data, /body\.(provider|fileId)/);
	assert.match(read("src/routes/api/clip-ideas/job/index.ts"), /\["POST"\]/);
	const run = read("packages/actioneditor-editor/services/clip-ideas-browser-run.ts");
	assert.match(run, /return runClipIdeasOnTranscript\(\{/);
	assert.match(run, /await runAccountCards\(file, askRunModelStructured/);
	assert.match(run, /const typed = await asExtra\("clipping", \(\) => typeClipLinkPairs\(pairs\)\);/);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /const queuedJobId = currentRelayJobId\(\);\n\tif \(queuedJobId\) \{/);
	assert.match(handlers, /sceneTimeline: \(timelineArgs, stop\) => mediaUnderstand\(timelineArgs, sceneProgress, stop \?\? signal\),/);
	// Each step of the page's run says where it is; the scene read's own 0 to 100 is not passed on.
	assert.match(handlers, /const sceneProgress: McpProgress = \(p\) => onProgress\(\{ phase: p\.phase, message: p\.message \}\);/);
	assert.match(handlers, /signal,\n\t\t\tonProgress,\n\t\t\tsceneTimeline:/);
	for (const line of ["Finding clip ideas…", "Looking at the scenes in each idea…", "Scoring the ideas…", "Saving the ideas…", "Linking related moments…"]) {
		assert.ok(run.includes(`"${line}"`), `the run says "${line}"`);
	}
	// No run is left on the server: the step file only answers director questions.
	assert.doesNotMatch(read("lib/fleet/qwen38-text-job.ts"), /runClipIdeasOnTranscript|runSpeechlessClipIdeas|generateSocialMeta/);
});

test("a file with no speech is planned from its scenes, read first when none are stored", async () => {
	const { runSpeechlessClipIdeas } = await import("../lib/clip/ideas-run");
	const calls: string[] = [];
	const silent = { ...source, text: "", words: [], vision: [], durationSec: 60 };
	const input = { args: {}, source: silent, mix: { maxClipsBrand: 1, minDurationSec: 5, maxDurationSec: 30 }, workflow: false, waited: null };
	// A model that answers nothing usable: the plan falls back to cutting by scene lines.
	await import("../lib/llm/complete-slot-node");
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const out = await runWithLlmComplete(async () => "no plan", 8192, () =>
		runSpeechlessClipIdeas({ ...input, videoUrl: "https://example.com/v.mp4", port: fakePort(calls) }),
	);
	assert.equal(calls[0], "fileTimeline");
	assert.equal(calls[1], "saveFrames:2");
	assert.match(calls.at(-1) ?? "", /^save:\d+:2$/);
	assert.equal(typeof out.count, "number");
	// A HighLevel workflow never waits on scene reading; with no video there is nothing to read.
	await assert.rejects(runSpeechlessClipIdeas({ ...input, workflow: true, videoUrl: "x", port: fakePort([]) }), /scenes have not been read yet/);
	await assert.rejects(runSpeechlessClipIdeas({ ...input, videoUrl: "", port: fakePort([]) }), /no scene timeline yet/);
});

test("a queued social-copy job reads and saves through its own job; only the writing is on the page", async () => {
	const { socialMetaJobAction } = await import("../lib/social/social-job-data");
	const row = { id: "s1", user_id: "u1", tool: "generate_social_meta", status: "running", args: { queueItemId: "q1" } };
	const db = (r: unknown) =>
		({
			from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: r }) }) }) }),
		}) as never;
	await assert.rejects(socialMetaJobAction(db(row), "u2", { jobId: "s1", action: "start" }), /not yours/);
	await assert.rejects(socialMetaJobAction(db({ ...row, tool: "clip_generate_ideas" }), "u1", { jobId: "s1", action: "start" }), /not yours/);
	await assert.rejects(socialMetaJobAction(db({ ...row, status: "failed" }), "u1", { jobId: "s1", action: "save" }), /already finished/);
	await assert.rejects(socialMetaJobAction(db({ ...row, args: {} }), "u1", { jobId: "s1", action: "start" }), /names no clip/);
	await assert.rejects(socialMetaJobAction(db(row), "u1", { jobId: "s1", action: "publish" }), /Unknown action/);

	const read = (p: string) => readFileSync(p, "utf8");
	const data = read("lib/social/social-job-data.ts");
	assert.match(data, /withAiCopy\(/);
	assert.doesNotMatch(data, /body\.queueItemId/);
	assert.match(read("src/routes/api/social-meta/job/index.ts"), /\["POST"\]/);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /const \{ options \} = \(await jobCall\(\{ action: "start" \}\)\)/);
	assert.match(handlers, /return jobCall\(\{ action: "save", meta \}\);/);
});

test("Generate Ideas Now's first press uses the model it just loaded, not pause detection", () => {
	const src = readFileSync(new URL("../app/(workspace)/workspace/media/components/clip-ideas-panel.tsx", import.meta.url), "utf8");
	const start = src.indexOf("controllerRef.current = {");
	const block = src.slice(start, src.indexOf("setModelId:", start));
	// The drawer loads the model and calls generate() before React re-renders: the
	// controller must read the engine then, not the render's localQuoteModelReady.
	assert.ok(block.includes("generate: () => {\n\t\t\t\tif (quoteReadyNow())"), "generate() reads the engine as it is now");
	assert.ok(/generateAsync: async \(opts\) => \{\n\t+if \(quoteReadyNow\(\)\)/.test(block), "generateAsync() too");
	assert.ok(!block.includes("localQuoteModelReady"), "no render-time readiness in the controller");
	assert.ok(/const quoteReadyNow = \(\) =>[\s\S]{0,200}BrowserLLMEngine\.getInstance\(\)\.status === "ready"/.test(src));
});

test("ideas from pause detection say so where the person pressed, and in the artifact name Claude", () => {
	const panel = readFileSync(new URL("../app/(workspace)/workspace/media/components/clip-ideas-panel.tsx", import.meta.url), "utf8");
	const drawer = readFileSync(new URL("../packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx", import.meta.url), "utf8");
	assert.match(panel, /notice: cloudPhase === "idle" \? cloudMessage : ""/, "the controller state carries the note");
	assert.match(panel, /isClaudeArtifact\(\) \? t\("fallbackNoClaude"\) : t\("guestTranscriptOnly"\)/);
	assert.match(panel, /setCloudMessage\(""\);/, "a model run clears an old note");
	assert.match(drawer, /state\?\.notice && \(/, "the drawer shows it under Generate Ideas Now");
	assert.match(readFileSync("lib/clip/segment-detection-llm.ts", "utf8"), /: claudePlan\(\)\s*\? "Claude"\s*: \(lease\?\.modelId/, "the reason names Claude, not the engine's stand-in id");
	assert.match(panel, /if \(clipIdeasProvenance\(collected\)\.source !== "model"\) \{\s*setCloudMessage\(isClaudeArtifact\(\) \? t\("fallbackNoClaude"\) : t\("modelFallback"\)\);/, "a model run whose answer was unusable says so too");
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const msgs = JSON.parse(readFileSync(new URL(`../lib/i18n/messages/${lang}/clipIdeas.json`, import.meta.url), "utf8"));
		const flat = JSON.stringify(msgs);
		assert.ok(flat.includes('"fallbackNoClaude"') && flat.includes('"modelFallback"') && flat.includes("Claude"), `${lang} has both notes`);
	}
});

test("a machine with no graphics card scores the ideas on the words, without waiting for stills", async () => {
	const { stillsTakeMinutesHere } = await import("../packages/actioneditor-editor/services/browser-understand");
	const g = globalThis as { window?: unknown };
	const before = Object.getOwnPropertyDescriptor(g, "window");
	try {
		assert.equal(await stillsTakeMinutesHere(), false, "not a machine's page");
		// A machine's page: this process has no graphics card either, as a free Space has none.
		Object.defineProperty(g, "window", { value: { __isSaladWorker: true }, configurable: true, writable: true });
		assert.equal(await stillsTakeMinutesHere(), true);
		Object.defineProperty(g, "window", { value: {}, configurable: true, writable: true });
		assert.equal(await stillsTakeMinutesHere(), false, "a person's own tab still looks at the scenes");
	} finally {
		if (before) Object.defineProperty(g, "window", before);
		else delete g.window;
	}
	const run = readFileSync("packages/actioneditor-editor/services/clip-ideas-browser-run.ts", "utf8");
	const span = run.slice(run.indexOf("spanTimeline: async"), run.indexOf("readSignals: async"));
	assert.match(span, /if \(await stillsTakeMinutesHere\(\)\.catch\(\(\) => false\)\) return undefined;/);
	assert.ok(span.indexOf("stillsTakeMinutesHere") < span.indexOf("SPAN_TIMELINE_WAIT_MAX_MS"), "asked before the wait starts");
	// A file with no speech has nothing but its scenes: still read there.
	assert.doesNotMatch(run.slice(run.indexOf("fileTimeline: async")), /stillsTakeMinutesHere/);
});

test("the page's span timeline stops after the server's wait, so the ideas are still saved", () => {
	const run = readFileSync("packages/actioneditor-editor/services/clip-ideas-browser-run.ts", "utf8");
	assert.match(run, /setTimeout\(\(\) => stop\.abort\(new Error\("span timeline took too long"\)\), SPAN_TIMELINE_WAIT_MAX_MS\)/);
	assert.match(run, /Promise\.race\(\[timeline, stopped\]\)/);
	const handlers = readFileSync("packages/actioneditor-editor/services/mcp-relay-handlers.ts", "utf8");
	assert.match(handlers, /sceneTimeline: \(timelineArgs, stop\) => mediaUnderstand\(timelineArgs, sceneProgress, stop \?\? signal\)/);
});
