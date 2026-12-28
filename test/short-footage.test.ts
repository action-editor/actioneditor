/**
 * A row's clip that is shorter than its place in the template (lib/clip/timing.ts, lib/bulk-generate/run-merge.ts).
 *
 * A template's footage can have a set length, 6 s say, and a row bring a clip of 3 s. The video kept
 * its 6 s and its second half was black, with no word about it in the run's answer or on the review
 * card. Now the video ends with its clip when nothing else goes on after it, just as the setting
 * "Source" makes it. When something does go on (a title, a sound, an end card) it is never cut off:
 * the video keeps its length, and the run and the card say where it has no footage.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as ReactModule from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import type { ShotstackEdit } from "../lib/bulk-generate/combine";
import { normalizeMergeData } from "../lib/bulk-generate/merge-data";
import { editEndSec, mergeLikedClipsWithRows, runMergeGenerate } from "../lib/bulk-generate/run-merge";
import { withClipTiming } from "../lib/clip/timing";
import { cleanDiskPost } from "../lib/desktop/node/library";
import { LOCALES } from "../lib/i18n/locales";
import { callRoute, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "short-footage-test-secret";

// tsx compiles packages/actioneditor-editor with the classic JSX transform, which calls the global React.
(globalThis as Record<string, unknown>).React = ReactModule;

type Clip = Record<string, unknown>;
type Times = Record<string, [number, number]>;

const ROW_CLIP = "https://cdn.test/row.mp4";

/** The template's footage: a place of 6 s that a row's clip fills. */
const footage = (over: Clip = {}): Clip => {
	const { asset, ...clip } = over;
	return { id: "footage", start: 0, length: 6, ...clip, asset: { type: "video", src: "{{ CLIP_SRC }}", ...(asset as Clip | undefined) } };
};
const title = (start: number, length: number): Clip => ({ id: "title", asset: { type: "text", text: "Watch this" }, start, length });
const picture = (id: string, start: number, length: number, over: Clip = {}): Clip => ({ id, asset: { type: "image", src: `https://cdn.test/${id}.png` }, start, length, ...over });
const backdrop = (length: number): Clip => ({ id: "backdrop", asset: { type: "html", html: "<p></p>" }, start: 0, length, openreelBackground: { presetId: "solid-black" } });
const asLongAsItsSource = (clip: Clip): Clip => withClipTiming(clip, { length: "source", anchor: "start" }, "footage");

interface Run {
	/** How long the row's clip is, and whether it is a liked idea cut from a longer file or an address in the cell. */
	seconds?: number;
	how?: "liked" | "pasted";
	/** What the editor keeps beside the tracks (lib/editor/extensions.ts), and the timeline's own soundtrack. */
	beside?: Record<string, unknown>;
	soundtrack?: { src: string };
	keepsLength?: boolean;
}

/** Generate one row over a template with these tracks (the first is in front), and give back its video's edit. */
async function made(tracks: Clip[][], { seconds = 3.04, how = "liked", beside, soundtrack, keepsLength }: Run = {}) {
	const template = {
		output: { size: { width: 1080, height: 1920 } },
		merge: [
			{ find: "CLIP_SRC", replace: "https://cdn.test/fallback.mp4" },
			...(beside ? [{ find: "__OPENREEL_EXT__", replace: JSON.stringify({ v: 1, ...beside }) }] : []),
		],
		timeline: { ...(soundtrack ? { soundtrack } : {}), tracks: tracks.map((clips) => ({ clips })) },
	} as unknown as ShotstackEdit;
	const idea = { id: "idea-1", title: "An idea", text: "Welcome everyone", startSec: 10, endSec: 10 + seconds, sourceUrl: "https://cdn.test/talk.mp4" };
	const mergeData = normalizeMergeData({ rows: [how === "liked" ? { id: "a", values: {}, clipIdeas: { CLIP_SRC: idea } } : { id: "a", values: { CLIP_SRC: ROW_CLIP } }] });
	const edits: ShotstackEdit[] = [];
	const gaps: unknown[] = [];
	const result = await runMergeGenerate({
		context: {
			templatesApiBase: "",
			templatesApiQuery: "",
			templateStore: {
				readEdit: async () => template,
				createInstance: async ({ edit }) => {
					edits.push(edit);
					return "made-1";
				},
			},
		},
		templatesByRatio: { "9:16": "template-1" },
		ratios: [{ id: "9:16", width: 1080, height: 1920 }],
		mergeData,
		likedClips: mergeLikedClipsWithRows([], mergeData),
		baseName: "Camp",
		reframeClip: async () => ({ urlsByRatio: { "9:16": ROW_CLIP }, durationSec: seconds }),
		measureDuration: async (url) => (url === ROW_CLIP ? seconds : 99),
		keepsLength,
		onOutputCreated: (info) => void gaps.push(info.footageGaps),
	});
	assert.deepEqual(result.errors, []);
	const clips = (edits[0].timeline?.tracks ?? []).flatMap((track) => track.clips ?? []) as unknown as Array<{ id: string; start: number; length: number }>;
	return {
		seconds: editEndSec(edits[0]),
		clips: Object.fromEntries(clips.map((c) => [c.id, [c.start, c.length]])) as Times,
		gaps: gaps[0],
	};
}

