/**
 * A session-pinned job never runs on a blank canvas.
 *
 * `__wakeTemplateId` was stamped on these jobs and read by nothing, so any empty
 * primary realm claimed them and answered from its blank store: editor_state returned
 * "Cosmic Lima" with no tracks for a saved template, edit jobs reported success on a
 * project that was not the template, and exports failed with "Timeline is empty".
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	liveOnOtherBox,
	pinnedToOtherBox,
	unclaimedSessionWakeNeedsWorker,
} from "../lib/mcp/editor-session";
import { getEditorSessionMode, setEditorSessionMode } from "../lib/editor/session";
import {
	loadSessionTemplateWithRetry,
	prepareSessionJob,
} from "../packages/actioneditor-editor/services/editor-session-load";
import {
	adoptEditorSession,
	canRunSessionJobHere,
	heldEditorSession,
	noteSessionLoadFailed,
	noteSessionProjectReady,
	releaseEditorSession,
	sessionJobPreparation,
	sessionLoadFailed,
	setEditorRealmRole,
} from "../packages/actioneditor-editor/services/editor-session-realm";

const page = (over: Record<string, unknown> = {}) => {
	(globalThis as { window?: unknown }).window = {
		location: { pathname: "/experiences/exp_1/media/sources" },
		...over,
	};
};
const job = { __sessionId: "s1", __wakeTemplateId: "tpl-1" };

async function main() {
	// An empty tab loads the template, and only then runs the job.
	page();
	assert.equal(sessionJobPreparation("editor_state", job).kind, "load");
	assert.equal(
		sessionJobPreparation("editor_open", job).kind,
		"none",
		"a start loads its own template",
	);
	assert.equal(
		sessionJobPreparation("editor_state", { __sessionId: "s1" }).kind,
		"none",
		"a session with no saved template has nothing to load",
	);

	const order: string[] = [];
	await prepareSessionJob({
		tool: "editor_state",
		args: job,
		load: async (opts) => {
			order.push(`load ${opts.templateId}`);
			assert.equal(
				canRunSessionJobHere("editor_state", "s2"),
				false,
				"another session's job cannot swap the store during the load",
			);
			assert.equal(
				sessionJobPreparation("editor_state", job).kind,
				"wait",
				"a second job for this session waits for the load",
			);
			noteSessionProjectReady("Lower Third");
		},
		watchIdle: () => order.push("watch"),
	});
	assert.deepEqual(order, ["load tpl-1", "watch"]);
	assert.equal(heldEditorSession()?.templateId, "tpl-1");
	assert.equal(sessionJobPreparation("editor_state", job).kind, "none");
	releaseEditorSession();

	// A failed load leaves the realm empty and the job in error.
	await assert.rejects(
		prepareSessionJob({
			tool: "editor_set_text",
			args: job,
				load: async () => {
				throw new Error("network");
			},
			watchIdle: () => assert.fail("nothing to watch"),
		}),
		/network/,
	);
	assert.equal(heldEditorSession(), null);
	const priorMode = getEditorSessionMode();
	setEditorSessionMode("guest");
	try {
		await assert.rejects(
			prepareSessionJob({ tool: "editor_state", args: job }),
			/this page has no account/,
			"a guest's page has no account template to load, and no answer from a blank store",
		);
	} finally {
		setEditorSessionMode(priorMode);
	}
	assert.equal(heldEditorSession(), null);

	// An editor page shows its own project; a wake would replace it.
	page({ location: { pathname: "/experiences/exp_1/media/editor/tpl-9" } });
	assert.equal(sessionJobPreparation("editor_state", job).kind, "none");
	assert.equal(canRunSessionJobHere("editor_state", "s1"), false);
	assert.equal(canRunSessionJobHere("editor_open", "s1"), true);

	// The visible tab holds its session without marking it ready, and is not reloaded.
	adoptEditorSession("s1", "tpl-1");
	assert.equal(sessionJobPreparation("editor_state", job).kind, "none");
	releaseEditorSession();

	// A worker's main page takes no session at all, new or saved: each has a page of its own there.
	page({ __isSaladWorker: true });
	for (const tool of ["editor_state", "editor_export_video", "editor_begin", "editor_open"]) {
		assert.equal(canRunSessionJobHere(tool, "s1"), false, tool);
	}
	// That page holds its session before it asks for work, so the start is its own.
	page({ __isSaladWorker: true });
	setEditorRealmRole("session");
	adoptEditorSession("s1", null);
	assert.equal(canRunSessionJobHere("editor_begin", "s1"), true);
	assert.equal(canRunSessionJobHere("editor_begin", "s2"), false);
	releaseEditorSession();

	// A session page still loading makes the job wait, then fails it if it never loads.
	page({ __isSaladWorker: true });
	setEditorRealmRole("session");
	adoptEditorSession("s1", "tpl-1");
	assert.equal(sessionJobPreparation("editor_state", job).kind, "wait");
	await assert.rejects(
		prepareSessionJob({
			tool: "editor_state",
			args: job,
				waitMs: 0,
		}),
		/could not be reloaded/,
	);
	const waiting = prepareSessionJob({
		tool: "editor_state",
		args: job,
	});
	noteSessionProjectReady("Lower Third");
	await waiting;
	releaseEditorSession();

	// A session page that parked holds nothing and is about to close: it takes no
	// start for another session (2026-11-17: the start closed with the page and
	// the session's export stayed pinned to it until it expired).
	page({ __isSaladWorker: true });
	setEditorRealmRole("session");
	adoptEditorSession("s1", "tpl-1");
	releaseEditorSession();
	assert.equal(canRunSessionJobHere("editor_open", "s2"), false);
	assert.equal(canRunSessionJobHere("editor_begin", "s2"), false);
	assert.equal(canRunSessionJobHere("editor_export_video", "s2"), false);
	// Nor does the worker's main page, which would lose the edit to the next video run.
	setEditorRealmRole("primary");
	assert.equal(canRunSessionJobHere("editor_open", "s2"), false);

	// A live session belongs to its box; a parked one wakes anywhere.
	assert.equal(liveOnOtherBox({ status: "live", instance_id: "clore-a" }, "clore-b"), true);
	assert.equal(liveOnOtherBox({ status: "live", instance_id: "clore-b" }, "clore-b"), false);
	assert.equal(liveOnOtherBox({ status: "hibernated", instance_id: "clore-a" }, "clore-b"), false);
	assert.equal(liveOnOtherBox({ status: "live", instance_id: null }, "clore-b"), false);
	assert.equal(liveOnOtherBox({ status: "live", instance_id: "clore-a" }, null), false);

	// A job named for one box opens no page on another.
	assert.equal(pinnedToOtherBox({ __instanceId: "clore-a" }, "clore-b"), true);
	assert.equal(pinnedToOtherBox({ __instanceId: "clore-b" }, "clore-b"), false);
	assert.equal(pinnedToOtherBox({}, "clore-b"), false);

	// The handoff comes after the open editor had its chance.
	const handoff = {
		status: "pending",
		wakeTemplateId: "tpl-1",
		devicePinReleased: true,
		alreadyHandedOff: false,
	};
	assert.equal(unclaimedSessionWakeNeedsWorker(handoff), true);
	for (const change of [
		{ status: "running" },
		{ wakeTemplateId: undefined },
		{ devicePinReleased: false },
		{ alreadyHandedOff: true },
	]) {
		assert.equal(unclaimedSessionWakeNeedsWorker({ ...handoff, ...change }), false);
	}

	// The wiring.
	const read = (path: string) => readFileSync(path, "utf8");
	assert.match(
		read("packages/actioneditor-editor/services/mcp-relay-client.ts"),
		/await prepareSessionJob\([\s\S]{0,1400}handler\(args/,
		"the template is loaded before the handler runs",
	);
	assert.match(
		read("app/api/mcp/jobs/route.ts"),
		/body\.worker === true &&\s+heldSessions &&\s+heldSessions\.length === 0/,
		"the server refuses a worker page holding nothing",
	);
	const claimRoute = read("app/api/mcp/jobs/route.ts");
	assert.match(
		claimRoute,
		/body\.surface === "iframe" && heldSessions && heldSessions\.length === 0[\s\S]{0,120}reason: "parked"/,
		"the server refuses a parked session realm on an older bundle",
	);
	assert.match(
		claimRoute,
		/heldSessions\.includes\(pinnedSession\)[\s\S]{0,200}getDevicePresence\(supabase, userId, pinnedTo\)\)\.online/,
		"the realm holding the session takes a job pinned to a page that is gone",
	);
	assert.match(
		read("packages/actioneditor-editor/services/mcp-relay-client.ts"),
		/pinned !== getDeviceId\(\) &&[\s\S]{0,400}heldEditorSessionId\(\) === pinnedSession/,
		"the page holding the session asks for a job pinned to another page",
	);
	assert.match(
		read("app/api/worker/pending/route.ts"),
		/!liveOnOtherBox\(row, opts\.instanceId\)/,
		"a box opens no copy of a session live on another box",
	);
	assert.equal(
		read("app/api/worker/pending/route.ts").match(/pinnedToOtherBox\(args, instanceId\)/g)?.length,
		2,
		"neither session list sends a box another box's job",
	);
	assert.match(
		read("app/api/worker/pending/route.ts"),
		/!liveOnOtherBox\(row, opts\.instanceId\) \|\| pinnedHere\.has\(row\.id as string\)/,
		"a job naming this box opens its session here even while another box holds it",
	);
	assert.doesNotMatch(
		read("app/api/worker/pending/route.ts"),
		/tool !== "editor_begin" && tool !== "editor_open"/,
		"a saved session handed to the box gets a page as well",
	);

	// 2026-12-22, reproduced locally: a frame whose template load failed (the
	// engine timing out on a machine short of memory) kept the session with a
	// blank canvas, and every call for it waited two minutes and failed.
	await loadFailures();

	console.log("editor-session-wake: ok");
}

async function loadFailures() {
	const req = { sessionId: "s1", templateId: "tpl-1" };
	const timedOut = () => new Error("Engine initialization timed out");

	// A passing failure is tried again after each delay; then it loads.
	let calls = 0;
	const slept: number[] = [];
	await loadSessionTemplateWithRetry(req, {
		load: async () => {
			calls += 1;
			if (calls < 3) throw timedOut();
		},
		delaysMs: [3_000, 10_000],
		sleep: async (ms) => {
			slept.push(ms);
		},
	});
	assert.equal(calls, 3);
	assert.deepEqual(slept, [3_000, 10_000]);

	// Out of tries: the last error is thrown.
	calls = 0;
	await assert.rejects(
		loadSessionTemplateWithRetry(req, { load: async () => (calls++, Promise.reject(timedOut())), delaysMs: [0, 0], sleep: async () => {} }),
		/timed out/,
	);
	assert.equal(calls, 3);

	// A failure that would repeat (the template is gone) is not tried again.
	calls = 0;
	await assert.rejects(
		loadSessionTemplateWithRetry(req, {
			load: async () => (calls++, Promise.reject(new Error("Template not found"))),
			delaysMs: [0, 0],
			sleep: async () => {},
		}),
		/not found/,
	);
	assert.equal(calls, 1);

	// A tab that wakes a session and cannot load it lets it go, clears what the
	// load left in the store, and tells the caller to call again.
	page();
	setEditorRealmRole("primary");
	let undone = 0;
	await assert.rejects(
		prepareSessionJob({
			tool: "editor_set_text",
			args: job,
			load: async () => Promise.reject(timedOut()),
			retryDelaysMs: [0, 0],
			guardStore: async () => () => {
				undone += 1;
			},
			watchIdle: () => assert.fail("nothing to watch"),
		}),
		/could not be reloaded for this call \(Engine initialization timed out\), so nothing was changed\. Call it again/,
	);
	assert.equal(heldEditorSession(), null);
	assert.equal(undone, 1);

	// A session frame that gave up: a call fails at once instead of waiting.
	setEditorRealmRole("session");
	adoptEditorSession("s1", "tpl-1");
	noteSessionLoadFailed("s1");
	assert.equal(sessionJobPreparation("editor_state", job).kind, "failed");
	const started = Date.now();
	await assert.rejects(prepareSessionJob({ tool: "editor_state", args: job }), /Call it again/);
	assert.ok(Date.now() - started < 1_000, "no two-minute wait");

	// A call already waiting fails as soon as the load gives up.
	noteSessionLoadFailed(null);
	const waiting = prepareSessionJob({ tool: "editor_state", args: job });
	setTimeout(() => noteSessionLoadFailed("s1"), 150);
	await assert.rejects(waiting, /Call it again/);

	// Letting the session go clears the mark.
	releaseEditorSession();
	assert.equal(sessionLoadFailed("s1"), false);
	setEditorRealmRole("primary");

	// Wiring a unit test cannot reach.
	const boot = readFileSync("app/(workspace)/workspace/media/editor-session/editor-session-boot.tsx", "utf8");
	assert.match(boot, /loadSessionTemplateWithRetry\(/, "a frame tries its load again");
	assert.match(boot, /await giveUpUnloadedSession\(sessionId\)/, "a frame that cannot load gives the session up");
	const idle = readFileSync("packages/actioneditor-editor/services/editor-session-idle.ts", "utf8");
	const giveUp = idle.slice(idle.indexOf("export async function giveUpUnloadedSession"));
	const giveUpBody = giveUp.slice(0, giveUp.indexOf("\n}\n"));
	assert.doesNotMatch(giveUpBody, /save/i, "the blank canvas is never saved over the template");
	assert.match(
		giveUpBody,
		/noteSessionLoadFailed\(sessionId\)[\s\S]*hasActiveJob\(\)[\s\S]*hibernate\)\(sessionId\)[\s\S]*announceParked\(sessionId\)/,
		"marked failed, then waits for the failing call, then parks, then lets go",
	);
	const load = readFileSync("packages/actioneditor-editor/services/editor-session-load.ts", "utf8");
	assert.match(load, /import\.meta\.env\.DEV && globalThis\.localStorage\?\.getItem\("ae_test_fail_session_load"\)/, "the test switch is dev only");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
