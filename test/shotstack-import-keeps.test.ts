/**
 * A ShotStack template opened and saved keeps two things it used to lose:
 *
 *  - a merge token inside longer text (`Rich {{ NAME }}`): the editor shows it
 *    filled in, and the save wrote that, so the template lost the field;
 *  - a caption with no words of its own (`alias://narration`, or a subtitle
 *    file): the import made no caption from it, so the save dropped the clip.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { restoreMergeTokens } from "../lib/bulk-generate/merge-keys";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";

// biome-ignore lint/suspicious/noExplicitAny: fixtures reach into loose shapes.
type Json = Record<string, any>;

const realLog = console.log;
function quiet<T>(fn: () => T): T {
	console.log = () => {};
	try {
		return fn();
	} finally {
		console.log = realLog;
	}
}

/** Open and save, as an open in the editor and a save with no edits do. */
function reopenAndSave(edit: Json): Json {
	return JSON.parse(JSON.stringify(quiet(() => openReelToShotstack(shotstackToOpenReel(JSON.parse(JSON.stringify(edit))))))) as Json;
}

const allClips = (edit: Json): Json[] => edit.timeline.tracks.flatMap((t: Json) => t.clips);

test("restoreMergeTokens puts a token back where its value still is", () => {
	const d = new Map([
		["NAME", "Ada"],
		["CITY", "Paris"],
		["EMPTY", ""],
	]);
	assert.equal(restoreMergeTokens("Hi {{ NAME }}!", "Hi Ada!", d), "Hi {{ NAME }}!");
	assert.equal(restoreMergeTokens("{{ NAME }} in {{ CITY }}", "Ada in Paris", d), "{{ NAME }} in {{ CITY }}");
	// The value retyped: what was typed stays, the other token comes back.
	assert.equal(restoreMergeTokens("{{ NAME }} in {{ CITY }}", "Bob in Paris", d), "Bob in {{ CITY }}");
	// The text around it changed: the token goes back where its value still is.
	assert.equal(restoreMergeTokens("Hi {{ NAME }}!", "Hello there, Ada.", d), "Hello there, {{ NAME }}.");
	// No default: the editor showed the token itself.
	assert.equal(restoreMergeTokens("Hi {{ EMPTY }}", "Hi {{ EMPTY }}", d), "Hi {{ EMPTY }}");
	// Nothing to restore.
	assert.equal(restoreMergeTokens("Plain", "Changed", d), "Changed");
	assert.equal(restoreMergeTokens(undefined, "Shown", d), "Shown");
});

test("a merge token inside longer text survives open and save", () => {
	const edit = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "rich-text", text: "Rich {{ NAME }} from {{ CITY }}" }, start: 0, length: 3, width: 500, height: 200 }] },
				{ clips: [{ asset: { type: "text", text: "Hello {{ NAME }}", font: { size: 40 } }, start: 0, length: 3 }] },
				{ clips: [{ asset: { type: "html", html: "<p>{{ NAME }}</p>", css: "p { color: {{ COLOR }}; }", width: 400, height: 100 }, start: 0, length: 3 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [
			{ find: "NAME", replace: "Ada" },
			{ find: "CITY", replace: "Paris" },
			{ find: "COLOR", replace: "#ff0000" },
		],
	};
	const saved = reopenAndSave(edit);
	const texts = allClips(saved).map((c) => c.asset.text ?? c.asset.html);
	assert.ok(texts.includes("Rich {{ NAME }} from {{ CITY }}"), JSON.stringify(texts));
	assert.ok(texts.includes("Hello {{ NAME }}"), JSON.stringify(texts));
	assert.ok(texts.includes("<p>{{ NAME }}</p>"), JSON.stringify(texts));
	assert.equal(allClips(saved).find((c) => c.asset.type === "html")?.asset.css, "p { color: {{ COLOR }}; }");
	const merge = Object.fromEntries(saved.merge.map((m: Json) => [m.find, m.replace]));
	assert.deepEqual(merge, { NAME: "Ada", CITY: "Paris", COLOR: "#ff0000" });
	// Stable: a second open and save writes the same file.
	assert.deepEqual(reopenAndSave(saved), saved);
});

