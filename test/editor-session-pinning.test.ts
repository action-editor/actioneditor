/**
 * An MCP editor session lives in one tab's memory. These tests pin down the
 * rules that keep it there: which tools continue a session, how the owning
 * device is resolved, and every place a second tab (or the cloud worker) could
 * otherwise claim the work and apply it to the wrong project.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	DEVICE_PRESENCE_WINDOW_MS,
	EDITOR_SESSION_LOST_MESSAGE,
	EDITOR_SESSION_WINDOW_MS,
	editorSessionLostMessage,
	followsEditorSession,
	getDevicePresence,
	isDeviceOnline,
	isEditorSessionOnWorker,
	isEditorSessionTool,
	isPinnedToDevice,
	isWorkerDevice,
	resolveEditorSessionDevice,
	WORKER_USER_AGENT,
} from "../lib/mcp/editor-session";
import { failedJobsToRunAgain } from "../lib/mcp/job-staleness";
import { fakeTables } from "./helpers/fake-tables";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/**
 * Minimal PostgREST double: every builder method records its call and returns
 * `this`, so a query is awaited (or `.maybeSingle()`d) at the end of the chain.
 */
function fakeSupabase(result: unknown) {
	const calls: Array<[string, unknown[]]> = [];
	const builder: Record<string, unknown> = {};
	const record =
		(name: string) =>
		(...args: unknown[]) => {
			calls.push([name, args]);
			return builder;
		};
	for (const name of [
		"from",
		"select",
		"eq",
		"is",
		"not",
		"like",
		"gte",
		"order",
		"limit",
	]) {
		builder[name] = record(name);
	}
	builder.maybeSingle = () => Promise.resolve(result);
	// Awaiting the chain itself (the count query) resolves to the same result.
	// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
	builder.then = (onFulfilled: (v: unknown) => unknown) =>
		Promise.resolve(result).then(onFulfilled);
	const arg = (name: string, index: number) =>
		calls.find((c) => c[0] === name)?.[1][index];
	return { client: builder as never, calls, arg };
}

test("editor_begin starts a session; everything after it continues one", () => {
	assert.equal(isEditorSessionTool("editor_begin"), false);
	assert.equal(isEditorSessionTool("editor_open"), false);
	for (const tool of [
		"editor_state",
		"editor_add_text",
		"editor_set_props",
		"editor_render_preview",
		"editor_save_template",
		"editor_history",
	]) {
		assert.equal(
			isEditorSessionTool(tool),
			true,
			`${tool} continues a session`,
		);
	}
	// Worker-only Comfy jobs, and stills bound for My Files, do not mutate the in-tab store.
	for (const tool of [
		"editor_generate_image",
		"editor_generate_mesh",
		"editor_generate_product_mesh",
		"editor_compose_image",
		"editor_animate_scene",
		"editor_upscale_video",
		"editor_interview",
	]) {
		assert.equal(
			isEditorSessionTool(tool),
			false,
			`${tool} is not an editor session`,
		);
	}
	// Tools of other groups that change or read the open project follow it too: built in whichever
	// page took the call, a tour answered ok and the open edit got nothing (2026-12-26).
	for (const tool of ["set_build_tour", "avatar_assemble_in_editor", "template_component_insert", "template_component_save"]) {
		assert.equal(isEditorSessionTool(tool), true, `${tool} works on the open edit`);
	}
	// Tools with their own durable state must not be pinned to a tab.
	for (const tool of [
		"template_render_video",
		"generate_run",
		"source_transcribe",
	]) {
		assert.equal(
			isEditorSessionTool(tool),
			false,
			`${tool} is not an editor session`,
		);
	}
});

/** Page tools that leave the open project alone: they load a saved template, or work on files, sources and rows. */
const NOT_ON_THE_OPEN_PROJECT = new Set([
	"ai_create_cloned_voice",
	"ai_load_model",
	"ai_preview_voice",
	"clip_generate_ideas",
	"generate_run",
	"generate_social_meta",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"product_lab_attach_local_document",
	"product_lab_list_local_documents",
	"provider_browse",
	"queue_render_frames",
	"source_rechunk",
	"source_transcribe",
	"template_author",
	"template_render_audio",
	"template_render_gif",
	"template_render_image",
	"template_render_video",
]);

