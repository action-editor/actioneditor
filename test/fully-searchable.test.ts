import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	decideSearchableStep,
	FULLY_SEARCHABLE_STEPS,
	planFullySearchable,
	planHasWork,
	runFullySearchable,
	type SearchableOutcome,
	type SearchableState,
	type SearchableStepFns,
	type SearchableStepId,
	type SearchableStepStatus,
	summarizeFullySearchable,
} from "../lib/source/fully-searchable";

const read = (path: string) => readFileSync(path, "utf8");

const NOTHING: SearchableState = { transcribe: "todo", index: "todo", speakers: "todo", summaries: "noCards", meaning: "noCards" };

/**
 * A file as five statuses, and steps that change them the way the real ones
 * do: a transcript cuts the cards, the summaries and the vectors fill in.
 * `outcomes` overrides how a step ends; `log` records what ran, in order.
 */
function file(start: SearchableState, outcomes: Partial<Record<SearchableStepId, SearchableOutcome | (() => Promise<SearchableOutcome>)>> = {}) {
	const state = { ...start };
	const log: string[] = [];
	const after: Record<SearchableStepId, () => void> = {
		transcribe: () => {
			state.transcribe = "done";
			if (state.summaries === "noCards") state.summaries = "todo";
			if (state.meaning === "noCards") state.meaning = "todo";
		},
		index: () => {
			state.index = "done";
		},
		speakers: () => {
			state.speakers = "done";
		},
		summaries: () => {
			state.summaries = "done";
		},
		meaning: () => {
			state.meaning = "done";
		},
	};
	const steps = Object.fromEntries(
		FULLY_SEARCHABLE_STEPS.map((id) => [
			id,
			{
				check: () => state[id],
				run: async (_signal, action) => {
					log.push(`${action}:${id}`);
					const set = outcomes[id];
					const outcome = typeof set === "function" ? await set() : (set ?? { status: "done" as const });
					if (outcome.status === "done") after[id]();
					return outcome;
				},
			} satisfies SearchableStepFns,
		]),
	) as Record<SearchableStepId, SearchableStepFns>;
	return { state, log, steps };
}

test("from nothing, all five run in the buttons' order", async () => {
	const f = file(NOTHING);
	const seen: string[] = [];
	const results = await runFullySearchable(f.steps, { onProgress: (p) => p.action !== "check" && seen.push(`${p.step}/${p.total} ${p.id}`) });
	assert.deepEqual(f.log, ["run:transcribe", "run:index", "run:speakers", "run:summaries", "run:meaning"]);
	assert.deepEqual(seen, ["1/5 transcribe", "2/5 index", "3/5 speakers", "4/5 summaries", "5/5 meaning"]);
	assert.deepEqual(results.map((r) => r.status), ["done", "done", "done", "done", "done"]);
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "all");
	assert.deepEqual(summary.done, [...FULLY_SEARCHABLE_STEPS]);
});

test("the forecast keeps the cards steps while a transcript is on its way", () => {
	const plan = planFullySearchable(NOTHING);
	assert.deepEqual(plan.map((d) => d.id), [...FULLY_SEARCHABLE_STEPS]);
	assert.deepEqual(plan.map((d) => d.action), ["run", "run", "run", "run", "run"]);
	assert.deepEqual(plan.filter((d) => d.action !== "skip" && d.pending).map((d) => d.id), ["summaries", "meaning"]);
	assert.equal(planHasWork(plan), true);
	// With no Transcribe on offer and no cards, the cards steps are left out, and the reason is the transcript.
	const noButton = planFullySearchable({ ...NOTHING, transcribe: "hidden" });
	assert.deepEqual(noButton[3], { id: "summaries", action: "skip", reason: "noTranscript" });
	assert.deepEqual(noButton[4], { id: "meaning", action: "skip", reason: "noTranscript" });
});

