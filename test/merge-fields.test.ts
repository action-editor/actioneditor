import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyRowValuesToMerge,
	hasMergeToken,
	isMetadataMergeKey,
	mergeFallback,
	mergeKeysInString,
	mergeToken,
	normalizeMergeKey,
	removeMergeEntry,
	upsertMergeEntry,
	wholeMergeKey,
} from "../lib/bulk-generate/merge-keys";
import {
	IGNORED_COLUMN,
	activeMergeRows,
	createMergeRow,
	exportMergeDataCsv,
	importCsvIntoMergeData,
	importJsonIntoMergeData,
	parseMergeJsonRecords,
	mergeDataColumns,
	mergeRowValues,
	normalizeMergeData,
	rowsFromLikedClips,
} from "../lib/bulk-generate/merge-data";
import { clipIdeaExcerpt, collectLikedClips } from "../lib/bulk-generate/liked-clips";
import { extractMergeKeys, combineTemplatesForRow } from "../lib/bulk-generate/combine";
import { readClipMergeKey, withClipMergeKey } from "../lib/clip/merge";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";
import { parseImageTemplatePlan } from "../lib/image/to-template/classify";
import { reduceRatioInput } from "../lib/image/to-template/ratios";
import { placeLines } from "../lib/image/to-template/layout";
import { resolveLook } from "../lib/image/to-template/brand";
import { buildImageTemplateEdit } from "../lib/image/to-template/build-edit";

/* ── normalizeMergeKey ────────────────────────────────────────────── */

test("one spelling rule covers the inspector, the token and the CSV header", () => {
	// These are the same field: inspector label, token, and two CSV headers.
	assert.equal(normalizeMergeKey("First Name"), "FIRST_NAME");
	assert.equal(normalizeMergeKey("first_name"), "FIRST_NAME");
	assert.equal(normalizeMergeKey("  FIRST   NAME  "), "FIRST_NAME");
	// The old editor-only rule stripped punctuation; generate only upper-cased, so
	// a header like this looked bound and rendered blank.
	assert.equal(normalizeMergeKey("Client's E-Mail!"), "CLIENTS_EMAIL");
	assert.equal(normalizeMergeKey("CRM ID #4"), "CRM_ID_4");
	assert.equal(normalizeMergeKey(""), "");
	assert.equal(normalizeMergeKey(null), "");
	assert.equal(normalizeMergeKey(42), "");
});

test("token helpers separate a whole binding from a mention", () => {
	assert.equal(mergeToken("first name"), "{{ FIRST_NAME }}");
	assert.equal(wholeMergeKey("{{ FIRST_NAME }}"), "FIRST_NAME");
	assert.equal(wholeMergeKey("  {{FIRST_NAME}}  "), "FIRST_NAME");
	// Mixed copy is not a whole-clip binding — the inspector switch replaces the
	// entire value, so it must not claim this one.
	assert.equal(wholeMergeKey("Hi {{ FIRST_NAME }}"), null);
	assert.deepEqual(mergeKeysInString("Hi {{ FIRST_NAME }}, from {{ COMPANY }}"), [
		"FIRST_NAME",
		"COMPANY",
	]);
	assert.deepEqual(mergeKeysInString("no tokens here"), []);
	assert.ok(hasMergeToken("{{ A }}"));
	assert.ok(!hasMergeToken("plain"));
});

test("metadata keys are plumbing, not merge fields", () => {
	assert.ok(isMetadataMergeKey("__CFS_TEMPLATE_ID"));
	assert.ok(isMetadataMergeKey("CAPTION_SRT_1"));
	assert.ok(isMetadataMergeKey("CLIP_SRC"));
	assert.ok(!isMetadataMergeKey("FIRST_NAME"));
});

/* ── fallbacks ────────────────────────────────────────────────────── */

