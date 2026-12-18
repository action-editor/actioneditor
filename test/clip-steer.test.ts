import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	buildSteerLine,
	cleanSteerNote,
	parseSteerChoice,
	STEER_LINE_CAP,
	STEER_NOTE_CAP,
	type SteerListItem,
} from "../lib/inspiration/clip-steer";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import { accountListItemBodies, newLocalList, withItemNote, withPurpose, withVideoAdded } from "../lib/inspiration/local-research";
import { schemaColumn } from "./helpers/schema-sql";

const src = (p: string) => readFileSync(p, "utf8");

const video = (id: string, note: string | null = null): SteerListItem => ({
	id,
	kind: "video",
	platform: "youtube",
	handle: null,
	notes: note,
});
const person = (id: string, handle: string | null, name: string | null): SteerListItem => ({
	id,
	kind: "account",
	platform: "tiktok",
	handle,
	notes: name,
});

test("a list with nothing written on it steers nothing", () => {
	assert.equal(buildSteerLine({ name: "Saved", purpose: "", items: [video("v1"), person("p1", "chef.anna", "Anna")] }), "");
	// A person's notes are their name, never read as a video note.
	assert.equal(buildSteerLine({ name: "Saved", items: [person("p1", null, "Anna")] }), "");
});

test("the line carries the list's purpose, its videos' notes and its people", () => {
	const line = buildSteerLine({
		name: "Hooks to copy",
		purpose: "openings that grab in two seconds",
		items: [
			video("v1", "opens with the result, then explains"),
			video("v2", "  fast cuts,   one tip  "),
			person("p1", "@chef.anna", "Anna"),
			person("p2", null, "Ben"),
		],
	});
	assert.equal(
		line,
		'"Hooks to copy": openings that grab in two seconds. Saved videos: opens with the result, then explains; fast cuts, one tip. Creators to sound like: @chef.anna (tiktok), Ben (tiktok).',
	);
});

test("the line and the notes stay short enough for the small model", () => {
	assert.equal(cleanSteerNote("a".repeat(500)).length, STEER_NOTE_CAP);
	const items = Array.from({ length: 10 }, (_, i) => video(`v${i}`, "n".repeat(300)));
	const line = buildSteerLine({ name: "L", purpose: "p".repeat(300), items });
	assert.ok(line.length <= STEER_LINE_CAP);
	assert.ok(line.endsWith("…"));
});

test("a pipeline keeps the list as a setting, read defensively", () => {
	assert.deepEqual(parseSteerChoice({ where: "account", listId: "abc" }), { where: "account", listId: "abc" });
	assert.equal(parseSteerChoice({ where: "server", listId: "abc" }), null);
	assert.equal(parseSteerChoice({ where: "device", listId: "" }), null);
	assert.equal(parseSteerChoice("nope"), null);
	assert.deepEqual(normalizePipelineAgent({ steerList: { where: "account", listId: "L1" } }).steerList, {
		where: "account",
		listId: "L1",
	});
	assert.equal(normalizePipelineAgent({}).steerList, null);
});