test("steps already done are skipped, and say so", async () => {
	const f = file({ transcribe: "done", index: "done", speakers: "todo", summaries: "done", meaning: "todo" });
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, ["run:speakers", "run:meaning"]);
	assert.deepEqual(results[0], { id: "transcribe", status: "skipped", reason: "alreadyDone" });
	assert.deepEqual(results[1], { id: "index", status: "skipped", reason: "alreadyDone" });
	assert.deepEqual(results[3], { id: "summaries", status: "skipped", reason: "alreadyDone" });
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "all");
	assert.deepEqual(summary.already, ["transcribe", "index", "summaries"]);
	assert.deepEqual(summary.done, ["speakers", "meaning"]);
});

test("a file with everything done runs nothing and reads as already fully searchable", async () => {
	const done: SearchableState = { transcribe: "done", index: "done", speakers: "noSpeech", summaries: "done", meaning: "hidden" };
	const f = file(done);
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, []);
	assert.equal(planHasWork(planFullySearchable(done)), false);
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "already");
	// No speech and a button that is not offered are settled answers, each with its own reason.
	assert.deepEqual(summary.skipped, [
		{ id: "speakers", reason: "noSpeech" },
		{ id: "meaning", reason: "notOffered" },
	]);
});

test("a step that is not offered is skipped like its hidden button", async () => {
	const hidden: SearchableState = { transcribe: "hidden", index: "hidden", speakers: "hidden", summaries: "hidden", meaning: "hidden" };
	const f = file(hidden);
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, []);
	assert.equal(summarizeFullySearchable(results).headline, "nothing");
});

test("a transcript that fails skips the cards steps with that reason, and the steps between still run", async () => {
	const f = file(NOTHING, { transcribe: { status: "failed", detail: "Whisper could not load" } });
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, ["run:transcribe", "run:index", "run:speakers"]);
	assert.deepEqual(results[0], { id: "transcribe", status: "failed", detail: "Whisper could not load" });
	assert.deepEqual(results[3], { id: "summaries", status: "skipped", reason: "noTranscript" });
	assert.deepEqual(results[4], { id: "meaning", status: "skipped", reason: "noTranscript" });
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "some");
	assert.deepEqual(summary.unfinished, ["transcribe"]);
	assert.deepEqual(summary.done, ["index", "speakers"]);
});

test("saying no to the transcript's download is a skip for the cards steps too", async () => {
	const f = file(NOTHING, { transcribe: { status: "declined" } });
	const results = await runFullySearchable(f.steps);
	assert.equal(results[0].status, "declined");
	assert.deepEqual(results[3], { id: "summaries", status: "skipped", reason: "noTranscript" });
	assert.deepEqual(f.log, ["run:transcribe", "run:index", "run:speakers"]);
});

test("cards the index made keep the meaning step when the transcript fails", async () => {
	// Scene and on-screen cards come from the vision index: they can be made searchable by meaning with no transcript.
	const f = file({ ...NOTHING, meaning: "todo" }, { transcribe: { status: "failed" } });
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, ["run:transcribe", "run:index", "run:speakers", "run:meaning"]);
	assert.deepEqual(results[3], { id: "summaries", status: "skipped", reason: "noTranscript" });
	assert.equal(results[4].status, "done");
});

test("a middle step that fails, is refused or throws does not stop the later ones", async () => {
	const f = file(NOTHING, {
		index: { status: "declined", reason: "signup" },
		speakers: async () => {
			throw new Error("the box said no");
		},
	});
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(f.log, ["run:transcribe", "run:index", "run:speakers", "run:summaries", "run:meaning"]);
	assert.deepEqual(results[1], { id: "index", status: "declined", reason: "signup" });
	assert.deepEqual(results[2], { id: "speakers", status: "failed", detail: "the box said no" });
	assert.equal(results[3].status, "done");
	assert.equal(results[4].status, "done");
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "some");
	assert.deepEqual(summary.unfinished, ["index", "speakers"]);
});

