/**
 * The editor's tools for an AI in the same browser (lib/agent-bridge/page-tools.ts): the question before the first
 * step, steps that run whole or not at all, and answers in the form that Claude in Chrome's script tool lets through.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import { buildDirectorBrowserTools } from "../lib/ai-director/browser-tools-build";
import {
	_resetPageToolsForTests,
	allowPageAgent,
	ANSWER_MS,
	ASK_MS,
	BACK_MS,
	installPageTools,
	makePageTools,
	PAGE_TOOLS_NAME,
	type PageTools,
	type PageToolsDeps,
	pageAgentState,
	refusePageAgent,
	runAfterAsking,
	showPageAgentPanel,
	stepsOf,
	stopPageAgent,
	typedPageTools,
	type VideoNow,
} from "../lib/agent-bridge/page-tools";
import { everyLine, forPage, plain, toolFields, toolLine, toolsByArea, toolsNamed, videoChanges, videoLines } from "../lib/agent-bridge/page-tools-text";
import { AGENT_NETWORK_TOOLS, type AgentTool } from "../lib/agent-bridge/protocol";
import { type AgentToolOutcome, type AgentToolSettings, agentToolCatalog, DEFAULT_AGENT_TOOL_SETTINGS, runGuestAgentTool } from "../lib/agent-bridge/run-tool";
import { setEditorSessionMode } from "../lib/editor/session";

const src = (rel: string) => readFileSync(path.join(process.cwd(), rel), "utf8");

/** What Claude in Chrome's script tool cut, left out or withheld on 2026-12-31: a whole text of 20 letters and more is encoded data to it. */
function comesThrough(value: unknown, where = "answer", depth = 0): void {
	if (typeof value === "string") {
		assert.ok(value.length <= 1000, `${where}: ${value.length} characters`);
		assert.ok(!(/=/.test(value) && /[;&]/.test(value)), `${where} reads as a cookie: ${value.slice(0, 200)}`);
		assert.doesNotMatch(value, /^[A-Za-z0-9+/=]{20,}$/, `${where} reads as encoded data`);
		return;
	}
	if (value === null || typeof value !== "object") return;
	assert.ok(depth < 5, `${where} is too deep`);
	if (Array.isArray(value)) assert.ok(value.length <= 100, `${where}: ${value.length} entries`);
	for (const [key, one] of Object.entries(value)) {
		assert.doesNotMatch(key, /session|token|auth|password|secret|cookie|apikey|bearer|credential/i, `${where}: withheld for its name`);
		comesThrough(one, `${where}.${key}`, depth + 1);
	}
}

const TOOLS: AgentTool[] = [
	{ name: "editor_set_text", description: "Restyle an EXISTING text clip: its wording and colour. Returns { ok }.", inputSchema: { type: "object", properties: { clipId: { type: "string", description: "The text clip to restyle." }, color: { type: "string" }, sessionId: { type: "string" } }, required: ["clipId"] }, core: true },
	{ name: "editor_add_text", description: "Add an editable text clip to a text track.", inputSchema: { type: "object", properties: { text: { type: "string" }, color: { type: "string" } }, required: ["text"] }, core: true },
	{ name: "editor_add_captions", description: "Add karaoke captions to a captions track.", inputSchema: { type: "object", properties: {} }, core: false },
];

const video = (clips: Array<{ id: string; text: string; look?: Record<string, string | number> }>, project = "p-1"): VideoNow => ({
	project,
	state: { name: "Summer sale", width: 1080, height: 1920, duration: 12, unsavedEdits: true, tracks: [{ id: "track-1", type: "text", clips: clips.map(({ id, text }) => ({ id, text, kind: "text", start: 0, duration: 5 })) }] },
	looks: new Map(clips.map(({ id, look }) => [id, look ?? {}])),
	selected: ["text-1"],
	playhead: 1.234,
});

interface Ran {
	tool: string;
	args: Record<string, unknown>;
	aiMayApprove: boolean;
}

