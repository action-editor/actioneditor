/**
 * Where a livestream is sent, as presets (lib/livestream/destinations.ts):
 * the list, the `{ url, key }` a preset resolves to, rows saved before presets
 * existed, and that no message ever holds the stream key.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseStreamTargets } from "../lib/desktop/node/live-stream";
import {
	addressAfterPick,
	ALL_STREAM_DESTINATIONS,
	checkDestination,
	CUSTOM_STREAM_DESTINATION_ID,
	destinationNeedsTls,
	fixedIngestUrl,
	parseSavedDestination,
	registerStreamDestination,
	resolveDestination,
	savedDestination,
	type StreamDestinationProvider,
	streamDestination,
	streamKeyAdvice,
	streamLimitsText,
} from "../lib/livestream/destinations";
import { groupLookupFromPipelines, newLocalLivestreamRow, normalizeLocalLivestreamRow, patchLocalLivestream } from "../lib/livestream/local-playlist";

const lookup = groupLookupFromPipelines([]);
const SECRET = "live_123456_SeCrEtKeYdoNotShow";

test("the built-in presets, and the addresses they send to", () => {
	assert.deepEqual(
		ALL_STREAM_DESTINATIONS.slice(0, 5).map((p) => p.id),
		["youtube", "twitch", "facebook", "kick", "custom"],
	);
	assert.equal(fixedIngestUrl(streamDestination("youtube")), "rtmp://a.rtmp.youtube.com/live2");
	assert.equal(fixedIngestUrl(streamDestination("twitch")), "rtmp://live.twitch.tv/app");
	assert.equal(fixedIngestUrl(streamDestination("facebook")), "rtmps://live-api-s.facebook.com:443/rtmp/");
	// Kick gives each channel its own address, and custom is any server: both are pasted.
	assert.equal(fixedIngestUrl(streamDestination("kick")), null);
	assert.equal(fixedIngestUrl(streamDestination("custom")), null);
	for (const p of ALL_STREAM_DESTINATIONS) {
		const fixed = fixedIngestUrl(p);
		if (fixed) assert.ok(fixed.startsWith(`${p.ingest.protocol}://`), p.id);
		assert.equal(p.ingest.requiresTls, p.ingest.protocol === "rtmps", p.id);
		if (p.keyHelp.whereToFindUrl) assert.match(p.keyHelp.whereToFindUrl, /^https:\/\//, p.id);
		assert.ok(p.label && p.keyHelp.label, p.id);
	}
	// No id, an old row, a preset that is gone: custom.
	for (const id of [undefined, null, "", "nope", 3]) assert.equal(streamDestination(id).id, CUSTOM_STREAM_DESTINATION_ID);
});

test("a preset resolves to the { url, key } the app has always been given", () => {
	assert.deepEqual(resolveDestination(streamDestination("youtube"), { key: " abcd-efgh ", customUrl: "rtmp://ignored/x" }), {
		url: "rtmp://a.rtmp.youtube.com/live2",
		key: "abcd-efgh",
	});
	assert.deepEqual(resolveDestination(streamDestination("custom"), { key: "k", customUrl: " rtmp://my.server/live " }), {
		url: "rtmp://my.server/live",
		key: "k",
	});
	assert.deepEqual(resolveDestination(streamDestination("kick"), { key: "sk_1" }), { url: "", key: "sk_1" });
	assert.deepEqual(resolveDestination(streamDestination("kick"), { key: "sk_1", customUrl: "rtmps://x.example/app" }), {
		url: "rtmps://x.example/app",
		key: "sk_1",
	});

	// What the app does with them (lib/desktop/node/live-stream.ts) is unchanged, and it never shows the key.
	const rows = [
		resolveDestination(streamDestination("youtube"), { key: "yt-key" }),
		resolveDestination(streamDestination("twitch"), { key: SECRET }),
		resolveDestination(streamDestination("facebook"), { key: "FB-1-abc" }),
	];
	const sent = parseStreamTargets(rows, { rtmps: true });
	assert.ok(sent.ok);
	assert.deepEqual(
		sent.targets.map((t) => t.output),
		["rtmp://a.rtmp.youtube.com/live2/yt-key", `rtmp://live.twitch.tv/app/${SECRET}`, "rtmps://live-api-s.facebook.com:443/rtmp/FB-1-abc"],
	);
	assert.equal(sent.targets.some((t) => t.display.includes("key") || t.display.includes(SECRET)), false);
	// An extra `provider` on a row changes nothing the app reads.
	assert.deepEqual(parseStreamTargets(rows.map((r) => ({ ...r, provider: "twitch" })), { rtmps: true }), sent);
	// Facebook is rtmps only: without TLS the app refuses it, in words that hold no key.
	const refused = parseStreamTargets([rows[2]], { rtmps: false });
	assert.equal(refused.ok, false);
	assert.equal(!refused.ok && refused.error.includes("FB-1-abc"), false);
});

test("picking another preset: its address replaces the last one's, and a typed address is kept", () => {
	const [yt, twitch, kick, custom] = ["youtube", "twitch", "kick", "custom"].map(streamDestination);
	assert.equal(addressAfterPick(custom, yt, "rtmp://typed/app"), "rtmp://a.rtmp.youtube.com/live2");
	assert.equal(addressAfterPick(yt, twitch, "rtmp://a.rtmp.youtube.com/live2"), "rtmp://live.twitch.tv/app");
	assert.equal(addressAfterPick(yt, kick, "rtmp://a.rtmp.youtube.com/live2"), "");
	assert.equal(addressAfterPick(yt, custom, " rtmp://a.rtmp.youtube.com/live2 "), "");
	assert.equal(addressAfterPick(kick, custom, "rtmps://mine.example/app"), "rtmps://mine.example/app");
	assert.equal(addressAfterPick(custom, kick, ""), "");
});

test("which destinations need TLS", () => {
	assert.equal(destinationNeedsTls(streamDestination("facebook"), "rtmps://live-api-s.facebook.com:443/rtmp/"), true);
	assert.equal(destinationNeedsTls(streamDestination("youtube"), "rtmp://a.rtmp.youtube.com/live2"), false);
	// Nothing pasted yet: what the preset usually gives. Once pasted, the address decides.
	assert.equal(destinationNeedsTls(streamDestination("kick"), ""), true);
	assert.equal(destinationNeedsTls(streamDestination("kick"), "rtmp://x.example/app"), false);
	assert.equal(destinationNeedsTls(streamDestination("custom"), ""), false);
	assert.equal(destinationNeedsTls(streamDestination("custom"), " RTMPS://x.example/app"), true);
});

test("a row saved before presets reads as it was, and is custom", () => {
	const old = { url: "rtmp://a.rtmp.youtube.com/live2", key: "abcd" };
	assert.deepEqual(parseSavedDestination(old), old);
	assert.equal("provider" in (parseSavedDestination(old) ?? {}), false);
	assert.equal(streamDestination(parseSavedDestination(old)?.provider).id, "custom");
	// Not an id, or "custom" itself: the field is left out.
	for (const provider of [null, 3, "", "  ", "Not An Id", "custom", "x".repeat(41), {}]) {
		assert.deepEqual(parseSavedDestination({ ...old, provider }), old);
	}
	assert.deepEqual(parseSavedDestination({ ...old, provider: "twitch" }), { ...old, provider: "twitch" });
	// A preset that is not here now is kept, and still plays by its saved address.
	assert.deepEqual(parseSavedDestination({ ...old, provider: "some-plugin" }), { ...old, provider: "some-plugin" });
	assert.equal(streamDestination("some-plugin").id, "custom");
	for (const none of [null, "x", {}, { url: "" }, { url: 3, key: "k" }, { key: "k" }]) assert.equal(parseSavedDestination(none), null);
	// A stored row is read as saved; what was just typed is trimmed.
	assert.deepEqual(parseSavedDestination({ url: " rtmp://x/a ", key: " k " }, false), { url: " rtmp://x/a ", key: " k " });
	assert.deepEqual(parseSavedDestination({ url: " rtmp://x/a ", key: " k " }), { url: "rtmp://x/a", key: "k" });
	assert.deepEqual(parseSavedDestination({ url: "rtmp://x/a" }), { url: "rtmp://x/a", key: "" });

	assert.deepEqual(savedDestination(streamDestination("custom"), { key: "k", customUrl: "rtmp://x/a" }), { url: "rtmp://x/a", key: "k" });
	assert.deepEqual(savedDestination(streamDestination("twitch"), { key: "live_1" }), {
		url: "rtmp://live.twitch.tv/app",
		key: "live_1",
		provider: "twitch",
	});
});

test("a whole playlist row from before presets is unchanged, and a new one keeps its presets", () => {
	const stored = {
		id: "llive_abc123abc123",
		name: "Old",
		settings: {},
		playhead: {},
		createdAt: 1,
		updatedAt: 2,
		streamOut: {
			url: "rtmp://live.twitch.tv/app",
			key: "live_1_a",
			more: [{ url: "rtmp://a.rtmp.youtube.com/live2", key: "yt" }, { url: "", key: "dropped" }, "junk"],
		},
	};
	assert.deepEqual(normalizeLocalLivestreamRow(stored)?.streamOut, {
		url: "rtmp://live.twitch.tv/app",
		key: "live_1_a",
		more: [{ url: "rtmp://a.rtmp.youtube.com/live2", key: "yt" }],
	});
	assert.deepEqual(normalizeLocalLivestreamRow({ ...stored, streamOut: { url: "rtmp://x/a", key: "k" } })?.streamOut, {
		url: "rtmp://x/a",
		key: "k",
	});
	assert.equal(normalizeLocalLivestreamRow({ ...stored, streamOut: undefined })?.streamOut, null);
	assert.equal(normalizeLocalLivestreamRow({ ...stored, streamOut: { key: "k" } })?.streamOut, null);

	const row = newLocalLivestreamRow("llive_abc123abc123", "L", 1000);
	const withPresets = {
		url: "rtmp://live.twitch.tv/app",
		key: "live_1_a",
		provider: "twitch",
		more: [
			{ url: "rtmps://live-api-s.facebook.com:443/rtmp/", key: "FB-1", provider: "facebook" },
			{ url: "rtmp://my.server/live", key: "" },
		],
	};
	const saved = patchLocalLivestream(row, { streamOut: withPresets }, lookup, 2000);
	assert.deepEqual(saved.streamOut, withPresets);
	// Through storage and back.
	assert.deepEqual(normalizeLocalLivestreamRow(JSON.parse(JSON.stringify(saved)))?.streamOut, withPresets);
	// Five addresses at most: the first and four more.
	const many = patchLocalLivestream(
		row,
		{ streamOut: { url: "rtmp://x/0", key: "", more: [1, 2, 3, 4, 5, 6].map((n) => ({ url: `rtmp://x/${n}`, key: "" })) } },
		lookup,
	);
	assert.equal(many.streamOut?.more?.length, 4);
	assert.equal(patchLocalLivestream(saved, { streamOut: null }, lookup).streamOut, null);
	// A change that does not name streamOut leaves it.
	assert.deepEqual(patchLocalLivestream(saved, { name: "Renamed" }, lookup).streamOut, withPresets);
});

test("what is wrong with a destination is said in fixed words", () => {
	const yt = streamDestination("youtube");
	const custom = streamDestination("custom");
	assert.equal(checkDestination(yt, { key: "abcd-efgh" }), null);
	assert.match(checkDestination(yt, { key: "" }) ?? "", /Enter the YouTube Live stream key/);
	// A pasted address may already end in the key.
	assert.equal(checkDestination(custom, { key: "", customUrl: "rtmp://my.server/live/key" }), null);
	assert.match(checkDestination(custom, { key: "k" }) ?? "", /server address/);
	assert.match(checkDestination(custom, { key: "k", customUrl: "https://x.example/live" }) ?? "", /rtmp:\/\//);
	assert.match(checkDestination(streamDestination("kick"), { key: "sk_1" }) ?? "", /server address/);
	assert.match(checkDestination(yt, { key: "rtmp://a.rtmp.youtube.com/live2" }) ?? "", /not a stream key/);
	assert.match(checkDestination(yt, { key: "ab cd" }) ?? "", /space/);
	assert.match(checkDestination(yt, { key: 'ab"cd' }) ?? "", /characters/);
	assert.match(checkDestination(yt, { key: "abcdé" }) ?? "", /characters/);
});

test("a preset's advice about a key", () => {
	const twitch = streamDestination("twitch");
	assert.equal(streamKeyAdvice(twitch, SECRET), null);
	assert.equal(streamKeyAdvice(twitch, `  ${SECRET} `), null);
	assert.match(streamKeyAdvice(twitch, "abcd-efgh") ?? "", /starts with live_/);
	assert.equal(streamKeyAdvice(twitch, ""), null);
	assert.equal(streamKeyAdvice(streamDestination("youtube"), "anything"), null);
});

test("no message holds the stream key", () => {
	const echo: StreamDestinationProvider = {
		id: "echo",
		label: "Echo",
		ingest: { url: "rtmp://echo.example/app", protocol: "rtmp", requiresTls: false },
		keyHelp: { label: "Key", whereToFindUrl: "", placeholder: "" },
		validateKey: (key) => `Bad key: ${key}`,
	};
	const thrower: StreamDestinationProvider = {
		...echo,
		id: "thrower",
		validateKey: (key) => {
			throw new Error(key);
		},
	};
	const undo = [registerStreamDestination(echo), registerStreamDestination(thrower)];
	try {
		const keys = [
			SECRET,
			"sEcReT-key-0001",
			"sEcReT key 0002",
			'sEcReT"key"0003',
			"rtmp://host/app/sEcReT0004",
			"sEcReTé0005",
			"sEcReT\n0006",
			`${"s".repeat(2000)}EcReT0007`,
		];
		for (const provider of ALL_STREAM_DESTINATIONS) {
			for (const key of keys) {
				for (const customUrl of ["", "rtmp://my.server/live", "not a url", key]) {
					const said = [checkDestination(provider, { key, customUrl: customUrl === key ? "" : customUrl }), streamKeyAdvice(provider, key)];
					for (const text of said) {
						if (text === null) continue;
						assert.equal(text.includes(key), false, `${provider.id} repeated a key`);
						assert.equal(text.includes(key.trim()), false, `${provider.id} repeated a key`);
						assert.equal(/sEcReT|EcReT000/.test(text), false, `${provider.id} repeated part of a key`);
					}
				}
			}
		}
		// The preset that echoes is not let: its words are replaced.
		assert.equal(streamKeyAdvice(echo, "sEcReT-key-0001"), "That does not look like this platform's stream key.");
		assert.equal(streamKeyAdvice(thrower, "sEcReT-key-0001"), null);
	} finally {
		for (const u of undo) u();
	}
});

test("a preset can be added while the app runs, as data, and taken away", () => {
	const before = ALL_STREAM_DESTINATIONS.length;
	// As it would arrive from a file: no functions.
	const data = JSON.parse(
		JSON.stringify({
			id: "my-server",
			label: "My server",
			ingest: { url: "rtmps://ingest.example.com/live", protocol: "rtmps", requiresTls: true },
			keyHelp: { label: "Publish key", whereToFindUrl: "https://example.com/keys", placeholder: "pk_…" },
			limits: { maxBitrateKbps: 8000, maxResolution: "1920x1080", keyframeSeconds: 2 },
		}),
	) as StreamDestinationProvider;
	const remove = registerStreamDestination(data);
	assert.equal(ALL_STREAM_DESTINATIONS.length, before + 1);
	assert.equal(streamDestination("my-server").label, "My server");
	assert.deepEqual(resolveDestination(streamDestination("my-server"), { key: "pk_1" }), { url: "rtmps://ingest.example.com/live", key: "pk_1" });
	assert.equal(streamLimitsText(data), "up to 1920×1080, 8000 kbit/s at most, a keyframe every 2 s");
	assert.equal(streamLimitsText(streamDestination("custom")), "");
	// The same id again replaces it, in place.
	const removeSecond = registerStreamDestination({ ...data, label: "Mine" });
	assert.equal(ALL_STREAM_DESTINATIONS.length, before + 1);
	assert.equal(streamDestination("my-server").label, "Mine");
	remove();
	assert.equal(streamDestination("my-server").label, "Mine");
	removeSecond();
	assert.equal(ALL_STREAM_DESTINATIONS.length, before);
	assert.equal(streamDestination("my-server").id, "custom");

	// An address left empty is one the person pastes.
	const pasted = registerStreamDestination({ ...data, id: "pasted", ingest: { url: "", protocol: "rtmp", requiresTls: false } });
	assert.equal(fixedIngestUrl(streamDestination("pasted")), null);
	assert.deepEqual(resolveDestination(streamDestination("pasted"), { key: "k", customUrl: "rtmp://p.example/a" }), { url: "rtmp://p.example/a", key: "k" });
	pasted();

	const bad: Array<Partial<StreamDestinationProvider>> = [
		{ id: "youtube" },
		{ id: "custom" },
		{ id: "Has Spaces" },
		{ label: " " },
		{ ingest: { url: "https://example.com/live", protocol: "rtmp", requiresTls: false } },
		{ ingest: { url: "rtmp://example.com/live", protocol: "rtmps", requiresTls: true } },
		{ ingest: { url: "rtmps://example.com/live", protocol: "rtmps", requiresTls: false } },
		{ ingest: { url: "rtmp://example.com/live", protocol: "srt" as "rtmp", requiresTls: false } },
		{ keyHelp: { label: "Key", whereToFindUrl: "javascript:alert(1)", placeholder: "" } },
		{ keyHelp: { label: "Key", whereToFindUrl: "http://example.com", placeholder: "" } },
	];
	for (const change of bad) assert.throws(() => registerStreamDestination({ ...data, ...change }), JSON.stringify(change));
	assert.equal(ALL_STREAM_DESTINATIONS.length, before);
});
