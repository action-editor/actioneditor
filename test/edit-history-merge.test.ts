/**
 * A save never loses edit history, the saver's own or anyone else's.
 *
 * Every save writes its session's undo stack as the template's EDIT_HISTORY.
 * Two things made that lose steps:
 *  - a load that did not put the saved steps back on the undo stack before
 *    something could save (the editor host after its keying, an in-place
 *    switch, "load newer"), so the save wrote only the steps made since;
 *  - a save over a row that moved on ("Keep mine", editor_save_template's
 *    force, a save that names no version), which replaced the row's history
 *    with the saver's and dropped every step another session had saved.
 * Now every load puts the steps back in the same step as its loadProject, and
 * the template route merges every save of an edit: each step in the row the
 * saver never had is kept, marked superseded (a record, never undoable again),
 * while a step the saver had and undid stays gone. In time order.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.PUBLIC_SUPABASE_URL = "https://db.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test-key";

import {
	deserializeHistory,
	EDIT_HISTORY_MERGE_KEY,
	editHistoryEntries,
	historyBaseKeys,
	historyEntryKey,
	historyTrimNote,
	lastHistoryTrim,
	MAX_PERSISTED_ENTRY_BYTES,
	MAX_PERSISTED_HISTORY_BYTES,
	MAX_PERSISTED_HISTORY_ENTRIES,
	mergeHistoryOverRow,
	restoreEditHistory,
	SUPERSEDED_HISTORY_FIELD,
	serializeHistory,
	withEditHistoryJson,
} from "../packages/actioneditor-editor/stores/history-persistence";
import { historyBaseFor, noteHistoryBase, resetSyncedTemplates } from "../lib/template/sync";
import { TemplateChangedError } from "../lib/template/version";
import { readSource } from "./helpers/read-source";

const read = (path: string) => readFileSync(path, "utf8");

type Step = {
	type: string;
	action: string;
	clipId: string;
	trackId: string;
	clipData: unknown;
	timestamp?: number;
	beforeSnapshot?: unknown;
	afterSnapshot?: unknown;
	superseded?: boolean;
	groupId?: string;
};
const step = (clipId: string, timestamp?: number): Step => ({
	type: "text",
	action: "property-change",
	clipId,
	trackId: "t1",
	clipData: { id: clipId },
	beforeSnapshot: { id: clipId, v: 0 },
	afterSnapshot: { id: clipId, v: 1 },
	...(timestamp === undefined ? {} : { timestamp }),
});

// The saver loaded L1–L3, undid L3, then made S1 and S2. Another session that
// loaded the same row made O1 and O2 and saved first.
const L1 = step("L1", 1_000);
const L2 = step("L2", 2_000);
const L3 = step("L3", 3_000);
const O1 = step("O1", 4_000);
const S1 = step("S1", 5_000);
const O2 = step("O2", 6_000);
const S2 = step("S2", 7_000);

const editWith = (steps: Step[], text = "Title") => ({
	timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://media.test/a.png" }, start: 0, length: 3 }] }] },
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
	merge: [
		{ find: "HEADLINE", replace: text },
		{ find: EDIT_HISTORY_MERGE_KEY, replace: JSON.stringify(steps) },
	],
});
const stepsIn = (edit: unknown) => editHistoryEntries(edit) as unknown as Step[];
const ids = (steps: Step[]) => steps.map((s) => s.clipId);
const superseded = (steps: Step[]) => steps.filter((s) => s[SUPERSEDED_HISTORY_FIELD] === true).map((s) => s.clipId);
const inTime = (steps: Step[]) => steps.every((s, i) => i === 0 || (s.timestamp ?? 0) >= (steps[i - 1].timestamp ?? 0));

/** The invariant every save keeps: every other-session step there, the saver's undone one gone, by time. */
function assertKept(steps: Step[], opts: { mine: string[]; others: string[]; undone: string[] }) {
	for (const id of opts.others) assert.ok(ids(steps).includes(id), `another session's step ${id} is kept`);
	for (const id of opts.mine) assert.ok(ids(steps).includes(id), `the saver's step ${id} is written`);
	for (const id of opts.undone) assert.ok(!ids(steps).includes(id), `the saver's undone step ${id} does not come back`);
	assert.deepEqual(superseded(steps), opts.others, "the others' steps are records: superseded, never undoable here");
	assert.ok(inTime(steps), `in time order: ${ids(steps).join(", ")}`);
}

// ── The merge itself, for each kind of save ─────────────────────────────────

const base = historyBaseKeys(editWith([L1, L2, L3]));
const rowNow = editWith([L1, L2, L3, O1, O2], "Theirs");
const mine = editWith([L1, L2, S1, S2], "Mine");

test("a save over a row that moved on keeps every step another session saved, not the saver's undone one, in time order", () => {
	for (const [kind, versionChecked] of [
		["the banner's Keep mine (checked against the newer version)", true],
		["editor_save_template's force, and any save that names no version", false],
	] as const) {
		const merged = mergeHistoryOverRow({ outgoing: mine, row: rowNow, base, versionChecked });
		assert.ok(merged, kind);
		const steps = JSON.parse(merged.json) as Step[];
		assert.deepEqual(ids(steps), ["L1", "L2", "O1", "S1", "O2", "S2"], kind);
		assertKept(steps, { mine: ["L1", "L2", "S1", "S2"], others: ["O1", "O2"], undone: ["L3"] });
		assert.equal(merged.kept, 2);
		assert.equal(merged.superseded, 2);
	}
});

test("a save over the version it holds writes as sent, and a step superseded earlier is carried on", () => {
	// Nothing moved, or only the row's fields did (the banner's retry after a
	// rename): the row's steps are the ones the saver loaded, so nothing to keep.
	assert.equal(mergeHistoryOverRow({ outgoing: mine, row: editWith([L1, L2, L3]), base, versionChecked: true }), null);
	// A row holding records from an earlier merge: no session has them, so every save keeps them.
	const records = [L1, L2, L3, { ...O1, superseded: true }];
	const merged = mergeHistoryOverRow({ outgoing: mine, row: editWith(records), base, versionChecked: true });
	assert.ok(merged);
	const steps = JSON.parse(merged.json) as Step[];
	assertKept(steps, { mine: ["L1", "L2", "S1", "S2"], others: ["O1"], undone: ["L3"] });
	assert.equal(merged.superseded, 0, "already a record");
	// The same without a base (an older page): a checked save had every step in
	// the row it holds, so only the records are kept.
	const unbased = mergeHistoryOverRow({ outgoing: mine, row: editWith(records), base: null, versionChecked: true });
	assert.ok(unbased);
	assert.deepEqual(ids(JSON.parse(unbased.json) as Step[]), ["L1", "L2", "O1", "S1", "S2"]);
});

test("a save that names neither a version nor its steps keeps every step in the row it does not write", () => {
	// A page that never loaded this row (Save as onto another template, a
	// read-modify-write of the row's own edit): every step there is someone else's.
	const merged = mergeHistoryOverRow({ outgoing: mine, row: rowNow, base: null, versionChecked: false });
	assert.ok(merged);
	const steps = JSON.parse(merged.json) as Step[];
	assertKept(steps, { mine: ["L1", "L2", "S1", "S2"], others: ["L3", "O1", "O2"], undone: [] });
	// A read-modify-write that wrote the row's history as it read it keeps it whole.
	assert.equal(mergeHistoryOverRow({ outgoing: rowNow, row: rowNow, base: null, versionChecked: false }), null);
});