test("an empty fallback never overwrites a real one", () => {
	const edit: { merge?: Array<{ find: string; replace: string }> } = {};
	upsertMergeEntry(edit, "First Name", "Jane");
	assert.deepEqual(edit.merge, [{ find: "FIRST_NAME", replace: "Jane" }]);

	// Re-binding the same clip must not blank what the author laid out.
	upsertMergeEntry(edit, "FIRST_NAME", "");
	assert.equal(mergeFallback(edit, "first name"), "Jane");

	upsertMergeEntry(edit, "FIRST_NAME", "Omar");
	assert.equal(mergeFallback(edit, "FIRST_NAME"), "Omar");
	assert.equal(edit.merge?.length, 1);

	removeMergeEntry(edit, "FIRST_NAME");
	assert.deepEqual(edit.merge, []);
});

test("a blank cell keeps the fallback instead of blanking the clip", () => {
	const edit = {
		merge: [
			{ find: "FIRST_NAME", replace: "there" },
			{ find: "CTA", replace: "Subscribe" },
		],
	};
	applyRowValuesToMerge(edit, { "first name": "Jane", CTA: "   " });
	assert.equal(mergeFallback(edit, "FIRST_NAME"), "Jane");
	// The row said nothing about CTA, so the authored button text survives.
	assert.equal(mergeFallback(edit, "CTA"), "Subscribe");
});

test("a row value for a key the template never declared still applies", () => {
	const edit: { merge?: Array<{ find: string; replace: string }> } = {};
	applyRowValuesToMerge(edit, { HEADLINE: "Big news" });
	assert.equal(mergeFallback(edit, "HEADLINE"), "Big news");
});

/* ── combineTemplatesForRow (legacy path keeps the same rule) ─────── */

test("combineTemplatesForRow does not blank a fallback with an empty cell", () => {
	const templateId = "t1";
	const edits = new Map([
		[
			templateId,
			{
				merge: [{ find: "FIRST_NAME", replace: "there" }],
				timeline: {
					tracks: [
						{
							clips: [
								{ asset: { type: "title", text: "{{ FIRST_NAME }}" }, start: 0, length: 5 },
							],
						},
					],
				},
			},
		],
	]);
	const slides = [
		{ id: "s1", templateId, track: 0, startTime: 0, minDuration: 5 },
	] as never;

	const blank = combineTemplatesForRow(slides, edits as never, { FIRST_NAME: "" });
	assert.equal(
		blank.merge?.find((m) => m.find === "FIRST_NAME")?.replace,
		"there",
	);

	// A space-normalized header still matches the token.
	const filled = combineTemplatesForRow(slides, edits as never, {
		"first name": "Jane",
	});
	assert.equal(
		filled.merge?.find((m) => m.find === "FIRST_NAME")?.replace,
		"Jane",
	);
});

test("extractMergeKeys returns normalized keys", () => {
	const keys = extractMergeKeys({
		merge: [{ find: "first name", replace: "" }],
		timeline: {
			tracks: [{ clips: [{ asset: { type: "title", text: "{{ COMPANY }}" }, start: 0, length: 1 }] }],
		},
	} as never);
	assert.deepEqual(keys, ["FIRST_NAME", "COMPANY"]);
});

/* ── save scans tokens (bind and unbind) ──────────────────────────── */

function roundTrip(edit: Record<string, unknown>) {
	return openReelToShotstack(shotstackToOpenReel(edit as never));
}

test("save registers a hand-typed token as a merge field", () => {
	const back = roundTrip({
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "title", text: "Hi {{ FIRST_NAME }}" }, start: 0, length: 5 }] },
			],
		},
	});
	assert.ok(
		back.merge?.some((m) => m.find === "FIRST_NAME"),
		"expected the scan to pick up the typed token",
	);
});

test("save drops a merge entry whose token is gone, and keeps plumbing keys", () => {
	const back = roundTrip({
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		merge: [
			// The user unbound this clip: the text is real copy again, so the template
			// must stop advertising the column.
			{ find: "FIRST_NAME", replace: "Jane" },
			{ find: "__CFS_TEMPLATE_NAME", replace: "My template" },
		],
		timeline: {
			tracks: [{ clips: [{ asset: { type: "title", text: "Hello there" }, start: 0, length: 5 }] }],
		},
	});
	assert.ok(!back.merge?.some((m) => m.find === "FIRST_NAME"));
	assert.ok(back.merge?.some((m) => m.find === "__CFS_TEMPLATE_NAME"));
});

