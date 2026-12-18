/**
 * source_get_transcript / source_edit_transcript — format, layer, owner
 * resolution, and the personal / apply / revert write split.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	createTranscriptTools,
	durationFromTranscript,
	effectiveTranscriptStatus,
	joinTranscriptText,
	languageFromTranscript,
	normalizeEditWords,
	overlaySourceType,
	parseTranscriptWords,
	pickEffectiveWords,
} from "../lib/mcp/tools/transcripts";
import { McpToolError } from "../lib/mcp/types";

const WORDS = [
	{ text: "hello", start: 0, end: 0.4 },
	{ text: "world", start: 0.45, end: 0.9 },
];

function transcriptJson(words = WORDS, extra: Record<string, unknown> = {}) {
	return {
		model: "whisper",
		language: "en",
		text: joinTranscriptText(words),
		words,
		duration_sec: 1.2,
		...extra,
	};
}

type Row = Record<string, unknown>;

function mockSupabase(opts: {
	transcripts?: Row[];
	overlays?: Row[];
	writes?: Array<{ table: string; op: string; row: Row }>;
}) {
	const writes = opts.writes ?? [];
	const transcripts = opts.transcripts ?? [];
	const overlays = opts.overlays ?? [];

	const matchEq = (rows: Row[], filters: Array<[string, unknown]>) =>
		rows.filter((row) =>
			filters.every(([k, v]) => {
				if (k.startsWith("in:")) {
					const key = k.slice(3);
					return Array.isArray(v) && v.includes(row[key]);
				}
				if (k.startsWith("contains:")) return true;
				return row[k] === v;
			}),
		);

	const from = (table: string) => {
		const filters: Array<[string, unknown]> = [];
		let op: "select" | "upsert" | "update" | "delete" = "select";
		let payload: Row | null = null;

		const builder: Record<string, unknown> = {};
		const self = () => builder;
		builder.select = () => self();
		builder.eq = (k: string, v: unknown) => {
			filters.push([k, v]);
			return self();
		};
		builder.in = (k: string, v: unknown) => {
			filters.push([`in:${k}`, v]);
			return self();
		};
		builder.contains = (k: string, v: unknown) => {
			filters.push([`contains:${k}`, v]);
			return self();
		};
		builder.not = () => self();
		builder.or = () => self();
		builder.limit = () => self();
		builder.upsert = (row: Row) => {
			op = "upsert";
			payload = row;
			writes.push({ table, op, row });
			return Promise.resolve({ data: row, error: null });
		};
		builder.update = (row: Row) => {
			op = "update";
			payload = row;
			return self();
		};
		builder.delete = () => {
			op = "delete";
			return self();
		};

		const rowsFor = () => {
			if (table === "external_media_transcripts") return transcripts;
			if (table === "transcript_user_edits") return overlays;
			return [];
		};

		const finish = () => {
			if (op === "update" && payload) writes.push({ table, op, row: payload });
			if (op === "delete")
				writes.push({ table, op, row: Object.fromEntries(filters) });
			if (op !== "select") return { data: null, error: null };
			let rows = matchEq(rowsFor(), filters);
			const contains = filters.find(([k]) => k === "contains:parts_json");
			if (contains) {
				const needle = (contains[1] as { parts?: Array<{ fileId?: string }> })
					?.parts?.[0]?.fileId;
				rows = rows.filter((row) => {
					const parts = (
						row.parts_json as { parts?: Array<{ fileId?: string }> }
					)?.parts;
					return Array.isArray(parts) && parts.some((p) => p.fileId === needle);
				});
			}
			return { data: rows, error: null };
		};

		builder.maybeSingle = () => {
			const { data, error } = finish();
			const row = Array.isArray(data) ? (data[0] ?? null) : data;
			return Promise.resolve({ data: row, error });
		};
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable
		builder.then = (
			onFulfilled: (v: unknown) => unknown,
			onRejected?: (e: unknown) => unknown,
		) => Promise.resolve(finish()).then(onFulfilled, onRejected);

		return builder;
	};

	return { from, writes };
}

function ctxFor(supabase: ReturnType<typeof mockSupabase>, userId = "user-1") {
	return { userId, supabase: supabase as never };
}

function toolsAllowing(ids: string[] | "none") {
	const allowed = ids === "none" ? new Set<string>() : new Set(ids);
	return createTranscriptTools({
		listReadable: async () => allowed,
	});
}

async function call(
	name: "source_get_transcript" | "source_edit_transcript",
	args: Record<string, unknown>,
	supabase: ReturnType<typeof mockSupabase>,
	allowed: string[] | "none" = ["file-1"],
) {
	const tool = toolsAllowing(allowed).find((t) => t.name === name);
	assert.ok(tool?.handler);
	return tool.handler(args, ctxFor(supabase));
}

test("both tools are registered as server runtime", () => {
	for (const name of ["source_get_transcript", "source_edit_transcript"]) {
		const tool = ALL_TOOLS.find((t) => t.name === name);
		assert.ok(tool, `${name} is in ALL_TOOLS`);
		assert.equal(tool?.runtime, "server");
		assert.ok(tool?.handler);
	}
});

test("overlay source type follows the preview modal", () => {
	assert.equal(overlaySourceType("HighLevel"), "external");
	assert.equal(overlaySourceType("HighLevel"), "external");
});

test("parseTranscriptWords accepts text or word and skips junk", () => {
	assert.deepEqual(
		parseTranscriptWords({
			words: [
				{ text: "hi", start: 0, end: 1 },
				{ word: "there", start: 1, end: 2 },
				{ text: "", start: 2, end: 3 },
				{ text: "x", start: "nope", end: 4 },
			],
		}),
		[
			{ text: "hi", start: 0, end: 1 },
			{ text: "there", start: 1, end: 2 },
		],
	);
	assert.deepEqual(parseTranscriptWords(WORDS), WORDS);
	assert.deepEqual(parseTranscriptWords(null), []);
});

test("join / duration / language / processing-as-done", () => {
	assert.equal(joinTranscriptText(WORDS), "hello world");
	assert.equal(durationFromTranscript({ duration_sec: 12 }, WORDS), 12);
	assert.equal(durationFromTranscript({}, WORDS), 0.9);
	assert.equal(languageFromTranscript({ language: "es" }), "es");
	assert.equal(languageFromTranscript({}), null);
	assert.equal(
		effectiveTranscriptStatus({
			transcript_status: "processing",
			transcript_json: { words: WORDS },
			transcript_chunks_done: 4,
			transcript_chunks_total: 4,
		}),
		"done",
	);
	assert.equal(
		effectiveTranscriptStatus({
			transcript_status: "processing",
			transcript_json: { words: WORDS },
			transcript_chunks_done: 1,
			transcript_chunks_total: 4,
		}),
		"processing",
	);
});

test("effective layer uses the overlay; shared ignores it", () => {
	const overlay = [{ text: "hola", start: 0, end: 0.4 }];
	assert.deepEqual(
		pickEffectiveWords(WORDS, overlay, "effective").words,
		overlay,
	);
	assert.equal(pickEffectiveWords(WORDS, overlay, "effective").hasEdits, true);
	assert.deepEqual(pickEffectiveWords(WORDS, overlay, "shared").words, WORDS);
	assert.equal(pickEffectiveWords(WORDS, overlay, "shared").hasEdits, true);
	assert.equal(pickEffectiveWords(WORDS, null, "effective").hasEdits, false);
});

test("normalizeEditWords rejects empty, non-finite, and inverted ranges", () => {
	assert.deepEqual(normalizeEditWords(WORDS), WORDS);
	assert.throws(() => normalizeEditWords([]), McpToolError);
	assert.throws(() => normalizeEditWords("nope"), McpToolError);
	assert.throws(
		() => normalizeEditWords([{ text: "x", start: 2, end: 1 }]),
		McpToolError,
	);
	assert.throws(
		() => normalizeEditWords([{ text: "x", start: Number.NaN, end: 1 }]),
		McpToolError,
	);
});

function doneRow(id = "file-1", extra: Row = {}): Row {
	return {
		provider: extra.provider ?? "HighLevel",
		provider_file_id: id,
		transcript_status: "done",
		transcript_json: transcriptJson(),
		transcript_text: "hello world",
		filename: "talk.mp4",
		created_by: "user-1",
		...extra,
	};
}

test("format text is the full string with no words array", async () => {
	const db = mockSupabase({ transcripts: [doneRow()] });
	const out = (await call(
		"source_get_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
		},
		db,
	)) as Record<string, unknown>;
	assert.equal(out.format, "text");
	assert.equal(out.text, "hello world");
	assert.equal(out.wordCount, 2);
	assert.equal(out.words, undefined);
	assert.equal(out.hasEdits, false);
	assert.equal(out.ownerFileId, "file-1");
});

test("format words returns the timestamped list", async () => {
	const db = mockSupabase({ transcripts: [doneRow()] });
	const out = (await call(
		"source_get_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			format: "words",
		},
		db,
	)) as { words: typeof WORDS; text: string };
	assert.deepEqual(out.words, WORDS);
	assert.equal(out.text, "hello world");
});

test("effective layer overlays personal edits; shared does not", async () => {
	const overlay = [
		{ text: "hola", start: 0, end: 0.4 },
		{ text: "mundo", start: 0.45, end: 0.9 },
	];
	const db = mockSupabase({
		transcripts: [doneRow()],
		overlays: [
			{
				user_id: "user-1",
				source_type: "external",
				source_id: "file-1",
				edited_words: overlay,
			},
		],
	});
	const effective = (await call(
		"source_get_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			format: "text",
		},
		db,
	)) as { text: string; hasEdits: boolean };
	assert.equal(effective.text, "hola mundo");
	assert.equal(effective.hasEdits, true);

	const shared = (await call(
		"source_get_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			format: "text",
			layer: "shared",
		},
		db,
	)) as { text: string; hasEdits: boolean };
	assert.equal(shared.text, "hello world");
	assert.equal(shared.hasEdits, true);
});

test("unreachable files 404, not 403", async () => {
	const db = mockSupabase({ transcripts: [doneRow()] });
	await assert.rejects(
		() =>
			call(
				"source_get_transcript",
				{ provider: "HighLevel", fileId: "file-1" },
				db,
				"none",
			),
		(err: unknown) => {
			assert.ok(err instanceof McpToolError);
			assert.equal(err.status, 404);
			assert.match(err.message, /No transcript found/);
			return true;
		},
	);
});

test("a part fileId reads the logical owner's full transcript", async () => {
	const parts = {
		parts: [
			{ fileId: "p1", startSec: 0, endSec: 100 },
			{ fileId: "p2", startSec: 80, endSec: 200 },
		],
	};
	const db = mockSupabase({
		transcripts: [doneRow("p1", { parts_json: parts })],
	});
	const out = (await call(
		"source_get_transcript",
		{ provider: "HighLevel", fileId: "p2", format: "text" },
		db,
		["p1", "p2"],
	)) as { ownerFileId: string; text: string };
	assert.equal(out.ownerFileId, "p1");
	assert.equal(out.text, "hello world");
});

test("save writes the personal overlay on the logical id", async () => {
	const db = mockSupabase({ transcripts: [doneRow()] });
	const out = (await call(
		"source_edit_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			op: "save",
			words: [{ text: "hola", start: 0, end: 0.4 }],
		},
		db,
	)) as { op: string; hasEdits: boolean; ownerFileId: string };
	assert.equal(out.op, "save");
	assert.equal(out.hasEdits, true);
	assert.equal(out.ownerFileId, "file-1");
	const upsert = db.writes.find((w) => w.table === "transcript_user_edits");
	assert.equal(upsert?.op, "upsert");
	assert.equal(upsert?.row.source_type, "external");
	assert.equal(upsert?.row.source_id, "file-1");
	assert.equal(upsert?.row.edited_text, "hola");
});

test("apply writes the shared row and drops the overlay", async () => {
	const db = mockSupabase({ transcripts: [doneRow()] });
	const next = [{ text: "hola", start: 0, end: 0.4 }];
	const out = (await call(
		"source_edit_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			op: "apply",
			words: next,
		},
		db,
	)) as { hasEdits: boolean };
	assert.equal(out.hasEdits, false);
	const shared = db.writes.find(
		(w) => w.table === "external_media_transcripts",
	);
	assert.equal(shared?.op, "upsert");
	assert.deepEqual(
		(shared?.row.transcript_json as { words: unknown }).words,
		next,
	);
	assert.equal(shared?.row.transcript_text, "hola");
	assert.ok(
		db.writes.some(
			(w) => w.table === "transcript_user_edits" && w.op === "delete",
		),
	);
});

test("revert deletes the overlay only", async () => {
	const db = mockSupabase({
		transcripts: [doneRow()],
		overlays: [
			{
				user_id: "user-1",
				source_type: "external",
				source_id: "file-1",
				edited_words: [{ text: "hola", start: 0, end: 0.4 }],
			},
		],
	});
	const out = (await call(
		"source_edit_transcript",
		{
			provider: "HighLevel",
			fileId: "file-1",
			op: "revert",
		},
		db,
	)) as { hasEdits: boolean; wordCount: number };
	assert.equal(out.hasEdits, false);
	assert.equal(out.wordCount, 2);
	assert.ok(
		db.writes.every((w) => w.table !== "external_media_transcripts"),
		"shared row is not touched",
	);
	assert.ok(
		db.writes.some(
			(w) => w.table === "transcript_user_edits" && w.op === "delete",
		),
	);
});
