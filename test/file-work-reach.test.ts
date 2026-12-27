/**
 * Work on a file, and what it may touch.
 *
 * Whose file is whose is lib/media/named-files.ts (test/named-files.test.ts).
 * Here: the work itself. A job reads and saves by the file ids it was started
 * with, a list of parts, a clip's times or a runner's answer names more of them,
 * and a person can be put on a pipeline by somebody else. None of these gives an
 * account more of another account's file than it had.
 *
 *   pnpm exec tsx --test test/file-work-reach.test.ts
 */

import "./helpers/store-account";
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { clipIdeasJobAction } from "../lib/clip/ideas-job-data";
import { persistTranscribeJob } from "../lib/fleet/transcribe-persist";
import { assertFileJob } from "../lib/mcp/file-job-reach";
import { McpToolError } from "../lib/mcp/types";
import { catalogFileForShare, fileStanding, listReadableTranscriptFileIds, MediaAccessError, normalizeMediaRef, resolveMediaAccess } from "../lib/media/access";
import { judgeNamedFiles } from "../lib/media/named-files";
import { rewriteSettings, type StoredPipeline } from "../lib/pipeline/rewrite-settings";
import { closeForeignNames } from "../lib/pipeline/selection-names";
import { prepareSocialMetaJob } from "../lib/social/social-job-data";
import { keptByFirst, saveIndexRows } from "../lib/source/vision/index-row";
import { finishChunkedVisionIndex, markVisionRunning, persistVisionIndexResult } from "../lib/source/vision/persist";
import { markSegmentRunning, persistSegmentIndexResult } from "../lib/source/vision/segments";
import { ANA, addressOf, BEN, CARA, FILE, HL, MY, NOTHING, opened, type Row, world } from "./helpers/file-world";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const HERS = "aaaaaaaa-1111-4222-8333-444455556666";
const SAID = "the quarterly numbers go to the board on friday morning and nobody outside the company hears them before that meeting ends";
const words = SAID.split(" ").map((text, i) => ({ text, start: i, end: i + 0.9 }));

// Nothing here asks a server: what cannot be told from the tables is told as unknown.
const asked: string[] = [];
const fetchBefore = globalThis.fetch;
globalThis.fetch = (async (url: unknown) => {
	asked.push(String(url));
	throw new Error("no network in this test");
}) as typeof fetch;
after(() => {
	globalThis.fetch = fetchBefore;
	assert.deepEqual(asked, []);
});

/** Ben's file in his own folder, with his transcript of it. */
function bens(o: { parts?: unknown } = {}) {
	const w = world().inMyFiles(BEN, FILE).transcribed(FILE, BEN);
	Object.assign(w.tables.external_media_transcripts[0], { filename: "Board meeting.mp4", transcript_text: SAID, transcript_json: { text: SAID, words, duration_sec: 60 }, parts_json: o.parts ?? null });
	return w;
}
const refusal = (run: Promise<unknown>) =>
	run.then(
		() => null,
		(err: unknown) => ({ status: (err as { status?: number }).status, message: (err as Error).message }),
	);
/** The same database, where one table can be written but not read. */
function unreadable(db: SupabaseClient, table: string): SupabaseClient {
	const failed = { data: null, error: { message: `${table} is unreadable` } };
	const broken: unknown = new Proxy(() => broken, { get: (_t, key) => (key === "then" ? (ok: (v: unknown) => unknown) => Promise.resolve(failed).then(ok) : () => broken) });
	return {
		from: (name: string) => {
			const query = db.from(name) as unknown as Record<string, unknown>;
			if (name === table) query.select = () => broken;
			return query;
		},
	} as unknown as SupabaseClient;
}
/** The same database, with every answer cut at `max` rows, as PostgREST does. */
function capped(db: SupabaseClient, max: number): SupabaseClient {
	return {
		from: (table: string) => {
			const query = db.from(table) as unknown as { run: () => { data: unknown } };
			const run = query.run.bind(query);
			query.run = () => {
				const answer = run();
				return Array.isArray(answer.data) ? { ...answer, data: answer.data.slice(0, max) } : answer;
			};
			return query;
		},
	} as unknown as SupabaseClient;
}