test("a guest's list holds its own purpose and video notes, and they go with it to the account", () => {
	let list = newLocalList("Hooks", 1);
	const added = withVideoAdded(list, "https://www.youtube.com/watch?v=dQw4w9WgXcQ", 2);
	assert.ok(added.ok);
	list = added.ok ? added.row : list;
	const id = list.items[0].id;
	list = withPurpose(withItemNote(list, id, "  opens   with the result ", 3), "openings that grab", 4);
	assert.equal(list.purpose, "openings that grab");
	assert.equal(list.items[0].notes, "opens with the result");
	assert.equal(buildSteerLine(list), '"Hooks": openings that grab. Saved videos: opens with the result.');
	assert.deepEqual(accountListItemBodies(list, () => null), [
		{ kind: "video", url: list.items[0].canonical_url, notes: "opens with the result" },
	]);
	// The sign-up copy sends the purpose too.
	assert.match(src("packages/actioneditor-editor/editor/InspirationPanel.tsx"), /PATCH", \{ purpose: list\.purpose \}/);
});

test("signed-in lists keep their words in the database; guests' in this browser", () => {
	for (const p of ["app/api/inspiration/pin/route.ts", "app/api/inspiration/hints/route.ts", "lib/inspiration/clip-hints.ts"]) {
		assert.throws(() => readFileSync(p), p);
	}
	assert.equal(schemaColumn("inspiration_libraries", "purpose"), `"purpose" "text" DEFAULT ''::"text" NOT NULL`);
	const listRoute = src("app/api/inspiration/libraries/[id]/route.ts");
	assert.match(listRoute, /setLibraryPurpose\(supabase, \{ libraryId: id, userId: uid, purpose: body\.purpose \}\)/);
	assert.match(src("app/api/inspiration/libraries/[id]/items/route.ts"), /export async function PATCH\(/);
	assert.match(src("src/routes/api/inspiration/libraries/$id/items/index.ts"), /\["POST","PATCH","DELETE"\]/);
	const store = src("packages/actioneditor-editor/editor/clip-steer-store.ts");
	assert.doesNotMatch(store, /localStorage/);
	assert.match(store, /where === "device" \? deviceResearchStore : accountResearchStore/);
	const research = src("packages/actioneditor-editor/editor/research-store.ts");
	assert.match(research, /async setPurpose\(listId, purpose\) \{\n\t\tawait call\(/);
	assert.match(research, /async setPurpose\(listId, purpose\) \{\n\t\tunwrap\(await saveLocalList\(withPurpose/);
	const picker = src("packages/actioneditor-editor/editor/ClipSteerPicker.tsx");
	assert.match(picker, /const where = guest \|\| !getEditorHost\(\)\.libraries\.account \? "device" : "account";/);
	assert.doesNotMatch(picker, /fetch\(/);
	// The choice is the drawer's pipeline setting, saved with the rest.
	const drawer = src("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	assert.match(drawer, /onChange=\{\(next\) => onAgentChange\(\{ \.\.\.agent, steerList: next \}\)\}/);
	assert.match(drawer, /window\.addEventListener\(CLIP_STEER_SET_EVENT, take\)/);
});

test("every place that finds clip ideas reads the list the job names", () => {
	const panel = src("app/(workspace)/workspace/media/components/clip-ideas-panel.tsx");
	assert.doesNotMatch(panel, /\/api\/inspiration\//);
	assert.match(panel, /steerHint: steerHint \|\| undefined,/);
	const relay = src("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.equal((relay.match(/steerHint: steerHint \|\| undefined,/g) ?? []).length, 2);
	// The two direct paths, and the queued run on the page (stage 4b).
	assert.equal((relay.match(/steerLineForPipeline\([^)]*args\.steerList/g) ?? []).length, 3);
	// Jobs queued for a pipeline carry the list by reference.
	assert.match(src("lib/pipeline/agent/dispatch.ts"), /steerList: startAgent\.steerList/);
	assert.match(src("lib/pipeline/agent/continue-footage.ts"), /steerList: agent\.steerList/);
	// Until those jobs move to browser machines, the server-built prompt reads an account list too.
	assert.match(src("lib/clip/ideas-data.ts"), /accountSteerLine\(supabase, userId, steerList\)/);
	assert.match(src("lib/clip/ideas-run.ts"), /steerHint: mix\.steerHint,/);
	const detect = src("lib/clip/segment-detection-llm.ts");
	assert.doesNotMatch(detect, /formatHint|topicHint|This week's formats/);
	assert.match(detect, /The creator's chosen style/);
	assert.doesNotMatch(src("packages/actioneditor-editor/editor/ReviewQueueRail.tsx"), /inspiration\/hints/);
	assert.doesNotMatch(src("lib/mcp/tools/inspiration.ts"), /inspiration_library_pin/);
	const en = JSON.parse(src("lib/i18n/messages/en/research.json"));
	assert.equal(en.steer.label, "Steer with a list");
	assert.doesNotMatch(en.steer.keptHere + en.steer.whereItApplies, /this browser/);
	assert.equal(JSON.parse(src("lib/i18n/messages/en/clipIdeas.json")).panel?.pulseThisWeek, undefined);
});

test("the clip pick prompt carries the steer line, and is unchanged without one", async () => {
	const { buildClipPickPrompt } = await import("../lib/ai-director/clip-board");
	const window: Parameters<typeof buildClipPickPrompt>[0]["window"] = {
		lines: [{ index: 1, start: 0, end: 4, text: "We made forty percent a month.", startWordIdx: 0, endWordIdx: 6 }],
		first: 0,
		last: 0,
	};
	const base = { window, minSec: 15, maxSec: 60, maxClips: 3 };
	const line = '"Hooks": opens with the result, then explains.';
	assert.equal(buildClipPickPrompt({ ...base, steerHint: "" }), buildClipPickPrompt(base));
	assert.ok(buildClipPickPrompt({ ...base, steerHint: line }).includes(`STYLE THE CREATOR WANTS (prefer moments that can open this way): ${line}`));
});