test("save keeps the fallback on an entry whose token survives", () => {
	const back = roundTrip({
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		merge: [{ find: "HEADLINE", replace: "Big news" }],
		timeline: {
			tracks: [{ clips: [{ asset: { type: "title", text: "{{ HEADLINE }}" }, start: 0, length: 5 }] }],
		},
	});
	assert.equal(
		back.merge?.find((m) => m.find === "HEADLINE")?.replace,
		"Big news",
	);
});

test("a binding survives a round-trip together with its fallback", () => {
	// This is what the old "token in the text" scheme could not do: import
	// substituted the fallback in, and export then saw ordinary copy.
	const bound = withClipMergeKey(
		{ asset: { type: "title", text: "{{ HEADLINE }}" }, start: 0, length: 5 },
		"HEADLINE",
		"title1",
	);
	const boundMedia = withClipMergeKey(
		{ asset: { type: "video", src: "{{ CLIP_SRC }}" }, start: 5, length: 20 },
		"CLIP_SRC",
		"footage1",
	);

	const edit = {
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		merge: [
			{ find: "HEADLINE", replace: "Big news" },
			{ find: "CLIP_SRC", replace: "https://cdn.test/default.mp4" },
		],
		timeline: { tracks: [{ clips: [bound, boundMedia] }] },
	};

	const project = shotstackToOpenReel(edit as never);

	// The editor sees real content, not a token — that is what makes the canvas
	// readable and lets the author edit the fallback directly.
	const textData = (project._shotstack?.textClipData ?? {}) as Record<
		string,
		Record<string, unknown>
	>;
	const title = textData.title1;
	assert.ok(title, "expected the bound title to import");
	assert.equal(title.text, "Big news");
	assert.equal(title.mergeKey, "HEADLINE");

	const footage = project.timeline.tracks
		.flatMap((t) => t.clips)
		.find((c) => c.id === "footage1");
	assert.equal(footage?.mergeKey, "CLIP_SRC");
	const media = project.mediaLibrary.items.find((m) => m.id === footage?.mediaId);
	assert.equal(media?.originalUrl, "https://cdn.test/default.mp4");

	const back = openReelToShotstack(project);
	const outClips = (back.timeline?.tracks ?? []).flatMap((t) => t.clips) as Array<
		Record<string, unknown>
	>;
	const outTitle = outClips.find((c) => c.id === "title1");
	const outFootage = outClips.find((c) => c.id === "footage1");

	assert.equal(readClipMergeKey(outTitle!), "HEADLINE");
	assert.equal((outTitle?.asset as Record<string, unknown>)?.text, "{{ HEADLINE }}");
	assert.equal(readClipMergeKey(outFootage!), "CLIP_SRC");
	assert.equal((outFootage?.asset as Record<string, unknown>)?.src, "{{ CLIP_SRC }}");

	// And both fallbacks are still there for a row that leaves the cell blank.
	assert.equal(mergeFallback(back, "HEADLINE"), "Big news");
	assert.equal(mergeFallback(back, "CLIP_SRC"), "https://cdn.test/default.mp4");
});

test("editing a bound clip updates the fallback without retyping it", () => {
	const project = shotstackToOpenReel({
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		merge: [{ find: "HEADLINE", replace: "Big news" }],
		timeline: {
			tracks: [
				{
					clips: [
						withClipMergeKey(
							{ asset: { type: "title", text: "{{ HEADLINE }}" }, start: 0, length: 5 },
							"HEADLINE",
							"title1",
						),
					],
				},
			],
		},
	} as never);

	const textData = (project._shotstack?.textClipData ?? {}) as Record<
		string,
		Record<string, unknown>
	>;
	textData.title1.text = "Bigger news";

	const back = openReelToShotstack(project);
	assert.equal(mergeFallback(back, "HEADLINE"), "Bigger news");
});

