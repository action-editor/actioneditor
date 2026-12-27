/**
 * Moments: what a vision model saw at a time in a source file, kept as
 * searchable text (the source_moments table in supabase/schema.sql,
 * lib/source/vision/moments.ts), and the three search functions over a set of
 * files. The schema is read as text; the module runs against an in-memory
 * PostgREST double.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	DEFAULT_MOMENT_MODEL,
	dualWriteVisionFrames,
	fillMomentSpans,
	listMoments,
	markMomentsStatus,
	MOMENT_CHUNK,
	momentFileName,
	momentDetails,
	momentsFromUnderstandResult,
	entityTagsFromMoments,
	persistMomentDetails,
	sceneLineWithDetails,
	textLinesFromMoments,
	VLM_DETAIL_SOURCE,
	persistMomentChunk,
	roundT,
	sanitizeMomentRows,
	visionFramesFromMoments,
	type MomentRow,
} from "../lib/source/vision/moments";
import { jobHoldingFile, persistVisionIndexChunk } from "../lib/source/vision/persist";
import {
	schemaColumn,
	schemaFunction,
	schemaHasFunction,
	schemaHasRls,
	schemaIndex,
	schemaPrivileges,
	schemaTable,
	schemaTableStatements,
} from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const FUNCTIONS = ["search_moments", "search_text_regions", "search_tags"];

/** The function as supabase/schema.sql has it: its quoted signature, then the body as written. */
const fnSql = schemaFunction;

const squash = (s: string) => s.replace(/\s+/g, " ");

// ── Schema ──────────────────────────────────────────────────────────────

test("source_moments: one row per (file, time, model), searchable, service role only", () => {
	const table = schemaTableStatements("source_moments");
	assert.match(table, /UNIQUE \("provider", "provider_file_id", "t_sec", "model", "kind"\)/, "a retried chunk upserts on this key");
	assert.match(schemaColumn("source_moments", "kind"), /^"kind" "text" DEFAULT 'caption'::"text" NOT NULL$/);
	const kinds = /CONSTRAINT "source_moments_kind_check" CHECK \(\("kind" = ANY \(ARRAY\[([^\]]*)\]\)\)\)/.exec(table);
	assert.ok(kinds, "kind is a closed list");
	for (const kind of ["caption", "ask", "scene"]) assert.ok(kinds[1].includes(`'${kind}'::"text"`), kind);
	assert.match(schemaIndex("source_moments_search_idx"), /ON "public"\."source_moments" USING "gin" \("search_text"\);$/);
	assert.match(
		schemaIndex("source_moments_file_idx"),
		/ON "public"\."source_moments" USING "btree" \("provider", "provider_file_id", "t_sec"\);$/,
	);
	assert.ok(schemaHasRls("source_moments"));
	assert.equal(schemaPrivileges("source_moments"), 'GRANT ALL ON TABLE "public"."source_moments" TO "service_role";');
});

