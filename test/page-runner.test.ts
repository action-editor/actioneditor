/**
 * "A browser is connected" used to mean "a presence row exists". A hidden editor
 * realm, a box's per-session page and a tab that closed a minute ago all have
 * rows, and none of them claims an unpinned editor or render job: with no app
 * tab open, editor_open and three still renders sat unclaimed for two minutes,
 * failed as "Browser stopped responding" and only then went to a cloud editor.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EDITOR_REALM_PRESENCE_TOPIC } from "../lib/editor/realm-presence";
import { fleetJobAllowed } from "../lib/fleet/entitlement-gate";
import { fleetFeatureForJob, trialCreditsForJob } from "../lib/job/requirements";
import { recordFailure } from "../lib/mcp/device-circuit-breaker";
import { WORKER_USER_AGENT } from "../lib/mcp/editor-session";
import {
	cloudRetryRefusal,
	coveredByUserPage,
	leftToWorkerPage,
	livePageRows,
	machinePageTaking,
	NEVER_CLAIMED_BY_CLOUD_ERROR,
	NEVER_CLAIMED_ERROR,
	needsPipelinePage,
	noPageRefusal,
	PIPELINE_PAGE_HEAD_START_MS,
	type PageWait,
	pageCouldTake,
	pageRuleApplies,
	pageWait,
	pageWaitRemedy,
	pageWaitSentence,
	parkCandidates,
	unclaimedNote,
} from "../lib/mcp/page-runner";
import { isRetryableBrowserError } from "../lib/mcp/retryable";
import {
	directorRenderPlace,
	heldSessionSaved,
	markRenderedFromSaved,
	ON_SCREEN_RENDER_NOTE,
	ON_SCREEN_RENDER_TOOLS,
	renderWouldReplaceHeldSession,
	renderWouldReplaceOpenEditor,
	savedCopyWouldReplaceSession,
	sessionReloadFields,
	TEMPLATE_LOADING_RENDER_TOOLS,
} from "../lib/mcp/visible-editor";
import { parseCapabilities } from "../lib/mcp/device-capability-routing";
import { readSource } from "./helpers/read-source";

const NOW = Date.parse("2026-11-19T12:00:00Z");
const seen = new Date(NOW - 10_000).toISOString();
const USER = "user-1";

const tab = { user_id: USER, device_id: "dev_tab", user_agent: "Mozilla/5.0 Chrome", last_seen_at: seen, topic: null };
const hiddenRealm = { ...tab, device_id: "dev_realm", topic: EDITOR_REALM_PRESENCE_TOPIC };
const boxSessionPage = {
	...tab,
	device_id: "dev_box_session",
	user_agent: WORKER_USER_AGENT,
	topic: EDITOR_REALM_PRESENCE_TOPIC,
};
const boxPrimaryPage = { ...tab, device_id: "dev_box", user_agent: WORKER_USER_AGENT, topic: "salad-worker" };

const could = (tool: string, rows: unknown[], args: Record<string, unknown> = {}) =>
	pageCouldTake({ tool, args, rows: rows as never, userId: USER, now: NOW });

test("no presence row means no page", () => {
	assert.equal(typeof WORKER_USER_AGENT, "string");
	assert.equal(could("editor_begin", []), false);
	assert.equal(could("source_transcribe", []), false);
});

test("an open desktop tab takes editor and render work", () => {
	for (const tool of ["editor_begin", "editor_open", "editor_state", "template_render_image", "template_render_video"]) {
		assert.equal(could(tool, [tab]), true, tool);
	}
});

test("a hidden realm or a box's session page does not take an unpinned job", () => {
	for (const tool of ["editor_begin", "editor_open", "template_render_image", "template_render_video"]) {
		assert.equal(could(tool, [hiddenRealm]), false, `${tool}: hidden realm`);
		assert.equal(could(tool, [boxSessionPage]), false, `${tool}: box session page`);
		assert.equal(could(tool, [hiddenRealm, boxSessionPage]), false, tool);
		assert.equal(could(tool, [hiddenRealm, tab]), true, `${tool}: a tab beside a realm`);
	}
});

test("a session pin on a start does not make a realm count", () => {
	// The relay stamps __sessionId on editor_begin before it asks.
	assert.equal(could("editor_begin", [hiddenRealm], { __sessionId: "s1" }), false);
	assert.equal(could("editor_begin", [tab], { __sessionId: "s1" }), true);
});

test("a box's primary page takes editor and render work", () => {
	assert.equal(could("editor_state", [boxPrimaryPage]), true);
	assert.equal(could("template_render_image", [boxPrimaryPage]), true);
});

test("a new edit does not wait on a box's primary page: the machine opens it a page of its own", () => {
	// Live 2026-12-26: the Space's page had one pipeline open and turned down a start for another. The
	// relay had left the start to that page, and nothing else picked it up.
	for (const tool of ["editor_begin", "editor_open"]) {
		assert.equal(could(tool, [boxPrimaryPage], { __sessionId: "s1", pipelineId: "p2" }), false, tool);
		assert.equal(could(tool, [boxPrimaryPage, boxSessionPage]), false, tool);
		assert.equal(could(tool, [boxPrimaryPage, tab]), true, `${tool}: a tab beside it`);
		assert.equal(needsPipelinePage(tool), false, tool);
		// Handed to the machine, it is the machine's to open at once, not held back for that page.
		const covered = coveredByUserPage({ tool, args: { __workerOnly: true }, rows: [boxPrimaryPage] as never, userId: USER, now: NOW });
		assert.equal(covered, false, tool);
	}
});

test("a page on a machine turns a job down for its pipeline only when it runs in that pipeline's planner", () => {
	const client = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"), "utf8");
	assert.match(client, /if \(isSaladWorker\(\) && GENERATE_TAB_TOOLS\.has\(job\.tool\)\) \{\n\t\tconst jobPipeline =/);
	assert.equal(client.match(/__workerPipelineId \?\? null/g)?.length, 1, "asked in one place");
});

const PIPELINE_RENDERS = ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"];

test("a pipeline's render does not wait on a box's primary page, which has no pipeline open", () => {
	// Live 2026-12-25 (688667ae): with no tab open and the person's Space awake, the relay left the
	// run to the Space's own page. It turned the run down, which started two minutes later.
	for (const tool of PIPELINE_RENDERS) {
		assert.equal(needsPipelinePage(tool), true, tool);
		assert.equal(could(tool, [boxPrimaryPage]), false, `${tool}: the box's page`);
		assert.equal(could(tool, [tab]), true, `${tool}: a tab opens the pipeline for it`);
		assert.equal(could(tool, [boxPrimaryPage, tab]), true, `${tool}: a tab beside it`);
	}
	for (const tool of ["editor_begin", "template_render_video", "generate_social_meta", "", null, undefined]) {
		assert.equal(needsPipelinePage(tool), false, String(tool));
	}
	// The page's own list of tools that need the pipeline open; social copy among them has its own route.
	const client = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"), "utf8");
	const list = client.match(/GENERATE_TAB_TOOLS[^=]*= new Set[^(]*\(\[([^\]]*)\]/)?.[1] ?? "";
	assert.deepEqual([...list.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort(), [...PIPELINE_RENDERS, "generate_social_meta"].sort());
});

test("the machine opens a pipeline's page after seconds, and gives other work its two minutes", () => {
	const STALLED = 120_000;
	for (const tool of PIPELINE_RENDERS) {
		assert.equal(leftToWorkerPage(tool, 5_000, STALLED), true, `${tool}: a page already on that pipeline asks every 10 s`);
		assert.equal(leftToWorkerPage(tool, PIPELINE_PAGE_HEAD_START_MS + 1, STALLED), false, tool);
	}
	assert.equal(leftToWorkerPage("template_render_video", 60_000, STALLED), true);
	assert.equal(leftToWorkerPage("template_render_video", 120_001, STALLED), false);
	assert.ok(PIPELINE_PAGE_HEAD_START_MS > 10_000 && PIPELINE_PAGE_HEAD_START_MS < 30_000);
});

test("another user's tab is not this user's page", () => {
	assert.equal(could("editor_begin", [{ ...tab, user_id: "someone-else" }]), false);
});

test("a tab cannot take a worker-only job", () => {
	assert.equal(could("template_render_video", [tab], { __workerOnly: true }), false);
});

test("a tab with the editor open takes no render of a saved template", () => {
	// The render loads the template into the page's one project store: it
	// replaced the project a person had open, and their next save failed.
	const editing = { ...tab, capabilities: { webgpu: true, editorOpen: true } };
	for (const tool of ["template_render_image", "template_render_video", "template_render_gif", "template_render_audio"]) {
		assert.equal(renderWouldReplaceOpenEditor(tool, true, false), true, tool);
		assert.equal(renderWouldReplaceOpenEditor(tool, false, false), false, `${tool}: no editor open`);
		assert.equal(renderWouldReplaceOpenEditor(tool, true, true), false, `${tool}: a box page`);
		assert.equal(could(tool, [editing]), false, `${tool}: the server does not wait for that tab`);
		assert.equal(could(tool, [editing, tab]), true, `${tool}: another tab of theirs can`);
	}
	// Editing in that tab is what it is for.
	assert.equal(renderWouldReplaceOpenEditor("editor_open", true, false), false);
	assert.equal(could("editor_state", [editing]), true);
	const client = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"), "utf8");
	assert.ok(client.includes("renderWouldReplaceOpenEditor(job.tool, visibleEditorOpen(), isSaladWorker())"));
});

test("lanes with their own tab offers keep the any-row rule, without realms", () => {
	// Vision, index and language jobs are placed by their own routes; the plain
	// presence check must not start sending them away from a tab or a box.
	assert.equal(could("source_transcribe", [tab]), true);
	assert.equal(could("pipeline_list", [tab]), true);
	assert.equal(could("source_transcribe", [boxPrimaryPage]), true);
	// A realm holds one session and refuses all other work, in every lane.
	assert.equal(could("source_transcribe", [hiddenRealm]), false);
	assert.equal(could("pipeline_list", [boxSessionPage]), false);
	// A busy or editing tab is still a page for these: the any-row rule.
	assert.equal(could("source_transcribe", [{ ...tab, capabilities: { busy: true, editorOpen: true } }]), true);
});

test("a job nobody claimed says so, and still retries on a cloud editor", () => {
	assert.ok(!/stopped responding/i.test(NEVER_CLAIMED_ERROR));
	assert.ok(isRetryableBrowserError(NEVER_CLAIMED_ERROR));
	assert.match(unclaimedNote({ hasPage: false, workerOnly: false }), /no open Action Editor tab/);
	assert.match(unclaimedNote({ hasPage: true, workerOnly: false }), /bringing it to the front/);
	assert.match(unclaimedNote({ hasPage: false, workerOnly: true }), /cloud editor/);
	const own = unclaimedNote({ hasPage: false, workerOnly: true, ownMachine: true });
	assert.match(own, /waiting for your own cloud machine/);
	assert.doesNotMatch(own, /cloud editor|open Action Editor tab|for each picture/);
	assert.match(unclaimedNote({ hasPage: false, workerOnly: true, ownMachine: true, looksAtPictures: true }), /about a minute for each picture/);
	for (const note of [
		unclaimedNote({ hasPage: false, workerOnly: false }),
		unclaimedNote({ hasPage: true, workerOnly: false }),
		unclaimedNote({ hasPage: false, workerOnly: true }),
	]) {
		assert.match(note, /^Not started yet/);
		assert.match(note, /do not call the tool again/);
	}
});

test("the relay uses the rule where it decides and where it reports", () => {
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	assert.ok(relay.includes("runningHandleFor(jobId, opts)"), "the 45 s handle reads the job's status");
	assert.ok(relay.includes("NEVER_CLAIMED_ERROR"), "an unclaimed job is not reported as a stalled browser");
	assert.ok(
		/\.eq\("status", row\.status as string\)/.test(relay),
		"the stall write only fails the status it read",
	);
	assert.ok(!relay.includes('.neq("status", "done");\n\t\t\tvoid recyclePinnedWorkerAfterStall'));
});

// ─── Why no page of theirs takes it ─────────────────────────────────────────

const waitFor = (
	tool: string,
	rows: unknown[],
	args: Record<string, unknown> = {},
	held?: { deviceId: string | null; templateId: string | null }[],
): PageWait => pageWait({ tool, args, rows: rows as never, userId: USER, now: NOW, held });

const covered = (tool: string, rows: unknown[], args: Record<string, unknown> = {}) =>
	coveredByUserPage({ tool, args, rows: rows as never, userId: USER, now: NOW });

test("the page rule decides editor and render work only", () => {
	for (const tool of ["editor_begin", "editor_open", "editor_add_text", "template_render_image", "template_render_video", "editor_export_video"]) {
		assert.equal(pageRuleApplies(tool, {}), true, tool);
	}
	for (const tool of ["source_transcribe", "pipeline_list", "clip_generate_ideas", "media_understand"]) {
		assert.equal(pageRuleApplies(tool, {}), false, tool);
	}
});

test("Busy refuses renders and holds other work", () => {
	const busy = { ...tab, capabilities: { busy: true } };
	for (const tool of ["template_render_video", "template_render_gif", "editor_export_video"]) {
		assert.equal(waitFor(tool, [busy]), "busy", tool);
	}
	// Light work is held ("you're set to Busy") and runs once Available.
	assert.equal(waitFor("editor_begin", [busy]), "page");
	assert.equal(waitFor("template_render_image", [busy]), "page");
	// The relay still queues a render for the Busy tab: it is the person's switch…
	assert.equal(could("template_render_video", [busy]), true);
	// …but the box scheduler does not hold the job back for it.
	assert.equal(covered("template_render_video", [busy]), false);
	assert.equal(covered("template_render_video", [tab]), true);
	// A box's page has no Busy switch.
	assert.equal(waitFor("template_render_video", [{ ...boxPrimaryPage, capabilities: { busy: true } }]), "page");
});

test("the editor on screen refuses only a saved-template render", () => {
	const editing = { ...tab, capabilities: { editorOpen: true } };
	assert.equal(waitFor("template_render_image", [editing]), "editor-open");
	assert.equal(waitFor("template_render_audio", [editing]), "editor-open");
	assert.equal(covered("template_render_image", [editing]), false);
	for (const tool of ["editor_export_video", "editor_add_text", "editor_begin", "editor_open"]) {
		assert.equal(waitFor(tool, [editing]), "page", tool);
	}
});

const RENDERS = ["template_render_image", "template_render_video", "template_render_gif", "template_render_audio"];

test("a page holding an editor session takes a saved-template render only of its own template, saved as it stands", () => {
	// The render loads the saved copy over the session's project: one of another
	// template moved the session's next edits onto it, and one of the session's
	// own template with edits not saved dropped them. The relay saves the
	// session first (lib/mcp/save-first.ts), and after that save the project IS
	// the saved copy, so it may load; what is refused here is a save that did
	// not land, and a session of another template, which the relay saves and
	// parks first when no other page could take it (parkCandidates, below).
	const holder = { ...tab, device_id: "dev_holder" };
	const saved = { ...holder, capabilities: { sessionSaved: true } };
	const unsaved = { ...holder, capabilities: { sessionSaved: false } };
	const free = { ...tab, device_id: "dev_free" };
	const held = [{ deviceId: "dev_holder", templateId: "tpl-a" }];
	for (const tool of RENDERS) {
		// Its own template, nothing unsaved: this tab takes it.
		assert.equal(waitFor(tool, [saved], { templateId: "tpl-a" }, held), "page", `${tool}: saved`);
		assert.equal(
			pageCouldTake({ tool, args: { templateId: "tpl-a" }, rows: [saved] as never, userId: USER, now: NOW, held }),
			true,
			`${tool}: queued for the tab`,
		);
		// Edits whose save first did not land, or a page from before the field: refused.
		assert.equal(waitFor(tool, [unsaved], { templateId: "tpl-a" }, held), "session-held", `${tool}: unsaved`);
		assert.equal(waitFor(tool, [holder], { templateId: "tpl-a" }, held), "session-held", `${tool}: an older page`);
		// Another template, saved or not: refused.
		for (const page of [saved, unsaved]) {
			assert.equal(waitFor(tool, [page], { templateId: "tpl-b" }, held), "session-held", `${tool}: another template`);
			// What the relay sends to a cloud editor instead is not held back for that tab.
			assert.equal(covered(tool, [page], { templateId: "tpl-b", __workerOnly: true, __instanceId: "box-1" }), false);
			// Another tab of theirs takes it.
			assert.equal(waitFor(tool, [page, free], { templateId: "tpl-b" }, held), "page", `${tool}: a second tab`);
		}
		// No template named, likewise.
		assert.equal(waitFor(tool, [saved], {}, held), "session-held", `${tool}: no templateId`);
	}
	// A project never saved has no template to be saved as.
	assert.equal(
		waitFor("template_render_image", [saved], { templateId: "tpl-a" }, [{ deviceId: "dev_holder", templateId: null }]),
		"session-held",
	);
	// A session another page holds (a hidden realm) does not stop this tab.
	assert.equal(
		waitFor("template_render_image", [holder], { templateId: "tpl-a" }, [{ deviceId: "dev_realm", templateId: "tpl-b" }]),
		"page",
	);
	// The editor on screen refuses whatever its session says.
	assert.equal(
		waitFor("template_render_image", [{ ...holder, capabilities: { sessionSaved: true, editorOpen: true } }], { templateId: "tpl-a" }, held),
		"editor-open",
	);
	// Editing it, and rendering what it holds, still run there.
	assert.equal(waitFor("editor_add_text", [unsaved], { templateId: "tpl-b" }, held), "page");
	assert.equal(waitFor("editor_render_preview", [unsaved], {}, held), "page");
	assert.equal(waitFor("editor_export_video", [unsaved], {}, held), "page");
	// The caller hears why, and how to get the render or the session's own edits.
	assert.match(
		pageWaitSentence("session-held"),
		/holds an editor session that could not be saved and set aside first \(one of another template that was not parked, one never saved, or one of this template whose save did not land\), and rendering a saved template there would replace that session's project/,
	);
	assert.match(pageWaitRemedy("session-held"), /second tab \(the dashboard is enough\)/);
	assert.match(pageWaitRemedy("session-held"), /editor_render_preview \(a still\) or editor_export_video in that session/);
	// The render saves the session itself: no caller is told to save it first.
	assert.doesNotMatch(pageWaitRemedy("session-held"), /editor_save_template/);
	assert.doesNotMatch(pageWaitRemedy("editor-open"), /editor_save_template/);
	const note = unclaimedNote({ hasPage: false, workerOnly: false, wait: "session-held" });
	assert.match(note, /Opening Action Editor in a second tab \(the dashboard is enough\) starts it there;/);
	assert.doesNotMatch(note, /editor_save_template/);
});

test("the tabs a render may save and park a session in: only another template's, off screen and free otherwise", () => {
	const park = (rows: unknown[], held: { deviceId: string | null; templateId: string | null }[], tool = "template_render_video") =>
		parkCandidates({ tool, args: { templateId: "tpl-a" }, rows: rows as never, userId: USER, now: NOW, held });
	const holder = { ...tab, device_id: "dev_holder" };
	const other = [{ deviceId: "dev_holder", templateId: "tpl-b" }];
	// A tab holding a session of another template: the one thing in the way.
	for (const tool of RENDERS) {
		assert.deepEqual(park([{ ...holder, capabilities: { sessionSaved: false } }], other, tool), [
			{ deviceId: "dev_holder", templateId: "tpl-b", saved: false },
		]);
	}
	// Saved as it stands: it parks without a save, so it is asked first.
	const second = { ...tab, device_id: "dev_second", capabilities: { sessionSaved: true } };
	assert.deepEqual(
		park([{ ...holder, capabilities: { sessionSaved: false } }, second], [...other, { deviceId: "dev_second", templateId: "tpl-c" }]).map((c) => c.deviceId),
		["dev_second", "dev_holder"],
	);
	// What a person has open is never parked; a Busy tab takes no render either way.
	assert.deepEqual(park([{ ...holder, capabilities: { editorOpen: true } }], other), []);
	assert.deepEqual(park([{ ...holder, capabilities: { busy: true } }], other), []);
	// A session of the template itself is saved first, not parked (save-first.ts).
	assert.deepEqual(park([holder], [{ deviceId: "dev_holder", templateId: "tpl-a" }]), []);
	// A project never saved has no template to save onto and wake from.
	assert.deepEqual(park([holder], [{ deviceId: "dev_holder", templateId: null }]), []);
	// Two sessions in one tab: parking one would not free it.
	assert.deepEqual(park([holder], [...other, { deviceId: "dev_holder", templateId: "tpl-c" }]), []);
	// No session: a free tab takes the render as it is, nothing to park.
	assert.deepEqual(park([holder], []), []);
	// A hidden realm or a box's session page takes no render, parked or not; a box's own page holds none.
	assert.deepEqual(park([hiddenRealm], [{ deviceId: "dev_realm", templateId: "tpl-b" }]), []);
	assert.deepEqual(park([boxSessionPage], [{ deviceId: "dev_box_session", templateId: "tpl-b" }]), []);
	assert.deepEqual(park([boxPrimaryPage], [{ deviceId: "dev_box", templateId: "tpl-b" }]), []);
	// A tab that would refuse the render anyway (the breaker) is not asked.
	const tripped = recordFailure(recordFailure({}, "render", NOW - 120_000), "render", NOW - 60_000);
	assert.deepEqual(park([{ ...holder, recent_failures: tripped }], other), []);
	// Untripped, the same tab is asked.
	assert.equal(park([holder], other).length, 1);
	// Editing and the session's own renders are not saved-template renders.
	assert.deepEqual(park([holder], other, "editor_export_video"), []);
	assert.deepEqual(park([holder], other, "editor_add_text"), []);
});

test("the tab's claim and the in-app Director read the same session rule, and hash only what they must", () => {
	const session = (templateId: string | null) => ({ sessionId: "s1", templateId });
	let hashed = 0;
	const answer = (value: boolean | null) => () => {
		hashed += 1;
		return value;
	};
	for (const tool of RENDERS) {
		assert.equal(renderWouldReplaceHeldSession(tool, session("tpl-a"), "tpl-a", answer(false)), false, `${tool}: saved`);
		assert.equal(renderWouldReplaceHeldSession(tool, session("tpl-a"), "tpl-a", answer(true)), true, `${tool}: unsaved`);
		// Cannot tell (nothing saved or loaded yet this session): unsaved.
		assert.equal(renderWouldReplaceHeldSession(tool, session("tpl-a"), "tpl-a", answer(null)), true, `${tool}: unknown`);
		hashed = 0;
		assert.equal(renderWouldReplaceHeldSession(tool, session("tpl-a"), "tpl-b", answer(false)), true, `${tool}: another`);
		assert.equal(renderWouldReplaceHeldSession(tool, session(null), "tpl-a", answer(false)), true, `${tool}: never saved`);
		assert.equal(renderWouldReplaceHeldSession(tool, null, "tpl-a", answer(true)), false, `${tool}: no session here`);
		assert.equal(hashed, 0, `${tool}: no project hash where the template decides`);
	}
	for (const tool of ["editor_export_video", "editor_render_preview", "editor_add_text", "generate_run"]) {
		assert.equal(renderWouldReplaceHeldSession(tool, session("tpl-a"), "tpl-b", answer(true)), false, tool);
	}
	assert.equal(heldSessionSaved(session("tpl-a"), () => false), true);
	assert.equal(heldSessionSaved(session("tpl-a"), () => null), false);
	hashed = 0;
	assert.equal(heldSessionSaved(session(null), answer(false)), false);
	assert.equal(heldSessionSaved(null, answer(false)), false);
	assert.equal(hashed, 0);
	assert.equal(savedCopyWouldReplaceSession(null, "tpl-a", () => true), false);

	// The Director: the template on screen renders as it stands, in this tab;
	// any other template, or a session's work at risk, goes to the server.
	const place = (input: Partial<Parameters<typeof directorRenderPlace>[0]>) =>
		directorRenderPlace({ templateId: "tpl-a", editorOpen: false, openTemplateId: null, held: null, unsaved: () => null, ...input });
	assert.equal(place({ editorOpen: true, openTemplateId: "tpl-a" }), "screen");
	assert.equal(place({ editorOpen: true, openTemplateId: "tpl-b" }), "server");
	assert.equal(place({ editorOpen: true, openTemplateId: null }), "server", "a project never saved, or a generation run's");
	assert.equal(place({ editorOpen: true, openTemplateId: "tpl-a", templateId: undefined }), "server");
	assert.equal(place({ editorOpen: true, openTemplateId: "tpl-a", held: session("tpl-b"), unsaved: () => true }), "screen");
	assert.equal(place({}), "tab", "no editor, no session: the tab's own handler, as before");
	assert.equal(place({ held: session("tpl-a"), unsaved: () => false }), "tab");
	assert.equal(place({ held: session("tpl-a"), unsaved: () => true }), "server");
	assert.equal(place({ held: session("tpl-b"), unsaved: () => false }), "server");
	for (const tool of RENDERS) assert.ok(ON_SCREEN_RENDER_TOOLS[tool]?.startsWith("editor_"), tool);
	assert.deepEqual(Object.keys(ON_SCREEN_RENDER_TOOLS).sort(), [...RENDERS].sort());

	const client = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"), "utf8");
	assert.match(
		client,
		/if \(\s*renderWouldReplaceHeldSession\(job\.tool, heldEditorSession\(\), job\.args\?\.templateId, \(\) =>\s*autoSaveManager\.hasUnsavedProjectChanges\(\),\s*\)\s*\) \{\s*return false;\s*\}/,
	);
	// Presence says it, and says it before a job's result goes out, so a render
	// called straight after editor_save_template is placed on the saved session.
	assert.match(
		client,
		/export function heldSessionSavedHere\(\): boolean \{\s*if \(visibleEditorOpen\(\)\) return false;\s*return heldSessionSaved\(heldEditorSession\(\), \(\) => autoSaveManager\.hasUnsavedProjectChanges\(\)\);/,
	);
	assert.match(client, /await flushPageState\(\);\s*await finish\(\{ result: result \?\? \{ ok: true \}, status: "done" \}\);/);
	const hook = readFileSync(
		join(process.cwd(), "app/(workspace)/workspace/media/components/use-page-presence.ts"),
		"utf8",
	);
	assert.match(hook, /sessionSaved: heldSessionSavedHere\(\),/);
	assert.match(hook, /setPageStateFlusher\(async \(\) => \{[\s\S]{0,260}await postPresence\("heartbeat"\);\s*\}\);/);
	assert.match(hook, /async function postPresence\([\s\S]{0,2400}await Promise\.all\(posts\);\s*\}/);
	const presence = readFileSync(join(process.cwd(), "app/api/presence/route.ts"), "utf8");
	assert.match(presence, /"editorOpen", "busy", "sessionSaved"\] as const/);
	assert.deepEqual(parseCapabilities({ sessionSaved: true }), { sessionSaved: true });
	assert.equal(parseCapabilities({ sessionSaved: "yes" })?.sessionSaved, undefined);
});

test("a render over the session it may replace leaves it bound, saved and quiet", () => {
	const handlers = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-handlers.ts"), "utf8");
	const load = handlers.slice(handlers.indexOf("async function loadTemplateForRender("), handlers.indexOf("const templateAuthor: McpRelayHandler"));
	// Checked again as the render starts: an edit can run after the claim, and
	// the Director calls the handler with no claim at all.
	assert.match(
		load,
		/const held = heldEditorSession\(\);\s*if \(savedCopyWouldReplaceSession\(held, templateId, \(\) => autoSaveManager\.hasUnsavedProjectChanges\(\)\)\) \{\s*throw new Error\(/,
	);
	assert.ok(load.indexOf("savedCopyWouldReplaceSession(") < load.indexOf("await loadTemplateIntoStore("));
	// After the load and the media: counted saved in autosave's shape, the edit
	// flag cleared, and the session named in the result.
	assert.match(
		load,
		/await hydrateTemplateMedia\(onProgress\);[\s\S]{0,400}const reloaded = held && !useProjectStore\.getState\(\)\.generationInProgress \? held\.sessionId : null;\s*if \(reloaded\) \{\s*autoSaveManager\.markProjectSaved\(\);\s*noteSessionMatchesTemplate\(\);\s*\/\/ [^\n]*\n\s*await \(await import\("\.\/editor-session-load"\)\)\.restoreSavedEditHistory\(\);\s*\}[\s\S]{0,300}return \{ context, sessionReloaded: reloaded \};/,
	);
	for (const name of ["templateRenderImage", "templateRenderVideo", "templateRenderGif", "templateRenderAudio"]) {
		const start = handlers.indexOf(`const ${name}: McpRelayHandler`);
		const body = handlers.slice(start, handlers.indexOf("\n};\n", start));
		assert.ok(body.includes("const { context, sessionReloaded } = await loadTemplateForRender("), name);
		assert.ok(body.includes("...sessionReloadFields(sessionReloaded)"), name);
	}
	// The guard's error is the wrong surface, not a bad request: it is retried elsewhere.
	const guard = /throw new Error\(\s*`([^`]+)`/.exec(load)?.[1] ?? "";
	assert.ok(isRetryableBrowserError(guard.replace(/\$\{[^}]+\}/g, "x")), guard);
	// The result says the session holds the saved copy, its undo steps put back from the saved history.
	assert.deepEqual(sessionReloadFields(null), {});
	const fields = sessionReloadFields("sess-9");
	assert.equal(fields.sessionReloaded, "sess-9");
	assert.match(String(fields.sessionNote), /^Rendered in the tab holding editor session sess-9, saved as it stood:/);
	assert.match(String(fields.sessionNote), /still bound to this template at the version rendered, with its undo steps restored from the edit history saved with it\.$/);
	// The server's saved-copy note is not added for the session that ran it.
	const own = markRenderedFromSaved("template_render_image", { ok: true, ...fields }, "sess-9") as Record<string, unknown>;
	assert.equal(own.fromSaved, true);
	assert.equal(own.savedCopyNote, undefined);
	const other = markRenderedFromSaved("template_render_image", { ok: true, ...fields }, "sess-1") as Record<string, unknown>;
	assert.match(String(other.savedCopyNote), /Editor session sess-1 has it open/);

	// An agent's save counts the session saved, with the hash taken as the edit
	// was written; editor_open does the same after its load.
	const automation = readFileSync(join(process.cwd(), "lib/editor/automation.ts"), "utf8");
	const save = automation.slice(automation.indexOf("export async function saveProjectAsTemplate"));
	assert.match(
		save,
		/const edit = openReelToShotstack\(project as any\);[\s\S]{0,300}const savedHash =\s*opts\?\.markSaved &&\s*useProjectStore\.getState\(\)\.project === project &&\s*!useProjectStore\.getState\(\)\.generationInProgress\s*\? autoSaveManager\.projectHash\(\)\s*: "";/,
	);
	assert.match(save, /bindProjectToTemplate\(project\.id, templateId\);\s*if \(savedHash\) autoSaveManager\.markProjectSaved\(savedHash\);/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	// With the editor on screen too, which goes on with the row the save wrote; not with a merge row's fork, which it
	// leaves alone.
	assert.match(
		ops,
		/\.\.\.\(expectedUpdatedAt \? \{ expectedUpdatedAt \} : \{\}\),\s*markSaved: !visibleEditorOpen\(\) \|\| \(!!onScreen && !rowFork\),/,
	);
	assert.match(
		ops,
		/noteSessionMatchesTemplate\(\);[\s\S]{0,500}if \(!visibleEditorOpen\(\) && !store\.getState\(\)\.generationInProgress\) \{\s*const \{ autoSaveManager \} = await import\("\.\.\/auto-save"\);\s*autoSaveManager\.markProjectSaved\(\);\s*\}/,
	);
	// The save's hint names the render, which saves the template's session first.
	assert.equal(
		handlers.match(/Verify it with template_render_image \(a render saves the template's open session first\), or editor_render_preview for the project as it stands\./g)?.length,
		2,
	);
	assert.ok(!handlers.includes("it runs in this tab right after a save"));
	assert.ok(!handlers.includes("Verify a frame with template_render_image"));
});

test("an agent's save off the editor on screen counts the session saved, until its next edit", async () => {
	// The real store and autosave: what the claim, presence and the render's own
	// guard read after editor_save_template in a tab with no editor on screen.
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { autoSaveManager } = await import("../packages/actioneditor-editor/services/auto-save");
	const { saveProjectAsTemplate } = await import("../lib/editor/automation");
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://example.test/a.jpg" }, start: 0, length: 3 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	useProjectStore.getState().loadProject(shotstackToOpenReel(edit as never, { projectId: "tpl-save" }) as never);
	await useProjectStore.getState().initializeAutoSave().catch(() => {});
	const realFetch = globalThis.fetch;
	const seen: string[] = [];
	globalThis.fetch = (async (url: string, init?: { method?: string }) => {
		seen.push(`${init?.method ?? "GET"} ${url}`);
		return new Response(JSON.stringify({ id: "tpl-save", updated_at: "2026-11-19T12:00:00.000Z" }), { status: 200 });
	}) as typeof fetch;
	const context = { templatesApiBase: "/api/editor/shotstack-templates", templatesApiQuery: "" } as never;
	const unsaved = () => autoSaveManager.hasUnsavedProjectChanges();
	try {
		// A save that does not ask leaves the check alone (the editor host marks its own).
		await saveProjectAsTemplate(context, "Saved", { templateId: "tpl-save" });
		assert.equal(unsaved(), null);
		assert.equal(heldSessionSaved({ templateId: "tpl-save" }, unsaved), false);
		await saveProjectAsTemplate(context, "Saved", { templateId: "tpl-save", markSaved: true });
		assert.equal(unsaved(), false);
		assert.equal(heldSessionSaved({ templateId: "tpl-save" }, unsaved), true);
		assert.equal(renderWouldReplaceHeldSession("template_render_image", { sessionId: "s", templateId: "tpl-save" }, "tpl-save", unsaved), false);
		await useProjectStore.getState().updateSettings({ frameRate: 24 } as never);
		assert.equal(unsaved(), true);
		assert.equal(renderWouldReplaceHeldSession("template_render_image", { sessionId: "s", templateId: "tpl-save" }, "tpl-save", unsaved), true);
	} finally {
		globalThis.fetch = realFetch;
		autoSaveManager.stop();
	}
	assert.deepEqual(seen, ["PATCH /api/editor/shotstack-templates/tpl-save", "PATCH /api/editor/shotstack-templates/tpl-save"]);
});

test("a render the page may run over its session is no edit, so a park does not save it", async () => {
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	for (const tool of RENDERS) {
		realm.noteSessionMatchesTemplate();
		realm.setActiveJobSession({ tool, sessionId: null });
		realm.setActiveJobSession(null);
		assert.equal(realm.sessionHasEdits(), false, tool);
	}
	realm.setActiveJobSession({ tool: "editor_add_text", sessionId: null });
	realm.setActiveJobSession(null);
	assert.equal(realm.sessionHasEdits(), true);
	realm.noteSessionMatchesTemplate();
});

test("the in-app Director saves the template on screen, renders it as it stands, and sends any other to the server", () => {
	const director = readFileSync(join(process.cwd(), "lib/ai-director/run-mcp-tool.ts"), "utf8");
	// Decided before the tab's own handler, which loads the saved copy. The
	// template on screen is saved first with the editor's own save; a save the
	// template moved on from renders nothing, any other failure still renders.
	assert.match(
		director,
		/const place = TEMPLATE_LOADING_RENDER_TOOLS\.has\(tool\) \? await renderPlaceHere\(args\) : "tab";\s*if \(place === "screen"\) \{\s*const saved = await saveOnScreenFirst\(tool, args\);\s*if \("refused" in saved\) return \{ ok: false, summary: saved\.refused, detail: saved\.refused \};\s*const result = \{ \.\.\.\(await renderOnScreen\(tool, args\)\), \.\.\.saved\.fields \};/,
	);
	const saveFirst = director.slice(director.indexOf("async function saveOnScreenFirst("), director.indexOf("async function renderOnScreen("));
	assert.match(saveFirst, /const answer = await saveHeldTemplateForRender\(args, \{ onScreen: true \}\);/);
	assert.match(
		saveFirst,
		/if \(answer\.outcome === "conflict"\) \{[\s\S]{0,200}return \{ refused: saveFirstConflictMessage\(tool, answer\.templateId, \{ sessionId: null, onScreen: true, reason \}\) \};/,
	);
	assert.match(saveFirst, /if \(answer\.outcome === "saved"\) \{[\s\S]{0,200}savedFirst: true,/);
	assert.ok(
		director.includes('const handler = yieldsToJob || place === "server" ? undefined : getMcpRelayHandler(tool);'),
	);
	// What is on screen: the bound template, and none while a generation run holds the store.
	assert.match(
		director,
		/openTemplateId = state\.generationInProgress \? null : \(boundTemplateFor\(state\.project\?\.id\) \?\? null\);/,
	);
	// With the editor's own export (the Export button's engine), and said so.
	assert.match(director, /const editorTool = ON_SCREEN_RENDER_TOOLS\[tool\];/);
	assert.match(director, /if \(tool === "template_render_video"\) \{[\s\S]{0,200}return renderOpenTemplateVideo\(args, \(\) => \{\}\);/);
	assert.match(director, /renderedOnScreen: true,\s*note: `\$\{ON_SCREEN_RENDER_NOTE\}\$\{own\}`,/);
	assert.match(ON_SCREEN_RENDER_NOTE, /^Rendered what is on screen with the editor's own export: the project open in the editor as it stands\./);
	assert.match(ON_SCREEN_RENDER_NOTE, /nothing on screen changed and its undo history is kept\.$/);
	// A video still lands in the review queue as template_render_video files it.
	const handlers = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-handlers.ts"), "utf8");
	const onScreen = handlers.slice(handlers.indexOf("export async function renderOpenTemplateVideo("));
	assert.match(
		onScreen,
		/const \{ pipelineId, addToReviewQueue \} = reviewQueueRequest\(args\);\s*const exported = \(await editorExportVideo\(\s*\{ \.\.\.args, outputQuality: args\.outputQuality \?\? "1080p" \},/,
	);
	assert.match(onScreen, /if \(addToReviewQueue\) \{[\s\S]{0,400}queueItemId = await addRenderToReviewQueue\(\{/);
	const saved = handlers.slice(handlers.indexOf("const templateRenderVideo: McpRelayHandler"));
	assert.match(saved, /const \{ pipelineId, addToReviewQueue \} = reviewQueueRequest\(args\);/);
	assert.match(saved, /queueItemId = await addRenderToReviewQueue\(\{\s*pipelineId,\s*templateId,\s*videoUrl,\s*title,\s*durationSec,\s*\}\);/);
	assert.equal(handlers.match(/fetch\("\/api\/pipeline-queue", \{\s*method: "POST"/g)?.length, 1, "one queue insert, shared");
	assert.match(
		handlers,
		/export async function addRenderToReviewQueue[\s\S]{0,900}status: "reviewing",[\s\S]{0,400}socialMeta: \{\s*source: "mcp-template-render",/,
	);
});

test("a tab that failed a class of work twice lately is not given more of it", () => {
	const tripped = { ...tab, recent_failures: recordFailure(recordFailure({}, "render", NOW - 120_000), "render", NOW - 60_000) };
	assert.equal(waitFor("template_render_video", [tripped]), "breaker");
	assert.equal(waitFor("editor_export_video", [tripped]), "breaker");
	// Light editing is no breaker class, and a render breaker says nothing of GPU work.
	assert.equal(waitFor("editor_begin", [tripped]), "page");
	assert.equal(waitFor("editor_generate_portrait", [tripped]), "page");
	// It closes after half an hour.
	const lapsed = {
		...tab,
		recent_failures: recordFailure(recordFailure({}, "render", NOW - 40 * 60_000), "render", NOW - 39 * 60_000),
	};
	assert.equal(waitFor("template_render_video", [lapsed]), "page");
});

test("a phone edits but does not run what it cannot hold", () => {
	const phone = { ...tab, capabilities: { isMobile: true } };
	assert.equal(waitFor("editor_generate_portrait", [phone]), "phone");
	assert.equal(waitFor("editor_add_text", [phone]), "page");
});

test("the more useful reason is reported, and any tab that takes the job wins", () => {
	const busy = { ...tab, device_id: "dev_busy", capabilities: { busy: true } };
	const editing = { ...tab, device_id: "dev_edit", capabilities: { editorOpen: true } };
	const tripped = {
		...tab,
		device_id: "dev_tripped",
		recent_failures: recordFailure(recordFailure({}, "render", NOW - 120_000), "render", NOW - 60_000),
	};
	assert.equal(waitFor("template_render_video", [tripped, busy]), "busy");
	assert.equal(waitFor("template_render_video", [tripped, editing]), "editor-open");
	assert.equal(waitFor("template_render_video", [hiddenRealm, tripped]), "breaker");
	assert.equal(waitFor("template_render_video", [busy, editing, { ...tab, device_id: "dev_free" }]), "page");
});

test("a closed tab, a stale row and the browser-wide row do not speak for a tab", () => {
	const closed = { ...tab, disconnected_at: new Date(NOW - 5_000).toISOString() };
	const stale = { ...tab, last_seen_at: new Date(NOW - 120_000).toISOString() };
	for (const rows of [[closed], [stale], [hiddenRealm, closed]]) {
		assert.equal(waitFor("editor_begin", rows), "no-tab");
		assert.equal(waitFor("source_transcribe", rows), "no-tab");
	}
	// The pdev_ row mirrors whichever tab of the browser posted last: beside a
	// tab's own dev_ row it is not read.
	const browserWide = { ...tab, device_id: "pdev_1", capabilities: {} };
	const editing = { ...tab, capabilities: { editorOpen: true } };
	assert.deepEqual(
		livePageRows([browserWide, editing] as never, USER, NOW).map((r) => r.device_id),
		["dev_tab"],
	);
	assert.equal(waitFor("template_render_image", [browserWide, editing]), "editor-open");
	// Alone, it is all there is to go on.
	assert.equal(waitFor("template_render_image", [browserWide]), "page");
});

test("a worker-only job is held back only for the user's own box page that may take it", () => {
	const box = { ...boxPrimaryPage, capabilities: { headless: true, instanceId: "box-1" } };
	assert.equal(covered("template_render_image", [box], { __workerOnly: true }), true);
	assert.equal(covered("template_render_image", [box], { __workerOnly: true, __instanceId: "box-1" }), true);
	assert.equal(covered("template_render_image", [box], { __workerOnly: true, __instanceId: "box-2" }), false);
	assert.equal(covered("template_render_image", [boxPrimaryPage], { __workerOnly: true, __instanceId: "box-2" }), true);
	// A box's session page holds one session; a tab never takes worker-only work.
	assert.equal(covered("template_render_image", [boxSessionPage], { __workerOnly: true }), false);
	assert.equal(covered("template_render_image", [tab], { __workerOnly: true }), false);
	assert.equal(covered("template_render_image", [{ ...box, disconnected_at: new Date(NOW).toISOString() }], { __workerOnly: true }), false);
	// A pipeline's render, or a new edit: the box opens a page for it itself, whichever box was named.
	for (const tool of [...PIPELINE_RENDERS, "editor_begin", "editor_open"]) {
		assert.equal(covered(tool, [box], { __workerOnly: true }), false, tool);
		assert.equal(covered(tool, [box], { __workerOnly: true, __instanceId: "box-1" }), false, tool);
	}
});

test("a waiting job names the machine whose page takes it, not a tab that is not open", () => {
	const taking = (tool: string, rows: unknown[], args: Record<string, unknown> = {}) =>
		machinePageTaking({ tool, args, rows: rows as never, userId: USER, now: NOW });
	const space = { ...boxPrimaryPage, capabilities: { headless: true, instanceId: "hfspace-user-1" } };
	assert.equal(taking("template_render_video", [space]), "hfspace-user-1");
	assert.equal(taking("template_render_video", [boxPrimaryPage]), "", "a page that does not say which machine");
	assert.equal(taking("template_render_video", [space, tab]), null, "a tab can take it");
	assert.equal(taking("template_render_video", [tab]), null);
	assert.equal(taking("template_render_video", []), null);
	assert.equal(taking("generate_run", [space]), null, "that page does not take it");
	// The tab has the editor on screen, so the Space's page is the one.
	const editing = { ...tab, capabilities: { editorOpen: true } };
	assert.equal(taking("template_render_video", [editing, space]), "hfspace-user-1");

	const own = unclaimedNote({ hasPage: true, workerOnly: false, wait: "page", machinePage: "own" });
	assert.match(own, /waiting for your own cloud machine, which is already running/);
	const cloud = unclaimedNote({ hasPage: true, workerOnly: false, wait: "page", machinePage: "cloud" });
	assert.match(cloud, /waiting for a cloud editor, which is already running/);
	for (const note of [own, cloud]) {
		assert.doesNotMatch(note, /\btab\b|to the front/);
		assert.match(note, /do not call the tool again\.$/);
	}
	assert.match(unclaimedNote({ hasPage: true, workerOnly: false, wait: "page", machinePage: null }), /bringing it to the front starts it/);
});

test("the note a caller polls names the person's own Space when its page is the only one up", async () => {
	const { pendingJobWaitNote } = await import("../lib/mcp/relay");
	const live = new Date().toISOString();
	const noteFor = (tool: string, rows: unknown[]) => {
		// Every filter returns the query; awaiting it gives the rows of the table asked for.
		const query = (data: unknown) => {
			const q: Record<string, unknown> = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data, error: null, count: 0 }).then(ok) };
			for (const m of ["select", "eq", "is", "gte", "in", "order", "limit"]) q[m] = () => q;
			return q;
		};
		const supabase = { from: (table: string) => query(table === "device_sessions" ? rows : []) };
		return pendingJobWaitNote(supabase as never, USER, tool, {});
	};
	const page = (instanceId: string) => ({ ...boxPrimaryPage, last_seen_at: live, capabilities: { headless: true, instanceId } });
	assert.match(await noteFor("template_render_video", [page(`hfspace-${USER}`)]), /waiting for your own cloud machine, which is already running/);
	assert.match(await noteFor("template_render_video", [page("clore-123")]), /waiting for a cloud editor, which is already running/);
	assert.match(await noteFor("template_render_video", [{ ...tab, last_seen_at: live }]), /waiting for the open Action Editor tab/);
	assert.match(await noteFor("generate_run", [page(`hfspace-${USER}`)]), /no open Action Editor tab of yours can take it/);
});

test("refusals say why, what to do, and keep the gate's prefix for a plan", () => {
	const reasons: PageWait[] = ["no-tab", "busy", "editor-open", "session-held", "breaker", "phone"];
	for (const wait of reasons) {
		const plan = noPageRefusal(wait, "plan");
		assert.match(plan, /^upgrade_required:cloud_compute: [A-Z]/, wait);
		assert.ok(plan.includes(pageWaitSentence(wait).slice(1)), `${wait}: the reason`);
		assert.ok(plan.includes(`${pageWaitRemedy(wait)}.`), `${wait}: the remedy`);
		assert.match(noPageRefusal(wait, "opted-out"), /preferContainer: false/);
		assert.match(noPageRefusal(wait, "none"), /No cloud editor is online/);
		assert.doesNotMatch(noPageRefusal(wait, "none"), /^upgrade_required/);
	}
	// A reload keeps the tab's breaker record, so the remedy is a new tab.
	assert.match(pageWaitRemedy("breaker"), /new tab/);
	assert.doesNotMatch(pageWaitRemedy("breaker"), /^Reload/);
	assert.match(pageWaitRemedy("editor-open"), /second tab/);
	assert.match(pageWaitRemedy("busy"), /Available/);
});

test("a failed browser job on a plan without cloud processing says why it is not retried", () => {
	const absent = cloudRetryRefusal(NEVER_CLAIMED_ERROR, "no-tab");
	assert.match(absent, /^upgrade_required:cloud_compute: No browser took this job/);
	assert.match(absent, /needs a paid plan/);
	assert.match(absent, /no open Action Editor tab of yours can take it\. Open Action Editor in a browser tab/);
	const failed = cloudRetryRefusal("Browser stopped responding", "page");
	assert.match(failed, /^upgrade_required:cloud_compute: Browser stopped responding\. Running it again/);
	assert.match(failed, /Call again to run it in your tab/);
	assert.match(cloudRetryRefusal(NEVER_CLAIMED_ERROR, "busy"), /Switch the tab to Available/);
});

test("a job only a cloud editor may take is told apart, and still retried once", () => {
	assert.ok(!/stopped responding/i.test(NEVER_CLAIMED_BY_CLOUD_ERROR));
	assert.ok(isRetryableBrowserError(NEVER_CLAIMED_BY_CLOUD_ERROR));
	assert.match(NEVER_CLAIMED_BY_CLOUD_ERROR, /^No cloud editor took this job/);
});

test("a waiting job's note tells what starts it, never to call again", () => {
	const notes = [
		unclaimedNote({ hasPage: false, workerOnly: false }),
		unclaimedNote({ hasPage: false, workerOnly: false, wait: "editor-open" }),
		unclaimedNote({ hasPage: false, workerOnly: false, wait: "breaker" }),
		unclaimedNote({ hasPage: false, workerOnly: false, wait: "busy" }),
		unclaimedNote({ hasPage: true, workerOnly: false, wait: "page" }),
		unclaimedNote({ hasPage: false, workerOnly: true }),
	];
	for (const note of notes) {
		assert.doesNotMatch(note, /and call again|call it again|Call again/);
		assert.match(note, /do not call the tool again\.$/);
	}
	assert.match(notes[1], /second tab \(the dashboard is enough\) starts it there/);
	assert.match(notes[2], /new tab starts it there/);
	assert.match(notes[3], /Switching it to Available starts it there/);
});

test("a saved-template render says it rendered the saved copy", () => {
	assert.deepEqual(markRenderedFromSaved("template_render_image", { ok: true }), { ok: true, fromSaved: true });
	const withSession = markRenderedFromSaved("template_render_video", { ok: true }, "sess-1") as Record<string, unknown>;
	assert.equal(withSession.fromSaved, true);
	assert.match(String(withSession.savedCopyNote), /Editor session sess-1 has it open/);
	assert.match(String(withSession.savedCopyNote), /editor_save_template with that sessionId/);
	assert.deepEqual(markRenderedFromSaved("editor_export_video", { ok: true }, "sess-1"), { ok: true });
	assert.equal(markRenderedFromSaved("template_render_image", null), null);
});

test("every way a render of a saved template reaches the caller names the open session", async () => {
	// The relay saves the session first and stamps the render with how that went
	// (test/save-first.test.ts). With no stamp, no page holding the session
	// answered, so the note is how the caller learns its unsaved edits are not in it.
	const { markSavedTemplateRender } = await import("../lib/mcp/relay");
	const asked: unknown[][] = [];
	const fakeSupabase = (row: Record<string, unknown> | null) => {
		const query = {
			select: () => query,
			eq: (column: string, value: unknown) => {
				asked.push([column, value]);
				return query;
			},
			order: () => query,
			limit: () => query,
			maybeSingle: async () => ({ data: row, error: null }),
		};
		return {
			from: (table: string) => {
				asked.push(["from", table]);
				return query;
			},
		} as never;
	};
	const open = (await markSavedTemplateRender(
		fakeSupabase({ id: "sess-9", surface: "tab", device_id: "dev_holder" }),
		USER,
		"template_render_video",
		{ templateId: "tpl-a" },
		{ videoUrl: "https://example.test/v.mp4" },
	)) as Record<string, unknown>;
	assert.equal(open.videoUrl, "https://example.test/v.mp4");
	assert.equal(open.fromSaved, true);
	assert.match(
		String(open.savedCopyNote),
		/Editor session sess-9 has it open, and it was not saved first \(no page holding it answered\), so edits that session has not saved are not in this render/,
	);
	assert.match(String(open.savedCopyNote), /editor_render_preview for a still, editor_export_video/);
	assert.deepEqual(asked, [
		["from", "editor_sessions"],
		["user_id", USER],
		["template_id", "tpl-a"],
		["status", "live"],
	]);
	// No live session of that template: the saved copy, with nothing to name.
	assert.deepEqual(
		await markSavedTemplateRender(fakeSupabase(null), USER, "template_render_image", { templateId: "tpl-a" }, { imageUrl: "u" }),
		{ imageUrl: "u", fromSaved: true },
	);
	// Other tools pass through without a read.
	asked.length = 0;
	assert.deepEqual(
		await markSavedTemplateRender(fakeSupabase({ id: "s", surface: "tab" }), USER, "editor_export_video", { templateId: "tpl-a" }, { videoUrl: "v" }),
		{ videoUrl: "v" },
	);
	assert.equal(asked.length, 0);
	// The quick result from a tab and from a cloud editor, and mcp_job_status
	// for a render handed back as a poll handle.
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	assert.equal(relay.match(/markSavedTemplateRender\(\s*supabase,/g)?.length, 2);
	const jobs = readFileSync(join(process.cwd(), "lib/mcp/tools/jobs.ts"), "utf8");
	assert.match(
		jobs,
		/if \(result && data\.tool && \(TEMPLATE_LOADING_RENDER_TOOLS\.has\(data\.tool\) \|\| GENERATE_RUN_TOOLS\.has\(data\.tool\)\)\) \{[\s\S]{0,200}out\.result = await markSavedTemplateRender\(ctx\.supabase, ctx\.userId, data\.tool, data\.args \?\? \{\}, result\);/,
	);
});

test("every page that runs the relay posts presence, and a realm stays marked as one", () => {
	// Settings, uploads and the other pages with no pipeline channel claimed jobs
	// but posted no row: a session start called from one read as "no tab".
	const mount = readFileSync(join(process.cwd(), "app/(workspace)/workspace/mcp-relay-mount.tsx"), "utf8");
	assert.ok(mount.includes("useRelayPagePresence(enabled && !!internalUserId);"));
	const hook = readFileSync(
		join(process.cwd(), "app/(workspace)/workspace/media/components/use-page-presence.ts"),
		"utf8",
	);
	assert.match(
		hook,
		/export function useRelayPagePresence\(enabled: boolean\): void \{[\s\S]{0,200}\.has\("__realm"\)\) return;[\s\S]{0,120}media\\\/editor-session[\s\S]{0,80}acquirePresenceSession\(\);/,
	);
	// One row a tab, however many components ask for it.
	assert.match(hook, /function acquirePresenceSession\(\) \{\s*presenceRefCount \+= 1;\s*if \(presenceRefCount !== 1\) return;\s*postPresence\("connect"\);/);
	// Realm frames are opened with the id the skip reads.
	const frames = readFileSync(join(process.cwd(), "packages/actioneditor-editor/editor/EditorSessionFrames.tsx"), "utf8");
	assert.match(frames, /__realm: realmDeviceId,/);
});

test("the relay, the scheduler, the tab and the poll read the same rules", () => {
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	// A session start is placed before its row exists, so a refusal leaves none behind.
	assert.match(
		relay,
		/const named = await sessionStartHost\(supabase, opts\);\s*const pageless = named\?\.host \? null : await sessionStartWithoutPage\(supabase, opts\);\s*const start = [^\n]*\n\s*const host = start\?\.host \?\? null;\s*startedOnCloudNote = pageless\?\.note \?\? null;\s*pinnedSession = await openEditorSession\(/,
	);
	// Every early plan refusal asks the gate's question, own box included.
	assert.equal(relay.match(/await cloudEditorRefusesUser\(supabase, opts\)/g)?.length, 3);
	assert.match(relay, /ownersHeldToDedicated\(await loadMachinesFor\(supabase, opts\.userId\)\)\.has\(opts\.userId\)/);
	assert.match(relay, /throw new McpToolError\(noPageRefusal\(wait, "plan"\), 402\)/);
	assert.match(relay, /throw new McpToolError\(noPageRefusal\(wait, "none"\), 503\)/);
	assert.match(relay, /throw new McpToolError\(cloudRetryRefusal\(|const refusal = cloudRetryRefusal\(outcome\.error, wait\);/);
	assert.match(relay, /openedOn: "cloud editor", openedOnNote: startedOnCloudNote/);
	// Work the tab did not take says where it ran, on the handle and on a quick result.
	assert.match(relay, /enqueueForWorker\(supabase, pinned, why \? `a cloud editor, because \$\{why\}` : "browser-editor"\)/);
	assert.match(relay, /ranOn: "cloud editor", ranOnNote: `Ran on a cloud editor, because \$\{why\}\.`/);
	assert.ok(relay.includes("enqueueOnBrowserEditor(supabase, opts, pageWaitSentence(wait))"));
	// A wake asks for a page that can host the session's realm, not one that
	// would take this tool unpinned: its breaker does not stop pinned work.
	assert.match(
		relay,
		/async function requireSessionWake\([\s\S]{0,1800}waitForOnlineSession\(supabase, opts\.userId, 6, 1_000, \{\s*tool: "editor_state",\s*args: \{\},/,
	);
	// S6: a template's render goes where that template's own live session runs,
	// and only with none does the user's newest editor claim decide.
	assert.match(
		relay,
		/\(\(await templateSessionOnWorker\(supabase, opts\)\) \?\?\s*\(await isEditorSessionOnWorker\(supabase, opts\.userId\)\)\)/,
	);
	assert.match(
		relay,
		/\.select\("id, surface, device_id"\)\s*\.eq\("user_id", userId\)\s*\.eq\("template_id", templateId\)\s*\.eq\("status", "live"\)/,
	);
	const pending = readFileSync(join(process.cwd(), "app/api/worker/pending/route.ts"), "utf8");
	assert.match(pending, /pendingCoverage\(\{ rows: presenceRows, held: heldByUser, now \}\)/);
	assert.match(pending, /isCovered\(userId, \(j\.tool as string\) \?\? "", args\)/);
	const client = readFileSync(join(process.cwd(), "packages/actioneditor-editor/services/mcp-relay-client.ts"), "utf8");
	// A page with no editor rail runs a job of another pipeline unless it is Generate's.
	assert.ok(client.includes("if (pipelineSwitchHandler === null && !GENERATE_TAB_TOOLS.has(job.tool)) return true;"));
	const jobs = readFileSync(join(process.cwd(), "lib/mcp/tools/jobs.ts"), "utf8");
	assert.match(jobs, /out\.waiting = await pendingJobWaitNote\(ctx\.supabase, ctx\.userId, data\.tool, data\.args \?\? \{\}\)/);
});

test("the editor's Export keeps rendering in the tab, and a cloud editor's render spends no credits", async () => {
	// Only a saved-template render leaves a tab with the editor on screen. The
	// editor's own exports render the project in front of the person.
	const editing = { ...tab, capabilities: { editorOpen: true } };
	for (const tool of ["editor_export_video", "editor_export_audio", "editor_render_gif", "editor_render_preview"]) {
		assert.equal(TEMPLATE_LOADING_RENDER_TOOLS.has(tool), false, tool);
		assert.equal(renderWouldReplaceOpenEditor(tool, true, false), false, tool);
		assert.equal(waitFor(tool, [editing]), "page", tool);
	}
	// The Export button does not go through the relay: video, audio, GIF and
	// still are encoded by this tab's engine. Only a video larger than this
	// device measured it can encode goes to /api/editor/export/offload, as before.
	// A fast export copies its footage, so that measure does not send it away.
	const toolbar = readFileSync(join(process.cwd(), "packages/actioneditor-editor/editor/Toolbar.tsx"), "utf8");
	assert.ok(!toolbar.includes("/api/mcp/invoke"));
	assert.match(
		toolbar,
		/let beyondDevice =\s*request\.kind === "video" &&\s*!request\.settings\.copyJoin &&\s*ceiling\?\.measured === true &&\s*Math\.min\(request\.settings\.width, request\.settings\.height\) >\s*ceiling\.maxShortSide;/,
	);
	// The person's order decides where a video goes (this device, their Spaces, the cloud; lib/node-link/router.ts).
	assert.match(toolbar, /if \(request\.kind === "video" && plan\[0\]\) beyondDevice = plan\[0\]\.place !== "device";/);
	assert.match(
		toolbar,
		/if \(request\.kind === "video" && beyondDevice\) \{\s*const answer = await runBackendExport\(request\.settings, filename, plan\);[\s\S]{0,200}if \(request\.kind === "video" && \(!beyondDevice \|\| hereNext\)\) \{[\s\S]{0,800}const output = await runExport\(/,
	);
	assert.match(toolbar, /const generator = engine\.exportVideo\(/);
	assert.match(toolbar, /engine\.exportAudio\(project, request\.settings\)/);
	assert.match(toolbar, /engine\.exportGif\(project, request\.settings\)/);
	assert.match(toolbar, /await engine\.exportFrame\(\s*project,/);
	// That offload needs cloud processing and asks for a cloud editor itself
	// (preferContainer), which the relay places before the no-tab branch.
	const offload = readFileSync(join(process.cwd(), "app/api/editor/export/offload/route.ts"), "utf8");
	assert.match(offload, /featureGateForRequest\(request, userId, "cloud_compute", "editor\/export\/offload"\)/);
	assert.match(offload, /preferContainer: true,[\s\S]{0,120}__workerOnly: true,/);
	const relay = readFileSync(join(process.cwd(), "lib/mcp/relay.ts"), "utf8");
	assert.match(
		relay,
		/\} else if \(shouldPreferContainer\(\{ userId: opts\.userId, tool: opts\.tool, args: opts\.args \}\)\) \{[\s\S]*?\} else if \(sessionOnWorker\) \{[\s\S]*?!\(await waitForOnlineSession\(supabase, opts\.userId, 6, 1_000, \{/,
	);
	// Generate renders each video in the tab as well.
	const generate = readFileSync(join(process.cwd(), "packages/actioneditor-editor/editor/generate/use-generate-run.ts"), "utf8");
	assert.ok(!/\/api\/mcp\/invoke|\/api\/editor\/export\/offload/.test(generate));
	assert.match(generate, /import \{ exportWithFallback, type FallbackExportResult \} from "@\/lib\/render\/export-strategy";/);
	// On a cloud editor a paid plan passes the box gate on the plan alone and
	// spends nothing (cloud processing is unmetered); no Free credit covers a render.
	for (const tool of ["template_render_image", "template_render_video", "template_render_gif", "template_render_audio", "editor_export_video"]) {
		assert.equal(fleetFeatureForJob(tool, {}), "cloud_compute", tool);
		assert.equal(trialCreditsForJob(tool, { templateId: "tpl-a", __trial: true }, "job-1"), null, tool);
	}
	const paid = await fleetJobAllowed(
		{ id: "job-1", userId: USER, tool: "template_render_video", args: { templateId: "tpl-a" } },
		{ instanceId: "box-1" },
		async () => true,
		async () => {
			throw new Error("a paid plan's render must not touch the trial credits");
		},
	);
	assert.deepEqual(paid, { allowed: true });
});