test("every page tool either follows the open edit or is listed as leaving it alone", async () => {
	const { ALL_TOOLS } = await import("../lib/mcp/registry");
	const pageTools = ALL_TOOLS.filter((tool) => tool.runtime === "browser");
	assert.ok(pageTools.length > 60);
	for (const tool of pageTools) {
		if (tool.name.startsWith("editor_")) continue;
		// A new one: does it read or change the open project? Then lib/mcp/editor-session.ts
		// OPEN_PROJECT_TOOLS, else the list above.
		assert.notEqual(isEditorSessionTool(tool.name), NOT_ON_THE_OPEN_PROJECT.has(tool.name), `${tool.name} is in one of the two lists`);
	}
	// Whatever follows an edit lets the caller say which one (two templates open is a 409 without it).
	for (const tool of pageTools) {
		if (!isEditorSessionTool(tool.name)) continue;
		const properties = (tool.inputSchema as { properties?: Record<string, { type?: unknown }> }).properties ?? {};
		assert.equal(properties.sessionId?.type, "string", `${tool.name} takes sessionId`);
	}
});

test("the owning device is the one that claimed the session's newest call", async () => {
	const { client, arg } = fakeSupabase({ data: { claimed_by: "device-a" } });
	assert.equal(await resolveEditorSessionDevice(client, "user-1"), "device-a");

	// Only claimed editor jobs count, newest first, inside the session window.
	assert.equal(arg("like", 0), "tool");
	assert.equal(arg("like", 1), "editor%");
	assert.equal(arg("not", 0), "claimed_by");
	const since = Date.parse(String(arg("gte", 1)));
	const expected = Date.now() - EDITOR_SESSION_WINDOW_MS;
	assert.ok(
		Math.abs(since - expected) < 5_000,
		"the lookback matches the session window",
	);
	assert.deepEqual(arg("order", 1), { ascending: false });
});

test("no recent editor job means no pin — any available tab may take the call", async () => {
	const empty = fakeSupabase({ data: null });
	assert.equal(await resolveEditorSessionDevice(empty.client, "user-1"), null);

	// A failed bookkeeping query must not block authoring either.
	const broken = {
		from() {
			throw new Error("network");
		},
	} as never;
	assert.equal(await resolveEditorSessionDevice(broken, "user-1"), null);
	assert.equal(await resolveEditorSessionDevice(empty.client, ""), null);
});

test("presence is checked for the pinned device specifically", async () => {
	const live = fakeSupabase({
		data: { last_seen_at: new Date().toISOString(), disconnected_at: null },
	});
	assert.equal(await isDeviceOnline(live.client, "user-1", "device-a"), true);
	assert.equal(live.arg("eq", 0), "user_id");
	const deviceFilter = live.calls.filter((c) => c[0] === "eq")[1];
	assert.deepEqual(deviceFilter?.[1], ["device_id", "device-a"]);

	const gone = fakeSupabase({ data: null });
	assert.equal(await isDeviceOnline(gone.client, "user-1", "device-a"), false);
});

test("begin succeeds but a stale or missing presence row is 503 with diagnostics", async () => {
	const staleAt = new Date(
		Date.now() - DEVICE_PRESENCE_WINDOW_MS - 60_000,
	).toISOString();
	const stale = fakeSupabase({
		data: { last_seen_at: staleAt, disconnected_at: null },
	});
	const presence = await getDevicePresence(stale.client, "user-1", "dev_abc");
	assert.equal(presence.online, false);
	assert.equal(presence.lastSeenAt, staleAt);
	const msg = editorSessionLostMessage({
		deviceId: "dev_abc",
		lastSeenAt: presence.lastSeenAt,
	});
	assert.match(msg, /dev_abc/);
	assert.match(msg, /editor_begin/);
	assert.match(msg, /Do not apply this edit on another tab/);
	assert.match(msg, new RegExp(staleAt.slice(0, 10)));

	const missing = editorSessionLostMessage({
		deviceId: "dev_xyz",
		lastSeenAt: null,
	});
	assert.match(missing, /dev_xyz/);
	assert.match(missing, /no live device_sessions row/);
});

test("a pin is recognized only when it names a device", () => {
	assert.equal(isPinnedToDevice({ __deviceId: "device-a" }), true);
	assert.equal(isPinnedToDevice({ __deviceId: "" }), false);
	assert.equal(isPinnedToDevice({ __deviceId: 7 }), false);
	assert.equal(isPinnedToDevice({}), false);
});

