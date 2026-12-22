/**
 * The GIF export and the unified export request.
 *
 * The engine itself needs a canvas and WebCodecs, so what is worth pinning at
 * this level is the arithmetic and the plumbing: the 15-second clamp both the
 * dialog and MCP call, the filename/activity mapping that decides what the
 * complete modal previews and what the Devices panel claims is running, and the
 * source-level wiring that a still, a GIF, audio and video all reach the engine
 * and the SAME size helper.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	clampGifExportRange,
	DEFAULT_GIF_SETTINGS,
	GIF_FRAME_RATE_OPTIONS,
	GIF_SIZE_WARNING_LONG_EDGE,
	MAX_GIF_DURATION_SECONDS,
} from "../packages/actioneditor-core/src/export/types";
import {
	exportRequestActivity,
	exportRequestExtension,
	isImageExport,
	type ExportRequest,
} from "../packages/actioneditor-editor/editor/export-request";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// ── The 15-second clamp ──────────────────────────────────────────────────────

test("a range inside both the timeline and the cap is left alone", () => {
	const r = clampGifExportRange(2, 7, 60);
	assert.deepEqual(r, { startTime: 2, endTime: 7 });
});

test("a minute of GIF is cut to the cap, not refused", () => {
	const r = clampGifExportRange(0, 60, 120);
	assert.equal(r.endTime - r.startTime, MAX_GIF_DURATION_SECONDS);
});

test("asking for 0-60s of a 20s timeline yields 0-15s, not an empty range", () => {
	// Order matters here: capping the length before clamping to the timeline
	// would give 0-15 too, but clamping the END first and then capping gives
	// 0-20 → 0-15. Getting it backwards produced end <= start on short projects.
	const r = clampGifExportRange(0, 60, 20);
	assert.deepEqual(r, { startTime: 0, endTime: 15 });
});

test("a start past the end of the timeline backs up instead of inverting", () => {
	const r = clampGifExportRange(500, 520, 60);
	assert.ok(r.endTime > r.startTime);
	assert.ok(r.endTime <= 60);
	assert.equal(r.endTime - r.startTime, 15);
});

test("an end at or before the start is opened out to a usable loop", () => {
	const r = clampGifExportRange(10, 10, 60);
	assert.ok(r.endTime > r.startTime);
	const backwards = clampGifExportRange(10, 4, 60);
	assert.ok(backwards.endTime > backwards.startTime);
});

test("a timeline with no duration yet still produces a clamped range", () => {
	for (const duration of [0, -1, Number.NaN]) {
		const r = clampGifExportRange(0, 60, duration);
		assert.equal(r.startTime, 0);
		assert.equal(r.endTime, MAX_GIF_DURATION_SECONDS, String(duration));
	}
});

test("garbage times fall back rather than producing NaN bounds", () => {
	const r = clampGifExportRange(Number.NaN, Number.NaN, 60);
	assert.ok(Number.isFinite(r.startTime));
	assert.ok(Number.isFinite(r.endTime));
	assert.ok(r.endTime > r.startTime);
});

test("the defaults are a short, silent, looping GIF", () => {
	assert.ok(DEFAULT_GIF_SETTINGS.loop);
	assert.ok(
		DEFAULT_GIF_SETTINGS.endTime - DEFAULT_GIF_SETTINGS.startTime <=
			MAX_GIF_DURATION_SECONDS,
	);
	assert.ok(GIF_FRAME_RATE_OPTIONS.includes(DEFAULT_GIF_SETTINGS.frameRate as 12));
	// The warning threshold has to be reachable, or the dialog never shows it.
	assert.ok(GIF_SIZE_WARNING_LONG_EDGE > 0);
	assert.ok(GIF_SIZE_WARNING_LONG_EDGE < 3840);
});

// ── The request union ────────────────────────────────────────────────────────

/** Only `format` is read by the helpers under test, so the rest is noise. */
const video = (format: "mp4" | "webm" | "mov"): ExportRequest =>
	({
		kind: "video",
		prepareSources: true,
		settings: { format },
	}) as unknown as ExportRequest;

test("every kind maps to the extension its bytes actually are", () => {
	assert.equal(
		exportRequestExtension({
			kind: "video",
			prepareSources: true,
			settings: { format: "webm" } as never,
		}),
		"webm",
	);
	assert.equal(
		exportRequestExtension({
			kind: "video",
			prepareSources: true,
			settings: { format: "mov" } as never,
		}),
		"mov",
	);
	assert.equal(
		exportRequestExtension({
			kind: "audio",
			prepareSources: false,
			settings: { format: "wav" } as never,
		}),
		"wav",
	);
	assert.equal(
		exportRequestExtension({
			kind: "image",
			prepareSources: false,
			time: 0,
			settings: { format: "png" } as never,
		}),
		"png",
	);
	// A GIF is not the legacy "gif" video preset, which wrote WebM VP9.
	assert.equal(
		exportRequestExtension({
			kind: "gif",
			prepareSources: false,
			settings: DEFAULT_GIF_SETTINGS,
		}),
		"gif",
	);
	assert.equal(exportRequestExtension(video("mp4")), "mp4");
});

