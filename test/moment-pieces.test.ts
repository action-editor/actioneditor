/**
 * A scene-captions job is worked in short pieces (lib/source/vision/moment-pieces.ts): the page
 * stops between two captions once its piece is used up, and the job's finish queues the rest
 * behind whatever else is waiting.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const FILES = [
	{ provider: "HighLevel", fileId: "a", url: "https://x/a.mp4" },
	{ provider: "HighLevel", fileId: "b", url: "https://x/b.mp4" },
];

test("the first caption starts the clock, and the piece ends once its time is used", async () => {
	const { momentPiece, isPieceOver } = await import("../packages/actioneditor-editor/services/browser-moments-index");
	let t = 0;
	const piece = momentPiece(1000, () => t);
	piece.before();
	// A slow first caption (the model loads during it) is not counted.
	t = 50_000;
	assert.equal(piece.over(), false);
	piece.wrote();
	piece.before();
	t += 999;
	piece.before();
	piece.wrote();
	assert.equal(piece.over(), false);
	t += 1;
	assert.equal(piece.over(), true);
	assert.throws(() => piece.before(), (e) => isPieceOver(e));
});

test("only the files a result marks as having more are carried on", async () => {
	const { unfinishedMomentFiles } = await import("../lib/source/vision/moment-pieces");
	const args = { files: FILES };
	assert.deepEqual(unfinishedMomentFiles(args, { ok: true, files: [{ provider: "HighLevel", fileId: "a", count: 9 }, { provider: "HighLevel", fileId: "b", count: 0, more: true }] }), [FILES[1]]);
	assert.deepEqual(unfinishedMomentFiles(args, { ok: true, files: [{ provider: "HighLevel", fileId: "a", count: 9 }] }), []);
	assert.deepEqual(unfinishedMomentFiles(args, { ok: false, files: [{ provider: "HighLevel", fileId: "a", more: true }] }), []);
	assert.deepEqual(unfinishedMomentFiles(args, null), []);
	// A file the job never named is not invented.
	assert.deepEqual(unfinishedMomentFiles(args, { ok: true, files: [{ provider: "HighLevel", fileId: "z", more: true }] }), []);
});

test("the next piece keeps the routing, spends no second credit and resumes a reindex from the first piece", async () => {
	const { nextMomentPieceArgs } = await import("../lib/source/vision/moment-pieces");
	const first = {
		files: FILES,
		pipelineId: "p1",
		__trial: true,
		__reindex: "tok",
		__instanceId: "hfspace-u1",
		__workerOnly: true,
		__ownMachineIndex: true,
		__editorVision: "hfspace-u1",
		__editorVisionAt: 5,
		__ownCloudSince: 5,
		__retryJobId: "old",
	};
	const second = nextMomentPieceArgs(first, [FILES[1]], { id: "job1", createdAt: "2026-12-24T10:00:00Z" }, 99);
	assert.deepEqual(second.files, [FILES[1]]);
	assert.equal(second.__piece, 2);
	assert.equal(second.__pieceRoot, "job1");
	assert.equal(second.__reindexSince, "2026-12-24T10:00:00Z");
	assert.equal(second.__instanceId, "hfspace-u1");
	assert.equal(second.__ownMachineIndex, true);
	assert.equal(second.__editorVisionAt, 99);
	assert.equal(second.__ownCloudSince, 99);
	assert.ok(!("__trial" in second) && !("__retryJobId" in second));
	const third = nextMomentPieceArgs(second, [FILES[1]], { id: "job2", createdAt: "2026-12-24T11:00:00Z" }, 100);
	assert.equal(third.__piece, 3);
	assert.equal(third.__pieceRoot, "job1");
	assert.equal(third.__reindexSince, "2026-12-24T10:00:00Z", "still the first piece's start");
	// Not a reindex: nothing to resume from.
	assert.ok(!("__reindexSince" in nextMomentPieceArgs({ files: FILES }, FILES, { id: "j", createdAt: "x" }, 1)));
});

test("a reindex piece reads the moments written since its first piece", async () => {
	const { momentsResumeSince } = await import("../lib/source/vision/reindex");
	assert.equal(momentsResumeSince({ args: { __reindex: "t" }, created_at: "B" }), "B");
	assert.equal(momentsResumeSince({ args: { __reindex: "t", __reindexSince: "A" }, created_at: "B" }), "A");
	assert.equal(momentsResumeSince({ args: { __reindexSince: "A" }, created_at: "B" }), null);
});

type Row = { id: string; user_id: string; tool: string; args: Record<string, unknown>; status: string; created_at: string; instance_id?: string | null };

function fakeDb(rows: Row[]) {
	let n = 0;
	const from = () => {
		let id = "";
		let patch: Partial<Row> | null = null;
		let inserted: Row | null = null;
		const run = () => {
			if (inserted) return { data: { id: inserted.id }, error: null };
			const row = rows.find((r) => r.id === id) ?? null;
			if (patch && row) Object.assign(row, patch);
			return { data: row, error: null };
		};
		const q = {
			select: () => q,
			insert: (row: Omit<Row, "id" | "created_at">) => {
				inserted = { ...row, id: `new${++n}`, created_at: "later" } as Row;
				rows.push(inserted);
				return q;
			},
			update: (p: Partial<Row>) => {
				patch = p;
				return q;
			},
			eq: (_col: string, value: string) => {
				id = value;
				return q;
			},
			maybeSingle: async () => run(),
			then: (ok: (v: unknown) => unknown) => Promise.resolve(run()).then(ok),
		};
		return q;
	};
	return { from } as never;
}

test("the finish queues the rest as a new pending job and points the earlier ones at it", async () => {
	const { continueMomentsJob } = await import("../lib/source/vision/moment-pieces");
	const rows: Row[] = [
		{ id: "job1", user_id: "u1", tool: "source_index_moments", status: "done", created_at: "T1", args: { files: FILES, __instanceId: "hfspace-u1", __reindex: "tok" } },
	];
	const db = fakeDb(rows);
	const more = { ok: true, files: [{ provider: "HighLevel", fileId: "a", count: 3 }, { provider: "HighLevel", fileId: "b", count: 0, more: true }] };
	const second = await continueMomentsJob(db, { id: "job1", tool: "source_index_moments", userId: "u1", args: rows[0].args }, more, 7);
	assert.equal(second, "new1");
	assert.equal(rows[1].status, "pending");
	assert.equal(rows[1].user_id, "u1");
	assert.equal(rows[1].instance_id, "hfspace-u1");
	assert.deepEqual(rows[1].args.files, [FILES[1]]);
	assert.equal(rows[1].args.__reindexSince, "T1");
	assert.equal(rows[0].args.__retryJobId, "new1");
	// The third piece: the second and the first both point at it.
	const third = await continueMomentsJob(db, { id: "new1", tool: "source_index_moments", userId: "u1", args: rows[1].args }, { ok: true, files: [{ provider: "HighLevel", fileId: "b", more: true }] }, 8);
	assert.equal(third, "new2");
	assert.equal(rows[1].args.__retryJobId, "new2");
	assert.equal(rows[0].args.__retryJobId, "new2");
	assert.equal(rows[2].args.__piece, 3);
	// Finished, or another tool: nothing is queued.
	assert.equal(await continueMomentsJob(db, { id: "new2", tool: "source_index_moments", userId: "u1", args: rows[2].args }, { ok: true, files: [{ provider: "HighLevel", fileId: "b", count: 4 }] }), null);
	assert.equal(await continueMomentsJob(db, { id: "job1", tool: "source_index_vision", userId: "u1", args: rows[0].args }, more), null);
	assert.equal(rows.length, 3);
});

test("a file left for the next piece stays running, and both job routes queue the rest", () => {
	const moments = readFileSync("lib/source/vision/moments.ts", "utf8");
	assert.match(moments, /else if \(momentFileHasMore\(got\)\) continue;\s*else if \(error\) add\(failed, error, f\);/);
	for (const route of ["app/api/mcp/jobs/route.ts", "app/api/worker/jobs/route.ts"]) {
		const src = readFileSync(route, "utf8");
		assert.match(src, /momentsContinue = !!\(await continueMomentsJob\(/, route);
		assert.match(src, /&& !momentsContinue\) \{\s*try \{\s*const \{ finishReindexJob \}/, route);
	}
	const page = readFileSync("packages/actioneditor-editor/services/browser-moments-index.ts", "utf8");
	const tool = readFileSync("lib/mcp/tools/jobs.ts", "utf8");
	assert.match(tool, /if \(retryJobId && data\.status === "done"\) \{[\s\S]{0,260}?out\.done = false;/);
	assert.match(page, /stopped\(\);\s*\/\/ Between two captions: the walk saves what it has and stops here\.\s*piece\.before\(\);/);
	assert.match(page, /if \(isPieceOver\(e\)\) \{[\s\S]{0,160}?out\.push\(\{ \.\.\.ref, count: 0, more: true \}\);/);
});
