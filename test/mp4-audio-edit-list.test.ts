/**
 * S4: an export ran slightly longer than its timeline (10.40 s came out as
 * 10.42 or 10.47 s, 237.80 s as 237.89 s), which shows when parts are joined.
 * The picture is exact; the audio track carries the encoder's priming at the
 * start (AAC: 2112 samples on Chrome macOS; Opus: the pre-skip) and pads its
 * last frame. addMp4AudioEditList gives the audio track an edit list that
 * skips the priming and ends with the picture.
 *
 * The files here are muxed by mediabunny, the muxer the export engine uses,
 * from stand-in packets (Node has no WebCodecs), so the boxes are the ones an
 * export writes. A real browser encode is checked separately (see the report).
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ALL_FORMATS,
	BufferSource,
	BufferTarget,
	EncodedAudioPacketSource,
	EncodedPacket,
	EncodedVideoPacketSource,
	Input,
	Mp4OutputFormat,
	Output,
	WebMOutputFormat,
} from "mediabunny";
import {
	findBurstDelay,
	measureAacPrimingSamples,
	primingTestSignal,
} from "../packages/actioneditor-core/src/export/audio-encoder-delay";
import {
	addMp4AudioEditList,
	readMovieTiming,
} from "../packages/actioneditor-core/src/export/mp4-audio-edit-list";
import { probeWrittenVideo } from "../lib/render/probe";

/** avcC for a 1080p High profile stream; the packets themselves are stand-ins. */
const AVCC = new Uint8Array([
	1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 4, 0x68, 0xee, 0x3c, 0x80,
]);
/** AudioSpecificConfig: AAC-LC, 44.1 kHz, stereo. */
const AAC_ASC_44K_STEREO = new Uint8Array([0x12, 0x10]);

function opusHead(preSkip: number): Uint8Array {
	const head = new Uint8Array(19);
	head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64]); // "OpusHead"
	head[8] = 1; // version
	head[9] = 2; // channels
	const view = new DataView(head.buffer);
	view.setUint16(10, preSkip, true);
	view.setUint32(12, 48000, true);
	return head;
}

interface MuxOptions {
	/** The picture's length, seconds. */
	seconds?: number;
	audio?: "aac" | "opus" | "none";
	/** The sound's length before priming and padding; defaults to the picture's. */
	audioSeconds?: number;
	/** Encoder priming, samples at the track's rate. */
	priming?: number;
	fastStart?: false | "in-memory";
	webm?: boolean;
	/** Each video packet's size, bytes (8 by default), for a file with real bulk. */
	videoPacketBytes?: number;
}

const FPS = 30;