const GAP = [{ fromSec: 3.04, toSec: 6 }];

test("a clip shorter than its place ends the video with it, when nothing goes on after it", async () => {
	for (const how of ["liked", "pasted"] as const) {
		assert.deepEqual(await made([[footage()]], { how }), { seconds: 3.04, clips: { footage: [0, 3.04] }, gaps: [] }, how);
	}
});

test("what is as long as the video follows it, and a title that ends in time stays as it is", async () => {
	const caption = withClipTiming(title(0, 6), { length: "fill", anchor: "start" }, "title");
	assert.deepEqual(await made([[caption], [footage()], [backdrop(6)]]), {
		seconds: 3.04,
		clips: { title: [0, 3.04], footage: [0, 3.04], backdrop: [0, 3.04] },
		gaps: [],
	});
	assert.deepEqual((await made([[title(0, 2)], [footage()]])).clips, { title: [0, 2], footage: [0, 3.04] });
	// Two layers of the same clip, a blurred one behind.
	assert.deepEqual(await made([[footage()], [footage({ id: "behind" })]]), { seconds: 3.04, clips: { footage: [0, 3.04], behind: [0, 3.04] }, gaps: [] });
});

test("it is the video that setting the footage to Source makes", async () => {
	for (const [name, tracks] of Object.entries({
		alone: (clip: Clip) => [[clip]],
		"over a backdrop": (clip: Clip) => [[clip], [backdrop(6)]],
		"under a title that ends in time": (clip: Clip) => [[title(0, 2)], [clip]],
		"after an opening": (clip: Clip) => [[picture("opening", 0, 2), { ...clip, start: 2 }]],
	})) {
		const setLength = await made(tracks(footage()));
		assert.deepEqual(setLength, await made(tracks(asLongAsItsSource(footage()))), name);
		assert.ok(setLength.seconds < 6, name);
	}
});

test("with something still on after the clip the video keeps its length, and the run says where it has no footage", async () => {
	const sound = (length: number): Clip => ({ id: "sound", asset: { type: "audio", src: "https://cdn.test/music.mp3" }, start: 0, length });
	const kept = { seconds: 6, footage: [0, 6], gaps: GAP };
	for (const [name, tracks, run] of [
		["a title", [[title(0, 6)], [footage()]], {}],
		["a title over the end alone", [[title(4, 2)], [footage()]], {}],
		["a sound", [[footage()], [sound(6)]], {}],
		["a sticker", [[footage()]], { beside: { stickerClips: [{ id: "s", startTime: 0, duration: 6 }] } }],
		["a 3D scene", [[footage()]], { beside: { sceneClips: [{ id: "s", startTime: 1, duration: 5 }] } }],
		["a soundtrack", [[footage()]], { soundtrack: { src: "https://cdn.test/music.mp3" } }],
		["a voice that is laid over it afterwards", [[footage()]], { keepsLength: true }],
	] as Array<[string, Clip[][], Run]>) {
		for (const how of ["liked", "pasted"] as const) {
			const video = await made(tracks, { ...run, how });
			assert.deepEqual({ seconds: video.seconds, footage: video.clips.footage, gaps: video.gaps }, kept, `${name}, ${how}`);
		}
	}
	const card = await made([[footage(), picture("card", 6, 2)]]);
	assert.deepEqual(card, { seconds: 8, clips: { footage: [0, 6], card: [6, 2] }, gaps: GAP }, "an end card is still shown, where the template has it");
	const middle = await made([[picture("opening", 0, 2), footage({ start: 2 }), picture("card", 8, 2)]]);
	assert.deepEqual(middle.gaps, [{ fromSec: 5.04, toSec: 8 }]);
	// Footage as long as the video, under a title that says how long that is.
	const behind = await made([[title(0, 6)], [withClipTiming(footage(), { length: "fill", anchor: "start" }, "footage")]]);
	assert.deepEqual([behind.seconds, behind.gaps], [6, GAP]);
});

