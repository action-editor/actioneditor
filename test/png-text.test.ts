/**
 * The prompt ComfyUI writes inside a PNG is taken out before a picture is kept (lib/image/png-text.ts),
 * and every machine starts ComfyUI without writing it.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { fileWithoutPngText, stripPngText } from "../lib/image/png-text";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.length);
	out.set(new TextEncoder().encode(type), 4);
	out.set(data, 8);
	view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

/** A real PNG with ComfyUI's two text chunks put after IHDR, as ComfyUI writes them. */
async function comfyPng(): Promise<{ plain: Uint8Array; withText: Uint8Array }> {
	const plain = new Uint8Array(await sharp({ create: { width: 4, height: 4, channels: 3, background: "#c33" } }).png().toBuffer());
	const enc = new TextEncoder();
	const prompt = chunk("tEXt", enc.encode('prompt\0{"6":{"inputs":{"text":"A ceramic teapot, secret client name"}}}'));
	const workflow = chunk("iTXt", enc.encode("workflow\0\0\0\0\0{}"));
	const ihdrEnd = 8 + 12 + 13;
	const withText = new Uint8Array(plain.length + prompt.length + workflow.length);
	withText.set(plain.subarray(0, ihdrEnd), 0);
	withText.set(prompt, ihdrEnd);
	withText.set(workflow, ihdrEnd + prompt.length);
	withText.set(plain.subarray(ihdrEnd), ihdrEnd + prompt.length + workflow.length);
	return { plain, withText };
}

test("the prompt inside a PNG is taken out, and the picture is unchanged", async () => {
	const { plain, withText } = await comfyPng();
	assert.match(Buffer.from(withText).toString("latin1"), /secret client name/);
	const clean = stripPngText(withText);
	assert.doesNotMatch(Buffer.from(clean).toString("latin1"), /secret client name|workflow/);
	assert.deepEqual(clean, plain, "byte for byte the PNG without the text");
	const pixels = await sharp(Buffer.from(clean)).raw().toBuffer();
	assert.deepEqual(pixels, await sharp(Buffer.from(plain)).raw().toBuffer());

	// Nothing to take out, or not a PNG: the same bytes back.
	assert.equal(stripPngText(plain), plain);
	const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
	assert.equal(stripPngText(jpeg), jpeg);
	// A cut-off file is left alone rather than broken further.
	const cut = withText.subarray(0, 60);
	assert.equal(stripPngText(cut), cut);

	const file = await fileWithoutPngText(new File([withText as BlobPart], "teapot.png", { type: "image/png" }));
	assert.equal(file.name, "teapot.png");
	assert.deepEqual(new Uint8Array(await file.arrayBuffer()), plain);
	const video = new File([new Uint8Array([0, 0, 0, 24])], "clip.mp4", { type: "video/mp4" });
	assert.equal(await fileWithoutPngText(video), video);
});

test("every machine starts ComfyUI without writing the prompt into its files", () => {
	assert.match(read("workers/ai-image-video/src/comfy-runtime.mjs"), /"--disable-metadata"/);
	assert.match(read("workers/gpu-panel/gpu-panel.mjs"), /"--disable-metadata"/);
	assert.match(read("lib/desktop/comfy/managed-install.ts"), /"--disable-metadata"/);
	assert.match(read("workers/zerogpu-studio/app.py"), /"--disable-metadata"/);
	// Pictures from the person's own compute are cleaned before anything keeps them.
	const machine = read("packages/actioneditor-editor/services/gpu-machine.ts");
	assert.equal((machine.match(/withoutPromptText\(/g) ?? []).length, 3);
});