test("a caption sourced from another clip or a file survives open and save", () => {
	const edit = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "rich-caption", src: "alias://narration", font: { size: 40, color: "#ffffff" } }, start: 0, length: "end" }] },
				{ clips: [{ asset: { type: "caption", src: "https://example.com/subs.srt" }, start: 1, length: 4 }] },
				{ clips: [{ alias: "narration", asset: { type: "text-to-speech", text: "Hello from the narrator", voice: "Matthew" }, start: 0, length: 5 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const project = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(edit))));
	const shown = project.timeline.subtitles.map((s) => s.text).sort();
	assert.deepEqual(shown, ["Captions from a subtitle file", "Hello from the narrator"], "each shows as one caption");

	const saved = reopenAndSave(edit);
	const captions = allClips(saved).filter((c) => /caption/.test(c.asset.type));
	assert.equal(captions.length, 2, JSON.stringify(captions));
	const alias = captions.find((c) => c.asset.src === "alias://narration");
	assert.ok(alias, "the alias caption keeps its source");
	assert.equal(alias.asset.type, "rich-caption");
	assert.equal(alias.length, "end", "and its own length");
	const file = captions.find((c) => c.asset.src === "https://example.com/subs.srt");
	assert.ok(file, "the file caption keeps its source");
	assert.equal(file.asset.type, "caption");
	assert.equal(file.start, 1);
	assert.equal(file.length, 4);
	assert.deepEqual(reopenAndSave(saved), saved, "stable");
});

test("a source-only caption moved in the editor saves where it was moved", () => {
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "caption", src: "https://example.com/subs.srt" }, start: 1, length: 4 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const project = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(edit))));
	const sub = project.timeline.subtitles[0];
	sub.startTime = 2;
	sub.endTime = 7;
	const saved = JSON.parse(JSON.stringify(quiet(() => openReelToShotstack(project)))) as Json;
	const caption = allClips(saved).find((c) => c.asset.type === "caption");
	assert.equal(caption?.start, 2);
	assert.equal(caption?.length, 5);
});

/**
 * Caption tracks are saved first: ShotStack draws the first track on top, and
 * a caption written last sat under any full-frame video. The metadata that
 * names a track by place follows its clip there.
 */
test("caption tracks are saved on top, their words and the narration follow", () => {
	const words = [
		{ text: "polish", start: 0, end: 0.5 },
		{ text: "it", start: 0.5, end: 1 },
	];
	const narration = { text: "Read me", voice: "Matthew", hash: "h1", audioUrl: "https://example.com/n.wav", words: [] };
	const edit = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "video", src: "https://example.com/v.mp4" }, start: 0, length: 4 }] },
				{ clips: [{ asset: { type: "audio", src: "https://example.com/n.wav" }, start: 0, length: 4 }] },
				{ clips: [{ asset: { type: "audio", src: "https://example.com/music.mp3" }, start: 0, length: 4 }] },
				// Where every save before this put a caption: last, under the video.
				{ clips: [{ asset: { type: "rich-caption", src: "https://example.com/c.srt" }, start: 0, length: 4 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [
			{ find: "__CFS_CAPTION_3_0", replace: JSON.stringify({ words, srtUrl: "https://example.com/c.srt" }) },
			{ find: "__CFS_NARRATION_1_0", replace: JSON.stringify(narration) },
		],
	};
	const saved = reopenAndSave(edit);
	const types = saved.timeline.tracks.map((t: Json) => t.clips[0].asset.type);
	assert.equal(types[0], "rich-caption", JSON.stringify(types));
	assert.ok(!types.slice(1).some((t: string) => /caption/.test(t)), "one caption track, first");

	const metaKeys = saved.merge.map((m: Json) => m.find).filter((k: string) => /^__CFS_(CAPTION|NARRATION)_/.test(k)).sort();
	const narrationAt = saved.timeline.tracks.findIndex((t: Json) => t.clips[0].asset.type === "text-to-speech");
	assert.ok(narrationAt > 0, JSON.stringify(types));
	assert.deepEqual(metaKeys, ["__CFS_CAPTION_0_0", `__CFS_NARRATION_${narrationAt}_0`]);
	assert.match(saved.merge.find((m: Json) => m.find === "__CFS_CAPTION_0_0").replace, /polish/);
	assert.equal(JSON.parse(saved.merge.find((m: Json) => m.find.startsWith("__CFS_NARRATION_")).replace).hash, "h1");

	// Reopened: the caption has its words, the narration is the narration, and
	// the music track is not mistaken for it.
	const project = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(saved))));
	assert.ok(JSON.stringify(project.timeline.subtitles).includes("polish"));
	// Stable, merge entries compared by key and value (the import types them).
	const again = reopenAndSave(saved);
	assert.deepEqual(again.timeline, saved.timeline, "stable tracks");
	const byKey = (e: Json) => Object.fromEntries(e.merge.map((m: Json) => [m.find, m.replace]));
	assert.deepEqual(byKey(again), byKey(saved), "stable merge");
});

