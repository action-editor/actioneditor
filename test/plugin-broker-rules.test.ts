/**
 * The plugin broker's decisions that need no page
 * (packages/actioneditor-editor/services/plugins/rules.ts) and the status the
 * Plugins tab reads (status.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PluginCallFailure } from "../packages/actioneditor-editor/services/plugins/line";
import {
	logParams,
	PLUGIN_COMMANDS_MAX,
	PLUGIN_HEALTH,
	type PluginCommand,
	pingMissed,
	planFrames,
	registerCommand,
	restartAfterHang,
	storageParams,
	toastParams,
	unregisterCommand,
} from "../packages/actioneditor-editor/services/plugins/rules";
import {
	appendPluginLog,
	clearPluginStatuses,
	dropPluginStatus,
	getPluginStatus,
	PLUGIN_LOG_LINE_MAX,
	PLUGIN_LOG_MAX_LINES,
	restartPlugin,
	runPluginCommand,
	setPluginActions,
	subscribePluginStatus,
	updatePluginStatus,
} from "../packages/actioneditor-editor/services/plugins/status";

const A = "com.example.a";
const B = "com.example.b";
const base = (id: string, token: string) => `ae-plugin://${id}/${token}/`;

test("commands: register adds, replaces by id, trims the label and stops at the limit", () => {
	let list: PluginCommand[] = [];
	list = registerCommand(list, { id: "count", label: "  Count the clips  " });
	assert.deepEqual(list, [{ id: "count", label: "Count the clips" }]);
	list = registerCommand(list, { id: "count", label: "Count" });
	assert.deepEqual(list, [{ id: "count", label: "Count" }]);
	assert.equal(registerCommand(list, { id: "x", label: "y".repeat(200) })[1].label.length, 80);
	for (const params of [null, {}, { id: "", label: "a" }, { id: "has space", label: "a" }, { id: "ok", label: "  " }, { id: 5, label: "a" }, { id: "a".repeat(65), label: "a" }]) {
		assert.throws(() => registerCommand(list, params), PluginCallFailure);
	}
	let full: PluginCommand[] = [];
	for (let i = 0; i < PLUGIN_COMMANDS_MAX; i++) full = registerCommand(full, { id: `c${i}`, label: "c" });
	assert.throws(() => registerCommand(full, { id: "one-more", label: "c" }), /32 commands/);
	// Replacing one of a full list is still allowed.
	assert.equal(registerCommand(full, { id: "c0", label: "new" })[0].label, "new");
});

test("commands: unregister removes, and answers the same list when there was nothing to remove", () => {
	const list = [{ id: "a", label: "A" }];
	assert.deepEqual(unregisterCommand(list, { id: "a" }), []);
	assert.equal(unregisterCommand(list, { id: "b" }), list);
	assert.equal(unregisterCommand(list, null), list);
});

test("a toast needs text, is cut to length and has a known kind", () => {
	assert.deepEqual(toastParams({ text: " hi " }), { text: "hi", kind: "info" });
	assert.equal(toastParams({ text: "hi", kind: "error" }).kind, "error");
	assert.equal(toastParams({ text: "hi", kind: "shout" }).kind, "info");
	assert.equal(toastParams({ text: "x".repeat(1000) }).text.length, 301);
	for (const params of [null, {}, { text: "" }, { text: 5 }]) assert.throws(() => toastParams(params), PluginCallFailure);
});

test("log and storage parameters", () => {
	assert.deepEqual(logParams({ level: "error", text: "x" }), { level: "error", text: "x" });
	assert.deepEqual(logParams({ level: "loud", text: 5 }), { level: "info", text: "" });
	assert.deepEqual(logParams(null), { level: "info", text: "" });
	assert.deepEqual(storageParams({ key: "runs", value: 3 }), { key: "runs", value: 3 });
	for (const params of [null, {}, { key: "" }, { key: 5 }]) assert.throws(() => storageParams(params), PluginCallFailure);
});

test("frames: a plugin that is on and has no frame gets one", () => {
	const plan = planFrames({ wanted: [{ id: A, base: base(A, "t1"), main: "index.html" }], mounted: new Map(), held: new Map() });
	assert.deepEqual(plan, { unmount: [], mount: [{ id: A, base: base(A, "t1"), main: "index.html" }], failed: [], release: [] });
});

test("frames: nothing changes when the frames already match", () => {
	const plan = planFrames({ wanted: [{ id: A, base: base(A, "t1"), main: "index.html" }], mounted: new Map([[A, base(A, "t1")]]), held: new Map() });
	assert.deepEqual(plan, { unmount: [], mount: [], failed: [], release: [] });
});

test("frames: switched off or removed, the frame goes", () => {
	const plan = planFrames({ wanted: [], mounted: new Map([[A, base(A, "t1")]]), held: new Map([[B, base(B, "t1")]]) });
	assert.deepEqual(plan.unmount, [A]);
	assert.deepEqual(plan.mount, []);
	// And a plugin held back after hanging is no longer held once it is off.
	assert.deepEqual(plan.release, [B]);
});

test("frames: after a reload the address is new, so the frame is made again", () => {
	const want = { id: A, base: base(A, "t2"), main: "index.html" };
	const plan = planFrames({ wanted: [want], mounted: new Map([[A, base(A, "t1")]]), held: new Map() });
	assert.deepEqual(plan.unmount, [A]);
	assert.deepEqual(plan.mount, [want]);
});

test("frames: a plugin stopped for good stays stopped until its address changes", () => {
	const same = planFrames({ wanted: [{ id: A, base: base(A, "t1"), main: "index.html" }], mounted: new Map(), held: new Map([[A, base(A, "t1")]]) });
	assert.deepEqual(same, { unmount: [], mount: [], failed: [], release: [] });
	const reloaded = planFrames({ wanted: [{ id: A, base: base(A, "t2"), main: "index.html" }], mounted: new Map(), held: new Map([[A, base(A, "t1")]]) });
	assert.deepEqual(reloaded.release, [A]);
	assert.equal(reloaded.mount.length, 1);
});

test("frames: a plugin the app gives no address for is failed, and loses a frame it had", () => {
	const plan = planFrames({ wanted: [{ id: A, base: null, main: "", error: "That plugin is switched off." }], mounted: new Map([[A, base(A, "t1")]]), held: new Map() });
	assert.deepEqual(plan.unmount, [A]);
	assert.deepEqual(plan.mount, []);
	assert.deepEqual(plan.failed, [{ id: A, error: "That plugin is switched off." }]);
});

test("a ping that went unanswered counts, unless the computer was asleep", () => {
	assert.equal(pingMissed({ sentAt: 0, now: 4_100, timeoutMs: 4_000 }), true);
	assert.equal(pingMissed({ sentAt: 0, now: 60_000, timeoutMs: 4_000 }), false);
});

test("a hung plugin is started again once; a second hang soon after waits for the user", () => {
	assert.equal(restartAfterHang({ earlier: [], now: 1_000_000 }), true);
	assert.equal(restartAfterHang({ earlier: [1_000_000 - 30_000], now: 1_000_000 }), false);
	assert.equal(restartAfterHang({ earlier: [1_000_000 - PLUGIN_HEALTH.hangWindowMs - 1], now: 1_000_000 }), true);
	assert.ok(PLUGIN_HEALTH.missesToStop >= 2, "one long task must not be called a hang");
});

test("status: with no broker every status is null and both actions do nothing", async () => {
	clearPluginStatuses();
	setPluginActions(null);
	assert.equal(getPluginStatus(A), null);
	await restartPlugin(A);
	await runPluginCommand(A, "count");
	assert.equal(getPluginStatus(A), null);
});

test("status: the same object until it changes, and listeners hear each change once", () => {
	clearPluginStatuses();
	let heard = 0;
	const stop = subscribePluginStatus(() => heard++);
	updatePluginStatus(A, { state: "starting" });
	const first = getPluginStatus(A);
	assert.deepEqual(first, { id: A, state: "starting", lastError: null, refusedCalls: 0, commands: [], log: [] });
	assert.equal(heard, 1);
	// Nothing new: no new object, no call.
	updatePluginStatus(A, { state: "starting", commands: [] });
	assert.equal(getPluginStatus(A), first);
	assert.equal(heard, 1);
	updatePluginStatus(A, { state: "running", commands: [{ id: "count", label: "Count" }] });
	assert.notEqual(getPluginStatus(A), first);
	assert.equal(getPluginStatus(A)?.state, "running");
	assert.equal(heard, 2);
	updatePluginStatus(A, { commands: [{ id: "count", label: "Count" }] });
	assert.equal(heard, 2);
	stop();
	updatePluginStatus(A, { state: "stopped", lastError: "It stopped answering." });
	assert.equal(heard, 2);
	dropPluginStatus(A);
	assert.equal(getPluginStatus(A), null);
});

test("status: the log keeps the newest lines, cuts long ones and counts refusals", () => {
	clearPluginStatuses();
	appendPluginLog(A, "info", "hello", { now: 5 });
	appendPluginLog(A, "warn", "refused project.state", { refused: true, now: 6 });
	assert.deepEqual(getPluginStatus(A)?.log, [
		{ t: 5, level: "info", text: "hello" },
		{ t: 6, level: "warn", text: "refused project.state" },
	]);
	assert.equal(getPluginStatus(A)?.refusedCalls, 1);
	appendPluginLog(A, "info", "x".repeat(PLUGIN_LOG_LINE_MAX + 50));
	assert.equal(getPluginStatus(A)?.log[2].text.length, PLUGIN_LOG_LINE_MAX + 1);
	for (let i = 0; i < PLUGIN_LOG_MAX_LINES + 20; i++) appendPluginLog(A, "info", `line ${i}`);
	const log = getPluginStatus(A)?.log ?? [];
	assert.equal(log.length, PLUGIN_LOG_MAX_LINES);
	assert.equal(log[log.length - 1].text, `line ${PLUGIN_LOG_MAX_LINES + 19}`);
	assert.equal(getPluginStatus(A)?.refusedCalls, 1);
	clearPluginStatuses();
});

test("status: the tab's two actions go to the broker when there is one", async () => {
	const calls: string[] = [];
	setPluginActions({
		restart: async (id) => void calls.push(`restart ${id}`),
		runCommand: async (id, commandId) => void calls.push(`run ${id} ${commandId}`),
	});
	await restartPlugin(A);
	await runPluginCommand(A, "count");
	assert.deepEqual(calls, [`restart ${A}`, `run ${A} count`]);
	setPluginActions(null);
});
