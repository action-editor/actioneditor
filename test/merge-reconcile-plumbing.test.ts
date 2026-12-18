/**
 * A save keeps one merge entry per key, and a text clip's file stays as authored.
 *
 * The reconcile at the end of a save never marked a plumbing key as seen, so a
 * key whose token is in the edit (PRESENTER_OVERLAY, CLIP_SRC, CAPTION_SRT_n)
 * got another entry on every save, carrying the key's own token as its value:
 * a podcast overlay template went 1, 3, 4, 5 entries over three saves, and 16
 * production templates held duplicates. The generate readers take the last
 * entry, so the newest, empty one would have won over the authored value.
 *
 * Two smaller changes a save made to an untouched rich-text clip: font.weight
 * 700 came back as the string "700", and an align.vertical the author never set
 * appeared.
 */

import assert from "node:assert/strict";
import { applyRowValuesToMerge, mergeValueIsReal } from "../lib/bulk-generate/merge-keys";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";

const log = console.log;
console.log = () => {}; // The converter logs every clip.

const output = { fps: 30, format: "mp4", size: { width: 1080, height: 1080 } };
const load = (edit: unknown): any => shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" });
const save = (edit: unknown): any => openReelToShotstack(load(edit));
const entries = (edit: any, key: string) => (edit.merge ?? []).filter((m: any) => m.find === key);

// A bound video with no default: three saves, one entry, no token as its value.
{
	let edit: any = {
		output,
		merge: [
			{ find: "PRESENTER_OVERLAY", type: "video", replace: "" },
			{ find: "__OPENREEL_EXT__", replace: '{"v":1}' },
		],
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 5,
							scale: 0.3,
							position: "bottomRight",
							offset: { x: -0.18, y: 0.22 },
							asset: { type: "video", src: "{{ PRESENTER_OVERLAY }}" },
						},
					],
				},
			],
		},
	};
	for (let cycle = 1; cycle <= 3; cycle++) {
		edit = save(edit);
		const found = entries(edit, "PRESENTER_OVERLAY");
		assert.equal(found.length, 1, `cycle ${cycle}: one PRESENTER_OVERLAY entry, got ${JSON.stringify(found)}`);
		assert.equal(found[0].replace, "", `cycle ${cycle}: the value is not the key's own token`);
		// A saved entry is `find` and `replace` alone: the open's inferred `type`
		// (the authored "video" included) is not written back.
		assert.deepEqual(Object.keys(found[0]).sort(), ["find", "replace"], `cycle ${cycle}: the entry is find and replace`);
		assert.equal(edit.timeline.tracks[0].clips[0].asset.src, "{{ PRESENTER_OVERLAY }}", "the clip still carries the token");
	}
}

// Duplicates already saved collapse to one entry. A real value wins whichever
// side of the empty one it sits, and of two real values the last, which is the
// one the load resolved and the editor showed.
{
	const withClip = (merge: unknown[]): any => ({
		output,
		merge,
		timeline: {
			background: "#000000",
			tracks: [{ clips: [{ start: 0, length: 5, asset: { type: "video", src: "{{ CLIP_SRC }}" } }] }],
		},
	});
	const realFirst = save(withClip([
		{ find: "CLIP_SRC", type: "video", replace: "https://x.test/a.mp4" },
		{ find: "CLIP_SRC", replace: "{{ CLIP_SRC }}" },
		{ find: "CLIP_SRC", replace: "" },
	]));
	assert.deepEqual(entries(realFirst, "CLIP_SRC").map((m: any) => m.replace), ["https://x.test/a.mp4"]);
	const realLast = save(withClip([
		{ find: "CLIP_SRC", replace: "" },
		{ find: "CLIP_SRC", type: "video", replace: "https://x.test/b.mp4" },
	]));
	assert.deepEqual(entries(realLast, "CLIP_SRC").map((m: any) => m.replace), ["https://x.test/b.mp4"]);
	const twoReal = withClip([
		{ find: "CLIP_SRC", type: "video", replace: "https://x.test/first.mp4" },
		{ find: "CLIP_SRC", replace: "https://x.test/last.mp4" },
	]);
	assert.equal(load(twoReal).mediaLibrary.items[0].originalUrl, "https://x.test/last.mp4", "the load resolves the token to the last value");
	const lastWins = save(twoReal);
	// The value of the last entry, kept on the first entry's place (no `type`: saves write none).
	assert.deepEqual(entries(lastWins, "CLIP_SRC"), [{ find: "CLIP_SRC", replace: "https://x.test/last.mp4" }]);
}

