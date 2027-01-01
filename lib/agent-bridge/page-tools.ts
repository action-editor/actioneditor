/**
 * The editor's tools for an AI that works in the same browser: `window.actionEditorTools`.
 *
 * Claude in Chrome, and others like it, see this tab, click in it and can run a line of script in it. By clicks a
 * title took seven round trips, and its colour and place could not be changed at all; through the editor's own tools
 * four such changes took one (2026-12-30). Where a browser lets a page offer its tools itself, web-mcp.ts does that.
 * Where it does not, the page has them under this one name.
 *
 * They are the tools an AI app on this computer gets, from the same catalog and through the same runner (run-tool.ts),
 * for a guest and as the account alike. The person is asked in the tab before the first step, and sees what runs while
 * it runs; their Stop ends it, also what came through the browser's own list. A question about a download stays in the
 * tab too: this AI shares the person's screen.
 *
 * What it answers is written for how such an AI reads (page-tools-text.ts), and it answers within half a minute: a
 * script of Claude in Chrome's is given up after 45 seconds (measured 2026-12-31). A longer step goes on, and
 * `result()` waits for it.
 *
 * Browser only. Nothing here makes a request.
 */

import { getEditorHost } from "@/packages/editor-host";
import { everyLine, fieldsAmiss, forPage, LIST_MAX, type StateOfVideo, type ToldOfClips, toolFields, toolLine, toolsByArea, toolsNamed, type VideoLine, videoChanges, videoLines } from "./page-tools-text";
import type { AgentTool } from "./protocol";
import { type AgentToolOutcome, type AgentToolSettings, agentToolCatalog, agentToolRefusal, runGuestAgentTool } from "./run-tool";

/** The name on `window`. A plugin's own page has `window.actionEditor`, which is something else. */
export const PAGE_TOOLS_NAME = "actionEditorTools";

/** Kept for the tab, so that opening another video or a reload does not ask again. */
const ANSWER_KEY = "ae-page-agent";

/** How long one script may wait here, all its calls together. */
export const ANSWER_MS = 35_000;
/** How long a call waits for the person's answer to "Let an AI in this browser edit here?" */
export const ASK_MS = 20_000;
/** Calls closer together than this are of one script. */
const SAME_SCRIPT_MS = 700;
/** result() waits at least this long, so that a script that asks again and again does not spin. */
const RESULT_MS = 1000;

export type PageAgentStatus =
	/** Nothing was asked. */
	| "off"
	/** The question is on screen. */
	| "asking"
	| "on"
	/** "Not now": steps are refused until the person allows them in the panel. */
	| "refused";

export interface PageAgentState {
	status: PageAgentStatus;
	/** This page has the tools: an editor is open. */
	here: boolean;
	/** The panel about it is open. */
	open: boolean;
	runningTool: string | null;
	/** What the running step says of itself, such as what it waits for. */
	message: string | null;
	stepsDone: number;
	/** The step that ran when the person ended it. What it had begun may still arrive in the video. */
	stoppedTool: string | null;
}

const START: PageAgentState = { status: "off", here: false, open: false, runningTool: null, message: null, stepsDone: 0, stoppedTool: null };
let state = START;
const listeners = new Set<() => void>();

function set(patch: Partial<PageAgentState>): void {
	state = { ...state, ...patch };
	for (const fn of [...listeners]) fn();
}

export const pageAgentState = (): PageAgentState => state;