/** The functions over a stand-in editor: `ran` is what reached it, `clips` its titles. */
function stand(
	over: { everyTool?: boolean; run?: (tool: string, args: Record<string, unknown>, hooks: Parameters<PageToolsDeps["runTool"]>[2]) => Promise<AgentToolOutcome> | undefined; tools?: AgentTool[]; settings?: AgentToolSettings } = {},
) {
	const ran: Ran[] = [];
	const clips: Array<{ id: string; text: string; look?: Record<string, string | number> }> = [{ id: "text-1", text: "Big sale", look: { fontSize: 76, color: "#ffffff" } }];
	let project = "p-1";
	const api = makePageTools(
		{
			catalog: async () => over.tools ?? TOOLS,
			settings: () => over.settings ?? DEFAULT_AGENT_TOOL_SETTINGS,
			video: async () => video(clips.map((c) => ({ ...c })), project),
			look: async (at) => Math.min(at, 12),
			runTool: async (tool, args, hooks) => {
				ran.push({ tool, args, aiMayApprove: hooks.settings.aiMayApprove });
				const other = over.run?.(tool, args, hooks);
				if (other) return other;
				if (tool === "editor_begin") [project] = [String(args.name), clips.splice(0)];
				if (tool === "editor_set_text" && args.color) clips[0].look = { ...clips[0].look, color: String(args.color) };
				if (tool === "editor_add_text") clips.push({ id: `text-${clips.length + 1}`, text: String(args.text) });
				return { ok: true, result: { ok: true, clipId: "text-1", sessionId: "s-1" } };
			},
		},
		() => over.everyTool === true,
	);
	return { api, ran };
}

/** Lets what waits on promises go on, then moves the clock. */
async function pass(ms: number): Promise<void> {
	for (let i = 0; i < 50; i++) await Promise.resolve();
	mock.timers.tick(ms);
	for (let i = 0; i < 50; i++) await Promise.resolve();
}

/** The tab's own storage, which outlives a page. */
const tab = new Map<string, string>();
const page = globalThis as { sessionStorage?: unknown; __mediaEditorShareContext?: { userId: string | null } };

beforeEach(() => {
	mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	tab.clear();
	page.sessionStorage = { getItem: (k: string) => tab.get(k) ?? null, setItem: (k: string, v: string) => tab.set(k, v), removeItem: (k: string) => tab.delete(k) };
	setEditorSessionMode("guest");
});
afterEach(() => {
	_resetPageToolsForTests();
	mock.timers.reset();
	delete page.sessionStorage;
	delete page.__mediaEditorShareContext;
});

test("the person is asked once, in the tab, before the first step, and the step runs after their yes", async () => {
	const { api, ran } = stand();
	const answer = api.run("editor_set_text", { clipId: "text-1", color: "#e5484d" });
	await pass(1000);
	assert.equal(pageAgentState().status, "asking");
	assert.equal(ran.length, 0, "nothing runs while the question is open");
	allowPageAgent();
	await pass(0);
	// A new colour is a different line: what the AI changed is told without another question.
	assert.deepEqual(await answer, { ok: true, result: { ok: true, clipId: "text-1" }, now: ['text-1: text "Big sale", 0 to 5 s, fontSize 76, color #e5484d, track 1 (text) track-1'] });
	// A download is asked about in the tab, never through the AI that shares the person's screen.
	assert.deepEqual(ran, [{ tool: "editor_set_text", args: { clipId: "text-1", color: "#e5484d" }, aiMayApprove: false }]);
	assert.equal(pageAgentState().stepsDone, 1);

	const second = api.run("editor_add_text", { text: "Hello" });
	await pass(0);
	assert.deepEqual(await second, { ok: true, result: { ok: true, clipId: "text-1" }, now: ['text-2: text "Hello", 0 to 5 s, track 1 (text) track-1'] });
});

test("without an answer the AI is told so before its script is given up, and nothing runs afterwards", async () => {
	const { api, ran } = stand();
	const answers: Record<string, unknown>[] = [];
	void api.run("editor_set_text", { clipId: "text-1" }).then((a) => answers.push(a));
	await pass(ASK_MS - 1);
	assert.equal(answers.length, 0);
	await pass(1);
	assert.equal(answers[0]?.ok, false);
	assert.match(String(answers[0]?.error), /has not answered yet.*Nothing was done\. Run it again after their answer\./);
	allowPageAgent();
	await pass(1000);
	assert.equal(ran.length, 0, "a yes that comes late starts nothing by itself");
});

test("Not now is kept to: later steps are refused without another question, until the person allows them", async () => {
	const { api, ran } = stand();
	const answer = api.run("editor_set_text", { clipId: "text-1" });
	await pass(0);
	refusePageAgent();
	await pass(0);
	assert.match(String((await answer).error), /The person chose Not now/);
	const again = api.run("editor_set_text", { clipId: "text-1" });
	await pass(0);
	assert.match(String((await again).error), /The person chose Not now/);
	assert.equal(pageAgentState().status, "refused");
	allowPageAgent();
	const now = api.run("editor_set_text", { clipId: "text-1" });
	await pass(0);
	assert.equal((await now).ok, true);
	assert.equal(ran.length, 1);
});