test("search_text is a stored English tsvector built from an immutable expression", () => {
	const m = /^"search_text" "tsvector" GENERATED ALWAYS AS \((.*)\) STORED$/.exec(schemaColumn("source_moments", "search_text"));
	assert.ok(m, "search_text is a stored generated column");
	const expr = m[1];
	assert.match(expr, /^"to_tsvector"\('"english"'::"regconfig", /);
	for (const col of ["caption", "setting", "action", "mood", "camera"]) {
		assert.ok(expr.includes(`COALESCE("${col}", ''::"text")`), `${col} is searchable`);
	}
	// concat_ws is STABLE, and Postgres refuses a generated column over it
	// ("generation expression is not immutable").
	assert.doesNotMatch(expr, /concat_ws|concat"?\(/i);
});

test("source_vision_index has its own moments status, model and error", () => {
	assert.equal(schemaColumn("source_vision_index", "moments_status"), `"moments_status" "text" DEFAULT 'none'::"text" NOT NULL`);
	assert.equal(schemaColumn("source_vision_index", "moments_model"), '"moments_model" "text"');
	assert.equal(schemaColumn("source_vision_index", "moments_error"), '"moments_error" "text"');
	assert.ok(
		schemaTable("source_vision_index").includes(
			`CONSTRAINT "source_vision_index_moments_status_check" CHECK (("moments_status" = ANY (ARRAY['none'::"text", 'running'::"text", 'done'::"text", 'failed'::"text", 'skipped'::"text"])))`,
		),
	);
});

test("each search function is service_role only", () => {
	for (const name of FUNCTIONS) {
		const grants = schemaPrivileges(name);
		assert.match(grants, /^REVOKE ALL ON FUNCTION [^\n]* FROM PUBLIC;$/m, `${name}: revoke all from public`);
		assert.match(grants, /^GRANT ALL ON FUNCTION [^\n]* TO "service_role";$/m, `${name}: granted to service_role`);
		assert.doesNotMatch(grants, /\b(anon|authenticated)\b/, `${name}: not the browser roles`);
		assert.match(fnSql(name), /unnest\(p_providers, p_file_ids\) as u\(provider, file_id\)/, `${name} takes parallel arrays`);
	}
});

test("the functions return what search reads", () => {
	const shapes: Record<string, string> = {
		search_moments:
			"provider text, file_id text, t0 double precision, t1 double precision, rank real, snippet text, still_url text, kind text",
		search_text_regions:
			"provider text, file_id text, t0 double precision, t1 double precision, rank real, snippet text, score double precision",
		search_tags: "provider text, file_id text, t_sec double precision, kind text, label text, score double precision",
	};
	// The schema file quotes each name and each type that is one word.
	const quoted = (cols: string) =>
		cols
			.split(", ")
			.map((col) => {
				const [name, ...type] = col.split(" ");
				return `"${name}" ${type.length === 1 ? `"${type[0]}"` : type.join(" ")}`;
			})
			.join(", ")
			.replace('"real"', "real");
	for (const [name, cols] of Object.entries(shapes)) {
		assert.ok(fnSql(name).includes(`) RETURNS TABLE(${quoted(cols)})\n`), `${name} returns (${cols})`);
	}
});

test("search_moments: English websearch, rank, highlighted snippet, capped limit", () => {
	const fn = squash(fnSql("search_moments"));
	assert.match(fn, /websearch_to_tsquery\('english', p_q\)/);
	assert.match(fn, /ts_rank_cd\(m\.search_text, tsq\)/);
	assert.match(fn, /ts_headline\( 'english', concat_ws\(' ', m\.caption, m\.setting, m\.action, m\.mood, m\.camera\), tsq, 'MaxWords=18, MinWords=8, StartSel=\*\*, StopSel=\*\*' \)/);
	assert.match(fn, /where m\.search_text @@ tsq/);
	assert.match(fn, /\(p_from is null or coalesce\(m\.t_end_sec, m\.t_sec\) >= p_from\) and \(p_to is null or m\.t_sec <= p_to\)/);
	assert.match(fn, /order by rank desc, m\.t_sec/);
	assert.match(fn, /limit greatest\(1, least\(coalesce\(p_limit, 100\), 400\)\)/);
});

test("search_text_regions repeats the GIN index expression word for word", () => {
	const expr = "to_tsvector('simple', coalesce(text, ''))";
	const fn = fnSql("search_text_regions");
	assert.ok(fn.includes(`where ${expr} @@ tsq`), "the WHERE uses the indexed expression");
	assert.ok(fn.includes("websearch_to_tsquery('simple', p_q)"));
	assert.ok(fn.includes("r.text as snippet") && fn.includes("r.text_score as score"));
	assert.ok(
		schemaIndex("source_text_regions_text_fts").includes(
			`USING "gin" ("to_tsvector"('"simple"'::"regconfig", COALESCE("text", ''::"text")))`,
		),
		"the index this must match",
	);
});

test("search_tags: objects by exact label, entities by label substring", () => {
	const fn = squash(fnSql("search_tags"));
	assert.match(fn, /select distinct lower\(trim\(t\.term\)\) as term from unnest\(p_terms\)/);
	assert.match(fn, /from public\.source_object_tags o where o\.label = any \(array\(select terms\.term from terms\)\)/);
	assert.match(fn, /'object'::text as kind/);
	assert.match(fn, /from obj o join k on k\.provider = o\.provider and k\.file_id = o\.provider_file_id/);
	assert.match(fn, /union all select e\.provider, e\.provider_file_id, e\.t_sec, e\.kind, e\.label, e\.score from ent e join k on/);
	assert.match(fn, /from public\.source_entity_tags e where exists \(/);
	assert.match(fn, /strpos\(lower\(e\.label\), terms\.term\) > 0/);
	assert.match(fn, /limit greatest\(1, least\(coalesce\(p_limit, 200\), 1000\)\)/);
});

test("the vector searches are not in Postgres: the vectors are in the store", () => {
	for (const name of ["match_source_segments_any", "match_source_segments_clip_any"]) {
		assert.equal(schemaHasFunction(name), false, name);
	}
});

// ── In-memory PostgREST double ─────────────────────────────────────────

type Row = Record<string, unknown>;
type Call = {
	table: string;
	op: "select" | "upsert" | "update" | "rpc" | "delete" | "insert";
	payload?: unknown;
	options?: { onConflict?: string; ignoreDuplicates?: boolean };
	filters: Array<["eq" | "in" | "neq" | "notnull" | "gte" | "or", string, unknown]>;
	order: string[];
	range?: [number, number];
};

function memorySupabase(
	tables: Record<string, Row[]> = {},
	opts: { fail?: string; before?: (call: Call, tables: Record<string, Row[]>) => void } = {},
) {
	const calls: Call[] = [];
	let nextId = 1;
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [], order: [] };
		let returning = false;
		const matches = (row: Row) =>
			call.filters.every(([kind, col, v]) =>
				kind === "or"
					? // PostgREST's or(): "col.is.null,col.neq.value" is the only form the code sends.
						String(col)
							.split(",")
							.some((part) => {
								const [c, op, value] = part.split(".");
								return op === "is" ? (row[c] ?? null) === null : op === "neq" ? row[c] !== value : row[c] === value;
							})
					: kind === "eq"
					? row[col] === v
					: kind === "neq"
						? row[col] !== v
						: kind === "notnull"
							? row[col] != null
							: kind === "gte"
								? Number(row[col]) >= Number(v)
								: (v as unknown[]).includes(row[col]),
			);
		const run = (): { data: unknown; error: { message: string } | null } => {
			calls.push(call);
			opts.before?.(call, tables);
			if (opts.fail === `${table}.${call.op}`) return { data: null, error: { message: `${table} ${call.op} failed` } };
			tables[table] ??= [];
			const rows = tables[table];
			if (call.op === "upsert") {
				const keys = String(call.options?.onConflict ?? "id").split(",");
				const inserted: Row[] = [];
				for (const item of (Array.isArray(call.payload) ? call.payload : [call.payload]) as Row[]) {
					const hit = rows.find((r) => keys.every((k) => r[k] === item[k]));
					if (hit) {
						if (!call.options?.ignoreDuplicates) Object.assign(hit, item);
						continue;
					}
					const row = { id: `row-${nextId++}`, ...item };
					rows.push(row);
					inserted.push(row);
				}
				return { data: returning ? inserted.map((r) => ({ ...r })) : null, error: null };
			}
			if (call.op === "update") {
				const hit = rows.filter(matches);
				for (const r of hit) Object.assign(r, call.payload);
				return { data: returning ? hit.map((r) => ({ ...r })) : null, error: null };
			}
			if (call.op === "delete") {
				tables[table] = rows.filter((r) => !matches(r));
				return { data: null, error: null };
			}
			if (call.op === "insert") {
				for (const item of (Array.isArray(call.payload) ? call.payload : [call.payload]) as Row[]) {
					rows.push({ id: `row-${nextId++}`, ...item });
				}
				return { data: null, error: null };
			}
			const sorted = rows.filter(matches).sort((a, b) => {
				for (const col of call.order) {
					const x = a[col] as number | string;
					const y = b[col] as number | string;
					if (x !== y) return x < y ? -1 : 1;
				}
				return 0;
			});
			const page = call.range ? sorted.slice(call.range[0], call.range[1] + 1) : sorted;
			return { data: page.map((r) => ({ ...r })), error: null };
		};
		const builder: Record<string, unknown> = {
			select: () => {
				if (call.op !== "select") returning = true;
				return builder;
			},
			eq: (col: string, v: unknown) => {
				call.filters.push(["eq", col, v]);
				return builder;
			},
			in: (col: string, v: unknown) => {
				call.filters.push(["in", col, v]);
				return builder;
			},
			gte: (col: string, v: unknown) => {
				call.filters.push(["gte", col, v]);
				return builder;
			},
			neq: (col: string, v: unknown) => {
				call.filters.push(["neq", col, v]);
				return builder;
			},
			or: (filter: string) => {
				call.filters.push(["or", filter, null]);
				return builder;
			},
			not: (col: string, _op: string, _v: unknown) => {
				call.filters.push(["notnull", col, null]);
				return builder;
			},
			delete: () => {
				call.op = "delete";
				return builder;
			},
			insert: (payload: unknown) => {
				call.op = "insert";
				call.payload = payload;
				return builder;
			},
			order: (col: string) => {
				call.order.push(col);
				return builder;
			},
			range: (a: number, z: number) => {
				call.range = [a, z];
				return builder;
			},
			upsert: (payload: unknown, options?: Call["options"]) => {
				call.op = "upsert";
				call.payload = payload;
				call.options = options;
				return builder;
			},
			update: (payload: unknown) => {
				call.op = "update";
				call.payload = payload;
				return builder;
			},
			maybeSingle: () => {
				const r = run();
				return Promise.resolve({ data: Array.isArray(r.data) ? (r.data[0] ?? null) : r.data, error: r.error });
			},
		};
		// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
		builder.then = (ok: (v: unknown) => unknown, fail?: (e: unknown) => unknown) => Promise.resolve(run()).then(ok, fail);
		return builder;
	};
	const rpc = (name: string, payload: unknown) => {
		const call: Call = { table: `rpc:${name}`, op: "rpc", payload, filters: [], order: [] };
		calls.push(call);
		if (opts.fail === `rpc.${name}`) return Promise.resolve({ data: null, error: { message: `${name} failed` } });
		return Promise.resolve({ data: 0, error: null });
	};
	return { client: { from, rpc } as unknown as SupabaseClient, calls, tables };
}

// ── Rows ────────────────────────────────────────────────────────────────

test("roundT keeps three decimal places", () => {
	assert.equal(roundT(1.23456), 1.235);
	assert.equal(roundT(12), 12);
	assert.equal(roundT(0.0004), 0);
	assert.equal(MOMENT_CHUNK, 8);
});

test("sanitizeMomentRows rounds, clips, defaults and drops", () => {
	const long = `  ${"x".repeat(2500)}  `;
	const rows = sanitizeMomentRows([
		{ tSec: 4.00049, tEndSec: 9.87654, kind: "scene", caption: "  a dog on a beach  ", mood: " calm ", stillUrl: " https://x/4.jpg " },
		{ tSec: 1.2345, tEndSec: 0.5, caption: long, setting: "", kind: "bogus" },
		{ tSec: 2, structured: { answer: "yes" }, kind: "ask" },
		{ tSec: 3, setting: "a kitchen" },
		{ tSec: 3.5, caption: "x", structured: {} , stillUrl: `https://x/${"y".repeat(2100)}` },
		{ tSec: -1, caption: "before the start" },
		{ tSec: Number.NaN, caption: "no time" },
		{ caption: "no time at all" },
		{ tSec: null, caption: "null is not zero" },
		null,
		"text",
	]);
	assert.deepEqual(
		rows.map((r) => r.tSec),
		[1.235, 2, 3.5, 4],
		"sorted; no caption and no structured, negative and missing times dropped",
	);
	const [clipped, asked, empty, scene] = rows;
	assert.equal(clipped.caption?.length, 2000, "trimmed then cut to 2000");
	assert.equal(clipped.tEndSec, null, "an end before the start is dropped");
	assert.equal(clipped.kind, "caption", "an unknown kind is a caption");
	assert.equal(clipped.setting, undefined, "an empty string is no value");
	assert.deepEqual(asked, { tSec: 2, tEndSec: null, kind: "ask", structured: { answer: "yes" }, stillUrl: null });
	assert.equal(empty.structured, undefined, "an empty object is not structure");
	assert.equal(empty.stillUrl, null, "a URL too long to keep whole is dropped, not cut");
	assert.deepEqual(scene, {
		tSec: 4,
		tEndSec: 9.877,
		kind: "scene",
		caption: "a dog on a beach",
		mood: "calm",
		stillUrl: "https://x/4.jpg",
	});
	assert.deepEqual(sanitizeMomentRows("nope"), []);
	assert.deepEqual(sanitizeMomentRows(undefined), []);
});

test("sanitizeMomentRows keeps one moment per time, the last", () => {
	const rows = sanitizeMomentRows([
		{ tSec: 5.0001, caption: "first" },
		{ tSec: 5, caption: "second" },
		{ tSec: 5, tEndSec: 5, caption: "same end is fine" },
	]);
	assert.equal(rows.length, 1, "one upsert cannot touch a row twice");
	assert.deepEqual(rows[0], { tSec: 5, tEndSec: 5, kind: "caption", caption: "same end is fine", stillUrl: null });
});

// ── Persist and read ────────────────────────────────────────────────────

test("persistMomentChunk upserts on the moment key and returns the count", async () => {
	const db = memorySupabase();
	const chunk = {
		provider: " HighLevel ",
		fileId: "f1",
		model: "qwen3vl-8b",
		moments: [
			{ tSec: 10, kind: "scene" as const, caption: "B", stillUrl: "https://x/10.jpg" },
			{ tSec: 0, tEndSec: 4, kind: "caption" as const, caption: "A", setting: "beach", structured: { n: 1 } },
			{ tSec: 20, kind: "scene" as const },
		],
	};
	assert.equal(await persistMomentChunk(db.client, chunk), 2);
	const call = db.calls.find((c) => c.op === "upsert") as (typeof db.calls)[number];
	assert.equal(call.table, "source_moments");
	assert.equal(call.op, "upsert");
	assert.deepEqual(call.options, { onConflict: "provider,provider_file_id,t_sec,model,kind" });
	// Every write stamps its time: a reindex tells new rows from old ones by it.
	const written = call.payload as Array<Record<string, unknown>>;
	assert.ok(written.every((row) => typeof row.created_at === "string"));
	assert.deepEqual(written.map(({ created_at: _at, ...row }) => row), [
		{
			provider: "HighLevel",
			provider_file_id: "f1",
			t_sec: 0,
			t_end_sec: 4,
			model: "qwen3vl-8b",
			kind: "caption",
			caption: "A",
			setting: "beach",
			action: null,
			mood: null,
			camera: null,
			structured: { n: 1 },
			still_url: null,
		},
		{
			provider: "HighLevel",
			provider_file_id: "f1",
			t_sec: 10,
			t_end_sec: null,
			model: "qwen3vl-8b",
			kind: "scene",
			caption: "B",
			setting: null,
			action: null,
			mood: null,
			camera: null,
			structured: null,
			still_url: "https://x/10.jpg",
		},
	]);
	// A retried chunk lands on the same rows.
	await persistMomentChunk(db.client, chunk);
	assert.equal(db.tables.source_moments.length, 2);

	const before = db.calls.length;
	assert.equal(await persistMomentChunk(db.client, { ...chunk, moments: [] }), 0);
	assert.equal(db.calls.length, before, "nothing to write, no request");
	await assert.rejects(persistMomentChunk(db.client, { ...chunk, model: " " }), /model/);
	const failing = memorySupabase({}, { fail: "source_moments.upsert" });
	await assert.rejects(persistMomentChunk(failing.client, chunk), /source_moments upsert failed/);
});

test("persistMomentChunk mirrors its scene lines into vision_frames, and a failed mirror still counts the chunk", async () => {
	const db = memorySupabase();
	const chunk = {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen3vl-8b",
		moments: [
			{ tSec: 10, kind: "scene" as const, caption: "a ladder", stillUrl: "https://x/10.jpg" },
			{ tSec: 20, kind: "ask" as const, caption: "yes", structured: { answer: "yes" } },
			{ tSec: 30, kind: "scene" as const, caption: "a bedroom" },
		],
	};
	assert.equal(await persistMomentChunk(db.client, chunk, { filename: "foldhome.mp4" }), 3);
	assert.equal(db.tables.source_moments.length, 3, "every kind is a moment");
	const [transcript] = db.tables.external_media_transcripts;
	assert.equal(transcript.filename, "foldhome.mp4", "the file name the job gave");
	assert.deepEqual(transcript.vision_frames, [
		{ t: 10, description: "a ladder", image_url: "https://x/10.jpg" },
		{ t: 30, description: "a bedroom" },
	]);

	// The same chunk again: the lines replace themselves, nothing doubles.
	await persistMomentChunk(db.client, chunk, { filename: "foldhome.mp4" });
	assert.equal((db.tables.external_media_transcripts[0].vision_frames as unknown[]).length, 2);

	// No name: the transcript row is named by the file id, as dualWriteVisionFrames does.
	const unnamed = memorySupabase();
	await persistMomentChunk(unnamed.client, { ...chunk, provider: "HighLevel", fileId: "h1" });
	assert.equal(unnamed.tables.external_media_transcripts[0].filename, "h1");

	// A mirror that cannot read the transcript row does not fail the chunk: the moments are saved.
	const warned: unknown[][] = [];
	const warn = console.warn;
	console.warn = (...a: unknown[]) => warned.push(a);
	try {
		const failing = memorySupabase({}, { fail: "external_media_transcripts.select" });
		assert.equal(await persistMomentChunk(failing.client, chunk), 3);
		assert.equal(failing.tables.source_moments.length, 3);
		assert.match(String(warned[0]?.[0] ?? ""), /vision_frames mirror failed/);
	} finally {
		console.warn = warn;
	}
});

test("momentFileName reads args.file or the matching args.files[] entry", () => {
	assert.equal(momentFileName({ file: { provider: "Campaign", fileId: "c1", name: "a.mp4" } }, "Campaign", "c1"), "a.mp4");
	assert.equal(momentFileName({ file: { provider: "Campaign", fileId: "c1", name: "a.mp4" } }, "Campaign", "c2"), undefined);
	assert.equal(
		momentFileName(
			{ files: [{ provider: "SharedStorage", fileId: "b1", name: "b.mp4" }, { provider: "SharedStorage", fileId: "b2", name: "c.mp4" }] },
			"SharedStorage",
			"b2",
		),
		"c.mp4",
	);
	assert.equal(momentFileName({ files: [{ provider: "SharedStorage", fileId: "b1" }] }, "SharedStorage", "b1"), undefined);
	assert.equal(momentFileName(null, "SharedStorage", "b1"), undefined);
});

test("fill_moment_spans runs each scene to the next scene of its model, nulls only, service role only", () => {
	const fn = squash(schemaFunction("fill_moment_spans"));
	assert.ok(fn.startsWith('CREATE OR REPLACE FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") RETURNS integer'));
	assert.match(fn, /lead\(m\.t_sec\) over \(partition by m\.model order by m\.t_sec\)/, "the next scene of the same model");
	assert.match(fn, /and m\.kind = 'scene'/, "a describe's span is its own");
	assert.match(fn, /where m\.t_end_sec is null/, "nulls only");
	assert.match(fn, /case when v_duration > m\.t_sec then v_duration end/, "the last scene runs to the file's duration");
	assert.match(fn, /from public\.source_vision_index v/);
	assert.match(fn, /from public\.external_media_transcripts e/);
	assert.equal(
		schemaPrivileges("fill_moment_spans"),
		[
			'REVOKE ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") FROM PUBLIC;',
			'GRANT ALL ON FUNCTION "public"."fill_moment_spans"("p_provider" "text", "p_file_id" "text") TO "service_role";',
		].join("\n"),
	);
});

test("fillMomentSpans calls the function per file and logs a failure instead of throwing", async () => {
	const db = memorySupabase();
	await fillMomentSpans(db.client, [
		{ provider: "Campaign", fileId: "c1" },
		{ provider: "SharedStorage", fileId: "b1" },
	]);
	assert.deepEqual(
		db.calls.map((c) => [c.table, c.op, c.payload]),
		[
			["rpc:fill_moment_spans", "rpc", { p_provider: "Campaign", p_file_id: "c1" }],
			["rpc:fill_moment_spans", "rpc", { p_provider: "SharedStorage", p_file_id: "b1" }],
		],
	);
	const warned: unknown[][] = [];
	const warn = console.warn;
	console.warn = (...a: unknown[]) => warned.push(a);
	try {
		const failing = memorySupabase({}, { fail: "rpc.fill_moment_spans" });
		await fillMomentSpans(failing.client, [{ provider: "SharedStorage", fileId: "b1" }]);
		assert.match(String(warned[0]?.[0] ?? ""), /fill_moment_spans SharedStorage\/b1: fill_moment_spans failed/);
	} finally {
		console.warn = warn;
	}
});

test("listMoments reads one file in time order, every page, optionally one model", async () => {
	const db = memorySupabase({
		source_moments: [
			{ provider: "HighLevel", provider_file_id: "f1", t_sec: 8, t_end_sec: null, model: "b", kind: "scene", caption: "late", still_url: null, structured: null },
			{ provider: "HighLevel", provider_file_id: "f1", t_sec: 2, t_end_sec: 6, model: "b", kind: "caption", caption: "early b", setting: "beach", still_url: "u2", structured: null },
			{ provider: "HighLevel", provider_file_id: "f1", t_sec: 2, t_end_sec: null, model: "a", kind: "ask", caption: "yes", still_url: null, structured: { answer: "yes" } },
			{ provider: "HighLevel", provider_file_id: "f2", t_sec: 1, model: "a", kind: "scene", caption: "other file" },
			{ provider: "SharedStorage", provider_file_id: "f1", t_sec: 1, model: "a", kind: "scene", caption: "other provider" },
		],
	});
	const all = await listMoments(db.client, { provider: "HighLevel", fileId: "f1" });
	assert.deepEqual(
		all.map((m) => [m.tSec, m.caption]),
		[
			[2, "yes"],
			[2, "early b"],
			[8, "late"],
		],
	);
	assert.deepEqual(all[1], { tSec: 2, tEndSec: 6, kind: "caption", caption: "early b", setting: "beach", stillUrl: "u2" });
	assert.deepEqual(all[0].structured, { answer: "yes" });
	const onlyB = await listMoments(db.client, { provider: "HighLevel", fileId: "f1", model: "b" });
	assert.deepEqual(
		onlyB.map((m) => m.caption),
		["early b", "late"],
	);

	const many = memorySupabase({
		source_moments: Array.from({ length: 1001 }, (_, i) => ({
			provider: "HighLevel",
			provider_file_id: "long",
			t_sec: i,
			model: "a",
			kind: "caption",
			caption: `moment ${i}`,
		})),
	});
	const long = await listMoments(many.client, { provider: "HighLevel", fileId: "long" });
	assert.equal(long.length, 1001, "a second page is read");
	assert.equal(many.calls.length, 2);
});

test("markMomentsStatus never writes the face index status, and creates a missing row at none", async () => {
	const db = memorySupabase({
		source_vision_index: [
			{
				provider: "HighLevel",
				provider_file_id: "f1",
				user_id: "u-old",
				pipeline_id: "p-old",
				status: "done",
				labels: ["person"],
				error: null,
				moments_status: "none",
				moments_model: null,
				moments_error: null,
			},
		],
	});
	await markMomentsStatus(db.client, {
		userId: "u1",
		files: [
			{ provider: "HighLevel", fileId: "f1" },
			{ provider: "HighLevel", fileId: "f2" },
			{ provider: "HighLevel", fileId: "f1" },
			{ provider: "", fileId: "nope" },
		],
		status: "running",
		model: "qwen3vl-8b",
	});
	const [f1, f2] = db.tables.source_vision_index;
	assert.equal(f1.status, "done", "the face index status is kept");
	assert.deepEqual(f1.labels, ["person"]);
	assert.equal(f1.pipeline_id, "p-old", "an omitted pipelineId keeps the row's");
	assert.equal(f1.moments_status, "running");
	assert.equal(f1.moments_model, "qwen3vl-8b");
	assert.equal(f1.user_id, "u-old", "the row stays with who had the file indexed first");
	assert.equal(f2.status, "none", "a new row starts the face index at none");
	assert.equal(f2.moments_status, "running");
	assert.equal(f2.pipeline_id, null);
	assert.equal(f2.user_id, "u1");
	for (const call of db.calls) {
		if (call.op === "update") assert.equal("status" in (call.payload as Row), false, "an update never carries status");
		if (call.op === "upsert") assert.deepEqual(call.options, { onConflict: "provider,provider_file_id", ignoreDuplicates: true });
	}

	await markMomentsStatus(db.client, {
		userId: "u1",
		files: [{ provider: "HighLevel", fileId: "f1" }],
		status: "failed",
		error: "x".repeat(800),
		pipelineId: "p-new",
	});
	assert.equal(f1.status, "done");
	assert.equal(f1.moments_status, "failed");
	assert.equal(f1.moments_model, "qwen3vl-8b", "an omitted model keeps the row's");
	assert.equal(String(f1.moments_error).length, 500);
	assert.equal(f1.pipeline_id, "p-new");
	await markMomentsStatus(db.client, { userId: "u1", files: [{ provider: "HighLevel", fileId: "f1" }], status: "done" });
	assert.equal(f1.moments_error, null, "a later status clears the error");
});

test("markMomentsStatus updates a row another writer made after its read", async () => {
	const db = memorySupabase(
		{},
		{
			before: (call, tables) => {
				if (call.table === "source_vision_index" && call.op === "upsert") {
					tables.source_vision_index = [
						{ provider: "SharedStorage", provider_file_id: "b1", user_id: "u2", status: "running", labels: [], moments_status: "none" },
					];
				}
			},
		},
	);
	await markMomentsStatus(db.client, { userId: "u1", files: [{ provider: "SharedStorage", fileId: "b1" }], status: "running", model: "m" });
	const [row] = db.tables.source_vision_index;
	assert.equal(db.tables.source_vision_index.length, 1);
	assert.equal(row.status, "running", "the face index run that made the row is not reset");
	assert.equal(row.moments_status, "running", "the insert was skipped, so the row is updated");
	assert.equal(row.user_id, "u2");
	assert.equal(row.moments_model, "m");
});

test("markMomentsStatus with no files makes no request, and throws on a failed write", async () => {
	const db = memorySupabase();
	await markMomentsStatus(db.client, { userId: "u1", files: [], status: "running" });
	assert.equal(db.calls.length, 0);
	const failing = memorySupabase({}, { fail: "source_vision_index.upsert" });
	await assert.rejects(
		markMomentsStatus(failing.client, { userId: "u1", files: [{ provider: "SharedStorage", fileId: "b1" }], status: "running" }),
		/source_vision_index upsert failed/,
	);
});

// ── From a media_understand result ─────────────────────────────────────

const FILE = { provider: "HighLevel", fileId: "f1" };

test("a scene timeline gives one scene moment per frame", () => {
	const chunk = momentsFromUnderstandResult(
		{ mode: "describe", clipTimeline: true, file: FILE },
		{
			ok: true,
			durationSec: 30,
			frames: [
				{ t: 10, description: "A woman cooks pasta", structured: { setting: "kitchen", action: "cooking", mood: "cozy", camera: "close-up", caption: "ignored" } },
				{ t: 0, description: "A man walks on a beach", imageUrl: "https://x/0.jpg" },
				{ t: 5, description: "   " },
			],
			sceneChanges: [{ t: 9.5, score: 0.6 }],
			visionReady: true,
		},
	);
	assert.ok(chunk);
	assert.equal(chunk.model, DEFAULT_MOMENT_MODEL, "the box's result names no model");
	assert.equal(chunk.provider, "HighLevel");
	assert.equal(chunk.fileId, "f1");
	assert.deepEqual(chunk.moments, [
		{ tSec: 0, tEndSec: null, kind: "scene", caption: "A man walks on a beach", stillUrl: "https://x/0.jpg" },
		{
			tSec: 10,
			tEndSec: null,
			kind: "scene",
			caption: "A woman cooks pasta",
			setting: "kitchen",
			action: "cooking",
			mood: "cozy",
			camera: "close-up",
			stillUrl: null,
		},
	]);
});

test("the tab's model name wins, and tOffsetSec moves a clip's clock onto the file's", () => {
	const chunk = momentsFromUnderstandResult(
		{ clipTimeline: true, model: "from-args", file: { ...FILE, tOffsetSec: 30 } },
		{ ok: true, model: "qwen2.5-vl-3b", frames: [{ t: 1.5, description: "a cut" }], where: "browser" },
	);
	assert.equal(chunk?.model, "qwen2.5-vl-3b");
	assert.equal(chunk?.moments[0].tSec, 31.5);
	const fromArgs = momentsFromUnderstandResult(
		{ clipTimeline: true, model: "from-args", file: FILE },
		{ ok: true, frames: [{ t: 1, description: "a cut" }] },
	);
	assert.equal(fromArgs?.model, "from-args");
});

test("a describe gives one caption moment over its stills' span", () => {
	const result = {
		ok: true,
		mode: "describe",
		text: "{}",
		structured: { caption: "Two dogs on a beach", setting: "beach", action: "running", mood: "playful", camera: "wide" },
		frames: [
			{ label: "Picture 1 (t=12.00s)", time: 12, imageUrl: "https://x/12.jpg" },
			{ label: "Picture 2 (t=4.00s)", time: 4, imageUrl: "https://x/4.jpg" },
			{ label: "Picture 3 (t=8.00s)", time: 8, imageUrl: "https://x/8.jpg" },
		],
		visionReady: true,
	};
	const chunk = momentsFromUnderstandResult({ mode: "describe", times: [12, 4, 8], file: { ...FILE, tOffsetSec: 100 } }, result);
	assert.deepEqual(chunk?.moments, [
		{
			tSec: 104,
			tEndSec: 112,
			kind: "caption",
			caption: "Two dogs on a beach",
			setting: "beach",
			action: "running",
			mood: "playful",
			camera: "wide",
			stillUrl: "https://x/4.jpg",
		},
	]);
	// No times asked for: the box chose them, and the stills say which.
	const chosen = momentsFromUnderstandResult({ file: FILE }, result);
	assert.equal(chosen?.moments[0].tSec, 4);
	assert.equal(chosen?.moments[0].tEndSec, 12);
	// Pictures with no time are not on the file's clock.
	assert.equal(
		momentsFromUnderstandResult(
			{ mode: "describe", file: FILE },
			{ ...result, frames: [{ label: "Picture 1", time: null, imageUrl: null }] },
		),
		null,
	);
	assert.equal(
		momentsFromUnderstandResult({ mode: "describe", times: [1], file: FILE }, { ...result, structured: { caption: " " } }),
		null,
	);
});

test("an ask gives one ask moment whose caption is the answer", () => {
	const chunk = momentsFromUnderstandResult(
		{ mode: "ask", question: " Is there a dog? ", times: [3, 7], file: FILE },
		{
			ok: true,
			mode: "ask",
			structured: { answer: "Yes, a brown dog", evidence: "A dog sits by the door" },
			frames: [
				{ label: "Picture 1", time: 3, imageUrl: null },
				{ label: "Picture 2", time: 7, imageUrl: null },
			],
			model: "qwen2.5-vl-3b",
		},
	);
	assert.deepEqual(chunk, {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen2.5-vl-3b",
		moments: [
			{
				tSec: 3,
				tEndSec: 7,
				kind: "ask",
				caption: "Yes, a brown dog",
				structured: { question: "Is there a dog?", answer: "Yes, a brown dog", evidence: "A dog sits by the door" },
				stillUrl: null,
			},
		],
	});
	assert.equal(
		momentsFromUnderstandResult({ mode: "ask", question: "?", times: [1], file: FILE }, { ok: true, structured: { answer: "" } }),
		null,
	);
});

test("no file, a failed run, or another mode keeps nothing", () => {
	const timeline = { ok: true, frames: [{ t: 0, description: "x" }] };
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true }, timeline), null);
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true, file: { provider: "HighLevel" } }, timeline), null);
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true, file: { provider: " ", fileId: "f1" } }, timeline), null);
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true, file: FILE }, { ...timeline, ok: false }), null);
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true, file: FILE }, null), null);
	assert.equal(momentsFromUnderstandResult({ clipTimeline: true, file: FILE }, { ok: true, frames: [] }), null);
	// An objects or ocr answer over a span keeps its names or text under its
	// own kind, with no caption, so it never overwrites a describe at the time.
	const objects = momentsFromUnderstandResult(
		{ mode: "objects", times: [1, 4], file: FILE },
		{ ok: true, structured: { people: ["a"], products: [" Casita "], logos: [], furniture: ["sofa"], other: [] }, frames: [] },
	);
	assert.deepEqual(objects?.moments, [
		{ tSec: 1, tEndSec: 4, kind: "objects", structured: { people: ["a"], products: ["Casita"] }, stillUrl: null },
	]);
	assert.equal(
		momentsFromUnderstandResult(
			{ mode: "objects", times: [1], file: FILE },
			{ ok: true, structured: { people: [], products: [], logos: [], furniture: ["sofa"], other: ["x"] }, frames: [] },
		),
		null,
		"furniture and other are not names",
	);
	const ocr = momentsFromUnderstandResult(
		{ mode: "ocr", times: [2], file: { ...FILE, tOffsetSec: 10 } },
		{ ok: true, structured: { text: " Casita $60k\nFoldhome " }, frames: [] },
	);
	assert.deepEqual(ocr?.moments, [{ tSec: 12, tEndSec: 12, kind: "ocr", structured: { onScreenText: "Casita $60k\nFoldhome" }, stillUrl: null }]);
	assert.equal(momentsFromUnderstandResult({ mode: "ocr", times: [2], file: FILE }, { ok: true, structured: { text: "" }, frames: [] }), null);
	assert.equal(momentsFromUnderstandResult({ mode: "compare", times: [2], file: FILE }, { ok: true, structured: { samePerson: true }, frames: [] }), null);
});