test("the activity label names the kind, so a still is not 'Rendering a video'", () => {
	const labels = new Set(
		(
			[
				{ kind: "video", prepareSources: true, settings: {} },
				{ kind: "audio", prepareSources: false, settings: {} },
				{ kind: "image", prepareSources: false, time: 0, settings: {} },
				{ kind: "gif", prepareSources: false, settings: {} },
			] as unknown as ExportRequest[]
		).map(exportRequestActivity),
	);
	assert.equal(labels.size, 4, "each kind reports a distinct activity");
	assert.ok(!labels.has(""));
});

test("stills and GIFs are the ones the complete modal previews as images", () => {
	assert.equal(
		isImageExport({
			kind: "image",
			prepareSources: false,
			time: 0,
			settings: {} as never,
		}),
		true,
	);
	assert.equal(
		isImageExport({
			kind: "gif",
			prepareSources: false,
			settings: {} as never,
		}),
		true,
	);
	assert.equal(isImageExport(video("mp4")), false);
});

// ── Wiring the four kinds actually reach ─────────────────────────────────────

test("the engine exposes a still and a GIF export, not just video and audio", () => {
	const engine = read("packages/actioneditor-core/src/export/export-engine.ts");
	for (const method of [
		"exportVideo",
		"exportAudio",
		"exportFrame",
		"exportGif",
	]) {
		assert.match(
			engine,
			new RegExp(`\\b${method}\\s*\\(`),
			`ExportEngine.${method} must exist — the toolbar dispatches to it by kind`,
		);
	}
	assert.match(
		engine,
		/gifenc/,
		"GIF bytes come from gifenc; a WebM in a .gif file is the bug this replaced",
	);
});