export function subscribePageAgent(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

export const showPageAgentPanel = (open: boolean): void => set({ open });

/** Who sits at this editor. An answer is theirs: a guest's yes does not hold for the account they sign in to. */
function person(): string {
	if (getEditorHost().identity.promptForAccount) return "guest";
	// Set by the editor's page (app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx).
	const { __mediaEditorShareContext: account } = globalThis as { __mediaEditorShareContext?: { userId?: string | null } };
	return `account ${account?.userId ?? ""}`;
}

interface Answered {
	by: string;
	allowed: boolean;
}

/** The last answer given on this page. The tab's own is in its storage. */
let answered: Answered | null = null;

function keep(allowed: boolean | null): void {
	answered = allowed === null ? null : { by: person(), allowed };
	try {
		if (answered) sessionStorage.setItem(ANSWER_KEY, JSON.stringify(answered));
		else sessionStorage.removeItem(ANSWER_KEY);
	} catch {
		// Asked again after a reload.
	}
}

function lastAnswer(): Answered | null {
	if (answered) return answered;
	try {
		const kept = JSON.parse(sessionStorage.getItem(ANSWER_KEY) ?? "null") as Answered | null;
		return typeof kept?.by === "string" ? kept : null;
	} catch {
		return null;
	}
}

/** Puts back what this person answered in this tab; an answer of somebody else does not count. */
function recall(): void {
	if (state.status === "asking") return;
	const last = lastAnswer();
	const status = !last || last.by !== person() ? "off" : last.allowed ? "on" : "refused";
	if (status !== state.status) set({ status });
}

export function allowPageAgent(): void {
	keep(true);
	set({ status: "on", stoppedTool: null });
}

export function refusePageAgent(): void {
	keep(false);
	set({ status: "refused" });
}

/** What runs for an AI on this page now, from these functions or from the browser's own list. */
interface Call {
	tool: string;
	message: string | null;
	stop: AbortController;
	/** Who ended it, once its stop signal has fired. */
	ended: string;
}

const calls = new Set<Call>();

/** The oldest call is the one that runs; the others wait for it (run-tool.ts). */
function showRunning(): void {
	const [first] = calls;
	set({ runningTool: first?.tool ?? null, message: first?.message ?? null });
}

function endCalls(ended: string): void {
	for (const call of [...calls]) {
		call.ended = ended;
		call.stop.abort();
	}
}

/** Nothing can take back what a tool has sent out to be made. */
const endedText = (call: Call): string => `${call.ended} What ${call.tool} had begun may still arrive in the video.`;

/** The person ends it: what runs is stopped, and the next step asks again. */
export function stopPageAgent(): void {
	keep(null);
	set({ status: "off", stoppedTool: state.runningTool });
	endCalls("The person stopped it in the editor.");
}

/** Resolves when `done()` is true, or after `ms`. */
function until(done: () => boolean, ms: number): Promise<void> {
	return new Promise((resolve) => {
		let off = () => {};
		const timer = setTimeout(() => end(), Math.max(0, ms));
		const end = () => {
			clearTimeout(timer);
			off();
			resolve();
		};
		off = subscribePageAgent(() => {
			if (done()) end();
		});
		if (done()) end();
	});
}

/** Puts the question on screen unless this person answered it, and waits for the answer. */
export async function askPageAgent(ms: number): Promise<PageAgentStatus> {
	recall();
	if (state.status === "off") set({ status: "asking" });
	await until(() => state.status !== "asking", ms);
	return state.status;
}

export interface PageToolsDeps {
	catalog: (settings: AgentToolSettings) => Promise<AgentTool[]>;
	runTool: typeof runGuestAgentTool;
	/** What the person lets an AI do beyond editing (local-link.ts holds it for every AI that is not the editor's own). */
	settings: () => AgentToolSettings;
	video: () => Promise<VideoNow | null>;
	look: (seconds: number) => Promise<number>;
}

export interface VideoNow extends ToldOfClips {
	/** Which project is open. */
	project: string;
	state: StateOfVideo;
	selected: readonly string[];
	playhead: number;
}

async function videoNow(): Promise<VideoNow | null> {
	const [{ videoOpenHere, onScreenNow }, { editorState }, { clipLook }, { useProjectStore }] = await Promise.all([
		import("@/lib/ai-director/open-video"),
		import("@/packages/actioneditor-editor/services/mcp-editor-ops/lifecycle"),
		import("@/packages/actioneditor-editor/services/mcp-editor-ops/clip-look"),
		import("@/packages/actioneditor-editor/stores/project-store"),
	]);
	if (!videoOpenHere()) return null;
	const { project, getMediaItem } = useProjectStore.getState();
	const files = new Map<string, string>();
	for (const clip of project.timeline.tracks.flatMap((track) => track.clips ?? [])) {
		const name = clip.mediaId ? getMediaItem(clip.mediaId)?.name : undefined;
		if (name) files.set(clip.id, name.slice(0, 60));
	}
	const state = (await editorState()) as StateOfVideo;
	const shown = (state.tracks ?? []).flatMap((track) => track.clips ?? []).filter(({ kind }) => kind !== "caption");
	const looks = new Map(shown.map(({ id }) => [id, clipLook(useProjectStore, id)]));
	return { project: project.id, state, files, looks, ...(await onScreenNow()) };
}

/** Puts the playhead there and gives the preview a moment to draw the picture. */
async function lookAt(seconds: number): Promise<number> {
	const { useTimelineStore } = await import("@/packages/actioneditor-editor/stores/timeline-store");
	const store = useTimelineStore.getState();
	if (store.playbackState === "playing") store.pause();
	store.seekTo(Math.max(0, seconds));
	await new Promise((resolve) => setTimeout(resolve, 400));
	return useTimelineStore.getState().playheadPosition;
}

async function defaultDeps(): Promise<PageToolsDeps> {
	const { agentLinkState } = await import("./local-link");
	return { catalog: agentToolCatalog, runTool: runGuestAgentTool, settings: () => agentLinkState().settings, video: videoNow, look: lookAt };
}

/** The browser's own list of a page's tools (web-mcp.ts) waits as long as the person takes. */
const NO_HURRY_MS = 10 * 60_000;

/** A call that came through that list: the same question first, then the same runner, and the same Stop. */
export const runAfterAsking: typeof runGuestAgentTool = async (tool, args, hooks) => {
	const no = refusalOf(await askPageAgent(NO_HURRY_MS));
	if (no) return { ok: false, error: no };
	const call: Call = { tool, message: null, stop: new AbortController(), ended: "The AI stopped it." };
	const stop = () => call.stop.abort();
	if (hooks.signal?.aborted) stop();
	else hooks.signal?.addEventListener("abort", stop, { once: true });
	calls.add(call);
	showRunning();
	try {
		const outcome = await runGuestAgentTool(tool, args, { ...hooks, signal: call.stop.signal });
		if (outcome.ok) set({ stepsDone: state.stepsDone + 1 });
		return !outcome.ok && call.stop.signal.aborted ? { ok: false, error: endedText(call) } : outcome;
	} finally {
		hooks.signal?.removeEventListener("abort", stop);
		calls.delete(call);
		showRunning();
	}
};

interface Step {
	tool: string;
	args: Record<string, unknown>;
}

type Answer = Record<string, unknown>;

/** The steps of one run(). */
interface Job extends Call {
	steps: readonly Step[];
	answers: Answer[];
	/** The video as it was, and which one that is. */
	before: VideoLine[];
	project: string;
	/** The whole answer, once it is over. */
	answer: Answer | null;
}

let job: Job | null = null;
/** How many calls come from the panel's own box now: it stays open for their answers. */
let fromBox = 0;
/** The script that calls now: since when, how many of its calls wait here, and when the last one was answered. */
let script = { from: 0, calls: 0, last: 0 };

/** What is left of the time a script may wait here. */
const timeLeft = (): number => Math.max(0, script.from + ANSWER_MS - Date.now());

/** One call of a script. What comes right after its answer is of the same script, and has what is left of the time. */
async function inScript<T>(call: () => Promise<T>): Promise<T> {
	const now = Date.now();
	if (!script.calls && now - script.last > SAME_SCRIPT_MS) script = { from: now, calls: 0, last: now };
	const mine = script;
	mine.calls += 1;
	try {
		return await call();
	} finally {
		mine.calls -= 1;
		mine.last = Date.now();
	}
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A step as it may be written: ["tool", { … }], { tool, args }, or { tool, and the fields beside it }. */
function stepOf(value: unknown): Step | null {
	if (typeof value === "string" && value.trim()) return { tool: value.trim(), args: {} };
	if (Array.isArray(value)) return typeof value[0] === "string" && (value[1] === undefined || record(value[1])) ? { tool: value[0].trim(), args: record(value[1]) ?? {} } : null;
	const one = record(value);
	const name = one?.tool ?? one?.name;
	if (!one || typeof name !== "string") return null;
	const { tool: _tool, args, arguments: given, input, ...beside } = one;
	if (one.tool === undefined) delete beside.name;
	return { tool: name.trim(), args: record(args) ?? record(given) ?? record(input) ?? beside };
}

/** The steps a call names, or what is wrong with it. */
export function stepsOf(first: unknown, second?: unknown): Step[] | string {
	const how = `run("editor_add_text", { text: "Hello" }), or a list of such steps: run([["editor_add_text", { text: "Hello" }], ["editor_history", { op: "undo" }]])`;
	if (typeof first === "string" && second !== undefined && !record(second)) return `The fields of ${first} go in an object: ${how}.`;
	const list = Array.isArray(first) && typeof first[0] !== "string" ? first : [typeof first === "string" ? [first, second ?? {}] : first];
	const steps = list.map(stepOf);
	const wrong = steps.indexOf(null);
	if (!list.length || wrong >= 0) return `${list.length > 1 ? `Step ${wrong + 1} names no tool. ` : ""}Name a tool and its fields: ${how}.`;
	return steps as Step[];
}

/** Why none of the steps can run as written, or null. Looked at before the first one runs, so that no half is done. */
function amiss(steps: readonly Step[], tools: readonly AgentTool[], everyTool: boolean, settings: AgentToolSettings): Answer | null {
	for (const [index, step] of steps.entries()) {
		const at = steps.length > 1 ? `Nothing was done. Step ${index + 1}: ` : "";
		// Not in the list while the person has it switched off, which is another answer than that there is none.
		const off = agentToolRefusal(step.tool, settings);
		if (off) return { ok: false, error: `${at}${off}` };
		const tool = tools.find((t) => t.name === step.tool);
		if (!tool) {
			// An account's other tools run on the server, which knows their names.
			if (everyTool) continue;
			return { ok: false, error: `${at}there is no tool called ${step.tool} here.`, close: toolsNamed(tools, step.tool.replace(/_/g, " ")).slice(0, 8).map(toolLine) };
		}
		const { missing, unknown } = fieldsAmiss(tool, step.args);
		const wrong = [...(missing.length ? [`needs ${missing.join(" and ")}`] : []), ...(unknown.length ? [`has no ${unknown.join(" and no ")}`] : [])].join(" and ");
		if (wrong) return { ok: false, error: `${at}${step.tool} ${wrong}.`, fields: toolFields(tool).fields };
	}
	return null;
}

function told(outcome: AgentToolOutcome, levels: 2 | 3): Answer {
	if (!outcome.ok) return { ok: false, error: forPage(outcome.error), ...(outcome.download ? { download: outcome.download.text } : {}) };
	const result = forPage(outcome.result, levels);
	// A tool that answers ok: false itself did not do it either: it needs an account, or there was nothing to undo.
	return record(outcome.result)?.ok === false ? { ...record(result), ok: false } : { ok: true, result };
}

async function work(mine: Job, deps: PageToolsDeps, tools: readonly AgentTool[]): Promise<void> {
	const several = mine.steps.length > 1;
	const { signal } = mine.stop;
	for (const { tool, args } of mine.steps) {
		if (signal.aborted) {
			mine.answers.push({ ...(several ? { tool } : {}), ok: false, error: mine.ended });
			break;
		}
		mine.tool = tool;
		mine.message = null;
		showRunning();
		const outcome = await deps.runTool(tool, args, {
			settings: { ...deps.settings(), aiMayApprove: false },
			signal,
			onProgress: (p) => {
				if (mine.answer || !p.message) return;
				mine.message = p.message;
				showRunning();
			},
		});
		const answer = !outcome.ok && signal.aborted ? { ok: false, error: endedText(mine) } : told(outcome, several ? 2 : 3);
		if (!outcome.ok && !tools.some((t) => t.name === tool)) answer.close = toolsNamed(tools, tool.replace(/_/g, " ")).slice(0, 8).map(toolLine);
		mine.answers.push(several ? { tool, ...answer } : answer);
		if (!answer.ok) break;
		set({ stepsDone: state.stepsDone + 1 });
	}
	const after = await deps.video().catch(() => null);
	// Another video was opened or begun: all of it is new, and nothing of the one before is gone.
	const { now, gone } = after ? videoChanges(after.project === mine.project ? mine.before : [], everyLine(after.state, after)) : { now: [], gone: [] };
	const last = mine.answers[mine.answers.length - 1];
	mine.answer = {
		...(several ? { ok: last.ok, done: mine.answers.filter((a) => a.ok).length, of: mine.steps.length, steps: mine.answers } : last),
		...(now.length ? { now } : {}),
		...(gone.length ? { gone } : {}),
	};
}

/** The answer of the last steps, or where they are when it takes longer than a script can wait. */
async function answerOf(mine: Job, ms: number): Promise<Answer> {
	await until(() => mine.answer !== null, ms);
	if (mine.answer) return mine.answer;
	return {
		running: true,
		tool: mine.tool,
		...(mine.steps.length > 1 ? { done: mine.answers.length, of: mine.steps.length } : {}),
		...(mine.message ? { message: forPage(mine.message) } : {}),
		next: "It goes on by itself. result() waits for it, up to half a minute each time.",
	};
}

/** In words that hold in every language of the app: the question itself is in the person's own. */
const NOT_YET = "The person has not answered yet. The editor asks them in this tab whether an AI in this browser may edit here. Only they answer that: do not press Allow or Not now for them. Nothing was done. Run it again after their answer.";
const NOT_NOW = "The person chose Not now when the editor asked whether an AI in this browser may edit here. Only they can change that, in the panel about it, which the model menu of the AI Director opens. Nothing was done.";

const refusalOf = (status: PageAgentStatus): string | null => (status === "on" ? null : status === "refused" ? NOT_NOW : NOT_YET);

export interface PageTools {
	help: () => Promise<Answer>;
	tools: (search?: string) => Promise<string[] | Record<string, string[]>>;
	fields: (...names: string[]) => Promise<unknown>;
	video: () => Promise<Answer>;
	look: (seconds: number) => Promise<Answer>;
	run: (tool: unknown, fields?: unknown) => Promise<Answer>;
	result: () => Promise<Answer>;
}

/** The functions themselves, over `deps`. `everyTool`: an account may run tools that the page does not list. */
export function makePageTools(deps: PageToolsDeps, everyTool: () => boolean): PageTools {
	const catalog = () => deps.catalog(deps.settings());

	/** Null when the person lets an AI work here, asked now if they were not yet. */
	const notAllowed = async (): Promise<Answer | null> => {
		const error = refusalOf(await askPageAgent(Math.min(ASK_MS, timeLeft())));
		return error ? { ok: false, error } : null;
	};

	/** What is open is on the person's screen, and told without asking; after their Not now it is not. */
	const video = async (): Promise<Answer> => {
		recall();
		if (state.status === "refused") return { ok: false, error: NOT_NOW };
		const open = await deps.video();
		if (!open) return { about: "No video is open in this tab.", clips: [] };
		return { ...videoLines(open.state, open), selected: [...open.selected].slice(0, LIST_MAX), playhead: `${Math.round(open.playhead * 100) / 100} s` };
	};

	const fields = async (...names: string[]): Promise<unknown> => {
		const tools = await catalog();
		const answers = names.flat().map((name) => {
			const tool = tools.find((t) => t.name === name);
			return tool ? toolFields(tool) : { tool: name, error: "There is no tool of this name here.", close: toolsNamed(tools, String(name).replace(/_/g, " ")).slice(0, 8).map(toolLine) };
		});
		return answers.length === 1 ? answers[0] : answers;
	};

	const run = async (first: unknown, second?: unknown): Promise<Answer> => {
		const steps = stepsOf(first, second);
		if (typeof steps === "string") return { ok: false, error: steps };
		const tools = await catalog();
		const wrong = amiss(steps, tools, everyTool(), deps.settings()) ?? (await notAllowed());
		if (wrong) return wrong;
		if (job && !job.answer) return { ok: false, error: `Nothing was done: ${job.tool} is still running. result() waits for it.` };
		// Open since the person allowed it there, the panel covers the timeline. Once only: they may open it again to stop this.
		if (!fromBox && !state.stepsDone) set({ open: false });
		const mine: Job = { steps, tool: steps[0].tool, message: null, stop: new AbortController(), ended: "", answers: [], before: [], project: "", answer: null };
		job = mine;
		calls.add(mine);
		const open = await deps.video().catch(() => null);
		if (open) Object.assign(mine, { before: everyLine(open.state, open), project: open.project });
		void work(mine, deps, tools)
			.catch((err) => {
				mine.answer = { ok: false, error: err instanceof Error ? err.message : String(err) };
			})
			.finally(() => {
				calls.delete(mine);
				showRunning();
			});
		return answerOf(mine, timeLeft());
	};

	const may = (): string => {
		recall();
		if (state.status === "on") return "The person has allowed it in this tab.";
		return state.status === "refused" ? NOT_NOW : "Before the first step the editor asks the person in this tab whether an AI in this browser may edit here. Only they answer that: do not press Allow or Not now for them.";
	};

	const api: PageTools = {
		help: async () => ({
			about: "The editor's own tools, for an AI that works in this browser tab. They change the video that is open here, and each change to it can be undone. What a tool does to files or to saved work, and what it exports or posts, stays done.",
			functions: [
				'run("editor_set_text", { clipId: "text-1", color: "#e5484d" }) runs one tool and answers { ok, result }, with the timeline lines that are new or different.',
				"run([[tool, fields], [tool, fields]]) runs several, one after another, and stops at the first that fails.",
				'fields("editor_set_text") lists what a tool takes. A tool that is given a field it does not have does nothing and says so.',
				'tools("captions") finds tools by words. tools() lists them all, by the first word of their names.',
				"video() is the open video: its clips with their ids, times, looks, movements and tracks, what is selected, and the playhead. What is as on every new clip, such as volume 1 or no fade, is left out.",
				"look(3.5) puts the preview at 3.5 seconds, for a screenshot.",
				"result() waits for a step that takes longer than half a minute.",
				"Take an answer as it comes: in an object of your own, your script tool may cut its inner parts. Claude in Chrome's does so below five levels, and after 1,000 characters of a text.",
				...(everyTool() ? ['Tools for the rest of the account (library, pipelines, review, publishing) run the same way: run("capabilities_find", { query: "schedule a post" }) names them.'] : []),
			],
			permission: may(),
			video: await video(),
			tools: toolsByArea(await catalog()),
		}),
		tools: async (search) => {
			const words = typeof search === "string" ? search.trim() : "";
			if (!words) return toolsByArea(await catalog());
			const found = toolsNamed(await catalog(), words).map(toolLine);
			if (!found.length) return [`No tool of this page is about "${words}".`];
			return found.length > LIST_MAX ? [...found.slice(0, LIST_MAX), `and ${found.length - LIST_MAX} more: add a word to find them`] : found;
		},
		fields,
		video,
		look: async (seconds) => {
			if (typeof seconds !== "number" || !Number.isFinite(seconds)) return { ok: false, error: "look takes a time in seconds: look(3.5)." };
			return (await notAllowed()) ?? { ok: true, showing: `${Math.round((await deps.look(seconds)) * 100) / 100} s` };
		},
		run,
		result: async () => (job ? answerOf(job, Math.max(RESULT_MS, timeLeft())) : { ok: false, error: "No step was run yet." }),
	};
	return Object.fromEntries(Object.entries(api).map(([name, call]) => [name, (...args: unknown[]) => Object.assign(inScript(() => (call as (...a: unknown[]) => Promise<unknown>)(...args)), NO_AWAIT)])) as unknown as PageTools;
}

/** What a script without `await` gets to see of an answer that is still to come. Claude in Chrome showed "{}". */
const NO_AWAIT = { note: "Put await in front of this call: its answer comes a moment later." };

/**
 * The same functions for an AI that can type into the page and not run scripts: "help", "fields editor_set_text", or
 * steps as JSON. Answers as text.
 */
export async function typedPageTools(text: string, tools: PageTools): Promise<string> {
	const typed = text.trim();
	const word = /^(help|tools|fields|video|look|result)\b\s*(.*)$/is.exec(typed);
	const name = /^([a-z][a-z0-9_]*)\s*(\{.*\})?$/is.exec(typed);
	const answer = async (): Promise<unknown> => {
		if (!typed) return tools.help();
		if (word) {
			const rest = word[2].trim();
			const what = word[1].toLowerCase() as "help" | "tools" | "fields" | "video" | "look" | "result";
			if (what === "look") return tools.look(Number.parseFloat(rest));
			if (what === "fields") return tools.fields(...rest.split(/[\s,]+/).filter(Boolean));
			return what === "tools" ? tools.tools(rest) : tools[what]();
		}
		try {
			return await (name ? tools.run(name[1], name[2] ? JSON.parse(name[2]) : {}) : tools.run(JSON.parse(typed)));
		} catch (err) {
			return { ok: false, error: `That is not written as steps (${err instanceof Error ? err.message : String(err)}). One step: editor_set_text {"clipId": "text-1", "color": "#e5484d"}. Several: [["editor_add_text", {"text": "Hello"}]]` };
		}
	};
	fromBox += 1;
	try {
		return JSON.stringify(await answer(), null, 1);
	} finally {
		fromBox -= 1;
	}
}

let installed: { tools: PageTools; users: number; leaving?: ReturnType<typeof setTimeout> } | null = null;

/**
 * An editor that opens another video, or begins one, goes off the page and is back a moment later. What an AI runs then
 * goes on: the texts it added after `editor_begin` were given up as "The editor was closed" (2026-12-31).
 */
export const BACK_MS = 10_000;

/** The functions this page has now, for the panel's own box. */
export const pageTools = (): PageTools | null => installed?.tools ?? null;

/** Puts the functions on the page, once however many parts of it ask. Returns what takes them away again. */
export async function installPageTools(): Promise<() => void> {
	if (typeof window === "undefined") return () => {};
	if (!installed) {
		const tools = Object.freeze(makePageTools(await defaultDeps(), () => getEditorHost().director.accountTools));
		installed ??= { tools, users: 0 };
		Object.defineProperty(window, PAGE_TOOLS_NAME, { value: installed.tools, configurable: true });
		recall();
		set({ here: true });
	}
	const mine = installed;
	mine.users += 1;
	clearTimeout(mine.leaving);
	let gone = false;
	return () => {
		if (gone) return;
		gone = true;
		mine.users -= 1;
		if (mine.users > 0 || installed !== mine) return;
		mine.leaving = setTimeout(() => {
			if (installed !== mine) return;
			installed = null;
			// The development server swaps files while the page is open: the new copy has put its own there by now.
			if (Object.getOwnPropertyDescriptor(window, PAGE_TOOLS_NAME)?.value === mine.tools) Reflect.deleteProperty(window, PAGE_TOOLS_NAME);
			set({ here: false, open: false });
			endCalls("The editor was closed.");
		}, BACK_MS);
	};
}

export function _resetPageToolsForTests(): void {
	endCalls("");
	calls.clear();
	job = null;
	fromBox = 0;
	script = { from: 0, calls: 0, last: 0 };
	clearTimeout(installed?.leaving);
	installed = null;
	answered = null;
	state = START;
	listeners.clear();
}
