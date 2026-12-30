/**
 * The page of `scripts/model-compare`: asks the local server what is left to
 * run, runs it on the model under test, and sends each result back. A reload
 * goes on where it stopped.
 */

import { runDirectorAgent } from "@/lib/ai-director/director-runtime";
import { formatDirectorClipFiles } from "@/lib/ai-director/clip-sources";
import { detectIntent } from "@/lib/ai-director/intent";
import { deckLengthFromAnswer, deckTargetSeconds, writeSlideDeck } from "@/lib/ai-director/slide-deck";
import { nothingLeft } from "@/lib/ai-director/step-questions";
import { buildPatchPrompt } from "@/lib/ai-director/storyboard-flow";
import { applyPatch, PATCH_SCHEMA, validatePatch } from "@/lib/ai-director/storyboard-schema";
import { completeStructuredWith } from "@/lib/ai-director/structured";
import { runOwnModelTest } from "@/lib/browser-ai/own-model-test";
import { OWN_MODEL_TEST_TEXTS } from "@/lib/browser-ai/own-model-test-texts";
import { detectSegmentsLLM } from "@/lib/clip/segment-detection-llm";
import { guestEditorHost } from "@/lib/editor/hosts";
import { runWithLlmComplete } from "@/lib/llm/complete-slot";
import { OWN_MODEL_JOBS } from "@/lib/llm/backends/own-models";
import { wllamaGpuWasmSupported } from "@/lib/llm/backends/wllama-backend";
import { generatePlatformFields } from "@/lib/social/meta-llm";
import { detectScriptLang } from "@/lib/speech/script-lang";
import type { SlidePlanItem } from "@/lib/template/components/slide-plan";
import { setEditorHost } from "@/packages/editor-host";
import fixtures from "../../../test/browser/fixtures/director-requests.json";
import { ENGLISH_TALK, HINDI_TALK, judgeModelClips, type PickedClip, type Talk } from "./cases-clips";
import { DIRECTOR_CASES, type DirectorCase, HINDI_CASES, INTENT_CASES, judge, NEXT_CASES, PATCH_CASES, PATCH_PLAN, type PatchCase, patchMissing, STEP_CASES, STEP_PATCHES } from "./cases-director";
import { HASHTAGS, HINDI_SOCIAL, OWN_LANGUAGE, ownTags, SOCIAL_CASES, type SocialCase, socialProblems } from "./cases-social";
import { playStart } from "./completer";
import { startCase, takeCase } from "./editor-sim";
import { type CallRecord, engine, type ModelRow } from "./engine";
import type { FetchNews } from "./prefetch";

interface Plan {
	models: ModelRow[];
	contextTokens: number;
	suites: string[];
	repeats: number;
	only: string[];
	keepPrompts: boolean;
	/** Every model's first-round tests before any model's others, so an early stop still compares them all. */
	rounds: boolean;
	/** Settings put over the app's own when a model loads, for trying one out. */
	load: Record<string, unknown>;
	/** The same for one model, by its id. */
	loads: Record<string, Record<string, unknown>>;
	/** Models that are not worth their second round. */
	firstRoundOnly: string[];
	/** The questions of suite `try`, by name. */
	tries?: Record<string, { prompt: string; systemPrompt?: string; schema?: Record<string, unknown>; maxTokens?: number }>;
	paused: boolean;
	/** Why it is paused, when the server decided that: the laptop is running out of charge. */
	pausedWhy?: string;
	done: string[];
}

interface Outcome {
	ok: boolean;
	why?: string;
	[more: string]: unknown;
}

interface Job {
	key: string;
	round: number;
	model: ModelRow;
	suite: string;
	test: string;
	repeat: number;
	run: () => Promise<Outcome>;
}

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function say(text: string): void {
	$("now").textContent = text;
}

function note(text: string): void {
	const log = $("log");
	log.textContent = `${text}\n${log.textContent ?? ""}`.slice(0, 6000);
}

async function send(row: Record<string, unknown>): Promise<void> {
	for (let tries = 0; ; tries++) {
		try {
			const res = await fetch("/result", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(row) });
			if (res.ok) return;
			throw new Error(`the server answered ${res.status}`);
		} catch (err) {
			if (tries >= 20) throw err;
			await wait(1500);
		}
	}
}

