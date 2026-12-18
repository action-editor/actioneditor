/**
 * Captioning starts with a question — which audio? — and the answer is drawn
 * from the timeline, so the wrong answer is invisible until a transcription
 * comes back empty. These tests pin which clips count as audible, which tracks
 * therefore offer a Caption button, and that a source survives the round trip
 * through a `<Select>` value.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Clip, Track } from "../packages/actioneditor-core/src/types/timeline";
import type {
	MediaItem,
	Project,
} from "../packages/actioneditor-core/src/types/project";
import {
	captionSourceValue,
	captionsFailureMessage,
	clipHasAudio,
	listCaptionSources,
	parseCaptionSourceValue,
	trackHasAudio,
} from "../packages/actioneditor-editor/services/caption-generation";

function media(over: Partial<MediaItem> & { id: string }): MediaItem {
	return {
		name: over.id,
		type: "video",
		fileHandle: null,
		blob: null,
		metadata: {
			duration: 10,
			width: 1080,
			height: 1920,
			frameRate: 30,
			codec: "",
			sampleRate: 48000,
			channels: 2,
			fileSize: 0,
		},
		thumbnailUrl: null,
		waveformData: null,
		...over,
	} as MediaItem;
}

function clip(id: string, mediaId: string, trackId: string): Clip {
	return {
		id,
		mediaId,
		trackId,
		startTime: 0,
		duration: 10,
		inPoint: 0,
		outPoint: 10,
		effects: [],
		audioEffects: [],
		transform: {},
		keyframes: [],
	} as unknown as Clip;
}

function track(over: Partial<Track> & { id: string; type: Track["type"] }): Track {
	return {
		name: over.id,
		clips: [],
		locked: false,
		muted: false,
		hidden: false,
		...over,
	} as Track;
}

function project(tracks: Track[], items: MediaItem[]): Project {
	return {
		id: "p1",
		name: "P",
		createdAt: 0,
		modifiedAt: 0,
		settings: { width: 1080, height: 1920, frameRate: 30 },
		mediaLibrary: { items },
		timeline: { duration: 10, tracks, subtitles: [], markers: [] },
	} as unknown as Project;
}

test("audio and video clips are transcribable, stills and placeholders are not", () => {
	const items = [
		media({ id: "voice", type: "audio" }),
		media({ id: "footage" }),
		media({ id: "still", type: "image" }),
		media({ id: "pending", isPlaceholder: true }),
	];
	assert.equal(clipHasAudio(clip("c1", "voice", "t"), items), true);
	assert.equal(clipHasAudio(clip("c2", "footage", "t"), items), true);
	assert.equal(clipHasAudio(clip("c3", "still", "t"), items), false);
	assert.equal(clipHasAudio(clip("c4", "pending", "t"), items), false);
	assert.equal(clipHasAudio(clip("c5", "missing", "t"), items), false);
});

test("a video with no audio channels is skipped, an unmeasured one is offered", () => {
	const silent = media({ id: "silent" });
	const items = [
		{ ...silent, metadata: { ...silent.metadata, channels: 0 } } as MediaItem,
		// Media restored from JSON has no measured channel count. Hiding the button
		// on footage that does have a voice reads as a missing feature, so an
		// unknown count is treated as "worth trying".
		{
			...silent,
			id: "unmeasured",
			metadata: { ...silent.metadata, channels: undefined },
		} as unknown as MediaItem,
	];
	assert.equal(clipHasAudio(clip("c1", "silent", "t"), items), false);
	assert.equal(clipHasAudio(clip("c2", "unmeasured", "t"), items), true);
});

test("only tracks that can carry a voice offer captioning", () => {
	const items = [media({ id: "footage" }), media({ id: "still", type: "image" })];
	const audible = (type: Track["type"], mediaId: string) =>
		trackHasAudio(
			track({ id: `${type}-1`, type, clips: [clip("c", mediaId, `${type}-1`)] }),
			items,
		);

	assert.equal(audible("video", "footage"), true);
	assert.equal(audible("audio", "footage"), true);
	assert.equal(audible("presenter", "footage"), true);
	assert.equal(audible("image", "footage"), false);
	assert.equal(audible("captions", "footage"), false);
	assert.equal(audible("text", "footage"), false);
	// Right kind of track, nothing on it worth transcribing.
	assert.equal(audible("video", "still"), false);
	assert.equal(
		trackHasAudio(track({ id: "empty", type: "video" }), items),
		false,
	);
});

test("the source list is the whole timeline plus each audible track", () => {
	const items = [media({ id: "footage" }), media({ id: "logo", type: "image" })];
	const sources = listCaptionSources(
		project(
			[
				track({
					id: "v1",
					type: "video",
					name: "Main",
					clips: [clip("c1", "footage", "v1")],
				}),
				track({
					id: "a1",
					type: "audio",
					name: "Voiceover",
					clips: [clip("c2", "footage", "a1")],
				}),
				track({
					id: "i1",
					type: "image",
					name: "Overlay",
					clips: [clip("c3", "logo", "i1")],
				}),
				track({ id: "cc1", type: "captions", name: "Captions 1" }),
			],
			items,
		),
	);

	assert.deepEqual(
		sources.map((s) => s.value),
		["timeline", "track:v1", "track:a1"],
	);
	assert.equal(sources[0].label, "Entire video (2 tracks)");
	assert.deepEqual(
		sources.slice(1).map((s) => s.label),
		["Main", "Voiceover"],
	);
});

test("a timeline with nothing audible offers no source at all", () => {
	const sources = listCaptionSources(
		project(
			[track({ id: "cc1", type: "captions" })],
			[media({ id: "logo", type: "image" })],
		),
	);
	assert.deepEqual(sources, []);
});

test("a source survives the round trip through a Select value", () => {
	const roundTrip = (value: string) =>
		captionSourceValue(parseCaptionSourceValue(value));
	assert.equal(roundTrip("timeline"), "timeline");
	assert.equal(roundTrip("track:v1"), "track:v1");
	assert.equal(roundTrip("clip:c1"), "clip:c1");
	// Anything unrecognised has to mean the whole timeline, or a stale value
	// would leave the panel pointing at a track that no longer exists.
	assert.equal(roundTrip("nonsense"), "timeline");
});

test("a run with no captions says which of three things happened", () => {
	// The speech model not loading is its own error (CaptionSpeechModelError,
	// lib/speech/model-errors.ts); these are the runs where it loaded.
	assert.equal(
		captionsFailureMessage({ clips: 1, skipped: 1, undecodable: 1 }),
		"That clip's audio could not be decoded. Try another file, or convert it and import it again.",
	);
	assert.equal(
		captionsFailureMessage({ clips: 3, skipped: 3, undecodable: 3 }),
		"None of those clips had audio that could be decoded. Try other files, or convert them and import them again.",
	);
	assert.equal(
		captionsFailureMessage({ clips: 2, skipped: 2, undecodable: 1, firstHearingError: new Error("Session run failed.") }),
		"The speech model could not transcribe that audio: Session run failed. Try again, or reload the page.",
		"one clip would not decode and the model failed on the other: not a decode failure",
	);
	assert.equal(
		captionsFailureMessage({ clips: 2, skipped: 0, undecodable: 0 }),
		"No speech was found in that audio, so there is nothing to caption.",
		"heard, and silent",
	);
	assert.equal(
		captionsFailureMessage({ clips: 2, skipped: 1, undecodable: 1 }),
		"No speech was found in that audio, so there is nothing to caption.",
		"one clip heard and silent is silence, whatever the other did",
	);
});