test("a describe keeps the names and on-screen text it gave, in structured", () => {
	const chunk = momentsFromUnderstandResult(
		{ mode: "describe", times: [3, 8], file: FILE },
		{
			ok: true,
			structured: { caption: "a kit", setting: "yard", people: ["Galileo"], logos: ["Foldhome"], products: [], onScreenText: "Casita $60k" },
			frames: [],
		},
	);
	assert.deepEqual(chunk?.moments[0].structured, { people: ["Galileo"], logos: ["Foldhome"], onScreenText: "Casita $60k" });
	assert.equal(chunk?.moments[0].caption, "a kit");
	assert.equal(chunk?.moments[0].setting, "yard");
	const plain = momentsFromUnderstandResult(
		{ mode: "describe", times: [3], file: FILE },
		{ ok: true, structured: { caption: "a kit", people: [], logos: [], products: [], onScreenText: "" }, frames: [] },
	);
	assert.equal(plain?.moments[0].structured, undefined, "nothing named, nothing kept");
});

// ── details: names and on-screen text into the tag and text tables ──────

test("momentDetails cleans the lists and text; the tag and text rows come from them", () => {
	assert.equal(momentDetails(null), null);
	assert.equal(momentDetails({ people: [], onScreenText: "  " }), null);
	assert.deepEqual(momentDetails({ people: [" Galileo ", 3, ""], logos: ["Foldhome"], onScreenText: ` ${"x".repeat(600)} `, extra: 1 }), {
		people: ["Galileo"],
		logos: ["Foldhome"],
		onScreenText: "x".repeat(500),
	});
	const rows: MomentRow[] = [
		{ tSec: 3, tEndSec: 8, kind: "caption", caption: "a kit", structured: { people: ["Galileo"], logos: ["Foldhome", "foldhome"], products: ["Casita"], onScreenText: "Casita $60k" } },
		{ tSec: 9, kind: "scene", caption: "plain" },
		{ tSec: 12, tEndSec: null, kind: "ocr", structured: { onScreenText: "Order now" } },
	];
	assert.deepEqual(entityTagsFromMoments(rows), [
		{ tSec: 3, kind: "person", label: "Galileo" },
		{ tSec: 3, kind: "logo", label: "Foldhome" },
		{ tSec: 3, kind: "product", label: "Casita" },
	]);
	assert.deepEqual(textLinesFromMoments(rows), [
		{ tSec: 3, tEndSec: 8, text: "Casita $60k" },
		{ tSec: 12, tEndSec: null, text: "Order now" },
	]);
});

