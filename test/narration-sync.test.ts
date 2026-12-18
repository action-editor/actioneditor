import assert from "node:assert/strict";

/**
 * Regression tests for save-time narration generation:
 *   - lib/caption/srt.ts        (narration merge metadata, hashNarration, voice map)
 *   - lib/narration/pairing.ts  (caption<->narration pairing + word rebasing)
 *   - lib/template/converter.ts (audio + __CFS_NARRATION_* re-hydrates to TTS)
 */

import {
	hashNarration,
	mapShotstackVoice,
	narrationMetaKey,
	readNarrationMeta,
	writeNarrationMeta,
} from "@/lib/caption/srt";
import { collectCaptionClips, syncCaptionsToNarration, textSimilarity } from "@/lib/narration/pairing";
import { openReelToShotstack, shotstackToOpenReel } from "@/lib/template/converter";

// ── 1. Narration merge metadata round-trip ───────────────────────────────────
{
	assert.equal(narrationMetaKey(1, 0), "__CFS_NARRATION_1_0");

	const edit: { merge?: Array<{ find: string; replace: unknown }> } = {};
	const words = [
		{ text: "Hello", start: 0, end: 0.5 },
		{ text: "world", start: 0.5, end: 1 },
	];
	writeNarrationMeta(edit, 1, 0, {
		text: "Hello world",
		voice: "Amy",
		localVoice: "af_heart",
		speed: 1,
		hash: "abc",
		audioUrl: "https://x/n.wav",
		words,
	});

	const entry = edit.merge!.find((m) => m.find === "__CFS_NARRATION_1_0");
	assert.equal(typeof entry?.replace, "string", "stored as JSON string");

	const meta = readNarrationMeta(edit, 1, 0);
	assert.equal(meta?.text, "Hello world");
	assert.equal(meta?.voice, "Amy");
	assert.equal(meta?.localVoice, "af_heart");
	assert.equal(meta?.audioUrl, "https://x/n.wav");
	assert.deepEqual(meta?.words, words, "words survive round-trip");

	// Upsert replaces, never duplicates.
	writeNarrationMeta(edit, 1, 0, { text: "Hello world", hash: "def" });
	assert.equal(edit.merge!.filter((m) => m.find === "__CFS_NARRATION_1_0").length, 1);
	assert.equal(readNarrationMeta(edit, 1, 0)?.hash, "def");

	assert.equal(readNarrationMeta(edit, 9, 9), null, "missing key → null");
}

// ── 2. hashNarration stability + sensitivity ─────────────────────────────────
{
	assert.equal(hashNarration("hi", "af_heart", 1), hashNarration("hi", "af_heart", 1), "stable");
	assert.notEqual(hashNarration("hi", "af_heart", 1), hashNarration("bye", "af_heart", 1), "text matters");
	assert.notEqual(hashNarration("hi", "af_heart", 1), hashNarration("hi", "am_adam", 1), "voice matters");
	assert.notEqual(hashNarration("hi", "af_heart", 1), hashNarration("hi", "af_heart", 1.5), "speed matters");
}

// ── 3. mapShotstackVoice (Kokoro fallback) ───────────────────────────────────
{
	assert.equal(mapShotstackVoice("af_heart"), "af_heart", "Kokoro id passes through");
	assert.equal(mapShotstackVoice("bm_george"), "bm_george");
	assert.equal(mapShotstackVoice("Amy"), undefined, "cloud voice → undefined");
	assert.equal(mapShotstackVoice(""), undefined);
	assert.equal(mapShotstackVoice(undefined), undefined);
}

// ── 4. textSimilarity ────────────────────────────────────────────────────────
{
	assert.equal(textSimilarity("", "x"), 0);
	assert.ok(textSimilarity("hello there world", "hello there") >= 0.25);
	assert.ok(textSimilarity("totally different", "hello there world") < 0.25);
}