test("a list of steps is looked at first and runs whole or not at all", async () => {
	const { api, ran } = stand();
	allowPageAgent();
	const wrong = await api.run([
		["editor_add_text", { text: "Hello" }],
		["editor_set_text", { colour: "red" }],
	]);
	assert.equal(wrong.error, "Nothing was done. Step 2: editor_set_text needs clipId and has no colour.");
	assert.deepEqual(wrong.fields, ["clipId (needed) text: The text clip to restyle.", "color text"]);
	const extra = await api.run("editor_set_text", { clipId: "text-1", colour: "red" });
	assert.equal(extra.error, "editor_set_text has no colour.");
	const unknown = await api.run("editor_captions", {});
	assert.equal(unknown.error, "there is no tool called editor_captions here.");
	assert.match(String((unknown.close as string[])[0]), /^editor_add_captions: /);
	assert.equal(ran.length, 0);

	const answer = api.run([["editor_add_text", { text: "Hello" }], { tool: "editor_set_text", args: { clipId: "text-1" } }, { name: "editor_set_text", clipId: "text-2" }]);
	await pass(0);
	const whole = await answer;
	assert.deepEqual([whole.ok, whole.done, whole.of], [true, 3, 3]);
	assert.deepEqual(ran.map((r) => [r.tool, r.args]), [["editor_add_text", { text: "Hello" }], ["editor_set_text", { clipId: "text-1" }], ["editor_set_text", { clipId: "text-2" }]]);
});

test("several steps stop at the first that fails, and the answer says what was done", async () => {
	const { api, ran } = stand({ run: (tool) => (tool === "editor_set_text" ? Promise.resolve({ ok: false, error: 'No clip "text-9" on the timeline.' }) : undefined) });
	allowPageAgent();
	const answer = api.run([["editor_add_text", { text: "Hello" }], ["editor_set_text", { clipId: "text-9" }], ["editor_add_text", { text: "Never" }]]);
	await pass(0);
	const told = await answer;
	assert.deepEqual([told.ok, told.done, told.of], [false, 1, 3]);
	assert.deepEqual((told.steps as unknown[])[1], { tool: "editor_set_text", ok: false, error: 'No clip "text-9" on the timeline.' });
	assert.equal((told.now as string[]).length, 1);
	assert.equal(ran.length, 2);
	comesThrough(told);
});

test("a step longer than a script may wait goes on, and result() waits for it", async () => {
	let finish: (o: AgentToolOutcome) => void = () => {};
	const { api } = stand({
		run: (tool, _args, hooks) => {
			if (tool !== "editor_add_captions") return undefined;
			hooks.onProgress?.({ message: "Listening to the video" });
			return new Promise((resolve) => {
				finish = resolve;
			});
		},
	});
	allowPageAgent();
	const answers: Record<string, unknown>[] = [];
	void api.run("editor_add_captions").then((a) => answers.push(a));
	await pass(ANSWER_MS - 1);
	assert.equal(answers.length, 0);
	await pass(1);
	assert.deepEqual([answers[0]?.running, answers[0]?.tool, answers[0]?.message], [true, "editor_add_captions", "Listening to the video"]);

	// The same script goes on: nothing is left of its time, so it hears at once and starts nothing.
	const more = api.run("editor_set_text", { clipId: "text-1" });
	await pass(0);
	assert.match(String((await more).error), /editor_add_captions is still running\. result\(\) waits for it\./);

	await pass(5000);
	let later: Record<string, unknown> | undefined;
	void api.result().then((a) => {
		later = a;
	});
	await pass(10_000);
	assert.equal(later, undefined, "a new script has time again");
	finish({ ok: true, result: { added: 12 } });
	await pass(0);
	assert.deepEqual(later, { ok: true, result: { added: 12 } });
	assert.equal(pageAgentState().runningTool, null);
});

test("the calls of one script share its time, and the person's Stop ends what runs", async () => {
	const { api, ran } = stand({
		run: (_tool, _args, hooks) =>
			new Promise((resolve) => {
				setTimeout(() => resolve({ ok: true, result: {} }), 20_000);
				hooks.signal?.addEventListener("abort", () => resolve({ ok: false, error: "editor_add_captions was stopped." }));
			}),
	});
	allowPageAgent();
	let first: Record<string, unknown> | undefined;
	let second: Record<string, unknown> | undefined;
	void api.run("editor_add_captions").then(async (a) => {
		first = a;
		second = await api.run("editor_add_captions");
	});
	await pass(20_000);
	assert.equal(first?.ok, true);
	await pass(ANSWER_MS - 20_000);
	assert.equal(second?.running, true, "the second call was answered within the script's time");
	stopPageAgent();
	await pass(1000);
	const ended = api.result();
	await pass(0);
	// Some tools cannot be ended: the AI is told, and so is the person in the panel.
	assert.equal((await ended).error, "The person stopped it in the editor. What editor_add_captions had begun may still arrive in the video.");
	assert.deepEqual([pageAgentState().status, pageAgentState().stoppedTool], ["off", "editor_add_captions"]);
	assert.equal(ran.length, 2);
	allowPageAgent();
	assert.equal(pageAgentState().stoppedTool, null);
});