test("an index chunk replaces its own text at its times and leaves every other line", async () => {
	const { client, tables } = memorySupabase({
		source_text_regions: [
			{ id: "ppocr", provider: "HighLevel", provider_file_id: "f1", t_sec: 3, text: "old read", source: "index" },
			{ id: "other-time", provider: "HighLevel", provider_file_id: "f1", t_sec: 7, text: "old time", source: "index" },
			{ id: "caption", provider: "HighLevel", provider_file_id: "f1", t_sec: 3, text: "Casita $60k", box: null, source: VLM_DETAIL_SOURCE },
			{ id: "other", provider: "HighLevel", provider_file_id: "f2", t_sec: 3, text: "other file", source: "index" },
		],
	});
	await persistVisionIndexChunk({
		supabase: client,
		userId: "u1",
		chunk: {
			provider: "HighLevel",
			fileId: "f1",
			durationSec: 10,
			replace: true,
			text: [{ tSec: 3, text: "new read", box: { x: 0, y: 0, width: 1, height: 1 }, score: 0.9, frameWidth: 100, frameHeight: 100 }] as never,
		},
	});
	const ids = tables.source_text_regions.map((r) => r.id);
	assert.ok(!ids.includes("ppocr"), "the same time is read again");
	for (const kept of ["other-time", "caption", "other"]) assert.ok(ids.includes(kept), kept);
});

