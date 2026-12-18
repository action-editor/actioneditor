/**
 * Plugins in a livestream player (packages/actioneditor-editor/services/plugins/player.ts):
 * which kinds a template's clips name, and the wait for the plugins that draw
 * them. The parts that need a browser (the broker, the page's own plugin
 * store) are not run here.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { getClipKind, type PluginClipKind, registerClipKind, unregisterClipKind } from "@actioneditor/core";
import { countdownClipKind } from "../packages/actioneditor-editor/plugins/builtin/countdown";
import { pluginClipKindsIn, unregisteredClipKinds, waitForClipKinds } from "../packages/actioneditor-editor/services/plugins/player-kinds";

function kindNamed(id: string): PluginClipKind<Record<string, unknown>> {
	return {
		kind: id as never,
		version: 1,
		label: "Probe",
		hostTrack: "graphics",
		fields: [],
		defaults: () => ({}),
		render: async () => null,
	} as unknown as PluginClipKind<Record<string, unknown>>;
}

test("the kinds a template's plugin clips name are listed once each", () => {
	assert.deepEqual(pluginClipKindsIn(undefined), []);
	assert.deepEqual(pluginClipKindsIn("plugin-a/b"), []);
	assert.deepEqual(
		pluginClipKindsIn([{ kind: "plugin-com-example-meter/progress" }, { kind: "builtin/countdown" }, { kind: "plugin-com-example-meter/progress" }, null, 3, {}, { kind: "" }, { kind: 7 }]),
		["plugin-com-example-meter/progress", "builtin/countdown"],
	);
});

test("a kind built into the editor counts as there, with nothing to wait for", async () => {
	if (!getClipKind(countdownClipKind.kind)) registerClipKind(countdownClipKind);
	assert.deepEqual(unregisteredClipKinds([countdownClipKind.kind]), []);
	const started = Date.now();
	assert.equal(await waitForClipKinds([countdownClipKind.kind], 5_000), true);
	assert.ok(Date.now() - started < 1_000, "no wait");
	assert.equal(await waitForClipKinds([], 5_000), true, "a template with no plugin clips waits for nothing");
});

test("the wait ends as soon as the last missing kind registers", async () => {
	const first = kindNamed("plugin-test-player/first");
	const second = kindNamed("plugin-test-player/second");
	const kinds = [first.kind, second.kind, countdownClipKind.kind];
	assert.deepEqual(unregisteredClipKinds(kinds), [first.kind, second.kind]);
	const started = Date.now();
	const waiting = waitForClipKinds(kinds, 10_000);
	let settled = false;
	void waiting.then(() => {
		settled = true;
	});
	registerClipKind(first);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(settled, false, "one of two is not enough");
	registerClipKind(second);
	assert.equal(await waiting, true);
	assert.ok(Date.now() - started < 5_000, "not the whole timeout");
	unregisterClipKind(first.kind);
	unregisterClipKind(second.kind);
});

test("the wait gives up after its time and says a kind is missing", async () => {
	const started = Date.now();
	assert.equal(await waitForClipKinds(["plugin-test-player/never"], 30), false);
	assert.ok(Date.now() - started >= 25);
	// It no longer listens: a kind that comes later changes nothing, and throws nothing.
	const late = kindNamed("plugin-test-player/never");
	registerClipKind(late);
	unregisterClipKind(late.kind);
});

test("a player with no plugins to run does not wait for a kind that cannot come", async () => {
	// Node has neither the desktop app's bridge nor a page that keeps plugins.
	const { readyPlayerClipKinds } = await import("../packages/actioneditor-editor/services/plugins/player");
	const started = Date.now();
	assert.equal(await readyPlayerClipKinds(["builtin/countdown", "builtin/lottie"]), true, "the built-in kinds are registered by the call itself");
	assert.equal(await readyPlayerClipKinds(["plugin-test-player/absent"]), false);
	assert.ok(Date.now() - started < 2_000, "no wait");
});