test("bulk combine keeps each template's caption words to its own captions", async () => {
	const { combineTemplatesForRow } = await import("../lib/bulk-generate/combine");
	const slide = (id: string, templateId: string, kind?: "caption") => ({
		id,
		templateId,
		title: id,
		track: 0,
		repeats: false,
		minRepeats: 1,
		maxRepeats: 1,
		mergeFields: "",
		timingMode: "absolute" as const,
		startTime: 0,
		minDuration: 0,
		maxDuration: 0,
		...(kind ? { kind } : {}),
	});
	const caption = (word: string) => JSON.stringify({ words: [{ text: word, start: 0, end: 1 }] });
	const edits = new Map<string, Json>([
		[
			"content",
			{
				timeline: {
					tracks: [
						{ clips: [{ asset: { type: "rich-caption", src: "https://example.com/a.srt" }, start: 0, length: 4 }] },
						{ clips: [{ asset: { type: "video", src: "https://example.com/v.mp4" }, start: 0, length: 4 }] },
					],
				},
				merge: [{ find: "__CFS_CAPTION_0_0", replace: caption("content-words") }],
			},
		],
		[
			"captions",
			{
				timeline: { tracks: [{ clips: [{ asset: { type: "rich-caption", src: "https://example.com/b.srt" }, start: 0, length: 4 }] }] },
				merge: [{ find: "__CFS_CAPTION_0_0", replace: caption("pipeline-words") }],
			},
		],
	]);
	const combined = combineTemplatesForRow([slide("c", "captions", "caption"), slide("s", "content")] as never, edits as never, {}) as Json;
	const at00 = combined.merge.find((m: Json) => m.find === "__CFS_CAPTION_0_0");
	assert.match(at00.replace, /pipeline-words/, "the pipeline caption shows its own placeholder words");
	assert.ok(!JSON.stringify(combined.merge).includes("content-words"), "a content template's words name a place that is not theirs here");
});

test("ShotStack's \"auto\" and \"end\" timing survives open and save, and is placed in seconds", () => {
	const edit: Json = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "text-to-speech", text: "Hello there my friend", voice: "Matthew" }, start: 0, length: "auto" }] },
				{
					clips: [
						{ asset: { type: "text", text: "First" }, start: 0, length: 4 },
						{ asset: { type: "text", text: "Next" }, start: "auto", length: 2 },
					],
				},
				{ clips: [{ asset: { type: "image", src: "https://example.com/a.png" }, start: 1, length: "end" }] },
				{ clips: [{ asset: { type: "video", src: "https://example.com/v.mp4" }, start: 0, length: 8 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const project = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(edit))));
	const times = project.timeline.tracks.flatMap((t) => t.clips.map((c) => [c.startTime, c.duration]));
	const next = Object.values(project._shotstack?.textClipData ?? {}).find((d: Json) => d.text === "Next") as Json;
	assert.deepEqual([next?.startTime, next?.duration], [4, 2], "the \"auto\" start follows the clip before it");
	assert.ok(times.some(([s, d]) => s === 1 && d === 7), "the \"end\" length reaches the end of the video");

	const saved = reopenAndSave(edit);
	const clips = allClips(saved);
	const by = (pred: (c: Json) => boolean) => clips.find(pred) as Json;
	assert.equal(by((c) => c.asset.type === "text-to-speech").length, "auto");
	assert.equal(by((c) => c.asset.text === "Next").start, "auto");
	assert.equal(by((c) => c.asset.type === "image").length, "end");
	assert.equal(by((c) => c.asset.type === "video").length, 8);
	assert.deepEqual(allClips(reopenAndSave(saved)).map((c) => [c.start, c.length]), clips.map((c) => [c.start, c.length]), "stable on a second open and save");

	// A clip moved in the editor keeps the numbers it was moved to.
	const moved = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(edit))));
	const image = moved.timeline.tracks.flatMap((t) => t.clips).find((c) => c.startTime === 1 && c.duration === 7);
	assert.ok(image);
	image.startTime = 2;
	const movedImage = allClips(JSON.parse(JSON.stringify(quiet(() => openReelToShotstack(moved))))).find((c) => c.asset.type === "image") as Json;
	assert.deepEqual([movedImage.start, movedImage.length], [2, 7]);
});

