import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	loadSavedVisionResume,
	mergeVisionResume,
	noteVisionIndexReach,
	withSavedVisionResume,
} from "../lib/source/vision/saved-resume";
import { schemaColumn } from "./helpers/schema-sql";

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

type Row = Record<string, unknown>;

/** Enough of PostgREST for the reads and updates saved-resume makes. */
function fakeDb(seed: Record<string, Row[]>) {
	const tables: Record<string, Row[]> = {};
	for (const [name, rows] of Object.entries(seed)) tables[name] = rows.map((r) => structuredClone(r));
	const updates: Array<{ table: string; payload: Row; where: Row }> = [];
	const from = (table: string) => {
		let op: "select" | "update" = "select";
		let payload: Row = {};
		const filters: Array<(r: Row) => boolean> = [];
		const where: Row = {};
		let order: string | null = null;
		let range: [number, number] | null = null;
		const rows = () => {
			let out = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)));
			if (order) out = [...out].sort((a, b) => Number(a[order as string]) - Number(b[order as string]));
			if (range) out = out.slice(range[0], range[1] + 1);
			return out;
		};
		const run = () => {
			if (op === "update") {
				for (const r of rows()) Object.assign(r, structuredClone(payload));
				updates.push({ table, payload: structuredClone(payload), where: { ...where } });
				return { data: null, error: null };
			}
			return { data: rows().map((r) => structuredClone(r)), error: null };
		};
		const q = {
			select: () => q,
			update: (p: Row) => {
				op = "update";
				payload = p;
				return q;
			},
			eq: (c: string, v: unknown) => {
				filters.push((r) => r[c] === v);
				where[c] = v;
				return q;
			},
			neq: (c: string, v: unknown) => {
				filters.push((r) => r[c] !== v);
				return q;
			},
			in: (c: string, vs: unknown[]) => {
				filters.push((r) => vs.includes(r[c]));
				return q;
			},
			gte: (c: string, v: string) => {
				filters.push((r) => Date.parse(String(r[c])) >= Date.parse(v));
				return q;
			},
			order: (c: string) => {
				order = c;
				return q;
			},
			range: (a: number, b: number) => {
				range = [a, b];
				return q;
			},
			maybeSingle: async () => {
				const { data } = run() as { data: Row[] | null };
				return { data: data?.[0] ?? null, error: null };
			},
			// biome-ignore lint/suspicious/noThenProperty: a PostgREST builder is awaited
			then: (resolve: (v: unknown) => unknown) => resolve(run()),
		};
		return q;
	};
	// biome-ignore lint/suspicious/noExplicitAny: test stand-in for SupabaseClient
	return { client: { from } as any, tables, updates };
}

const P = "IncludedStorage";
const file = (fileId: string) => ({ provider: P, fileId, url: `https://x/${fileId}`, name: fileId });

test("segments: a done file is skipped and a half-done file resumes at its saved windows", async () => {
	const db = fakeDb({
		source_segment_index: [
			{ provider: P, provider_file_id: "a", status: "done", indexed_at: "2026-11-08T10:00:00Z" },
			{ provider: P, provider_file_id: "b", status: "running", indexed_at: null },
			{ provider: P, provider_file_id: "c", status: "error", indexed_at: null },
		],
		source_segment_embeddings: [
			{ provider: P, provider_file_id: "b", t0: 4, model: "clip_vit_b32", created_at: "2026-11-08T11:00:00Z" },
			{ provider: P, provider_file_id: "b", t0: 0, model: "clip_vit_b32", created_at: "2026-11-08T11:00:00Z" },
			// A row of the retired model is not this pass's progress.
			{ provider: P, provider_file_id: "b", t0: 8, model: "cosmos_embed1_224p", created_at: "2026-11-08T11:00:00Z" },
			{ provider: P, provider_file_id: "c", t0: 0, model: "clip_vit_b32", created_at: "2026-11-08T11:00:00Z" },
		],
	});
	const resume = await loadSavedVisionResume(db.client, {
		tool: "source_index_segments",
		args: { files: [file("a"), file("b"), file("c"), file("d")] },
	});
	assert.deepEqual(resume, {
		files: [{ provider: P, fileId: "a" }],
		windows: { [`${P}::b`]: [0, 4], [`${P}::c`]: [0] },
	});
	// A tab or box page starts files over: finished files only, no window read.
	const tab = await loadSavedVisionResume(db.client, {
		tool: "source_index_segments",
		args: { files: [file("a"), file("b")] },
		filesOnly: true,
	});
	assert.deepEqual(tab, { files: [{ provider: P, fileId: "a" }] });
});