test("a step stored before steps carried a time keys the same on every read, so a merge never doubles it", () => {
	const legacy = step("legacy");
	const row = editWith([legacy, L1]);
	const outgoing = editWith([{ ...legacy, timestamp: 900 }, L1, S1]);
	// The saver had it (its load stamped it), and writes it stamped.
	const merged = mergeHistoryOverRow({ outgoing, row, base: historyBaseKeys(row), versionChecked: false });
	assert.equal(merged, null);
	assert.equal(historyEntryKey(legacy), historyEntryKey(JSON.parse(JSON.stringify(legacy))));
});

const pastCap = (n: number) => new RegExp(`${n} oldest past the ${MAX_PERSISTED_HISTORY_ENTRIES}-step cap`);

test("the caps still drop the oldest, and now say so", () => {
	assert.equal(MAX_PERSISTED_HISTORY_ENTRIES, 120);
	const many = Array.from({ length: MAX_PERSISTED_HISTORY_ENTRIES + 10 }, (_, i) => step(`m${i}`, 10_000 + i));
	const json = serializeHistory(many as never);
	assert.equal((JSON.parse(json) as Step[]).length, MAX_PERSISTED_HISTORY_ENTRIES);
	const trim = lastHistoryTrim();
	assert.equal(trim.overCount, 10);
	assert.match(historyTrimNote(trim) ?? "", pastCap(10));
	serializeHistory([L1] as never);
	assert.equal(historyTrimNote(lastHistoryTrim()), null, "nothing said when nothing is left out");
	// A merge that pushes the oldest past the cap says so too.
	const full = editWith(Array.from({ length: MAX_PERSISTED_HISTORY_ENTRIES }, (_, i) => step(`f${i}`, 10_000 + i)));
	const merged = mergeHistoryOverRow({ outgoing: full, row: editWith([O1]), base: [], versionChecked: false });
	assert.ok(merged);
	assert.match(historyTrimNote(merged.trim) ?? "", pastCap(1));
});

/** A step of about `bytes` serialized, as an ordinary edit is. */
const sized = (clipId: string, timestamp: number, bytes: number): Step => {
	const bare = JSON.stringify(step(clipId, timestamp)).length;
	const pad = "x".repeat(Math.max(0, Math.floor((bytes - bare - 30) / 3)));
	return { ...step(clipId, timestamp), clipData: { id: clipId, pad }, beforeSnapshot: { id: clipId, pad }, afterSnapshot: { id: clipId, pad } };
};

test("for ordinary editing the byte budget decides how many steps are saved, not the count", () => {
	// A mixed session's step averages 3.2–3.6 KB: 256 KB holds 69–81 of them.
	const mixed = Array.from({ length: 150 }, (_, i) => sized(`x${i}`, 30_000 + i, 3_400));
	const kept = (JSON.parse(serializeHistory(mixed as never)) as Step[]).map((s) => s.clipId);
	assert.ok(kept.length >= 69 && kept.length <= 81, `kept ${kept.length}`);
	assert.deepEqual(kept, ids(mixed.slice(-kept.length)), "the newest, in order");
	const trim = lastHistoryTrim();
	assert.equal(trim.overCount, 150 - MAX_PERSISTED_HISTORY_ENTRIES);
	assert.equal(trim.overBytes, MAX_PERSISTED_HISTORY_ENTRIES - kept.length, "the budget, not the count, left the rest out");
	// A run of small steps (text edits at ~1.5 KB) reaches the count first.
	const small = Array.from({ length: 150 }, (_, i) => sized(`s${i}`, 40_000 + i, 1_500));
	assert.equal((JSON.parse(serializeHistory(small as never)) as Step[]).length, MAX_PERSISTED_HISTORY_ENTRIES);
	assert.equal(lastHistoryTrim().overBytes, 0);
});

test("the entries that undo as one are saved all or not at all", () => {
	const saved = (stack: Step[]) => (JSON.parse(serializeHistory(stack as never)) as Step[]).map((s) => s.clipId);
	// A Look change on many graphics is one step of many entries.
	const look = Array.from({ length: MAX_PERSISTED_HISTORY_ENTRIES - 5 }, (_, i) => ({ ...step(`g${i}`, 60_000 + i), groupId: "look" }));
	const later = Array.from({ length: 10 }, (_, i) => step(`l${i}`, 70_000 + i));
	assert.deepEqual(saved([L1, ...look, L2]), ids([L1, ...look, L2]), "it fits");
	assert.deepEqual(saved([L1, ...look, ...later]), ids(later), "the cap cuts into it");
	const trim = lastHistoryTrim();
	assert.equal(trim.kept, later.length);
	assert.equal(trim.kept + trim.overBytes + trim.overCount, 1 + look.length + later.length);
	assert.match(historyTrimNote(trim) ?? "", /keeps 10 steps/);
	const drawing = { ...sized("drawing", 80_001, MAX_PERSISTED_ENTRY_BYTES + 3_000), groupId: "two" };
	assert.deepEqual(saved([L1, { ...step("frame", 80_000), groupId: "two" }, drawing, L2]), ["L1", "L2"], "one of its entries is too large");
});

test("the budget is found in one pass, with the result the drop-and-reserialize loop gave", () => {
	// The loop it replaced: the newest within the count, then the oldest dropped until it fits.
	const loop = (stack: Step[]) => {
		const persistable = stack.filter((e) => JSON.stringify(e).length <= MAX_PERSISTED_ENTRY_BYTES);
		let capped = persistable.slice(-MAX_PERSISTED_HISTORY_ENTRIES);
		let json = JSON.stringify(capped);
		while (capped.length > 0 && json.length > MAX_PERSISTED_HISTORY_BYTES) {
			capped = capped.slice(1);
			json = JSON.stringify(capped);
		}
		return json;
	};
	let seedValue = 7;
	const random = () => {
		seedValue = (seedValue * 1_103_515_245 + 12_345) % 2_147_483_648;
		return seedValue / 2_147_483_648;
	};
	for (let run = 0; run < 25; run++) {
		const length = Math.floor(random() * 200);
		const stack = Array.from({ length }, (_, i) => sized(`r${run}-${i}`, 50_000 + i, Math.floor(200 + random() * random() * 80_000)));
		assert.equal(serializeHistory(stack as never), loop(stack), `run ${run}: ${length} steps`);
		const trim = lastHistoryTrim();
		const written = (JSON.parse(loop(stack)) as Step[]).length;
		const fits = stack.filter((e) => JSON.stringify(e).length <= MAX_PERSISTED_ENTRY_BYTES).length;
		assert.equal(trim.kept, written);
		assert.equal(trim.kept + trim.overBytes + trim.overCount + trim.oversized.length, length);
		assert.equal(trim.oversized.length, length - fits);
	}
});

