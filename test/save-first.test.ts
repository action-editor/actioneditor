/**
 * A render of a template saves that template's editor session first (the
 * owner's rule, 2026-11-19), so the render, in a tab or on a cloud editor, is
 * the template as its session holds it: lib/mcp/save-first.ts (who holds it,
 * what a page answers, what the render says), lib/mcp/save-first-relay.ts (the
 * pinned save job and its bounds), packages/actioneditor-editor/services/save-for-render.ts
 * (the page's save), and the in-app Director and the editor's Export.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseCapabilities } from "../lib/mcp/device-capability-routing";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	GENERATE_RUN_TOOLS,
	holderSilent,
	holderUnhurried,
	MAX_PARK_ATTEMPTS,
	MAX_RUN_SAVE_HOLDERS,
	MAX_SAVE_FIRST_HOLDERS,
	notParkedNote,
	onScreenOtherHolders,
	PARK_FOR_ARG,
	PARKED_UNDO_NOTE,
	parkedSessionField,
	parkedSessionStamp,
	parkForRenderArgs,
	parkOutcomeOf,
	runSaveFirstVerdict,
	SAVE_FIRST_BUSY,
	SAVE_FIRST_CLAIM_MS,
	SAVE_FIRST_DONE_MS,
	SAVE_FIRST_HIDDEN_SILENCE_MS,
	SAVE_FIRST_PRESENCE_MS,
	SAVE_FIRST_QUIET_CLAIM_MS,
	SAVE_FIRST_SUPERSEDED,
	SAVE_FIRST_VISIBLE_SILENCE_MS,
	SAVE_FOR_RENDER_TOOL,
	SAVE_SKIP_REASONS,
	type SaveFirstOutcome,
	type SaveForRenderAnswer,
	saveFirstConflictMessage,
	saveFirstOutcomeOf,
	saveFirstStep,
	saveFirstVerdict,
	saveForRenderArgs,
	savedFirstFields,
	savedFirstRefusalNote,
	savedFirstStamp,
	sessionHolders,
	type Unanswered,
	unansweredClause,
	withParkedSession,
	withRunSavedFirst,
} from "../lib/mcp/save-first";
import {
	generateRunTemplateIds,
	parkSessionForRender,
	saveOnScreenOthers,
	saveRunTemplatesFirst,
	saveSessionHoldersFirst,
} from "../lib/mcp/save-first-relay";
import { markRenderedFromSaved } from "../lib/mcp/visible-editor";

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const holder = { sessionId: "sess-a", onScreen: false };

test("the pages holding a session of the template: named by presence, or a live row naming the page", () => {
	const holders = sessionHolders({
		templateId: "tpl-a",
		presence: [
			// The browser-wide row cannot be pinned.
			{ device_id: "pdev_1", capabilities: { heldTemplateId: "tpl-a" } },
			// Names this template: a holder, paired with its live row.
			{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-a", busy: true } },
			// The same page twice counts once.
			{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-a" } },
			// Names another template: not a holder, whatever the registry says.
			{ device_id: "dev_other", capabilities: { heldTemplateId: "tpl-b" } },
			// The editor on screen, its row swept to hibernated: presence is the word.
			{ device_id: "dev_screen", capabilities: { heldTemplateId: "tpl-a", editorOpen: true } },
			// A page from before the field (a realm, a box page): its live row names it.
			{ device_id: "dev_realm", capabilities: {} },
			// One whose only row is hibernated: it parked, its edits are in the row.
			{ device_id: "dev_parked", capabilities: null },
		],
		sessions: [
			{ id: "sess-old", device_id: "dev_tab", status: "hibernated" },
			{ id: "sess-tab", device_id: "dev_tab", status: "live" },
			{ id: "sess-other", device_id: "dev_other", status: "live" },
			{ id: "sess-screen", device_id: null, status: "hibernated" },
			{ id: "sess-realm", device_id: "dev_realm", status: "live" },
			{ id: "sess-parked", device_id: "dev_parked", status: "hibernated" },
		],
	});
	assert.deepEqual(holders, [
		{ deviceId: "dev_tab", sessionId: "sess-tab", busy: true, onScreen: false },
		{ deviceId: "dev_screen", sessionId: null, busy: false, onScreen: true },
		{ deviceId: "dev_realm", sessionId: "sess-realm", busy: false, onScreen: false },
	]);
	// A page naming the template with only an old row of its own is paired with that row.
	assert.deepEqual(
		sessionHolders({
			templateId: "tpl-a",
			presence: [{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-a" } }],
			sessions: [{ id: "sess-old", device_id: "dev_tab", status: "hibernated" }],
		}),
		[{ deviceId: "dev_tab", sessionId: "sess-old", busy: false, onScreen: false }],
	);
	// At most a few pages are asked.
	const many = Array.from({ length: 6 }, (_, i) => ({ device_id: `dev_${i}`, capabilities: { heldTemplateId: "tpl-a" } }));
	assert.equal(sessionHolders({ templateId: "tpl-a", presence: many, sessions: [] }).length, MAX_SAVE_FIRST_HOLDERS);
	// The save job is pinned to the page, and to its session when one is paired.
	assert.deepEqual(saveForRenderArgs("tpl-a", holders[0]), { templateId: "tpl-a", __deviceId: "dev_tab", __sessionId: "sess-tab" });
	assert.deepEqual(saveForRenderArgs("tpl-a", holders[1]), { templateId: "tpl-a", __deviceId: "dev_screen" });
});

test("presence carries the template a page's session is on, as an id and nothing more", () => {
	assert.deepEqual(parseCapabilities({ heldTemplateId: "5f0c2a7e-1b2c-4d3e-8f90-123456789abc" }), {
		heldTemplateId: "5f0c2a7e-1b2c-4d3e-8f90-123456789abc",
	});
	for (const bad of ["", "a b", "x".repeat(65), 7, null]) {
		assert.equal(parseCapabilities({ heldTemplateId: bad })?.heldTemplateId, undefined, String(bad));
	}
	const presence = read("app/api/presence/route.ts");
	assert.match(presence, /if \(typeof raw\.heldTemplateId === "string" && \/\^\[A-Za-z0-9_-\]\{1,64\}\$\/\.test\(raw\.heldTemplateId\)\) \{\s*out\.heldTemplateId = raw\.heldTemplateId;/);
	const hook = read("app/(workspace)/workspace/media/components/use-page-presence.ts");
	assert.match(hook, /sessionSaved: heldSessionSavedHere\(\),\s*heldTemplateId: heldTemplateHere\(\),/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /export function heldTemplateHere\(\): string \| null \{\s*return heldEditorSession\(\)\?\.templateId \?\? null;\s*\}/);
});

test("presence says whether a page is on screen and holds unsaved work, and a page going away says so at once", async () => {
	// The two fields, read defensively on both sides.
	assert.deepEqual(parseCapabilities({ visible: false, unsaved: true }), { visible: false, unsaved: true });
	for (const bad of ["no", 1, null]) {
		const caps = parseCapabilities({ visible: bad, unsaved: bad, editorOpen: true });
		assert.equal(caps?.visible, undefined, String(bad));
		assert.equal(caps?.unsaved, undefined, String(bad));
	}
	const route = read("app/api/presence/route.ts");
	assert.match(route, /for \(const key of \[[^\]]*"visible", "unsaved"[^\]]*\] as const\) \{\s*if \(typeof raw\[key\] === "boolean"\) out\[key\] = raw\[key\];/);

	// `unsaved`: the session this page holds has edits autosave has not saved, or autosave cannot tell; holding none, none.
	const { heldUnsavedHere } = await import("../packages/actioneditor-editor/services/mcp-relay-client");
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	const { autoSaveManager } = await import("../packages/actioneditor-editor/services/auto-save");
	const original = autoSaveManager.hasUnsavedProjectChanges;
	let autosave: boolean | null = true;
	autoSaveManager.hasUnsavedProjectChanges = () => autosave;
	try {
		realm.releaseEditorSession();
		assert.equal(heldUnsavedHere(), false, "holds nothing");
		realm.adoptEditorSession("sess-u", "tpl-u");
		assert.equal(heldUnsavedHere(), true);
		autosave = null;
		assert.equal(heldUnsavedHere(), true, "cannot tell: it may hold some");
		autosave = false;
		assert.equal(heldUnsavedHere(), false);
	} finally {
		autoSaveManager.hasUnsavedProjectChanges = original;
		realm.releaseEditorSession();
	}

	// Every post but a disconnect carries both, read as it goes out.
	const hook = read("app/(workspace)/workspace/media/components/use-page-presence.ts");
	const caps = hook.slice(hook.indexOf("function presenceCapabilities("), hook.indexOf("function onVisibilityChange("));
	assert.match(caps, /lastUnsaved = heldUnsavedHere\(\);/);
	assert.match(caps, /visible: document\.visibilityState === "visible",\s*unsaved: lastUnsaved,/);
	const post = hook.slice(hook.indexOf("async function postPresence("), hook.indexOf("function acquirePresenceSession("));
	assert.match(post, /const capabilities = deviceCapabilities && action !== "disconnect" \? \{ capabilities: presenceCapabilities\(\) \} : \{\};/);
	// A page going to the background says so with a beacon, which a freeze or a close straight after does not stop;
	// back on screen, at once; back from the back/forward cache, it reopens the row its pagehide closed.
	assert.match(
		hook,
		/function onVisibilityChange\(\): void \{\s*if \(presenceRefCount === 0\) return;\s*if \(document\.visibilityState === "hidden"\) void postPresence\("background", true\);\s*else void postPresence\("heartbeat"\);\s*\}/,
	);
	// The background post never reopens the row: a closing tab's disconnect may land before it.
	const background = route.slice(route.indexOf('if (action === "heartbeat" || action === "background") {'), route.indexOf('if (action === "disconnect") {'));
	assert.match(background, /action === "background"\s*\? await supabase\s*\.from\("device_sessions"\)\s*\.update\(fields\)\s*\.eq\("user_id", userId\)\s*\.eq\("device_id", deviceId\)\s*\.is\("disconnected_at", null\)/);
	assert.match(background, /\.upsert\(\s*\{ user_id: userId, device_id: deviceId, \.\.\.fields, disconnected_at: null \},\s*\{ onConflict: "user_id,device_id" \},?\s*\)/);
	assert.match(route, /type PresenceAction = "connect" \| "heartbeat" \| "background" \| "disconnect";/);
	assert.match(hook, /function onPageShow\(event: PageTransitionEvent\): void \{\s*if \(event\.persisted && presenceRefCount > 0\) void postPresence\("connect"\);\s*\}/);
	assert.match(post, /beacon = action === "disconnect",\s*\)/);
	assert.match(post, /if \(beacon && typeof navigator\.sendBeacon === "function"\) \{\s*try \{\s*navigator\.sendBeacon\(\s*"\/api\/presence",\s*new Blob\(\[body\], \{ type: "application\/json" \}\),?\s*\);/);
	assert.match(post, /keepalive: beacon,/);
	const acquire = hook.slice(hook.indexOf("function acquirePresenceSession("), hook.indexOf("export function useRelayPagePresence("));
	assert.match(acquire, /window\.addEventListener\("pagehide", pagehideHandler\);\s*window\.addEventListener\("pageshow", onPageShow\);\s*document\.addEventListener\("visibilitychange", onVisibilityChange\);/);
	const release = hook.slice(hook.indexOf("function releasePresenceSession("));
	assert.match(release, /window\.removeEventListener\("pageshow", onPageShow\);\s*document\.removeEventListener\("visibilitychange", onVisibilityChange\);\s*postPresence\("disconnect"\);/);
	// An agent's edit in a background page posts at once that it now holds unsaved work.
	assert.match(hook, /if \(now === lastPageState && heldUnsavedHere\(\) === lastUnsaved\) return;/);

	// A session realm closes its row as its tab unloads, which runs no React cleanup; back from the cache, it reopens it.
	const boot = read("app/(workspace)/workspace/media/editor-session/editor-session-boot.tsx");
	// The row carries no experience (device_sessions.experience_id is not written).
	assert.match(boot, /function beaconDisconnect\(deviceId: string\): void \{[\s\S]{0,300}navigator\.sendBeacon\("\/api\/presence", body\)\) return;[\s\S]{0,120}void postPresence\("disconnect", deviceId\);\s*\}/);
	assert.match(boot, /const onPageHide = \(\) => beaconDisconnect\(deviceId\);/);
	assert.match(boot, /if \(event\.persisted\) void postPresence\("connect", deviceId\);/);
	assert.match(boot, /window\.addEventListener\("pagehide", onPageHide\);\s*window\.addEventListener\("pageshow", onPageShow\);/);
	assert.match(boot, /window\.removeEventListener\("pagehide", onPageHide\);\s*window\.removeEventListener\("pageshow", onPageShow\);/);

	// The relay reads when each page last posted, to weigh its silence.
	const relay = read("lib/mcp/save-first-relay.ts");
	assert.equal(relay.match(/\.select\("device_id, capabilities, last_seen_at"\)/g)?.length, 2, "a render's and a run's holders");
	assert.equal(relay.match(/now: asked,/g)?.length, 2);
});

test("a page's answer, read defensively", () => {
	assert.deepEqual(saveFirstOutcomeOf({ outcome: "saved", sessionId: "sess-b", onScreen: true, savedVersion: "v2" }, holder), {
		kind: "saved",
		sessionId: "sess-b",
		onScreen: true,
		savedVersion: "v2",
	});
	assert.deepEqual(saveFirstOutcomeOf({ outcome: "unchanged" }, holder), { kind: "unchanged", sessionId: "sess-a", onScreen: false });
	assert.match((saveFirstOutcomeOf({ outcome: "conflict" }, holder) as { reason: string }).reason, /saved elsewhere/);
	assert.deepEqual(saveFirstOutcomeOf({ outcome: "skipped", code: "not-held" }, holder), { kind: "not-held", sessionId: "sess-a", onScreen: false });
	for (const code of ["generating", "row-preview"] as const) {
		assert.deepEqual(saveFirstOutcomeOf({ outcome: "skipped", code }, holder), {
			kind: "not-saved",
			sessionId: "sess-a",
			onScreen: false,
			reason: SAVE_SKIP_REASONS[code],
			remedy: true,
		});
	}
	// A template this account cannot save onto: no later render saves it either.
	assert.equal((saveFirstOutcomeOf({ outcome: "skipped", code: "read-only" }, holder) as { remedy: boolean }).remedy, false);
	assert.match((saveFirstOutcomeOf({ outcome: "failed", reason: "Upload failed" }, holder) as { reason: string }).reason, /^its save failed: Upload failed$/);
	for (const junk of [null, "done", { outcome: "maybe" }, { outcome: "skipped", code: "nope" }]) {
		assert.equal(saveFirstOutcomeOf(junk, holder).kind, "not-saved", JSON.stringify(junk));
	}
});

test("each read of the save job: done, refused, still waiting, or given up within the bounds", () => {
	const step = (row: Record<string, unknown> | null, elapsedMs: number, claimed = false) =>
		saveFirstStep({ row, elapsedMs, claimed, holder });
	assert.equal(step({ status: "done", result: { outcome: "saved", savedVersion: "v2" } }, 900).kind, "done");
	const errored = step({ status: "error", error: "This tab cannot save." }, 900);
	assert.equal(errored.kind, "done");
	assert.match(JSON.stringify(errored), /its save failed: This tab cannot save\./);
	assert.deepEqual(step({ status: "pending" }, SAVE_FIRST_CLAIM_MS - 1), { kind: "wait", claimed: false });
	// Nobody took it within the claim bound: taken back, so it cannot land after the render.
	const unclaimed = step({ status: "pending" }, SAVE_FIRST_CLAIM_MS);
	assert.equal(unclaimed.kind, "give-up");
	assert.equal(unclaimed.kind === "give-up" && unclaimed.cancel, true);
	assert.match(JSON.stringify(unclaimed), /did not pick the save up within 15 s/);
	// Taken: waited for, up to the whole bound; then it lands when it finishes.
	assert.deepEqual(step({ status: "running" }, SAVE_FIRST_CLAIM_MS + 5_000), { kind: "wait", claimed: true });
	assert.deepEqual(step(null, SAVE_FIRST_CLAIM_MS + 5_000, true), { kind: "wait", claimed: true });
	const slow = step({ status: "running" }, SAVE_FIRST_DONE_MS);
	assert.equal(slow.kind === "give-up" && slow.cancel, false);
	assert.match(JSON.stringify(slow), /still running after 30 s/);
});

test("every page's outcome together: a conflict on any stops the render, a save is said before a page that did not save", () => {
	const saved: SaveFirstOutcome = { kind: "saved", sessionId: "a", onScreen: false, savedVersion: "v2" };
	const unchanged: SaveFirstOutcome = { kind: "unchanged", sessionId: "b", onScreen: false };
	const notSaved: SaveFirstOutcome = { kind: "not-saved", sessionId: "c", onScreen: false, reason: "x", remedy: true };
	const conflict: SaveFirstOutcome = { kind: "conflict", sessionId: "d", onScreen: false, reason: "y" };
	const notHeld: SaveFirstOutcome = { kind: "not-held", sessionId: "e", onScreen: false };
	const verdict = (outcomes: SaveFirstOutcome | SaveFirstOutcome[] | null) => saveFirstVerdict("template_render_image", "tpl-a", outcomes);
	const stampOf = (outcomes: SaveFirstOutcome[]) => {
		const v = verdict(outcomes);
		assert.equal(v.kind, "stamped");
		return (v as Extract<typeof v, { kind: "stamped" }>).stamp;
	};
	// A conflict on any page, whatever the others did: nothing renders, as before.
	assert.equal(verdict([saved, notSaved, conflict, unchanged]).kind, "refused");
	assert.match((verdict([saved, conflict]) as { message: string }).message, /^Nothing was rendered: editor session d was to be saved onto template tpl-a first/);
	// No page held it: as before.
	for (const none of [null, [], [notHeld], notHeld]) assert.deepEqual(verdict(none), { kind: "as-before" }, JSON.stringify(none));
	// One page: its own stamp (savedFirstStamp), one outcome or a list of one.
	assert.deepEqual(stampOf([unchanged, notHeld]), savedFirstStamp(unchanged));
	assert.deepEqual(verdict(saved), { kind: "stamped", stamp: savedFirstStamp(saved) });
	// Several: the save leads, whatever order the pages answered in.
	const missing = stampOf([notSaved, saved]);
	assert.equal(missing.note, "Saved editor session a onto the template first (version v2). Another page's editor session c was not saved first: x.");
	assert.deepEqual({ ...missing, note: "" }, { saved: true, current: false, sessionId: "c", onScreen: false, remedy: true, note: "" });
	assert.deepEqual(savedFirstFields(missing), {
		savedFirst: true,
		savedFirstReason: missing.note,
		savedCopyNote: "Rendered the template as last saved, so edits editor session c has not saved are not in it: render again once that page can save (each render saves it first), or render the session itself (editor_render_preview for a still, editor_export_video).",
	});
	const allIn = stampOf([unchanged, saved]);
	assert.equal(allIn.note, "Saved editor session a onto the template first (version v2). Editor session b had nothing unsaved. This render is the template as it was saved for it; a save is undone like any other, through the edit history it wrote.");
	assert.equal(allIn.current, true);
	assert.equal(stampOf([unchanged, { ...unchanged, sessionId: "f" }]).note, "Editor session b had nothing unsaved. Editor session f had nothing unsaved. The saved template rendered is their work as it stands; nothing was saved.");
});

test("how long a page is waited for: silent past its heartbeat, or in the background with nothing unsaved", () => {
	// The numbers: a 60 s heartbeat, 30 s late for a page on screen; Chrome's hidden-tab wake-up once a minute can put two heartbeats 120 s apart.
	assert.equal(SAVE_FIRST_VISIBLE_SILENCE_MS, 90_000);
	assert.equal(SAVE_FIRST_HIDDEN_SILENCE_MS, 150_000);
	assert.equal(SAVE_FIRST_QUIET_CLAIM_MS, 3_000);
	assert.equal(SAVE_FIRST_PRESENCE_MS, 180_000);
	assert.ok(SAVE_FIRST_HIDDEN_SILENCE_MS < SAVE_FIRST_PRESENCE_MS && SAVE_FIRST_QUIET_CLAIM_MS < SAVE_FIRST_CLAIM_MS);
	// On screen when last seen: probably gone past 90 s.
	assert.equal(holderSilent({ visible: true, seenAgoMs: 90_000 }), false);
	assert.equal(holderSilent({ visible: true, seenAgoMs: 90_001 }), true);
	// In the background, or not said (an older bundle): a throttled tab is still alive at 150 s.
	assert.equal(holderSilent({ visible: false, seenAgoMs: 120_000 }), false);
	assert.equal(holderSilent({ seenAgoMs: 150_000 }), false);
	assert.equal(holderSilent({ seenAgoMs: 174_000 }), true);
	assert.equal(holderSilent({ visible: true }), false, "not known: not silent");
	// Unhurried: silent, or in the background having said it had nothing unsaved. A page on screen never is until silent.
	assert.equal(holderUnhurried({ unsaved: false, visible: false, seenAgoMs: 20_000 }), true);
	assert.equal(holderUnhurried({ unsaved: false, seenAgoMs: 20_000 }), true);
	assert.equal(holderUnhurried({ unsaved: false, visible: true, seenAgoMs: 20_000 }), false);
	assert.equal(holderUnhurried({ unsaved: true, visible: false, seenAgoMs: 20_000 }), false);
	assert.equal(holderUnhurried({ visible: false, seenAgoMs: 20_000 }), false, "said nothing: may hold unsaved work");
	assert.equal(holderUnhurried({ unsaved: true, visible: true, seenAgoMs: 100_000 }), true);
	assert.equal(holderUnhurried({}), false);

	// What a page's last presence says, read off its row.
	const at = (agoMs: number) => new Date(1_000_000 - agoMs).toISOString();
	const [hidden, onScreenOld, quietOld] = sessionHolders({
		templateId: "tpl-a",
		now: 1_000_000,
		presence: [
			{ device_id: "dev_new", last_seen_at: at(40_000), capabilities: { heldTemplateId: "tpl-a", visible: false, unsaved: false } },
			// A bundle from before `unsaved`, with the editor on screen: sessionSaved is false there whatever it holds, so nothing is known.
			{ device_id: "dev_screen", last_seen_at: at(174_000), capabilities: { heldTemplateId: "tpl-a", editorOpen: true, sessionSaved: false } },
			// A bundle from before `unsaved`, off screen: sessionSaved says it.
			{ device_id: "dev_agent", last_seen_at: "not a time", capabilities: { heldTemplateId: "tpl-a", sessionSaved: true } },
		],
		sessions: [],
	});
	assert.deepEqual(hidden, { deviceId: "dev_new", sessionId: null, busy: false, onScreen: false, unsaved: false, visible: false, seenAgoMs: 40_000 });
	assert.deepEqual(onScreenOld, { deviceId: "dev_screen", sessionId: null, busy: false, onScreen: true, seenAgoMs: 174_000 });
	assert.deepEqual(quietOld, { deviceId: "dev_agent", sessionId: null, busy: false, onScreen: false, unsaved: false });

	// Given up at once when another page has answered with it saved; else within the quiet bound.
	const quietStep = (h: Parameters<typeof saveFirstStep>[0]["holder"], elapsedMs: number, settled = false) =>
		saveFirstStep({ row: { status: "pending" }, elapsedMs, claimed: false, holder: h, settled });
	assert.equal(quietStep(hidden, 500, true).kind, "give-up");
	assert.deepEqual(quietStep(hidden, 500), { kind: "wait", claimed: false });
	assert.equal(quietStep(hidden, SAVE_FIRST_QUIET_CLAIM_MS).kind, "give-up");
	assert.equal(quietStep(onScreenOld, 500, true).kind, "give-up", "silent for 174 s");
	// A page that may hold unsaved work gets the whole bound, settled or not.
	const alive = { sessionId: null, onScreen: true, visible: true, unsaved: false, seenAgoMs: 20_000 };
	assert.deepEqual(quietStep(alive, SAVE_FIRST_CLAIM_MS - 1, true), { kind: "wait", claimed: false });
	assert.equal(quietStep(alive, SAVE_FIRST_CLAIM_MS, true).kind, "give-up");
	// A page that took its save is waited for, whoever else saved.
	assert.deepEqual(saveFirstStep({ row: { status: "running" }, elapsedMs: 500, claimed: false, holder: hidden, settled: true }), { kind: "wait", claimed: true });

	// What is said of a page that did not answer, after its subject.
	const u = (over: Partial<Unanswered>): Unanswered => ({ unsaved: null, visible: null, seenAgoMs: null, silent: false, ...over });
	assert.equal(unansweredClause(u({ seenAgoMs: 174_000, silent: true }), "render"), "did not answer (last seen 3 min ago, probably closed or asleep), so any edits it had not saved are not in this render");
	assert.equal(unansweredClause(u({ unsaved: false, visible: false, seenAgoMs: 40_000 }), "run"), "did not answer (last seen 40 s ago, in the background), and had nothing unsaved then");
	assert.equal(unansweredClause(u({ unsaved: true, seenAgoMs: 20_000 }), "run"), "did not pick the save up within 15 s (busy with other work, set to Busy, or asleep in the background), and had unsaved edits when last seen, which are not in this run");
	assert.equal(unansweredClause(u({}), "render"), "did not pick the save up within 15 s (busy with other work, set to Busy, or asleep in the background), so any edits it had not saved are not in this render");
});

test("what the render says: saved first, nothing to save, or not saved and why", () => {
	const saved = savedFirstFields(savedFirstStamp({ kind: "saved", sessionId: "sess-a", onScreen: false, savedVersion: "v2" }));
	assert.equal(saved?.savedFirst, true);
	assert.match(String(saved?.savedFirstNote), /^Saved editor session sess-a onto the template first \(version v2\), so this render is its work as it stood/);
	assert.match(String(saved?.savedFirstNote), /undone like any other, through the edit history it wrote\.$/);
	const onScreen = savedFirstFields(savedFirstStamp({ kind: "unchanged", sessionId: null, onScreen: true }));
	assert.deepEqual(onScreen, {
		savedFirst: false,
		savedFirstNote: "The editor open on screen had nothing unsaved, so the saved template rendered is its work as it stands; nothing was saved.",
	});
	const late = savedFirstStamp({ kind: "not-saved", sessionId: "sess-a", onScreen: false, reason: "a Generate run is rendering.", remedy: true });
	const lateFields = savedFirstFields(late);
	assert.equal(lateFields?.savedFirst, false);
	assert.equal(lateFields?.savedFirstReason, "Editor session sess-a was not saved first: a Generate run is rendering.");
	assert.match(String(lateFields?.savedCopyNote), /edits editor session sess-a has not saved are not in it: render again once that page can save/);
	const readOnly = savedFirstFields(savedFirstStamp({ kind: "not-saved", sessionId: null, onScreen: false, reason: "x", remedy: false }));
	assert.match(String(readOnly?.savedCopyNote), /and cannot be: they are not on a template this account can save onto\.$/);
	// A stamp that is not one (a caller's, or from before): nothing said.
	for (const junk of [undefined, null, "saved", [], { saved: true }, { saved: true, current: true, note: "" }]) {
		assert.equal(savedFirstFields(junk), null, JSON.stringify(junk));
	}
	// A refusal of the render itself says why its session was not saved first.
	assert.equal(savedFirstRefusalNote(late), ` ${late.note}`);
	assert.equal(savedFirstRefusalNote(savedFirstStamp({ kind: "unchanged", sessionId: null, onScreen: false })), "");
	assert.equal(savedFirstRefusalNote(undefined), "");
	// The render's result keeps fromSaved and carries the stamp, with no registry read.
	assert.deepEqual(markRenderedFromSaved("template_render_image", { ok: true }, null, late), {
		ok: true,
		fromSaved: true,
		...lateFields,
	});
});

test("a save the template moved on from renders nothing, and says how to settle it", () => {
	const off = saveFirstConflictMessage("template_render_image", "tpl-a", { sessionId: "sess-a", onScreen: false, reason: "it was saved at 12:00." });
	assert.match(off, /^Nothing was rendered: editor session sess-a was to be saved onto template tpl-a first, and that save was refused because it was saved at 12:00\. Nothing was overwritten\./);
	assert.match(off, /editor_open \{ templateId: "tpl-a" \} loads the newer version/);
	assert.match(off, /editor_save_template \{ sessionId: "sess-a", asNew: true \} keeps the session's work as a new template/);
	assert.match(off, /editor_save_template \{ sessionId: "sess-a", templateId: "tpl-a", force: true \} overwrites the newer save\.$/);
	const on = saveFirstConflictMessage("template_render_video", "tpl-a", { sessionId: null, onScreen: true, reason: "x" });
	assert.match(on, /^Nothing was rendered: the editor open on screen was to be saved/);
	assert.match(on, /banner asking which copy to keep[\s\S]*call template_render_video again\.$/);
	assert.doesNotMatch(on, /force: true/);
});

// ─── The relay's half, against a fake database ──────────────────────────────

type Job = { id: string; tool: string; args: Record<string, unknown>; status: string; result?: unknown; error?: string | null };

function fakeDb(input: {
	presence: Record<string, unknown>[] | { error: string };
	sessions?: Record<string, unknown>[];
	/** Each poll of a job: move it on (a page claiming, answering). */
	onRead?: (job: Job, reads: number) => void;
	/** Whether the take-back finds the job still pending (a page may have taken it). */
	takeBackWins?: boolean;
	insertError?: string;
	/** pipeline_configs.generation_settings, for a Generate run. */
	pipeline?: unknown;
}) {
	const jobs: Job[] = [];
	const reads = new Map<string, number>();
	const updates: { patch: Record<string, unknown>; filters: unknown[] }[] = [];
	const client = {
		from(table: string) {
			const filters: unknown[] = [];
			let insertRow: Record<string, unknown> | null = null;
			let patch: Record<string, unknown> | null = null;
			const builder = {
				select: () => builder,
				eq: (column: string, value: unknown) => {
					filters.push(["eq", column, value]);
					return builder;
				},
				neq: (column: string, value: unknown) => {
					filters.push(["neq", column, value]);
					return builder;
				},
				is: () => builder,
				gte: () => builder,
				in: (column: string, values: unknown[]) => {
					filters.push(["in", column, values]);
					return builder;
				},
				insert: (row: Record<string, unknown>) => {
					insertRow = row;
					return builder;
				},
				update: (p: Record<string, unknown>) => {
					patch = p;
					return builder;
				},
				single: async () => {
					if (input.insertError) return { data: null, error: { message: input.insertError } };
					const row = insertRow as Record<string, unknown>;
					const job: Job = {
						id: `job-${jobs.length + 1}`,
						tool: String(row.tool),
						args: row.args as Record<string, unknown>,
						status: String(row.status),
					};
					jobs.push(job);
					return { data: { id: job.id }, error: null };
				},
				maybeSingle: async () => {
					if (table === "pipeline_configs") {
						return { data: input.pipeline === undefined ? null : { generation_settings: input.pipeline }, error: null };
					}
					const id = (filters.find((f) => (f as unknown[])[1] === "id") as unknown[])?.[2];
					const job = jobs.find((j) => j.id === id);
					if (patch) {
						updates.push({ patch, filters: [...filters] });
						if (!job || job.status !== "pending" || input.takeBackWins === false) return { data: null, error: null };
						job.status = String(patch.status);
						job.error = String(patch.error);
						return { data: { id: job.id }, error: null };
					}
					if (!job) return { data: null, error: null };
					const n = (reads.get(job.id) ?? 0) + 1;
					reads.set(job.id, n);
					input.onRead?.(job, n);
					return { data: { status: job.status, result: job.result, error: job.error ?? null }, error: null };
				},
				// biome-ignore lint/suspicious/noThenProperty: a Supabase query is awaited directly.
				then: (resolve: (value: unknown) => unknown) => {
					if (table === "device_sessions") {
						return Promise.resolve(
							Array.isArray(input.presence)
								? { data: input.presence, error: null }
								: { data: null, error: { message: input.presence.error } },
						).then(resolve);
					}
					reads.set(`${table}:read`, (reads.get(`${table}:read`) ?? 0) + 1);
					return Promise.resolve({ data: input.sessions ?? [], error: null }).then(resolve);
				},
			};
			return builder;
		},
	};
	return { client: client as never, jobs, updates, reads };
}