test("after the person's Stop no further step begins, even if the running one went through", async () => {
	const { api, ran } = stand({ run: (tool) => (tool === "editor_add_captions" ? new Promise((resolve) => setTimeout(() => resolve({ ok: true, result: {} }), 1000)) : undefined) });
	allowPageAgent();
	const answer = api.run([["editor_add_captions"], ["editor_add_text", { text: "Never" }]]);
	await pass(500);
	stopPageAgent();
	await pass(500);
	const told = await answer;
	assert.deepEqual([told.ok, told.done, told.of], [false, 1, 2]);
	assert.match(JSON.stringify(told.steps), /The person stopped it/);
	assert.equal(ran.length, 1);
});

test("an account may run a tool that the page does not list; a guest's page has no other", async () => {
	const account = stand({ everyTool: true, run: (tool) => (tool === "pipeline_list" ? Promise.resolve({ ok: true, result: [{ id: "p1" }] }) : undefined) });
	allowPageAgent();
	const answer = account.api.run("pipeline_list", { limit: 3 });
	await pass(0);
	assert.deepEqual(await answer, { ok: true, result: [{ id: "p1" }] });
	assert.match(((await account.api.help()).functions as string[]).join("\n"), /capabilities_find/);
	const guest = stand();
	assert.match(String((await guest.api.run("pipeline_list")).error), /no tool called pipeline_list/);
	assert.doesNotMatch(((await guest.api.help()).functions as string[]).join("\n"), /capabilities_find/);
});

test("the functions tell what is open, and look shows a time", async () => {
	const { api } = stand();
	assert.deepEqual(await api.video(), {
		about: "Summer sale, 1080 x 1920, 12 s long, with edits that are not saved. Track 1 is in front.",
		clips: ['text-1: text "Big sale", 0 to 5 s, fontSize 76, color #ffffff, track 1 (text) track-1'],
		selected: ["text-1"],
		playhead: "1.23 s",
	});
	assert.equal((await api.look("x" as unknown as number)).ok, false);
	assert.deepEqual(await api.tools("captions"), ["editor_add_captions: Add karaoke captions to a captions track."]);
	assert.equal((await api.result()).error, "No step was run yet.");
	assert.deepEqual(await api.fields("editor_add_text"), { tool: "editor_add_text", about: ["Add an editable text clip to a text track."], fields: ["text (needed) text", "color text"] });
	assert.match(String((await api.help()).permission), /asks the person in this tab.*Only they answer that: do not press Allow or Not now for them\./);
	assert.equal(pageAgentState().status, "off", "reading what is on screen asks nothing");
	// It moves the person's preview, so they are asked before it does.
	const look = api.look(3.5);
	await pass(0);
	assert.equal(pageAgentState().status, "asking");
	allowPageAgent();
	await pass(0);
	assert.deepEqual(await look, { ok: true, showing: "3.5 s" });
	assert.equal((await api.help()).permission, "The person has allowed it in this tab.");
	comesThrough(await api.help());
});

test("an answer is kept for the tab and for who gave it", async () => {
	const { api } = stand();
	const status = async () => {
		await api.video();
		return pageAgentState().status;
	};
	allowPageAgent();
	// A reload, or another video in the same tab.
	_resetPageToolsForTests();
	assert.equal(await status(), "on");

	// The guest signs in: an AI would now work with the account, which they did not allow.
	page.__mediaEditorShareContext = { userId: "user-1" };
	setEditorSessionMode("account");
	assert.equal(await status(), "off");
	allowPageAgent();
	assert.equal(await status(), "on");
	_resetPageToolsForTests();
	page.__mediaEditorShareContext = { userId: "user-2" };
	assert.equal(await status(), "off", "nor does it hold for another account");

	// Their Not now is kept as well, and nothing of the video is told after it.
	refusePageAgent();
	_resetPageToolsForTests();
	assert.match(String((await api.video()).error), /The person chose Not now.*Only they can change that/);
	assert.equal(pageAgentState().status, "refused");
	assert.match(String((await api.look(1)).error), /The person chose Not now/);
	const help = await api.help();
	assert.match(JSON.stringify([help.permission, help.video]), /chose Not now.*chose Not now/);
	stopPageAgent();
	assert.equal(tab.size, 0, "switched off in the panel, the next step asks again");
});