// ── 5. Pairing: single caption gets all words, rebased to caption start ──────
{
	const edit: Record<string, unknown> = {
		timeline: {
			tracks: [
				{ clips: [{ start: 4, length: 5, asset: { type: "rich-caption", text: "hello there world" } }] },
			],
		},
	};
	const caps = collectCaptionClips(edit);
	assert.equal(caps.length, 1);
	assert.equal(caps[0].start, 4);

	// Narration spans [5,8]; words are narration-relative.
	const words = [
		{ text: "hello", start: 0, end: 1 },
		{ text: "there", start: 1, end: 2 },
		{ text: "world", start: 2, end: 3 },
	];
	syncCaptionsToNarration(edit, 5, 3, "hello there world", words, caps);

	const meta = readNarrationMetaFromCaption(edit, 0, 0);
	// caption start = 4, narration start = 5 → +1s shift into caption-relative time.
	assert.deepEqual(
		meta,
		[
			{ text: "hello", start: 1, end: 2 },
			{ text: "there", start: 2, end: 3 },
			{ text: "world", start: 3, end: 4 },
		],
		"words rebased to caption-relative time",
	);
}

// ── 6. Pairing: multiple captions split words by time window ─────────────────
{
	const edit: Record<string, unknown> = {
		timeline: {
			tracks: [
				{
					clips: [
						{ start: 2, length: 2, asset: { type: "rich-caption", text: "hello there" } },
						{ start: 4, length: 2, asset: { type: "rich-caption", text: "world again" } },
					],
				},
			],
		},
	};
	const caps = collectCaptionClips(edit);
	const words = [
		{ text: "hello", start: 0, end: 1 },
		{ text: "there", start: 1, end: 2 },
		{ text: "world", start: 2, end: 3 },
		{ text: "again", start: 3, end: 4 },
	];
	syncCaptionsToNarration(edit, 2, 4, "hello there world again", words, caps);

	assert.deepEqual(readNarrationMetaFromCaption(edit, 0, 0), [
		{ text: "hello", start: 0, end: 1 },
		{ text: "there", start: 1, end: 2 },
	]);
	assert.deepEqual(readNarrationMetaFromCaption(edit, 0, 1), [
		{ text: "world", start: 0, end: 1 },
		{ text: "again", start: 1, end: 2 },
	]);
}

// ── 7. Converter: audio + __CFS_NARRATION_* re-hydrates to text-to-speech ────
{
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 5,
							asset: { type: "audio", src: "https://x/narration.wav" },
						},
					],
				},
			],
		},
		merge: [
			{
				find: "__CFS_NARRATION_0_0",
				replace: JSON.stringify({
					text: "Hello world",
					voice: "Amy",
					localVoice: "af_heart",
					hash: "h",
					audioUrl: "https://x/narration.wav",
					words: [{ text: "Hello", start: 0, end: 1 }],
				}),
			},
		],
		output: { size: { width: 1920, height: 1080 }, fps: 25 },
	};

	const project = shotstackToOpenReel(edit as never);
	const exported = openReelToShotstack(project) as {
		timeline: { tracks: Array<{ clips: Array<{ asset: Record<string, unknown> }> }> };
	};

	let ttsAsset: Record<string, unknown> | undefined;
	for (const tr of exported.timeline.tracks) {
		for (const clip of tr.clips) {
			if (clip.asset?.type === "text-to-speech") ttsAsset = clip.asset;
		}
	}
	assert.ok(ttsAsset, "audio clip re-hydrated to an editable text-to-speech asset");
	assert.equal(ttsAsset!.text, "Hello world", "narration text restored");
}

console.log("narration-sync.test.ts ok");

/** Helper: read the rebased caption words written by syncCaptionsToNarration. */
function readNarrationMetaFromCaption(
	edit: Record<string, unknown>,
	ti: number,
	ci: number,
): Array<{ text: string; start: number; end: number }> | undefined {
	const merge = (edit.merge as Array<{ find: string; replace: unknown }>) || [];
	const entry = merge.find((m) => m.find === `__CFS_CAPTION_${ti}_${ci}`);
	if (!entry || typeof entry.replace !== "string") return undefined;
	const parsed = JSON.parse(entry.replace) as { words?: Array<{ text: string; start: number; end: number }> };
	return parsed.words;
}