// ─── The words a job reads ───────────────────────────────────────────────────

test("a clip run gets words only by an id that was checked: text, and not a file of the person's own computer", async () => {
	for (const args of [{ provider: MY, fileId: [FILE] }, { provider: [MY], fileId: FILE }, { provider: MY, fileId: { toString: () => FILE } }, { provider: MY, fileId: 7 }]) {
		for (const tool of ["clip_generate_ideas", "source_transcribe", "source_rechunk"]) {
			assert.equal((await refusal(assertFileJob(bens().db(), ANA, tool, args)))?.status, 400, `${tool} ${JSON.stringify(args)}`);
		}
	}
	// A transcription of a "Local" file stays on that computer; a clip run looks its words up here, by the id.
	await assertFileJob(bens().db(), ANA, "source_transcribe", { provider: "Local", fileId: FILE });
	assert.equal((await refusal(assertFileJob(bens().db(), ANA, "clip_generate_ideas", { provider: "Local", fileId: FILE })))?.status, 409);
	await assertFileJob(bens().db(), ANA, "clip_generate_ideas", { provider: "Local", fileId: "local-video-1" });

	// And the run itself, had such a job been made before the check was.
	const start = (args: Row) => {
		const w = bens();
		w.tables.mcp_jobs = [{ id: "job", user_id: ANA, tool: "clip_generate_ideas", status: "running", args }];
		return clipIdeasJobAction(w.db(), ANA, { jobId: "job", action: "start" });
	};
	assert.equal((await refusal(start({ provider: MY, fileId: [FILE] })))?.status, 400);
	assert.equal(((await start({ provider: "Local", fileId: FILE })) as { source: { text: string } }).source.text, "");
	// Her own file whose words are under another provider still finds them.
	const own = world().inMyFiles(ANA, HERS).transcribed(HERS, ANA, HL);
	Object.assign(own.tables.external_media_transcripts[0], { transcript_text: SAID, transcript_json: { text: SAID, words } });
	own.tables.mcp_jobs = [{ id: "job", user_id: ANA, tool: "clip_generate_ideas", status: "running", args: { provider: MY, fileId: HERS } }];
	assert.equal(((await clipIdeasJobAction(own.db(), ANA, { jobId: "job", action: "start" })) as { source: { text: string } }).source.text, SAID);
});

test("a clip's text is written from the words of files its account may read, whatever the clip says it was cut from", async () => {
	const span = { provider: MY, providerFileId: FILE, fromSec: 0, toSec: 60 };
	const copy = async (w: ReturnType<typeof world>, item: Row = {}) => {
		w.tables.pipeline_queue = [{ id: "clip", user_id: ANA, pipeline_id: null, social_meta: {}, start_sec: 0, end_sec: 0, clip_title: null, clip_reason: null, source_spans: [span], ...item }];
		w.tables.source_text_regions = [{ provider: MY, provider_file_id: FILE, t_sec: 3, t_end_sec: 9, text: "Confidential: Q3 results", score: 0.9 }];
		const { options } = await prepareSocialMetaJob(w.db(), ANA, { queueItemId: "clip" });
		return [options.transcript, options.visual ?? ""];
	};
	assert.deepEqual(await copy(bens()), ["", ""]);
	// By the clip idea the item points at, too.
	const idea = { id: "idea", start_sec: 0, end_sec: 60, provider: MY, provider_file_id: FILE, title: "" };
	const viaIdea = bens();
	viaIdea.tables.pipeline_configs.push({ id: "p-ana", user_id: ANA, generation_settings: { bulkGenerate: { groups: [{ id: "g", source: { csv: { rows: [{ ...idea }] } } }] } } });
	assert.deepEqual(await copy(viaIdea, { pipeline_id: "p-ana", source_spans: [{ ...span, providerFileId: HERS }, span] }), ["", ""]);

	// A colleague on the pipeline that has the file gets them, as its owner does.
	const shared = await copy(bens().pipeline("p-ben", BEN, [FILE], { with: [ANA] }));
	assert.equal(shared[0], SAID);
	assert.match(shared[1], /Confidential: Q3 results/, "what the video shows, too");
	const own = world().inMyFiles(ANA, FILE).transcribed(FILE, ANA);
	Object.assign(own.tables.external_media_transcripts[0], { transcript_json: { text: SAID, words } });
	assert.equal((await copy(own))[0], SAID);
});