/* ── merge data table ─────────────────────────────────────────────── */

test("columns list bound keys first, then whatever the table carries", () => {
	const data = normalizeMergeData({
		columns: ["crm id"],
		rows: [{ id: "r1", values: { "First Name": "Jane", EXTRA: "x" } }],
	});
	assert.deepEqual(mergeDataColumns(data, ["FIRST_NAME", "CTA"]), [
		"FIRST_NAME",
		"CTA",
		"CRM_ID",
		"EXTRA",
	]);
});

test("normalizeMergeData canonicalizes cell keys and keeps ignore flags", () => {
	const data = normalizeMergeData({
		rows: [
			{ id: "r1", values: { "First Name": "Jane" }, ignored: true },
			{ values: { FIRST_NAME: "Omar" }, clipBindings: { "clip src": "c9" } },
			"garbage",
		],
	});
	assert.equal(data.rows.length, 2);
	assert.deepEqual(data.rows[0].values, { FIRST_NAME: "Jane" });
	assert.equal(data.rows[0].ignored, true);
	assert.ok(data.rows[1].id, "a row with no id gets one");
	assert.deepEqual(data.rows[1].clipBindings, { CLIP_SRC: "c9" });
});

test("ignored rows stay in the table but out of the run", () => {
	const data = normalizeMergeData({
		rows: [
			{ id: "a", values: {} },
			{ id: "b", values: {}, ignored: true },
			{ id: "c", values: {} },
		],
	});
	assert.deepEqual(
		activeMergeRows(data).map((r) => r.id),
		["a", "c"],
	);
});

test("mergeRowValues drops blanks so fallbacks survive", () => {
	const row = createMergeRow({ FIRST_NAME: " Jane ", CTA: "   ", EMPTY: "" });
	assert.deepEqual(mergeRowValues(row), { FIRST_NAME: "Jane" });
});

test("import keeps unknown columns and reports the ones a template wanted", () => {
	const csv = ["First Name,CRM ID,IGNORED", "Jane,1044,", "Omar,1045,true"].join("\n");
	const result = importCsvIntoMergeData(csv, ["FIRST_NAME", "CTA"]);

	assert.equal(result.rowCount, 2);
	assert.deepEqual(result.data.rows[0].values, { FIRST_NAME: "Jane", CRM_ID: "1044" });
	assert.equal(result.data.rows[0].ignored, undefined);
	assert.equal(result.data.rows[1].ignored, true);
	// A CRM dump is kept rather than stripped; it just shows up as Unused.
	assert.deepEqual(result.unknownColumns, ["CRM_ID"]);
	// CTA has no column, so those clips keep their fallback — a warning, not an error.
	assert.deepEqual(result.missingColumns, ["CTA"]);
});

test("export then import round-trips rows, order and the ignore flag", () => {
	const original = importCsvIntoMergeData(
		["First Name,CTA", "Jane,Buy", "Omar,Subscribe"].join("\n"),
		["FIRST_NAME", "CTA"],
	).data;
	original.rows[1].ignored = true;

	const csv = exportMergeDataCsv(original, ["FIRST_NAME", "CTA"]);
	assert.ok(csv.split("\r\n")[0].includes(IGNORED_COLUMN));

	const back = importCsvIntoMergeData(csv, ["FIRST_NAME", "CTA"]).data;
	assert.deepEqual(
		back.rows.map((r) => [r.values.FIRST_NAME, r.values.CTA, !!r.ignored]),
		[
			["Jane", "Buy", false],
			["Omar", "Subscribe", true],
		],
	);
});

test("a liked-clip binding is enough to show the CLIP_SRC column", () => {
	const data = rowsFromLikedClips([{ id: "c1" }, { id: "c2" }]);
	assert.equal(data.rows.length, 2);
	assert.equal(data.rows[0].clipBindings?.CLIP_SRC, "c1");
	assert.ok(mergeDataColumns(data).includes("CLIP_SRC"));
});