/** An export-shaped file: 30 fps video, audio with priming and a padded last frame. */
async function mux(options: MuxOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
	const seconds = options.seconds ?? 10.4;
	const audioKind = options.audio ?? "aac";
	const opus = audioKind === "opus" || options.webm === true;
	const sampleRate = opus ? 48000 : 44100;
	const frameSamples = opus ? 960 : 1024;
	const priming = options.priming ?? (opus ? 312 : 2112);

	const output = new Output({
		format: options.webm
			? new WebMOutputFormat()
			: new Mp4OutputFormat({ fastStart: options.fastStart ?? false }),
		target: new BufferTarget(),
	});
	const video = new EncodedVideoPacketSource(options.webm ? "vp9" : "avc");
	output.addVideoTrack(video, { frameRate: FPS });
	const audio =
		audioKind === "none" ? null : new EncodedAudioPacketSource(opus ? "opus" : "aac");
	if (audio) output.addAudioTrack(audio);
	await output.start();

	const frames = Math.round(seconds * FPS);
	const videoData = new Uint8Array(Math.max(8, options.videoPacketBytes ?? 8));
	videoData.set([0, 0, 0, 4, 0x65, 1, 2, 3]);
	for (let i = 0; i < frames; i++) {
		const packet = new EncodedPacket(
			videoData,
			i === 0 ? "key" : "delta",
			i / FPS,
			1 / FPS,
		);
		await video.add(
			packet,
			i === 0
				? {
						decoderConfig: options.webm
							? { codec: "vp09.00.40.08", codedWidth: 1920, codedHeight: 1080 }
							: {
									codec: "avc1.640028",
									codedWidth: 1920,
									codedHeight: 1080,
									description: AVCC,
								},
					}
				: undefined,
		);
	}

	if (audio) {
		const samples = Math.round((options.audioSeconds ?? seconds) * sampleRate) + priming;
		const packets = Math.ceil(samples / frameSamples);
		for (let i = 0; i < packets; i++) {
			const packet = new EncodedPacket(
				new Uint8Array([0x21, 0x10, 5, 6]),
				"key",
				(i * frameSamples) / sampleRate,
				frameSamples / sampleRate,
			);
			await audio.add(
				packet,
				i === 0
					? {
							decoderConfig: {
								codec: opus ? "opus" : "mp4a.40.2",
								sampleRate,
								numberOfChannels: 2,
								description: opus ? opusHead(priming) : AAC_ASC_44K_STEREO,
							},
						}
					: undefined,
			);
		}
	}

	await output.finalize();
	const buffer = (output.target as BufferTarget).buffer;
	assert.ok(buffer, "mediabunny wrote a file");
	return new Uint8Array(buffer);
}

interface Box {
	type: string;
	start: number;
	size: number;
}

function boxesIn(bytes: Uint8Array, from: number, to: number): Box[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const out: Box[] = [];
	for (let at = from; at + 8 <= to; ) {
		let size = view.getUint32(at);
		if (size === 1) size = Number(view.getBigUint64(at + 8));
		const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
		assert.ok(size >= 8 && at + size <= to, `box ${type} at ${at} fits`);
		out.push({ type, start: at, size });
		at += size;
	}
	return out;
}

function topLevel(bytes: Uint8Array): Box[] {
	return boxesIn(bytes, 0, bytes.length);
}

function moovOf(bytes: Uint8Array): Uint8Array {
	const moov = topLevel(bytes).find((b) => b.type === "moov");
	assert.ok(moov, "the file has a moov box");
	return bytes.subarray(moov.start, moov.start + moov.size);
}

/** The single elst entry of the file's (only) edit list. */
function elstEntry(bytes: Uint8Array): {
	version: number;
	segmentDuration: number;
	mediaTime: number;
	rate: number;
} {
	const at = Buffer.from(bytes).indexOf("elst");
	assert.ok(at > 0, "an elst box was written");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = bytes[at + 4] ?? -1;
	assert.equal(view.getUint32(at + 8), 1, "one entry");
	return version === 1
		? {
				version,
				segmentDuration: Number(view.getBigUint64(at + 12)),
				mediaTime: Number(view.getBigInt64(at + 20)),
				rate: view.getInt32(at + 28),
			}
		: {
				version,
				segmentDuration: view.getUint32(at + 12),
				mediaTime: view.getInt32(at + 16),
				rate: view.getInt32(at + 20),
			};
}

function blobOf(bytes: Uint8Array<ArrayBuffer>, type = "video/mp4"): Blob {
	return new Blob([bytes], { type });
}

async function bytesOf(blob: Blob): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(await blob.arrayBuffer());
}

const aac2112 = { aacDelay: async () => 2112 };