test("a resumed index chunk asks for a clear and nothing goes: only its own times are replaced", async () => {
	const row = (id: string, t: number, source?: string) => ({ id, provider: "HighLevel", provider_file_id: "f1", t_sec: t, ...(source ? { source } : {}) });
	const { client, tables } = memorySupabase({
		source_face_embeddings: [row("kept", 20), row("late", 32)],
		source_appearance_embeddings: [row("kept", 20), row("late", 40)],
		source_object_tags: [row("kept", 20), row("late", 32)],
		source_text_regions: [row("kept", 100, "index"), row("late", 300, "index"), row("caption", 400, VLM_DETAIL_SOURCE)],
	});
	await persistVisionIndexChunk({
		supabase: client,
		userId: "u1",
		chunk: { provider: "HighLevel", fileId: "f1", durationSec: 500, replace: false, replaceFromSec: 32, replaceTextFromSec: 300 },
	});
	for (const table of ["source_face_embeddings", "source_appearance_embeddings", "source_object_tags"]) {
		assert.deepEqual(tables[table].map((r) => r.id), ["kept", "late"], table);
	}
	assert.deepEqual(tables.source_text_regions.map((r) => r.id), ["kept", "late", "caption"]);
});

test("persistMomentChunk writes the names and text beside the moments, replacing its own earlier rows and never the index's", async () => {
	const { client, tables } = memorySupabase({
		source_entity_tags: [
			{ id: "old-vlm", provider: "HighLevel", provider_file_id: "f1", t_sec: 3, kind: "logo", label: "Stale", source: VLM_DETAIL_SOURCE },
			{ id: "idx", provider: "HighLevel", provider_file_id: "f1", t_sec: 3, kind: "logo", label: "Indexed", source: "index" },
		],
		source_text_regions: [
			{ id: "ppocr", provider: "HighLevel", provider_file_id: "f1", t_sec: 3, text: "boxed line", box: { x: 1, y: 1, width: 2, height: 2 }, source: "index" },
		],
	});
	const n = await persistMomentChunk(client, {
		provider: "HighLevel",
		fileId: "f1",
		model: "qwen3vl-8b",
		moments: [
			{ tSec: 3, kind: "scene", caption: "a kit", structured: { people: ["Galileo"], logos: ["Foldhome"], onScreenText: "Casita $60k" } },
			{ tSec: 9, kind: "scene", caption: "plain" },
		],
	});
	assert.equal(n, 2);
	const tags = tables.source_entity_tags.map((r) => [r.t_sec, r.kind, r.label, r.source, r.score]);
	assert.deepEqual(tags, [
		[3, "logo", "Indexed", "index", undefined],
		[3, "person", "Galileo", VLM_DETAIL_SOURCE, 0.6],
		[3, "logo", "Foldhome", VLM_DETAIL_SOURCE, 0.6],
	], "the stale vlm row at that time went, the index row stayed");
	const lines = tables.source_text_regions.map((r) => [r.t_sec, r.text, r.box, r.frame_width, r.source]);
	assert.deepEqual(lines, [
		[3, "boxed line", { x: 1, y: 1, width: 2, height: 2 }, undefined, "index"],
		[3, "Casita $60k", null, null, VLM_DETAIL_SOURCE],
	]);
	// The details are extra: a failed tag write warns and the moments still count.
	const warned: unknown[][] = [];
	const warn = console.warn;
	console.warn = (...a: unknown[]) => warned.push(a);
	try {
		const failing = memorySupabase({}, { fail: "source_entity_tags.insert" });
		assert.equal(
			await persistMomentChunk(failing.client, {
				provider: "HighLevel",
				fileId: "f1",
				model: "m",
				moments: [{ tSec: 1, kind: "scene", caption: "c", structured: { logos: ["X"] } }],
			}),
			1,
		);
		assert.match(String(warned[0]?.[0] ?? ""), /details persist failed/);
		assert.equal(failing.tables.source_moments.length, 1);
	} finally {
		console.warn = warn;
	}
	assert.deepEqual(await persistMomentDetails(client, { provider: "HighLevel", fileId: "f1" }, []), { tags: 0, lines: 0 });
});