// ─── What each suite runs ────────────────────────────────────────────────────

const structured = (step: Parameters<typeof engine.ask>[0]) => engine.ask(step);
const slot = <T>(contextTokens: number, fn: () => Promise<T>): Promise<T> => runWithLlmComplete((prompt, opts) => engine.ask({ prompt, ...opts }), contextTokens, fn);

/** A guest's message, worded as the chat words it (packages/actioneditor-editor/tour/TourHub.tsx). */
async function directorTurn(test: DirectorCase): Promise<Outcome> {
	const files = test.files ?? [];
	document.documentElement.lang = test.lang ?? "en";
	startCase(test.project, files);
	const from = files.length ? "pipeline" : "none";
	const message = [test.request, formatDirectorClipFiles({ files, pipelineId: null, from })].join("\n\n");
	try {
		const turn = await runDirectorAgent({ message, request: test.request, files, filesFrom: from, pipelineId: null, groupId: null, history: [], transcript: "", slideDraft: null, onStatus: () => {} });
		const { calls, project } = takeCase();
		const verdict = judge(test, { calls, project, reply: turn.reply, waiting: turn.waiting === true });
		const lang = detectScriptLang(turn.reply);
		const wanted = test.lang ?? "en";
		return { ...verdict, reply: turn.reply, replyInLanguage: lang === wanted || (wanted === "ja" && lang === "zh"), calls, waiting: turn.waiting === true };
	} finally {
		document.documentElement.lang = "en";
	}
}

/** The right first step of a turn, then what the model says is left. */
async function nextRun(test: (typeof NEXT_CASES)[number]): Promise<Outcome> {
	const turn = { ...test, tools: [], allow: /./, missing: () => null } as DirectorCase;
	const { tool, args } = test.first;
	await playStart([{ tool, question: null }, args], 1, () => directorTurn(turn)).catch(() => undefined);
	const left = JSON.parse(engine.lastAnswer("pick") ?? "null") as { remaining: string | null; tool: string | null } | null;
	const more = Boolean(left?.tool) && !nothingLeft(left?.remaining);
	return { ok: more === test.more, why: more === test.more ? "" : more ? `it goes on with "${left?.remaining}"` : "it stops before the message is done", left };
}

async function clipRun(talk: Talk, contextTokens: number): Promise<Outcome> {
	const found = await slot(contextTokens, () => detectSegmentsLLM(talk.words, { minDurationSec: 8, maxDurationSec: 90, maxSegments: talk.want }));
	const details = found.map((s) => {
		const { title, score, reason, hook_quality, completeness, engagement, start_sec, end_sec, detection_method } = s as unknown as Record<string, unknown>;
		return { title, score, reason, hook_quality, completeness, engagement, start_sec, end_sec, detection_method };
	});
	return { ...judgeModelClips(talk, details as unknown as PickedClip[]), details };
}

async function socialRun(test: SocialCase, contextTokens: number): Promise<Outcome> {
	const copy = await slot(contextTokens, () =>
		generatePlatformFields(
			{
				transcript: test.transcript,
				durationSec: test.durationSec,
				// The app's own defaults (PipelineDetailDrawer DEFAULT_AI_COPY).
				aiSettings: { tone: "professional", length: "medium", hashtagCount: HASHTAGS, includeEmojis: true, includeCTA: true, ...(test.language ? { language: test.language } : {}) },
			},
			test.platform,
		),
	);
	const written = engine.lastAnswer("social-tags");
	const problems = socialProblems(test, written === null ? copy : { ...copy, tags: ownTags(written) });
	return { ok: problems.length === 0, why: problems.join("; "), problems, copy };
}

interface Fixture {
	id: string;
	request: string;
	texts?: Array<{ title: string; text: string; url?: string }>;
	expect: { lengthSeconds?: number; lengthAnswer?: string; minShots?: number; maxShots?: number; formatsAllowed?: string[] };
}

const DECKS = (fixtures.requests as unknown as Fixture[]).filter((f) => f.expect.minShots !== undefined);