test("a save from a page that writes no history keeps every step in the row", () => {
	// A tab still on a build from before saves wrote EDIT_HISTORY again (or a
	// writer that rebuilt the edit) sends no field at all. Checked against the row
	// it holds, it was taken to have had every step and wiped them.
	const unaware = { ...editWith([]), merge: [{ find: "HEADLINE", replace: "Old tab" }] };
	for (const [base, versionChecked] of [
		[null, true],
		[null, false],
		[historyBaseKeys(rowNow), true],
	] as const) {
		const merged = mergeHistoryOverRow({ outgoing: unaware, row: rowNow, base, versionChecked });
		assert.ok(merged);
		const steps = JSON.parse(merged.json) as Step[];
		assert.deepEqual(ids(steps), ["L1", "L2", "L3", "O1", "O2"], "every step, in order");
		assert.deepEqual(superseded(steps), ids(steps), "as records: the project written does not hold their effects");
	}
	// An empty history is a history: a page whose stack is empty says so.
	assert.deepEqual(
		ids(JSON.parse(mergeHistoryOverRow({ outgoing: editWith([]), row: rowNow, base: null, versionChecked: false })?.json ?? "[]")),
		["L1", "L2", "L3", "O1", "O2"],
	);
	assert.equal(mergeHistoryOverRow({ outgoing: editWith([]), row: rowNow, base: historyBaseKeys(rowNow), versionChecked: true }), null);
});

test("a save writes the history at all: the export keeps EDIT_HISTORY though no clip names it", async () => {
	// From 2026-08-24 the export's token scan dropped every merge entry no clip
	// names unless it was plumbing, and EDIT_HISTORY was not: every save, the
	// editor's and the agent's, wrote no history.
	const [{ openReelToShotstack, shotstackToOpenReel }, { isMetadataMergeKey }, { extractMergeKeys, publicMergeKeys }] =
		await Promise.all([
			import("../lib/template/converter"),
			import("../lib/bulk-generate/merge-keys"),
			import("../lib/bulk-generate/combine"),
		]);
	const log = console.log;
	console.log = () => {};
	try {
		const project = shotstackToOpenReel(editWith([L1, L2]) as never, { projectName: "t", projectId: "t" });
		const saved = openReelToShotstack(project as never) as unknown as { merge?: Array<{ find: string }> };
		assert.deepEqual(ids(stepsIn(saved)), ["L1", "L2"]);
		assert.equal(saved.merge?.filter((m) => m.find === EDIT_HISTORY_MERGE_KEY).length, 1, "once");
		assert.ok(!saved.merge?.some((m) => m.find === "HEADLINE"), "a field no clip names still goes, as before");
		assert.ok(isMetadataMergeKey(EDIT_HISTORY_MERGE_KEY), "reserved: a rename cannot take it");
		assert.ok(!publicMergeKeys(extractMergeKeys(saved as never)).includes(EDIT_HISTORY_MERGE_KEY), "and not a Generate column");
	} finally {
		console.log = log;
	}
});

test("a generated video does not take its template's undo steps", async () => {
	const { combineTemplatesForRow } = await import("../lib/bulk-generate/combine");
	const edits = new Map([["t1", editWith([L1, L2])]]);
	const slides = [{ id: "s1", templateId: "t1", track: 0, startTime: 0, minDuration: 3 }] as never;
	const combined = combineTemplatesForRow(slides, edits as never, { HEADLINE: "Row" });
	const keys = (combined.merge ?? []).map((m) => m.find);
	assert.ok(!keys.includes(EDIT_HISTORY_MERGE_KEY), `not sent to the render: ${keys.join(", ")}`);
	assert.equal(combined.merge?.find((m) => m.find === "HEADLINE")?.replace, "Row", "the row's values still go");
	// Nothing else changes: the same template without a history combines the same.
	const ext = { find: "__OPENREEL_EXT__", replace: JSON.stringify({ v: 1, textClips: { a: { letterSpacing: 2 } } }) };
	const withExt = (steps: Step[] | null) => {
		const edit = editWith(steps ?? []);
		const merge = steps ? [...edit.merge, ext] : [edit.merge[0], ext];
		return new Map([["t1", { ...edit, merge }]]);
	};
	const a = combineTemplatesForRow(slides, withExt([L1, L2]) as never, { HEADLINE: "Row" });
	const b = combineTemplatesForRow(slides, withExt(null) as never, { HEADLINE: "Row" });
	assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
	assert.equal(a.merge?.find((m) => m.find === "__OPENREEL_EXT__")?.replace, ext.replace, "the extensions go as before");
});

test("a ShotStack render is sent without the template's undo steps, and with everything else as before", async () => {
	const [{ normalizeEditForRender }, { renderShotStack }] = await Promise.all([
		import("../integrations/shotstack/normalize"),
		import("../integrations/shotstack"),
	]);
	const ext = { find: "__OPENREEL_EXT__", replace: JSON.stringify({ v: 1, masks: [{ id: "m" }] }) };
	const stored = { ...editWith([L1, L2]), merge: [...editWith([L1, L2]).merge, ext] };
	const bare = { ...stored, merge: stored.merge.filter((m) => m.find !== EDIT_HISTORY_MERGE_KEY) };
	const body = normalizeEditForRender(structuredClone(stored));
	assert.deepEqual(body, normalizeEditForRender(structuredClone(bare)), "the same request as a template with no history");
	assert.deepEqual(
		(body.merge as Array<{ find: string }>).map((m) => m.find),
		["HEADLINE", "__OPENREEL_EXT__"],
	);
	assert.equal((body.merge as Array<{ find: string; replace: string }>)[1].replace, ext.replace, "the extensions go byte for byte");
	assert.equal(stepsIn(stored).length, 2, "the stored edit keeps them");
	// Spelled as a hand-written template might.
	const lower = normalizeEditForRender({ merge: [{ find: " edit_history ", replace: "[]" }] });
	assert.deepEqual(lower.merge, []);
	// What reaches ShotStack's API.
	const realFetch = globalThis.fetch;
	let posted: { merge?: Array<{ find: string }> } | null = null;
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		posted = JSON.parse(String(init?.body));
		return new Response(JSON.stringify({ response: { id: "r1", owner: "o", status: "queued" } }), { status: 200 });
	}) as typeof fetch;
	try {
		await renderShotStack({ edit: structuredClone(stored), apiKey: "test-key", env: "stage" });
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.ok(posted);
	assert.deepEqual((posted as { merge?: Array<{ find: string }> }).merge?.map((m) => m.find), ["HEADLINE", "__OPENREEL_EXT__"]);
});

// ── The route: every save of an edit, through patchTemplateForUser ──────

const USER = "user-1";
const TPL = "tpl-history";
const T1 = "2026-11-19T10:00:00.000Z";
const T2 = "2026-11-19T10:05:00.000Z";
const T3 = "2026-11-19T10:06:00.000Z";

type Row = { id: string; user_id: string; name: string; edit: unknown; updated_at: string; is_builtin: boolean };
const db = {
	row: null as Row | null,
	patches: [] as Array<{ updatedAtFilter: string | null; body: Record<string, unknown> }>,
	/** Runs before a conditional write is matched: another save landing in between. */
	beforeWrite: null as null | ((row: Row) => void),
	/** The JSON-path read of the merge fields fails. */
	failMergeRead: false,
};