test("a clip idea becomes a row without its own shortened-video URL", () => {
	const data = rowsFromLikedClips([
		{
			id: "HighLevel:webinar:1000-26300",
			title: "Auto-detected clip",
			text: "Welcome everyone to the webinar tonight",
			startSec: 1,
			endSec: 26.3,
			provider: "HighLevel",
			providerFileId: "webinar",
			sourceName: "RWP-Webinar.mp4",
		},
	]);
	const idea = data.rows[0].clipIdeas?.CLIP_SRC;
	assert.equal(data.rows[0].values.CLIP_SRC, undefined);
	assert.equal(data.rows[0].clipBindings?.CLIP_SRC, "HighLevel:webinar:1000-26300");
	assert.equal(idea?.text, "Welcome everyone to the webinar tonight");
	assert.equal(idea?.startSec, 1);
	assert.equal(idea?.endSec, 26.3);
	assert.equal(idea?.sourceUrl, undefined);

	const roundTrip = normalizeMergeData(JSON.parse(JSON.stringify(data)));
	assert.equal(roundTrip.rows[0].clipIdeas?.CLIP_SRC?.text, idea?.text);
});

test("liked clip ideas are collected even when the parent file has no URL", () => {
	const clips = collectLikedClips(
		[{ fileId: "webinar", provider: "HighLevel", name: "RWP-Webinar.mp4" }],
		{
			webinar: [
				{
					liked: true,
					start_sec: 10,
					end_sec: 26.3,
					title: "Auto-detected clip",
					text: "Welcome everyone",
				},
			],
		},
	);
	assert.equal(clips.length, 1);
	assert.equal(clips[0].sourceUrl, undefined);
	assert.equal(clips[0].startSec, 10);
	assert.equal(clips[0].endSec, 26.3);
	assert.equal(clipIdeaExcerpt("Welcome   everyone to the show"), "Welcome everyone to the show");
});

test("a library pick becomes the authored fallback, not a project-bin browse", () => {
	const root = process.cwd();
	const read = (p: string) => readFileSync(join(root, p), "utf8");
	const fallback = read(
		"packages/actioneditor-editor/services/library-footage-fallback.ts",
	);
	assert.match(fallback, /CLIP_SRC_MERGE_KEY/);
	assert.match(fallback, /length: "source"/);
	assert.match(fallback, /addMergeEntry/);

	const inspector = read(
		"packages/actioneditor-editor/editor/inspector/MergeFieldSection.tsx",
	);
	assert.match(inspector, /t\("chooseDefault"\)/);
	assert.match(
		read("lib/i18n/messages/en/inspector.json"),
		/"chooseDefault": "Choose default from library"/,
	);
	assert.match(inspector, /<LibraryFilePicker/);
});

test("JSON ingest accepts an array, a wrapper, or a single object", () => {
	const fromArray = importJsonIntoMergeData(
		[{ "First Name": "Jane", email: "j@x.com" }],
		["FIRST_NAME", "EMAIL"],
	);
	assert.equal(fromArray.rowCount, 1);
	assert.equal(fromArray.data.rows[0]?.values.FIRST_NAME, "Jane");
	assert.equal(fromArray.data.rows[0]?.values.EMAIL, "j@x.com");

	const fromWrapper = parseMergeJsonRecords({
		rows: [{ FIRST_NAME: "Omar" }, { FIRST_NAME: "Lia" }],
	});
	assert.equal(fromWrapper.length, 2);
	assert.equal(fromWrapper[1]?.FIRST_NAME, "Lia");

	const fromOne = parseMergeJsonRecords({
		FIRST_NAME: "Sam",
		token: "should-not-be-a-column",
		replace: true,
	});
	assert.deepEqual(fromOne[0], { FIRST_NAME: "Sam" });
});