test("the relay stamps the pin and refuses to run the session elsewhere", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/isEditorSessionTool\(opts\.tool\)/.test(relay),
		"dispatch decides per tool whether a session is in play",
	);
	assert.ok(
		/__deviceId: pinnedDevice/.test(relay),
		"the resolved device is stamped onto the job args",
	);
	assert.ok(
		/getDevicePresence[\s\S]{0,400}editorSessionLostMessage/.test(relay),
		"an offline owner is an error with device diagnostics, not a silent handoff",
	);
	// Neither fallback path may move a pinned session onto the worker's own store.
	// `pinned` covers both kinds of pin: the session id (durable, survives
	// hibernation) and the device (an optimization while its realm is live).
	assert.ok(
		/const pinned = pinnedSession != null \|\| pinnedDevice != null/.test(relay),
		"a session pin counts as pinned even when no device holds it right now",
	);
	assert.ok(
		/if \(pinned\) \{[\s\S]{0,200}\} else if \(\s*shouldPreferContainer/.test(
			relay,
		),
		"a pinned session skips prefer-container and the no-session fallback",
	);
	assert.ok(
		/!pinned &&[\s\S]{0,200}shouldUseContainerFallback/.test(relay),
		"and skips the retry-on-worker path",
	);
});

test("a session's exports follow it without being pinned to it", () => {
	// Not pinned (a saved template can be rendered by any tab), but they should
	// still land where the session is: a preferContainer session that authored on
	// the worker used to hand its export to whatever tab was open — including the
	// one whose chunk loads were failing.
	for (const tool of [
		"template_render_video",
		"template_render_image",
		"queue_render_frames",
		"generate_run",
		"ai_preview_voice",
		"ai_create_cloned_voice",
	]) {
		assert.equal(followsEditorSession(tool), true, `${tool} follows the session`);
		assert.equal(
			isEditorSessionTool(tool),
			false,
			`${tool} follows the session without being pinned to it`,
		);
	}
	// editor_begin / editor_open choose a surface rather than inheriting one;
	// that is how a session moves between the tab and the worker in the first place.
	assert.equal(followsEditorSession("editor_begin"), false);
	assert.equal(followsEditorSession("editor_open"), false);
	assert.equal(followsEditorSession("source_transcribe"), false);
});

test("following means the worker only when the worker really holds the session", async () => {
	const onWorker = fakeSupabase({
		data: { claimed_by: "salad-1" },
		count: 1,
	});
	assert.equal(await isEditorSessionOnWorker(onWorker.client, "user-1"), true);
	const agentFilter = onWorker.calls
		.filter((c) => c[0] === "eq")
		.find((c) => c[1][0] === "user_agent");
	assert.deepEqual(
		agentFilter?.[1],
		["user_agent", WORKER_USER_AGENT],
		"the session device is matched against the worker's presence row, not any device",
	);

	// A tab session, or a worker row that has gone stale, routes normally.
	const staleWorker = fakeSupabase({ data: { claimed_by: "salad-1" }, count: 0 });
	assert.equal(await isEditorSessionOnWorker(staleWorker.client, "user-1"), false);
	const noSession = fakeSupabase({ data: null, count: 1 });
	assert.equal(await isEditorSessionOnWorker(noSession.client, "user-1"), false);

	const broken = {
		from() {
			throw new Error("network");
		},
	} as never;
	assert.equal(await isWorkerDevice(broken, "user-1", "salad-1"), false);
});

test("the relay routes a following tool to the worker, and lets a caller opt out", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/followsEditorSession\(opts\.tool\)[\s\S]{0,300}isEditorSessionOnWorker\(supabase, opts\.userId\)/.test(
			relay,
		),
		"dispatch asks where the session is before choosing a surface",
	);
	assert.ok(
		/sessionOnWorker\) \{[\s\S]{0,300}enqueueForWorker\(/.test(relay),
		"and hands the job to the worker queue",
	);
	assert.ok(
		/sessionOnWorker =[\s\S]{0,300}opts\.args\?\.preferContainer !== false/.test(
			relay,
		),
		"preferContainer: false still forces the job back into the user's own tab",
	);
	assert.ok(
		/sessionOnWorker =\s*\n?\s*!pinned/.test(relay),
		"and a pinned session is decided by the pin, not by this",
	);
});

test("the message tells the agent the state is gone, not just that a tab closed", () => {
	assert.match(EDITOR_SESSION_LOST_MESSAGE, /editor_begin/);
	assert.match(EDITOR_SESSION_LOST_MESSAGE, /unsaved/i);
});