function project(row: Row, select: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const raw of select.split(",")) {
		const item = raw.trim();
		const json = /^(\w+):edit->merge$/.exec(item);
		if (json) out[json[1]] = (row.edit as { merge?: unknown } | null)?.merge ?? null;
		else out[item] = (row as unknown as Record<string, unknown>)[item] ?? null;
	}
	return out;
}

/** PostgREST for the one table the route writes, and the templates API the editor calls. */
async function fakeNetwork(input: unknown, init?: RequestInit): Promise<Response> {
	const request = input instanceof Request ? input : null;
	const href = request ? request.url : String(input);
	const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
	const json = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	if (href.startsWith("https://db.test/rest/v1/")) {
		const url = new URL(href);
		const table = url.pathname.split("/").pop();
		if (table !== "shotstack_templates") return json([]);
		const row = db.row;
		const eq = (key: string) => url.searchParams.get(key)?.replace(/^eq\./, "") ?? null;
		const select = url.searchParams.get("select") ?? "*";
		const mine = row && eq("id") === row.id && (eq("user_id") ?? row.user_id) === row.user_id;
		if (method === "GET") {
			if (db.failMergeRead && select.includes("edit->merge")) return json({ message: "bad select" }, 400);
			return json(mine && row ? [project(row, select)] : []);
		}
		if (method === "PATCH") {
			const body = JSON.parse(String(init?.body ?? (request ? await request.clone().text() : "{}")));
			const updatedAtFilter = eq("updated_at");
			db.patches.push({ updatedAtFilter, body });
			if (row && db.beforeWrite) {
				const hook = db.beforeWrite;
				db.beforeWrite = null;
				hook(row);
			}
			const none = () => json({ code: "PGRST116", details: "The result contains 0 rows", message: "JSON object requested, multiple (or no) rows returned" }, 406);
			if (!mine || !row) return none();
			if (updatedAtFilter && new Date(updatedAtFilter).getTime() !== new Date(row.updated_at).getTime()) return none();
			Object.assign(row, body);
			return json(project(row, select));
		}
		return json([]);
	}
	const api = /\/api\/editor\/shotstack-templates\/([^/?]+)/.exec(href);
	if (api) {
		const { patchTemplateForUser, templatePatchErrorBody } = await import("../lib/editor/template-routes");
		if (method === "PATCH") {
			const res = await patchTemplateForUser(USER, decodeURIComponent(api[1]), JSON.parse(String(init?.body)));
			return res.ok ? json(res.data) : json(templatePatchErrorBody(res), res.status);
		}
		return db.row ? json(db.row) : json({ error: "Not found" }, 404);
	}
	return new Response("not here", { status: 404 });
}

async function withNetwork<T>(run: () => Promise<T>): Promise<T> {
	const realFetch = globalThis.fetch;
	globalThis.fetch = fakeNetwork as typeof fetch;
	const logged = { log: console.log, info: console.info, warn: console.warn };
	const warnings: string[] = [];
	console.log = console.info = () => {};
	console.warn = (...args: unknown[]) => {
		warnings.push(args.map(String).join(" "));
	};
	try {
		return await run();
	} finally {
		Object.assign(console, logged);
		globalThis.fetch = realFetch;
		lastWarnings = warnings;
	}
}
let lastWarnings: string[] = [];

const seed = (steps: Step[], updatedAt = T1, text = "Title") => {
	db.row = { id: TPL, user_id: USER, name: "History", edit: editWith(steps, text), updated_at: updatedAt, is_builtin: false };
	db.patches = [];
	db.beforeWrite = null;
	db.failMergeRead = false;
};
/** Another session's save lands on the row. */
const otherSessionSaves = (steps: Step[], updatedAt: string) => {
	assert.ok(db.row);
	db.row.edit = withEditHistoryJson(db.row.edit, JSON.stringify(steps));
	db.row.updated_at = updatedAt;
};
const rowSteps = () => stepsIn(db.row?.edit);

test("the route merges a Keep mine, a force save and a save with no version, and refuses a stale one untouched", async () => {
	const { patchTemplateForUser } = await import("../lib/editor/template-routes");
	for (const [kind, body] of [
		["Keep mine: over the newer version, with the steps it had", { edit: mine, expected_updated_at: T2, history_base: base }],
		["force: no version, with the steps it had", { edit: mine, history_base: base }],
	] as const) {
		seed([L1, L2, L3, O1, O2], T2, "Theirs");
		const res = await withNetwork(() => patchTemplateForUser(USER, TPL, structuredClone(body) as never));
		assert.ok(res.ok, kind);
		assertKept(rowSteps(), { mine: ["L1", "L2", "S1", "S2"], others: ["O1", "O2"], undone: ["L3"] });
		// The answer carries the edit as written, so the page holds the row's history.
		assert.deepEqual(ids(stepsIn((res.data as { edit?: unknown }).edit)), ids(rowSteps()));
		assert.deepEqual((res.data as { historyMerged?: unknown }).historyMerged, { kept: 2, superseded: 2, note: null });
		// Written only over the row it merged with.
		assert.equal(db.patches.at(-1)?.updatedAtFilter, T2, kind);
		assert.ok(lastWarnings.some((w) => /kept 2 edit-history step\(s\)/.test(w)), "and the log says so");
	}
	// A save checked against an older version is refused as before: nothing written.
	seed([L1, L2, L3, O1, O2], T2, "Theirs");
	const stale = await withNetwork(() =>
		patchTemplateForUser(USER, TPL, { edit: structuredClone(mine), expected_updated_at: T1, history_base: base } as never),
	);
	assert.equal(stale.ok, false);
	assert.equal(db.patches.length, 0);
	assert.deepEqual(ids(rowSteps()), ["L1", "L2", "L3", "O1", "O2"]);
});

test("a save with no version that loses the race to another save merges again with what that one wrote", async () => {
	const { patchTemplateForUser } = await import("../lib/editor/template-routes");
	seed([L1, L2, L3], T1);
	const O3 = step("O3", 6_500);
	// Between the route's read and its write, another session saves O1 and O3.
	db.beforeWrite = () => otherSessionSaves([L1, L2, L3, O1, O3], T3);
	const res = await withNetwork(() => patchTemplateForUser(USER, TPL, { edit: structuredClone(mine), history_base: base } as never));
	assert.ok(res.ok);
	assert.equal(db.patches.length, 2, "the first write found the row moved and wrote nothing; the second went");
	assert.deepEqual(
		db.patches.map((p) => p.updatedAtFilter),
		[T1, T3],
	);
	assertKept(rowSteps(), { mine: ["L1", "L2", "S1", "S2"], others: ["O1", "O3"], undone: ["L3"] });
});

test("a rename writes no edit and reads no history; a save whose history cannot be read still saves, and says so", async () => {
	const { patchTemplateForUser } = await import("../lib/editor/template-routes");
	seed([L1, L2, L3, O1], T2);
	const renamed = await withNetwork(() => patchTemplateForUser(USER, TPL, { name: "Renamed" }));
	assert.ok(renamed.ok);
	assert.equal(db.patches.at(-1)?.updatedAtFilter, null, "unchecked, as before");
	assert.deepEqual(ids(rowSteps()), ["L1", "L2", "L3", "O1"]);
	seed([L1, L2, L3, O1], T2);
	db.failMergeRead = true;
	const res = await withNetwork(() => patchTemplateForUser(USER, TPL, { edit: structuredClone(mine), history_base: base } as never));
	assert.ok(res.ok, "a save is never refused over the merge");
	assert.ok(lastWarnings.some((w) => /could not be read/.test(w)));
});