test("a status that cannot be read fails that step alone", async () => {
	const f = file(NOTHING);
	f.steps.summaries.check = () => {
		throw new Error("Couldn't read the cards");
	};
	const results = await runFullySearchable(f.steps);
	assert.deepEqual(results[3], { id: "summaries", status: "failed", reason: "checkFailed", detail: "Couldn't read the cards" });
	assert.equal(results[4].status, "done");
});

test("a run already going is waited for, not started twice", async () => {
	const f = file({ ...NOTHING, index: "running" });
	await runFullySearchable(f.steps);
	assert.equal(f.log[1], "wait:index");
	assert.deepEqual(decideSearchableStep("index", "running"), { id: "index", action: "wait" });
});

test("Stop ends the sequence after the running step stops", async () => {
	const ctl = new AbortController();
	const f = file(NOTHING, {
		index: async () => {
			// The person presses Stop while the index runs; the step's own cancel ends it.
			ctl.abort();
			return { status: "stopped", stillRunning: true };
		},
	});
	const results = await runFullySearchable(f.steps, { signal: ctl.signal });
	assert.deepEqual(f.log, ["run:transcribe", "run:index"]);
	assert.deepEqual(results.map((r) => r.status), ["done", "stopped", "notReached", "notReached", "notReached"]);
	assert.deepEqual(results[1], { id: "index", status: "stopped", stillRunning: true });
	const summary = summarizeFullySearchable(results);
	assert.equal(summary.headline, "stopped");
	assert.deepEqual(summary.done, ["transcribe"]);
	assert.deepEqual(summary.stopped, ["index", "speakers", "summaries", "meaning"]);
});

test("a step that comes back as Stop is pressed is recorded as stopped, unless it had finished", async () => {
	const ctl = new AbortController();
	const cut = file(NOTHING, {
		transcribe: async () => {
			ctl.abort();
			return { status: "failed", detail: "aborted" };
		},
	});
	assert.deepEqual((await runFullySearchable(cut.steps, { signal: ctl.signal }))[0], { id: "transcribe", status: "stopped" });
	const ctl2 = new AbortController();
	const finished = file(NOTHING, {
		transcribe: async () => {
			ctl2.abort();
			return { status: "done" };
		},
	});
	const results = await runFullySearchable(finished.steps, { signal: ctl2.signal });
	assert.equal(results[0].status, "done");
	assert.equal(results[1].status, "notReached");
	assert.deepEqual(finished.log, ["run:transcribe"]);
});

test("the outcome says what was done, what was already done, what was left out and what did not finish", () => {
	const summary = summarizeFullySearchable([
		{ id: "transcribe", status: "skipped", reason: "alreadyDone" },
		{ id: "index", status: "done" },
		{ id: "speakers", status: "skipped", reason: "notOffered" },
		{ id: "summaries", status: "partial", detail: "8 written. 2 could not be read; press again to retry them." },
		{ id: "meaning", status: "done" },
	]);
	assert.deepEqual(summary, {
		headline: "some",
		done: ["index", "meaning"],
		already: ["transcribe"],
		skipped: [{ id: "speakers", reason: "notOffered" }],
		unfinished: ["summaries"],
		stopped: [],
	});
	// Cards that never came (a video nobody speaks in) are not a full success either.
	assert.equal(
		summarizeFullySearchable([
			{ id: "transcribe", status: "done", reason: "noSpeech" },
			{ id: "index", status: "done" },
			{ id: "speakers", status: "skipped", reason: "noSpeech" },
			{ id: "summaries", status: "skipped", reason: "noCards" },
			{ id: "meaning", status: "skipped", reason: "noCards" },
		]).headline,
		"some",
	);
});

test("every status has one decision", () => {
	const statuses: SearchableStepStatus[] = ["todo", "running", "done", "hidden", "noSpeech", "noCards"];
	for (const id of FULLY_SEARCHABLE_STEPS) {
		for (const status of statuses) {
			const d = decideSearchableStep(id, status);
			assert.equal(d.id, id);
			assert.equal(d.action === "skip", status !== "todo" && status !== "running", `${id} ${status}`);
		}
	}
});