// A bound title with no default keeps an empty default, not its own token.
{
	const edit: any = {
		output,
		merge: [{ find: "HEADLINE", replace: "" }],
		timeline: {
			background: "#000000",
			tracks: [{ clips: [{ start: 0, length: 5, asset: { type: "title", text: "{{ HEADLINE }}" } }] }],
		},
	};
	const saved = save(edit);
	assert.deepEqual(entries(saved, "HEADLINE").map((m: any) => m.replace), [""]);
	assert.equal(saved.timeline.tracks[0].clips[0].asset.text, "{{ HEADLINE }}");
}

// The generate reader keeps the real value of a duplicated key, and a row still overrides it.
{
	const edit: any = {
		merge: [
			{ find: "CAPTION_SRT_0", replace: "https://x.test/a.srt" },
			{ find: "CAPTION_SRT_0", replace: "" },
			{ find: "CLIP_SRC", replace: "" },
			{ find: "CLIP_SRC", replace: "https://x.test/c.mp4" },
		],
	};
	applyRowValuesToMerge(edit, { CLIP_SRC: "https://x.test/row.mp4" });
	assert.deepEqual(edit.merge, [
		{ find: "CAPTION_SRT_0", replace: "https://x.test/a.srt" },
		{ find: "CLIP_SRC", replace: "https://x.test/row.mp4" },
	]);
	assert.equal(mergeValueIsReal("NAME", "{{ NAME }}"), false);
	assert.equal(mergeValueIsReal("NAME", "{{ name }}"), false);
	assert.equal(mergeValueIsReal("NAME", "{{ OTHER }}"), true, "another key's token is a value");
	assert.equal(mergeValueIsReal("NAME", "  "), false);
	assert.equal(mergeValueIsReal("NAME", "Jane"), true);
}

// An untouched rich-text clip keeps its numeric weight and gains no vertical alignment.
{
	const richText = (align: Record<string, unknown>): any => ({
		output: { ...output, size: { width: 1920, height: 1080 } },
		merge: [{ find: "NAME", replace: "John Smith" }],
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 7,
							width: 600,
							height: 60,
							position: "bottom",
							offset: { x: -0.3037, y: 0.1678 },
							asset: {
								type: "rich-text",
								text: "{{ NAME }}",
								font: { size: 42, color: "#ffffff", family: "Arial", weight: 700 },
								align,
							},
						},
					],
				},
			],
		},
	});
	const untouched = save(richText({ horizontal: "left" })).timeline.tracks[0].clips[0].asset;
	assert.equal(untouched.font.weight, 700, "weight stays a number");
	assert.deepEqual(untouched.align, { horizontal: "left" }, "no vertical alignment is invented");
	const centred = save(richText({ horizontal: "left", vertical: "center" })).timeline.tracks[0].clips[0].asset;
	assert.deepEqual(centred.align, { horizontal: "left", vertical: "center" }, "an authored vertical alignment survives");
	const twice = save(save(richText({ horizontal: "left" }))).timeline.tracks[0].clips[0].asset;
	assert.equal(twice.font.weight, 700);
	assert.deepEqual(twice.align, { horizontal: "left" });
}

log("merge-reconcile-plumbing: ok");