test("both claim paths and the drain loop honor the pin", async () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.ok(
		// The realm holding the pinned session is the one exception: the server lets
		// it claim once the pinned device has gone (editor-session-wake.test.ts).
		/__deviceId[\s\S]{0,300}!== getDeviceId\(\)[\s\S]{0,500}return false/.test(
			client,
		),
		"a tab skips a job pinned to a different device",
	);

	// Defense in depth: a tab left open across a deploy runs older JS.
	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.ok(
		/__deviceId[\s\S]{0,900}reason: "pinned"/.test(jobs),
		"the claim endpoint rejects a mismatched device",
	);
	assert.ok(
		/touchClaimPresence/.test(jobs),
		"a successful claim writes device_sessions for the claiming deviceId before the next editor_*",
	);

	const realtime = read(
		"app/(workspace)/workspace/media/components/use-page-presence.ts",
	);
	assert.ok(
		/getPersistentDeviceId\(\)/.test(realtime) && /getDeviceId\(\)/.test(realtime),
		"tab presence dual-writes the persistent id and the per-tab claim id",
	);

	// isPinnedToRealm covers the session pin as well as the device pin: a
	// hibernated session has no device, and the worker must still leave it alone.
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /if \(isPinnedToRealm\(args\)\) continue;/, "the worker drain loop does not boot for a pinned job");
	const failed = { user_id: "u1", tool: "editor_set_text", status: "error", error: "Failed to fetch", attempts: 0, updated_at: new Date().toISOString() };
	const db = fakeTables({ mcp_jobs: [{ ...failed, id: "loose", args: {} }, { ...failed, id: "device", args: { __deviceId: "d1" } }, { ...failed, id: "session", args: { __sessionId: "s1" } }] });
	assert.deepEqual((await failedJobsToRunAgain(db.client, Date.now())).map((j) => j.id), ["loose"], "nor is one re-enqueued");
});

test("a saved session hands the store back to the page", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/export function releaseMcpStore/.test(ops),
		"there is an explicit release, not just the 30-minute expiry",
	);
	assert.ok(
		// One tab in: after every save, also one during which another template was opened.
		/saveProjectAsTemplate\(context, name(?:,[\s\S]*?)?\);\s*\n\t\}\n(\t\/\/[^\n]*\n)*\treleaseMcpStore\(\);/.test(
			ops,
		),
		"a successful save releases the claim so the editor opens on the template",
	);
	assert.ok(
		/startSessionAutoSave\(store\)/.test(ops),
		"editor_begin / editor_open start crash-recovery snapshots for the agent's session",
	);
	const openStart = ops.indexOf("export async function editorOpen");
	assert.ok(openStart >= 0, "editorOpen is exported");
	const openNext = ops.indexOf("\nexport ", openStart + 1);
	const openBody = ops.slice(openStart, openNext > 0 ? openNext : undefined);
	assert.ok(
		openBody.includes("loadTemplateIntoStore") &&
			!openBody.includes("createNewProject"),
		"editor_open hydrates a saved template instead of createNewProject",
	);
});

test("auto-save follows the settings the General panel writes", () => {
	const save = read("packages/actioneditor-editor/services/auto-save.ts");
	assert.ok(/configure\(config: Partial<AutoSaveConfig>\)/.test(save));
	assert.ok(
		/markDirty\(\): void \{\s*if \(this\.paused \|\| !this\.config\.enabled\)/.test(
			save,
		),
		"disabling auto-save stops it queueing work, not just the interval",
	);

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/autoSaveManager\.configure\(\{\s*enabled: s\.autoSave/.test(store),
		"the toggle reaches the manager",
	);
	assert.ok(
		/interval: Math\.max\(1, s\.autoSaveInterval\) \* 60_000/.test(store),
		"the interval is read as minutes, which is what the panel shows",
	);
	assert.ok(
		/useSettingsStore\.subscribe\(/.test(store),
		"later changes apply without a reload",
	);
	assert.ok(
		/if \(autoSaveWired\) \{/.test(store),
		"a second initialize (editor mount + editor_begin) adds no duplicate subscribers",
	);
});

test("decode-heavy editor tools heartbeat and a stall recycles Chrome", () => {
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	for (const tool of [
		"editor_add_svg",
		"editor_add_captions",
		"editor_add_sound",
		"editor_add_object3d",
	]) {
		assert.ok(
			client.includes(`"${tool}"`),
			`${tool} keeps mcp_jobs.updated_at moving while decode blocks Chrome`,
		);
	}
	assert.ok(
		/GENERATE_TAB_TOOLS[\s\S]{0,400}getMcpRelayHandler/.test(client),
		"generate_* is not claimed unless Generate is mounted",
	);

	const relay = read("lib/mcp/relay.ts");
	assert.ok(
		/recyclePinnedWorkerAfterStall/.test(relay),
		"an editor-session stall recycles that box's Chrome instead of leaving a dead pin",
	);
});