test("a saved merge entry is find and replace, with no type added by the open", () => {
	const edit: Json = {
		timeline: { tracks: [{ clips: [{ asset: { type: "rich-text", text: "Hi {{ NAME }}" }, start: 0, length: 3 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [{ find: "NAME", replace: "Ada" }],
	};
	const saved = reopenAndSave(edit);
	const name = saved.merge.find((m: Json) => m.find === "NAME");
	assert.deepEqual(name, { find: "NAME", replace: "Ada" });
	assert.ok(saved.merge.every((m: Json) => !("type" in m)), "no entry carries a type");
});

test("bulk combine keeps a content template's narration on its clip, and places smart timing in seconds", async () => {
	const { combineTemplatesForRow } = await import("../lib/bulk-generate/combine");
	const slide = (id: string, templateId: string, startTime: number) => ({
		id,
		templateId,
		title: id,
		track: 0,
		repeats: false,
		minRepeats: 1,
		maxRepeats: 1,
		mergeFields: "",
		timingMode: "absolute" as const,
		startTime,
		minDuration: 0,
		maxDuration: 0,
		placement: "sequence" as const,
	});
	const narration = JSON.stringify({ text: "Welcome", voice: "Matthew", hash: "h1", audioUrl: "https://example.com/n.wav", words: [] });
	const edits = new Map<string, Json>([
		[
			"intro",
			{
				timeline: { tracks: [{ clips: [{ asset: { type: "image", src: "https://example.com/i.png" }, start: 0, length: 3 }] }] },
			},
		],
		[
			"talk",
			{
				timeline: {
					tracks: [
						{ clips: [{ asset: { type: "text", text: "Title" }, start: 0, length: "end" }] },
						{ clips: [{ asset: { type: "audio", src: "https://example.com/n.wav" }, start: 0, length: 4 }] },
					],
				},
				merge: [{ find: "__CFS_NARRATION_1_0", replace: narration }],
			},
		],
	]);
	const combined = combineTemplatesForRow([slide("a", "intro", 0), slide("b", "talk", 1)] as never, edits as never, {}) as Json;
	const tracks: Json[] = combined.timeline.tracks;
	const audioAt = tracks.findIndex((t) => t.clips.some((c: Json) => c.asset.type === "audio"));
	assert.ok(audioAt >= 0);
	const entry = combined.merge.find((m: Json) => m.find === `__CFS_NARRATION_${audioAt}_0`);
	assert.ok(entry, "the narration names the audio clip's place in the combined video");
	assert.equal(entry.replace, narration);
	assert.ok(!combined.merge.some((m: Json) => m.find === "__CFS_NARRATION_1_0" && audioAt !== 1), "not left at its place in its own template");
	const title = tracks.flatMap((t) => t.clips).find((c: Json) => c.asset.type === "text") as Json;
	assert.deepEqual([title.start, title.length], [3, 4], "an \"end\" title spans its own template, not the whole video");
});

test("a text animation with no length of its own saves without one", () => {
	// ShotStack's gallery "Wellness Meditation Ad": the import reads the fade-in
	// as 80% of the clip, and the save wrote that back as a 7 s fade.
	const clip = (text: string, animation: Json) => ({
		asset: { type: "rich-text", text, font: { family: "Lato Light", size: 45 }, align: { horizontal: "right", vertical: "middle" }, animation },
		start: 0.8,
		length: 9.2,
		width: 780,
		height: 143,
		position: "center",
	});
	const edit: Json = {
		timeline: { tracks: [{ clips: [clip("TAKE A MOMENT", { preset: "fadeIn", style: "word" })] }, { clips: [clip("Wellness Co.", { preset: "fadeIn", duration: 1.5 })] }] },
		output: { format: "mp4", size: { width: 1920, height: 1080 } },
	};
	const out = reopenAndSave(edit);
	const anims = out.timeline.tracks.map((t: Json) => t.clips[0].asset.animation);
	assert.deepEqual(anims[0], { preset: "fadeIn", style: "word" });
	assert.equal(anims[1].duration, 1.5, "an author's own length stays");
});

test("a luma matte stays on the track of the clip it mattes", () => {
	// ShotStack's gallery "Year in Review Memories Collage": a shape revealed
	// through a luma on its own track. The editor's rows hold one kind each, so
	// the open split them and the save wrote the matte on a track of its own.
	const edit: Json = {
		timeline: {
			tracks: [
				{ clips: [
					{ asset: { type: "svg", src: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#f00"/></svg>' }, start: 1, length: "end" },
					{ asset: { type: "luma", src: "https://x.test/wipe.mp4" }, start: 1, length: 2 },
				] },
				{ clips: [{ asset: { type: "image", src: "https://x.test/a.png" }, start: 0, length: 4 }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const out = reopenAndSave(edit);
	const kinds = out.timeline.tracks.map((t: Json) => t.clips.map((c: Json) => c.asset.type).sort().join(","));
	assert.deepEqual(kinds, ["luma,svg", "image"]);
});

test("a soundtrack keeps its fade", () => {
	// ShotStack's gallery "Local News Intro with Overlay": the fade-out was lost.
	const edit: Json = {
		timeline: {
			soundtrack: { src: "https://x.test/music.mp3", effect: "fadeOut" },
			tracks: [{ clips: [{ asset: { type: "image", src: "https://x.test/a.png" }, start: 0, length: 4 }] }],
		},
		output: { format: "mp4", size: { width: 1920, height: 1080 } },
	};
	assert.equal(reopenAndSave(edit).timeline.soundtrack?.effect, "fadeOut");
});

test("a clip's fit comes back as the file had it", () => {
	// An unset fit is ShotStack's "crop" (fill, keep the aspect ratio); the save
	// wrote "cover", which ShotStack draws stretched.
	const edit: Json = {
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "svg", src: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><rect width="10" height="20"/></svg>' }, start: 0, length: 4 }] },
				{ clips: [{ asset: { type: "image", src: "https://x.test/a.png" }, start: 0, length: 4 }] },
				{ clips: [{ asset: { type: "image", src: "https://x.test/b.png" }, start: 0, length: 4, fit: "cover" }] },
				{ clips: [{ asset: { type: "video", src: "https://x.test/v.mp4" }, start: 0, length: 4, fit: "contain" }] },
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const out = reopenAndSave(edit);
	const fits = out.timeline.tracks.map((t: Json) => t.clips[0].fit);
	assert.deepEqual(fits, [undefined, undefined, "cover", "contain"]);
	// A fit changed in the editor is written.
	const p = quiet(() => shotstackToOpenReel(JSON.parse(JSON.stringify(edit))));
	const media = p.mediaLibrary.items.find((m) => (m as Json).originalUrl === "https://x.test/a.png");
	const img = p.timeline.tracks.flatMap((t) => t.clips).find((c) => c.mediaId === media?.id);
	assert.ok(img, "the picture clip");
	img.transform.fitMode = "contain";
	const saved = quiet(() => openReelToShotstack(p));
	const back = saved.timeline.tracks.flatMap((t) => t.clips).find((c) => (c.asset as Json).src === "https://x.test/a.png");
	assert.equal(back?.fit, "contain");
});
