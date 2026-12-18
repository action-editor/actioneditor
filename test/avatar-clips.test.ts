/**
 * avatar_clips writes: the file id is resolved for every insert, and a
 * finished image-to-video take of an avatar generation becomes an output clip.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	insertAvatarClip,
	recordGeneratedAvatarClip,
	resolveClipFileId,
} from "../lib/avatar/clips";

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

/** Just enough of the query builder for lib/avatar/clips.ts. */
function fakeDb(tables: Tables) {
	let nextId = 1;
	function query(table: string) {
		const rows = (tables[table] ??= []);
		const filters: Array<(r: Row) => boolean> = [];
		let op: { kind: "select" } | { kind: "insert"; row: Row } | { kind: "update"; patch: Row } = {
			kind: "select",
		};
		const matched = () => rows.filter((r) => filters.every((f) => f(r)));
		const run = (): Row[] => {
			if (op.kind === "insert") {
				const row = { id: `clip-${nextId++}`, ...op.row };
				rows.push(row);
				return [row];
			}
			if (op.kind === "update") {
				const hit = matched();
				for (const r of hit) Object.assign(r, op.patch);
				return hit;
			}
			return matched();
		};
		const b: Record<string, unknown> = {
			select: () => b,
			insert: (row: Row) => {
				op = { kind: "insert", row };
				return b;
			},
			update: (patch: Row) => {
				op = { kind: "update", patch };
				return b;
			},
			eq: (col: string, val: unknown) => {
				filters.push((r) => r[col] === val);
				return b;
			},
			is: (col: string, val: unknown) => {
				filters.push((r) => (r[col] ?? null) === val);
				return b;
			},
			limit: () => b,
			single: async () => ({ data: run()[0] ?? null, error: null }),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: awaiting an update runs it, like the real builder.
			then: (resolve: (v: unknown) => unknown) => resolve({ data: run(), error: null }),
		};
		return b;
	}
	return { from: query } as unknown as Parameters<typeof insertAvatarClip>[0];
}

const GHL_ID = "65a1b2c3d4e5f60718293a4b";
const GHL_URL = `https://files.leadconnectorhq.com/file/${GHL_ID}/clip.mp4`;

test("file id: caller's id first, then the HighLevel address, then the ledger", async () => {
	const db = fakeDb({
		storage_objects: [
			{ url: "https://cdn.example/a.mp4", ghl_media_id: "ledger-ghl" },
		],
	});
	assert.equal(await resolveClipFileId(db, GHL_URL, " given "), "given");
	assert.equal(await resolveClipFileId(db, GHL_URL), GHL_ID);
	assert.equal(await resolveClipFileId(db, "https://cdn.example/a.mp4"), "ledger-ghl");
	assert.equal(await resolveClipFileId(db, "https://cdn.example/none.mp4"), null);
});

test("insertAvatarClip fills file_id and defaults", async () => {
	const tables: Tables = { storage_objects: [] };
	const row = await insertAvatarClip(fakeDb(tables), { avatarId: "av1", url: ` ${GHL_URL} ` });
	assert.equal(row.file_id, GHL_ID);
	assert.equal(row.url, GHL_URL);
	assert.equal(row.kind, "source");
	assert.equal(row.origin, "source");
	assert.deepEqual(row.used_clip_ids, []);
	await assert.rejects(insertAvatarClip(fakeDb(tables), { avatarId: "av1", url: " " }));
});

function generationTables(backend: "i2v" | "t2v", avatarId: string | null): Tables {
	return {
		storage_objects: [],
		avatar_clips: [],
		avatar_generations: [{ id: "gen1", avatar_id: avatarId, backend }],
		avatar_generation_segments: [
			{ id: "seg1", generation_id: "gen1", status: "done", output_url: GHL_URL, clip_id: null },
		],
	};
}

test("a finished photo-to-video take becomes the avatar's output clip, once", async () => {
	const tables = generationTables("i2v", "av1");
	const db = fakeDb(tables);
	const clipId = await recordGeneratedAvatarClip(db, "seg1");
	assert.ok(clipId);
	assert.equal(tables.avatar_clips.length, 1);
	const clip = tables.avatar_clips[0];
	assert.equal(clip.avatar_id, "av1");
	assert.equal(clip.kind, "output");
	assert.equal(clip.origin, "generated");
	assert.equal(clip.file_id, GHL_ID);
	assert.equal(tables.avatar_generation_segments[0].clip_id, clipId);

	// The worker and the tab may both report the same take.
	assert.equal(await recordGeneratedAvatarClip(db, "seg1"), clipId);
	assert.equal(tables.avatar_clips.length, 1);
});

test("a take whose URL the avatar already has links to that clip", async () => {
	const tables = generationTables("i2v", "av1");
	tables.avatar_clips.push({ id: "posted", avatar_id: "av1", url: GHL_URL, kind: "output" });
	assert.equal(await recordGeneratedAvatarClip(fakeDb(tables), "seg1"), "posted");
	assert.equal(tables.avatar_clips.length, 1);
	assert.equal(tables.avatar_generation_segments[0].clip_id, "posted");
});

test("text-to-video, no avatar, or an unfinished take adds nothing", async () => {
	for (const tables of [generationTables("t2v", "av1"), generationTables("i2v", null)]) {
		assert.equal(await recordGeneratedAvatarClip(fakeDb(tables), "seg1"), null);
		assert.equal(tables.avatar_clips.length, 0);
	}
	const running = generationTables("i2v", "av1");
	running.avatar_generation_segments[0].status = "running";
	assert.equal(await recordGeneratedAvatarClip(fakeDb(running), "seg1"), null);
	assert.equal(running.avatar_clips.length, 0);
});
