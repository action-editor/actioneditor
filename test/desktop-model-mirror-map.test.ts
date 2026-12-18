/**
 * Where the desktop app keeps its copies of files the editor fetches from the
 * network, and what it answers a Google Fonts request with
 * (lib/desktop/model-mirror-map.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	fontFileName,
	fontRequestsFor,
	fontStylesheet,
	mirrorPathFor,
} from "../lib/desktop/model-mirror-map";
import { webFontStylesheetUrl } from "../lib/fonts/web-fonts";

test("a Hugging Face file maps to the worker's layout", () => {
	assert.equal(
		mirrorPathFor("https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx"),
		"onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_quantized.onnx",
	);
	assert.equal(
		mirrorPathFor("https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin?download=true"),
		"onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/af_heart.bin",
	);
	// A repository with no owner.
	assert.equal(mirrorPathFor("https://huggingface.co/gpt2/resolve/main/config.json"), "gpt2/resolve/main/config.json");
});

test("the Hugging Face site and API are not model files", () => {
	assert.equal(mirrorPathFor("https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/api/models/onnx-community/Kokoro-82M-v1.0-ONNX/tree/main"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/c/resolve/main/x.bin"), null);
	assert.equal(mirrorPathFor("http://huggingface.co/a/b/resolve/main/x.bin"), null, "https only");
	assert.equal(mirrorPathFor("not a url"), null);
});

test("GitHub's raw host is kept under its own folder; other hosts are not kept", () => {
	assert.equal(
		mirrorPathFor("https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/v0_2_80/model.wasm"),
		"_hosts/raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/main/web-llm-models/v0_2_80/model.wasm",
	);
	assert.equal(mirrorPathFor("https://example.com/a/b.bin"), null);
	assert.equal(mirrorPathFor("https://www.actioneditor.com/lib/x.js"), null);
});

test("a path that could step outside the folder maps to nothing", () => {
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/%2e%2e/%2e%2e/secret"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/x%2F..%2F..%2Fsecret"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/x%5C..%5Csecret"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/c%3A%5Cwindows"), null);
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/x%00.bin"), null);
	// The URL parser resolves dot segments, encoded or not, before the path is read: the result stays inside the host's folder.
	assert.equal(mirrorPathFor("https://raw.githubusercontent.com/a/%2e%2e/b"), "_hosts/raw.githubusercontent.com/b");
	assert.equal(mirrorPathFor("https://raw.githubusercontent.com/../../../etc/passwd"), "_hosts/raw.githubusercontent.com/etc/passwd");
	assert.equal(mirrorPathFor("https://huggingface.co/a/b/resolve/main/%E0%A4%A"), null, "undecodable");
});

test("the editor's own font request is read back as it was written", () => {
	const url = webFontStylesheetUrl(["Open Sans", "Inter"], [700, 400]);
	assert.ok(url);
	assert.deepEqual(fontRequestsFor(url), [
		{ family: "Open Sans", weights: [400, 700] },
		{ family: "Inter", weights: [400, 700] },
	]);
	assert.deepEqual(fontRequestsFor("https://fonts.googleapis.com/css2?family=Bebas+Neue"), [
		{ family: "Bebas Neue", weights: [] },
	]);
	assert.equal(fontRequestsFor("https://fonts.googleapis.com/icon?family=Material+Icons"), null);
	assert.equal(fontRequestsFor("https://fonts.gstatic.com/s/inter/v1/a.ttf"), null);
	assert.equal(fontRequestsFor("https://fonts.googleapis.com/css2"), null);
});

test("font files are named as the worker's font script names them", async () => {
	const worker = (await import("../workers/ai-image-video/scripts/install-fonts.mjs")) as {
		fontFileName: (family: string, weight: number, style: string, index: number) => string;
		GOOGLE_FONT_FAMILIES: string[];
	};
	for (const family of worker.GOOGLE_FONT_FAMILIES) {
		for (const weight of [400, 700]) {
			assert.equal(fontFileName(family, weight), worker.fontFileName(family, weight, "normal", 0), family);
		}
	}
	assert.equal(fontFileName("Open Sans", 700), "Open-Sans-700.ttf");
	assert.equal(fontFileName("Press Start 2P", 400), "Press-Start-2P-400.ttf");
});

test("the stylesheet names only the faces on disk", () => {
	const have = new Set(["Inter-400.ttf", "Inter-700.ttf", "Bebas-Neue-400.ttf"]);
	const css = fontStylesheet(
		[
			{ family: "Inter", weights: [400, 700] },
			{ family: "Bebas Neue", weights: [400, 700] },
			{ family: "Lobster", weights: [] },
		],
		(file) => have.has(file),
		"http://127.0.0.1:5000/fonts/files/",
	);
	const rules = css.split("\n");
	assert.equal(rules.length, 3);
	assert.match(rules[0], /font-family:"Inter";.*font-weight:400;.*url\("http:\/\/127\.0\.0\.1:5000\/fonts\/files\/Inter-400\.ttf"\)/);
	assert.match(rules[1], /font-weight:700;.*Inter-700\.ttf/);
	assert.match(rules[2], /font-family:"Bebas Neue";.*Bebas-Neue-400\.ttf/);
	assert.equal(css.includes("Lobster"), false);
	// A family name cannot close the rule's string.
	const odd = fontStylesheet([{ family: 'A"};x{', weights: [400] }], () => true, "http://h");
	assert.equal(odd.includes('"A};x{"'), true);
});
