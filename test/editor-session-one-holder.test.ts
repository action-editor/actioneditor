/**
 * One copy per editor session.
 *
 * Traced on production 2026-12-19 (session 40853ce3): the visible tab opened a
 * template and took the voiceover, a hidden frame mounted for the same session a
 * second later, and the save six seconds after the voiceover was claimed by the
 * frame, which held the last save without the voice. The rerun voiceover went
 * back to the tab (a second voice track) and the delete to the frame ("No
 * track"). Whichever copy idled first then marked the session hibernated, so the
 * next call woke yet another copy.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backgroundRealmTabs } from "../lib/editor/tab-groups";
import { sessionHeldElsewhere } from "../lib/mcp/editor-session";
import {
	adoptEditorSession,
	isParkingSession,
	onSessionLetGo,
	releaseEditorSession,
	setSessionParking,
} from "../packages/actioneditor-editor/services/editor-session-realm";

type Row = Record<string, unknown> | null;

/** Just enough of the Supabase client for the two reads sessionHeldElsewhere makes. */
function fakeSupabase(session: Row, presence: Record<string, Row>) {
	return {
		from(table: string) {
			const filters: Record<string, unknown> = {};
			const chain = {
				select: () => chain,
				eq(col: string, value: unknown) {
					filters[col] = value;
					return chain;
				},
				async maybeSingle() {
					if (table === "editor_sessions") return { data: session, error: null };
					return { data: presence[String(filters.device_id)] ?? null, error: null };
				},
			};
			return chain;
		},
	} as never;
}

const fresh = { last_seen_at: new Date().toISOString(), disconnected_at: null };
const stale = { last_seen_at: new Date(Date.now() - 60 * 60_000).toISOString(), disconnected_at: null };
const gone = { last_seen_at: new Date().toISOString(), disconnected_at: new Date().toISOString() };

async function main() {
	const live = { status: "live", device_id: "dev_tab" };
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase(live, { dev_tab: fresh }), "u", "s", "dev_frame"),
		true,
		"a live holder with fresh presence keeps the session from a second copy",
	);
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase(live, { dev_tab: fresh }), "u", "s", "dev_tab"),
		false,
		"the holder itself may claim and park",
	);
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase(live, { dev_tab: stale }), "u", "s", "dev_frame"),
		false,
		"a holder that stopped heartbeating gives the session up",
	);
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase(live, { dev_tab: gone }), "u", "s", "dev_frame"),
		false,
		"a holder that said goodbye gives the session up",
	);
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase({ status: "hibernated", device_id: null }, {}), "u", "s", "dev_frame"),
		false,
		"a hibernated session goes to whichever copy wakes it",
	);
	assert.equal(
		await sessionHeldElsewhere(fakeSupabase({ status: "live", device_id: null }, {}), "u", "s", "dev_frame"),
		false,
		"a session being woken has no holder yet",
	);
	assert.equal(await sessionHeldElsewhere(fakeSupabase(live, { dev_tab: fresh }), "u", "s", ""), false, "an older page with no id keeps the old rule");

	// The host mounts no frame for a session another live realm holds.
	const opts = { activeKnown: true, activeSessionId: "a", visibleTemplateId: "tpl-a", maxLiveSessions: 4 };
	const tab = (sessionId: string, holderDeviceId: string | null, realmOnline = true) => ({
		sessionId,
		templateId: `tpl-${sessionId}`,
		status: "live",
		realmOnline,
		holderDeviceId,
	});
	const ids = (tabs: ReturnType<typeof tab>[], own?: Map<string, string>) =>
		backgroundRealmTabs(tabs, { ...opts, ownRealmIds: own }).map((t) => t.sessionId);
	assert.deepEqual(ids([tab("b", "dev_tab")]), [], "held by the visible tab (or another app tab): no second copy");
	assert.deepEqual(ids([tab("b", "dev_frame_b")], new Map([["b", "dev_frame_b"]])), ["b"], "this page's own frame keeps its slot");
	assert.deepEqual(ids([tab("b", "dev_tab", false)]), ["b"], "a holder that is gone leaves the session to a frame here");
	assert.deepEqual(ids([tab("b", null)]), ["b"], "a session being woken gets a frame");

	// While a realm parks a session it claims none of that session's jobs.
	setSessionParking("s1");
	assert.equal(isParkingSession("s1"), true);
	assert.equal(isParkingSession("s2"), false);
	assert.equal(isParkingSession(null), false);
	setSessionParking(null);
	assert.equal(isParkingSession("s1"), false);

	// A realm that stops holding a session says so, so the row stops naming it:
	// a tab that switched templates must not keep its old session from a frame.
	const letGo: string[] = [];
	const stop = onSessionLetGo((id) => letGo.push(id));
	adoptEditorSession("s1", "tpl-1");
	adoptEditorSession("s1", "tpl-1");
	assert.deepEqual(letGo, [], "adopting the same session again lets nothing go");
	adoptEditorSession("s2", "tpl-2");
	assert.deepEqual(letGo, ["s1"], "switching sessions lets the old one go");
	releaseEditorSession();
	assert.deepEqual(letGo, ["s1", "s2"], "releasing lets the held one go");
	releaseEditorSession();
	assert.deepEqual(letGo, ["s1", "s2"], "releasing nothing says nothing");
	stop();

	// Wiring that a unit test cannot reach.
	const relay = readFileSync("packages/actioneditor-editor/services/mcp-relay-client.ts", "utf8");
	const claim = readFileSync("app/api/mcp/jobs/route.ts", "utf8");
	assert.match(claim, /sessionHeldElsewhere\(supabase, userId, pinnedSession/, "the claim refuses a second copy");
	assert.match(claim, /reason: "held"/);
	const sessions = readFileSync("app/api/editor/sessions/route.ts", "utf8");
	assert.match(sessions, /reason: "not-holder"/, "only the holder hibernates a session");
	assert.match(sessions, /case "holder":/);
	assert.match(sessions, /case "release":[\s\S]{0,300}releaseEditorSessionHolder/, "a realm that let go is no longer named");
	const lib = readFileSync("lib/mcp/editor-session.ts", "utf8");
	assert.match(lib, /releaseEditorSessionHolder[\s\S]{0,600}\.eq\("device_id", deviceId\)/, "a release clears only its own name");
	assert.match(relay, /onSessionLetGo\(\(sessionId\) => \{\s*if \(!getEditorHost\(\)\.sync\.account\) return;/, "a guest's editor makes no release call");
	const tabs = readFileSync("packages/actioneditor-editor/services/editor-tabs.ts", "utf8");
	assert.match(tabs, /opts\.activate \? \{ deviceId: getDeviceId\(\) \}/, "the tab on screen is named as holder of what it opens");
	assert.match(relay, /isParkingSession\(jobSessionId\(job\.args\)\)/, "a parking realm leaves the session's jobs alone");
	const idle = readFileSync("packages/actioneditor-editor/services/editor-session-idle.ts", "utf8");
	const park = idle.slice(idle.indexOf("export async function parkHeldSession"));
	assert.ok(park.indexOf("setSessionParking(held.sessionId)") < park.indexOf("holdsSession(held.sessionId)"), "claims stop before the park looks at anything");
	assert.ok(park.indexOf("holdsSession(held.sessionId)") < park.indexOf("saveHeldSession(templateId)"), "a second copy never saves over the holder");
	assert.match(park, /finally \{\s*setSessionParking\(null\);/, "a park that stops lets the session's jobs through again");
	console.log("editor-session-one-holder: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