test("JSON ingest appends onto an existing table", () => {
	const first = importJsonIntoMergeData([{ FIRST_NAME: "Jane" }], ["FIRST_NAME"]);
	const next = importJsonIntoMergeData(
		[{ FIRST_NAME: "Omar", COMPANY: "Acme" }],
		["FIRST_NAME"],
		first.data,
	);
	assert.equal(next.rowCount, 1);
	assert.equal(next.data.rows.length, 2);
	assert.ok(next.data.columns?.includes("COMPANY"));
	assert.deepEqual(next.unknownColumns, ["COMPANY"]);
});

test("save keeps a fill color that is entirely a merge token", () => {
	const back = roundTrip({
		output: { size: { width: 1080, height: 1080 }, fps: 30 },
		merge: [{ find: "ACCENT", replace: "#2255ee" }],
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: {
								type: "shape",
								shape: "rectangle",
								fill: { color: "{{ ACCENT }}" },
								rectangle: { width: 280, height: 72 },
							},
							start: 0,
							length: 5,
							position: "center",
						},
					],
				},
			],
		},
	});
	assert.equal(back.merge?.find((entry) => entry.find === "ACCENT")?.replace, "#2255ee");
	const fill = back.timeline?.tracks?.[0]?.clips?.[0]?.asset?.fill as { color?: string } | undefined;
	assert.equal(fill?.color, "{{ ACCENT }}");
});

test("save keeps an untouched font token and ignores a brace inside an SVG path", () => {
	const back = roundTrip({
		output: { size: { width: 1080, height: 1080 }, fps: 30 },
		merge: [{ find: "HEADING_FONT", replace: "Inter" }],
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: {
								type: "title",
								text: "Headline",
								font: { family: "{{ HEADING_FONT }}", size: 48, color: "#111111" },
							},
							start: 0,
							length: 5,
							position: "center",
						},
					],
				},
				{
					clips: [
						{
							asset: {
								type: "svg",
								src: '<svg><path d="M {{ 10 }} 0"/><rect fill="{{ ACCENT }}"/></svg>',
							},
							start: 0,
							length: 5,
						},
					],
				},
			],
		},
	});
	const keys = (back.merge ?? []).map((entry) => entry.find);
	assert.ok(keys.includes("HEADING_FONT"));
	assert.ok(keys.includes("ACCENT"));
	assert.equal(keys.includes("10"), false);
	const family = (
		back.timeline?.tracks?.[0]?.clips?.[0]?.asset?.font as { family?: string } | undefined
	)?.family;
	assert.equal(family, "{{ HEADING_FONT }}");
});

test("image template plan, ratios, and landscape reflow", () => {
	const plan = parseImageTemplatePlan(
		'{"class":"text","lines":[{"key":"headline","role":"headline","text":"Headline","accent":false},{"key":"body","role":"body","text":"Body","accent":false}],"fieldColor":"#ffffff","accentColor":"#2255ee","fontHint":"grotesque"}',
	);
	assert.equal(plan?.class, "text");
	assert.equal(plan?.lines[0]?.key, "HEADLINE");
	assert.equal(reduceRatioInput("1080:1920"), "9:16");
	assert.equal(reduceRatioInput("5:4"), "5:4");
	const square = placeLines("1:1", plan?.lines ?? []);
	const wide = placeLines("16:9", plan?.lines ?? []);
	assert.ok(square.every((line) => line.x < 0));
	assert.ok(wide.some((line) => line.x > 0));
	const kept = resolveLook(plan!, null);
	assert.equal(kept.field, "#ffffff");
	assert.equal(kept.headingFont, "Archivo Black");
	const branded = resolveLook(plan!, {
		field: "#112233",
		accent: "#abcdef",
		headingFont: "Inter",
		bodyFont: "Inter",
	});
	assert.equal(branded.field, "#112233");
	const edit = buildImageTemplateEdit({
		plan: plan!,
		look: kept,
		ratioId: "1:1",
		images: {},
	});
	assert.equal(edit.merge.find((entry) => entry.find === "HEADLINE")?.replace, "Headline");
	assert.equal(edit.output.size.width, edit.output.size.height);
});