test("vision index: done and complete files are skipped, and the file in flight resumes at its stored reach", async () => {
	const db = fakeDb({
		source_vision_index: [
			{ provider: P, provider_file_id: "a", status: "done", indexed_at: "2026-11-08T10:00:00Z" },
			{
				provider: P,
				provider_file_id: "b",
				status: "running",
				index_reach: { complete: true, stills: 600, text: 600, at: "2026-11-08T11:00:00Z" },
			},
			{
				provider: P,
				provider_file_id: "c",
				status: "running",
				index_reach: { stills: 120, text: 96, counts: { faces: 3, text: 7 }, at: "2026-11-08T11:00:00Z" },
			},
			{ provider: P, provider_file_id: "d", status: "failed", index_reach: null },
		],
	});
	const resume = await loadSavedVisionResume(db.client, {
		tool: "source_index_vision",
		args: { files: [file("a"), file("b"), file("c"), file("d")] },
	});
	assert.deepEqual(resume, {
		files: [
			{ provider: P, fileId: "a" },
			{ provider: P, fileId: "b" },
		],
		stills: { [`${P}::c`]: 120 },
		text: { [`${P}::c`]: 96 },
		counts: { [`${P}::c`]: { faces: 3, text: 7 } },
	});
	const tab = await loadSavedVisionResume(db.client, {
		tool: "source_index_vision",
		args: { files: [file("a"), file("c")] },
		filesOnly: true,
	});
	assert.deepEqual(tab, { files: [{ provider: P, fileId: "a" }] });
});

test("a reindex counts only what was written since the job was created, and never skips speakers", async () => {
	const db = fakeDb({
		source_vision_index: [
			{ provider: P, provider_file_id: "old", status: "done", indexed_at: "2026-11-01T00:00:00Z", speakers_status: "done" },
			{ provider: P, provider_file_id: "new", status: "done", indexed_at: "2026-11-09T12:30:00Z", speakers_status: "done" },
			{
				provider: P,
				provider_file_id: "mid",
				status: "running",
				index_reach: { stills: 50, at: "2026-11-01T00:00:00Z" },
			},
		],
	});
	const args = { files: [file("old"), file("new"), file("mid")], __reindex: "tok" };
	const resume = await loadSavedVisionResume(db.client, {
		tool: "source_index_vision",
		args,
		createdAt: "2026-11-09T12:00:00Z",
	});
	assert.deepEqual(resume, { files: [{ provider: P, fileId: "new" }] });
	assert.equal(
		await loadSavedVisionResume(db.client, { tool: "source_index_speakers", args, createdAt: "2026-11-09T12:00:00Z" }),
		null,
	);
	// No readable start: a reindex runs every file.
	assert.equal(await loadSavedVisionResume(db.client, { tool: "source_index_vision", args }), null);
	// Not a reindex: speakers done or skipped are finished.
	const plain = await loadSavedVisionResume(db.client, {
		tool: "source_index_speakers",
		args: { files: [file("old"), file("new"), file("mid")] },
	});
	assert.deepEqual(plain?.files, [
		{ provider: P, fileId: "old" },
		{ provider: P, fileId: "new" },
	]);
});

test("the saved state widens an adopter's own resume, and a finished file drops its in-file point", async () => {
	const own = {
		files: [{ provider: P, fileId: "a" }],
		windows: { [`${P}::b`]: [0, 4, 8] },
		stills: { [`${P}::c`]: 200 },
	};
	const saved = {
		files: [{ provider: P, fileId: "b" }],
		windows: { [`${P}::d`]: [0] },
		stills: { [`${P}::c`]: 120 },
	};
	const merged = mergeVisionResume(own, saved);
	assert.deepEqual(merged?.files.map((f) => f.fileId).sort(), ["a", "b"]);
	assert.equal(merged?.stills?.[`${P}::c`], 200);
	const db = fakeDb({
		source_segment_index: [{ provider: P, provider_file_id: "b", status: "done", indexed_at: "2026-11-08T00:00:00Z" }],
		source_segment_embeddings: [],
	});
	const { args, resume } = await withSavedVisionResume(db.client, {
		tool: "source_index_segments",
		args: { files: [file("a"), file("b")], resume: { files: [{ provider: P, fileId: "a" }], windows: { [`${P}::b`]: [0, 4] } } },
	});
	assert.deepEqual(resume, {
		files: [
			{ provider: P, fileId: "a" },
			{ provider: P, fileId: "b" },
		],
	});
	assert.deepEqual(args.resume, resume);
	// Nothing saved and no own resume: the args come back as they were.
	const none = await withSavedVisionResume(fakeDb({ source_vision_index: [] }).client, {
		tool: "source_index_vision",
		args: { files: [file("z")] },
	});
	assert.equal(none.resume, null);
	assert.equal(none.args.resume, undefined);
	// A tool with no saved state is not read.
	assert.equal(await loadSavedVisionResume(db.client, { tool: "media_understand", args: { files: [file("a")] } }), null);
});