test("no word about a stretch that a picture in front covers", async () => {
	assert.deepEqual((await made([[picture("cover", 3, 3)], [title(0, 6)], [footage()]])).gaps, []);
	assert.deepEqual((await made([[picture("cover", 4.5, 1.5)], [footage()]])).gaps, [{ fromSec: 3.04, toSec: 4.5 }]);
	assert.deepEqual((await made([[picture("logo", 3, 3, { scale: 0.3 })], [footage()]])).gaps, GAP, "a small one does not cover it");
	assert.deepEqual((await made([[title(0, 6)], [footage()], [picture("behind", 0, 6)]])).gaps, GAP, "one behind it may be hidden by the last picture standing still");
});

test("a clip that fills its place is cut to it as before", async () => {
	for (const how of ["liked", "pasted"] as const) {
		for (const seconds of [6, 12]) {
			const { gaps, ...video } = await made([[footage()]], { seconds, how });
			assert.deepEqual(video, { seconds: 6, clips: { footage: [0, 6] } }, `${how}, ${seconds} s`);
			assert.equal((gaps as unknown[] | undefined)?.length ?? 0, 0);
		}
	}
});

test("a clip's own speed counts, and one that does not simply run through its file is left alone", async () => {
	const fast = footage({ asset: { speed: 2 } });
	assert.equal((await made([[fast]], { seconds: 8 })).seconds, 4, "8 s at twice the speed");
	assert.equal((await made([[fast]], { seconds: 12 })).seconds, 6);
	const left = { seconds: 6, clips: { footage: [0, 6] }, gaps: [] };
	assert.deepEqual(await made([[footage({ openreelClip: { reversed: true } })]]), left, "in reverse");
	assert.deepEqual(await made([[footage()]], { beside: { speed: [{ clipId: "footage", keyframes: [{ id: "k", time: 0, speed: 0.5 }] }] } }), left, "with a speed ramp");
});

test("a second cut that starts past the end of a shorter clip is left out, not shown black", async () => {
	const cuts = [footage({ length: 4 }), footage({ id: "second", start: 4, length: 4, asset: { trim: 5 } })];
	assert.deepEqual(await made([cuts], { seconds: 3, how: "pasted" }), { seconds: 3, clips: { footage: [0, 3] }, gaps: [] });
	const elastic = [asLongAsItsSource(cuts[0]), withClipTiming(cuts[1], { length: "source", anchor: "after", afterClipId: "footage" }, "second")];
	assert.deepEqual((await made([elastic], { seconds: 3, how: "pasted" })).clips, { footage: [0, 3] });
});

