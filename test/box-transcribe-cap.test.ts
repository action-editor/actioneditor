/**
 * One transcription at a time per box Chrome (lib/mcp/box-transcribe-cap.ts),
 * and the shorter quiet window for a page's transcription claim.
 *
 * 2026-11-19: two browser-editor 3060s took 12 transcriptions in under four
 * minutes through a new page each time; every row sat running for 12–14
 * minutes. The claim route now refuses a box page a second transcription.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	BOX_CAPPED_TRANSCRIBE_TOOLS,
	boxInstanceOfClaim,
	boxTranscribeBusy,
	isBoxCappedTranscribeTool,
} from "../lib/mcp/box-transcribe-cap";
import {
	BROWSER_CLAIM_STALE_AFTER_MS,
	isJobStalled,
	jobStaleAfterMs,
} from "../lib/mcp/job-staleness";

type Row = { id: string; status: string; instance_id: string | null; tool: string };

/** The one select chain boxTranscribeBusy runs, over an in-memory table. */
function fakeSupabase(rows: Row[], fail = false) {
	return {
		from(table: string) {
			assert.equal(table, "mcp_jobs");
			const filters: Array<(r: Row) => boolean> = [];
			const q = {
				select: () => q,
				eq(col: keyof Row, v: string) {
					filters.push((r) => r[col] === v);
					return q;
				},
				in(col: keyof Row, vs: string[]) {
					filters.push((r) => vs.includes(String(r[col])));
					return q;
				},
				neq(col: keyof Row, v: string) {
					filters.push((r) => r[col] !== v);
					return q;
				},
				async limit(n: number) {
					if (fail) return { data: null, error: { message: "boom" } };
					return { data: rows.filter((r) => filters.every((f) => f(r))).slice(0, n), error: null };
				},
			};
			return q;
		},
	} as never;
}

async function main() {
	// Which claims are capped.
	assert.deepEqual([...BOX_CAPPED_TRANSCRIBE_TOOLS].sort(), ["project_transcribe", "source_transcribe"]);
	assert.equal(isBoxCappedTranscribeTool("source_transcribe"), true);
	assert.equal(isBoxCappedTranscribeTool("editor_captions_from_audio"), false);
	assert.equal(isBoxCappedTranscribeTool(undefined), false);
	assert.equal(boxInstanceOfClaim({ worker: true, instanceId: " clore-ac3b8b012c65 " }), "clore-ac3b8b012c65");
	assert.equal(boxInstanceOfClaim({ worker: false, instanceId: "clore-ac3b8b012c65" }), null, "a user's tab is not a box");
	assert.equal(boxInstanceOfClaim({ worker: true }), null);
	assert.equal(boxInstanceOfClaim({ worker: true, instanceId: "  " }), null);

	// The 2026-11-19 shape: the box already holds one running transcription.
	const box = "clore-ac3b8b012c65";
	const rows: Row[] = [
		{ id: "held", status: "running", instance_id: box, tool: "source_transcribe" },
		{ id: "next", status: "pending", instance_id: null, tool: "source_transcribe" },
		{ id: "vision", status: "running", instance_id: "clore-b73324fad383", tool: "source_index_segments" },
		{ id: "other-box", status: "running", instance_id: "clore-b73324fad383", tool: "source_transcribe" },
	];
	assert.equal(await boxTranscribeBusy(fakeSupabase(rows), box, "next"), true, "second claim refused");
	assert.equal(await boxTranscribeBusy(fakeSupabase(rows), box, "held"), false, "the row itself does not block");
	assert.equal(
		await boxTranscribeBusy(fakeSupabase(rows.filter((r) => r.id !== "held")), box, "next"),
		false,
		"a free box claims",
	);
	assert.equal(
		await boxTranscribeBusy(
			fakeSupabase([{ id: "seg", status: "running", instance_id: box, tool: "source_index_segments" }]),
			box,
			"next",
		),
		false,
		"vision work on the box does not block a transcription",
	);
	assert.equal(await boxTranscribeBusy(fakeSupabase(rows, true), box, "next"), false, "a read error never strands the queue");

	// The route applies the cap before either claim path.
	const route = readFileSync(new URL("../app/api/mcp/jobs/route.ts", import.meta.url), "utf8");
	const cap = route.indexOf('reason: "box-transcribing"');
	assert.ok(cap > 0, "claim route refuses a busy box");
	assert.ok(cap < route.indexOf("claimPageJob(pageRpcFor"), "cap runs before the v2 claim");
	assert.ok(cap < route.indexOf("// Atomic claim: only succeeds if still pending."), "cap runs before the v1 claim");

	// A dead page's claim frees the box in three minutes, not ten.
	assert.equal(BROWSER_CLAIM_STALE_AFTER_MS, 3 * 60_000);
	assert.equal(jobStaleAfterMs("source_transcribe", {}, { message: "Loading Whisper…" }, "dev_77639de8"), 3 * 60_000);
	const claimedAt = Date.parse("2026-11-19T10:03:05Z");
	const row = {
		tool: "source_transcribe",
		args: {},
		progress: { message: "Loading Whisper…" },
		status: "running",
		claimed_by: "dev_77639de8",
		updated_at: new Date(claimedAt).toISOString(),
	};
	assert.equal(isJobStalled(row as never, claimedAt + 2 * 60_000), false, "a quiet two minutes is not yet dead");
	assert.equal(isJobStalled(row as never, claimedAt + 3 * 60_000 + 1000), true, "the stalled row fails at three minutes");

	console.log("box-transcribe-cap: ok");
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