test("a box's running result stores each file's reach on its row, and marks finished files complete", async () => {
	const db = fakeDb({
		source_vision_index: [
			{ provider: P, provider_file_id: "a", status: "running", index_reach: null },
			{ provider: P, provider_file_id: "b", status: "running", index_reach: { stills: 30, text: 24, at: "x" } },
			{ provider: P, provider_file_id: "done", status: "done", index_reach: null },
		],
	});
	const now = new Date("2026-11-09T15:00:00Z");
	await noteVisionIndexReach(
		db.client,
		"job-1",
		{
			partial: true,
			doneFiles: [
				{ provider: P, fileId: "b" },
				{ provider: P, fileId: "done" },
			],
			doneStills: { [`${P}::a`]: 90 },
			doneText: { [`${P}::a`]: 72 },
			doneCounts: { [`${P}::a`]: { faces: 2, appearance: 1, objects: 0, text: 5 } },
		},
		now,
	);
	const row = (id: string) => db.tables.source_vision_index.find((r) => r.provider_file_id === id);
	assert.deepEqual(row("a")?.index_reach, {
		at: now.toISOString(),
		jobId: "job-1",
		stills: 90,
		text: 72,
		counts: { faces: 2, appearance: 1, objects: 0, text: 5 },
	});
	// Complete keeps the point it reached.
	assert.deepEqual(row("b")?.index_reach, {
		at: now.toISOString(),
		jobId: "job-1",
		complete: true,
		stills: 30,
		text: 24,
		counts: null,
	});
	assert.equal(row("done")?.index_reach, null);
	// The next PATCH repeats doneFiles: a file already complete is not written again.
	const before = db.updates.length;
	await noteVisionIndexReach(db.client, "job-1", { partial: true, doneFiles: [{ provider: P, fileId: "b" }] }, now);
	assert.equal(db.updates.length, before);
	// No row yet (its first chunk has not landed) and a final result: nothing written.
	await noteVisionIndexReach(db.client, "job-1", { partial: true, doneStills: { [`${P}::new`]: 12 } }, now);
	await noteVisionIndexReach(db.client, "job-1", { ok: true, files: [] }, now);
	assert.equal(db.updates.length, before);
});

test("the tab handlers skip saved files and report them resumed", async () => {
	const { splitResumedTabFiles } = await import("../lib/source/vision/tab-resume");
	const args = {
		files: [file("a"), file("b")],
		resume: { files: [{ provider: P, fileId: "a" }] },
		pipelineId: "p",
	};
	const out = splitResumedTabFiles(args);
	assert.deepEqual(
		(out.args.files as Array<{ fileId: string }>).map((f) => f.fileId),
		["b"],
	);
	assert.equal(out.args.pipelineId, "p");
	assert.deepEqual(out.skipped, [{ provider: P, fileId: "a", resumed: true }]);
	assert.deepEqual(splitResumedTabFiles({ files: [file("a")] }).skipped, []);
});

test("every hand-off of a vision pass reads the saved state", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /isSaladVisionTool\(j\.tool\)\s*\?\s*await savedVisionResumeArgs\(supabase, j\.jobId, j\.tool, j\.args\)/);
	const claim = read("lib/fleet/claim-v2.ts");
	assert.match(claim, /if \(isSaladVisionTool\(row\.tool\) && deps\.loadVisionResume\)/);
	assert.match(claim, /loadVisionResume: async \(tool, args, createdAt\) =>\s*\(await withSavedVisionResume\(supabase, \{ tool, args, createdAt \}\)\)\.args/);
	const jobs = read("app/api/mcp/jobs/route.ts");
	assert.match(jobs, /filesOnly: true/);
	const worker = read("app/api/worker/jobs/route.ts");
	assert.match(worker, /await noteVisionIndexReach\(supabase, body\.jobId, body\.result\)/);
	// The reach column is in the schema.
	assert.equal(schemaColumn("source_vision_index", "index_reach"), '"index_reach" "jsonb"');
});
