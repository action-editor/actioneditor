/**
 * A livestream playlist saved in this browser (a guest's), and the desktop
 * app sending one out: the pure rules, with no IndexedDB, Electron or FFmpeg.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isLivePlaylistId,
	failedStreamTargets,
	liveStreamArgs,
	maxConcurrentStreams,
	parseStreamTarget,
	parseStreamTargets,
	redactStreamOutput,
	streamFailureMessage,
	streamPictureSize,
	streamProtocols,
} from "../lib/desktop/node/live-stream";
import {
	isLocalLivestreamId,
	LOCAL_LIVESTREAM_PREFIX,
	localLivePlayerPath,
	localSourceIdOf,
	localSourceRef,
} from "../lib/editor/session";
import {
	editWithMergeRow,
	groupLookupFromPipelines,
	localPlayerState,
	localPlaylistPayload,
	localPlaySlots,
	newLocalLivestreamRow,
	normalizeLocalLivestreamRow,
	patchLocalLivestream,
} from "../lib/livestream/local-playlist";
import { collectTemplateAudio } from "../lib/livestream/template-audio";

const pipelines = [
	{
		id: "lpipe_one",
		generation_settings: {
			bulkGenerate: {
				groups: [
					{
						id: "g1",
						name: "Promo",
						templatesByRatio: { "16:9": "local_wide", "9:16": "local_tall" },
						mergeData: {
							rows: [
								{ id: "r1", values: { HEADLINE: "First" } },
								{ id: "r2", ignored: true, values: { HEADLINE: "Skipped" } },
								{ id: "r3", values: { HEADLINE: "Third" } },
							],
						},
					},
					{ id: "f1", kind: "folder", name: "Folder" },
				],
			},
		},
	},
];
const lookup = groupLookupFromPipelines(pipelines);
const fresh = () => newLocalLivestreamRow(`${LOCAL_LIVESTREAM_PREFIX}abc123abc123`, "Livestream 1", 1000);
const video = { kind: "source", url: localSourceRef("file-1"), name: "clip.mp4" };
const photo = { kind: "source", url: localSourceRef("file-2"), name: "still.png" };

test("ids, the player address and file srcs", () => {
	assert.equal(isLocalLivestreamId("llive_abc"), true);
	assert.equal(isLocalLivestreamId("3b0e7c1a-uuid"), false);
	assert.equal(localLivePlayerPath("llive_abc"), "/guest/live?id=llive_abc");
	assert.equal(localSourceIdOf(localSourceRef("file-1")), "file-1");
	assert.equal(localSourceIdOf("https://x/a.mp4"), null);
});

test("a new playlist starts off, looping, empty", () => {
	const row = fresh();
	assert.equal(row.settings.enabled, false);
	assert.equal(row.settings.loop, true);
	assert.deepEqual(row.settings.items, []);
	// Off: the player gets no slots, as the server's state route gives none.
	assert.deepEqual(localPlayerState(row, lookup).slots, []);
});

test("add takes files on this computer and https, and refuses the rest", () => {
	let row = patchLocalLivestream(fresh(), { op: "add", items: [video, photo] }, lookup, 2000);
	assert.equal(row.updatedAt, 2000);
	assert.equal(row.settings.items.length, 2);
	assert.equal(row.settings.items[0]?.kind === "source" && row.settings.items[0].mediaKind, "video");
	const still = row.settings.items[1];
	assert.equal(still?.kind === "source" && still.mediaKind, "image");
	assert.equal(still?.kind === "source" && still.durationSec, 8);
	row = patchLocalLivestream(row, { op: "add", items: [{ kind: "source", url: "https://x/a.mp4" }] }, lookup);
	assert.equal(row.settings.items.length, 3);
	assert.throws(() => patchLocalLivestream(row, { op: "add", items: [{ kind: "source", url: "blob:http://x/1" }] }, lookup));
	assert.throws(() => patchLocalLivestream(row, { op: "add", items: [{ kind: "source", url: "file:///etc/passwd" }] }, lookup));
	assert.throws(() => patchLocalLivestream(row, { op: "add", items: [{ kind: "source" }] }, lookup));
});

test("a template group must be on a pipeline in this browser, and a folder is not one", () => {
	const ok = patchLocalLivestream(
		fresh(),
		{ op: "add", items: [{ kind: "template_group", pipelineId: "lpipe_one", groupId: "g1" }] },
		lookup,
	);
	assert.equal(ok.settings.items[0]?.name, "Promo");
	for (const groupId of ["nope", "f1"]) {
		assert.throws(() =>
			patchLocalLivestream(fresh(), { op: "add", items: [{ kind: "template_group", pipelineId: "lpipe_one", groupId }] }, lookup),
		);
	}
});

test("slots: a source is one, a group one per row that is not ignored, at the canvas's template", () => {
	let row = patchLocalLivestream(
		fresh(),
		{ op: "add", items: [video, { kind: "template_group", pipelineId: "lpipe_one", groupId: "g1" }] },
		lookup,
	);
	row = patchLocalLivestream(row, { enabled: true }, lookup);
	const slots = localPlaySlots(row, lookup);
	assert.deepEqual(
		slots.map((s) => [s.mode, s.templateId, s.rowId, s.rowValues?.HEADLINE ?? null]),
		[
			["source", null, null, null],
			["preview", "local_wide", "r1", "First"],
			["preview", "local_wide", "r3", "Third"],
		],
	);
	assert.equal(slots[0]?.url, localSourceRef("file-1"));
	const tall = patchLocalLivestream(row, { canvasRatio: "9:16" }, lookup);
	assert.equal(localPlaySlots(tall, lookup)[1]?.templateId, "local_tall");
	// A canvas the group has no template for: the slot is missing, and the drawer says so.
	const square = patchLocalLivestream(row, { canvasRatio: "1:1" }, lookup);
	assert.equal(localPlaySlots(square, lookup)[1]?.missing, true);
	assert.equal(localPlaylistPayload(square, lookup).items[1]?.mismatch, true);
	assert.equal(localPlaylistPayload(row, lookup).items[1]?.rowCount, 2);
});

test("ended and skip move the playhead; the last item wraps when looping", () => {
	let row = patchLocalLivestream(fresh(), { op: "add", items: [video, photo] }, lookup);
	row = patchLocalLivestream(row, { op: "ended" }, lookup);
	assert.equal(row.playhead.nowPlayingSlotIndex, 1);
	assert.equal(row.playhead.skipEpoch, 1);
	row = patchLocalLivestream(row, { op: "skip" }, lookup);
	assert.equal(row.playhead.nowPlayingSlotIndex, 0);
	assert.equal(row.playhead.skipEpoch, 2);
});

test("on, restart, reorder, remove, rename and settings", () => {
	let row = patchLocalLivestream(fresh(), { op: "add", items: [video, photo] }, lookup);
	const [a, b] = row.settings.items.map((i) => i.id);
	row = patchLocalLivestream(row, { enabled: true }, lookup, 5000);
	assert.equal(row.settings.enabled, true);
	assert.equal(row.settings.sessionEpoch, 1);
	assert.equal(row.settings.liveStartedAt, new Date(5000).toISOString());
	row = patchLocalLivestream(row, { op: "restart" }, lookup);
	assert.equal(row.settings.sessionEpoch, 2);
	row = patchLocalLivestream(row, { op: "reorder", itemIds: [b, a] }, lookup);
	assert.deepEqual(row.settings.items.map((i) => i.id), [b, a]);
	assert.throws(() => patchLocalLivestream(row, { op: "reorder", itemIds: [a] }, lookup));
	row = patchLocalLivestream(row, { op: "rename", itemId: b, name: "Slate", durationSec: 3 }, lookup);
	const slate = row.settings.items[0];
	assert.equal(slate?.name, "Slate");
	assert.equal(slate?.kind === "source" && slate.durationSec, 3);
	row = patchLocalLivestream(row, { op: "remove", itemIds: [b] }, lookup);
	assert.deepEqual(row.settings.items.map((i) => i.id), [a]);
	row = patchLocalLivestream(row, { name: "  Evening show ", canvasRatio: "9:16", canvasWidth: 720, canvasHeight: 1280 }, lookup);
	assert.equal(row.name, "Evening show");
	assert.equal(localPlayerState(row, lookup).canvasWidth, 720);
	assert.throws(() => patchLocalLivestream(row, { canvasRatio: "wide" }, lookup));
	// Playing once through needs something to end on.
	assert.throws(() => patchLocalLivestream(row, { loop: false }, lookup));
	row = patchLocalLivestream(row, { loop: false, endItem: photo }, lookup);
	assert.equal(localPlaySlots(row, lookup).at(-1)?.isBumper, true);
	// What only the server can do says so.
	assert.throws(() => patchLocalLivestream(row, { op: "convert", itemId: a }, lookup), /account/);
});

test("the stream address is kept with the playlist and survives a read", () => {
	const row = patchLocalLivestream(fresh(), { streamOut: { url: " rtmp://127.0.0.1/live ", key: " k1 " } }, lookup);
	assert.deepEqual(row.streamOut, { url: "rtmp://127.0.0.1/live", key: "k1" });
	const read = normalizeLocalLivestreamRow(JSON.parse(JSON.stringify(row)));
	assert.deepEqual(read?.streamOut, row.streamOut);
	assert.equal(read?.settings.enabled, false);
	assert.equal(patchLocalLivestream(row, { streamOut: null }, lookup).streamOut, null);
	assert.equal(normalizeLocalLivestreamRow({ name: "no id" }), null);
});

test("a merge row fills the template without changing the saved edit", () => {
	const edit = { timeline: {}, merge: [{ find: "HEADLINE", replace: "Authored" }, { find: "CTA", replace: "Buy" }] };
	const filled = editWithMergeRow(edit, { HEADLINE: "Row", PRICE: "$5" });
	assert.deepEqual(filled.merge, [
		{ find: "HEADLINE", replace: "Row" },
		{ find: "CTA", replace: "Buy" },
		{ find: "PRICE", replace: "$5" },
	]);
	assert.equal(edit.merge[0]?.replace, "Authored");
	assert.equal(editWithMergeRow(edit, null), edit);
});

test("template sound: https only unless a resolver hands back local files; footage only when asked", () => {
	const project = {
		timeline: {
			tracks: [
				{ type: "audio", clips: [{ mediaId: "m1", startTime: 0, duration: 4, inPoint: 1, volume: 1 }] },
				{
					type: "video",
					clips: [
						{ mediaId: "m2", startTime: 0, duration: 4, inPoint: 0, volume: 1 },
						{ mediaId: "m2", startTime: 4, duration: 2, inPoint: 0, volume: 1, speed: 2 },
						{ mediaId: "m3", startTime: 0, duration: 4, inPoint: 0, volume: 1 },
					],
				},
			],
		},
		mediaLibrary: {
			items: [
				{ id: "m1", type: "audio", originalUrl: "local://a1" },
				{ id: "m2", type: "video", originalUrl: "local://v1" },
				{ id: "m3", type: "image", originalUrl: "local://i1" },
			],
		},
	};
	assert.deepEqual(collectTemplateAudio(project), []);
	const resolveUrl = (raw: unknown) => (typeof raw === "string" && raw.startsWith("local://") ? `blob:${raw.slice(8)}` : null);
	assert.deepEqual(
		collectTemplateAudio(project, { resolveUrl }).map((c) => [c.url, c.offset]),
		[["blob:a1", 1]],
	);
	// Footage at its own speed joins in; the retimed clip and the picture do not.
	assert.deepEqual(
		collectTemplateAudio(project, { resolveUrl, includeVideoClips: true }).map((c) => [c.url, c.start]),
		[
			["blob:a1", 0],
			["blob:v1", 0],
		],
	);
});

test("stream target: rtmp only, the key joined on, never anything that reads as an argument", () => {
	assert.equal(isLivePlaylistId("llive_0123456789abcdef"), true);
	assert.equal(isLivePlaylistId("llive_../../x"), false);
	const plain = parseStreamTarget("rtmp://a.rtmp.youtube.com/live2/", "abcd-1234", { rtmps: false });
	assert.deepEqual(plain, { ok: true, output: "rtmp://a.rtmp.youtube.com/live2/abcd-1234", display: "rtmp://a.rtmp.youtube.com" });
	const localhost = parseStreamTarget("rtmp://127.0.0.1:1935/live/show", "", { rtmps: false });
	assert.equal(localhost.ok && localhost.output, "rtmp://127.0.0.1:1935/live/show");
	assert.equal(parseStreamTarget("rtmps://live.example.com:443/rtmp", "k", { rtmps: false }).ok, false);
	assert.equal(parseStreamTarget("rtmps://live.example.com:443/rtmp", "k", { rtmps: true }).ok, true);
	for (const bad of ["", "https://x/y", "file:///tmp/out.flv", "/tmp/out.flv", "rtmp://x/app -f null", "rtmp://x/a\"b", "-y"]) {
		assert.equal(parseStreamTarget(bad, "k", { rtmps: true }).ok, false, bad);
	}
	assert.equal(parseStreamTarget("rtmp://x/app", "k -re", { rtmps: true }).ok, false);
});

test("stream arguments: recording in on standard input, FLV out, keyframe every two seconds", () => {
	assert.deepEqual(streamPictureSize(1920, 1080), { width: 1920, height: 1080 });
	assert.deepEqual(streamPictureSize(2160, 3840), { width: 1080, height: 1920 });
	assert.deepEqual(streamPictureSize("x", null), { width: 1920, height: 1080 });
	const args = liveStreamArgs({ output: "rtmp://h/app/key", size: { width: 1280, height: 720 }, encoder: "h264_videotoolbox" });
	assert.equal(args.at(-1), "rtmp://h/app/key");
	assert.equal(args[args.indexOf("-i") + 1], "pipe:0");
	assert.equal(args[args.indexOf("-f", args.indexOf("-i")) + 1], "flv");
	assert.equal(args[args.indexOf("-g") + 1], "60");
	assert.equal(args[args.indexOf("-b:v") + 1], "4000k");
	assert.ok(args[args.indexOf("-vf") + 1]?.includes("scale=1280:720"));
	assert.ok(liveStreamArgs({ output: "rtmp://h/a", size: { width: 1280, height: 720 }, encoder: "libopenh264" }).includes("libopenh264"));
	const win = liveStreamArgs({ output: "rtmp://h/a", size: { width: 1280, height: 720 }, encoder: "h264_mf" });
	assert.equal(win[win.indexOf("-c:v") + 1], "h264_mf");
	assert.equal(win[win.indexOf("-scenario") + 1], "live_streaming");
	assert.equal(win[win.indexOf("-rate_control") + 1], "cbr");
	assert.equal(win[win.indexOf("-b:v") + 1], "4000k");
	assert.deepEqual(streamProtocols("Input:\n  file\n  rtmp\nOutput:\n  file\n  rtmp\n  tee\n"), { rtmp: true, rtmps: false });
	assert.deepEqual(streamProtocols("Input:\n  rtmps\nOutput:\n  rtmp\n  rtmps\n"), { rtmp: true, rtmps: true });
});

test("the stream key stays out of the log and the status line", () => {
	const target = { output: "rtmp://h/app/secret-key", display: "rtmp://h" };
	const tail = "[rtmp @ 0x1] Cannot open connection tcp://h:1935\nrtmp://h/app/secret-key: Connection refused";
	assert.equal(redactStreamOutput(tail, target).includes("secret-key"), false);
	assert.match(streamFailureMessage(tail), /did not accept the connection/);
	assert.match(streamFailureMessage("av_interleaved_write_frame(): Broken pipe"), /closed the connection/);
});

test("several stream addresses are kept with the playlist, empty rows dropped", () => {
	const row = patchLocalLivestream(
		fresh(),
		{ streamOut: { url: "rtmp://a/live", key: "k1", more: [{ url: " rtmps://b/rtmp ", key: " k2 " }, { url: "", key: "x" }, null] } },
		lookup,
	);
	assert.deepEqual(row.streamOut, { url: "rtmp://a/live", key: "k1", more: [{ url: "rtmps://b/rtmp", key: "k2" }] });
	assert.deepEqual(normalizeLocalLivestreamRow(JSON.parse(JSON.stringify(row)))?.streamOut, row.streamOut);
	const many = patchLocalLivestream(
		fresh(),
		{ streamOut: { url: "rtmp://a/live", key: "", more: Array.from({ length: 9 }, (_, i) => ({ url: `rtmp://h${i}/live`, key: "" })) } },
		lookup,
	);
	assert.equal(many.streamOut?.more?.length, 4);
});

test("several stream targets: each checked, none twice, nothing FFmpeg's output list reads as its own", () => {
	const two = parseStreamTargets(
		[
			{ url: "rtmp://a.example/live2", key: "k1" },
			{ url: "rtmps://b.example:443/rtmp/", key: "k2" },
		],
		{ rtmps: true },
	);
	assert.deepEqual(two, {
		ok: true,
		targets: [
			{ output: "rtmp://a.example/live2/k1", display: "rtmp://a.example" },
			{ output: "rtmps://b.example:443/rtmp/k2", display: "rtmps://b.example:443" },
		],
	});
	const refused = parseStreamTargets([{ url: "rtmp://a/live", key: "k" }, { url: "rtmps://b/rtmp", key: "k" }], { rtmps: false });
	assert.ok(!refused.ok && refused.error.startsWith("Destination 2: "));
	const twice = parseStreamTargets([{ url: "rtmp://a/live", key: "k" }, { url: "rtmp://a/live/", key: "k" }], { rtmps: true });
	assert.ok(!twice.ok && /twice/.test(twice.error));
	// One address may hold such a character (it is a single argument); in a list it would split the list.
	assert.equal(parseStreamTargets([{ url: "rtmp://a/live", key: "k|x" }], { rtmps: true }).ok, true);
	assert.equal(parseStreamTargets([{ url: "rtmp://a/live", key: "k|x" }, { url: "rtmp://b/live", key: "k" }], { rtmps: true }).ok, false);
	assert.equal(parseStreamTargets([{ url: "rtmp://a/live", key: "k" }, { url: "rtmp://b/live", key: "[f=null]" }], { rtmps: true }).ok, false);
	assert.equal(parseStreamTargets([], { rtmps: true }).ok, false);
	assert.equal(parseStreamTargets("rtmp://a/live", { rtmps: true }).ok, false);
	assert.equal(parseStreamTargets(Array.from({ length: 6 }, (_, i) => ({ url: `rtmp://h${i}/live`, key: "k" })), { rtmps: true }).ok, false);
});

test("stream arguments for several addresses: one encode, copied to each, one failing leaves the rest", () => {
	const size = { width: 1280, height: 720 };
	const one = liveStreamArgs({ output: ["rtmp://h/app/key"], size, encoder: "h264_videotoolbox" });
	assert.deepEqual(one, liveStreamArgs({ output: "rtmp://h/app/key", size, encoder: "h264_videotoolbox" }));
	const args = liveStreamArgs({ output: ["rtmp://a/app/k1", "rtmps://b/app/k2"], size, encoder: "h264_videotoolbox" });
	assert.equal(args.at(-1), "[f=flv:onfail=ignore]rtmp://a/app/k1|[f=flv:onfail=ignore]rtmps://b/app/k2");
	assert.equal(args.at(-2), "tee");
	assert.equal(args[args.indexOf("-flags") + 1], "+global_header");
	assert.equal(args.filter((a) => a === "-c:v").length, 1);
	const targets = [
		{ output: "rtmp://a/app/k1", display: "rtmp://a" },
		{ output: "rtmp://a/app/k1-longer", display: "rtmp://a" },
	];
	const tail =
		"[tee @ 0x1] Slave '[f=flv:onfail=ignore]rtmp://a/app/k1-longer': error opening: Connection refused\n" +
		"[tee @ 0x1] Slave muxer #1 failed: Connection refused, continuing with 1/2 slaves.\n";
	assert.equal(redactStreamOutput(tail, targets).includes("k1"), false);
	assert.deepEqual([...failedStreamTargets(tail)], [[1, "Connection refused"]]);
	assert.deepEqual([...failedStreamTargets("[tee @ 0x1] Slave muxer #0 failed, aborting.\n")], [[0, ""]]);
	assert.equal(failedStreamTargets("frame=  100 fps= 30").size, 0);
});

test("how many playlists a computer is let send at once goes by its cores", () => {
	assert.equal(maxConcurrentStreams(4), 2);
	assert.equal(maxConcurrentStreams(8), 3);
	assert.equal(maxConcurrentStreams(10), 3);
	assert.equal(maxConcurrentStreams(16), 4);
	assert.equal(maxConcurrentStreams(Number.NaN), 2);
});