test("a tool that answers that it did not do it counts as failed, and nothing after it runs", async () => {
	const needs = { ok: false, needsAccount: true, tool: "editor_set_text", error: "This needs a free account.", nextStep: { askUser: "Ask the person whether they want one." } };
	const { api, ran } = stand({ run: (tool) => (tool === "editor_set_text" ? Promise.resolve({ ok: true, result: needs }) : undefined) });
	allowPageAgent();
	const one = api.run("editor_set_text", { clipId: "text-1" });
	await pass(0);
	assert.deepEqual(await one, { ...needs, ok: false });
	const list = api.run([["editor_set_text", { clipId: "text-1" }], ["editor_add_text", { text: "Never" }]]);
	await pass(0);
	const told = await list;
	assert.deepEqual([told.ok, told.done, told.of], [false, 0, 2]);
	assert.match(JSON.stringify(told.steps), /This needs a free account\./);
	assert.deepEqual(ran.map((r) => r.tool), ["editor_set_text", "editor_set_text"]);
	assert.equal(pageAgentState().stepsDone, 0);
});

test("a guest's page tells of every tool it has, and why one is switched off", async () => {
	// Without a page to fetch from, a guest's catalog holds the tools of their own files and lists; the editor's are beside it.
	const own = await agentToolCatalog(DEFAULT_AGENT_TOOL_SETTINGS);
	const tools = [...new Map([...buildDirectorBrowserTools().tools, ...own].map((t) => [t.name, t])).values()] as AgentTool[];
	assert.ok(own.length > 40 && tools.length > 120, `${own.length} and ${tools.length} tools`);
	const { api } = stand({ tools });
	const help = await api.help();
	comesThrough(help);
	assert.ok(JSON.stringify(help).length < 48_000, `${JSON.stringify(help).length} characters in all`);
	const named = (areas: unknown) => Object.values(areas as Record<string, string[]>).flat().map((line) => line.split(":")[0]).sort();
	assert.deepEqual(named(help.tools), tools.map((t) => t.name).sort());
	assert.deepEqual(named(await api.tools()), named(help.tools));

	const off = [...AGENT_NETWORK_TOOLS][0];
	assert.ok(!tools.some((t) => t.name === off));
	assert.match(String((await api.run(off, {})).error), /The person has that switched off for AI agents/);
	assert.equal(pageAgentState().status, "off", "and nobody is asked for it");
});

test("a call from the browser's own list asks too, and the person's Stop ends it", async () => {
	const hooks = { settings: DEFAULT_AGENT_TOOL_SETTINGS, director: () => new Promise<never>(() => {}) } as Parameters<typeof runAfterAsking>[2];
	const first = runAfterAsking("editor_state", {}, hooks);
	const second = runAfterAsking("editor_add_text", { text: "Hi" }, hooks);
	await pass(0);
	assert.equal(pageAgentState().status, "asking");
	allowPageAgent();
	await pass(0);
	assert.equal(pageAgentState().runningTool, "editor_state", "the one that runs, not the one that waits for it");
	// A call stopped while it waits is answered at once, and never begins.
	const stop = new AbortController();
	const third = runGuestAgentTool("editor_add_shape", {}, { ...hooks, signal: stop.signal });
	stop.abort();
	assert.deepEqual(await third, { ok: false, error: "editor_add_shape was stopped before it started." });
	stopPageAgent();
	assert.match(JSON.stringify(await first), /The person stopped it in the editor\. What editor_state had begun may still arrive/);
	assert.match(JSON.stringify(await second), /The person stopped it in the editor\./);
	assert.equal(pageAgentState().runningTool, null);
	const refused = runAfterAsking("editor_state", {}, hooks);
	await pass(0);
	refusePageAgent();
	assert.match(JSON.stringify(await refused), /The person chose Not now/);
});

test("what runs goes on while the editor opens another video, and ends when the editor is closed", async () => {
	const tab = {} as Record<string, unknown>;
	const world = globalThis as { window?: unknown };
	world.window = tab;
	try {
		const { api } = stand({ run: (_tool, _args, hooks) => new Promise((resolve) => hooks.signal?.addEventListener("abort", () => resolve({ ok: false, error: "stopped" }))) });
		allowPageAgent();
		const close = await installPageTools();
		void api.run([["editor_add_captions"], ["editor_add_text", { text: "Never" }]]);
		await pass(0);
		// editor_begin and editor_open take the editor off the page and put it back.
		close();
		await pass(BACK_MS - 1);
		assert.ok(PAGE_TOOLS_NAME in tab, "the tools stay meanwhile");
		const closeNew = await installPageTools();
		await pass(BACK_MS * 2);
		assert.deepEqual([pageAgentState().here, pageAgentState().runningTool], [true, "editor_add_captions"]);
		closeNew();
		await pass(BACK_MS);
		assert.deepEqual([pageAgentState().here, PAGE_TOOLS_NAME in tab], [false, false]);
		assert.deepEqual((await api.result()).steps, [{ tool: "editor_add_captions", ok: false, error: "The editor was closed. What editor_add_captions had begun may still arrive in the video." }]);
	} finally {
		delete world.window;
	}
});

