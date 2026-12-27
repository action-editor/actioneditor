/**
 * A clip or picture made on a person's Hugging Face studio by their own cloud machine goes in the
 * edit it was made for (lib/mcp/studio-session.ts). Before, no such job said which edit that was: the
 * machine ran it with no project and only answered with the file's address (2026-12-26).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { studioJobRunsBeside } from "../lib/fleet/own-machine-studio";
import type { EditorSession } from "../lib/mcp/editor-session";
import { editInProgress, studioResultIsPlaced, studioSessionStamps } from "../lib/mcp/studio-session";
import { fakeTables } from "./helpers/fake-tables";

const USER = "user-1";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

type Row = Record<string, unknown>;
const row = (id: string, over: Row = {}): Row => ({
	id,
	user_id: USER,
	template_id: `tpl-${id}`,
	surface: "worker",
	device_id: `dev-${id}`,
	instance_id: "hfspace-user-1",
	status: "live",
	mcp_client_id: null,
	last_edit_at: ago(1),
	last_seen_at: ago(1),
	...over,
});
const online = (...ids: string[]): Row[] => ids.map((id) => ({ user_id: USER, device_id: `dev-${id}`, disconnected_at: null, last_seen_at: ago(0) }));

function world(sessions: Row[], devices: Row[] = []) {
	const db = fakeTables({ editor_sessions: sessions, device_sessions: devices });
	return {
		db,
		stamps: (tool: string, args: Row, mcpClientId: string | null = null) =>
			studioSessionStamps({ supabase: db.client, userId: USER, mcpClientId, tool, args }),
		session: (id: string) => db.tables.editor_sessions.find((r) => r.id === id),
	};
}

test("a call that names its edit is run by the page that holds it", async () => {
	const w = world([row("a"), row("b")], online("a", "b"));
	for (const tool of ["editor_generate_image", "editor_compose_image", "editor_animate_image", "editor_animate_scene", "editor_interview"]) {
		const stamps = await w.stamps(tool, { sessionId: "b" });
		assert.deepEqual(stamps, { __sessionId: "b", __deviceId: "dev-b", __wakeTemplateId: "tpl-b" }, tool);
		assert.equal(studioJobRunsBeside(tool, { __ownMachineStudio: true, __runOn: "hf", ...stamps }), false, `${tool} takes its turn in the edit's page, which has the project open`);
	}
	await assert.rejects(w.stamps("editor_generate_image", { sessionId: "gone" }), /No open editor session gone/);
});

test("an animated picture goes in the edit this AI app is working on, without being told which", async () => {
	const w = world([row("mine", { mcp_client_id: "claude" }), row("other", { mcp_client_id: "cursor", last_edit_at: ago(0) })], online("mine", "other"));
	assert.equal((await w.stamps("editor_animate_image", {}, "claude"))?.__sessionId, "mine");
	// Asked not to place it, there is no edit to look for.
	assert.equal(await w.stamps("editor_animate_image", { add: false }, "claude"), null);
	// Another app with no edit of its own and two open: which one is a guess, so the clip is only saved.
	assert.equal(await w.stamps("editor_animate_image", {}, "zed"), null);
});

test("the only open edit is the one meant, while it is in use", async () => {
	assert.equal((await world([row("a")], online("a")).stamps("editor_animate_image", {}))?.__sessionId, "a");
	// Yesterday's edit is not what a new clip was made for.
	const old = world([row("a", { status: "hibernated", last_edit_at: ago(24 * 60), last_seen_at: ago(24 * 60) })]);
	assert.equal(await old.stamps("editor_animate_image", {}), null);
	assert.equal(old.session("a")?.status, "hibernated", "and it is not woken");
});

test("pictures, scenes and interviews are kept as files unless the call places them", async () => {
	const w = world([row("a")], online("a"));
	assert.equal(await w.stamps("editor_generate_image", {}), null);
	assert.equal(await w.stamps("editor_compose_image", { add: true }), null, "which has no such option");
	assert.equal((await w.stamps("editor_generate_image", { add: true }))?.__sessionId, "a");
	assert.equal(await w.stamps("editor_animate_scene", {}), null);
	assert.equal(await w.stamps("editor_interview", {}), null);
	assert.equal((await w.stamps("editor_animate_scene", { add: true }))?.__sessionId, "a");
	assert.equal((await w.stamps("editor_interview", { add: true }))?.__sessionId, "a");
	assert.equal(studioResultIsPlaced("editor_animate_image", {}), true);
	assert.equal(studioResultIsPlaced("studio_set_room", { add: true }), false);
});

test("an edit that was put away is opened again for the clip, from its saved template", async () => {
	const w = world([row("a", { status: "hibernated", last_edit_at: ago(3), last_seen_at: ago(3) })]);
	assert.deepEqual(await w.stamps("editor_animate_image", {}), { __sessionId: "a", __wakeTemplateId: "tpl-a" });
	assert.equal(w.session("a")?.status, "live");
	// Last held by a tab, which is closed: a page of the machine opens it.
	const tab = world([row("t", { surface: "tab" })], online("t"));
	assert.deepEqual(await tab.stamps("editor_animate_image", {}), { __sessionId: "t", __wakeTemplateId: "tpl-t" });
	// Open on a machine of the site's, which never gets this job: it is not pinned to that page.
	const site = world([row("b", { instance_id: "clore-8f0f90ca2c14" })], online("b"));
	assert.deepEqual(await site.stamps("editor_animate_image", {}), { __sessionId: "b", __wakeTemplateId: "tpl-b" });
});

test("a project that was never saved and is no longer open holds nothing to put a clip in", async () => {
	const unsaved = () => world([row("a", { template_id: null })]);
	assert.equal(await unsaved().stamps("editor_animate_image", {}), null);
	await assert.rejects(unsaved().stamps("editor_animate_image", { sessionId: "a" }), /call editor_begin again/);
	// Still open in the machine's page, it is as good as a saved one.
	const open = world([row("a", { template_id: null })], online("a"));
	assert.deepEqual(await open.stamps("editor_animate_image", {}), { __sessionId: "a", __deviceId: "dev-a" });
});

test("the newest of an app's own edits is the one in progress", () => {
	const s = (id: string, minutes: number, client: string | null) =>
		({ id, lastEditAt: ago(minutes), mcpClientId: client }) as EditorSession;
	const now = Date.now();
	assert.equal(editInProgress([s("old", 20, "c"), s("new", 2, "c"), s("x", 1, null)], "c", now)?.id, "new");
	assert.equal(editInProgress([s("x", 1, null), s("y", 2, null)], "c", now), null);
	assert.equal(editInProgress([], "c", now), null);
});

test("the relay puts the edit on the job it hands to the person's machine", () => {
	const relay = readFileSync("lib/mcp/relay.ts", "utf8");
	const fn = relay.slice(relay.indexOf("async function studioOnOwnMachine"), relay.indexOf("async function ownMachineAsk"));
	assert.match(fn, /const edit = generation\n\t\t\? await studioSessionStamps\(/);
	assert.match(fn, /args: \{ \.\.\.rest, \.\.\.edit, \[RUN_ON_ARG\]: "hf", \[OWN_MACHINE_STUDIO_ARG\]: true, __workerOnly: true \}/);
});