test("the toolbar runs all four kinds through the same upload path", () => {
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	// One helper does destination check + upload + complete modal. Four copies of
	// it is how a still ends up downloaded but never filed.
	const calls = toolbar.match(/finishCloudExport\(/g) ?? [];
	assert.ok(
		calls.length >= 4,
		`every export kind must finish through finishCloudExport (found ${calls.length})`,
	);
	assert.match(toolbar, /engine\.exportGif\(/);
	assert.match(toolbar, /engine\.exportFrame\(/);
	assert.match(toolbar, /engine\.exportAudio\(/);
});

test("the dialog and the MCP tools size through the one helper", () => {
	const dialog = read("packages/actioneditor-editor/editor/ExportDialog.tsx");
	const mcp = read("packages/actioneditor-editor/services/mcp-export-ops.ts");
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const editorOps = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");

	assert.match(dialog, /resolveExportDimensions/);
	assert.match(mcp, /resolveExportDimensions/);
	// The still and video relay handlers had their own sizing, which is how
	// `width: 1000` squashed a 16:9 frame to 1000x1080.
	assert.match(relay, /resolveSizeArgs/);
	assert.match(editorOps, /resolveSizeArgs/);
	assert.doesNotMatch(
		relay,
		/quality:\s*90,/,
		"JPEG quality must come from the caller, not a hardcoded 90",
	);
});

test("extend-trim is reachable, not just implemented", () => {
	// `planExtendTrim` and `rematerializeForTrim` both shipped once with no
	// caller: the planner existed, the runner existed, and dragging a sharpened
	// clip still stopped dead at its window. Pin the call sites, not the code.
	const timeline = read("packages/actioneditor-editor/editor/Timeline.tsx");
	assert.match(
		timeline,
		/planClipExtendTrim\(/,
		"the timeline drag must ask whether a trim escapes the prepared window",
	);
	assert.match(
		timeline,
		/runClipExtendTrim\(/,
		"and must be able to act on the answer",
	);

	const editorOps = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(
		editorOps,
		/planClipExtendTrim\(/,
		"an agent trimming past the window must get told, not silently clamped",
	);
	assert.match(editorOps, /needsExtend/);

	const runner = read("packages/actioneditor-editor/services/extend-trim.ts");
	assert.match(runner, /rematerializeForTrim/);
});

test("identity only survives a replace that is the same asset", () => {
	// Carrying `sourceLineage` across an arbitrary "Replace asset" leaves the new
	// footage pointing at a parent it did not come from, and the export scan
	// trusts lineage — so it would skip an upscale the new footage needs.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(
		store,
		/const sameAsset = options\?\.relink === true/,
		"inheriting identity must be opt-in",
	);
	assert.doesNotMatch(
		store,
		/\?\?\s*previous\?\.sourceLineage\b(?![\s\S]{0,40}sameAsset)/,
		"lineage must not fall back to the previous item unconditionally",
	);

	// The relink paths are the ones allowed to inherit.
	const relinks = store.match(/relink:\s*true/g) ?? [];
	assert.ok(
		relinks.length >= 2,
		`both file-handle relink paths must claim same-asset (found ${relinks.length})`,
	);
	const assets = read(
		"packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx",
	);
	assert.match(assets, /relink: true/, "folder rescan is a relink");
	// ...and the user-picked Replace is not.
	assert.doesNotMatch(
		read("packages/actioneditor-editor/editor/InspectorPanel.tsx"),
		/replaceMediaAsset\([^)]*relink/,
		"Replace asset picks different footage and must not inherit lineage",
	);
});

test("every offered audio format encodes to what its extension claims", () => {
	// aac/flac/ogg used to fall through to `encodeWav`, so picking AAC produced
	// WAV bytes in a `.aac` file. Both the dialog and `editor_export_audio`
	// advertise these, so each needs its own container.
	const engine = read("packages/actioneditor-core/src/export/export-engine.ts");
	for (const [format, container] of [
		["mp3", "Mp3OutputFormat"],
		["aac", "AdtsOutputFormat"],
		["flac", "FlacOutputFormat"],
		["ogg", "OggOutputFormat"],
	]) {
		assert.match(
			engine,
			new RegExp(`case "${format}":\\s*\\n\\s*outputFormat = new ${container}\\(\\)`),
			`${format} must encode through ${container}`,
		);
	}
	// And a browser that cannot encode the pick must say so, not mislabel MP3.
	assert.doesNotMatch(engine, /codec: audioCodec \|\| "mp3"/);
});

test("the size picker and the encoder read the same ceiling", () => {
	// The engine used to carry its own 1920/1080/120 literals, so the dialog
	// could offer 4K while the encoder quietly wrote 1080p.
	const size = read("packages/actioneditor-core/src/export/export-size.ts");
	assert.match(
		size,
		/export function planVideoExportCap[\s\S]*?applyVideoExportCaps\(/,
		"the plan is the picker's own clamp, not a second copy of it",
	);
	const engine = read("packages/actioneditor-core/src/export/export-engine.ts");
	assert.match(engine, /planVideoExportCap\(/);
	assert.doesNotMatch(
		engine,
		/isMemoryIntensiveCodec/,
		"the inline cap arithmetic must be gone, not duplicated",
	);
	const dialog = read("packages/actioneditor-editor/editor/ExportDialog.tsx");
	assert.match(dialog, /videoExportCaps\(/);
	assert.match(dialog, /caps=\{caps\}/, "the video size picker receives them");
	// Before the export: the line above Start Export plans the same way.
	assert.match(dialog, /planVideoExportCap\(/);
	assert.match(dialog, /data-export-plan/);
	// MCP reports the size it actually wrote, not the one that was asked for:
	// both video tools plan first and describe the file through one helper.
	const mcp = read("packages/actioneditor-editor/services/mcp-export-ops.ts");
	assert.match(mcp, /planProjectVideoExport\(/);
	assert.match(mcp, /renderedVideoFields\(/);
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(relay, /renderedVideoFields\(/);
	const fields = read("lib/render/video-fields.ts");
	assert.match(fields, /cappedReason/);
	assert.match(fields, /cappedFrom/);
	const strategy = read("lib/render/export-strategy.ts");
	assert.match(strategy, /planProjectVideoExport\(/);
	assert.match(strategy, /effectiveWidth: output\?\.width/, "the size is the engine's, not the request's");
	assert.match(read("lib/editor/automation.ts"), /output = exportResult\.output/);
	// After the export: the complete modal says when the file is not the pick.
	const modal = read("packages/actioneditor-editor/editor/ExportCompleteModal.tsx");
	assert.match(modal, /videoReducedNotice\(/);
	assert.match(modal, /data-export-reduced/);
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(toolbar, /written=\{completeExport\.written\}/);
	assert.match(
		toolbar,
		/planVideoExportCap\(/,
		"the one-click row names the size it will write",
	);
});

test("the complete modal previews an image instead of a dead audio transport", () => {
	const modal = read("packages/actioneditor-editor/editor/ExportCompleteModal.tsx");
	assert.match(modal, /kind === "image"/);
	assert.match(modal, /<img/);
	// Review / social copy transcribes the upload, which a still cannot provide.
	assert.match(modal, /const video = kind === "video"/);
});