// ── The pages: loads put the steps back, saves send the steps they had ──────

const CONTEXT = { templatesApiBase: "/api/editor/shotstack-templates", templatesApiQuery: "" } as never;

async function editorStore() {
	const [{ loadTemplateIntoStore }, { useProjectStore }, { saveProjectAsTemplate }, { resetProjectTemplateBindings }] =
		await Promise.all([
			import("../lib/ai-director/load-template-into-store"),
			import("../packages/actioneditor-editor/stores/project-store"),
			import("../lib/editor/automation"),
			import("../packages/actioneditor-editor/services/project-template-binding"),
		]);
	resetSyncedTemplates();
	resetProjectTemplateBindings();
	useProjectStore.setState({ generationInProgress: false, clipUndoStack: [], clipRedoStack: [] } as never);
	const undoIds = () => useProjectStore.getState().clipUndoStack.map((e) => e.clipId);
	const redoIds = () => useProjectStore.getState().clipRedoStack.map((e) => e.clipId);
	const open = (more: { onProjectLoaded?: () => void } = {}) =>
		loadTemplateIntoStore({ templateId: TPL, context: CONTEXT, hydrateMedia: false, ...more });
	/** The saver's session: undo the newest step, then make `steps`. */
	const undoThenMake = (...steps: Step[]) => {
		const stack = useProjectStore.getState().clipUndoStack;
		useProjectStore.setState({
			clipUndoStack: [...stack.slice(0, -1), ...(steps as never[])],
			clipRedoStack: [stack[stack.length - 1]],
		} as never);
	};
	const make = (...steps: Step[]) =>
		useProjectStore.setState({ clipUndoStack: [...useProjectStore.getState().clipUndoStack, ...(steps as never[])] } as never);
	return { useProjectStore, saveProjectAsTemplate, open, undoIds, redoIds, undoThenMake, make };
}

test("a load puts the saved steps back in the same step as the project, and notes them as the steps the page had", async () => {
	const s = await editorStore();
	seed([L1, L2, L3, { ...O1, superseded: true }]);
	let atLoad: string[] = [];
	await withNetwork(() => s.open({ onProjectLoaded: () => (atLoad = s.undoIds()) }));
	assert.deepEqual(atLoad, ["L1", "L2", "L3"], "already back when the store first holds the project");
	assert.deepEqual(s.undoIds(), ["L1", "L2", "L3"], "a superseded step is a record, not an undo step");
	assert.deepEqual(historyBaseFor(TPL), base);
	// A caller after the load (wake, editor_open, Director resume, render reload) changes nothing,
	// and a step undone since stays undone.
	const { restoreSavedEditHistory } = await import("../packages/actioneditor-editor/services/editor-session-load");
	s.undoThenMake();
	assert.deepEqual(s.redoIds(), ["L3"]);
	assert.equal(await restoreSavedEditHistory(), 0);
	assert.deepEqual(s.undoIds(), ["L1", "L2"]);
	assert.deepEqual(s.redoIds(), ["L3"]);
	// A Generate run's load is the run's: no steps put back, and the page's steps stay as noted.
	noteHistoryBase(TPL, editWith([L1]));
	s.useProjectStore.setState({ generationInProgress: true } as never);
	try {
		await withNetwork(() => s.open());
		assert.deepEqual(s.undoIds(), []);
		assert.deepEqual(historyBaseFor(TPL), historyBaseKeys(editWith([L1])));
	} finally {
		s.useProjectStore.setState({ generationInProgress: false } as never);
	}
});

test("steps stored without a time come back once, however many callers restore them", () => {
	const legacy = JSON.stringify([step("old-1"), step("old-2")]);
	let stack: Step[] = [];
	const state: Parameters<typeof restoreEditHistory>[0] = {
		get clipUndoStack() {
			return stack as never[];
		},
		clipRedoStack: [],
		setClipUndoStack: (next) => {
			stack = next as unknown as Step[];
		},
	};
	assert.equal(restoreEditHistory(state, legacy), 2);
	assert.equal(restoreEditHistory(state, legacy), 0);
	assert.deepEqual(ids(stack), ["old-1", "old-2"]);
});

for (const [kind, expected] of [
	["editor_save_template with force (no version), a save that names none", undefined],
	["over the newer version, as the banner's Keep mine sends it", T2],
] as const) {
	test(`an agent's save over a row another session moved on keeps that session's steps: ${kind}`, async () => {
		const s = await editorStore();
		seed([L1, L2, L3]);
		await withNetwork(() => s.open());
		otherSessionSaves([L1, L2, L3, O1, O2], T2);
		s.undoThenMake(S1, S2);
		await withNetwork(() =>
			s.saveProjectAsTemplate(CONTEXT, "", { templateId: TPL, preserveName: true, ...(expected ? { expectedUpdatedAt: expected } : {}) }),
		);
		assertKept(rowSteps(), { mine: ["L1", "L2", "S1", "S2"], others: ["O1", "O2"], undone: ["L3"] });
		assert.deepEqual(ids(rowSteps()), ["L1", "L2", "O1", "S1", "O2", "S2"]);
		// The page now has what it wrote; the next save, checked as usual, carries the records on.
		assert.deepEqual(historyBaseFor(TPL), historyBaseKeys(editWith([L1, L2, S1, S2])));
		const { syncedTemplate } = await import("../lib/template/sync");
		const held = syncedTemplate(TPL)?.updatedAt;
		assert.ok(held);
		s.make(step("S3", 8_000));
		await withNetwork(() => s.saveProjectAsTemplate(CONTEXT, "", { templateId: TPL, preserveName: true, expectedUpdatedAt: held }));
		assertKept(rowSteps(), { mine: ["L1", "L2", "S1", "S2", "S3"], others: ["O1", "O2"], undone: ["L3"] });
		// Another page opening it gets the steps it can undo, not the records.
		const other = await editorStore();
		await withNetwork(() => other.open());
		assert.deepEqual(other.undoIds(), ["L1", "L2", "S1", "S2", "S3"]);
	});
}

test("an agent's save checked against the version it loaded is refused over a newer one, and nothing is written", async () => {
	const s = await editorStore();
	seed([L1, L2, L3]);
	await withNetwork(() => s.open());
	otherSessionSaves([L1, L2, L3, O1, O2], T2);
	s.undoThenMake(S1);
	await withNetwork(() =>
		assert.rejects(
			s.saveProjectAsTemplate(CONTEXT, "", { templateId: TPL, preserveName: true, expectedUpdatedAt: T1 }),
			TemplateChangedError,
		),
	);
	assert.deepEqual(ids(rowSteps()), ["L1", "L2", "L3", "O1", "O2"]);
});

