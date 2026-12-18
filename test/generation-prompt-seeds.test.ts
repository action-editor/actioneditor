/**
 * Seeds in the Prompts lists, and the video window's Prompts list (lib/image/generate-history.ts,
 * lib/video/prompt-history.ts, supabase/schema.sql).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { listGeneratePromptHistory, mergePromptHistoryRows, recordGeneratePrompt } from "../lib/image/generate-history";
import { seedFromText } from "../lib/image/seed";
import { mergeVideoPromptRows, videoJobSource, videoPromptInsert } from "../lib/video/prompt-history";
import { schemaColumn, schemaHasRls, schemaPrivileges, schemaTable } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

/** A PostgREST-shaped stand-in: each table answers the rows given, or the error. */
function fakeSupabase(tables: Record<string, { rows?: unknown[]; error?: { code?: string; message: string } }>) {
	const calls: Array<{ table: string; op: string; columns?: string; values?: unknown }> = [];
	const from = (table: string) => {
		const answer = () => {
			const t = tables[table] ?? { rows: [] };
			return t.error ? { data: null, error: t.error } : { data: t.rows ?? [], error: null };
		};
		const chain: Record<string, unknown> = {};
		for (const m of ["eq", "in", "order", "limit"]) chain[m] = () => chain;
		chain.select = (columns: string) => {
			calls.push({ table, op: "select", columns });
			return chain;
		};
		chain.single = async () => {
			const a = answer();
			return a.error ? a : { data: { id: "11111111-2222-3333-4444-555555555555" }, error: null };
		};
		chain.insert = (values: unknown) => {
			calls.push({ table, op: "insert", values });
			return chain;
		};
		chain.then = (resolve: (v: unknown) => void) => resolve(answer());
		return chain;
	};
	return { client: { from } as never, calls };
}

test("a seed box reads blank as random and refuses what is not a seed", () => {
	assert.deepEqual(seedFromText(""), { wrong: false });
	assert.deepEqual(seedFromText(" 42 "), { seed: 42, wrong: false });
	assert.deepEqual(seedFromText("4294967295"), { seed: 4294967295, wrong: false });
	for (const bad of ["0", "-3", "1.5", "4294967296", "abc"]) assert.equal(seedFromText(bad).wrong, true, bad);
});

test("image prompts keep their seed, and each past picture knows its own", () => {
	const job = {
		id: "job-1",
		args: { prompt: "a teapot", count: 2 },
		status: "done",
		created_at: "2026-12-15T10:00:00Z",
		result: {
			ok: true,
			generationRecipe: { seed: 4294967295 },
			kept: [
				{ url: "https://x/a.png", mediaId: "m1" },
				{ url: "https://x/b.png", mediaId: "m2" },
			],
		},
	};
	const rows = mergePromptHistoryRows(
		[
			// The prompt row a run on the person's own compute saved, with the seed it learned at the end.
			{ id: "row-2", prompt: "a teapot", seed: 777, createdAt: "2026-12-15T11:00:00Z" },
			{ id: "row-1", prompt: "a mug", createdAt: "2026-12-15T09:00:00Z" },
		],
		10,
	);
	assert.equal(rows[0]?.seed, 777);
	assert.equal(rows[1]?.seed, null, "no seed said: none shown");

	return (async () => {
		const { client } = fakeSupabase({
			image_generation_prompts: { rows: [{ id: "row-1", prompt: "a teapot", shape: "square", image_count: 2, created_at: "2026-12-15T09:00:00Z" }] },
			mcp_jobs: { rows: [job] },
		});
		const listed = await listGeneratePromptHistory({ supabase: client, userId: "u1" });
		assert.equal(listed[0]?.seed, 4294967295, "the job's drawn seed");
		// A batch counts up from its first seed, and starts over at 1 past the end.
		assert.deepEqual(listed[0]?.outputs.map((o) => o.seed), [4294967295, 1]);
	})();
});

test("a database not yet updated still lists and saves image prompts, without the seed", async () => {
	const missing = { code: "42703", message: "column image_generation_prompts.seed does not exist" };
	const { client, calls } = fakeSupabase({ image_generation_prompts: { error: missing }, mcp_jobs: { rows: [] } });
	await assert.rejects(listGeneratePromptHistory({ supabase: client, userId: "u1" }), /seed/);
	// The second read asks without the column (the stand-in still answers the error, so it rejects).
	assert.deepEqual(
		calls.filter((c) => c.op === "select").map((c) => c.columns?.includes("seed")),
		[true, false],
	);
	const saved = fakeSupabase({ image_generation_prompts: { error: missing } });
	await recordGeneratePrompt({ supabase: saved.client, userId: "u1", prompt: "a teapot", shape: "square", count: 1, seed: 5 });
	assert.deepEqual(
		saved.calls.filter((c) => c.op === "insert").map((c) => "seed" in (c.values as object)),
		[true, false],
	);
});

