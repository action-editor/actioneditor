/**
 * AAC sound where the browser has no AAC encoder (Chrome on Linux, Firefox).
 *
 * Measured on a person's free Space on 2026-12-26: a clip cut out of its source
 * came back without its sound, because mediabunny leaves out a track it cannot
 * encode and still calls the conversion valid, and the render check then
 * refused the finished video. Full exports got Opus instead of AAC. Node has no
 * AudioEncoder either, so the app's own encoder runs here for real.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	ALL_FORMATS,
	AudioSample,
	AudioSampleSource,
	BlobSource,
	BufferTarget,
	Conversion,
	canEncodeAudio,
	Input,
	MovOutputFormat,
	Mp4OutputFormat,
	Output,
	WavOutputFormat,
	WebMOutputFormat,
} from "mediabunny";
import * as mediabunny from "mediabunny";
import { measureAacPrimingSamples } from "../packages/actioneditor-core/src/export/audio-encoder-delay";
import { chooseSoundCodec, soundBitrates } from "../packages/actioneditor-core/src/export/sound-codec";
import {
	APP_AAC_PRIMING_SAMPLES,
	browserEncodesAac,
	ensureAacEncoder,
	lostSoundReason,
} from "../packages/actioneditor-core/src/media/aac-encoder";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const RATE = 48000;

function tone(seconds: number): AudioSample {
	const frames = Math.round(seconds * RATE);
	const planar = new Float32Array(frames * 2);
	for (let i = 0; i < frames; i++) {
		planar[i] = planar[frames + i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / RATE);
	}
	return new AudioSample({ data: planar, format: "f32-planar", numberOfChannels: 2, sampleRate: RATE, timestamp: 0 });
}

/** A source with sound: a WAV, which mediabunny reads without WebCodecs. */
async function wav(): Promise<Blob> {
	const output = new Output({ format: new WavOutputFormat(), target: new BufferTarget() });
	const source = new AudioSampleSource({ codec: "pcm-s16" });
	output.addAudioTrack(source);
	await output.start();
	await source.add(tone(0.5));
	await output.finalize();
	return new Blob([output.target.buffer as ArrayBuffer]);
}

function toMp4(file: Blob, audio: { codec: "aac"; bitrate: number } | { discard: true }) {
	return Conversion.init({
		input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }),
		output: new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() }),
		audio,
		showWarnings: false,
	});
}

test("sound a conversion cannot write is lost without a word until the app's encoder is loaded", async () => {
	const file = await wav();
	assert.equal(await browserEncodesAac(mediabunny), false, "no AAC encoder here, as in Chrome on Linux");

	const before = await toMp4(file, { codec: "aac", bitrate: 128_000 });
	assert.equal(before.utilizedTracks.length, 0);
	assert.equal(lostSoundReason(before), "no_encodable_target_codec");

	assert.equal(await ensureAacEncoder(mediabunny), true);
	assert.equal(await canEncodeAudio("aac"), true);
	assert.equal(await browserEncodesAac(mediabunny), false, "still the browser's answer: its background worker needs the encoder too");

	const after = await toMp4(file, { codec: "aac", bitrate: 128_000 });
	assert.equal(lostSoundReason(after), null);
	await after.execute();
	const buffer = (after.output.target as BufferTarget).buffer;
	assert.ok(buffer);
	const track = await new Input({ source: new BlobSource(new Blob([buffer])), formats: ALL_FORMATS }).getPrimaryAudioTrack();
	assert.equal(await track?.getCodec(), "aac");
});

test("sound that was meant to be left out is not lost sound", async () => {
	const conversion = await toMp4(await wav(), { discard: true });
	assert.equal(lostSoundReason(conversion), null);
	assert.equal(lostSoundReason({ utilizedTracks: [{ type: "video" }], discardedTracks: [] }), null, "a silent source");
});

test("a browser with its own AAC encoder keeps it", async () => {
	let asked = 0;
	const browser = {
		canEncodeAudio: async () => {
			asked++;
			return true;
		},
	};
	assert.equal(await ensureAacEncoder(browser), true);
	assert.equal(await ensureAacEncoder(browser), true);
	assert.equal(asked, 1, "asked once, and nothing registered in front of it");
	assert.match(
		read("packages/actioneditor-core/src/media/aac-encoder.ts"),
		/if \(await browserEncodesAac\(mb\)\) return true;\s*\(await import\("@mediabunny\/aac-encoder"\)\)\.registerAacEncoder\(\);/,
		"its package is loaded only when needed",
	);
});