// ─── What a finished job saves ───────────────────────────────────────────────

test("a runner's answer is saved for the files its job was given, and for no other", async () => {
	const w = bens().inMyFiles(ANA, HERS);
	const row = (table: string) => w.tables[table].find((r) => r.provider_file_id === FILE);
	w.tables.source_vision_index.push({ user_id: BEN, provider: MY, provider_file_id: FILE, status: "done", labels: ["person"] });
	w.tables.source_segment_index.push({ user_id: BEN, provider: MY, provider_file_id: FILE, status: "done", model: "clip" });
	const before = JSON.stringify([row("source_vision_index"), row("source_segment_index")]);
	const job = { files: [{ provider: MY, fileId: HERS }] };
	const said = { ok: true, files: [{ provider: MY, fileId: FILE, error: "stopped" }, { provider: MY, fileId: HERS, error: "stopped" }] };
	const of = { supabase: w.db(), userId: ANA, args: job, jobId: "job" };

	assert.deepEqual(await finishChunkedVisionIndex({ ...of, result: { ...said, chunked: true } as never }), { persisted: 0, failed: 1 });
	assert.deepEqual(await finishChunkedVisionIndex({ ...of, result: { ok: true, chunked: true, files: [{ provider: MY, fileId: FILE }] } as never }), { persisted: 0, failed: 0 });
	assert.equal(w.tables.source_vision_index.find((r) => r.provider_file_id === HERS)?.status, "failed", "her own file's failure is noted");
	w.tables.source_vision_index.pop();
	await persistVisionIndexResult({ ...of, result: said as never });
	assert.equal(w.tables.source_vision_index.find((r) => r.provider_file_id === HERS)?.status, "failed");
	await persistSegmentIndexResult({ supabase: w.db(), userId: ANA, result: said as never, files: job.files });
	assert.equal(w.tables.source_segment_index.find((r) => r.provider_file_id === HERS)?.status, "error");
	assert.equal(JSON.stringify([row("source_vision_index"), row("source_segment_index")]), before, "Ben's rows are as they were");

	// Pieces of a running pass name their file too: every kind is tied to the job.
	const route = read("app/api/worker/jobs/route.ts");
	for (const chunk of ["visionChunk", "segmentChunk", "speakerChunk"]) {
		assert.ok(route.includes(`jobHoldingFile([row], body.${chunk}.provider, body.${chunk}.fileId)`), chunk);
	}
	assert.match(route, /jobHoldingFile\(\[row\], moments\.provider, moments\.fileId\)/);
	assert.match(route, /jobHoldingFile\(\[row\], part\.provider, part\.fileId\)/);
});