// ── The button is wired to the single buttons' own presses ──────────────────

test("each step is its single button's own press, not a second implementation", () => {
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	// 1. Transcribe: the previewer's own control, mounted and pressed through its actions.
	assert.match(button, /transcribe\.render\(wiring\)/);
	assert.match(button, /actions\.current\?\.start\(\)/);
	const dialog = read("packages/actioneditor-editor/editor/SourceFilePreviewDialog.tsx");
	assert.match(dialog, /render: \(wiring\) => \(isLocalFile \? localTranscribeControl\(wiring\) : previewTranscribeControl\(wiring\)\)/);
	assert.match(dialog, /\? \(previewTranscribeControl\(\) \?\? undefined\)/, "the pane's Transcribe is the same control");
	assert.match(dialog, /\? localTranscribeControl\(\)\s*: null;/, "the local row's Transcribe is the same control");
	assert.match(dialog, /transcribeStep=\{transcribeStep\}/);
	const transcribe = read("components/transcribe-button.tsx");
	assert.match(transcribe, /startRef\.current = handleTranscribe;/, "the press is the button's own click handler");
	assert.match(transcribe, /if \(transcribingRef\.current\) handleCancel\(\);/, "Stop is the button's own cancel");
	for (const control of ["PreviewTranscribeControl", "LocalTranscribeControl"]) {
		assert.match(read(`packages/actioneditor-editor/editor/${control}.tsx`), /wiring\?: TranscribeWiring;/, control);
	}
	// 2. Index this video: the control's own press.
	assert.match(button, /useVisionIndexAsk\(indexFile, status\)/);
	const control = read("packages/actioneditor-editor/editor/VisionIndexControl.tsx");
	assert.match(control, /const \{ isLocal, lock, progress, refuse, ask: askIndex \} = useVisionIndexAsk\(file, status\);/);
	assert.match(control, /const out = await askIndex\(reindex\);/);
	assert.equal(control.match(/enqueueSourceVision\(/g)?.length, 1, "one place asks for an index");
	// 3. Find who is talking: the Reframe tab's press, offered to the same people.
	assert.match(button, /askFindSpeakers\(speakersFile,/);
	assert.match(button, /const speakersFile = speakersFileFor\(indexFile\);/);
	const reframe = read("packages/actioneditor-editor/editor/VisionReframe.tsx");
	assert.match(reframe, /const out = await askFindSpeakers\(file, \{ onProgress: \(p\) => setProgress\(p\.message\) \}\);/);
	assert.equal(reframe.match(/findLocalSpeakers\(/g)?.length, 1);
	const workbench = read("packages/actioneditor-editor/editor/VisionWorkbench.tsx");
	assert.match(workbench, /speakersFile=\{speakersFileFor\(indexFile\)\}/);
	// 4 and 5. The Cards view's two buttons call these services, and so does the sequence.
	const explorer = read("packages/actioneditor-editor/editor/CardsExplorer.tsx");
	for (const src of [button, explorer]) {
		assert.match(src, /await writeFileCards\(file, \{/);
		assert.match(src, /await makeFileMeaning\(file, \{/);
		assert.match(src, /unreadCardCount\(/);
	}
	assert.match(button, /readMeaningState\(file,/);
	assert.match(button, /\(await readCards\(file\)\)\.cards/);
	// Nothing here is a second way to run a step.
	assert.doesNotMatch(button, /enqueueSourceVision|indexLocalSourceVision|findLocalSpeakers|transcribeMediaUrl|fetch\(/);
});

test("a download answered Not now is said as that, not as a step that failed", () => {
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	// The index reads the person's answer from why it stopped, in any language (lib/browser-ai/download-consent.ts).
	assert.match(button, /downloadConsentDeclined\(new Error\(text \?\? ""\)\) === true/);
	assert.match(button, /s\.indexDeclined\s*\? \{ status: s\.indexSome \? "partial" : "declined", detail: s\.indexDeclined \}/);
	// The two cards steps load a model too.
	assert.equal(button.match(/downloadConsentDeclined\(err\) === true\) return \{ status: "declined"/g)?.length, 2);
	// A declined step leaves the run "not every step finished", and the steps after it still run.
	assert.equal(summarizeFullySearchable([{ id: "index", status: "declined" }, { id: "meaning", status: "done" }]).headline, "some");
});

test("a transcript that finished as Stop was pressed is said as done", () => {
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(button, /if \(out === ABORTED\) \{[^}]*read\(\)\.transcript === "done"\) return \{ status: "done" \}/);
});

test("only a press starts it, and it adds no polling, cron or channel", () => {
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(button, /onClick=\{\(\) => void start\(\)\}/);
	assert.equal(button.match(/void start\(\)/g)?.length, 1, "start is called from the button and nowhere else");
	assert.doesNotMatch(button, /setInterval|supabase|\.channel\(|process\.env/);
	const pure = read("lib/source/fully-searchable.ts");
	assert.doesNotMatch(pure, /^import /m, "the order and the skipping import nothing");
	assert.doesNotMatch(pure, /setInterval|setTimeout|fetch\(/);
	// The workbench shows it for the file on screen, keyed so another file ends the run.
	const workbench = read("packages/actioneditor-editor/editor/VisionWorkbench.tsx");
	assert.match(workbench, /<FullySearchableButton\s+key=\{`\$\{file\.provider\}:\$\{file\.fileId\}`\}/);
});

test("it is a real button with a Stop and a polite live region", () => {
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(button, /<button\s+type="button"\s+ref=\{mainButton\}\s+title=\{t\("title"\)\}/);
	assert.match(button, /<button type="button" ref=\{stopButton\} onClick=\{stop\} disabled=\{run\.stopping\}/);
	assert.match(button, /<div aria-live="polite"/);
	assert.match(button, /stopCtl\.current\?\.abort\(\);\s*runCtl\.current\?\.abort\(\);/, "the step's own cancel, then the sequence");
	assert.match(button, /abortLocalVisionJob\(indexFile\.fileId\)/, "a local index stops by the work list's cancel");
});

test("all eight languages carry the new strings", () => {
	const langs = ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"];
	const shape = (value: unknown): unknown =>
		value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)])) : "";
	const of = (lang: string) =>
		(JSON.parse(read(`lib/i18n/messages/${lang}/editorPanelsB.json`)) as { visionWorkbench: { fullySearchable?: Record<string, unknown>; indexThisVideo: string } }).visionWorkbench;
	const english = of("en").fullySearchable;
	assert.ok(english);
	assert.equal(english.button, "Make this file fully searchable");
	assert.equal(english.stepOf, "Step {step} of {total}: {doing}");
	for (const id of FULLY_SEARCHABLE_STEPS) {
		assert.ok((english.steps as Record<string, string>)[id], `steps.${id}`);
		assert.ok((english.doing as Record<string, string>)[id], `doing.${id}`);
	}
	for (const reason of ["alreadyDone", "notOffered", "noSpeech", "noTranscript", "noCards"]) {
		assert.ok((english.skipped as Record<string, string>)[reason], `skipped.${reason}`);
	}
	for (const lang of langs) {
		const theirs = of(lang).fullySearchable;
		assert.ok(theirs, lang);
		assert.deepEqual(shape(theirs), shape(english), lang);
		// The same placeholders, so a line never prints a bare {step}.
		const holes = (o: unknown): string[] =>
			typeof o === "string" ? (o.match(/\{\w+\}/g) ?? []).sort() : Object.values(o as Record<string, unknown>).flatMap((v) => [holes(v).join(",")]);
		assert.deepEqual(holes(theirs), holes(english), lang);
		if (lang !== "en") assert.notEqual(theirs.button, english.button, `${lang} is translated`);
	}
	// The single buttons' own labels are as they were.
	assert.equal(of("en").indexThisVideo, "Index this video");
});