test("a save says which steps the caps left out, to its log and to the tool's result", async () => {
	const s = await editorStore();
	seed([]);
	await withNetwork(() => s.open());
	s.make(...Array.from({ length: MAX_PERSISTED_HISTORY_ENTRIES + 3 }, (_, i) => step(`n${i}`, 20_000 + i)));
	let note = "";
	await withNetwork(() =>
		s.saveProjectAsTemplate(CONTEXT, "", {
			templateId: TPL,
			preserveName: true,
			onHistoryNote: (n) => {
				note = n;
			},
		}),
	);
	assert.match(note, new RegExp(`leaves out ${pastCap(3).source}`));
	assert.ok(lastWarnings.some((w) => w.includes(note)), "and the log has it");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const save = ops.slice(ops.indexOf("const saveOnto = (id: string | undefined, expectedUpdatedAt: string) =>"));
	assert.match(save, /onHistoryNote: \(note\) => \{\s*historyNote = note;/);
	assert.equal((save.match(/\.\.\.\(historyNote \? \{ historyNote \} : \{\}\),/g) ?? []).length, 2, "both of editor_save_template's results");
});

test("a property change's copy of its before-state is not needed to read it back, undo it or redo it", async () => {
	// The store writes a property change with `clipData` = its `beforeSnapshot`, the
	// same object (a third of the step). This build reads a step stored without
	// the copy; it still writes the copy, because a page on the build before this
	// one refuses a step that has no `clipData`.
	const s = await editorStore();
	seed([]);
	await withNetwork(() => s.open());
	const { commitPendingClipHistory } = await import("../packages/actioneditor-editor/stores/project-store");
	const clip = s.useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips)[0];
	assert.ok(clip, "the template's image clip");
	// From a value the clip has: a snapshot restore spreads over the clip, so it
	// cannot take away a property the clip did not have before (a store matter,
	// not a history one).
	s.useProjectStore.getState().updateClipBlendOpacity(clip.id, 100);
	commitPendingClipHistory();
	const opacityBefore = 100;
	s.useProjectStore.getState().updateClipBlendOpacity(clip.id, 40);
	commitPendingClipHistory();
	const made = s.useProjectStore.getState().clipUndoStack.at(-1);
	assert.ok(made && made.action === "property-change");
	assert.equal(made.clipData, made.beforeSnapshot, "the copy is the before-state itself");
	// Written as before: the copy is still there.
	const written = JSON.parse(serializeHistory([made])) as Array<Record<string, unknown>>;
	assert.ok("clipData" in written[0]);
	// Read back without the copy: the same step, with its copy back.
	const withoutCopy = JSON.stringify(written.map(({ clipData: _copy, ...rest }) => rest));
	assert.equal(historyEntryKey(JSON.parse(withoutCopy)[0]), historyEntryKey(made), "the same identity in a merge");
	const read = deserializeHistory(withoutCopy);
	assert.deepEqual(read, JSON.parse(JSON.stringify([made])), "the step as the store made it");
	assert.equal(read[0].clipData, read[0].beforeSnapshot);
	// Undo and redo from it, through the store.
	s.useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] } as never);
	assert.equal(restoreEditHistory(s.useProjectStore.getState(), withoutCopy), 1);
	const opacity = () =>
		s.useProjectStore.getState().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clip.id)?.blendOpacity;
	assert.equal(opacity(), 40);
	assert.equal((await withNetwork(() => s.useProjectStore.getState().undo())).success, true);
	assert.equal(opacity(), opacityBefore, "undo puts the before-state back");
	assert.equal((await withNetwork(() => s.useProjectStore.getState().redo())).success, true);
	assert.equal(opacity(), 40, "redo puts the after-state back");
	// A history saved with the copy reads as it always did, and a step with no
	// data of either kind is still refused.
	assert.deepEqual(deserializeHistory(JSON.stringify(written)), JSON.parse(JSON.stringify([made])));
	const bare = { type: "text", action: "property-change", clipId: "c", trackId: "t", timestamp: 1 };
	assert.deepEqual(deserializeHistory(JSON.stringify([bare, { ...bare, action: "delete", beforeSnapshot: {} }])), []);
});

test("a tab on the build before this one, saving over history a newer tab wrote, keeps it", async () => {
	const { patchTemplateForUser } = await import("../lib/editor/template-routes");
	seed([L1, L2, L3, O1, O2], T2);
	// What that build sends: its version, no base, and no EDIT_HISTORY in the edit.
	const old = { ...editWith([]), merge: [{ find: "__OPENREEL_EXT__", replace: "{}" }, { find: "HEADLINE", replace: "Old tab" }] };
	const res = await withNetwork(() => patchTemplateForUser(USER, TPL, { edit: old, expected_updated_at: T2 } as never));
	assert.ok(res.ok);
	assert.deepEqual(ids(rowSteps()), ["L1", "L2", "L3", "O1", "O2"]);
	assert.deepEqual(superseded(rowSteps()), ["L1", "L2", "L3", "O1", "O2"]);
});

// ── Steps that name a track or a clip a save dropped or a load renumbered ────

test("undoing a delete whose track a save left out puts the track back, then the clip, and the next save keeps both", async () => {
	// Live on 09a052b4: a title alone on its row, deleted with Backspace and saved.
	// The save wrote no empty row; after a reload Cmd+Z took the restored step and
	// put the title on a track the project no longer had, so the next save wrote
	// neither the title nor the step.
	const s = await editorStore();
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const TITLE = "Manual clipping is dead.";
	const authored = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "text", text: TITLE, font: { size: 48 } }, start: 0, length: 3 }] },
				{ clips: [{ asset: { type: "image", src: "https://media.test/a.png" }, start: 0, length: 3 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [{ find: "HEADLINE", replace: "Title" }],
	};
	type SavedClip = { id?: string; openreelTrack?: { id?: string } };
	const savedClips = () =>
		(db.row?.edit as { timeline: { tracks: Array<{ clips: SavedClip[] }> } }).timeline.tracks.map((t) => t.clips);
	const save = () => withNetwork(() => s.saveProjectAsTemplate(CONTEXT, "", { templateId: TPL, preserveName: true }));
	const rows = () => s.useProjectStore.getState().project.timeline.tracks.map((t) => ({ id: t.id, type: t.type, name: t.name }));
	const title = () =>
		useEngineStore
			.getState()
			.getTitleEngine()
			?.getAllTextClips()
			.find((c) => c.text === TITLE);

	for (const kind of ["a step that records its track", "a step saved before steps recorded one"] as const) {
		seed([]);
		db.row = { ...(db.row as Row), edit: structuredClone(authored) };
		// Saved once by the editor, so its rows keep their ids from here on.
		await withNetwork(() => s.open());
		await save();
		await withNetwork(() => s.open());
		const before = rows();
		const clip = title();
		assert.ok(clip, kind);
		assert.equal(before[0].id, clip.trackId, "the title is alone on the top row");
		assert.equal(before.length, 2);

		assert.ok(s.useProjectStore.getState().deleteTextClip(clip.id));
		await save();
		assert.equal(savedClips().length, 1, "the save leaves the emptied row out");
		assert.equal(rowSteps().at(-1)?.clipId, clip.id, "and keeps the delete's step");
		if (kind === "a step saved before steps recorded one") {
			const steps = rowSteps() as Array<Step & { track?: unknown }>;
			assert.equal((steps.at(-1)?.track as { id?: string } | undefined)?.id, clip.trackId, "this build records it");
			const asBefore = steps.map(({ track: _track, ...rest }) => rest);
			(db.row as Row).edit = withEditHistoryJson(db.row?.edit, JSON.stringify(asBefore));
		}

		// Reopened: the step is back, its row is not.
		await withNetwork(() => s.open());
		assert.deepEqual(s.undoIds(), [clip.id]);
		assert.deepEqual(rows(), before.slice(1));

		const undone = await withNetwork(() => s.useProjectStore.getState().undo());
		assert.equal(undone.success, true, `${kind}: ${undone.error?.message}`);
		if (kind === "a step that records its track") {
			assert.deepEqual(rows(), before, "the row is back under its id, name and place");
		} else {
			// Nothing recorded: same id, a title row's kind, in front, where a new title row goes.
			assert.deepEqual(
				rows().map((r) => ({ id: r.id, type: r.type })),
				before.map((r) => ({ id: r.id, type: r.type })),
			);
		}
		assert.equal(title()?.trackId, clip.trackId, "the title is back on it");
		assert.deepEqual(s.undoIds(), []);
		assert.deepEqual(s.redoIds(), [clip.id]);

		// The next save writes the title on its row, and a reopen has both.
		await save();
		assert.equal(savedClips().length, 2);
		const saved = savedClips()
			.flat()
			.find((c) => c.id === clip.id);
		assert.equal(saved?.openreelTrack?.id, clip.trackId);
		await withNetwork(() => s.open());
		assert.equal(title()?.trackId, clip.trackId);
		assert.deepEqual(
			rows().map((r) => r.id),
			before.map((r) => r.id),
		);
	}
});