test("a file's index stays with the account that had it made first, and goes to the file's own person when they start one", async () => {
	const ref = { provider: MY, fileId: FILE };
	const first = (w: ReturnType<typeof world>, by: string) => {
		for (const table of ["source_vision_index", "source_segment_index"]) w.tables[table].push({ user_id: by, provider: MY, provider_file_id: FILE, status: "done" });
		return w;
	};
	const owners = (w: ReturnType<typeof world>) => [w.tables.source_vision_index[0]?.user_id, w.tables.source_segment_index[0]?.user_id];
	const start = async (w: ReturnType<typeof world>, who: string) => {
		await markVisionRunning(w.db(), who, [ref]);
		await markSegmentRunning(w.db(), who, [ref]);
		assert.deepEqual([w.tables.source_vision_index.length, w.tables.source_vision_index[0].status, w.tables.source_segment_index[0].status], [1, "running", "running"]);
		return owners(w);
	};
	// Nobody's yet: the first one's.
	assert.deepEqual(await start(world(), ANA), [ANA, ANA]);
	// A colleague indexes it again and later leaves: the file's own people still have it.
	const together = first(world().pipeline("p-ben", BEN, [FILE], { with: [ANA] }), BEN);
	assert.deepEqual(await start(together, ANA), [BEN, BEN]);
	together.tables.pipeline_shares.length = 0;
	assert.deepEqual(await opened(together, BEN), { words: true, file: true, listed: true });
	assert.deepEqual(await opened(together, ANA), NOTHING);
	// Somebody named Ana's file before she did. Her own pass takes the row back; what a pass saves on the way does not.
	const named = first(world().inMyFiles(ANA, FILE), CARA);
	await saveIndexRows(named.db(), "source_vision_index", [{ user_id: ANA, provider: MY, provider_file_id: FILE, status: "running" }]);
	assert.equal(owners(named)[0], CARA);
	assert.deepEqual(await start(named, ANA), [ANA, ANA]);

	// Each row by its own provider, over more files than one read asks for.
	const many = Array.from({ length: 230 }, (_, i) => ({ user_id: ANA, provider: i % 2 ? MY : HL, provider_file_id: `file-${i}` }));
	const db = world();
	db.tables.source_vision_index.push({ user_id: BEN, provider: MY, provider_file_id: "file-229" }, { user_id: BEN, provider: HL, provider_file_id: "file-1" });
	assert.deepEqual((await keptByFirst(db.db(), "source_vision_index", many)).flatMap((row) => (row.user_id === BEN ? [row.provider_file_id] : [])), ["file-229"]);

	// Whose it is cannot be read: asked once more, then nothing is written.
	const once = first(world(), BEN);
	assert.deepEqual(await saveIndexRows(once.db("source_vision_index", true), "source_vision_index", [{ user_id: ANA, provider: MY, provider_file_id: FILE, status: "running" }]), { error: null });
	assert.deepEqual([owners(once)[0], once.tables.source_vision_index[0].status], [BEN, "running"]);
	const down = first(world(), BEN);
	const kept = await saveIndexRows(unreadable(down.db(), "source_vision_index"), "source_vision_index", [{ user_id: ANA, provider: MY, provider_file_id: FILE, status: "running" }]);
	assert.match(kept.error?.message ?? "", /unreadable/);
	assert.deepEqual([owners(down)[0], down.tables.source_vision_index[0].status], [BEN, "done"]);
});

test("a transcript whose owner cannot be read is not taken for nobody's", async () => {
	const save = (db: SupabaseClient, userId: string) =>
		refusal(persistTranscribeJob(db as never, { userId, tool: "source_transcribe", args: { provider: MY, fileId: FILE, name: "mine.mp4" }, status: "error", error: "stopped" } as Parameters<typeof persistTranscribeJob>[1]));
	const w = bens();
	const before = JSON.stringify(w.tables.external_media_transcripts);
	assert.match((await save(unreadable(w.db(), "external_media_transcripts"), ANA))?.message ?? "", /unreadable/);
	assert.equal(JSON.stringify(w.tables.external_media_transcripts), before);
	// One hiccup stops nobody's own work.
	const own = world().transcribed(FILE, BEN);
	own.tables.external_media_transcripts[0].transcript_status = "running";
	assert.equal(await save(own.db("external_media_transcripts", true), BEN), null);
	assert.equal(own.tables.external_media_transcripts[0].transcript_status, "failed");
});

// ─── Whose it is, asked of a lot of rows ─────────────────────────────────────