test("the run's answer, the review item and a device's post all keep it, and an AI app is told the way out", async () => {
	const { footageGapSpans, footageGapsFromSocialMeta, footageGapWarning } = await import("../lib/render/gate");
	assert.deepEqual(footageGapsFromSocialMeta({ render_check: { pass: true, footageGaps: GAP } }), GAP);
	for (const nothing of [null, undefined, {}, { render_check: null }, { render_check: { footageGaps: "3-6" } }, { render_check: { footageGaps: [null, { fromSec: 6, toSec: 3 }, { fromSec: "x" }] } }]) {
		assert.deepEqual(footageGapsFromSocialMeta(nothing), []);
	}
	assert.equal(footageGapSpans([...GAP, { fromSec: 13, toSec: 16.25 }]), "3.0–6.0, 13.0–16.3");
	assert.match(footageGapWarning(GAP), /^No footage at 3\.0–6\.0 s: .*tell the user before this video is approved or posted\..*op: "setTiming", clipId, length: "source"/);
	assert.doesNotMatch(footageGapWarning(GAP, false), /approved or posted/, "a video the run did not keep is not in review");

	const post = { id: "lpost_1", pipelineId: "p", title: "One" };
	assert.deepEqual(cleanDiskPost({ ...post, footageGaps: GAP }, 1)?.footageGaps, GAP, "in the desktop app's folder");
	assert.equal(cleanDiskPost({ ...post, footageGaps: [{ fromSec: 6, toSec: 3 }, "x"] }, 1)?.footageGaps, undefined);

	// The Generate tab's hook runs only in the editor: what it hands on is read here.
	const hook = readFileSync("packages/actioneditor-editor/editor/generate/use-generate-run.ts", "utf8");
	assert.match(hook, /keepsLength: groupWantsSlideNarration\(/);
	assert.match(hook, /expectsAudio: !!job\.clip,\s*footageGaps,/);
	assert.match(hook, /footageGaps, footageWarning: footageGapWarning\(footageGaps\)/);
	assert.match(hook, /footageGaps: r\.renderCheck\?\.footageGaps/);
});

test("an AI app that lists the review queue is told which video it is", async () => {
	const { queueTools } = await import("../lib/mcp/tools/queue");
	const { fakeTables } = await import("./helpers/fake-tables");
	const rows = [
		{ id: "q1", user_id: "ana", status: "reviewing", created_at: "2026-12-27T10:00:00Z", social_meta: { render_check: { pass: true, footageGaps: GAP } } },
		{ id: "q2", user_id: "ana", status: "reviewing", created_at: "2026-12-27T09:00:00Z", social_meta: { render_check: { pass: true } } },
	];
	const list = queueTools.find((tool) => tool.name === "queue_list");
	const { items } = (await list?.handler?.({}, { userId: "ana", supabase: fakeTables({ pipeline_queue: rows }).client } as never)) as { items: Clip[] };
	assert.match(String(items.find((item) => item.id === "q1")?.footageWarning), /^No footage at 3\.0–6\.0 s/);
	assert.equal(items.find((item) => item.id === "q2")?.footageWarning, undefined);
});

test("the review item keeps the note through a change of its text, and loses it once its video is made again", async () => {
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	const VIDEO = "https://cdn.example.com/v1.mp4";
	const text = { platforms: [{ platform: "youtube", title: "Rain", description: "It rains." }] };
	const change = async (body: Clip): Promise<Clip> => {
		const row: Clip = { id: "q1", user_id: "ana", pipeline_id: null, status: "reviewing", trimmed_video_url: VIDEO, social_meta: { ...text, render_check: { pass: true, expectsFootage: true, footageGaps: GAP } } };
		restDatabase({ pipeline_queue: [row] });
		const answer = await callRoute(PATCH, "/api/pipeline-queue", { userId: "ana", method: "PATCH", body: { id: "q1", ...body } });
		assert.equal(answer.status, 200, JSON.stringify(answer.json));
		return row.social_meta as Clip;
	};
	const noted = { pass: true, expectsFootage: true, footageGaps: GAP };
	assert.deepEqual((await change({ clip_title: "Rain in spring" })).render_check, noted);
	assert.deepEqual((await change({ trimmed_video_url: VIDEO })).render_check, noted, "the same video");
	const again = await change({ trimmed_video_url: "https://cdn.example.com/v2.mp4" });
	assert.deepEqual(again.render_check, { pass: true, expectsFootage: true });
	assert.match(JSON.stringify(again), /It rains\./, "its text stays");
});

test("the card and the results say it in every language, with the setting's own name", async () => {
	const { FootageGapNotice, GenerateFootageNotices } = await import("../packages/actioneditor-editor/editor/generate/FootageGapNotice");
	const draw = (locale: (typeof LOCALES)[number], messages: Record<string, unknown>, element: ReactModule.ReactElement) =>
		renderToStaticMarkup(ReactModule.createElement(IntlProvider, { locale, messages, timeZone: "UTC" } as never, element)).replaceAll("&amp;", "&");
	for (const locale of LOCALES) {
		const read = (file: string) => JSON.parse(readFileSync(`lib/i18n/messages/${locale}/${file}.json`, "utf8"));
		const messages = { pipelineGenerate: read("pipelineGenerate"), inspector: read("inspector") };
		const setting = messages.inspector.clipTiming;
		const card = draw(locale, messages, ReactModule.createElement(FootageGapNotice, { gaps: GAP }));
		assert.match(card, ["es", "fr", "it", "pt"].includes(locale) ? /3,0–6,0/ : /3\.0–6\.0/, locale);
		assert.ok(card.includes(setting.heading) && card.includes(setting.lengths.source.label), locale);
		assert.equal(draw(locale, messages, ReactModule.createElement(FootageGapNotice, { gaps: [] })), "");
		const result = (jobIndex: number, footageGaps?: typeof GAP) => ({ jobIndex, jobLabel: `Row ${jobIndex}`, templateId: "t", videoUrl: "", values: {}, renderCheck: { footageGaps } });
		const list = draw(locale, messages, ReactModule.createElement(GenerateFootageNotices, { results: [result(1), result(2, GAP)] as never }));
		assert.ok(list.includes("Row 2: ") && !list.includes("Row 1"), locale);
		assert.equal(draw(locale, messages, ReactModule.createElement(GenerateFootageNotices, { results: [result(1)] as never })), "");
	}
});
