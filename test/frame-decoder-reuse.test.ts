/**
 * The per-frame decode fallback must not open a decoder, or allocate a frame
 * canvas, per call.
 *
 * MediaBunnyEngine.getFrameAtTime built a new Input and CanvasSink on every
 * call and dropped them, cloning the sink's pool canvas into another new
 * canvas for its cache. Each call therefore cost a fresh WebCodecs decoder, a
 * cold seek, and two frame-sized canvases left for the garbage collector,
 * which on an accelerated canvas keeps the GPU texture too. A 4K export whose
 * frames fell through to it leaked 67 MB of VRAM per frame on the worker
 * boxes: a 12 GB card filled in 174 frames, the readback canvas lost its
 * context, and the retry ladder shrank the render to 1426x2534.
 *
 * These tests pin the shape of the fix: one decoder per file and width kept
 * across calls, cache canvases returned to a spare pool and reused, every
 * decoder closed with the export's own, and the export reporting which decode
 * path answered its frames.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const MEDIA = read("packages/actioneditor-core/src/media/mediabunny-engine.ts");
const VIDEO = read("packages/actioneditor-core/src/video/video-engine.ts");
const EXPORT = read("packages/actioneditor-core/src/export/export-engine.ts");
const AUTOMATION = read("lib/editor/automation.ts");
const RELAY = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");

/** The body of a method, from its signature to the next method at the same indent. */
function methodBody(source: string, signature: string): string {
	const start = source.indexOf(signature);
	assert.ok(start >= 0, `method not found: ${signature}`);
	const rest = source.slice(start + signature.length);
	const end = rest.search(/\n  (?:async |private |public |static |get |set )*[a-zA-Z_]+\(/);
	return end >= 0 ? rest.slice(0, end) : rest;
}

test("getFrameAtTime reuses a per-file decoder instead of opening one per call", () => {
	const body = methodBody(MEDIA, "async getFrameAtTime(");
	assert.doesNotMatch(body, /new CanvasSink\(/, "a sink per call is the leak");
	assert.doesNotMatch(body, /createInput\(/, "an input per call is the leak");
	assert.match(body, /this\.frameDecoderFor\(file, width\)/);
	assert.match(body, /decoder\.getFrameInfo\(timestamp\)/);
	assert.match(body, /this\.takeFrameCanvas\(/, "cache canvases come from the spare pool");
	assert.doesNotMatch(body, /new OffscreenCanvas\(/, "no frame canvas allocated per call");
	assert.match(body, /this\.releaseFrameCanvas\(evicted\.image\)/, "an evicted frame's canvas goes back to the pool");
});

test("the decoder pool is bounded and least recently used first", () => {
	assert.match(MEDIA, /export const FRAME_DECODER_POOL = 3;/);
	const body = methodBody(MEDIA, "private async frameDecoderFor(");
	assert.match(body, /this\.frameDecoders\.delete\(key\);\s*this\.frameDecoders\.set\(key, existing\)/, "a hit moves to the end");
	assert.match(body, /while \(this\.frameDecoders\.size >= FRAME_DECODER_POOL\)/);
	assert.match(body, /this\.frameDecoders\.get\(oldest\)\?\.dispose\(\)/, "the oldest is closed, not dropped");
	assert.match(body, /if \(!\(await decoder\.initialize\(\)\)\) return null;/, "a decoder that cannot open is not pooled");
});

test("cache canvases are pooled and released, never dropped for the collector", () => {
	const clear = methodBody(MEDIA, "clearFrameCache(): void {");
	assert.match(clear, /this\.releaseFrameCanvas\(entry\.image\)/);
	const release = methodBody(MEDIA, "private releaseFrameCanvas(");
	assert.match(release, /this\.spareFrameCanvases\.length < this\.MAX_CACHE_SIZE/, "the spare pool is bounded");
	assert.match(release, /releaseCanvasStore\(image\)/, "beyond the pool the store is freed at once");
	const take = methodBody(MEDIA, "private takeFrameCanvas(");
	assert.match(take, /c\.width === width && c\.height === height/, "a spare is reused only at the same size");
	const releaseStore = MEDIA.slice(MEDIA.indexOf("function releaseCanvasStore("));
	assert.match(releaseStore, /canvas\.width = 0;\s*canvas\.height = 0;/);
});

test("the export decoder frees its canvas on dispose and resize", () => {
	const dispose = methodBody(MEDIA, "  dispose(): void {\n    if (this.input) {");
	assert.match(dispose, /releaseCanvasStore\(this\.reusableCanvas\)/);
	const info = methodBody(MEDIA, "async getFrameInfo(");
	assert.match(info, /releaseCanvasStore\(this\.reusableCanvas\);\s*this\.reusableCanvas = new OffscreenCanvas\(w, h\)/);
	assert.match(info, /timestamp: result\.timestamp, duration: result\.duration/);
});

test("building the export's decoders loads the engine first", () => {
	// The pre-pass runs before the first frame, when a worker page has decoded
	// nothing yet: it threw "MediaBunny not initialized" into the export's
	// try/catch, and the 4K check after f1a0e9b9 (job ad28645b) showed all 690
	// frames on the fallback decoder and none on the one built ahead.
	const body = methodBody(MEDIA, "async createExportDecoder(");
	const load = body.indexOf("if (!this.isAvailable()) {\n      await this.initialize();");
	const ensure = body.indexOf("this.ensureInitialized();");
	assert.ok(load >= 0, "createExportDecoder initializes the engine when needed");
	assert.ok(ensure > load, "and only then insists on it");
	// The pre-pass swallows a failure, so a decoder that cannot open leaves the
	// frame to the fallback rather than failing the export. It is the same one
	// for the video export on either thread and for the drawn spans of a fast
	// export (exportVideoByCopy), and each closes the decoders it is done with.
	const open = methodBody(EXPORT, "private async openExportDecoders(");
	assert.match(open, /try \{\s*await mediaEngine\.createExportDecoder\([\s\S]{0,400}?\} catch \{\}/);
	assert.equal(EXPORT.match(/createExportDecoder\(/g)?.length, 1);
	assert.equal(EXPORT.match(/await this\.openExportDecoders\(project, /g)?.length, 3);
	assert.equal(EXPORT.match(/^\s+closeDecodersBefore\(time\);$/gm)?.length, 3);
});

test("closing the export's decoders closes the fallback decoders too", () => {
	const body = methodBody(MEDIA, "disposeAllExportDecoders(): void {");
	assert.match(body, /this\.disposeFrameDecoders\(\)/);
	const fallback = methodBody(MEDIA, "disposeFrameDecoders(): void {");
	assert.match(fallback, /decoder\.dispose\(\)/);
	assert.match(fallback, /releaseCanvasStore\(canvas\)/, "spare canvases are freed with the decoders");
	assert.match(fallback, /this\.spareFrameCanvases = \[\]/);
	// The export engine already closes its decoders at the end of each export.
	assert.ok((EXPORT.match(/disposeAllExportDecoders\(\)/g) ?? []).length >= 2);
});

test("the export counts which decode path answered each frame", () => {
	assert.match(VIDEO, /private decodePaths = \{ exportDecoder: 0, fallbackDecoder: 0, videoElement: 0 \};/);
	const begin = methodBody(VIDEO, "beginExportDecodeTracking(): void {");
	assert.match(begin, /this\.decodePaths = \{ exportDecoder: 0, fallbackDecoder: 0, videoElement: 0 \};/);
	const stats = methodBody(VIDEO, "getExportDecodeStats(): {");
	assert.match(stats, /paths: \{ \.\.\.this\.decodePaths \}/);
	const bunny = methodBody(VIDEO, "async decodeFrameWithMediaBunny(");
	assert.match(bunny, /this\.decodePaths\.exportDecoder\+\+;\s*return createImageBitmap\(canvas\)/);
	assert.match(bunny, /this\.decodePaths\.fallbackDecoder\+\+;\s*return createImageBitmap\(result\.canvas\)/);
	const element = methodBody(VIDEO, "async decodeFrameWithVideoElement(");
	assert.match(element, /if \(this\.trackExportDecodes\) this\.decodePaths\.videoElement\+\+;/);
	// Reported with the main-thread state on a failed export...
	assert.match(EXPORT, /decode \$\{p\.exportDecoder\} export\/\$\{p\.fallbackDecoder\} fallback\/\$\{p\.videoElement\} element/);
	assert.match(EXPORT, /closed here\$\{decodePathsSummary\(\)\}\]/);
	// ...and in the stats and the job result of a finished one.
	assert.match(AUTOMATION, /decode\?: \{ exportDecoder: number; fallbackDecoder: number; videoElement: number \};/);
	assert.match(AUTOMATION, /\.\.\.\(decodeStats\?\.paths \? \{ decode: decodeStats\.paths \} : \{\}\)/);
	assert.match(RELAY, /\.\.\.\(exported\.stats\?\.decode \? \{ decode: exported\.stats\.decode \} : \{\}\)/);
});
