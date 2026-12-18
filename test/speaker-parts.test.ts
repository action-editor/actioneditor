/**
 * Who is talking, saved as it goes (lib/source/vision/speaker-parts.ts): what
 * counts as a part, how parts are stored and handed back, who may save and
 * read them (a box through the worker routes, a tab through the persist
 * route), and that a finished file's parts are removed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { partsStamp } from "../lib/source/vision/shared/speakers-core";
import {
	clearSpeakerParts,
	loadSpeakerParts,
	SPEAKER_PART_MAX_IDX,
	saveSpeakerPart,
	speakerPartFromBody,
} from "../lib/source/vision/speaker-parts";

import { schemaColumn, schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

type Row = { provider: string; provider_file_id: string; kind: string; idx: number; stamp: string; payload: unknown; created_at: string };

/** The few calls the module makes, over an array. */
function fakeDb(rows: Row[] = []) {
	const calls: string[] = [];
	const client = {
		from(table: string) {
			assert.equal(table, "source_speaker_parts");
			return {
				upsert: async (row: Row, opts: { onConflict: string }) => {
					calls.push(`upsert ${opts.onConflict}`);
					const at = rows.findIndex((r) => r.provider === row.provider && r.provider_file_id === row.provider_file_id && r.kind === row.kind && r.idx === row.idx);
					if (at >= 0) rows[at] = row;
					else rows.push(row);
					return { error: null };
				},
				select() {
					const where: Array<(r: Row) => boolean> = [];
					const q = {
						eq(col: keyof Row, v: unknown) {
							where.push((r) => r[col] === v);
							return q;
						},
						gte(col: keyof Row, v: string) {
							where.push((r) => String(r[col]) >= v);
							return q;
						},
						order: () => q,
						limit: () => q,
						then(ok: (v: { data: Row[]; error: null }) => unknown) {
							return Promise.resolve({ data: rows.filter((r) => where.every((w) => w(r))).sort((a, b) => a.idx - b.idx), error: null }).then(ok);
						},
					};
					return q;
				},
				delete() {
					return {
						match: async (m: Partial<Row>) => {
							calls.push("delete");
							for (let i = rows.length - 1; i >= 0; i--) {
								if (rows[i].provider === m.provider && rows[i].provider_file_id === m.provider_file_id) rows.splice(i, 1);
							}
							return { error: null };
						},
					};
				},
			};
		},
	};
	return { client: client as never, rows, calls };
}

test("a part from a request: a file, a kind, a place, a stamp and an object, within the size limit", () => {
	const good = { provider: "supabase", fileId: "f1", kind: "chunk", idx: 3, stamp: partsStamp(2), payload: { start: 900, end: 1200, segments: [], prints: [] } };
	assert.deepEqual(speakerPartFromBody(good), good);
	assert.deepEqual(speakerPartFromBody({ ...good, kind: "people", idx: 0 })?.kind, "people");
	assert.equal(speakerPartFromBody({ ...good, idx: undefined })?.idx, 0);
	for (const bad of [
		null,
		"x",
		{ ...good, provider: "" },
		{ ...good, fileId: 7 },
		{ ...good, kind: "turns" },
		{ ...good, kind: "people", idx: 1 },
		{ ...good, idx: -1 },
		{ ...good, idx: 1.5 },
		{ ...good, idx: SPEAKER_PART_MAX_IDX + 1 },
		{ ...good, stamp: "" },
		{ ...good, stamp: "x".repeat(201) },
		{ ...good, payload: [] },
		{ ...good, payload: null },
		{ ...good, payload: { blob: "x".repeat(600 * 1024) } },
	]) {
		assert.equal(speakerPartFromBody(bad), null, JSON.stringify(bad)?.slice(0, 80));
	}
});

test("parts are saved in their place, read back by kind and place, and removed with the file", async () => {
	const db = fakeDb();
	const ref = { provider: "supabase", fileId: "f1" };
	await saveSpeakerPart(db.client, { ...ref, kind: "people", idx: 0, stamp: partsStamp(0), payload: { people: [] } });
	await saveSpeakerPart(db.client, { ...ref, kind: "chunk", idx: 1, stamp: partsStamp(2), payload: { start: 300 } });
	await saveSpeakerPart(db.client, { ...ref, kind: "chunk", idx: 0, stamp: partsStamp(2), payload: { start: 0 } });
	await saveSpeakerPart(db.client, { ...ref, kind: "chunk", idx: 1, stamp: partsStamp(2), payload: { start: 300, again: true } });
	await saveSpeakerPart(db.client, { provider: "supabase", fileId: "other", kind: "chunk", idx: 0, stamp: partsStamp(2), payload: { start: 0 } });
	assert.equal(db.rows.length, 4, "a part saved twice replaces itself");
	assert.ok(db.calls.every((c) => c === "upsert provider,provider_file_id,kind,idx"));
	const back = await loadSpeakerParts(db.client, ref);
	assert.deepEqual(back.people, { stamp: partsStamp(0), payload: { people: [] } });
	assert.deepEqual(Object.keys(back.chunks), ["0", "1"]);
	assert.deepEqual(back.chunks[1], { stamp: partsStamp(2), payload: { start: 300, again: true } });
	// A reindex reads only what it wrote itself.
	db.rows[0].created_at = "2026-01-01T00:00:00.000Z";
	const since = await loadSpeakerParts(db.client, { ...ref, createdSince: "2026-06-01T00:00:00.000Z" });
	assert.equal(since.people, null);
	assert.deepEqual(Object.keys(since.chunks), ["0", "1"]);
	await clearSpeakerParts(db.client, ref);
	assert.deepEqual(db.rows.map((r) => r.provider_file_id), ["other"]);
});

