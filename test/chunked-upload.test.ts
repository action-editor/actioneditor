/**
 * A file past the provider's single-file cap has to be split, and the decision has
 * to live in exactly one place. It did not: each upload surface either
 * reimplemented it or — far more often — skipped it, so a large recording, a large
 * presenter asset and a large campaign file each failed differently.
 *
 * These tests pin the parts of that which are cheap to get wrong again: the
 * classification that decides *whether* to split, the container that decides
 * whether the split output is playable at all, and the guard that a new upload
 * path cannot quietly go around lib/upload/chunked.ts.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	isAudioFile,
	isVideoFile,
	partContainer,
	partFilename,
	shouldSplit,
	SPLIT_THRESHOLD_BYTES,
} from "../lib/bulk-generate/source-parts";
import { sampleFile } from "../lib/source/bundle/fingerprint";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const big = (name: string, type = "") => ({
	name,
	type,
	size: SPLIT_THRESHOLD_BYTES + 1,
});

test("a MediaRecorder audio take is audio, whatever its extension says", () => {
	// The bug this exists for: `.webm` is a video extension, so an audio-only take
	// was classified as video and its parts were cut into MP4, which Opus cannot be
	// stream-copied into.
	const take = big("take.webm", "audio/webm");
	assert.equal(isAudioFile(take), true, "audio/webm is audio");
	assert.equal(isVideoFile(take), false, "and must not also read as video");
	assert.equal(partContainer(take).ext, ".webm", "so it keeps its own container");

	// A screen recording of the same extension still has to read as video.
	const screen = big("screen.webm", "video/webm");
	assert.equal(isVideoFile(screen), true);
	assert.equal(partContainer(screen).ext, ".mp4");
});

test("a provider download with no content type falls back to its extension", () => {
	assert.equal(isVideoFile({ name: "clip.mov", size: 1 }), true);
	assert.equal(isAudioFile({ name: "voice.flac", size: 1 }), true);
	assert.equal(isAudioFile({ name: "notes.pdf", size: 1 }), false);
	assert.equal(isVideoFile({ name: "notes.pdf", size: 1 }), false);
});

test("large audio is split, and anything untrimmable is left whole", () => {
	// 48 kHz stereo 24-bit WAV runs ~8.6 MB per minute, so an hour of it clears the
	// cap. This is the realistic case, not an edge case.
	assert.equal(shouldSplit(big("interview.wav", "audio/wav")), true);
	assert.equal(shouldSplit(big("keynote.mp4", "video/mp4")), true);
	// Splitting these would produce parts nothing can put back together.
	assert.equal(shouldSplit(big("scan.pdf", "application/pdf")), false);
	assert.equal(shouldSplit(big("poster.png", "image/png")), false);
	// And a small file is never split however splittable it is.
	assert.equal(
		shouldSplit({ name: "short.mp4", type: "video/mp4", size: 1024 }),
		false,
	);
});

test("each audio format keeps a container its codec can be copied into", () => {
	// `-c copy` into the wrong container fails, or succeeds and emits something
	// unplayable. PCM, FLAC and Opus all have no place in MP4, which is what the
	// old hardcoded `part_N.mp4` output name asked for.
	const cases: Array<[string, string, string]> = [
		["a.wav", ".wav", "audio/wav"],
		["a.mp3", ".mp3", "audio/mpeg"],
		["a.flac", ".flac", "audio/flac"],
		["a.opus", ".ogg", "audio/ogg"],
		["a.ogg", ".ogg", "audio/ogg"],
		["a.m4a", ".m4a", "audio/mp4"],
		["a.aac", ".m4a", "audio/mp4"],
	];
	for (const [name, ext, contentType] of cases) {
		const container = partContainer({ name, size: 1, type: "" });
		assert.equal(container.ext, ext, `${name} container`);
		assert.equal(container.contentType, contentType, `${name} type`);
	}
	// A type-less, extension-less audio blob still needs somewhere to go.
	assert.equal(
		partContainer({ name: "recording", size: 1, type: "audio/mpeg" }).ext,
		".m4a",
	);
});

test("part 1 stands in for the source and the rest fold back onto it", () => {
	const file = { name: "long take.mov", size: 1, type: "video/quicktime" };
	assert.equal(
		partFilename(file, 0, 3),
		"long take.mov",
		"part 1 keeps the name the user selects",
	);
	// The suffix carries the SOURCE's extension: foldChunkParts maps a part back to
	// its logical source by swapping the suffix for the captured extension, so a
	// `.mov` source whose parts were named `.mp4` would fold onto a name that no
	// listing contains.
	assert.equal(partFilename(file, 1, 3), "long take.part2of3.mov");
});

test("the split decision lives in one module", () => {
	const chunked = read("lib/upload/chunked.ts");
	assert.match(
		chunked,
		/shouldSplit\(/,
		"the shared uploader is what consults the threshold",
	);
	assert.match(
		chunked,
		/partContainer\(/,
		"and what picks the container the parts are written into",
	);

	// Every upload surface asks the shared uploader rather than comparing sizes
	// itself. A second threshold comparison is how one path ends up splitting at a
	// different size than the manifest readers expect.
	const callers = [
		"packages/actioneditor-editor/services/pipeline-source-upload.ts",
		"lib/storage/app-upload.ts",
		"app/(shared)/upload/upload-client.tsx",
	];
	for (const caller of callers) {
		const source = read(caller);
		assert.match(
			source,
			/uploadFileChunked|shouldSplit/,
			`${caller} goes through the shared uploader`,
		);
		assert.ok(
			!/SPLIT_THRESHOLD_BYTES/.test(source),
			`${caller} must not compare against the threshold itself`,
		);
	}
});

test("the splitter is told which container to write, not left guessing", () => {
	const ffmpeg = read("public/shared/ffmpeg-local.js");
	assert.ok(
		!/'part_' \+ k \+ '\.mp4'/.test(ffmpeg),
		"the output name must not be hardcoded to MP4",
	);
	assert.match(ffmpeg, /outExt/, "it comes from the caller");
	// `-movflags` is a private option of the MP4 family's muxer: passing it to a WAV
	// or FLAC muxer is an error, not something ffmpeg ignores.
	assert.match(
		ffmpeg,
		/if \(faststart\) args\.push\('-movflags'/,
		"faststart is only added for containers that have it",
	);

	const split = read("lib/media/split.ts");
	assert.match(
		split,
		/outputExt: opts\.outputExt \?\? container\.ext/,
		"media-split defaults the container from partContainer",
	);

	// ...and the same three assertions against what REGENERATES that file. The
	// checks above only see the committed copy, and `npm run build` runs
	// sync-extension-assets.mjs first, which re-injects splitByStreamCopy from a
	// string literal in the script — upstream has no such function, so the
	// injection always fires. That literal kept an older, MP4-hardcoded body, so
	// every build silently reverted the container fix, and the assertions above
	// still passed because the committed file was fine. Whatever the script emits
	// has to honour the contract in lib/media/split.ts too.
	const sync = read("scripts/sync-extension-assets.mjs");
	assert.ok(
		!/'part_' \+ k \+ '\\?\.mp4'/.test(sync),
		"the injected splitter must not hardcode the MP4 output name either",
	);
	assert.match(
		sync,
		/var outExt = typeof opts\.outputExt/,
		"the injected splitter reads outputExt from the caller",
	);
	assert.match(
		sync,
		/if \(faststart\) args\.push\('-movflags'/,
		"the injected splitter gates faststart on the container",
	);
	// A tracked file with a wall-clock line makes every build dirty the tree, which
	// is what trained everyone to ignore the modified ffmpeg-local.js.
	assert.ok(
		!/\.extension-assets-version[\s\S]{0,200}new Date\(\)/.test(sync),
		"the version marker must not embed a timestamp",
	);
});

test("readers resolve a window to a part instead of fetching the whole source", () => {
	// A split source's stored URL is part 1's. Fetching it for a clip cut an hour in
	// either exhausts the tab's memory or renders the opening minutes in place of the
	// clip that was actually asked for.
	const hydrate = read("lib/media/hydrate-project-blobs.ts");
	assert.match(hydrate, /resolveWindowToPart\(/);
	assert.match(
		hydrate,
		/inPoint: resolved\.localStartSec/,
		"and rebases the clip's offsets onto the part it now points at",
	);
	assert.match(
		hydrate,
		/!isChunkedSource\(item\)/,
		"the logical row itself is never fetched",
	);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /resolveSourceManifest\(/, "editor_add_media resolves too");
	assert.match(
		ops,
		/setMediaOriginalUrl\(store, mediaId, mediaUrl\)/,
		"and remembers the part's URL, which is what a later hydrate refetches",
	);

	// One lookup, shared: a caller with its own copy is a caller that can forget it.
	assert.match(
		read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
		/resolveSourceManifest\(/,
	);
});

test("the sink is given the whole file's measurement, and with a split file only part 1 carries it", async () => {
	// The storage ledger keeps it on the file's identity.
	// Part 1 stands in for the file,
	// so it carries the whole file's size and fingerprint; a later part's bytes
	// are only a piece of the file and carry none.
	const { uploadFileChunked } = await import("../lib/upload/chunked");
	const bytes = new Uint8Array(4096);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
	const file = new File([bytes], "take.mp4", { type: "video/mp4" });
	const given: unknown[] = [];
	await uploadFileChunked({
		file,
		upload: async (_part, _index, _total, whole) => {
			given.push(whole);
			return { fileId: "f1" };
		},
	});
	assert.deepEqual(given, [await sampleFile(file)]);

	// The split itself runs ffmpeg in the tab, so its side is read from the source.
	const chunked = read("lib/upload/chunked.ts");
	const measured = chunked.indexOf("const whole = await sampleFile(file);");
	assert.ok(
		measured > 0 && measured < chunked.indexOf("if (!shouldSplit(file, threshold))"),
		"measured once, before the split decision",
	);
	assert.match(chunked, /upload\(partFile, index, total, index === 0 \? whole : null\)/);
	assert.match(
		read("lib/storage/app-upload.ts"),
		/upload: async \(part, index, _total, whole\) => \{\s*const stored = await uploadWhole\(\s*\{[^}]*\},\s*part\.type,\s*whole,\s*\)/,
		"App Storage hands it on to the ledger",
	);
	// The identity module stays out of the browser: the sink sends plain values.
	assert.doesNotMatch(chunked, /source-identity/);
});

test("a split upload registers the manifest that makes it one source", () => {
	const chunked = read("lib/upload/chunked.ts");
	// Without the manifest the extra parts are unreachable and the source reads as
	// just part 1 — a two-hour recording silently truncated to its first stretch.
	assert.match(chunked, /registerManifest/);
	assert.match(chunked, /provider,\s*providerFileId: manifest\.logicalFileId/);

	const complete = read("app/api/upload-link/complete/route.ts");
	assert.match(
		complete,
		/isMultiPart\(manifest\)/,
		"the hosted upload page's manifest is written server-side",
	);
	assert.match(complete, /parts_json/);
});
