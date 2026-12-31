/**
 * Project sources are transcribed when a person presses Transcribe, and never
 * because they were added: the queue on add, the scan cron and the in-tab idle
 * runner are gone (2026-12-14, the owner's decision). These tests pin that, and
 * that a long source keeps its partial text and one attempt per run.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
const projectRoute = read(
	"lib/library-media/transcripts.ts",
);

test("the handler exists and writes to the project's transcripts", () => {
	assert.match(handlers, /project_transcribe: projectTranscribe/);
	const handler = handlers.slice(
		handlers.indexOf("const projectTranscribe: McpRelayHandler"),
	);
	assert.match(
		handler.slice(0, 2000),
		/"\/api\/library\/media\/transcripts"/,
	);
	assert.match(
		handler.slice(0, 2000),
		/status: "failed"/,
		"a failure has to be recorded as one, or the row reads as running for hours",
	);
	assert.match(
		handler.slice(0, 2000),
		/transcribeAndPersist\(/,
		"it should share the transcription loop rather than copy it again",
	);
});

test("the transcribe handlers share one pipeline", () => {
	// They were near-identical copies; a fix to the progress mapping or the
	// partial-persistence ordering used to have to be made in each.
	assert.match(handlers, /async function transcribeAndPersist\(/);
	assert.match(handlers, /function transcriptPatcher\(/);
	const patcher = handlers.slice(
		handlers.indexOf("function transcriptPatcher("),
		handlers.indexOf("async function transcribeAndPersist("),
	);
	assert.match(
		patcher,
		/const sent = chain\.then\([\s\S]*chain = sent\.catch\(/,
		"a late partial write must not land after the final done write",
	);
	assert.match(
		patcher,
		/patch\.status !== "done"[\s\S]*throw new Error\(/,
		"a finished transcript that was not kept has to fail the job",
	);
	assert.equal(
		handlers.match(/onChunkComplete: \(cp\)/g)?.length,
		1,
		"only the shared helper should implement partial persistence",
	);
});

test("a long source cannot burn its retry budget in one run", () => {
	// The transcriber reports `processing` again after every chunk so partial text
	// survives a disconnect. Counting each of those as an attempt means a video
	// with five chunks is permanently excluded after its first run.
	for (const [name, src, table] of [
		["the project route", projectRoute, "library_items"],
	] as const) {
		assert.match(
			src,
			/transcript_status, transcript_attempts/,
			`${name} has to read the current status to know if this is a new attempt`,
		);
		assert.match(
			src,
			/transcript_status !== "processing"/,
			`${name} should only count the transition into processing`,
		);
		assert.ok(src.includes(table));
	}
});

test("partial text is kept, and marked as partial", () => {
	assert.match(
		projectRoute,
		/status === "done" \|\| status === "processing"/,
		"an interrupted hour-long transcript should not be thrown away",
	);
	assert.match(
		projectRoute,
		/partial: true/,
		"and a reader has to be able to tell it is incomplete",
	);
	const doneOnly = projectRoute.slice(
		projectRoute.indexOf('if (status === "done") {'),
	);
	assert.match(
		doneOnly.slice(0, 300),
		/clip_analysis_status = "queued"/,
		"clip analysis should still wait for a finished transcript",
	);
});

test("nothing is transcribed just because it was added, whatever the switch says", () => {
	for (const p of [
		"lib/library-media/items.ts",
		"app/api/upload-link/complete/route.ts",
		"lib/mcp/tools/sources.ts",
	]) {
		assert.doesNotMatch(read(p), /transcript_status: "queued"|autoMediaAnalysisOn/, p);
	}
	// Feed and website imports host the file and add no library row, so they queue nothing.
	for (const p of ["lib/rss/ingest.ts", "lib/website/ingest.ts"]) {
		assert.doesNotMatch(read(p), /transcript_status|library_items/, p);
	}
	for (const p of [
		"app/api/cron/project-transcribe-scan/route.ts",
		"src/routes/api/cron/project-transcribe-scan/index.ts",
		"lib/transcript/idle-runner.ts",
		"lib/hooks/useIdleTranscription.ts",
	]) {
		assert.equal(existsSync(join(process.cwd(), p)), false, `${p} is gone`);
	}
	assert.doesNotMatch(read("lib/cron/schedule.json"), /project-transcribe-scan/);
	assert.doesNotMatch(read("lib/library-media/transcripts.ts"), /export async function POST/, "nothing marks an item queued with no job behind it");
});
