import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildClipGenerations,
	generationUsedSource,
	normalizeMediaUrl,
	rowClipBounds,
	rowMatchesClipIdea,
	sameClipBounds,
	type ClipGenerationRow,
} from "../lib/clip/generations";

const clip = {
	start_sec: 12,
	end_sec: 28,
	sourceFileId: "file-a",
	sourceUrl: "https://cdn.example/videos/a.mp4",
};

function row(over: Partial<ClipGenerationRow> = {}): ClipGenerationRow {
	return {
		start_sec: 12,
		end_sec: 28,
		template_id: "tpl-1",
		reframe_ratio: "9:16",
		clip_group_id: "grp-1",
		created_at: "2026-08-01T00:00:00.000Z",
		providerFileId: "file-a",
		source_video_url: "https://cdn.example/videos/a.mp4",
		gen_start_sec: 12,
		gen_end_sec: 28,
		...over,
	};
}

test("normalizeMediaUrl drops signed query and hash", () => {
	assert.equal(
		normalizeMediaUrl("https://cdn.example/videos/a.mp4?token=abc#t=3"),
		"https://cdn.example/videos/a.mp4",
	);
	assert.equal(normalizeMediaUrl("  "), null);
	assert.equal(normalizeMediaUrl(null), null);
});

test("generationUsedSource matches provider file id over URL", () => {
	assert.equal(
		generationUsedSource(clip, { providerFileId: "file-a", source_video_url: "https://other/x.mp4" }),
		true,
	);
	assert.equal(
		generationUsedSource(clip, { providerFileId: "file-b", source_video_url: clip.sourceUrl }),
		false,
	);
});

test("generationUsedSource falls back to URL when neither side has a file id", () => {
	assert.equal(
		generationUsedSource(
			{ sourceUrl: "https://cdn.example/videos/a.mp4?sig=1" },
			{ source_video_url: "https://cdn.example/videos/a.mp4?sig=2" },
		),
		true,
	);
	assert.equal(
		generationUsedSource(
			{ sourceUrl: "https://cdn.example/videos/a.mp4" },
			{ source_video_url: "https://cdn.example/videos/b.mp4" },
		),
		false,
	);
});

test("generationUsedSource refuses a time-only match when identity is missing", () => {
	assert.equal(generationUsedSource({}, {}), false);
	assert.equal(
		generationUsedSource({ sourceFileId: "file-a" }, { source_video_url: "https://cdn.example/videos/a.mp4" }),
		false,
	);
});

test("sameClipBounds requires both ends within slop", () => {
	assert.equal(sameClipBounds(12, 28, 12.4, 27.8), true);
	assert.equal(sameClipBounds(12, 28, 12, 40), false);
	assert.equal(sameClipBounds(12, 28, 0, 16), false);
});

test("rowClipBounds prefers recorded idea bounds over rendered trim", () => {
	assert.deepEqual(
		rowClipBounds({ start_sec: 0, end_sec: 45, gen_start_sec: 12, gen_end_sec: 28 }),
		{ start: 12, end: 28 },
	);
	assert.deepEqual(rowClipBounds({ start_sec: 12, end_sec: 28 }), { start: 12, end: 28 });
});

test("rowMatchesClipIdea: same source + same bounds, any pipeline", () => {
	assert.equal(rowMatchesClipIdea(clip, row()), true);
	assert.equal(
		rowMatchesClipIdea(clip, row({ start_sec: 0, end_sec: 45, gen_start_sec: 12.2, gen_end_sec: 27.7 })),
		true,
	);
});

test("rowMatchesClipIdea: other source with overlapping times does not match", () => {
	assert.equal(
		rowMatchesClipIdea(
			clip,
			row({ providerFileId: "file-other", source_video_url: "https://cdn.example/other.mp4" }),
		),
		false,
	);
});

test("rowMatchesClipIdea: same source but a different segment does not match", () => {
	assert.equal(
		rowMatchesClipIdea(
			clip,
			row({ start_sec: 10, end_sec: 40, gen_start_sec: 10, gen_end_sec: 40 }),
		),
		false,
	);
});

test("rowMatchesClipIdea: loose 50% overlap of another clip is not this clip", () => {
	// 0:12–0:28 vs 0:16–0:44 overlaps 12s of the 16s idea (75%) — old matcher
	// would accept this; it is a different segment of the same file.
	assert.equal(
		rowMatchesClipIdea(
			clip,
			row({ start_sec: 16, end_sec: 44, gen_start_sec: 16, gen_end_sec: 44 }),
		),
		false,
	);
});

test("buildClipGenerations groups ratios and ignores other-source rows", () => {
	const entries = buildClipGenerations(
		clip,
		[
			row({ template_id: "tpl-9x16", reframe_ratio: "9:16", created_at: "2026-08-02T00:00:00.000Z" }),
			row({
				template_id: "tpl-16x9",
				reframe_ratio: "16:9",
				created_at: "2026-08-02T00:00:01.000Z",
			}),
			row({
				template_id: "tpl-other-pipe",
				providerFileId: "file-other",
				source_video_url: "https://cdn.example/other.mp4",
				clip_group_id: "grp-other",
			}),
		],
		"/experiences/exp/media/editor",
	);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].ratios.length, 2);
	assert.deepEqual(
		entries[0].ratios.map((r) => r.label),
		["9:16", "16:9"],
	);
	assert.equal(entries[0].ratios[0].href, "/experiences/exp/media/editor/tpl-9x16");
});