async function deckRun(test: Fixture): Promise<Outcome> {
	const seconds = deckTargetSeconds(test.request) ?? deckLengthFromAnswer(test.expect.lengthAnswer ?? "") ?? 45;
	const deck = await writeSlideDeck({ request: test.request, targetSeconds: seconds, texts: test.texts, complete: structured, loadTranscript: async () => null, profile: "gpu4b" });
	const { minShots = 1, maxShots = 99, formatsAllowed } = test.expect;
	const odd = formatsAllowed ? deck.slides.filter((s) => !formatsAllowed.includes(s.format)).map((s) => s.format) : [];
	const why = [
		deck.slides.length < minShots || deck.slides.length > maxShots ? `${deck.slides.length} slides, wanted ${minShots} to ${maxShots}` : "",
		Math.abs(deck.estimatedSeconds - seconds) > seconds * 0.4 ? `runs ${Math.round(deck.estimatedSeconds)} s, wanted ${seconds}` : "",
		odd.length ? `slide kinds that do not fit: ${odd.join(", ")}` : "",
		deck.review === "heuristic" ? "the last pass failed and rules finished it" : "",
	].filter(Boolean).join("; ");
	return { ok: why === "", why, title: deck.title, seconds: Math.round(deck.estimatedSeconds), wanted: seconds, slides: deck.slides };
}

async function patchRun(test: PatchCase): Promise<Outcome> {
	const slides = PATCH_PLAN as unknown as SlidePlanItem[];
	const patch = await completeStructuredWith(structured, {
		prompt: buildPatchPrompt(slides, test.request),
		systemPrompt: "You edit a slideshow plan from the user's words. Reply with JSON only: a list of small, typed changes. Change only what they asked.",
		maxTokens: 500,
		temperature: 0.2,
		schema: PATCH_SCHEMA,
		validate: validatePatch,
	});
	const after = applyPatch(slides, patch).slides;
	const missing = patchMissing(test, patch);
	return { ok: !missing, why: missing ?? "", patch, after };
}

/** The same two questions for every model: a long one to read, then a free answer to write. */
async function speedRun(): Promise<Outcome> {
	const board = ENGLISH_TALK.words.map((w) => w.text).join(" ");
	const long = `${board}\n\n${board}\n\nIn one word, what does Dana sell?`;
	const read = await engine.ask({ systemPrompt: "Speed check: reading.", prompt: long, maxTokens: 8, temperature: 0 });
	const write = await engine.ask({ systemPrompt: "Speed check: writing.", prompt: "Write about 200 words on how bread is made, in plain sentences.", maxTokens: 260, temperature: 0 });
	return { ok: true, read, write };
}

/** One of each kind of request, the clips, the social copy and Hindi. The rest is the second round. */
const FIRST_ROUND = new Set([
	...["add-text", "change-title", "white-and-bottom", "translate-title", "split", "delete-close-gap", "music-down", "square", "captions", "look", "best-moments", "tiktok-caption", "vague", "spanish-title"],
	...[ENGLISH_TALK.id, ...SOCIAL_CASES.map((test) => test.id)],
	...["hi-change-title", HINDI_TALK.id, ...HINDI_SOCIAL.map((test) => test.id)],
]);

/**
 * What the tool list would cost if it came before the timeline and the request,
 * where the runtime can keep it from one question to the next. The app's own
 * prompts of one turn, asked as they are and again with their two halves swapped.
 */
async function reuseRun(): Promise<Outcome> {
	const test = DIRECTOR_CASES.find((c) => c.id === "white-and-bottom") as DirectorCase;
	const timed = (calls: CallRecord[]) => calls.map(({ step, ms, promptTokens, cachedTokens, outTokens, text }) => ({ step, ms, promptTokens, cachedTokens, outTokens, text }));
	const swap = (prompt: string) => {
		const at = prompt.indexOf("TOOLS: ");
		return at > 0 ? `${prompt.slice(at)}\n\n${prompt.slice(0, at).trim()}` : prompt;
	};
	// Each on an engine that has read nothing yet: it answers a question it knows out of what it kept.
	await engine.loadAgain();
	engine.takeCalls();
	await directorTurn(test);
	const turn = engine.takeAsked().filter(({ call }) => call.step === "pick" || call.step === "arguments");
	await engine.loadAgain();
	for (const { opts } of turn) await engine.ask({ ...opts, prompt: swap(opts.prompt) });
	const asItIs = timed(turn.map(({ call }) => call));
	const listFirst = timed(engine.takeCalls());
	const total = (calls: Array<{ ms: number }>) => Math.round(calls.reduce((n, c) => n + c.ms, 0) / 1000);
	return { ok: true, why: `${total(asItIs)} s as it is, ${total(listFirst)} s with the tool list first`, asItIs, listFirst };
}