test("more rows than one answer holds hide nobody's work", async () => {
	const w = world();
	for (let i = 0; i < 1000; i++) w.tables.external_media_transcripts.push({ provider: `made-up-${i}`, provider_file_id: "00-planted", created_by: ANA });
	w.transcribed(FILE, BEN);
	const verdicts = async (max: number) => {
		const out = await judgeNamedFiles(capped(w.db(), max), ANA, [{ fileId: "00-planted" }, { fileId: FILE }, { fileId: "new" }]);
		return [out.get(FILE), out.get("new")];
	};
	assert.deepEqual(await verdicts(Number.POSITIVE_INFINITY), ["others", "clear"]);
	assert.deepEqual(await verdicts(1000), ["others", "clear"]);
	// Nor is a file somebody else's because the pipeline that has it was not among the answers.
	const busy = bens();
	for (let i = 0; i < 1000; i++) busy.tables.pipeline_configs.push({ id: `p-${i}`, user_id: ANA, generation_settings: {} });
	busy.pipeline("p-ben", BEN, [FILE], { with: [ANA] });
	assert.equal((await fileStanding(busy.db(), ANA, [FILE])).get(FILE), "linked");
	await assert.rejects(fileStanding(capped(busy.db(), 1000), ANA, [FILE]), /1000 rows or more/);
	// An id with more rows than an answer holds is nobody's to claim: who else is among them cannot be read.
	w.tables.external_media_transcripts.push({ provider: "url", provider_file_id: "00-planted", created_by: BEN });
	assert.equal((await judgeNamedFiles(capped(w.db(), 1000), ANA, [{ fileId: "00-planted" }])).get("00-planted"), "others");
});

test("having worked on a file does not make somebody else's folder, library or location one's own", async () => {
	for (const elsewhere of [world().inMyFiles(BEN, FILE), world().item(BEN, FILE), world().location("L", null, [BEN]).inLocation("L", FILE)]) {
		elsewhere.tables.source_vision_index.push({ provider: elsewhere.tables.library_items.length ? "url" : MY, provider_file_id: FILE, user_id: ANA, status: "done" });
		elsewhere.pipeline("p-ana", ANA, [FILE]);
		assert.equal((await fileStanding(elsewhere.db(), ANA, [FILE])).get(FILE), "others");
		assert.deepEqual(await opened(elsewhere, ANA), NOTHING);
	}
	const folder = world().inMyFiles(BEN, FILE).transcribed(FILE, null);
	folder.tables.source_vision_index.push({ provider: MY, provider_file_id: FILE, user_id: ANA, status: "done" });
	assert.equal((await listReadableTranscriptFileIds(folder.pipeline("p-ana", ANA, [FILE]).db(), ANA, MY, [FILE])).size, 0, "words nobody claimed are the file's people's");
});

test("a file of one's own folder that our listing has not seen yet can be worked on, though somebody named it first", async () => {
	const job = { provider: MY, fileId: FILE };
	const w = world().transcribed(FILE, BEN);
	assert.equal((await refusal(assertFileJob(w.db(), ANA, "source_transcribe", job)))?.status, 404);
	// In her folder, in one of its folders our listing does not have yet.
	w.tables.provider_file_index.push({ user_id: ANA, provider: MY, location_id: SHARED_GHL_LOCATION_ID, file_id: FILE, type: "file", parent_id: "a-new-folder", gone_at: null, seen_at: "2026-12-01T00:00:00Z" });
	await assertFileJob(w.db(), ANA, "source_transcribe", job);
	assert.equal((await refusal(assertFileJob(w.db(), CARA, "source_transcribe", job)))?.status, 404);
	assert.equal((await refusal(assertFileJob(w.db(), ANA, "source_transcribe", { ...job, provider: "url" })))?.status, 409, "under its own provider only");
});

// ─── Files shared one by one ─────────────────────────────────────────────────