test("an AAC export's audio skips its priming and ends with the picture", async () => {
	const before = await mux();
	const timing = readMovieTiming(moovOf(before));
	assert.ok(timing?.audio && timing.videoDuration);
	assert.equal(timing.audio.codec, "aac");
	assert.equal(timing.audio.timescale, 44100);
	assert.equal(timing.audio.hasEditList, false);
	const pictureSec = timing.videoDuration / timing.movieTimescale;
	const audioSec = timing.audio.mediaDuration / timing.audio.timescale;
	assert.ok(Math.abs(pictureSec - 10.4) < 1e-9, `picture ${pictureSec}`);
	// The S4 symptom: the file is as long as its audio, priming and padding.
	assert.ok(audioSec > 10.44, `audio ${audioSec}`);
	assert.ok(timing.movieDuration > timing.videoDuration);

	const result = await addMp4AudioEditList(blobOf(before), aac2112);
	assert.deepEqual(result.edit, {
		codec: "aac",
		delaySamples: 2112,
		sampleRate: 44100,
		delaySource: "measured",
		durationSec: 10.4,
	});
	const after = await bytesOf(result.blob);
	assert.equal(result.blob.type, "video/mp4");

	// One 36-byte edts box (an 8-byte edts around a 28-byte version-0 elst),
	// and nothing before moov moves: mdat and every chunk offset stay valid.
	assert.equal(after.length, before.length + 36);
	const beforeBoxes = topLevel(before);
	const afterBoxes = topLevel(after);
	assert.deepEqual(
		afterBoxes.map((b) => b.type),
		beforeBoxes.map((b) => b.type),
	);
	assert.equal(afterBoxes.at(-1)?.type, "moov");
	const moovStart = beforeBoxes.at(-1)?.start ?? 0;
	assert.ok(
		Buffer.from(after.subarray(0, moovStart)).equals(Buffer.from(before.subarray(0, moovStart))),
		"every byte before moov is unchanged",
	);

	const edited = readMovieTiming(moovOf(after));
	assert.ok(edited?.audio);
	assert.equal(edited.audio.hasEditList, true);
	assert.equal(edited.movieDuration, timing.videoDuration, "mvhd is the picture's length");
	assert.equal(edited.audio.mediaDuration, timing.audio.mediaDuration, "no sample removed");
	const entry = elstEntry(after);
	assert.deepEqual(entry, {
		version: 0,
		segmentDuration: timing.videoDuration,
		mediaTime: 2112,
		rate: 0x10000,
	});

	// A demuxer reads it: mediabunny puts the priming before zero.
	const input = new Input({ source: new BufferSource(after), formats: ALL_FORMATS });
	const audio = await input.getPrimaryAudioTrack();
	const video = await input.getPrimaryVideoTrack();
	assert.ok(audio && video);
	const first = await audio.getFirstTimestamp();
	assert.ok(Math.abs(first + 2112 / 44100) < 1e-6, `audio starts at ${first}`);
	assert.equal(await video.getFirstTimestamp(), 0);
	assert.ok(Math.abs((await video.computeDuration()) - 10.4) < 1e-9);
	input.dispose();
});

test("a second pass leaves an edited file alone", async () => {
	const once = await addMp4AudioEditList(blobOf(await mux()), aac2112);
	const twice = await addMp4AudioEditList(once.blob, aac2112);
	assert.equal(twice.edit, null);
	assert.match(twice.skipped ?? "", /already has an edit list/);
	assert.equal(twice.blob, once.blob, "the same file comes back");
});

test("Opus takes its pre-skip from the file, not a measurement", async () => {
	const before = await mux({ audio: "opus" });
	const timing = readMovieTiming(moovOf(before));
	assert.equal(timing?.audio?.codec, "opus");
	assert.equal(timing?.audio?.opusPreSkip, 312);

	let asked = false;
	const result = await addMp4AudioEditList(blobOf(before), {
		aacDelay: async () => {
			asked = true;
			return 9999;
		},
	});
	assert.equal(asked, false, "Opus never measures the AAC encoder");
	assert.deepEqual(result.edit, {
		codec: "opus",
		delaySamples: 312,
		sampleRate: 48000,
		delaySource: "pre-skip",
		durationSec: 10.4,
	});
	const entry = elstEntry(await bytesOf(result.blob));
	assert.equal(entry.mediaTime, 312);
	assert.equal(entry.segmentDuration, timing?.videoDuration);
});