test("after a new video is begun the answer shows that one, and calls nothing of the old one gone", async () => {
	const { api } = stand({ tools: [...TOOLS, { name: "editor_begin", description: "Start a new video.", inputSchema: { type: "object", properties: { name: { type: "string" } } }, core: true }] });
	allowPageAgent();
	const answer = await api.run([["editor_begin", { name: "p-2" }], ["editor_add_text", { text: "Hello" }]]);
	assert.deepEqual([answer.done, answer.gone], [2, undefined]);
	assert.match(String((answer.now as string[])[0]), /^text-1: text "Hello", 0 to 5 s/);
});

test("a script that does not wait for its answer is told to", () => {
	const { api } = stand();
	assert.equal(JSON.stringify(api.help()), '{"note":"Put await in front of this call: its answer comes a moment later."}');
});

test("result() waits a moment even when the script's time is used up", async () => {
	const { api } = stand({ run: () => new Promise(() => {}) });
	allowPageAgent();
	void api.run("editor_add_captions");
	await pass(ANSWER_MS);
	const answers: Record<string, unknown>[] = [];
	void api.result().then((a) => answers.push(a));
	await pass(900);
	assert.equal(answers.length, 0);
	await pass(100);
	assert.equal(answers[0]?.running, true);
});

test("steps may be written in the ways an AI writes them", () => {
	const one = [{ tool: "editor_add_text", args: { text: "Hi" } }];
	assert.deepEqual(stepsOf("editor_add_text", { text: "Hi" }), one);
	assert.deepEqual(stepsOf(["editor_add_text", { text: "Hi" }]), one);
	assert.deepEqual(stepsOf([["editor_add_text", { text: "Hi" }]]), one);
	assert.deepEqual(stepsOf({ tool: "editor_add_text", args: { text: "Hi" } }), one);
	assert.deepEqual(stepsOf([{ name: "editor_add_text", arguments: { text: "Hi" } }]), one);
	assert.deepEqual(stepsOf({ name: "editor_add_text", input: { text: "Hi" } }), one);
	// A field called name is the tool's own where the tool is named beside it.
	assert.deepEqual(stepsOf({ tool: "editor_history", op: "snapshot", name: "before" }), [{ tool: "editor_history", args: { op: "snapshot", name: "before" } }]);
	assert.deepEqual(stepsOf("editor_state"), [{ tool: "editor_state", args: {} }]);
	for (const bad of [undefined, [], {}, 3, [["editor_add_text", "Hi"]]]) assert.match(String(stepsOf(bad)), /Name a tool and its fields/);
	assert.match(String(stepsOf("editor_add_text", "Hi")), /go in an object/);
});

test("an AI that can only type has the same functions in a box", async () => {
	const { api, ran } = stand();
	allowPageAgent();
	const say = async (text: string) => {
		const answer = typedPageTools(text, api);
		await pass(0);
		return JSON.parse(await answer) as Record<string, unknown>;
	};
	assert.ok((await say("")).functions, "nothing typed is a call for help");
	assert.ok((await say("help")).functions);
	assert.equal((await say("fields editor_set_text")).tool, "editor_set_text");
	assert.equal((await say("look 2.5")).showing, "2.5 s");
	assert.ok((await say("tools")).editor, "all of them, by the first word of their names");
	assert.equal((await say('editor_set_text {"clipId": "text-1", "color": "#ff0000"}')).ok, true);
	assert.equal((await say('[["editor_add_text", {"text": "Hi"}]]')).ok, true);
	assert.match(String((await say("make it red")).error), /not written as steps/);
	assert.deepEqual(ran.map((r) => r.tool), ["editor_set_text", "editor_add_text"]);
});

test("the panel steps aside when an AI begins to work, once, and stays open for its own box", async () => {
	const { api } = stand();
	allowPageAgent();
	showPageAgentPanel(true);
	assert.match(await typedPageTools('editor_add_text {"text": "Hello"}', api), /"ok": true/);
	assert.equal(pageAgentState().open, true, "the answer is in it");

	_resetPageToolsForTests();
	allowPageAgent();
	showPageAgentPanel(true);
	await stand().api.video();
	assert.equal(pageAgentState().open, true, "reading changes nothing behind it");
	await stand().api.run("editor_add_text", { text: "Hello" });
	assert.equal(pageAgentState().open, false);
	// The person opens it again, to end this.
	showPageAgentPanel(true);
	await stand().api.run("editor_add_text", { text: "Hello" });
	assert.equal(pageAgentState().open, true);
});