test("a file shared by somebody who has no part in it is not shared", async () => {
	const { sourceId } = normalizeMediaRef({ provider: MY, sourceId: "", fileId: FILE });
	const shareOf = (w: ReturnType<typeof world>, sharer: string) => {
		w.tables.media_files.push({ id: "cat", provider: MY, source_id: sourceId, file_id: FILE, owner_id: sharer, name: "talk.mp4", url: addressOf(FILE) });
		w.tables.media_shares.push({ file_id: "cat", user_id: ANA, role: "viewer", file: w.tables.media_files[0] });
		return w;
	};
	const all = { words: true, file: true, listed: true };
	assert.deepEqual(await opened(shareOf(bens(), BEN), ANA), all);
	// Cara put the file in the catalogue while nobody was on record for it. It is Ben's.
	const caras = shareOf(bens(), CARA);
	assert.deepEqual(await opened(caras, ANA), NOTHING);
	assert.deepEqual(await opened(caras, CARA), NOTHING, "nor is it hers by having shared it");
	assert.equal(await resolveMediaAccess(caras.db(), CARA, { provider: MY, sourceId, fileId: FILE }), null);
	const again = await catalogFileForShare(caras.db(), CARA, { provider: MY, sourceId, fileId: FILE, name: "talk.mp4" }).catch((err: unknown) => err);
	assert.deepEqual([again instanceof MediaAccessError, (again as MediaAccessError).status], [true, 404]);
	// Whether the one who shared it may cannot be read: nothing is handed out on a guess.
	assert.deepEqual((await opened(shareOf(bens(), BEN), ANA)).file, true);
	assert.equal(await resolveMediaAccess(shareOf(bens(), BEN).db("source_segment_index"), ANA, { provider: MY, sourceId, fileId: FILE }), null);
	// Shared while she worked with him on it, and until she no longer does.
	const colleague = shareOf(bens().pipeline("p-ben", BEN, [FILE], { with: [CARA] }), CARA);
	assert.deepEqual(await opened(colleague, ANA), all);
	colleague.tables.pipeline_shares.length = 0;
	assert.deepEqual(await opened(colleague, ANA), NOTHING);
	// A file she was only given by a share herself is not hers to pass on.
	const passed = shareOf(bens(), CARA);
	passed.tables.media_files.push({ id: "bens", provider: MY, source_id: "another-listing", file_id: FILE, owner_id: BEN, name: "talk.mp4" });
	passed.tables.media_shares.push({ file_id: "bens", user_id: CARA, role: "viewer", file: passed.tables.media_files[1] });
	assert.equal((await fileStanding(passed.db(), CARA, [FILE])).get(FILE), "linked");
	assert.deepEqual(await opened(passed, ANA), NOTHING);
	// Nobody else on record, as before: the share is all there is.
	assert.deepEqual(await opened(shareOf(world(), CARA), ANA), all);
});

// ─── Putting a person on a pipeline ──────────────────────────────────────────

test("a person put on a pipeline brings it nothing: files that are theirs go to their address first", async () => {
	// Chosen while nobody was on record for it, or before a save was asked.
	const w = bens().inMyFiles(ANA, HERS).pipeline("p-ana", ANA, [FILE, HERS]).pipeline("p-other", ANA, [HERS]);
	const chosen = (id: string) => Object.values((w.tables.pipeline_configs.find((p) => p.id === id)?.generation_settings as { selectedFiles: Record<string, Row> }).selectedFiles).map((file) => file.fileId);
	const add = async () => {
		await closeForeignNames(w.db(), ["p-ana", "p-other", "p-ana", ""]);
		w.tables.pipeline_shares.push({ pipeline_id: "p-ana", user_id: BEN, role: "viewer" });
	};
	w.tables.pipeline_configs[0].updated_at = "2026-12-20T00:00:00Z";
	await add();
	assert.deepEqual([chosen("p-ana"), chosen("p-other")], [[addressOf(FILE), HERS], [HERS]]);
	assert.equal(w.tables.pipeline_configs[0].updated_at, "2026-12-20T00:00:00Z", "an open tab is not told to load it again");
	assert.deepEqual(await opened(w, ANA), NOTHING);

	// A file a colleague brought stays as it is, with a further person added.
	const brought = bens().pipeline("p-ana", ANA, [FILE], { with: [BEN] });
	(Object.values((brought.tables.pipeline_configs[0].generation_settings as { selectedFiles: Record<string, Row> }).selectedFiles)[0] as Row).addedBy = BEN;
	const settings = brought.tables.pipeline_configs[0].generation_settings;
	await closeForeignNames(brought.db(), ["p-ana"]);
	assert.equal(brought.tables.pipeline_configs[0].generation_settings, settings, "nothing is saved");
	// It cannot be read whose the files are: the person is not added.
	await assert.rejects(closeForeignNames(bens().pipeline("p-ana", ANA, [FILE]).db("pipeline_configs"), ["p-ana"]), /pipeline_configs/);
	await assert.rejects(closeForeignNames(bens().pipeline("p-ana", ANA, [FILE]).db("source_vision_index"), ["p-ana"]), /could not be read|is down/);
	// No pipeline, nothing to read.
	await closeForeignNames({ from: () => assert.fail("nothing is read") } as unknown as SupabaseClient, []);
});