test("every video preset's sound is written as the preset names it: uncompressed in a MOV, else AAC or Opus", async () => {
	// export-presets reads saved custom presets from localStorage when it loads.
	(globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem: () => undefined };
	const { ALL_EXPORT_PRESETS } = await import("../packages/actioneditor-editor/services/export-presets");
	await ensureAacEncoder(mediabunny);
	const formats = { mp4: new Mp4OutputFormat(), mov: new MovOutputFormat(), webm: new WebMOutputFormat() };
	// As a browser answers: mediabunny refuses a bitrate of 0, AAC goes up to 48 kHz.
	const browser = {
		canEncodeAudio: async (codec: string, options: { bitrate?: number; sampleRate?: number } = {}) => {
			await canEncodeAudio("aac", options);
			return codec === "opus" || codec.startsWith("pcm") || (codec === "aac" && (options.sampleRate ?? 0) <= 48_000);
		},
	} as typeof mediabunny;
	let uncompressed = 0;
	for (const preset of ALL_EXPORT_PRESETS) {
		const s = preset.settings;
		if (!("codec" in s) || !("audioSettings" in s)) continue;
		const format = formats[s.format];
		const sound = await chooseSoundCodec(browser, format, s.audioSettings, s.format);
		assert.ok(format.getSupportedAudioCodecs().includes(sound.codec), `${preset.id}: ${sound.codec}`);
		if (s.audioSettings.format === "wav") {
			uncompressed++;
			assert.equal(sound.codec, `pcm-s${s.audioSettings.bitDepth}`, preset.id);
			assert.ok(s.audioSettings.sampleRate <= 48_000, `${preset.id}: a MOV cannot state a higher rate`);
		} else {
			assert.equal(sound.codec, s.format === "webm" ? "opus" : "aac", preset.id);
			assert.equal(sound.bitrate, s.audioSettings.bitrate * 1000, preset.id);
		}
	}
	assert.ok(uncompressed >= 2, "the archive presets ask for uncompressed sound");

	// Asked for where it is not written (an MP4), or at 96 kHz: AAC, which an encoder has to be found for.
	const wav = { format: "wav", sampleRate: 96_000, bitDepth: 24, bitrate: 0, channels: 2 } as const;
	assert.deepEqual(await chooseSoundCodec(browser, formats.mp4, wav, "mp4"), { codec: "aac", bitrate: 192_000 });
	assert.deepEqual(await chooseSoundCodec(browser, formats.mov, { ...wav, bitDepth: 32 }, "mov"), { codec: "pcm-f32" });
	assert.deepEqual(soundBitrates(0), [192_000, 128_000, 96_000]);
	assert.deepEqual(soundBitrates(320), [320_000, 192_000, 128_000, 96_000]);
	assert.deepEqual(soundBitrates(128), [128_000, 192_000, 96_000]);
});

test("the app's encoder starts with one silent frame, which the export's edit list skips", async () => {
	await ensureAacEncoder(mediabunny);
	const frames = 10 * 1024;
	let encoded = 0;
	const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
	const source = new AudioSampleSource({
		codec: "aac",
		bitrate: 128_000,
		onEncodedPacket: (packet) => {
			encoded += Math.round(packet.duration * RATE);
		},
	});
	output.addAudioTrack(source);
	await output.start();
	await source.add(tone(frames / RATE));
	await output.finalize();
	assert.equal(encoded - frames, APP_AAC_PRIMING_SAMPLES);

	const page = globalThis as Record<string, unknown>;
	const names = ["AudioEncoder", "AudioDecoder", "AudioData"];
	for (const name of names) page[name] = { isConfigSupported: async () => ({ supported: false }) };
	try {
		assert.equal(await measureAacPrimingSamples({ sampleRate: RATE, channels: 2 }), APP_AAC_PRIMING_SAMPLES);
	} finally {
		for (const name of names) delete page[name];
	}
});

test("every video file with AAC in it gets the encoder before its sound is chosen", () => {
	const engine = read("packages/actioneditor-core/src/export/export-engine.ts");
	const choose = engine.slice(engine.indexOf("private async findSupportedAudioCodec("), engine.indexOf("async *exportVideo("));
	assert.match(choose, /includes\("aac"\)\) await ensureAacEncoder\(this\.mediabunny!\);\s*return chooseSoundCodec\(/);
	assert.equal(engine.split("await this.findSupportedAudioCodec(").length - 1, 2, "both video exports of the page ask it");

	// The background export: a worker with the encoder in it, only where the browser has none.
	assert.match(
		engine,
		/fullSettings\.format === "webm" \|\| \(await browserEncodesAac\(this\.mediabunny!\)\);\s*const worker = ownAac\s*\? new Worker\(new URL\("\.\/export-worker\.ts".+\s*: new Worker\(new URL\("\.\/export-worker-aac\.ts"/,
	);
	const worker = read("packages/actioneditor-core/src/export/export-worker.ts");
	assert.match(worker, /await chooseSoundCodec\(mediabunny, outputFormat, settings\.audioSettings, settings\.format\)/);
	assert.doesNotMatch(worker, /aac-encoder/, "a megabyte the other browsers would download for nothing");
	assert.match(read("packages/actioneditor-core/src/export/export-worker-aac.ts"), /import "\.\/export-worker";\s*registerAacEncoder\(\);/);

	const cut = read("packages/actioneditor-core/src/media/mediabunny-engine.ts");
	const trim = cut.slice(cut.indexOf("async trimToMp4("), cut.indexOf("async generateProxy("));
	assert.ok(trim.indexOf("ensureAacEncoder(") < trim.indexOf("Conversion.init("), "and a clip cut out of its source");
	assert.match(trim, /const lostSound = lostSoundReason\(conversion\);\s*if \(lostSound\) throw/);
});