/** The app's own one-minute test of a model a person added (Settings → AI Models), in one language. */
async function ownTestRun(language: string): Promise<Outcome> {
	const test = await runOwnModelTest({
		language,
		complete: (prompt, { systemPrompt, maxTokens, temperature, schema, thinking }) => engine.ask({ prompt, systemPrompt, maxTokens, temperature, schema, thinking }),
	});
	const missed = OWN_MODEL_JOBS.filter((job) => !test.jobs[job]);
	return { ok: missed.length === 0, why: missed.map((job) => `${job}: ${test.why[job]}`).join(", "), result: test };
}

function jobsOf(plan: Plan, model: ModelRow): Job[] {
	const jobs: Job[] = [];
	const add = (suite: string, test: string, repeat: number, run: () => Promise<Outcome>) => {
		if (!plan.suites.includes(suite)) return;
		if (plan.only.length && !plan.only.includes(test)) return;
		jobs.push({ key: `${model.id}|${suite}|${test}|${repeat}`, round: suite === "speed" ? 0 : plan.rounds && !(FIRST_ROUND.has(test) && repeat === 1) ? 2 : 1, model, suite, test, repeat, run });
	};
	const context = plan.contextTokens;
	for (let r = 1; r <= plan.repeats; r++) {
		if (r === 1) add("speed", "speed", r, speedRun);
		if (r === 1) add("reuse", "reuse", r, reuseRun);
		for (const test of DIRECTOR_CASES) add("director", test.id, r, () => directorTurn(test));
		for (const test of INTENT_CASES) {
			add("intent", test.id, r, async () => {
				const read = await detectIntent(test.request, { hasFiles: test.files === true }, structured);
				return { ok: test.right.includes(read.intent), why: test.right.includes(read.intent) ? "" : `read as ${read.intent}, not ${test.right.join(" or ")}`, read };
			});
		}
		for (const test of PATCH_CASES) add("storyboard", test.id, r, () => patchRun(test));
		for (const test of DECKS) add("storyboard", test.id, r, () => deckRun(test));
		for (const test of STEP_CASES) add("steps", test.id, r, () => directorTurn(test));
		for (const test of STEP_PATCHES) add("steps", test.id, r, () => patchRun(test));
		for (const test of NEXT_CASES) add("next", test.id, r, () => nextRun(test));
		add("clips", ENGLISH_TALK.id, r, () => clipRun(ENGLISH_TALK, context));
		for (const test of SOCIAL_CASES) add("social", test.id, r, () => socialRun(test, context));
		for (const test of HINDI_CASES) add("hindi", test.id, r, () => directorTurn(test));
		add("hindi", HINDI_TALK.id, r, () => clipRun(HINDI_TALK, context));
		for (const test of HINDI_SOCIAL) add("hindi", test.id, r, () => socialRun(test, context));
		for (const test of OWN_LANGUAGE) add("language", test.id, r, () => socialRun(test, context));
		for (const language of Object.keys(OWN_MODEL_TEST_TEXTS)) add("own", `own-${language}`, r, () => ownTestRun(language));
		for (const [name, question] of Object.entries(plan.tries ?? {})) add("try", name, r, async () => ({ ok: true, why: await engine.ask({ temperature: 0, ...question }) }));
	}
	return jobs;
}

// ─── The run ─────────────────────────────────────────────────────────────────

const tally = new Map<string, Map<string, { ok: number; all: number }>>();
const speeds = new Map<string, number>();

function count(model: string, suite: string, ok: boolean): void {
	const column = ["intent", "storyboard", "steps", "next"].includes(suite) ? "director" : suite === "language" ? "social" : suite;
	const row = tally.get(model) ?? new Map();
	const cell = row.get(column) ?? { ok: 0, all: 0 };
	cell.all++;
	if (ok) cell.ok++;
	row.set(column, cell);
	tally.set(model, row);
}