test("an AAC delay that cannot be measured still ends the audio with the picture", async () => {
	const before = await mux();
	const result = await addMp4AudioEditList(blobOf(before), { aacDelay: async () => null });
	assert.equal(result.edit?.delaySource, "unknown");
	assert.equal(result.edit?.delaySamples, 0);
	assert.equal(result.edit?.durationSec, 10.4);
	const entry = elstEntry(await bytesOf(result.blob));
	assert.equal(entry.mediaTime, 0, "the start is left as written");
	assert.equal(entry.segmentDuration, readMovieTiming(moovOf(before))?.videoDuration);

	// A measurement that throws is the same as none.
	const thrown = await addMp4AudioEditList(blobOf(before), {
		aacDelay: async () => {
			throw new Error("no encoder");
		},
	});
	assert.equal(thrown.edit?.delaySource, "unknown");
});

test("audio shorter than the picture is not stretched to it", async () => {
	const before = await mux({ audioSeconds: 6 });
	const timing = readMovieTiming(moovOf(before));
	assert.ok(timing?.audio && timing.videoDuration);
	const result = await addMp4AudioEditList(blobOf(before), aac2112);
	assert.ok(result.edit);
	const audioLeft = (timing.audio.mediaDuration - 2112) / 44100;
	assert.ok(Math.abs(result.edit.durationSec - audioLeft) < 1e-4, `${result.edit.durationSec}`);
	assert.ok(result.edit.durationSec < 10.4);
	const edited = readMovieTiming(moovOf(await bytesOf(result.blob)));
	assert.equal(edited?.movieDuration, timing.videoDuration, "the movie is still the picture");
});

test("files it cannot edit safely come back untouched, with the reason", async () => {
	const cases: Array<[string, Promise<Uint8Array<ArrayBuffer>>, RegExp, string?]> = [
		["moov first (fast start)", mux({ fastStart: "in-memory" }), /moov box is last/],
		["no audio track", mux({ audio: "none" }), /no audio track/],
		["WebM", mux({ webm: true }), /moov box is last/, "video/webm"],
	];
	for (const [label, made, reason, type] of cases) {
		const bytes = await made;
		const blob = blobOf(bytes, type);
		const result = await addMp4AudioEditList(blob, aac2112);
		assert.equal(result.edit, null, label);
		assert.match(result.skipped ?? "", reason, label);
		assert.equal(result.blob, blob, `${label}: the same file comes back`);
	}
	const junk = await addMp4AudioEditList(new Blob([new Uint8Array(64)]), aac2112);
	assert.equal(junk.edit, null);
});

/** Every read through a {@link GuardedBlob}, as offsets in the whole file. */
interface ReadLog {
	ranges: Array<[number, number]>;
	/** Bytes that fail to read, the way Chrome fails a blob it could not store. */
	poison: [number, number] | null;
	error: () => Error;
}

function readLog(
	poison: [number, number] | null,
	error: () => Error = () =>
		new DOMException("The requested file could not be read", "NotReadableError"),
): ReadLog {
	return { ranges: [], poison, error };
}

function bytesRead(log: ReadLog): number {
	return log.ranges.reduce((sum, [from, to]) => sum + (to - from), 0);
}

/** A browser hands a blob's stream out in pieces about this size. */
const STREAM_CHUNK = 64 * 1024;

/**
 * A file that logs every read and fails one that touches `log.poison`. Its
 * slices are GuardedBlobs at their place in the file. `new Blob([slice])`
 * takes their bytes without calling these methods, as a browser does, so code
 * that only slices and re-wraps the media data never reads it.
 */
class GuardedBlob extends Blob {
	constructor(
		parts: BlobPart[],
		readonly at: number,
		readonly log: ReadLog,
		type = "",
	) {
		super(parts, { type });
	}

	override slice(start?: number, end?: number, contentType?: string): Blob {
		const size = this.size;
		const clamp = (value: number | undefined, whole: number) =>
			value === undefined ? whole : value < 0 ? Math.max(size + value, 0) : Math.min(value, size);
		const from = clamp(start, 0);
		const to = Math.max(from, clamp(end, size));
		return new GuardedBlob([super.slice(from, to)], this.at + from, this.log, contentType);
	}