test("a step undo cannot apply stays on the stack and says so, and undo does not reach past it", async () => {
	const s = await editorStore();
	const { useNotificationStore } = await import("../packages/actioneditor-editor/stores/notification-store");
	seed([]);
	await withNetwork(() => s.open());
	const store = s.useProjectStore;
	assert.equal((await withNetwork(() => store.getState().addTrack("audio"))).success, true);
	const audio = store.getState().project.timeline.tracks.find((t) => t.type === "audio");
	assert.ok(audio);
	useNotificationStore.getState().clearAll();
	// A title made and edited, then taken out with its whole track (an action, which
	// the saved history does not hold): both steps name a clip that is gone.
	const later = Date.now() + 60_000;
	const made = { type: "text", action: "create", clipId: "gone", trackId: "gone-row", clipData: { id: "gone", trackId: "gone-row" }, timestamp: later };
	store.setState({ clipUndoStack: deserializeHistory(JSON.stringify([made, step("gone", later + 1)])) } as never);
	try {
		for (const [what, left] of [
			["Edit text properties", 2],
			["Create text clip", 1],
		] as const) {
			const res = await withNetwork(() => store.getState().undo());
			assert.equal(res.success, false, what);
			assert.match(res.error?.message ?? "", new RegExp(`Could not undo "${what}"`));
			assert.equal(s.undoIds().length, left, "the step stays where it was");
			assert.deepEqual(s.redoIds(), []);
			assert.ok(
				store.getState().project.timeline.tracks.some((t) => t.id === audio.id),
				"the older track add is not undone in its place",
			);
			assert.match(useNotificationStore.getState().notifications.at(-1)?.title ?? "", new RegExp(what), "a toast says so");
			// Taken off by hand, to reach the next.
			store.setState({ clipUndoStack: store.getState().clipUndoStack.slice(0, -1) } as never);
		}
	} finally {
		useNotificationStore.getState().clearAll();
	}
});

test("a captions track's delete, back from the saved history, puts the track back with its captions", async () => {
	const s = await editorStore();
	seed([]);
	await withNetwork(() => s.open());
	const store = s.useProjectStore;
	const project = store.getState().project;
	const captions = {
		id: "track-captions-1",
		type: "captions" as const,
		name: "Captions 1",
		clips: [],
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
	};
	const subs = [
		{ id: "sub-1", text: "Hello", startTime: 0, endTime: 1 },
		{ id: "sub-2", text: "world", startTime: 1, endTime: 2 },
	];
	store.setState({
		project: { ...project, timeline: { ...project.timeline, tracks: [captions, ...project.timeline.tracks], subtitles: subs } },
	} as never);
	const order = () => store.getState().project.timeline.tracks.map((t) => t.id);
	const subtitleIds = () => store.getState().project.timeline.subtitles.map((t) => t.id);
	const withCaptions = order();

	// In the session: undo takes the removal back off the action stack, as before.
	assert.equal((await withNetwork(() => store.getState().removeTrack(captions.id))).success, true);
	assert.equal((await withNetwork(() => store.getState().undo())).success, true);
	assert.deepEqual(order(), withCaptions);
	assert.deepEqual(subtitleIds(), ["sub-1", "sub-2"]);
	assert.equal(store.getState().actionHistory.canRedo(), true);

	// Removed again and saved: no captions track, no captions. Reopened, the step is
	// back and the action stack is new.
	assert.equal((await withNetwork(() => store.getState().redo())).success, true);
	assert.equal((await withNetwork(() => store.getState().redo())).success, true);
	assert.deepEqual(subtitleIds(), []);
	assert.ok(!order().includes(captions.id));
	const saved = serializeHistory(store.getState().clipUndoStack);
	await withNetwork(async () => store.getState().loadProject(store.getState().project));
	assert.equal(restoreEditHistory(store.getState(), saved), 1);

	assert.equal((await withNetwork(() => store.getState().undo())).success, true);
	assert.deepEqual(order(), withCaptions, "the track, under its id and in its place");
	assert.deepEqual(subtitleIds(), ["sub-1", "sub-2"]);
	// Redo takes both out again, with nothing on the action stack to replay.
	assert.equal((await withNetwork(() => store.getState().redo())).success, true);
	assert.ok(!order().includes(captions.id));
	assert.deepEqual(subtitleIds(), []);
});

test("a caption edit, back from the saved history, is undone on the caption the reload renamed", async () => {
	// Every load mints new subtitle ids, so the step names an id that is gone; it
	// finds the caption by what it shows.
	const s = await editorStore();
	seed([]);
	await withNetwork(() => s.open());
	const store = s.useProjectStore;
	const project = store.getState().project;
	const cue = { id: "sub-a", text: "Hello", startTime: 0, endTime: 1, style: { color: "#ffffff" } };
	store.setState({ project: { ...project, timeline: { ...project.timeline, subtitles: [cue] } } } as never);
	const { commitPendingClipHistory } = await import("../packages/actioneditor-editor/stores/project-store");
	store.getState().updateSubtitle("sub-a", { style: { color: "#ff0000" } } as never);
	commitPendingClipHistory();
	const saved = serializeHistory(store.getState().clipUndoStack);
	const reloaded = store.getState().project;
	const renamed = reloaded.timeline.subtitles.map((c) => ({ ...c, id: "sub-b" }));
	await withNetwork(async () =>
		store.getState().loadProject({ ...reloaded, timeline: { ...reloaded.timeline, subtitles: renamed } }),
	);
	assert.equal(restoreEditHistory(store.getState(), saved), 1);
	const color = () => (store.getState().project.timeline.subtitles[0]?.style as { color?: string } | undefined)?.color;
	assert.equal(color(), "#ff0000");
	assert.equal((await withNetwork(() => store.getState().undo())).success, true);
	assert.equal(color(), "#ffffff");
	assert.equal(store.getState().project.timeline.subtitles[0]?.id, "sub-b", "under the id it has now");
	assert.equal((await withNetwork(() => store.getState().redo())).success, true);
	assert.equal(color(), "#ff0000");
});