function drawTable(models: ModelRow[]): void {
	$("rows").replaceChildren(
		...models.map((model) => {
			const tr = document.createElement("tr");
			const name = document.createElement("th");
			name.scope = "row";
			name.textContent = model.label;
			tr.append(name);
			for (const column of ["director", "clips", "social", "hindi"]) {
				const td = document.createElement("td");
				const cell = tally.get(model.id)?.get(column);
				td.textContent = cell ? `${cell.ok} of ${cell.all}` : "–";
				tr.append(td);
			}
			const speed = document.createElement("td");
			const rate = speeds.get(model.id);
			speed.textContent = rate ? `${rate.toFixed(0)} tokens/s` : "–";
			tr.append(speed);
			return tr;
		}),
	);
}

/** The files this browser holds. Only their models are tested. */
const held = new Set<string>();
let fetcher: Worker | null = null;
let fetchList = "";
/** The model that waits for free disk, if one does. */
let short: string | null = null;

/** Have the worker download the models that still have something to run. */
function fetchModels(models: ModelRow[]): void {
	const list = models.map((m) => m.id).join(",");
	if (list === fetchList) return;
	fetchList = list;
	if (!fetcher) {
		fetcher = new Worker("/page/prefetch.js", { type: "module" });
		fetcher.onmessage = ({ data }: MessageEvent<FetchNews & { id: string }>) => {
			const model = rows.get(data.id);
			if (!model) return;
			short = data.noRoom === undefined ? null : model.id;
			$("ahead").textContent = data.error
				? `${model.label} was not downloaded: ${data.error}`
				: data.done
					? ""
					: data.noRoom !== undefined
						? `${model.label} waits for disk space: ${data.noRoom.toFixed(0)} GB is free.`
						: `Downloading ${model.label} in the background: ${Math.round((data.loaded ?? 0) / 1e6)} of ${Math.round((data.total ?? 0) / 1e6)} MB`;
			if (data.done) held.add(model.ggufUrl);
			if (data.error) void send({ kind: "fetched", model: model.id, ok: false, error: data.error, at: new Date().toISOString() });
		};
	}
	fetcher.postMessage({ fetch: models.map((m) => ({ id: m.id, url: m.ggufUrl, sizeGb: m.sizeGb })) });
}

const rows = new Map<string, ModelRow>();

/** Delete the file of a model that has nothing left to run, to make room for one that waits. */
async function makeRoom(models: ModelRow[], left: Job[]): Promise<void> {
	const done = models.find((m) => held.has(m.ggufUrl) && !left.some((job) => job.model.id === m.id));
	if (!short || !done) return;
	if (engine.model?.id === done.id) await engine.unload();
	held.delete(done.ggufUrl);
	fetcher?.postMessage({ drop: done.ggufUrl });
	short = null;
	note(`${done.label} is finished: its file was deleted to make room.`);
}

async function plan(left: number): Promise<Plan> {
	const res = await fetch(`/plan?left=${left}`, { cache: "no-store" });
	if (!res.ok) throw new Error(`the server answered ${res.status}`);
	return res.json();
}