function clock() {
	let t = 1_000_000;
	const sleep = async (ms: number) => {
		t += ms;
	};
	return { now: () => t, sleep, elapsed: () => t - 1_000_000 };
}

const tabHolding = { device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-a" } };
const tabRow = { id: "sess-a", device_id: "dev_tab", status: "live" };

test("the relay saves the holding page first and waits for its answer", async () => {
	const time = clock();
	const db = fakeDb({
		presence: [tabHolding],
		sessions: [tabRow],
		onRead: (job, n) => {
			if (n === 1) job.status = "running";
			if (n === 3) {
				job.status = "done";
				job.result = { ok: true, outcome: "saved", templateId: "tpl-a", sessionId: "sess-a", onScreen: false, savedVersion: "v2" };
			}
		},
	});
	const outcome = await saveSessionHoldersFirst({
		supabase: db.client,
		userId: "user-1",
		templateId: "tpl-a",
		now: time.now,
		sleep: time.sleep,
	});
	assert.deepEqual(outcome, [{ kind: "saved", sessionId: "sess-a", onScreen: false, savedVersion: "v2" }]);
	assert.equal(db.jobs.length, 1);
	assert.equal(db.jobs[0].tool, SAVE_FOR_RENDER_TOOL);
	assert.deepEqual(db.jobs[0].args, { templateId: "tpl-a", __deviceId: "dev_tab", __sessionId: "sess-a" });
	assert.equal(db.updates.length, 0);
	assert.equal(time.elapsed(), 1_500);
});

test("a page that does not pick the save up is not waited for, and its save is taken back", async () => {
	const time = clock();
	const db = fakeDb({ presence: [tabHolding], sessions: [tabRow] });
	const outcome = await saveSessionHoldersFirst({
		supabase: db.client,
		userId: "user-1",
		templateId: "tpl-a",
		now: time.now,
		sleep: time.sleep,
	});
	assert.equal(outcome?.length, 1);
	assert.equal(outcome?.[0].kind, "not-saved");
	assert.match(JSON.stringify(outcome), /did not pick the save up within 15 s/);
	assert.equal(time.elapsed(), SAVE_FIRST_CLAIM_MS);
	assert.deepEqual(db.updates[0].patch.status, "error");
	assert.equal(db.updates[0].patch.error, SAVE_FIRST_SUPERSEDED);
	assert.deepEqual(db.updates[0].filters, [
		["eq", "id", "job-1"],
		["eq", "status", "pending"],
	]);
	assert.equal(db.jobs[0].status, "error");
	// The render then says why, with no session left unnamed.
	const verdict = saveFirstVerdict("template_render_image", "tpl-a", outcome);
	assert.equal(verdict.kind, "stamped");
});

test("a page that takes the save as it is taken back is waited for, within the bound", async () => {
	const time = clock();
	const db = fakeDb({
		presence: [tabHolding],
		sessions: [tabRow],
		takeBackWins: false,
		onRead: (job, n) => {
			if (n === 32) {
				job.status = "done";
				job.result = { ok: true, outcome: "unchanged", templateId: "tpl-a", sessionId: "sess-a", onScreen: false };
			}
		},
	});
	const outcome = await saveSessionHoldersFirst({
		supabase: db.client,
		userId: "user-1",
		templateId: "tpl-a",
		now: time.now,
		sleep: time.sleep,
	});
	assert.deepEqual(outcome, [{ kind: "unchanged", sessionId: "sess-a", onScreen: false }]);
	assert.equal(db.updates.length, 1);
	assert.equal(time.elapsed(), 16_000);
});

test("a save still running at the bound is left to land; the render does not wait for it", async () => {
	const time = clock();
	const db = fakeDb({
		presence: [tabHolding],
		sessions: [tabRow],
		onRead: (job) => {
			job.status = "running";
		},
	});
	const outcome = await saveSessionHoldersFirst({
		supabase: db.client,
		userId: "user-1",
		templateId: "tpl-a",
		now: time.now,
		sleep: time.sleep,
	});
	assert.match(JSON.stringify(outcome), /still running after 30 s/);
	assert.equal(time.elapsed(), SAVE_FIRST_DONE_MS);
	assert.equal(db.updates.length, 0);
});

test("a Busy page, a refused save, a queue failure and the asking page itself", async () => {
	const time = clock();
	const run = (db: ReturnType<typeof fakeDb>, skipDeviceId?: string) =>
		saveSessionHoldersFirst({
			supabase: db.client,
			userId: "user-1",
			templateId: "tpl-a",
			now: time.now,
			sleep: time.sleep,
			skipDeviceId,
		});
	// Busy runs no agent work: said at once, nothing queued.
	const busy = fakeDb({ presence: [{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-a", busy: true } }], sessions: [tabRow] });
	assert.deepEqual(await run(busy), [{ kind: "not-saved", sessionId: "sess-a", onScreen: false, reason: SAVE_FIRST_BUSY, remedy: true }]);
	assert.equal(busy.jobs.length, 0);
	// Two pages: one saved, one refused because the template moved on. Nothing renders.
	const two = fakeDb({
		presence: [tabHolding, { device_id: "dev_screen", capabilities: { heldTemplateId: "tpl-a", editorOpen: true } }],
		sessions: [tabRow],
		onRead: (job) => {
			job.status = "done";
			job.result =
				job.args.__deviceId === "dev_screen"
					? { ok: true, outcome: "conflict", templateId: "tpl-a", sessionId: null, onScreen: true, reason: "the template was saved elsewhere" }
					: { ok: true, outcome: "saved", templateId: "tpl-a", sessionId: "sess-a", onScreen: false, savedVersion: "v2" };
		},
	});
	const conflict = await run(two);
	assert.deepEqual(conflict?.map((o) => o.kind), ["saved", "conflict"]);
	assert.equal(saveFirstVerdict("template_render_image", "tpl-a", conflict).kind, "refused");
	// The job could not be queued: the render goes ahead, saying so.
	const broken = fakeDb({ presence: [tabHolding], sessions: [tabRow], insertError: "db down" });
	assert.match(JSON.stringify(await run(broken)), /its save could not be queued \(db down\)/);
	// The asking page saves its own session: it is not sent a save.
	const self = fakeDb({ presence: [tabHolding], sessions: [tabRow] });
	assert.equal(await run(self, "dev_tab"), null);
	assert.equal(self.jobs.length, 0);
	// No page holds it, or presence could not be read: the render goes ahead as before.
	assert.equal(await run(fakeDb({ presence: [{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-b" } }], sessions: [tabRow] })), null);
	assert.equal(await run(fakeDb({ presence: { error: "timeout" } })), null);
});

test("a closed tab still in presence: asked with the others, not waited for once another page saved, and said after the save", async () => {
	// 2026-11-20: a frozen tab, closed without its pagehide, last posted 174 s
	// before the run (inside the 180 s window); the page with the editor on
	// screen saved. The run waited 10.5 s on the closed tab and led with it.
	const time = clock();
	const seen = (agoMs: number) => new Date(1_000_000 - agoMs).toISOString();
	const closed = { device_id: "dev_closed", last_seen_at: seen(174_000), capabilities: { heldTemplateId: "tpl-a", editorOpen: true, sessionSaved: false } };
	const screen = { device_id: "dev_screen", last_seen_at: seen(20_000), capabilities: { heldTemplateId: "tpl-a", editorOpen: true, visible: true, unsaved: true } };
	const saving = (presence: Record<string, unknown>[], answerOn = 4) =>
		fakeDb({
			presence,
			sessions: [{ id: "sess-screen", device_id: "dev_screen", status: "live" }],
			onRead: (job, n) => {
				if (job.args.__deviceId !== "dev_screen") return;
				if (n === 1) job.status = "running";
				if (n === answerOn) {
					job.status = "done";
					job.result = { ok: true, outcome: "saved", templateId: "tpl-a", sessionId: "sess-screen", onScreen: true, savedVersion: "v9" };
				}
			},
		});
	const db = saving([closed, screen], 2);
	const outcomes = await saveSessionHoldersFirst({ supabase: db.client, userId: "user-1", templateId: "tpl-a", now: time.now, sleep: time.sleep });
	// Both asked at once; the closed tab's save taken back on the poll after the
	// other saved, before even SAVE_FIRST_QUIET_CLAIM_MS. (One fake clock for
	// both: each poll moves it 500 ms per page still waiting.)
	assert.deepEqual(db.jobs.map((j) => j.args.__deviceId), ["dev_closed", "dev_screen"]);
	assert.equal(db.jobs[0].status, "error");
	assert.equal(db.jobs[0].error, SAVE_FIRST_SUPERSEDED);
	assert.ok(time.elapsed() < SAVE_FIRST_QUIET_CLAIM_MS, `waited ${time.elapsed()} ms`);
	assert.deepEqual(outcomes?.map((o) => o.kind), ["not-saved", "saved"]);
	const verdict = saveFirstVerdict("template_render_video", "tpl-a", outcomes);
	const stamp = (verdict as Extract<typeof verdict, { kind: "stamped" }>).stamp;
	assert.equal(
		stamp.note,
		"Saved the editor open on screen (editor session sess-screen) onto the template first (version v9). Another page with it open in the editor did not answer (last seen 3 min ago, probably closed or asleep), so any edits it had not saved are not in this render. This render is the template as it was saved for it; a save is undone like any other, through the edit history it wrote.",
	);
	assert.equal(stamp.current, true, "nothing known to be missing: no 'render again'");
	assert.equal(stamp.remedy, undefined);
	assert.deepEqual(savedFirstFields(stamp), { savedFirst: true, savedFirstNote: stamp.note });

	// The same closed tab alone: given SAVE_FIRST_QUIET_CLAIM_MS, not 15 s, and nothing to render again for.
	const aloneTime = clock();
	const alone = await saveSessionHoldersFirst({ supabase: saving([closed]).client, userId: "user-1", templateId: "tpl-a", now: aloneTime.now, sleep: aloneTime.sleep });
	assert.equal(aloneTime.elapsed(), SAVE_FIRST_QUIET_CLAIM_MS);
	const aloneVerdict = saveFirstVerdict("template_render_video", "tpl-a", alone);
	const aloneStamp = (aloneVerdict as Extract<typeof aloneVerdict, { kind: "stamped" }>).stamp;
	assert.equal(aloneStamp.note, "The editor open on screen did not answer (last seen 3 min ago, probably closed or asleep), so any edits it had not saved are not in this render.");
	assert.equal(aloneStamp.current, true);

	// A page that said it had unsaved edits, and is alive, is waited for the whole bound whoever else saved; then the render says what is missing and how to get it.
	const agent = { device_id: "dev_agent", last_seen_at: seen(30_000), capabilities: { heldTemplateId: "tpl-a", visible: false, unsaved: true } };
	const busyTime = clock();
	const withWork = saving([agent, screen]);
	const both = await saveSessionHoldersFirst({ supabase: withWork.client, userId: "user-1", templateId: "tpl-a", now: busyTime.now, sleep: busyTime.sleep });
	assert.ok(busyTime.elapsed() >= SAVE_FIRST_CLAIM_MS, `waited ${busyTime.elapsed()} ms`);
	const bothVerdict = saveFirstVerdict("template_render_video", "tpl-a", both);
	const bothStamp = (bothVerdict as Extract<typeof bothVerdict, { kind: "stamped" }>).stamp;
	assert.equal(
		bothStamp.note,
		"Saved the editor open on screen (editor session sess-screen) onto the template first (version v9). Another page holding it did not pick the save up within 15 s (busy with other work, set to Busy, or asleep in the background), and had unsaved edits when last seen, which are not in this render.",
	);
	assert.equal(bothStamp.current, false);
	assert.equal(bothStamp.remedy, true);
	assert.match(String(savedFirstFields(bothStamp)?.savedCopyNote), /: render again once that page can save \(each render saves it first\)/);

	// A page in the background that said it had nothing unsaved: not waited for once the other saved.
	const quiet = { device_id: "dev_quiet", last_seen_at: seen(40_000), capabilities: { heldTemplateId: "tpl-a", visible: false, unsaved: false } };
	const quietTime = clock();
	const quietDb = saving([quiet, screen], 2);
	const quietOutcomes = await saveSessionHoldersFirst({ supabase: quietDb.client, userId: "user-1", templateId: "tpl-a", now: quietTime.now, sleep: quietTime.sleep });
	assert.ok(quietTime.elapsed() < SAVE_FIRST_QUIET_CLAIM_MS, `waited ${quietTime.elapsed()} ms`);
	const quietVerdict = saveFirstVerdict("template_render_video", "tpl-a", quietOutcomes);
	assert.match(
		(quietVerdict as Extract<typeof quietVerdict, { kind: "stamped" }>).stamp.note,
		/Another page holding it did not answer \(last seen 40 s ago, in the background\), and had nothing unsaved then\./,
	);

	// A conflict is as it was: nothing renders, whatever the closed tab did.
	const conflictDb = fakeDb({
		presence: [closed, screen],
		sessions: [],
		onRead: (job) => {
			if (job.args.__deviceId !== "dev_screen") return;
			job.status = "done";
			job.result = { ok: true, outcome: "conflict", templateId: "tpl-a", sessionId: null, onScreen: true, reason: "the template was saved elsewhere" };
		},
	});
	const conflictTime = clock();
	const refused = saveFirstVerdict(
		"template_render_video",
		"tpl-a",
		await saveSessionHoldersFirst({ supabase: conflictDb.client, userId: "user-1", templateId: "tpl-a", now: conflictTime.now, sleep: conflictTime.sleep }),
	);
	assert.equal(refused.kind, "refused");
	assert.match((refused as { message: string }).message, /^Nothing was rendered: the editor open on screen was to be saved onto template tpl-a first, and that save was refused because the template was saved elsewhere\. Nothing was overwritten\./);
});

// ─── The page's half ─────────────────────────────────────────────────────────

test("the page saves the session it holds of the template, and only that", async () => {
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { autoSaveManager } = await import("../packages/actioneditor-editor/services/auto-save");
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	const { saveHeldTemplateForRender } = await import("../packages/actioneditor-editor/services/save-for-render");
	const { TemplateConflictError } = await import("../lib/template/sync");
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://example.test/a.jpg" }, start: 0, length: 3 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	useProjectStore.getState().loadProject(shotstackToOpenReel(edit as never, { projectId: "tpl-r" }) as never);
	await useProjectStore.getState().initializeAutoSave().catch(() => {});
	realm.adoptEditorSession("sess-r", "tpl-r");
	const g = globalThis as Record<string, unknown>;
	const hadWindow = "window" in g;
	const priorWindow = g.window;
	try {
		// Another template's render: this page's session is not saved for it.
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-x" })).code, "not-held");
		// Nothing unsaved: nothing written (every save is a new version of the row).
		autoSaveManager.markProjectSaved();
		realm.noteSessionMatchesTemplate();
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" })).outcome, "unchanged");
		// An agent's edit marks the session; a person's edit is found by autosave's hash.
		realm.setActiveJobSession({ tool: "editor_add_text", sessionId: null });
		realm.setActiveJobSession(null);
		assert.equal(realm.sessionHasEdits(), true);
		await useProjectStore.getState().updateSettings({ frameRate: 24 } as never);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), true);
		// A Generate run has the store: not saved mid-run.
		useProjectStore.setState({ generationInProgress: true } as never);
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" })).code, "generating");
		useProjectStore.setState({ generationInProgress: false } as never);
		// Not knowing the version it loaded, it does not save over whatever is there.
		const unknown = await saveHeldTemplateForRender({ templateId: "tpl-r" });
		assert.equal(unknown.outcome, "failed");
		assert.match(String(unknown.reason), /does not know which version of the template its session loaded/);

		// The editor on screen saves with its own Save.
		const w: Record<string, unknown> = { __mediaEditorHostSave: async () => {} };
		g.window = w;
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" })).code, "read-only");
		w.__mediaEditorCanTagCurrent = true;
		realm.noteTemplateVersion("tpl-r", "v1");
		const stillLoading = await saveHeldTemplateForRender({ templateId: "tpl-r" });
		assert.equal(stillLoading.outcome, "failed");
		assert.match(String(stillLoading.reason), /did not save/);
		w.__mediaEditorHostSave = async () => {
			throw new TemplateConflictError("My template");
		};
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" })).outcome, "conflict");
		w.__mediaEditorHostSave = async () => {
			throw new Error("Could not upload a.jpg.");
		};
		assert.deepEqual(await saveHeldTemplateForRender({ templateId: "tpl-r" }), {
			ok: true,
			outcome: "failed",
			templateId: "tpl-r",
			sessionId: "sess-r",
			onScreen: true,
			reason: "Could not upload a.jpg",
		});
		const asked: unknown[] = [];
		w.__mediaEditorHostSave = async (arg: unknown) => {
			asked.push(arg);
			realm.noteTemplateVersion("tpl-r", "v2");
			autoSaveManager.markProjectSaved();
		};
		assert.deepEqual(await saveHeldTemplateForRender({ templateId: "tpl-r" }), {
			ok: true,
			outcome: "saved",
			templateId: "tpl-r",
			sessionId: "sess-r",
			onScreen: true,
			savedVersion: "v2",
		});
		// Saving to render files the template under no pipeline.
		assert.deepEqual(asked, [{ attach: false }]);
		// The Director's render of the template on screen saves it with no session row.
		realm.releaseEditorSession();
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" })).code, "not-held");
		assert.equal((await saveHeldTemplateForRender({ templateId: "tpl-r" }, { onScreen: true })).outcome, "unchanged");
	} finally {
		if (hadWindow) g.window = priorWindow;
		else delete g.window;
		realm.releaseEditorSession();
		autoSaveManager.stop();
	}
});

test("off screen, the page saves the way an agent's save does: over the version it loaded, never forced", () => {
	const page = read("packages/actioneditor-editor/services/save-for-render.ts");
	const offScreen = page.slice(page.indexOf('if (!getEditorHost().storage.account) return answer("failed"'));
	assert.match(
		offScreen,
		/saveProjectAsTemplate\(context, "", \{\s*templateId,\s*projectId: state\.project\.id,\s*preserveName: true,\s*expectedUpdatedAt: expected,\s*markSaved: true,\s*\}\)/,
	);
	assert.ok(!/force/.test(offScreen));
	// A refusal because only the row's fields moved is retried once over the new version.
	assert.match(offScreen, /if \(!\(err instanceof TemplateChangedError\)\) throw err;[\s\S]{0,300}const current = await versionIfOnlyRowFieldsChanged\(\{[\s\S]{0,200}if \(!current\) throw err;\s*await saveOver\(current\);/);
	assert.match(offScreen, /if \(err instanceof TemplateChangedError\) \{[\s\S]{0,200}return answer\("conflict"/);
	assert.match(
		offScreen,
		/if \(useProjectStore\.getState\(\)\.project\.id === state\.project\.id\) \{\s*noteHeldSessionTemplate\(templateId\);\s*noteSessionMatchesTemplate\(\);\s*\}\s*return answer\("saved", \{ savedVersion: version\(\) \}\);/,
	);
	// The checks come first, in this order. A row on the canvas counts as no change, and is said all the same.
	const order = ['skip("not-held")', 'skip("generating")', 'skip("row-preview")', 'answer("unchanged")', "if (onScreen) {"].map((s) => page.indexOf(s));
	assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), JSON.stringify(order));
});

test("the save is wired: relay-only, run in its page as no edit, before the render is placed", () => {
	// Not in tools/list.
	assert.ok(!ALL_TOOLS.some((t) => t.name === SAVE_FOR_RENDER_TOOL));
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /editor_save_for_render: async \(args\) => \(await import\("\.\/save-for-render"\)\)\.saveHeldTemplateForRender\(args\),/);
	const realm = read("packages/actioneditor-editor/services/editor-session-realm.ts");
	const doNotEdit = realm.slice(realm.indexOf("TOOLS_THAT_DO_NOT_EDIT"), realm.indexOf("]);", realm.indexOf("TOOLS_THAT_DO_NOT_EDIT")));
	assert.ok(doNotEdit.includes('"editor_save_for_render"'));
	const relay = read("lib/mcp/relay.ts");
	const dispatch = relay.slice(relay.indexOf("export async function dispatchBrowserJob("));
	const saveAt = dispatch.indexOf("opts = await saveTemplateSessionFirst(supabase, opts);");
	assert.ok(saveAt > 0 && saveAt < dispatch.indexOf("const idleMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;"));
	const step = relay.slice(relay.indexOf("async function saveTemplateSessionFirst("), relay.indexOf("async function templateSessionOnWorker("));
	assert.match(step, /if \(!TEMPLATE_LOADING_RENDER_TOOLS\.has\(opts\.tool\) \|\| opts\.args\?\.__savedFirst !== undefined\) return opts;/);
	assert.match(step, /if \(verdict\.kind === "refused"\) throw new McpToolError\(verdict\.message, 409\);/);
	assert.match(step, /return \{ \.\.\.opts, args: \{ \.\.\.opts\.args, __savedFirst: verdict\.stamp \} \};/);
	// The stamp is read wherever the result reaches the caller, with no registry read.
	assert.match(relay, /const stamp = args\?\.__savedFirst;\s*const open = stamp \? null : await templateSessionSurface\(/);
	// A refusal of the render itself says why the session was not saved first,
	// and why a tab asked to park its session did not.
	assert.match(relay, /const unsaved = `\$\{savedFirstRefusalNote\(opts\.args\?\.__savedFirst\)\}\$\{parking\.note\}`;/);
	assert.match(relay, /throw new McpToolError\(`\$\{noPageRefusal\(wait, "plan"\)\}\$\{unsaved\}`, 402\);/);
});

test("the in-app Director's render in its own tab saves the template's other pages first", () => {
	const director = read("lib/ai-director/run-mcp-tool.ts");
	assert.match(
		director,
		/const others = TEMPLATE_LOADING_RENDER_TOOLS\.has\(tool\) \? await saveOtherPagesFirst\(tool, args\) : \{ fields: \{\} \};\s*if \("refused" in others\) return \{ ok: false, summary: others\.refused, detail: others\.refused \};/,
	);
	assert.match(director, /fetch\("\/api\/mcp\/save-first", \{[\s\S]{0,200}body: JSON\.stringify\(\{ tool, templateId: args\.templateId, deviceId: getDeviceId\(\) \}\),/);
	const route = read("app/api/mcp/save-first/route.ts");
	assert.match(route, /if \(!userId\) return Response\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\);/);
	assert.match(route, /skipDeviceId: typeof body\?\.deviceId === "string" \? body\.deviceId : null,/);
	assert.match(route, /return Response\.json\(saveFirstVerdict\(tool, templateId, outcomes\)\);/);
});

test("the editor's Export saves the template as it starts, without waiting on the save", () => {
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(
		toolbar,
		/setExportState\(\{\s*isExporting: true,[\s\S]{0,160}\}\);\s*\/\/ [^\n]*\n\s*if \(!beyondDevice\) void saveWhenExportStarts\(t\);/,
	);
	const save = toolbar.slice(toolbar.indexOf("async function saveWhenExportStarts("), toolbar.indexOf("export const Toolbar"));
	// Only this account's own template, no Merge Data row previewed, something unsaved.
	assert.match(save, /if \(w\.__mediaEditorCanTagCurrent !== true \|\| typeof hostSave !== "function"\) return;/);
	assert.match(save, /if \(rowInTemplatesPlace\(\)\) return;/);
	assert.match(save, /if \(autoSaveManager\.hasUnsavedProjectChanges\(\) === false\) return;/);
	assert.match(save, /await hostSave\(\{ attach: false \}\);/);
	// A conflict is the banner's to say; any other failure is a warning, and the export goes on.
	assert.match(save, /if \(\(err as \{ name\?: unknown \} \| null\)\?\.name === "TemplateConflictError"\) return;\s*toast\.warning\(t\("exportRun\.exportingUnsaved"\)/);
	assert.match(read("lib/i18n/messages/en/toolbar.json"), /"exportingUnsaved": "Exporting without saving first"/);
});

// ─── The only tab holds another template's session: save it, park it, render ─

/** A tab's presence row as the page rule reads it (PAGE_RUNNER_COLUMNS), seen just now by clock(). */
const pageRow = (deviceId: string, capabilities: Record<string, unknown> = {}) => ({
	user_id: "user-1",
	device_id: deviceId,
	user_agent: "Mozilla/5.0 Chrome",
	last_seen_at: new Date(1_000_000 - 5_000).toISOString(),
	disconnected_at: null,
	capabilities,
	topic: null,
});
const holdingB = pageRow("dev_tab", { heldTemplateId: "tpl-b" });
const liveB = { id: "sess-b", device_id: "dev_tab", template_id: "tpl-b" };
const parkAnswer = (outcome: string, more: Record<string, unknown> = {}) => ({
	ok: true,
	outcome,
	templateId: "tpl-b",
	sessionId: "sess-b",
	onScreen: false,
	parked: false,
	...more,
});

function parkFor(db: ReturnType<typeof fakeDb>, time = clock(), args: Record<string, unknown> = { templateId: "tpl-a" }, tool = "template_render_video") {
	return parkSessionForRender({ supabase: db.client, userId: "user-1", tool, args, now: time.now, sleep: time.sleep });
}

test("the only tab holding another template's session saves it, parks it, and is free for the render", async () => {
	const time = clock();
	const db = fakeDb({
		presence: [holdingB],
		sessions: [liveB],
		onRead: (job, n) => {
			if (n === 1) job.status = "running";
			if (n === 2) {
				job.status = "done";
				job.result = parkAnswer("saved", { savedVersion: "v3", parked: true });
			}
		},
	});
	const outcome = await parkSessionForRender({
		supabase: db.client,
		userId: "user-1",
		tool: "template_render_video",
		args: { templateId: "tpl-a" },
		now: time.now,
		sleep: time.sleep,
	});
	assert.deepEqual(outcome, { kind: "parked", templateId: "tpl-b", sessionId: "sess-b", saved: true, savedVersion: "v3" });
	// One job: the save for render of the session's OWN template, with the park
	// asked, pinned to the tab and not to the session (a job pinned to the
	// session would hold its park back: parkHeldSession waits for those).
	assert.equal(db.jobs.length, 1);
	assert.equal(db.jobs[0].tool, SAVE_FOR_RENDER_TOOL);
	assert.deepEqual(db.jobs[0].args, { templateId: "tpl-b", [PARK_FOR_ARG]: "tpl-a", __deviceId: "dev_tab" });
	assert.deepEqual(db.jobs[0].args, parkForRenderArgs("tpl-b", "dev_tab", "tpl-a"));
	// What the render says it did, and how the session comes back.
	const stamp = parkedSessionStamp(outcome as Extract<typeof outcome, { kind: "parked" }>);
	assert.equal(stamp.sessionId, "sess-b");
	assert.equal(stamp.templateId, "tpl-b");
	assert.equal(stamp.saved, true);
	assert.match(
		stamp.note,
		/^The only tab that could take this render held editor session sess-b of template tpl-b, so its work was saved onto that template first \(version v3\) and the session parked, as a quiet session is\. The next editor_\* call with that sessionId wakes it from the saved template\. /,
	);
	assert.ok(stamp.note.endsWith(PARKED_UNDO_NOTE));
	// The wake puts the saved undo steps back (restoreSavedEditHistory, tested below).
	assert.equal(
		PARKED_UNDO_NOTE,
		"Its latest undo steps (up to 120, or 256 KB) were saved with the template, and the wake puts them back, so undo in that session goes on from where it was and its next save keeps them.",
	);
	// It rides the render's args as __parkedSession and comes back as parkedSession.
	assert.deepEqual(withParkedSession({ videoUrl: "v" }, JSON.parse(JSON.stringify(stamp))), { videoUrl: "v", parkedSession: stamp });
	assert.deepEqual(withParkedSession({ videoUrl: "v" }, undefined), { videoUrl: "v" });
	assert.equal(parkedSessionField({ templateId: "tpl-b", saved: true }), null);
});

test("nothing unsaved in that session: parked without a save", async () => {
	const db = fakeDb({
		presence: [pageRow("dev_tab", { heldTemplateId: "tpl-b", sessionSaved: true })],
		sessions: [liveB],
		onRead: (job) => {
			job.status = "done";
			job.result = parkAnswer("unchanged", { parked: true });
		},
	});
	const outcome = await parkFor(db);
	assert.deepEqual(outcome, { kind: "parked", templateId: "tpl-b", sessionId: "sess-b", saved: false, savedVersion: null });
	const stamp = parkedSessionStamp(outcome as Extract<typeof outcome, { kind: "parked" }>);
	assert.equal(stamp.saved, false);
	assert.match(stamp.note, /held editor session sess-b of template tpl-b, with nothing unsaved, so the session was parked without a save, as a quiet session is\./);
});

test("a park's answer, read defensively: parked only when the page says so", () => {
	const saved: SaveFirstOutcome = { kind: "saved", sessionId: "sess-b", onScreen: false, savedVersion: "v2" };
	assert.equal(parkOutcomeOf("tpl-b", saved, { parked: true }).kind, "parked");
	// A page from before the park answers a plain save: saved, not parked.
	assert.deepEqual(parkOutcomeOf("tpl-b", saved, { outcome: "saved" }), {
		kind: "not-parked",
		templateId: "tpl-b",
		sessionId: "sess-b",
		saved: true,
		reason: "that page did not say it parked it",
	});
	assert.deepEqual(parkOutcomeOf("tpl-b", { kind: "not-held", sessionId: null, onScreen: false }, null), {
		kind: "not-parked",
		templateId: "tpl-b",
		sessionId: null,
		saved: false,
		reason: SAVE_SKIP_REASONS["not-held"],
	});
});

test("a refused or failed save parks nothing, and the render goes elsewhere saying why", async () => {
	const answered = (result: Record<string, unknown>) =>
		fakeDb({
			presence: [holdingB],
			sessions: [liveB],
			onRead: (job) => {
				job.status = "done";
				job.result = result;
			},
		});
	// Saved elsewhere since the session loaded it: its save is refused, the session stays.
	const conflict = await parkFor(
		answered(parkAnswer("conflict", { reason: "the template was saved elsewhere at 2026-11-19T10:00:00Z (the user's editor or another session), after this session loaded it" })),
	);
	assert.deepEqual(conflict, {
		kind: "not-parked",
		templateId: "tpl-b",
		sessionId: "sess-b",
		saved: false,
		reason: "its save was refused because the template was saved elsewhere at 2026-11-19T10:00:00Z (the user's editor or another session), after this session loaded it",
	});
	assert.equal(
		notParkedNote(conflict as Extract<typeof conflict, { kind: "not-parked" }>),
		" Editor session sess-b of template tpl-b, in the tab that could otherwise take it, was not saved and parked to make room: its save was refused because the template was saved elsewhere at 2026-11-19T10:00:00Z (the user's editor or another session), after this session loaded it.",
	);
	// The save failed (an upload, the network).
	const failed = await parkFor(answered(parkAnswer("failed", { reason: "Could not upload a.jpg" })));
	assert.equal(failed?.kind, "not-parked");
	assert.match(String((failed as { reason: string }).reason), /its save failed: Could not upload a\.jpg/);
	// Saved, but the park itself did not happen (a call for that session was waiting, or the server did not record it).
	const why = "a call for that session was waiting, or the server did not record the park";
	const savedOnly = await parkFor(answered(parkAnswer("saved", { savedVersion: "v4", parkReason: why })));
	assert.deepEqual(savedOnly, { kind: "not-parked", templateId: "tpl-b", sessionId: "sess-b", saved: true, reason: why });
	assert.equal(
		notParkedNote(savedOnly as Extract<typeof savedOnly, { kind: "not-parked" }>),
		` Editor session sess-b of template tpl-b, in the tab that could otherwise take it, was saved onto it but not parked to make room: ${why}.`,
	);
	// A tab that never picks the job up is not waited for past the bound, and the job is taken back.
	const time = clock();
	const silent = fakeDb({ presence: [holdingB], sessions: [liveB] });
	const unanswered = await parkFor(silent, time);
	assert.equal(unanswered?.kind, "not-parked");
	// The session is named from the registry, though the job is not pinned to it.
	assert.equal(unanswered?.sessionId, "sess-b");
	assert.ok(!("__sessionId" in silent.jobs[0].args));
	assert.match(String((unanswered as { reason: string }).reason), /did not pick the save up within 15 s/);
	assert.equal(silent.jobs[0].status, "error");
	assert.equal(time.elapsed(), SAVE_FIRST_CLAIM_MS);
});

test("a Generate run or another job in that tab, a Busy tab or the editor on screen: nothing is parked", async () => {
	const answered = (result: Record<string, unknown>) =>
		fakeDb({
			presence: [holdingB],
			sessions: [liveB],
			onRead: (job) => {
				job.status = "done";
				job.result = result;
			},
		});
	// A run has the page's project store until it ends.
	const generating = await parkFor(answered(parkAnswer("skipped", { code: "generating", reason: SAVE_SKIP_REASONS.generating })));
	assert.deepEqual(generating, { kind: "not-parked", templateId: "tpl-b", sessionId: "sess-b", saved: false, reason: SAVE_SKIP_REASONS.generating });
	// Another relay job running in that page may be working on the session's project.
	const otherJob = await parkFor(answered(parkAnswer("skipped", { code: "other-job", reason: SAVE_SKIP_REASONS["other-job"] })));
	assert.deepEqual(otherJob, { kind: "not-parked", templateId: "tpl-b", sessionId: "sess-b", saved: false, reason: SAVE_SKIP_REASONS["other-job"] });
	// The page says the editor is on screen there after all.
	const onScreen = await parkFor(answered(parkAnswer("skipped", { code: "on-screen", reason: SAVE_SKIP_REASONS["on-screen"], onScreen: true })));
	assert.equal((onScreen as { reason: string }).reason, SAVE_SKIP_REASONS["on-screen"]);
	// Busy and the editor on screen are seen in presence: nothing is asked of them.
	for (const caps of [{ busy: true }, { editorOpen: true }]) {
		const db = fakeDb({ presence: [pageRow("dev_tab", { heldTemplateId: "tpl-b", ...caps })], sessions: [liveB] });
		assert.equal(await parkFor(db), null, JSON.stringify(caps));
		assert.equal(db.jobs.length, 0);
	}
	// Not a saved-template render, no template, or presence unread: nothing asked.
	for (const [tool, args] of [
		["editor_export_video", { templateId: "tpl-a" }],
		["template_render_video", {}],
	] as const) {
		const db = fakeDb({ presence: [holdingB], sessions: [liveB] });
		assert.equal(await parkFor(db, clock(), args, tool), null, tool);
		assert.equal(db.jobs.length, 0);
	}
	assert.equal(await parkFor(fakeDb({ presence: { error: "timeout" }, sessions: [liveB] })), null);
});

test("several such tabs: saved-as-they-stand first, the next when one does not park, at most MAX_PARK_ATTEMPTS", async () => {
	const presence = [
		pageRow("dev_b", { heldTemplateId: "tpl-b" }),
		pageRow("dev_c", { heldTemplateId: "tpl-c", sessionSaved: true }),
		pageRow("dev_d", { heldTemplateId: "tpl-d" }),
	];
	const sessions = [
		{ device_id: "dev_b", template_id: "tpl-b" },
		{ device_id: "dev_c", template_id: "tpl-c" },
		{ device_id: "dev_d", template_id: "tpl-d" },
	];
	const refuseAll = fakeDb({
		presence,
		sessions,
		onRead: (job) => {
			job.status = "done";
			job.result = { ...parkAnswer("conflict"), templateId: job.args.templateId, reason: "the template was saved elsewhere" };
		},
	});
	const last = await parkFor(refuseAll);
	assert.equal(last?.kind, "not-parked");
	assert.equal(MAX_PARK_ATTEMPTS, 2);
	assert.deepEqual(
		refuseAll.jobs.map((j) => j.args.__deviceId),
		["dev_c", "dev_b"],
	);
	const secondParks = fakeDb({
		presence,
		sessions,
		onRead: (job) => {
			job.status = "done";
			job.result =
				job.args.__deviceId === "dev_c"
					? { ...parkAnswer("skipped", { code: "other-job", reason: SAVE_SKIP_REASONS["other-job"] }), templateId: "tpl-c" }
					: { ...parkAnswer("saved", { savedVersion: "v9", parked: true }), templateId: "tpl-b" };
		},
	});
	assert.deepEqual(await parkFor(secondParks), { kind: "parked", templateId: "tpl-b", sessionId: "sess-b", saved: true, savedVersion: "v9" });
	assert.equal(secondParks.jobs.length, 2);
});

test("the page saves the session it holds of the other template, then parks it the way a quiet session parks", async () => {
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	const { parkHeldTemplateForRender, saveHeldTemplateForRender } = await import("../packages/actioneditor-editor/services/save-for-render");
	const { getEditorSessionMode, setEditorSessionMode } = await import("../lib/editor/session");
	const g = globalThis as Record<string, unknown>;
	const hadWindow = "window" in g;
	const priorWindow = g.window;
	const calls: string[] = [];
	const said = (outcome: SaveForRenderAnswer["outcome"], more: Partial<SaveForRenderAnswer> = {}): SaveForRenderAnswer => ({
		ok: true,
		outcome,
		templateId: "tpl-b",
		sessionId: "sess-b",
		onScreen: false,
		...more,
	});
	let running = 1;
	const hooks = (save: SaveForRenderAnswer, parks = true) => ({
		runningJobs: async () => running,
		save: async (args: Record<string, unknown>) => {
			calls.push(`save ${JSON.stringify(args)}`);
			return save;
		},
		park: async () => {
			calls.push("park");
			return parks;
		},
	});
	const args: Record<string, unknown> = parkForRenderArgs("tpl-b", "dev_tab", "tpl-a");
	realm.adoptEditorSession("sess-b", "tpl-b");
	realm.noteSessionProjectReady("Launch");
	try {
		// Saved, then parked: the page is free for the render.
		assert.deepEqual(await parkHeldTemplateForRender(args, hooks(said("saved", { savedVersion: "v3" }))), said("saved", { savedVersion: "v3", parked: true }));
		// The save is the save-for-render's own (version check, edit history, uploads settled), without the park's arg; the park after it.
		assert.deepEqual(calls, [`save ${JSON.stringify({ templateId: "tpl-b", __deviceId: "dev_tab" })}`, "park"]);
		// Nothing unsaved: parked without a save.
		assert.equal((await parkHeldTemplateForRender(args, hooks(said("unchanged")))).parked, true);
		// A refused or failed save parks nothing.
		calls.length = 0;
		for (const answer of [said("conflict", { reason: "the template was saved elsewhere" }), said("failed", { reason: "Could not upload a.jpg" })]) {
			const out = await parkHeldTemplateForRender(args, hooks(answer));
			assert.equal(out.outcome, answer.outcome);
			assert.equal(out.parked, false);
		}
		assert.ok(!calls.some((c) => c.startsWith("park")), calls.join("; "));
		// The park itself refused (an edit for that session waiting, hibernate failed).
		const notParked = await parkHeldTemplateForRender(args, hooks(said("saved", { savedVersion: "v4" }), false));
		assert.equal(notParked.parked, false);
		assert.equal(notParked.parkReason, "a call for that session was waiting, or the server did not record the park");
		// Another job running in this page: neither saved nor parked.
		running = 2;
		calls.length = 0;
		assert.equal((await parkHeldTemplateForRender(args, hooks(said("saved")))).code, "other-job");
		assert.deepEqual(calls, []);
		running = 1;
		// One that starts while it saves keeps the session.
		let asked = 0;
		const late = await parkHeldTemplateForRender(args, {
			...hooks(said("saved", { savedVersion: "v5" })),
			runningJobs: async () => {
				asked += 1;
				return asked === 1 ? 1 : 2;
			},
		});
		assert.equal(late.outcome, "saved");
		assert.equal(late.parked, false);
		assert.equal(late.parkReason, SAVE_SKIP_REASONS["other-job"]);
		// Not the session's template: not this page's to park.
		assert.equal((await parkHeldTemplateForRender({ ...args, templateId: "tpl-x" }, hooks(said("saved")))).code, "not-held");
		// A guest's page has no account to park it in.
		const priorMode = getEditorSessionMode();
		setEditorSessionMode("guest");
		calls.length = 0;
		try {
			assert.match(String((await parkHeldTemplateForRender(args, hooks(said("saved")))).parkReason), /no account to park it in/);
		} finally {
			setEditorSessionMode(priorMode);
		}
		// (An earlier deepEqual narrowed `calls` to never[].)
		assert.ok(!(calls as string[]).includes("park"), calls.join("; "));
		// The editor on screen is never parked, whatever it holds.
		g.window = { __mediaEditorHostSave: async () => {} };
		calls.length = 0;
		const screen = await parkHeldTemplateForRender(args, hooks(said("saved")));
		assert.equal(screen.code, "on-screen");
		assert.equal(screen.parked, false);
		assert.deepEqual(calls, []);
		// The relay's job reaches the park through the save-for-render handler.
		const viaHandler = await saveHeldTemplateForRender(args);
		assert.equal(viaHandler.code, "on-screen");
		assert.equal(viaHandler.parked, false);
		if (hadWindow) g.window = priorWindow;
		else delete g.window;
		// A session still loading its template is not saved or parked (it would file a blank canvas).
		realm.releaseEditorSession();
		realm.adoptEditorSession("sess-b", "tpl-b");
		const loading = await parkHeldTemplateForRender(args, hooks(said("saved")));
		assert.equal(loading.outcome, "failed");
		assert.match(String(loading.reason), /still loading its template/);
	} finally {
		if (hadWindow) g.window = priorWindow;
		else delete g.window;
		realm.releaseEditorSession();
	}
});

test("a woken session, or one reloaded for a render, gets its saved undo steps back and still reads as saved", async () => {
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const { adoptTemplateMetadata } = await import("../lib/ai-director/load-template-into-store");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { useShotstackMetadataStore } = await import("../packages/actioneditor-editor/stores/shotstack-metadata-store");
	const { serializeHistory, EDIT_HISTORY_MERGE_KEY } = await import("../packages/actioneditor-editor/stores/history-persistence");
	const { autoSaveManager } = await import("../packages/actioneditor-editor/services/auto-save");
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	const { restoreSavedEditHistory } = await import("../packages/actioneditor-editor/services/editor-session-load");
	const step = (clipId: string, timestamp: number) => ({ type: "text", action: "create", clipId, trackId: "t1", clipData: { id: clipId }, timestamp });
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://example.test/a.jpg" }, start: 0, length: 3 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [{ find: EDIT_HISTORY_MERGE_KEY, replace: serializeHistory([step("c1", 1_000), step("c2", 2_000)] as never) }],
	};
	// As the wake loads it (loadTemplateIntoStore): the metadata, then the project, marked loaded.
	const load = () => {
		const project = shotstackToOpenReel(edit as never, { projectId: "tpl-w" }) as { _shotstack?: unknown };
		adoptTemplateMetadata(useShotstackMetadataStore as never, project._shotstack, [EDIT_HISTORY_MERGE_KEY]);
		useProjectStore.getState().loadProject(project as never);
		autoSaveManager.markProjectLoaded();
	};
	const undoIds = () => useProjectStore.getState().clipUndoStack.map((e) => e.clipId);
	await useProjectStore.getState().initializeAutoSave().catch(() => {});
	try {
		load();
		// loadProject empties the stack: what a wake had before this fix.
		assert.deepEqual(undoIds(), []);
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		assert.equal(await restoreSavedEditHistory(), 2);
		assert.deepEqual(undoIds(), ["c1", "c2"]);
		// Not an edit: the session still reads as saved, and as not edited.
		assert.equal(autoSaveManager.hasUnsavedProjectChanges(), false);
		assert.equal(realm.sessionHasEdits(), false);
		// So the next save writes them with what follows, not only the newer steps.
		const next = [...useProjectStore.getState().clipUndoStack, step("c3", 3_000)];
		assert.deepEqual(
			(JSON.parse(serializeHistory(next as never)) as { clipId: string }[]).map((e) => e.clipId),
			["c1", "c2", "c3"],
		);
		// Steps recorded since the load stay on top.
		load();
		useProjectStore.getState().setClipUndoStack([step("k1", 5_000)] as never);
		assert.equal(await restoreSavedEditHistory(), 2);
		assert.deepEqual(undoIds(), ["c1", "c2", "k1"]);
		// No history saved with the template: the stack is left as it is.
		load();
		useShotstackMetadataStore.getState().updateMergeValue(EDIT_HISTORY_MERGE_KEY, "[]");
		assert.equal(await restoreSavedEditHistory(), 0);
		assert.deepEqual(undoIds(), []);
		// A Generate run's load is the run's: nothing is put back.
		load();
		useProjectStore.setState({ generationInProgress: true } as never);
		assert.equal(await restoreSavedEditHistory(), 0);
		assert.deepEqual(undoIds(), []);
	} finally {
		useProjectStore.setState({ generationInProgress: false } as never);
		autoSaveManager.stop();
	}
	// The wake restores it before any job of the session runs; the render reload in its session branch.
	const wake = read("packages/actioneditor-editor/services/editor-session-load.ts");
	const loadSession = wake.slice(wake.indexOf("export async function loadSessionTemplate("), wake.indexOf("export async function prepareSessionJob("));
	assert.match(loadSession, /\}\);\s*if \(opts\.isCancelled\?\.\(\)\) return;\s*\/\/ [^\n]*\n\s*await restoreSavedEditHistory\(\);/);
	assert.ok(loadSession.indexOf("await restoreSavedEditHistory();") < loadSession.indexOf("noteSessionProjectReady("));
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const reload = handlers.slice(handlers.indexOf("async function loadTemplateForRender("), handlers.indexOf("const templateAuthor: McpRelayHandler"));
	assert.match(reload, /const reloaded = held && !useProjectStore\.getState\(\)\.generationInProgress \? held\.sessionId : null;/);
	assert.match(reload, /if \(reloaded\) \{[^}]*await \(await import\("\.\/editor-session-load"\)\)\.restoreSavedEditHistory\(\);\s*\}/, "only a session's own reload");
});

test("the park is wired: after a free page and one holding the template saved, before a cloud editor", () => {
	const relay = read("lib/mcp/relay.ts");
	const dispatch = relay.slice(relay.indexOf("export async function dispatchBrowserJob("));
	const free = dispatch.indexOf("!(await waitForOnlineSession(supabase, opts.userId, 6, 1_000, {");
	const park = dispatch.indexOf("!(await parkedForRender(supabase, opts, parking))");
	const cloud = dispatch.indexOf("const onEditor = await enqueueOnBrowserEditor(supabase, opts, pageWaitSentence(wait));");
	assert.ok(free > 0 && park > free && cloud > park, JSON.stringify({ free, park, cloud }));
	assert.match(dispatch, /\}\)\) &&\s*!\(await parkedForRender\(supabase, opts, parking\)\)\s*\) \{/);
	// The parked-for render is queued as any render, for the freed tab, carrying the stamp.
	assert.match(
		dispatch,
		/\n\t\}\n\t\/\/ [^\n]*\n\tif \(parking\.stamp\) opts = \{ \.\.\.opts, args: \{ \.\.\.opts\.args, __parkedSession: parking\.stamp \} \};\n\n\tlet attempt = 0;/,
	);
	const step = relay.slice(relay.indexOf("async function parkedForRender("), relay.indexOf("async function templateSessionOnWorker("));
	assert.match(step, /if \(!TEMPLATE_LOADING_RENDER_TOOLS\.has\(opts\.tool\) \|\| !readArg\(opts\.args, "templateId"\)\) return false;/);
	assert.match(step, /parking\.note = notParkedNote\(outcome\);\s*return false;/);
	assert.match(step, /parking\.stamp = parkedSessionStamp\(outcome\);\s*return true;/);
	// The result says so wherever it reaches the caller.
	assert.match(relay, /return withParkedSession\(markRenderedFromSaved\(tool, result, open\?\.id \?\? null, stamp\), args\?\.__parkedSession\);/);
	// The page's handler: the park arg turns the save into save-and-park, never on the Director's on-screen save.
	const page = read("packages/actioneditor-editor/services/save-for-render.ts");
	assert.match(page, /if \(typeof args\[PARK_FOR_ARG\] === "string" && opts\.onScreen !== true\) return parkHeldTemplateForRender\(args\);/);
	assert.match(page, /const park = hooks\.park \?\? \(async \(\) => \(await import\("\.\/editor-session-idle"\)\)\.parkHeldSession\(\)\);/);
	assert.match(page, /\(await import\("\.\/mcp-relay-client"\)\)\.getMcpRelayActiveCount\(\)/);
});

// ─── The editor on screen showing another template ──────────────────────────

test("a render of one template saves the other one the editor on screen shows, without waiting, and never replaces it", async () => {
	assert.deepEqual(
		onScreenOtherHolders({
			templateId: "tpl-a",
			presence: [
				{ device_id: "dev_screen", capabilities: { editorOpen: true, heldTemplateId: "tpl-b" } },
				// The same page twice counts once.
				{ device_id: "dev_screen", capabilities: { editorOpen: true, heldTemplateId: "tpl-b" } },
				// Showing the template rendered: its own save-first step saves it.
				{ device_id: "dev_same", capabilities: { editorOpen: true, heldTemplateId: "tpl-a" } },
				// Busy runs no agent work.
				{ device_id: "dev_busy", capabilities: { editorOpen: true, busy: true, heldTemplateId: "tpl-c" } },
				// Off screen: parked when it is the only tab, not saved here.
				{ device_id: "dev_tab", capabilities: { heldTemplateId: "tpl-d" } },
				// The browser-wide row cannot be pinned.
				{ device_id: "pdev_1", capabilities: { editorOpen: true, heldTemplateId: "tpl-e" } },
				// Nothing saved as a template yet.
				{ device_id: "dev_blank", capabilities: { editorOpen: true } },
			],
		}),
		[{ templateId: "tpl-b", holder: { deviceId: "dev_screen", sessionId: null, busy: false, onScreen: true } }],
	);
	const time = clock();
	const db = fakeDb({
		presence: [{ device_id: "dev_screen", capabilities: { editorOpen: true, heldTemplateId: "tpl-b" } }],
		onRead: (job) => {
			job.status = "done";
			job.result = { ok: true, outcome: "saved", templateId: "tpl-b", sessionId: null, onScreen: true, savedVersion: "v2" };
		},
	});
	await saveOnScreenOthers({ supabase: db.client, userId: "user-1", templateId: "tpl-a", now: time.now, sleep: time.sleep });
	// The save for render of the template on screen (the host's Save), with no park asked.
	assert.deepEqual(
		db.jobs.map((j) => [j.tool, j.args]),
		[[SAVE_FOR_RENDER_TOOL, { templateId: "tpl-b", __deviceId: "dev_screen" }]],
	);
	// Never throws.
	await saveOnScreenOthers({ supabase: fakeDb({ presence: { error: "timeout" } }).client, userId: "user-1", templateId: "tpl-a" });
	// The relay starts it and does not wait for it; the render is routed as before.
	const relay = read("lib/mcp/relay.ts");
	const step = relay.slice(relay.indexOf("async function saveTemplateSessionFirst("), relay.indexOf("async function saveRunSessionsFirst("));
	assert.match(step, /\n\tvoid saveOnScreenOthers\(\{ supabase, userId: opts\.userId, templateId \}\);/);
	assert.ok(!relay.includes("await saveOnScreenOthers"));
	// The page saves on screen through the host and never parks there (the park arg is absent, and refused on screen anyway).
	assert.ok(!(PARK_FOR_ARG in db.jobs[0].args));
});

// ─── A Generate run saves the sessions of the templates it renders ──────────

const generateSettings = {
	bulkGenerate: {
		selectedGroupId: "g-1",
		groups: [
			{ id: "folder", name: "Launch", kind: "folder" },
			{
				id: "g-1",
				name: "Teaser",
				parentId: "folder",
				templatesByRatio: { "9:16": "tpl-m916", "16:9": "tpl-m169" },
				mergeData: {
					rows: [
						{ id: "r1", values: { name: "A" } },
						{ id: "r2", values: { name: "B" }, templatesByRatio: { "9:16": "tpl-fork" } },
					],
				},
			},
			{
				id: "g-2",
				name: "Cutdown",
				parentId: "folder",
				templatesByRatio: { "1:1": "tpl-g2" },
				mergeImports: [
					{ id: "imp-1", selected: true, data: { rows: [{ id: "r3", values: { name: "C" } }] } },
					{ id: "imp-2", selected: false, data: { rows: [{ id: "r4", values: { name: "D" }, templatesByRatio: { "1:1": "tpl-g2-fork" } }] } },
				],
			},
		],
	},
};

test("a Generate run's templates: the group's for each slot it renders, then the forks its rows name", () => {
	const ids = (args: Record<string, unknown>, tool = "generate_run", settings: unknown = generateSettings) => generateRunTemplateIds(tool, args, settings);
	const sorted = (list: string[]) => [...list].sort();
	// The selected group, or the one named: both ratios, then the row's fork.
	for (const args of [{}, { groupId: "g-1" }]) {
		const run = ids(args);
		assert.deepEqual(sorted(run.slice(0, 2)), ["tpl-m169", "tpl-m916"], JSON.stringify(args));
		assert.deepEqual(run.slice(2), ["tpl-fork"]);
	}
	// Named slots: that ratio's template and its forks only.
	assert.deepEqual(ids({ slots: [{ groupId: "g-1", ratioId: "9:16" }] }), ["tpl-m916", "tpl-fork"]);
	assert.deepEqual(ids({ slots: [{ groupId: "g-1", ratioId: "16:9" }] }), ["tpl-m169"]);
	// groupIds; rows from the selected imports, or from the imports named.
	assert.deepEqual(ids({ groupIds: ["g-2"] }), ["tpl-g2"]);
	assert.deepEqual(ids({ groupIds: ["g-2"], importIds: ["imp-2"] }), ["tpl-g2", "tpl-g2-fork"]);
	// A folder renders every video in it.
	assert.deepEqual(sorted(ids({ groupId: "folder" })), ["tpl-fork", "tpl-g2", "tpl-m169", "tpl-m916"]);
	// A CSV the call supplies brings its own rows: no forks. A page that imported one says so with true.
	assert.deepEqual(sorted(ids({ groupId: "g-1", csv: "name\nX" }, "generate_videos_from_csv")), ["tpl-m169", "tpl-m916"]);
	assert.deepEqual(sorted(ids({ groupId: "g-1", csv: true }, "generate_videos_from_csv")), ["tpl-m169", "tpl-m916"]);
	// A spreadsheet by address brings its own rows too.
	assert.deepEqual(sorted(ids({ groupId: "g-1", fileUrl: "https://f.test/a.xlsx" }, "generate_videos_from_csv")), ["tpl-m169", "tpl-m916"]);
	assert.deepEqual(ids({ groupId: "g-1", csv: true }).slice(2), ["tpl-fork"], "only a CSV run's rows are the CSV's");
	// An old pipeline's root template; none at all.
	assert.deepEqual(ids({}, "generate_run", { bulkGenerate: { templatesByRatio: { "9:16": "tpl-old" } } }), ["tpl-old"]);
	assert.deepEqual(ids({}, "generate_run", null), []);
	assert.deepEqual([...GENERATE_RUN_TOOLS].sort(), ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]);
});

test("a Generate run saves the session of every template it renders first, and a conflict on any stops it", async () => {
	const time = clock();
	const run = (db: ReturnType<typeof fakeDb>, args: Record<string, unknown> = { pipelineId: "pipe-1", groupId: "g-1" }) =>
		saveRunTemplatesFirst({ supabase: db.client, userId: "user-1", tool: "generate_run", args, now: time.now, sleep: time.sleep });
	const presence = [
		{ device_id: "dev_master", capabilities: { heldTemplateId: "tpl-m916" } },
		{ device_id: "dev_fork", capabilities: { heldTemplateId: "tpl-fork", editorOpen: true } },
		// A template the run does not render.
		{ device_id: "dev_other", capabilities: { heldTemplateId: "tpl-unrelated" } },
	];
	const sessions = [
		{ id: "sess-m", device_id: "dev_master", status: "live", template_id: "tpl-m916" },
		{ id: "sess-other", device_id: "dev_other", status: "live", template_id: "tpl-unrelated" },
	];
	const answers: Record<string, Record<string, unknown>> = {
		dev_master: { ok: true, outcome: "saved", templateId: "tpl-m916", sessionId: "sess-m", onScreen: false, savedVersion: "v7" },
		dev_fork: { ok: true, outcome: "unchanged", templateId: "tpl-fork", sessionId: null, onScreen: true },
	};
	const answering = () =>
		fakeDb({
			presence,
			sessions,
			pipeline: generateSettings,
			onRead: (job) => {
				job.status = "done";
				job.result = answers[String(job.args.__deviceId)];
			},
		});
	const db = answering();
	const outcomes = await run(db);
	assert.deepEqual(
		db.jobs.map((j) => j.args).sort((a, b) => String(a.templateId).localeCompare(String(b.templateId))),
		[
			{ templateId: "tpl-fork", __deviceId: "dev_fork" },
			{ templateId: "tpl-m916", __deviceId: "dev_master", __sessionId: "sess-m" },
		],
	);
	const verdict = runSaveFirstVerdict("generate_run", outcomes);
	assert.equal(verdict.kind, "stamped");
	const stamp = (verdict as Extract<typeof verdict, { kind: "stamped" }>).stamp;
	assert.equal(stamp.saved, true);
	assert.equal(stamp.current, true);
	assert.match(stamp.note, /Saved editor session sess-m onto template tpl-m916 first \(version v7\)\./);
	assert.match(stamp.note, /The editor open on screen \(template tpl-fork\) had nothing unsaved\./);
	assert.match(stamp.note, /The run renders those templates as their sessions held them when it was asked/);
	// The run's result says so (mcp_job_status and the quick result both read it).
	assert.deepEqual(withRunSavedFirst("generate_run", { jobId: "j" }, stamp), { jobId: "j", savedFirst: true, savedFirstNote: stamp.note });
	assert.deepEqual(withRunSavedFirst("template_render_video", { jobId: "j" }, stamp), { jobId: "j" });
	const { markSavedTemplateRender } = await import("../lib/mcp/relay");
	const noReads = { from: () => assert.fail("a Generate run's result reads nothing") } as never;
	assert.deepEqual(await markSavedTemplateRender(noReads, "user-1", "generate_run", { __savedFirst: stamp }, { jobId: "j" }), {
		jobId: "j",
		savedFirst: true,
		savedFirstNote: stamp.note,
	});
	// A conflict on any of them: not generated, with how to settle it.
	answers.dev_master = { ok: true, outcome: "conflict", templateId: "tpl-m916", sessionId: "sess-m", onScreen: false, reason: "the template was saved elsewhere after this session loaded it" };
	const refused = runSaveFirstVerdict("generate_run", await run(answering()));
	assert.equal(refused.kind, "refused");
	assert.match(
		(refused as Extract<typeof refused, { kind: "refused" }>).message,
		/^Not generated: editor session sess-m was to be saved onto template tpl-m916 first, and that save was refused because the template was saved elsewhere after this session loaded it\. Nothing was overwritten\. Settle it, then call generate_run again:/,
	);
	// A Busy page is not saved: the run goes ahead, saying so.
	const busy = await run(
		fakeDb({
			presence: [{ device_id: "dev_master", capabilities: { heldTemplateId: "tpl-m916", busy: true } }],
			sessions,
			pipeline: generateSettings,
		}),
	);
	const busyVerdict = runSaveFirstVerdict("generate_run", busy);
	assert.equal(busyVerdict.kind, "stamped");
	const busyStamp = (busyVerdict as Extract<typeof busyVerdict, { kind: "stamped" }>).stamp;
	assert.equal(busyStamp.current, false);
	assert.deepEqual(Object.keys(withRunSavedFirst("generate_videos_from_clips", { jobId: "j" }, busyStamp) as object), ["jobId", "savedFirst", "savedFirstReason"]);
	assert.match(busyStamp.note, /was not saved first: .*Busy/);
	// No page holds one, no pipeline named, or the pipeline is gone: as before, nothing asked.
	assert.equal(await run(fakeDb({ presence: [presence[2]], sessions, pipeline: generateSettings })), null);
	assert.equal(await run(fakeDb({ presence, sessions, pipeline: generateSettings }), { groupId: "g-1" }), null);
	assert.equal(await run(fakeDb({ presence, sessions })), null);
	assert.equal(runSaveFirstVerdict("generate_run", null).kind, "as-before");
});

test("a Generate run: a page that did not answer is said after the page that saved, and 'run again' only when work is missing", async () => {
	const { otherPagesMessage } = await import("../packages/actioneditor-editor/editor/generate/save-before-generate");
	const time = clock();
	const seen = (agoMs: number) => new Date(1_000_000 - agoMs).toISOString();
	// The incident's shape: the closed tab first in presence, then the editor on screen that saves.
	const presence = [
		{ device_id: "dev_closed", last_seen_at: seen(174_000), capabilities: { heldTemplateId: "tpl-m916", editorOpen: true, sessionSaved: false } },
		{ device_id: "dev_screen", last_seen_at: seen(10_000), capabilities: { heldTemplateId: "tpl-m916", editorOpen: true, visible: true, unsaved: true } },
	];
	const db = fakeDb({
		presence,
		sessions: [{ id: "sess-screen", device_id: "dev_screen", status: "live", template_id: "tpl-m916" }],
		pipeline: generateSettings,
		onRead: (job) => {
			if (job.args.__deviceId !== "dev_screen") return;
			job.status = "done";
			job.result = { ok: true, outcome: "saved", templateId: "tpl-m916", sessionId: "sess-screen", onScreen: true, savedVersion: "v12" };
		},
	});
	const outcomes = await saveRunTemplatesFirst({ supabase: db.client, userId: "user-1", tool: "generate_run", args: { pipelineId: "pipe-1", groupId: "g-1" }, now: time.now, sleep: time.sleep });
	assert.ok(time.elapsed() < SAVE_FIRST_QUIET_CLAIM_MS, `waited ${time.elapsed()} ms, not 15 s`);
	assert.deepEqual(outcomes?.map((o) => `${o.templateId}:${o.outcome.kind}`), ["tpl-m916:not-saved", "tpl-m916:saved"]);
	const verdict = runSaveFirstVerdict("generate_run", outcomes);
	const stamp = (verdict as Extract<typeof verdict, { kind: "stamped" }>).stamp;
	assert.equal(
		stamp.note,
		"Saved the editor open on screen (editor session sess-screen) onto template tpl-m916 first (version v12). Another page with template tpl-m916 open in the editor did not answer (last seen 3 min ago, probably closed or asleep), so any edits it had not saved are not in this run. The run renders those templates as saved for it; a save is undone like any other, through the edit history it wrote.",
	);
	assert.equal(stamp.current, true);
	assert.equal(stamp.remedy, undefined);
	assert.doesNotMatch(stamp.note, /run again|was not saved first/);
	assert.deepEqual(withRunSavedFirst("generate_run", { jobId: "j" }, stamp), { jobId: "j", savedFirst: true, savedFirstNote: stamp.note });
	// The Generate button's status line, from the route's answer.
	assert.deepEqual(otherPagesMessage({ ...verdict, outcomes }), {
		note: "Template tpl-m916 was saved first in another of your pages. Another page holding it did not answer (last seen 3 min ago, probably closed or asleep), so any edits it had not saved are not in this run.",
	});

	// Work known to be missing: said after the save, and only then "run again".
	const unanswered = (over: Partial<Unanswered>) => ({
		kind: "not-saved" as const,
		sessionId: null,
		onScreen: false,
		reason: "r",
		remedy: true,
		unanswered: { unsaved: true, visible: false, seenAgoMs: 30_000, silent: false, ...over },
	});
	const missing = runSaveFirstVerdict("generate_run", [
		{ templateId: "tpl-m916", outcome: unanswered({}) },
		{ templateId: "tpl-m916", outcome: { kind: "saved", sessionId: null, onScreen: true, savedVersion: null } },
		{ templateId: "tpl-fork", outcome: { kind: "unchanged", sessionId: null, onScreen: false } },
	]);
	const missingStamp = (missing as Extract<typeof missing, { kind: "stamped" }>).stamp;
	assert.equal(
		missingStamp.note,
		"Saved the editor open on screen onto template tpl-m916 first. Another page holding template tpl-m916 did not pick the save up within 15 s (busy with other work, set to Busy, or asleep in the background), and had unsaved edits when last seen, which are not in this run. The page holding it (template tpl-fork) had nothing unsaved. The run renders those templates as last saved, so edits not saved there are not in its videos; run again once those pages can save (each run saves them first).",
	);
	assert.equal(missingStamp.current, false);
	assert.equal(missingStamp.saved, true);
	assert.deepEqual(withRunSavedFirst("generate_run", { jobId: "j" }, missingStamp), { jobId: "j", savedFirst: true, savedFirstReason: missingStamp.note });
	assert.deepEqual(otherPagesMessage({ ...missing, outcomes: [{ templateId: "tpl-m916", outcome: unanswered({}) }, { templateId: "tpl-m916", outcome: { kind: "saved", sessionId: null, onScreen: true, savedVersion: null } }] }), {
		note: "Template tpl-m916 was saved first in another of your pages. Another page holding it did not pick the save up within 15 s (busy with other work, set to Busy, or asleep in the background), and had unsaved edits when last seen, which are not in this run.",
	});
	// Nobody answered for a template, and the page said it had nothing unsaved: said, no "run again".
	const quiet = runSaveFirstVerdict("generate_run", [{ templateId: "tpl-m916", outcome: unanswered({ unsaved: false, seenAgoMs: 40_000 }) }]);
	const quietStamp = (quiet as Extract<typeof quiet, { kind: "stamped" }>).stamp;
	assert.equal(
		quietStamp.note,
		"The page holding it (template tpl-m916) did not answer (last seen 40 s ago, in the background), and had nothing unsaved then. The run renders those templates as they stand; nothing was saved.",
	);
	assert.equal(quietStamp.current, true);
	assert.deepEqual(otherPagesMessage({ ...quiet, outcomes: [{ templateId: "tpl-m916", outcome: unanswered({ unsaved: false, seenAgoMs: 40_000 }) }] }), {
		note: "A page holding template tpl-m916 did not answer (last seen 40 s ago, in the background), and had nothing unsaved then.",
	});
});

test("a page on a HighLevel workflow machine is not asked to save: it takes only a workflow's own jobs", async () => {
	const onWorkflowMachine = (caps: Record<string, unknown>) => ({
		device_id: "dev_workflow",
		capabilities: { ...caps, instanceId: "wf-clore-editor-c-co1-ab12cd34" },
	});
	const time = clock();
	const deps = { userId: "user-1", now: time.now, sleep: time.sleep };
	const holding = fakeDb({ presence: [onWorkflowMachine({ heldTemplateId: "tpl-a" })], sessions: [{ ...tabRow, device_id: "dev_workflow" }] });
	assert.equal(await saveSessionHoldersFirst({ ...deps, supabase: holding.client, templateId: "tpl-a" }), null);
	const showing = fakeDb({ presence: [onWorkflowMachine({ editorOpen: true, heldTemplateId: "tpl-b" })] });
	await saveOnScreenOthers({ ...deps, supabase: showing.client, templateId: "tpl-a" });
	const run = fakeDb({ presence: [onWorkflowMachine({ heldTemplateId: "tpl-m916" })], pipeline: generateSettings });
	assert.equal(
		await saveRunTemplatesFirst({ ...deps, supabase: run.client, tool: "generate_run", args: { pipelineId: "pipe-1", groupId: "g-1" } }),
		null,
	);
	assert.deepEqual([holding.jobs, showing.jobs, run.jobs], [[], [], []]);
	assert.equal(time.elapsed(), 0);
	// The same page on any other box is asked.
	const box = fakeDb({ presence: [{ device_id: "dev_box", capabilities: { heldTemplateId: "tpl-a", instanceId: "clore-1" } }] });
	await saveSessionHoldersFirst({ ...deps, supabase: box.client, templateId: "tpl-a" });
	assert.equal(box.jobs.length, 1);
});

test("a Generate run saves at most MAX_RUN_SAVE_HOLDERS pages, across its templates", async () => {
	const time = clock();
	const templates = ["tpl-m916", "tpl-m169", "tpl-fork"];
	const presence = templates.flatMap((t) => [1, 2, 3].map((i) => ({ device_id: `dev_${t}_${i}`, capabilities: { heldTemplateId: t } })));
	const db = fakeDb({
		presence,
		sessions: [],
		pipeline: generateSettings,
		onRead: (job) => {
			job.status = "done";
			job.result = { ok: true, outcome: "unchanged", templateId: job.args.templateId, sessionId: null, onScreen: false };
		},
	});
	const outcomes = await saveRunTemplatesFirst({
		supabase: db.client,
		userId: "user-1",
		tool: "generate_run",
		args: { pipelineId: "pipe-1", groupId: "g-1" },
		now: time.now,
		sleep: time.sleep,
	});
	assert.equal(MAX_RUN_SAVE_HOLDERS, 6);
	assert.equal(db.jobs.length, MAX_RUN_SAVE_HOLDERS);
	assert.equal(outcomes?.length, MAX_RUN_SAVE_HOLDERS);
	assert.equal(runSaveFirstVerdict("generate_run", outcomes).kind, "stamped");
});

test("a Generate run is saved first on the server, before it is queued, for every caller", () => {
	const relay = read("lib/mcp/relay.ts");
	const step = relay.slice(relay.indexOf("async function saveTemplateSessionFirst("), relay.indexOf("async function templateSessionOnWorker("));
	assert.match(step, /if \(GENERATE_RUN_TOOLS\.has\(opts\.tool\) && opts\.args\?\.__savedFirst === undefined\) return saveRunSessionsFirst\(supabase, opts\);/);
	const run = relay.slice(relay.indexOf("async function saveRunSessionsFirst("), relay.indexOf("interface RenderParking"));
	assert.match(run, /const verdict = runSaveFirstVerdict\(opts\.tool, outcomes\);/);
	assert.match(run, /if \(verdict\.kind === "refused"\) throw new McpToolError\(verdict\.message, 409\);/);
	assert.match(run, /return \{ \.\.\.opts, args: \{ \.\.\.opts\.args, __savedFirst: verdict\.stamp \} \};/);
	// Its result: the quick one and mcp_job_status.
	assert.match(relay, /if \(!TEMPLATE_LOADING_RENDER_TOOLS\.has\(tool\)\) return withRunSavedFirst\(tool, result, args\?\.__savedFirst\);/);
	const jobs = read("lib/mcp/tools/jobs.ts");
	assert.match(jobs, /TEMPLATE_LOADING_RENDER_TOOLS\.has\(data\.tool\) \|\| GENERATE_RUN_TOOLS\.has\(data\.tool\)/);
});

// ─── A Generate run a page starts: the user's other pages save first ────────

test("a run a page starts: its templates are saved in the user's other pages, never that page, with the templates the page names", async () => {
	const time = clock();
	const page = { device_id: "dev_page", capabilities: { heldTemplateId: "tpl-m916", editorOpen: true } };
	const others = [
		{ device_id: "dev_master", capabilities: { heldTemplateId: "tpl-m916" } },
		// A template the page's settings assign that the saved ones do not yet.
		{ device_id: "dev_new", capabilities: { heldTemplateId: "tpl-new" } },
	];
	/** `pipeline` undefined: the pipeline's row is gone. */
	const answering = (presence: Record<string, unknown>[], pipeline: unknown) =>
		fakeDb({
			presence,
			sessions: [],
			pipeline,
			onRead: (job) => {
				job.status = "done";
				job.result = { ok: true, outcome: "unchanged", templateId: job.args.templateId, sessionId: null, onScreen: false };
			},
		});
	const run = (db: ReturnType<typeof fakeDb>, args: Record<string, unknown>, templateIds?: string[]) =>
		saveRunTemplatesFirst({
			supabase: db.client,
			userId: "user-1",
			tool: "generate_run",
			args,
			templateIds,
			skipDeviceId: "dev_page",
			now: time.now,
			sleep: time.sleep,
		});
	const asked = (db: ReturnType<typeof fakeDb>) => db.jobs.map((j) => `${j.args.templateId}@${j.args.__deviceId}`).sort();
	const db = answering([page, ...others], generateSettings);
	assert.equal((await run(db, { pipelineId: "pipe-1", groupId: "g-1" }, ["tpl-m916", "tpl-new"]))?.length, 2);
	assert.deepEqual(asked(db), ["tpl-m916@dev_master", "tpl-new@dev_new"]);
	// The pipeline gone, or none named: the page's own list still goes.
	const gone = answering([page, ...others], undefined);
	assert.ok(await run(gone, { pipelineId: "pipe-gone" }, ["tpl-new"]));
	assert.deepEqual(asked(gone), ["tpl-new@dev_new"]);
	const unnamed = answering([page, ...others], generateSettings);
	assert.ok(await run(unnamed, {}, ["tpl-new"]));
	assert.deepEqual(asked(unnamed), ["tpl-new@dev_new"]);
	// Only the page itself holds one: nothing asked.
	const alone = answering([page], generateSettings);
	assert.equal(await run(alone, { pipelineId: "pipe-1", groupId: "g-1" }, ["tpl-m916"]), null);
	assert.equal(alone.jobs.length, 0);
	// The relay's call is as it was: its args alone, and every page.
	const relayDb = answering([page, ...others], generateSettings);
	await saveRunTemplatesFirst({ supabase: relayDb.client, userId: "user-1", tool: "generate_run", args: { pipelineId: "pipe-1", groupId: "g-1" }, now: time.now, sleep: time.sleep });
	assert.deepEqual(asked(relayDb), ["tpl-m916@dev_master", "tpl-m916@dev_page"]);
});

test("the save-first route takes a Generate run's arguments, leaves the asking page out, and answers each page's outcome", () => {
	const route = read("app/api/mcp/save-first/route.ts");
	const at = route.indexOf("if (GENERATE_RUN_TOOLS.has(tool)) {");
	assert.ok(at > route.indexOf("if (!userId) return Response.json"), "signed in first");
	const generate = route.slice(at, route.indexOf("const templateId = "));
	assert.match(generate, /saveRunTemplatesFirst\(\{[\s\S]*?\n\t\t\ttemplateIds,\n\t\t\tskipDeviceId: typeof body\?\.deviceId === "string" \? body\.deviceId : null,/);
	assert.match(generate, /return Response\.json\(\{ \.\.\.runSaveFirstVerdict\(tool, outcomes\), outcomes: outcomes \?\? \[\] \}\);/);
	// Only what the templates follow from is read off the body.
	const args = route.slice(route.indexOf("function generateRunArgs("));
	assert.match(args, /for \(const key of \["pipelineId", "groupId"\]\)/);
	assert.match(args, /for \(const key of \["slots", "groupIds", "importIds"\]\)/);
	assert.match(args, /if \(body\.csv === true \|\| \(typeof body\.csv === "string" && body\.csv\.trim\(\)\)\) args\.csv = true;/);
});

test("a run a page starts asks the server for the user's other pages first, and says what came of it in the page's words", async () => {
	const { saveOtherPagesFirst, otherPagesMessage } = await import("../packages/actioneditor-editor/editor/generate/save-before-generate");
	const realm = await import("../packages/actioneditor-editor/services/editor-session-realm");
	const { setEditorSessionMode } = await import("../lib/editor/session");
	const calls: { url: string; body: Record<string, unknown> }[] = [];
	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
	let reply: () => Response | Promise<Response> = () => json({ kind: "as-before", outcomes: [] });
	const fetch = (async (url: unknown, init?: { body?: unknown }) => {
		calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
		return reply();
	}) as unknown as typeof globalThis.fetch;
	const run = { pipelineId: "pipe-1", groupId: "g-1", slots: [{ groupId: "g-1", ratioId: "9:16" }], importIds: ["imp-1"] };
	const statuses: string[] = [];
	const ask = () => saveOtherPagesFirst({ run, templateIds: ["tpl-m916"], fetch, onStatus: (m) => statuses.push(m) });

	// The run's arguments, the templates the page renders, and the page to leave out.
	assert.equal(await ask(), null);
	assert.equal(calls[0].url, "/api/mcp/save-first");
	const { deviceId, ...body } = calls[0].body;
	assert.match(String(deviceId), /^dev_/);
	assert.deepEqual(body, { tool: "generate_run", ...run, templateIds: ["tpl-m916"] });

	// A refusal stops the run, worded for the person at this page.
	const refused = (onScreen: boolean) => ({
		kind: "refused",
		message: "The agent's wording.",
		outcomes: [
			{ templateId: "tpl-m169", outcome: { kind: "saved", sessionId: null, onScreen: false, savedVersion: "v2" } },
			{ templateId: "tpl-m916", outcome: { kind: "conflict", sessionId: "sess-2", onScreen, reason: "the template was saved elsewhere after this editor loaded it." } },
		],
	});
	reply = () => json(refused(true));
	assert.deepEqual(await ask(), {
		stop: "Not generated: template tpl-m916 is open in the editor in another of your pages, and saving it there first was refused because the template was saved elsewhere after this editor loaded it. Nothing was overwritten. The editor there shows a banner asking which copy to keep; once that is settled, generate again.",
	});
	assert.match(
		(otherPagesMessage(refused(false)) as { stop: string }).stop,
		/^Not generated: template tpl-m916 is held by an agent's editor session \(sess-2\) in another of your pages, .*Nothing was overwritten\. Settle it, then generate again: editor_open loads the newer version into that session/,
	);
	assert.deepEqual(otherPagesMessage({ kind: "refused", message: "The agent's wording." }), { stop: "The agent's wording." });

	// A page that could not save: the run goes ahead, saying so. Saved, or nothing unsaved: nothing to say.
	reply = () =>
		json({
			kind: "stamped",
			stamp: { current: false, note: "The relay's note." },
			outcomes: [
				{ templateId: "tpl-m916", outcome: { kind: "not-saved", sessionId: null, onScreen: false, reason: SAVE_FIRST_BUSY, remedy: true } },
				{ templateId: "tpl-m169", outcome: { kind: "unchanged", sessionId: null, onScreen: true } },
			],
		});
	assert.deepEqual(await ask(), {
		note: `Template tpl-m916 was not saved first in another of your pages, so the run renders it as last saved: ${SAVE_FIRST_BUSY}.`,
	});
	const saved = { templateId: "tpl-m916", outcome: { kind: "saved", sessionId: null, onScreen: false, savedVersion: null } };
	assert.equal(otherPagesMessage({ kind: "stamped", stamp: { current: true, note: "n" }, outcomes: [saved] }), null);
	assert.equal(otherPagesMessage({ kind: "as-before", outcomes: [] }), null);
	assert.equal(otherPagesMessage(null), null);

	// Signed out as far as the server can tell, or nothing to look up: nothing asked, nothing to say.
	for (const status of [401, 400]) {
		reply = () => json({ error: "no" }, status);
		assert.equal(await ask(), null);
	}
	// The server failing or not answering: the run goes ahead, saying so.
	reply = () => json({ error: "boom" }, 500);
	assert.deepEqual(await ask(), {
		note: "Your other pages were not asked to save this run's templates first (the server answered 500), so the run renders them as last saved.",
	});
	reply = () => Promise.reject(Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }));
	assert.match((await ask() as { note: string }).note, /first \(the server did not answer within a minute\), so the run/);
	// A slow answer says what the run waits for; a quick one says nothing.
	assert.deepEqual(statuses, []);
	reply = () => new Promise((resolve) => setTimeout(() => resolve(json({ kind: "as-before", outcomes: [] })), 450));
	assert.equal(await ask(), null);
	assert.deepEqual(statuses, ["Saving this run's templates in your other pages first…"]);

	// A guest has no other page to reach; a run an agent's generate_* call queued here had them saved by the relay.
	reply = () => json({ kind: "as-before", outcomes: [] });
	const before = calls.length;
	setEditorSessionMode("guest");
	try {
		assert.equal(await ask(), null);
	} finally {
		setEditorSessionMode("account");
	}
	realm.setActiveJobSession({ tool: "generate_videos_from_csv", sessionId: null });
	try {
		assert.equal(await ask(), null);
	} finally {
		realm.setActiveJobSession(null);
	}
	assert.equal(calls.length, before, "neither asked");
	// Any other job running here is no reason not to ask.
	realm.setActiveJobSession({ tool: "editor_state", sessionId: null });
	try {
		await ask();
	} finally {
		realm.setActiveJobSession(null);
	}
	assert.equal(calls.length, before + 1);
});