// ── vision_frames ───────────────────────────────────────────────────────

test("visionFramesFromMoments: scene lines in time order, answers left out", () => {
	const rows: MomentRow[] = [
		{ tSec: 9, kind: "scene", caption: "nine", stillUrl: "https://x/9.jpg" },
		{ tSec: 2, kind: "caption", caption: "  two  ", stillUrl: null },
		{ tSec: 4, kind: "ask", caption: "Yes" },
		{ tSec: 6, kind: "caption", structured: { a: 1 } },
	];
	assert.deepEqual(visionFramesFromMoments(rows), [
		{ t: 2, description: "two" },
		{ t: 9, description: "nine", image_url: "https://x/9.jpg" },
	]);
	assert.deepEqual(visionFramesFromMoments([]), []);
	// What a still names or reads rides on the scene line, so the clip-idea
	// model sees it without a schema change.
	assert.deepEqual(
		visionFramesFromMoments([
			{ tSec: 5, kind: "scene", caption: "a kit in a yard", structured: { people: ["Galileo"], logos: ["Foldhome"], products: ["Casita"], onScreenText: "Casita $60k" } },
			{ tSec: 7, kind: "ocr", structured: { onScreenText: "no caption, no line" } },
		]),
		[{ t: 5, description: 'a kit in a yard [on screen: "Casita $60k"] [logo: Foldhome] [product: Casita] [person: Galileo]' }],
	);
	assert.equal(sceneLineWithDetails("plain", null), "plain");
	assert.equal(sceneLineWithDetails("c", { logos: ["a", "b", "c", "d", "e", "f", "g"] }), "c [logo: a, b, c, d, e, f]");
});