async function main(): Promise<void> {
	setEditorHost(guestEditorHost());
	const gpu = await (navigator as unknown as { gpu?: { requestAdapter: () => Promise<{ info?: Record<string, unknown> } | null> } }).gpu?.requestAdapter();
	await send({ kind: "page", at: new Date().toISOString(), gpu: Boolean(gpu), gpuInfo: gpu?.info ? { vendor: gpu.info.vendor, architecture: gpu.info.architecture } : null, gpuBuild: wllamaGpuWasmSupported(), isolated: self.crossOriginIsolated, agent: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] ?? "" });
	const unloadable = new Set<string>();
	const loadFailures = new Map<string, number>();
	const failures = new Map<string, number>();
	let testsLeft = 1;
	for (;;) {
		const now = await plan(testsLeft);
		engine.keepPrompts = now.keepPrompts;
		const done = new Set(now.done);
		for (const model of now.models) rows.set(model.id, model);
		const all = now.models.flatMap((model) => jobsOf(now, model)).filter((job) => job.round < 2 || !now.firstRoundOnly.includes(job.model.id)).sort((a, b) => a.round - b.round);
		const left = all.filter((job) => !done.has(job.key) && !unloadable.has(job.model.id) && (failures.get(job.key) ?? 0) < 2);
		testsLeft = left.length;
		$("bar").setAttribute("value", String(all.length ? (all.length - left.length) / all.length : 0));
		drawTable(now.models);
		if (now.paused || left.length === 0) {
			say(now.paused ? now.pausedWhy || "Paused." : all.length ? "Finished. The results are saved." : "Waiting for something to run.");
			if (engine.model) await engine.unload();
			await wait(3000);
			continue;
		}
		fetchModels(now.models.filter((m) => left.some((job) => job.model.id === m.id)));
		await makeRoom(now.models, left);
		const job = left.find((one) => held.has(one.model.ggufUrl));
		if (!job) {
			say("Waiting for a model to download.");
			if (engine.model) await engine.unload();
			await wait(3000);
			continue;
		}
		if (engine.model?.id !== job.model.id) {
			say(`Loading ${job.model.label}…`);
			const started = performance.now();
			let last = "";
			try {
				await engine.load(job.model, now.contextTokens, (_share, text) => {
					last = text;
					say(`${job.model.label}: ${text}`);
				});
				await send({ kind: "load", model: job.model.id, ok: true, ms: Math.round(performance.now() - started), settings: { ...now.load, ...now.loads[job.model.id] }, notice: engine.notice, at: new Date().toISOString() });
			} catch (err) {
				// A large model also fails to load while other programs fill the memory: that passes.
				const failed = (loadFailures.get(job.model.id) ?? 0) + 1;
				loadFailures.set(job.model.id, failed);
				if (failed > 2) unloadable.add(job.model.id);
				await send({ kind: "load", model: job.model.id, ok: false, error: String((err as Error)?.message ?? err), last, at: new Date().toISOString() });
				note(`${job.model.label} did not load: ${(err as Error)?.message ?? err}`);
				if (failed <= 2) {
					say(`${job.model.label} did not load. Trying again in two minutes.`);
					await wait(120_000);
				}
				continue;
			}
		}
		say(`${job.model.label}: ${job.suite}, ${job.test} (${all.length - left.length + 1} of ${all.length})`);
		engine.takeCalls();
		const started = performance.now();
		let outcome: Outcome;
		try {
			outcome = await job.run();
		} catch (err) {
			outcome = { ok: false, why: `failed: ${(err as Error)?.message ?? err}`, error: true };
		}
		const llm: CallRecord[] = engine.takeCalls();
		// The app loads the model again when the engine's memory is nearly full: not the model's own time.
		const reloadMs = llm.flatMap((c) => c.reloads ?? []).reduce((n, r) => n + r.ms, 0);
		const ms = Math.round(performance.now() - started) - reloadMs;
		// Read here and not off what was thrown: only the Director lets the error out.
		const fault = engine.fault;
		if (fault) {
			outcome = { ok: false, why: `failed: ${fault.message}`, error: true };
			failures.set(job.key, (failures.get(job.key) ?? 0) + 1);
			await send({ kind: "breakdown", key: job.key, model: job.model.id, why: fault.message, ...fault, at: new Date().toISOString() });
			await engine.unload();
			if ((failures.get(job.key) ?? 0) < 2) continue;
		}
		if (job.suite === "reuse") note(outcome.why ?? "");
		else if (job.suite === "speed") speeds.set(job.model.id, llm.at(-1)?.writePerSec ?? ((llm.at(-1)?.outTokens ?? 0) * 1000) / Math.max(1, llm.at(-1)?.ms ?? 1));
		else count(job.model.id, job.suite, outcome.ok);
		note(`${outcome.ok ? "✓" : "✗"} ${job.model.label} · ${job.test}${outcome.why ? `: ${outcome.why}` : ""}`);
		await send({ kind: "run", key: job.key, model: job.model.id, suite: job.suite, test: job.test, repeat: job.repeat, ms, reloadMs, hidden: llm.some((c) => c.hidden), ...outcome, llm, at: new Date().toISOString() });
	}
}

main().catch((err) => {
	console.error(err);
	say(`Stopped: ${(err as Error)?.message ?? err}. Reload the page to go on.`);
});