test("every tool of the page is told in lines that come through whole", () => {
	const { tools } = buildDirectorBrowserTools();
	assert.ok(tools.length > 60);
	for (const tool of tools) {
		const line = toolLine(tool);
		assert.ok(line.length < 260, `${tool.name}: ${line.length}`);
		assert.ok(line.length > tool.name.length + 12, `${tool.name} says what it does: ${line}`);
		comesThrough(line, tool.name);
		const told = toolFields(tool);
		comesThrough(told, tool.name);
		// The guides of the MCP server are not reachable from a page, and a tab is one editor.
		assert.doesNotMatch(JSON.stringify(told), /action-editor:\/\/|sessionId \(/, tool.name);
		const names = Object.keys(tool.inputSchema.properties ?? {}).filter((name) => name !== "sessionId");
		assert.deepEqual(told.fields.map((f) => f.split(" ")[0]).sort(), names.sort(), tool.name);
	}
	assert.match(toolFields(tools.find((t) => t.name === "editor_set_text")!).fields.join("\n"), /^clipId \(needed\) text: The text clip to restyle\.\n/);
	assert.doesNotMatch(tools.map(toolLine).join("\n"), /DO NOT CALL unless/, "the editor is open here");
});

test("a tool is found by what it is called, says of itself or takes", () => {
	const { tools } = buildDirectorBrowserTools();
	const first = (words: string) => toolsNamed(tools, words)[0]?.name;
	assert.deepEqual(["undo", "crop square", "volume", "delete clip", "speed", "the music", "animate text"].map(first), ["editor_history", "editor_set_crop", "editor_set_audio", "editor_edit_clip", "editor_set_speed", "editor_add_sound", "editor_animate_text"]);
	assert.match(first("captions"), /captions/);
	// "red" is not "reduce" or "rendered", and a word of no tool finds none.
	assert.ok(toolsNamed(tools, "red").length < 5);
	assert.deepEqual(toolsNamed(tools, "zxqv"), []);
	assert.equal(toolsNamed(tools, " ").length, tools.length);
});

test("a result is told in short fields, whatever a tool answers with", () => {
	const deep = { a: { b: { c: { d: { e: "deep" } } } }, list: Array.from({ length: 200 }, (_, i) => ({ id: `clip-${i}`, style: { color: "#ffffff", font: { name: "Inter" } } })), long: "word ".repeat(900), picture: "data:image/png;base64,AAAA", file: "blob:x", sessionId: "s", gone: undefined };
	for (const levels of [2, 3]) comesThrough({ ok: true, result: forPage(deep, levels) });
	const told = forPage(deep, 2) as Record<string, unknown>;
	assert.deepEqual(told.a, { b: "c (d (e deep))" });
	assert.equal((told.list as unknown[]).length, 91);
	assert.equal((told.list as unknown[])[90], "and 110 more");
	assert.equal((told.list as unknown[])[0], "id clip-0, style (color #ffffff, font (name Inter))");
	assert.match(String(told.picture), /look\(seconds\) and a screenshot/);
	assert.equal(told.file, "(a file in this tab)");
	assert.ok(!("sessionId" in told) && !("gone" in told));
	assert.equal((told.long as string[]).join(" ").trim(), "word ".repeat(900).trim());
	assert.equal(plain("color=#fff; size=3 & more"), "color=#fff, size=3 and more");
	assert.equal(plain("one; two"), "one; two");
});

test("a long row of captions is one line, and what changed is told by its line", () => {
	const caption = (i: number) => ({ id: `cap-${i}`, kind: "caption", start: i, duration: 1, text: `line ${i}` });
	const { clips } = videoLines({
		name: "",
		tracks: [
			{ id: "t1", type: "captions", clips: Array.from({ length: 40 }, (_, i) => caption(i)) },
			{ id: "t2", type: "video", hidden: true, clips: [{ id: "c1", kind: "media", start: 0, duration: 12.3456, mergeKey: "HERO" }] },
			{ id: "t3", type: "audio", clips: [] },
		],
	}, { files: new Map([["c1", "beach.mp4"]]), looks: new Map([["c1", { x: 0.2, scale: 0.4, volume: 0.5 }]]) });
	assert.deepEqual(clips, [
		'cap-0: caption "line 0", 0 to 1 s, track 1 (captions) t1',
		'cap-1: caption "line 1", 1 to 2 s, track 1 (captions) t1',
		"and 38 more captions on track 1 (captions) t1",
		"c1: media beach.mp4, 0 to 12.35 s, x 0.2, scale 0.4, volume 0.5, track 2 (video, hidden) t2, filled by HERO",
		"nothing on track 3 (audio) t3",
	]);
});

test("a table row that is shown in the template's place is told with the video", () => {
	const about = (shownRow?: { index?: number; label?: string }) => videoLines({ name: "Sale", width: 1080, height: 1920, duration: 12, shownRow }).about;
	assert.equal(about(), "Sale, 1080 x 1920, 12 s long. Track 1 is in front.");
	assert.equal(about({ index: 2, label: "Anna" }), 'Sale, 1080 x 1920, 12 s long. It is shown with row 2 of its table, "Anna" (editor_preview_merge_row). Track 1 is in front.');
	assert.equal(about({}), "Sale, 1080 x 1920, 12 s long. It is shown with a row of its table (editor_preview_merge_row). Track 1 is in front.");
});

test("what changed is told of every clip, however many there are", () => {
	const row = (clips: Array<Record<string, unknown>>, front = 0) => everyLine({ tracks: [...Array.from({ length: front }, (_, i) => ({ id: `new-${i}`, type: "text", clips: [] })), { id: "t1", type: "video", clips }] } as never);
	const clip = (i: number, kind = "media") => ({ id: `c-${i}`, kind, start: i, duration: 1, ...(kind === "caption" ? { text: `line ${i}` } : {}) });
	const many = (from: number, to: number, kind?: string) => Array.from({ length: to - from }, (_, i) => clip(from + i, kind));
	assert.deepEqual(videoChanges(row(many(0, 2)), row([clip(0), clip(2)])), { now: ["c-2: media, 2 to 3 s, track 1 (video) t1"], gone: ["c-1"] });
	// The first of 95 deleted: the ones after the 90th were there before.
	assert.deepEqual(videoChanges(row(many(0, 95)), row(many(1, 95))), { now: [], gone: ["c-0"] });
	// A new track in front gives the others another number, and changes nothing on them.
	assert.deepEqual(videoChanges(row(many(0, 95)), row(many(0, 95), 1)), { now: ["nothing on track 1 (text) new-0"], gone: [] });
	// One caption more, and then a whole row of them.
	assert.deepEqual(videoChanges(row(many(0, 40, "caption")), row(many(0, 41, "caption"))), { now: ['c-40: caption "line 40", 40 to 41 s, track 1 (video) t1'], gone: [] });
	assert.deepEqual(videoChanges(row([]), row(many(0, 40, "caption"))).now.slice(1), ['c-1: caption "line 1", 1 to 2 s, track 1 (video) t1', "and 38 more captions on track 1 (video) t1"]);
	const all = videoChanges(row(many(0, 200)), row([]));
	assert.deepEqual([all.gone.length, all.gone[90]], [91, "and 110 more"]);
});

test("tools are listed by area, each list short enough to come through", () => {
	const areas = toolsByArea([...Array.from({ length: 95 }, (_, i) => ({ name: `editor_${i}`, description: "Does it." })), { name: "media_search", description: "Finds media." }]);
	assert.deepEqual(Object.entries(areas).map(([area, list]) => [area, list.length]), [["editor", 90], ["editor 2", 5], ["media", 1]]);
});

test("the page's side makes no request, and a script cannot press Allow", () => {
	for (const file of ["lib/agent-bridge/page-tools.ts", "lib/agent-bridge/page-tools-text.ts", "packages/actioneditor-editor/editor/PageAgent.tsx"]) {
		assert.doesNotMatch(src(file), /\bfetch\(|["'`]\/api\//, file);
	}
	const panel = src("packages/actioneditor-editor/editor/PageAgent.tsx");
	assert.match(panel, /if \(e\.nativeEvent\.isTrusted\) allowPageAgent\(\);/);
	assert.equal(panel.match(/\ballowPageAgent\(\)/g)?.length, 1, "and by that way only");
	// One per editor: a guest's from the connect panel, an account's from the toolbar, behind the same switch.
	assert.match(src("components/guest-editor/agent-connect.tsx"), /<AgentPairingAsk \/>\n\t\t\t<PageAgentAsk \/>/);
	assert.match(src("packages/actioneditor-editor/editor/Toolbar.tsx"), /\{agentBridgeEnabled\(\) && getEditorHost\(\)\.director\.accountTools \? <PageAgent \/> : null\}/);
	// The Director's menu names it only where its panel is on the page: Settings covers it, and has the section itself.
	assert.match(src("packages/actioneditor-editor/components/browser-ai/BrowserAiModelPicker.tsx"), /menu && pageAgentState\(\)\.here, .*\{browserAgent \? <option value=\{BROWSER_AGENT\}>/s);
});

// The functions are typed as they are called.
const _typed: (api: PageTools) => Promise<unknown> = (api) => api.run([["editor_add_text", { text: "Hi" }]]);
void _typed;