	private touch(from: number, to: number): void {
		this.log.ranges.push([from, to]);
		const poison = this.log.poison;
		if (poison && from < poison[1] && to > poison[0]) throw this.log.error();
	}

	override async arrayBuffer(): Promise<ArrayBuffer> {
		this.touch(this.at, this.at + this.size);
		return super.arrayBuffer();
	}

	override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
		return new Uint8Array(await this.arrayBuffer());
	}

	override async text(): Promise<string> {
		return new TextDecoder().decode(await this.arrayBuffer());
	}

	/** One piece per read, read only when the reader asks for it. */
	override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
		let pos = 0;
		return new ReadableStream<Uint8Array<ArrayBuffer>>(
			{
				pull: async (controller) => {
					if (pos >= this.size) {
						controller.close();
						return;
					}
					const end = Math.min(this.size, pos + STREAM_CHUNK);
					this.touch(this.at + pos, this.at + end);
					const piece = new Uint8Array(await super.slice(pos, end).arrayBuffer());
					pos = end;
					controller.enqueue(piece);
				},
			},
			{ highWaterMark: 0 },
		);
	}
}

/** The file's samples: its mdat box past the box header. */
function mediaData(bytes: Uint8Array): [number, number] {
	const mdat = topLevel(bytes).find((b) => b.type === "mdat");
	assert.ok(mdat, "the file has an mdat box");
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const header = view.getUint32(mdat.start) === 1 ? 16 : 8;
	return [mdat.start + header, mdat.start + mdat.size];
}

test("a large export is edited without reading its media data", async () => {
	const bytes = await mux({ videoPacketBytes: 32 * 1024 }); // about 10 MB of samples
	const [mediaStart, mediaEnd] = mediaData(bytes);
	const moovSize = moovOf(bytes).length;
	const inMemory = await addMp4AudioEditList(blobOf(bytes), aac2112);

	const log = readLog([mediaStart, mediaEnd]);
	const result = await addMp4AudioEditList(
		new GuardedBlob([bytes], 0, log, "video/mp4"),
		aac2112,
	);
	assert.deepEqual(result.edit, inMemory.edit, result.skipped);
	for (const [from, to] of log.ranges) {
		assert.ok(to <= mediaStart || from >= mediaEnd, `read ${from}-${to} is not in the samples`);
	}
	// Three 8-byte box headers (ftyp, mdat, moov) and the moov itself.
	assert.equal(bytesRead(log), 3 * 8 + moovSize, `${bytesRead(log)} of ${bytes.length} bytes read`);
	assert.equal(result.blob.type, "video/mp4");
	assert.ok(
		Buffer.from(await bytesOf(result.blob)).equals(Buffer.from(await bytesOf(inMemory.blob))),
		"the same file as a pass over bytes in memory",
	);
});

test("a 64-bit mdat size is read from the header, not the samples", async () => {
	const bytes = await mux({ videoPacketBytes: 4096 });
	const mdat = topLevel(bytes).find((b) => b.type === "mdat");
	assert.ok(mdat);
	// mediabunny reserves 16 bytes for the mdat header and uses all of them
	// (size 1, then a 64-bit size) for a file over 4 GiB. Write that form here.
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	assert.equal(view.getUint32(mdat.start), mdat.size, "an 8-byte header ahead of 8 spare bytes");
	view.setUint32(mdat.start, 1);
	view.setBigUint64(mdat.start + 8, BigInt(mdat.size));
	const [mediaStart, mediaEnd] = mediaData(bytes);
	assert.equal(mediaStart, mdat.start + 16);

	const log = readLog([mediaStart, mediaEnd]);
	const result = await addMp4AudioEditList(new GuardedBlob([bytes], 0, log), aac2112);
	assert.equal(result.edit?.durationSec, 10.4, result.skipped);
	assert.ok(log.ranges.some(([from, to]) => from === mdat.start + 8 && to === mediaStart));
});