test("dualWriteVisionFrames merges into the transcript row", async () => {
	const db = memorySupabase({
		external_media_transcripts: [
			{
				id: "t1",
				provider: "HighLevel",
				provider_file_id: "f5",
				filename: "clip.mp4",
				transcript_status: "done",
				transcript_text: "hello",
				vision_frames: [
					{ t: 0, description: "old start" },
					{ t: 5, description: "old five", image_url: "https://x/old5.jpg" },
				],
			},
		],
	});
	await dualWriteVisionFrames(db.client, { provider: "HighLevel", fileId: "f5" }, [
		{ t: 9, description: "nine" },
		{ t: 5, description: "new five" },
	]);
	const [row] = db.tables.external_media_transcripts;
	assert.deepEqual(row.vision_frames, [
		{ t: 0, description: "old start" },
		{ t: 5, description: "new five", image_url: "https://x/old5.jpg" },
		{ t: 9, description: "nine" },
	]);
	assert.equal(row.transcript_status, "done");
	assert.equal(row.transcript_text, "hello");
	assert.equal(row.filename, "clip.mp4");
	const update = db.calls.find((c) => c.table === "external_media_transcripts" && c.op === "update");
	assert.deepEqual(Object.keys(update?.payload as Row), ["vision_frames"], "only vision_frames is written");
});