test("a finished file's parts are removed; a failed file keeps them for the retry", () => {
	const speakers = read("lib/source/vision/speakers.ts");
	const done = speakers.indexOf('status: turns.length ? "done" : "skipped"');
	const clear = speakers.indexOf("await clearSpeakerParts(supabase, file);");
	assert.ok(done > 0 && clear > done, "cleared after the file is marked done");
	assert.equal(speakers.split("clearSpeakerParts(").length, 2, "and nowhere else: a failed file keeps its pieces");
});

test("a box saves a part through its job and reads parts only for a file its speakers job holds", () => {
	const patch = read("app/api/worker/jobs/route.ts");
	assert.match(
		patch,
		/body\.speakerPart !== undefined && row\?\.tool === "source_index_speakers"[\s\S]{0,400}speakerPartFromBody\(body\.speakerPart\);\s*if \(part && jobHoldingFile\(\[row\], part\.provider, part\.fileId\)\) \{\s*await saveSpeakerPart\(supabase, part\);/,
	);
	const get = read("app/api/worker/speaker-parts/route.ts");
	assert.match(get, /authenticateWorker\(req, supabase\)/);
	assert.match(get, /workerJobAccess\(who, job\) !== "ok"/);
	assert.match(get, /job\.status !== "pending" && job\.status !== "running"/);
	assert.match(get, /job\.tool !== SPEAKER_PART_TOOL/);
	assert.match(get, /!jobHoldingFile\(\[job\], provider, fileId, SPEAKER_PART_TOOL\)/);
	assert.match(get, /heldBy && caller && heldBy !== caller/);
	assert.match(get, /createdSince: momentsResumeSince\(job\)/);
	const dispatch = read("workers/ai-image-video/src/vision-dispatch.mjs");
	assert.match(dispatch, /\/api\/worker\/speaker-parts\?\$\{q\}/);
	assert.match(dispatch, /speakerPart: \{ provider: file\.provider, fileId: file\.fileId, kind, idx, stamp, payload \}/);
	assert.match(read("workers/ai-image-video/src/speakers.mjs"), /parts: deps\.parts \?\? deps\.partsFor\?\.\(file\)/);
});

test("a tab saves a finished file, saves parts and reads them only while its own running speakers job holds the file", () => {
	const route = read("app/api/source-vision/persist/route.ts");
	const at = route.indexOf("body.speakerChunk !== undefined || body.speakerPart !== undefined || body.speakerPartsFor !== undefined");
	assert.ok(at > 0);
	const block = route.slice(at, route.indexOf("const chunk = body.chunk;"));
	assert.match(block, /\.eq\("user_id", userId\)\s*\.eq\("tool", SPEAKER_PART_TOOL\)\s*\.eq\("status", "running"\)/);
	assert.ok(block.indexOf("if (!holder)") < block.indexOf("loadSpeakerParts("), "nothing is read without a holder");
	assert.ok(block.indexOf("if (!holder)") < block.indexOf("saveSpeakerPart("));
	assert.ok(block.indexOf("if (!holder)") < block.indexOf("persistSpeakerChunk("));
	assert.match(block, /createdSince: momentsResumeSince\(holder\)/);
	assert.match(block, /chunk: \{ \.\.\.body\.speakerChunk, provider, fileId \}/);
	const client = read("packages/actioneditor-editor/services/browser-speakers/client.ts");
	assert.match(client, /persist\(\{ speakerChunk: entry \}\)/);
	assert.match(client, /kept\?\.saved === true\s*\? \{\s*ok: true,\s*saved: true,/, "a saved file is reported as a box reports it");
	assert.match(client, /persist\(\{ speakerPartsFor: \{ provider: file\.provider, fileId: file\.fileId \} \}\)/);
	assert.match(client, /voiceprints: \(sound, spans\) => voiceprintsOf\(sound, spans, signal\),\s*parts: partsOf\(file\),/);
});

test("the parts table: one row per part, closed to the browser roles", () => {
	const sql = schemaTableStatements("source_speaker_parts");
	assert.match(sql, /PRIMARY KEY \("provider", "provider_file_id", "kind", "idx"\)/);
	assert.equal(schemaColumn("source_speaker_parts", "kind"), '"kind" "text" NOT NULL');
	assert.ok(sql.includes(`CHECK (("kind" = ANY (ARRAY['people'::"text", 'chunk'::"text"])))`));
	assert.ok(schemaHasRls("source_speaker_parts"));
	assert.equal(schemaPrivileges("source_speaker_parts"), 'GRANT ALL ON TABLE "public"."source_speaker_parts" TO "service_role";');
});
