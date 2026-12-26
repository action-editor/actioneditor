/**
 * MP3, AAC and FLAC audio exports encode everywhere.
 *
 * The audio exporter asked WebCodecs for an encoder and no browser has one for
 * MP3, while the worker boxes' Linux Chrome has none for AAC or FLAC either, so
 * those exports failed in the export dialog and over template_render_audio /
 * editor_export_audio alike with "This browser cannot encode MP3 audio", an
 * error that then recommended MP3. Measured on clore-b0b8ed5f0d3b on
 * 2026-11-04: wav and ogg exported, mp3, aac and flac did not.
 *
 * These tests pin that the exporter registers mediabunny's extension encoder
 * for the codec before it picks one, only when the browser has none, and that
 * the error for a format the browser still cannot encode recommends OGG, the
 * compressed format every browser encodes.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const EXPORT = read("packages/actioneditor-core/src/export/export-engine.ts");
const CORE_PKG = JSON.parse(read("packages/actioneditor-core/package.json"));
const EXTENSIONS = ["mp3", "aac", "flac"] as const;

test("actioneditor-core depends on the encoder extensions at mediabunny's own version", () => {
	// The extensions are built from mediabunny's monorepo and import that
	// release's internals: mp3-encoder 1.65.1 beside mediabunny 1.43.1 failed
	// the client bundle on a missing `Logging` export. Each is pinned exactly,
	// and the installed set must match whenever one of them is bumped.
	const installed = (name: string) =>
		JSON.parse(read(`packages/actioneditor-core/node_modules/${name}/package.json`)).version;
	for (const codec of EXTENSIONS) {
		const name = `@mediabunny/${codec}-encoder`;
		assert.match(CORE_PKG.dependencies[name] ?? "", /^\d+\.\d+\.\d+$/, `pin ${name} exactly`);
		assert.equal(installed(name), installed("mediabunny"), `${name} matches mediabunny`);
	}
});

test("an extension-codec export registers the encoder before choosing a codec", () => {
	assert.match(EXPORT, /const EXTENSION_AUDIO_CODECS: ReadonlySet<string> = new Set\(\["mp3", "aac", "flac"\]\);/);
	const start = EXPORT.indexOf("private async encodeAudioWithMediaBunny(");
	assert.ok(start >= 0);
	const body = EXPORT.slice(start, EXPORT.indexOf("private async ensureAudioEncoder(", start));
	const register = body.indexOf(
		"if (isExtensionAudioCodec(settings.format)) {\n      await this.ensureAudioEncoder(settings.format);",
	);
	const choose = body.indexOf("await getFirstEncodableAudioCodec(");
	assert.ok(register >= 0, "mp3, aac and flac exports call ensureAudioEncoder");
	assert.ok(choose > register, "and only then ask which codec is encodable");
});

test("each encoder is registered once, and only when the browser has none", () => {
	const start = EXPORT.indexOf("private async ensureAudioEncoder(codec: ExtensionAudioCodec): Promise<void> {");
	assert.ok(start >= 0);
	const body = EXPORT.slice(start, EXPORT.indexOf("private encodeWav(", start));
	assert.match(body, /this\.extensionEncoders\.get\(codec\)/, "one registration per codec");
	assert.match(body, /if \(await canEncodeAudio\(codec\)\) return;/, "a native encoder wins");
	// Video files need AAC too, so its loader is shared (test/aac-encoder.test.ts).
	assert.match(body, /if \(codec === "aac"\) \{\s*await ensureAacEncoder\(this\.mediabunny!\);\s*return;/);
	for (const codec of ["mp3", "flac"]) {
		const fn = `register${codec[0].toUpperCase()}${codec.slice(1)}Encoder`;
		assert.match(
			body,
			new RegExp(`case "${codec}":\\s*\\(await import\\("@mediabunny/${codec}-encoder"\\)\\)\\.${fn}\\(\\);`),
			`${codec} loads its package only when needed`,
		);
	}
	assert.match(body, /this\.extensionEncoders\.delete\(codec\);/, "a failed load is retried next time");
});

test("a format the browser cannot encode points at WAV or OGG", () => {
	assert.match(
		EXPORT,
		/This browser cannot encode \$\{settings\.format\.toUpperCase\(\)\} audio\. Export as WAV, or as OGG if you need a compressed file\./,
	);
	assert.doesNotMatch(EXPORT, /or as MP3 if you need a compressed file/);
});
