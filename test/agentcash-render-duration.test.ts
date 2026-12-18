import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shotstackV1PriceUsd } from "../integrations/agentcash/pricing";
import {
	SHOTSTACK_MAX_RENDER_SECONDS,
	billableRenderSeconds,
	outputLimitProblems,
	renderDurationSeconds,
	renderLimitProblems,
} from "../integrations/agentcash/shotstack-duration";

function edit(tracks: unknown[], output: Record<string, unknown> = { format: "mp4", resolution: "hd" }) {
	return { timeline: { tracks }, output } as Record<string, unknown>;
}
const title = (start: unknown, length: unknown) => ({ asset: { type: "title", text: "x" }, start, length });

describe("renderDurationSeconds", () => {
	it("is the latest start + length over every track", () => {
		const r = renderDurationSeconds(edit([{ clips: [title(0, 5), title(5, 10)] }, { clips: [title(2, 30)] }]));
		assert.deepEqual(r, { ok: true, seconds: 32 });
	});

	it('places start "auto" after the previous clip on the same track', () => {
		const r = renderDurationSeconds(edit([{ clips: [title(0, 4), title("auto", 6), title("auto", 2.5)] }]));
		assert.deepEqual(r, { ok: true, seconds: 12.5 });
	});

	it('runs length "end" to the end of the other clips', () => {
		const r = renderDurationSeconds(edit([{ clips: [title(0, 20)] }, { clips: [title(3, "end")] }]));
		assert.deepEqual(r, { ok: true, seconds: 20 });
	});

	it('refuses length "auto" (a source file length only ShotStack knows)', () => {
		const r = renderDurationSeconds(
			edit([{ clips: [{ asset: { type: "video", src: "https://x/y.mp4" }, start: 0, length: "auto" }] }]),
		);
		assert.equal(r.ok, false);
	});

	it("refuses placeholders, negative or missing timing", () => {
		for (const clip of [title("{{S}}", 5), title(0, "{{L}}"), title(-1, 5), title(0, 0), { asset: {}, start: 0 }]) {
			assert.equal(renderDurationSeconds(edit([{ clips: [clip] }])).ok, false, JSON.stringify(clip));
		}
	});

	it('refuses start "auto" after a clip that runs to the end, and a timeline of only "end" clips', () => {
		assert.equal(renderDurationSeconds(edit([{ clips: [title(0, "end"), title("auto", 5)] }])).ok, false);
		assert.equal(renderDurationSeconds(edit([{ clips: [title(0, "end")] }])).ok, false);
	});
});

describe("renderLimitProblems", () => {
	it("accepts a small edit with no declared duration", () => {
		assert.deepEqual(renderLimitProblems(edit([{ clips: [title(0, 5)] }])), []);
	});

	it("refuses a declared duration shorter than the timeline (the 0.1 s for an hour attack)", () => {
		const long = edit([{ clips: [title(0, 3600)] }]);
		const problems = renderLimitProblems(long, 0.1);
		assert.equal(problems.length, 1);
		assert.match(problems[0], /shorter than/);
		assert.deepEqual(renderLimitProblems(long, 3600), []);
	});

	it("refuses a timeline over the limit", () => {
		const problems = renderLimitProblems(edit([{ clips: [title(SHOTSTACK_MAX_RENDER_SECONDS, 1)] }]));
		assert.equal(problems.length, 1);
		assert.throws(() => billableRenderSeconds(edit([{ clips: [title(SHOTSTACK_MAX_RENDER_SECONDS, 1)] }])));
	});

	it("caps output resolution, size and fps", () => {
		assert.equal(outputLimitProblems(edit([], { format: "mp4", resolution: "4k" })).length, 1);
		assert.equal(outputLimitProblems(edit([], { format: "mp4", size: { width: 3840, height: 2160 } })).length, 1);
		assert.equal(outputLimitProblems(edit([], { format: "mp4", size: { width: 1920, height: 1920 } })).length, 1);
		assert.equal(outputLimitProblems(edit([], { format: "mp4", resolution: "hd", fps: 120 })).length, 1);
		assert.deepEqual(outputLimitProblems(edit([], { format: "mp4", size: { width: 1080, height: 1920 }, fps: 30 })), []);
		assert.deepEqual(outputLimitProblems(edit([], { format: "mp4", resolution: "1080", scaleTo: "sd" })), []);
	});
});

describe("production price comes from the edit", () => {
	it("an hour-long edit costs $6.000 whatever is declared", () => {
		const long = edit([{ clips: [title(0, 1800), title("auto", 1800)] }]);
		const seconds = billableRenderSeconds(long);
		assert.equal(seconds, 3600);
		assert.equal(shotstackV1PriceUsd(seconds), "6.000");
	});

	it("worked example: 0-10 s title, 10-25 s title, a music track to the end → 25 s = $0.042", () => {
		const e = edit([
			{ clips: [title(0, 10), title("auto", 15)] },
			{ clips: [{ asset: { type: "audio", src: "https://x/a.mp3" }, start: 0, length: "end" }] },
		]);
		assert.equal(billableRenderSeconds(e), 25);
		assert.equal(shotstackV1PriceUsd(25), "0.042");
	});
});