test("every row that puts a person on a pipeline is written after that", () => {
	const files = (dir: string): string[] =>
		readdirSync(join(process.cwd(), dir), { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory() ? (entry.name === "node_modules" ? [] : files(join(dir, entry.name))) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : [],
		);
	const writers: string[] = [];
	for (const file of ["lib", "app", "integrations"].flatMap(files)) {
		const text = read(file);
		if (!text.includes("pipeline_shares")) continue;
		for (const hit of text.matchAll(/from\("pipeline_shares"\)\s*\.(?:insert|upsert)\(/g)) {
			writers.push(file);
			const before = text.slice(0, hit.index);
			const start = Math.max(before.lastIndexOf("\nexport async function "), before.lastIndexOf("\n\t\tname: \""));
			assert.match(before.slice(start), /await closeForeignNames\(/, `${file}: a person is added without it`);
		}
	}
	assert.deepEqual([...new Set(writers)].sort(), [
		"app/api/pipeline-configs/invites/[token]/accept/route.ts",
		"app/api/pipeline-configs/shares/route.ts",
		"lib/mcp/tools/pipelines.ts",
		"lib/pipeline/access.ts",
		"lib/pipeline/team-share.ts",
	]);
	assert.equal(writers.length, 6);
});

test("settings are rewritten only over what was read: a save in between is kept", async () => {
	const w = world().pipeline("p-ana", ANA, [HERS]);
	w.tables.pipeline_configs[0].updated_at = "1";
	const stale = { ...(w.tables.pipeline_configs[0] as unknown as StoredPipeline) };
	// Somebody saves after the read.
	Object.assign(w.tables.pipeline_configs[0], { updated_at: "2", generation_settings: { name: "saved meanwhile" } });
	const seen: unknown[] = [];
	const change = (stored: StoredPipeline) => {
		seen.push(stored.updated_at);
		return { ...(stored.generation_settings as Row), changed: true };
	};
	assert.equal(await rewriteSettings(w.db(), stale, change), true);
	assert.deepEqual([seen, w.tables.pipeline_configs[0].generation_settings, w.tables.pipeline_configs[0].updated_at], [["1", "2"], { name: "saved meanwhile", changed: true }, "2"]);
	assert.equal(await rewriteSettings(w.db(), w.tables.pipeline_configs[0] as unknown as StoredPipeline, (stored) => stored.generation_settings), false);
	// Gone meanwhile, never saved, always being saved, unreadable.
	assert.equal(await rewriteSettings(w.db(), { ...stale, id: "gone" }, change), false);
	const never = world().pipeline("p", ANA, []);
	never.tables.pipeline_configs[0].updated_at = null;
	assert.equal(await rewriteSettings(never.db(), never.tables.pipeline_configs[0] as unknown as StoredPipeline, () => ({ a: 1 })), true);
	assert.deepEqual(never.tables.pipeline_configs[0].generation_settings, { a: 1 });
	let n = 2;
	await assert.rejects(
		rewriteSettings(w.db(), stale, () => {
			w.tables.pipeline_configs[0].updated_at = String(++n);
			return {};
		}),
		/being saved by somebody else/,
	);
	await assert.rejects(rewriteSettings(w.db("pipeline_configs"), stale, change), /pipeline_configs is down/);
});
