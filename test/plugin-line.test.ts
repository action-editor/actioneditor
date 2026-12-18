/**
 * One plugin's message line, the editor's end
 * (packages/actioneditor-editor/services/plugins/line.ts): every call is
 * checked against the grants and the limits before anything runs.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PLUGIN_CALL_LIMITS, type PluginCallLimits } from "../packages/actioneditor-editor/services/plugins/call-table";
import { PluginCallFailure, type PluginCallHandlers, PluginLine } from "../packages/actioneditor-editor/services/plugins/line";

type Sent = { id?: string | number; result?: unknown; error?: { code: string; message: string }; req?: number; event?: string; params?: unknown };

function open(options: { grants?: string[]; handlers?: PluginCallHandlers; limits?: Partial<PluginCallLimits>; post?: (message: unknown) => void } = {}) {
	const sent: Sent[] = [];
	const refused: Array<string | null> = [];
	const notes: string[] = [];
	const clock = { now: 1_000_000 };
	const state = { grants: options.grants ?? [], ready: 0 };
	const line = new PluginLine({
		grants: () => state.grants,
		handlers: options.handlers ?? {},
		post: options.post ?? ((message) => void sent.push(message as Sent)),
		refused: (text) => void refused.push(text),
		note: (text) => void notes.push(text),
		ready: () => void state.ready++,
		limits: { ...PLUGIN_CALL_LIMITS, ...options.limits },
		now: () => clock.now,
	});
	return { line, sent, refused, notes, clock, state };
}

/** Let the handlers' promises settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a call with no permission needed is answered with its result", async () => {
	const { line, sent, refused } = open({ handlers: { info: () => ({ apiVersion: 1 }) } });
	line.receive({ id: 1, method: "info" });
	await settle();
	assert.deepEqual(sent, [{ id: 1, result: { apiVersion: 1 } }]);
	assert.deepEqual(refused, []);
	assert.equal(line.refusedCount, 0);
});

test("a call the user has not approved is refused, answered and reported, and its handler never runs", async () => {
	let ran = 0;
	const { line, sent, refused } = open({ grants: ["media.read"], handlers: { "project.state": () => ++ran } });
	line.receive({ id: "a", method: "project.state" });
	await settle();
	assert.equal(ran, 0);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].id, "a");
	assert.equal(sent[0].error?.code, "refused");
	assert.match(sent[0].error?.message ?? "", /project\.read/);
	assert.deepEqual(refused, ['refused project.state: the plugin does not have the "project.read" permission']);
	assert.equal(line.refusedCount, 1);
});

test("the grants are read at each call: a permission taken back stops working at once", async () => {
	const { line, sent, state } = open({ grants: ["project.read"], handlers: { "project.state": () => "state" } });
	line.receive({ id: 1, method: "project.state" });
	await settle();
	state.grants = [];
	line.receive({ id: 2, method: "project.state" });
	await settle();
	assert.deepEqual(sent[0], { id: 1, result: "state" });
	assert.equal(sent[1].error?.code, "refused");
});

test("a call needing a network permission wants at least one, and is refused before it is called unavailable", async () => {
	const none = open();
	none.line.receive({ id: 1, method: "fetch", params: { url: "https://hooks.example.com/" } });
	await settle();
	assert.equal(none.sent[0].error?.code, "refused");
	assert.match(none.sent[0].error?.message ?? "", /network permission/);
	const some = open({ grants: ["network:hooks.example.com"] });
	some.line.receive({ id: 1, method: "fetch", params: { url: "https://hooks.example.com/" } });
	await settle();
	assert.equal(some.sent[0].error?.code, "unavailable");
});

test("a call this editor has no handler for answers 'not yet available' even with its grant, and is noted, not counted as refused", async () => {
	// Every row of the table is built now (PLUGIN_STAGE_BUILT is the last stage), so the case left is a row with no handler: an editor put together without that half.
	const { line, sent, refused, notes } = open({ grants: ["llm.local"], handlers: {} });
	line.receive({ id: 1, method: "llm.chat", params: { messages: [] } });
	await settle();
	assert.equal(sent[0].error?.code, "unavailable");
	assert.match(sent[0].error?.message ?? "", /not yet available/);
	assert.deepEqual(refused, []);
	assert.deepEqual(notes, ["llm.chat is not available yet"]);
});

test("a name that is not in the table is refused, including names every object has", async () => {
	const { line, sent, refused } = open();
	for (const [i, method] of ["nope", "constructor", "__proto__", "toString", "x".repeat(500)].entries()) line.receive({ id: i, method });
	await settle();
	assert.equal(sent.length, 5);
	for (const message of sent) assert.equal(message.error?.code, "unknown");
	assert.equal(refused.length, 5);
	assert.ok((refused[4] ?? "").length < 120, "a long name is cut in the log");
});

test("what is not a call is counted and never answered", async () => {
	const { line, sent, refused } = open({ handlers: { info: () => 1 } });
	for (const data of [null, 5, "info", [], {}, { method: "info" }, { id: {}, method: "info" }, { id: "x".repeat(65), method: "info" }, { id: Number.NaN, method: "info" }, { id: 1, method: 7 }]) {
		line.receive(data);
	}
	await settle();
	assert.deepEqual(sent, []);
	assert.equal(line.refusedCount, 10);
	assert.equal(refused.length, 10);
});

test("the size limit: a call that is too large is refused before its handler", async () => {
	let ran = 0;
	const { line, sent, refused } = open({ handlers: { "storage.set": () => ++ran }, limits: { maxCallBytes: 1000 } });
	line.receive({ id: 1, method: "storage.set", params: { key: "k", value: "x".repeat(2000) } });
	line.receive({ id: 2, method: "storage.set", params: { key: "k", value: new Uint8Array(2000) } });
	const loop: Record<string, unknown> = {};
	loop.self = loop;
	line.receive({ id: 3, method: "storage.set", params: loop });
	line.receive({ id: 4, method: "storage.set", params: { key: "k", value: "small" } });
	await settle();
	assert.equal(ran, 1);
	assert.deepEqual(
		sent.map((m) => m.error?.code ?? "ok"),
		["too_large", "too_large", "too_large", "ok"],
	);
	assert.equal(refused.length, 3);
});

test("the rate limit: a burst is allowed, the rest is refused until time gives calls back", async () => {
	let ran = 0;
	const { line, sent, refused, clock } = open({ handlers: { info: () => ++ran }, limits: { burst: 5, perSecond: 2 } });
	for (let i = 0; i < 12; i++) line.receive({ id: i, method: "info" });
	await settle();
	assert.equal(ran, 5);
	assert.equal(sent.filter((m) => m.error?.code === "rate").length, 7);
	assert.equal(line.refusedCount, 7);
	// A flood is written down once a second, not once a call.
	assert.equal(refused.filter((text) => text !== null).length, 1);
	assert.equal(refused.length, 7);
	clock.now += 1000;
	for (let i = 20; i < 24; i++) line.receive({ id: i, method: "info" });
	await settle();
	assert.equal(ran, 7, "two calls a second came back");
	assert.equal(refused.filter((text) => text !== null).length, 2);
});

test("a flood of calls the plugin may not make costs no handler and no unbounded log", async () => {
	const { line, refused } = open({ limits: { burst: 3, perSecond: 1 } });
	for (let i = 0; i < 1000; i++) line.receive({ id: i, method: "project.state" });
	await settle();
	assert.equal(line.refusedCount, 1000);
	// Three "no permission" lines (the burst), then one line for the rest.
	assert.equal(refused.filter((text) => text !== null).length, 4);
});

test("only so many calls are answered at once", async () => {
	const waiting: Array<() => void> = [];
	const { line, sent } = open({ handlers: { info: () => new Promise<void>((resolve) => waiting.push(resolve)) }, limits: { maxInFlight: 2 } });
	for (let i = 0; i < 3; i++) line.receive({ id: i, method: "info" });
	await settle();
	assert.deepEqual(sent, [{ id: 2, error: { code: "rate", message: "Too many calls at once. Wait and try again." } }]);
	for (const resolve of waiting) resolve();
	await settle();
	line.receive({ id: 3, method: "info" });
	await settle();
	assert.equal(waiting.length, 3);
});

test("the time limit: a handler that never answers is given up on", async () => {
	const { line, sent, notes } = open({ handlers: { info: () => new Promise(() => undefined) }, limits: { callMs: 20 } });
	line.receive({ id: 1, method: "info" });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.equal(sent[0].error?.code, "timeout");
	assert.deepEqual(notes, ["info took too long and was given up on"]);
});

test("a handler that throws is answered with its words; a failure can choose its code", async () => {
	const { line, sent } = open({
		handlers: {
			info: () => {
				throw new Error("it broke");
			},
			log: async () => {
				throw new PluginCallFailure("too_large", "too much");
			},
		},
	});
	line.receive({ id: 1, method: "info" });
	line.receive({ id: 2, method: "log" });
	await settle();
	assert.deepEqual(sent, [
		{ id: 1, error: { code: "failed", message: "it broke" } },
		{ id: 2, error: { code: "too_large", message: "too much" } },
	]);
});

test("an answer that cannot be sent becomes an error the plugin does get", async () => {
	const sent: Sent[] = [];
	const { line } = open({
		handlers: { info: () => ({ fn: () => 1 }) },
		post: (message) => {
			structuredClone(message);
			sent.push(message as Sent);
		},
	});
	line.receive({ id: 1, method: "info" });
	await settle();
	assert.equal(sent.length, 1);
	assert.equal(sent[0].error?.code, "failed");
});

test("ready is heard, and only as a message of its own", () => {
	const { line, state } = open();
	line.receive({ ready: 1 });
	assert.equal(state.ready, 1);
	line.receive({ ready: 1, id: 1, method: "info" });
	assert.equal(state.ready, 1);
});

test("the editor can ask the plugin and wait: an answer, an error, no answer", async () => {
	const { line, sent } = open();
	const ping = line.request("ping", null, 1000);
	assert.deepEqual(sent[0], { req: 1, event: "ping", params: null });
	line.receive({ res: 1, result: "pong" });
	assert.equal(await ping, "pong");

	const command = line.request("command", { id: "count" }, 1000);
	line.receive({ res: 2, error: { message: "no clips" } });
	await assert.rejects(command, /no clips/);

	await assert.rejects(line.request("ping", null, 15), /did not answer/);
	// An answer to nothing asked, or one that comes too late, is dropped.
	line.receive({ res: 3, result: null });
	line.receive({ res: 99, result: null });
	assert.equal(line.refusedCount, 0);
});

test("news is sent with no answer wanted", () => {
	const { line, sent } = open();
	line.emit("project.change");
	assert.deepEqual(sent, [{ event: "project.change", params: undefined }]);
});

test("a closed line sends nothing more and tells whoever is waiting", async () => {
	let finish: (value: unknown) => void = () => undefined;
	const { line, sent } = open({ handlers: { info: () => new Promise((resolve) => (finish = resolve)) } });
	line.receive({ id: 1, method: "info" });
	const ping = line.request("ping", null, 1000);
	await settle();
	line.close();
	await assert.rejects(ping, /not running/);
	finish("late");
	await settle();
	line.receive({ id: 2, method: "info" });
	line.emit("project.change");
	await assert.rejects(line.request("ping", null, 1000), /not running/);
	assert.deepEqual(sent, [{ req: 1, event: "ping", params: null }]);
});