test("dualWriteVisionFrames makes a row for a file with no transcript", async () => {
	const db = memorySupabase();
	await dualWriteVisionFrames(db.client, { provider: "HighLevel", fileId: "f9" }, [{ t: 3, description: "three" }]);
	assert.deepEqual(db.tables.external_media_transcripts, [
		{ id: "row-1", provider: "HighLevel", provider_file_id: "f9", filename: "f9", vision_frames: [{ t: 3, description: "three" }] },
	]);
	const insert = db.calls.find((c) => c.op === "upsert");
	assert.deepEqual(insert?.options, { onConflict: "provider,provider_file_id", ignoreDuplicates: true });

	const none = memorySupabase();
	await dualWriteVisionFrames(none.client, { provider: "HighLevel", fileId: "f9" }, [{ t: 1, description: " " }]);
	assert.equal(none.calls.length, 0, "no scene lines, no request");
});

test("dualWriteVisionFrames merges into a row another writer made after its read", async () => {
	const db = memorySupabase(
		{},
		{
			before: (call, tables) => {
				if (call.table === "external_media_transcripts" && call.op === "upsert") {
					tables.external_media_transcripts = [
						{ id: "t2", provider: "SharedStorage", provider_file_id: "b1", filename: "b.mp4", transcript_status: "running", vision_frames: [{ t: 0, description: "zero" }] },
					];
				}
			},
		},
	);
	await dualWriteVisionFrames(db.client, { provider: "SharedStorage", fileId: "b1" }, [{ t: 2, description: "two" }]);
	const [row] = db.tables.external_media_transcripts;
	assert.equal(db.tables.external_media_transcripts.length, 1);
	assert.equal(row.transcript_status, "running", "the transcript writer's row is kept");
	assert.deepEqual(row.vision_frames, [
		{ t: 0, description: "zero" },
		{ t: 2, description: "two" },
	]);
	const failing = memorySupabase({}, { fail: "external_media_transcripts.select" });
	await assert.rejects(
		dualWriteVisionFrames(failing.client, { provider: "SharedStorage", fileId: "b1" }, [{ t: 2, description: "two" }]),
		/external_media_transcripts select failed/,
	);
});

// ── jobHoldingFile ──────────────────────────────────────────────────────

test("jobHoldingFile matches args.files[] or args.file, for the tools asked", () => {
	const jobs = [
		{ tool: "source_index_vision", args: { files: [{ provider: "HighLevel", fileId: "a" }], pipelineId: "p1" } },
		{ tool: "media_understand", args: { mode: "describe", file: { provider: "HighLevel", fileId: "b", tOffsetSec: 4 }, pipelineId: "p2" } },
		{ tool: "media_understand", args: { files: [{ provider: "SharedStorage", fileId: "x" }], file: { provider: "HighLevel", fileId: "c" } } },
		{ tool: "other_tool", args: { file: { provider: "HighLevel", fileId: "d" } } },
		{ tool: "media_understand", args: null },
	];
	assert.deepEqual(jobHoldingFile(jobs, "HighLevel", "b", "media_understand"), { pipelineId: "p2" });
	assert.deepEqual(jobHoldingFile(jobs, "HighLevel", "c", ["source_index_vision", "media_understand"]), { pipelineId: null });
	assert.deepEqual(jobHoldingFile(jobs, "SharedStorage", "x", ["media_understand"]), { pipelineId: null }, "files[] beside file");
	assert.deepEqual(jobHoldingFile(jobs, "HighLevel", "a", ["source_index_vision", "media_understand"]), { pipelineId: "p1" });
	assert.equal(jobHoldingFile(jobs, "HighLevel", "a", "media_understand"), null, "a job of another tool does not count");
	assert.equal(jobHoldingFile(jobs, "HighLevel", "d", ["source_index_vision", "media_understand"]), null);
	assert.equal(jobHoldingFile(jobs, "SharedStorage", "b", "media_understand"), null, "provider must match too");
	assert.equal(jobHoldingFile(jobs, "HighLevel", "a", []), null, "an empty tool list holds nothing");
	assert.deepEqual(jobHoldingFile(jobs, "HighLevel", "d"), { pipelineId: null }, "no tools: the caller's query already chose them");
	assert.equal(jobHoldingFile([{ args: { file: { provider: "HighLevel", fileId: "a" } } }], "HighLevel", "a", "media_understand"), null, "a job read without its tool does not count when tools are named");
	assert.deepEqual(jobs[2].args, { files: [{ provider: "SharedStorage", fileId: "x" }], file: { provider: "HighLevel", fileId: "c" } }, "args are not changed");
});

test("the tab persist route still names the index tool", () => {
	const route = read("app/api/source-vision/persist/route.ts");
	assert.match(route, /\.select\("tool, args"\)/);
	assert.match(route, /jobHoldingFile\(\[j\], provider, fileId, "source_index_vision"\)/);
});