test("video prompts: one row per prompt with its seed and clips, from own runs and cloud jobs", () => {
	const cloud = videoJobSource({
		id: "job-9",
		tool: "editor_animate_scene",
		status: "done",
		created_at: "2026-12-15T08:00:00Z",
		args: { motionPrompt: "  the camera  pushes in ", seed: 1234, ratio: "16:9", durationSec: 5 },
		result: { ok: true, url: "https://x/scene.mp4" },
	});
	assert.deepEqual(cloud && [cloud.prompt, cloud.kind, cloud.seed, cloud.url], ["the camera pushes in", "scene", 1234, "https://x/scene.mp4"]);
	assert.equal(videoJobSource({ tool: "editor_animate_image", args: { motionPrompt: "x" }, status: "failed" })?.url, null);
	assert.equal(videoJobSource({ tool: "editor_animate_image", args: { motionPrompt: "x" } })?.kind, "i2v");
	assert.equal(videoJobSource({ tool: "editor_animate_scene", args: { motionPrompt: "x", script: "hi" } })?.kind, "talking");
	assert.equal(videoJobSource({ tool: "editor_animate_scene", args: {} }), null, "no motion prompt: not listed");

	const rows = mergeVideoPromptRows([
		cloud as NonNullable<typeof cloud>,
		{ id: "own-1", prompt: "the camera pushes in", kind: "scene", seed: null, ratio: null, durationSec: null, createdAt: "2026-12-15T09:00:00Z", url: "https://x/own.mp4" },
		{ id: "own-2", prompt: "waves roll", kind: "t2v", seed: 9, ratio: null, durationSec: 5, createdAt: "2026-12-15T07:00:00Z", url: null },
	]);
	assert.equal(rows.length, 2);
	assert.equal(rows[0]?.id, "own-1", "newest first");
	assert.equal(rows[0]?.seed, 1234, "the newest run that said a seed");
	assert.deepEqual(rows[0]?.outputs.map((o) => o.url), ["https://x/own.mp4", "https://x/scene.mp4"]);
	assert.deepEqual(rows[1]?.outputs, [], "a failed run keeps its prompt");
});

test("a recorded video prompt keeps only what is valid", () => {
	assert.equal(videoPromptInsert("u1", { prompt: "   " }), null);
	const row = videoPromptInsert("u1", {
		prompt: "drift left",
		kind: "rocket",
		seed: 99999999999,
		ratio: "16:9",
		durationSec: -1,
		outputUrl: "javascript:alert(1)",
		ranOn: "huggingface",
	});
	assert.deepEqual(row, {
		user_id: "u1",
		prompt: "drift left",
		kind: null,
		seed: null,
		ratio: "16:9",
		duration_seconds: null,
		output_url: null,
		ran_on: "huggingface",
	});
});

test("the database has the seed column and the video table, private to the server", () => {
	assert.equal(schemaColumn("image_generation_prompts", "seed"), '"seed" bigint');
	const table = schemaTable("video_generation_prompts");
	assert.ok(schemaHasRls("video_generation_prompts"));
	assert.doesNotMatch(schemaPrivileges("video_generation_prompts"), /anon|authenticated|PUBLIC/);
	// Kinds and places the app writes are the ones the table allows.
	const allowed = (column: string) => {
		const m = new RegExp(`CONSTRAINT "video_generation_prompts_${column}_check" CHECK \\(\\(\\("${column}" IS NULL\\) OR \\("${column}" = ANY \\(ARRAY\\[([^\\]]*)\\]`).exec(table);
		assert.ok(m, `the ${column} check`);
		return [...(m[1] as string).matchAll(/'([^']+)'/g)].map((x) => x[1]);
	};
	assert.deepEqual(allowed("kind"), ["scene", "i2v", "t2v", "talking"]);
	assert.deepEqual(allowed("ran_on"), ["huggingface", "machine", "local"]);
	const lib = read("lib/video/prompt-history.ts");
	for (const k of [...allowed("kind"), ...allowed("ran_on")]) {
		assert.match(lib, new RegExp(`"${k}"`));
	}
	assert.match(read("lib/account/export/sections.ts"), /"video_generation_prompts"/, "in the account export");
});

test("the video window offers the Prompts list and one seed for Storyline and Street Interview", () => {
	const panel = read("packages/actioneditor-editor/editor/GenerateVideoPanel.tsx");
	assert.match(panel, /<VideoPromptsList \/>/);
	for (const f of ["PipelineAiContentSection.tsx", "StreetInterviewPanel.tsx"]) {
		const src = read(`packages/actioneditor-editor/editor/${f}`);
		assert.match(src, /useGenerateVideoStore\(\(s\) => s\.seedText\)/, f);
		assert.match(src, /<SeedField/, f);
		assert.match(src, /\.\.\.\(typedSeed \? \{ seed: typedSeed \} : \{\}\)/, f);
	}
	// The first scene's route takes the seed too, as expand and regenerate already did.
	assert.match(read("app/api/ai-content/generate/route.ts"), /seed: parseSceneSeed\(body\.seed\)/);
});