test("a put-back track goes beside a row that stood next to it, else at its old row, else where a new one goes", async () => {
	const { recordStepTrack, tracksWithStepTrack } = await import("../packages/actioneditor-editor/stores/history-track");
	const row = (id: string, type = "video") =>
		({ id, type, name: id, clips: [], transitions: [], locked: false, hidden: false, muted: true, solo: false }) as never;
	const was = [row("a", "text"), row("t", "text"), row("b"), row("c")];
	const { track } = recordStepTrack(was, "t");
	assert.deepEqual(track, { id: "t", type: "text", name: "t", index: 1, prev: "a", next: "b", muted: true });
	const ids = (tracks: Array<{ id: string }> | undefined) => tracks?.map((t) => t.id);
	const step = { type: "text", trackId: "t", clipData: { id: "c1", trackId: "t" }, track };
	assert.deepEqual(ids(tracksWithStepTrack([row("b"), row("a"), row("c")], step)?.tracks), ["b", "a", "t", "c"], "after the row in front of it");
	assert.deepEqual(ids(tracksWithStepTrack([row("c"), row("b")], step)?.tracks), ["c", "t", "b"], "else before the row behind it");
	assert.deepEqual(ids(tracksWithStepTrack([row("x"), row("y"), row("z")], step)?.tracks), ["x", "t", "y", "z"], "else at its row");
	assert.equal(tracksWithStepTrack(was, step)?.rebuilt, false, "a track still there is used as it is");
	// A step saved before steps recorded their track: a title row in front, a graphics row too.
	const old = tracksWithStepTrack([row("v")], { type: "shape", trackId: "g", clipData: { trackId: "g" } });
	assert.deepEqual(old?.tracks.map((t) => [t.id, t.type, t.name]), [["g", "graphics", "Graphics 1"], ["v", "video", "v"]]);
	// Nothing to go on: no track id, or no kind for one.
	assert.equal(tracksWithStepTrack([], { type: "text", trackId: "" }), null);
	assert.equal(tracksWithStepTrack([], { type: "timeline", trackId: "q" }), null);
	// A recorded track that is not one (saved history is data) is not used.
	const forged = tracksWithStepTrack([], { type: "text", trackId: "t", track: { id: "t", type: "nope", index: 0 } });
	assert.deepEqual(forged?.tracks.map((t) => [t.id, t.type]), [["t", "text"]]);
});

// ── The paths that cannot run here, read ────────────────────────────────────

test("the editor on screen puts the steps back before anything can save, and sends the steps it had with every save", () => {
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const helper = host.slice(host.indexOf("const applyLoadedTemplate = async () => {"), host.indexOf("// Belt-and-suspenders:"));
	const loadAt = helper.indexOf(".loadProject(");
	const restoreAt = helper.indexOf("restoreEditHistory(useProjectStore.getState(), savedHistoryJson(orProject._shotstack));");
	assert.ok(loadAt > 0 && restoreAt > loadAt);
	assert.ok(!helper.slice(0, restoreAt).includes("await"), "before the keying, the first await");
	assert.ok(helper.indexOf("noteHistoryBase(templateId, orProject._shotstack);") > restoreAt);
	// The in-place switch and "load newer" (the banner, a tab coming back) load through
	// loadTemplateIntoStore, which puts them back itself.
	for (const name of ["const openExistingInPlace = useCallback(", "const loadNewerVersion = useCallback("]) {
		const body = host.slice(host.indexOf(name), host.indexOf(name) + 1500);
		assert.match(body, /loadTemplateIntoStore\(/, name);
	}
	// Every save (Save, autosave, Keep mine, the fields-only retry, save for render
	// on screen, Export's) goes through patchEdit with the steps the tab had.
	const save = host.slice(host.indexOf("const historyBase = historyBaseFor(targetId);"));
	assert.match(save, /^const historyBase = historyBaseFor\(targetId\);\s*const patchEdit = \(expected: string \| null\) =>/);
	assert.match(save.slice(0, 700), /\.\.\.\(historyBase \? \{ history_base: historyBase \} : \{\}\),/);
	assert.match(host, /const historyNote = historyTrimNote\(lastHistoryTrim\(\)\);\s*if \(historyNote\) console\.warn\(/);
	// Saved rows note what was written as the steps the page had.
	const sync = read("lib/template/sync.ts");
	const record = sync.slice(sync.indexOf("export function recordSavedRow("), sync.indexOf("export function adoptVersionIfEditUnchanged("));
	assert.match(record, /noteHistoryBase\(templateId, written\);/);
	// The agent's save sends them too.
	const automation = read("lib/editor/automation.ts");
	assert.match(automation, /\.\.\.\(historyBase \? \{ history_base: historyBase \} : \{\}\),/);
	// Replacing the project by an import: none of the saved steps is the page's any more.
	const script = read("packages/actioneditor-editor/editor/ScriptViewDialog.tsx");
	const overwrite = script.slice(script.indexOf("const handleOverwriteCurrent = useCallback("));
	assert.match(overwrite, /if \(replacedTemplateId\) noteHistoryBase\(replacedTemplateId, null\);\s*restoreEditHistory\(/);
});

test("compose and adapt-ratio, which replace a row's edit without the save route, carry its steps", async () => {
	const { withRowHistoryKept } = await import("../lib/template/components/keep-row-history");
	const step = { type: "update", clipId: "c1", timestamp: 10, clipData: { id: "c1" } };
	const rowMerge = [{ find: EDIT_HISTORY_MERGE_KEY, replace: JSON.stringify([step]) }];
	const fake = (result: unknown) =>
		({
			from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }),
		}) as never;
	const rebuilt = { timeline: { tracks: [] }, merge: [{ find: "TITLE", replace: "x" }] };
	const kept = await withRowHistoryKept(fake({ data: { row_merge: rowMerge }, error: null }), "t1", rebuilt);
	const entries = editHistoryEntries(kept);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].clipId, "c1");
	assert.equal(entries[0].superseded, true);
	assert.deepEqual((kept.merge as unknown[])[0], { find: "TITLE", replace: "x" });
	// Nothing to keep, or a row that cannot be read: the edit goes as built.
	assert.equal(await withRowHistoryKept(fake({ data: { row_merge: [] }, error: null }), "t1", rebuilt), rebuilt);
	assert.equal(await withRowHistoryKept(fake({ data: null, error: { message: "x" } }), "t1", rebuilt), rebuilt);
	for (const file of ["lib/template/components/compose.ts", "lib/template/components/adapt-ratio.ts"]) {
		assert.match(read(file), /edit: await withRowHistoryKept\(supabase, [\w.]+, edit\),/);
	}
});