test("a read that fails gives the file back as it was, with the reason", async () => {
	const bytes = await mux();
	const moov = topLevel(bytes).at(-1);
	assert.ok(moov);
	const cases: Array<[string, [number, number], () => Error]> = [
		[
			"the first box header",
			[0, 8],
			() => new DOMException("The requested file could not be read", "NotReadableError"),
		],
		[
			"the moov, out of quota",
			[moov.start + 8, moov.start + moov.size],
			() => new DOMException("The quota has been exceeded.", "QuotaExceededError"),
		],
	];
	for (const [label, poison, error] of cases) {
		const blob = new GuardedBlob([bytes], 0, readLog(poison, error), "video/mp4");
		const result = await addMp4AudioEditList(blob, aac2112);
		assert.equal(result.blob, blob, `${label}: the same file comes back`);
		assert.equal(result.edit, null, label);
		assert.match(result.skipped ?? "", /could not be read/, label);
	}
});

// render-probe imports mediabunny's ES module and this file its CommonJS build,
// so mediabunny warns that it was loaded twice; the two never share an object.
test("the read-back probe reads the file's two ends, not its media data", async () => {
	const bytes = await mux({ videoPacketBytes: 32 * 1024 });
	const [mediaStart, mediaEnd] = mediaData(bytes);
	// mediabunny reads up to 64 KiB either side of what it asks for; nothing
	// between the first and the last MiB of the samples may be read.
	const log = readLog([mediaStart + 2 ** 20, mediaEnd - 2 ** 20]);
	const written = await probeWrittenVideo(new GuardedBlob([bytes], 0, log, "video/mp4"));
	assert.ok(written, "the probe read the file");
	assert.equal(written.width, 1920);
	assert.equal(written.height, 1080);
	assert.equal(written.frameRate, 30);
	assert.ok(Math.abs((written.durationSec ?? 0) - 10.4) < 1e-9, `${written.durationSec}`);
	assert.ok((written.fileDurationSec ?? 0) > 10.44, "the audio's priming and padding");
	assert.ok(bytesRead(log) < 2 ** 20, `${bytesRead(log)} of ${bytes.length} bytes read`);

	// A file that cannot be read is unknown, not a failed export.
	const unreadable = new GuardedBlob([bytes], 0, readLog([0, bytes.length]), "video/mp4");
	assert.equal(await probeWrittenVideo(unreadable), null);
});

test("the encoder delay is found where the burst comes back", () => {
	const signal = primingTestSignal();
	for (const delay of [0, 1024, 2112, 2624]) {
		// A codec-ish copy: delayed, smoothed and quieter, as a decoder returns it.
		const decoded = new Float32Array(signal.length + delay);
		for (let i = 0; i < signal.length; i++) {
			const prev = signal[i - 1] ?? 0;
			const next = signal[i + 1] ?? 0;
			decoded[i + delay] = 0.8 * (0.5 * (signal[i] ?? 0) + 0.25 * prev + 0.25 * next);
		}
		assert.equal(findBurstDelay(signal, decoded), delay);
	}
	// Silence, or sound that is not the burst, is no answer.
	assert.equal(findBurstDelay(signal, new Float32Array(signal.length)), null);
	const noise = new Float32Array(signal.length);
	let seed = 12345;
	for (let i = 0; i < noise.length; i++) {
		seed = (Math.imul(seed, 22695477) + 1) >>> 0;
		noise[i] = seed / 2 ** 32 - 0.5;
	}
	assert.equal(findBurstDelay(signal, noise), null);
});

test("without WebCodecs the delay is unknown, not a guess", async () => {
	assert.equal(typeof (globalThis as { AudioEncoder?: unknown }).AudioEncoder, "undefined");
	assert.equal(await measureAacPrimingSamples({ sampleRate: 48000, channels: 2 }), null);
});
