import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Quality defaults the editor's MCP runtime enforces, rather than describes.
 *
 * A small model passes `fontSize: 24` on a 4K canvas, takes the 256px portrait
 * for a keeper, sends editor_ai_scene a tier name it does not list, and saves
 * a preview it never looked at. Each rule is pure in lib/mcp/quality-defaults.ts
 * (or lib/mcp/workflow.ts for the hint) so it is tested here; the handlers that
 * apply it run in the editor tab, so their wiring is checked from source.
 */

import {
	CAPTION_MIN_PCT,
	captionFontSize,
	DEFAULT_PRESET_ID,
	getPreset,
	STYLE_PRESETS,
} from "../lib/mcp/presets";
import {
	aiSceneQuality,
	canvasSummary,
	captionFontSizeFloor,
	defaultCaptionFontSize,
	PORTRAIT_DEFAULT_QUALITY,
	portraitQuality,
	presetForCanvas,
	resolveCaptionFontSize,
} from "../lib/mcp/quality-defaults";
import { RESOLUTION_SHORT_SIDE, resolveVideoFormat } from "../lib/mcp/video-format";
import {
	enrichToolResult,
	layoutCheckQuestion,
	nextStepAfterEditorEdit,
	nextStepAfterRenderPreview,
} from "../lib/mcp/workflow";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

/** One exported function's source, up to the next top-level export. */
function exportedFn(src: string, name: string): string {
	const start = src.search(new RegExp(`export (async )?function ${name}\\(`));
	assert.ok(start >= 0, `${name} is exported`);
	const next = src.indexOf("\nexport ", start + 1);
	return src.slice(start, next > 0 ? next : undefined);
}

const PORTRAIT_4K = { width: 2160, height: 3840 };
const PORTRAIT_1080 = { width: 1080, height: 1920 };

async function main() {
	// ── caption size floor ────────────────────────────────────────────────────

	// The default is the one the handlers always used: ~4.4% of the short side.
	assert.equal(defaultCaptionFontSize(1080, 1920), 48);
	assert.equal(defaultCaptionFontSize(2160, 3840), 96);
	assert.equal(defaultCaptionFontSize(3840, 2160), 96, "landscape uses the short side too");
	assert.equal(defaultCaptionFontSize(1440, 2560), 64);
	assert.equal(defaultCaptionFontSize(100, 100), 28, "tiny canvases keep the 28px floor");
	assert.equal(captionFontSizeFloor(2160, 3840), CAPTION_MIN_PCT * 2160);

	{
		const out = resolveCaptionFontSize(24, PORTRAIT_4K);
		assert.equal(out.fontSize, 96, "24px on 4K becomes the resolution-aware default");
		assert.equal(out.corrected?.from, 24);
		assert.equal(out.corrected?.to, 96);
		assert.match(out.corrected?.reason ?? "", /24px/);
		assert.match(out.corrected?.reason ?? "", /4%/);
		assert.match(out.corrected?.reason ?? "", /2160px short side/);
		assert.match(out.corrected?.reason ?? "", /96px/);
		assert.deepEqual(Object.keys(out.corrected ?? {}).sort(), ["from", "reason", "to"]);
	}
	assert.deepEqual(
		resolveCaptionFontSize(24, { width: 3840, height: 2160 }).fontSize,
		96,
		"a landscape 4K canvas is judged on its short side",
	);
	{
		const omitted = resolveCaptionFontSize(undefined, PORTRAIT_4K);
		assert.deepEqual(omitted, { fontSize: 96 }, "omitted keeps today's default, nothing to report");
		assert.deepEqual(resolveCaptionFontSize(null, PORTRAIT_1080), { fontSize: 48 });
		assert.deepEqual(resolveCaptionFontSize("big", PORTRAIT_1080), { fontSize: 48 });
		assert.deepEqual(resolveCaptionFontSize(Number.NaN, PORTRAIT_1080), { fontSize: 48 });
	}
	// At or above the floor the caller's size stands, rounded to whole pixels.
	assert.deepEqual(resolveCaptionFontSize(120, PORTRAIT_4K), { fontSize: 120 });
	assert.deepEqual(resolveCaptionFontSize(60.6, PORTRAIT_1080), { fontSize: 61 });
	// The floor is 4% of the short side in whole pixels: 86 at 4K, 43 at 1080p.
	assert.deepEqual(resolveCaptionFontSize(86, PORTRAIT_4K), { fontSize: 86 });
	assert.equal(resolveCaptionFontSize(85, PORTRAIT_4K).corrected?.to, 96);
	assert.deepEqual(resolveCaptionFontSize(43, PORTRAIT_1080), { fontSize: 43 });
	assert.equal(resolveCaptionFontSize(42, PORTRAIT_1080).corrected?.to, 48);
	// A numeric string is the caller's number (an undeclared fontSize is not coerced).
	assert.equal(resolveCaptionFontSize("24", PORTRAIT_4K).corrected?.from, 24);
	assert.deepEqual(resolveCaptionFontSize("60", PORTRAIT_1080), { fontSize: 60 });
	// Zero and negative sizes render nothing; they are corrected, not kept.
	assert.equal(resolveCaptionFontSize(0, PORTRAIT_1080).fontSize, 48);
	assert.equal(resolveCaptionFontSize(-12, PORTRAIT_1080).corrected?.from, -12);

	// The replacement always clears the floor on every resolution tier.
	for (const short of Object.values(RESOLUTION_SHORT_SIDE)) {
		const canvas = { width: short, height: Math.round((short * 16) / 9) };
		assert.ok(
			defaultCaptionFontSize(canvas.width, canvas.height) >=
				captionFontSizeFloor(canvas.width, canvas.height),
			`the default clears the floor at ${short}px`,
		);
	}

	// ── presets ──────────────────────────────────────────────────────────────

	assert.equal(getPreset().id, DEFAULT_PRESET_ID);
	assert.equal(getPreset().id, "shorts");
	assert.equal(getPreset("  TikTok-Talking-Head ").id, "tiktok-talking-head");
	assert.equal(getPreset("no-such-preset").id, "shorts", "an unknown id falls back to the default");
	assert.equal(getPreset(null).id, "shorts");
	assert.equal(captionFontSize(getPreset(), PORTRAIT_4K), 95, "0.044 of 2160");
	assert.equal(captionFontSize(getPreset("tiktok-talking-head"), PORTRAIT_1080), 54);
	assert.equal(
		captionFontSize(getPreset("youtube-landscape"), { width: 3840, height: 2160 }),
		86,
		"short side, not width",
	);
	// No preset's own caption size trips the floor, on any tier.
	for (const preset of STYLE_PRESETS) {
		assert.ok(preset.captions.sizePct >= CAPTION_MIN_PCT, `${preset.id} sizePct`);
		for (const short of Object.values(RESOLUTION_SHORT_SIDE)) {
			const canvas = { width: short, height: short * 2 };
			const size = captionFontSize(preset, canvas);
			assert.equal(
				resolveCaptionFontSize(size, canvas).corrected,
				undefined,
				`${preset.id} at ${short}px (${size}px) is not corrected`,
			);
		}
	}

	// ── canvas summary ───────────────────────────────────────────────────────

	assert.deepEqual(canvasSummary(2160, 3840), {
		ratio: "9:16",
		width: 2160,
		height: 3840,
		resolution: "4k",
	});
	assert.deepEqual(canvasSummary(1080, 1350), {
		ratio: "4:5",
		width: 1080,
		height: 1350,
		resolution: "1080p",
	});
	assert.equal(canvasSummary(3840, 2160).ratio, "16:9");
	assert.deepEqual(canvasSummary(1000, 1000), {
		ratio: "1:1",
		width: 1000,
		height: 1000,
		resolution: "custom",
	});
	{
		// editor_begin / template_author pass the resolver's answer; editor_open
		// names the loaded pixels. Both must agree on the same canvas.
		const asked = resolveVideoFormat({ ratio: "9:16", resolution: "1080p" });
		assert.deepEqual(canvasSummary(asked.width, asked.height, asked), {
			ratio: "9:16",
			width: 1080,
			height: 1920,
			resolution: "1080p",
		});
		assert.deepEqual(
			canvasSummary(asked.width, asked.height, asked),
			canvasSummary(asked.width, asked.height),
		);
		const pixels = resolveVideoFormat({ width: 1366, height: 768 });
		assert.deepEqual(canvasSummary(1366, 768, pixels), canvasSummary(1366, 768));
		assert.equal(canvasSummary(1366, 768).resolution, "custom");
		assert.equal(
			canvasSummary(1080, 1080, asked).ratio,
			"1:1",
			"a decision for other pixels is ignored",
		);
	}

	// ── talking portrait tier ────────────────────────────────────────────────

	assert.equal(PORTRAIT_DEFAULT_QUALITY, "quality");
	assert.equal(portraitQuality(undefined), "quality", "a talking clip defaults to 512px");
	assert.equal(portraitQuality("quality"), "quality");
	assert.equal(portraitQuality("preview"), "preview", "256px stays opt-in");
	assert.equal(portraitQuality(" Preview "), "preview");
	assert.equal(portraitQuality("high"), "quality");
	assert.equal(portraitQuality(42), "quality");

	// ── editor_ai_scene sampler tier ─────────────────────────────────────────

	assert.equal(aiSceneQuality("draft"), "draft");
	assert.equal(aiSceneQuality("standard"), "standard");
	assert.equal(aiSceneQuality("final"), "final");
	assert.equal(aiSceneQuality("fast"), "draft", "fast is the old name for draft");
	assert.equal(aiSceneQuality("full"), "standard", "full is the old name for standard");
	assert.equal(aiSceneQuality(" FULL "), "standard");
	assert.equal(aiSceneQuality("Final"), "final");
	assert.equal(aiSceneQuality(undefined), undefined, "omitted leaves the tier to the worker");
	assert.equal(aiSceneQuality("ultra"), undefined);
	assert.equal(aiSceneQuality("constructor"), undefined, "no prototype keys");
	assert.equal(aiSceneQuality(3), undefined);
	{
		// The tiers every layer below parses (the API's parseSceneQuality) and
		// the worker maps to steps.
		const { parseSceneQuality } = await import("../lib/ai-content/chain");
		for (const raw of ["draft", "standard", "final", "fast", "full"]) {
			const tier = aiSceneQuality(raw);
			assert.ok(tier && parseSceneQuality(tier) === tier, `${raw} reaches the API as ${tier}`);
		}
		const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
		assert.match(nodes, /if q in \("fast", "draft", "motion"\):\n\t\treturn 12/);
		assert.match(nodes, /if q in \("final", "best", "max"\):\n\t\treturn 30/);
	}
	{
		const server = read("lib/mcp/ai-scene-server.ts");
		assert.match(server, /return aiSceneQuality\(args\.quality\);/);
		assert.doesNotMatch(server, /args\.quality === "fast"/, "the server no longer drops draft|standard|final");
		assert.equal((server.match(/quality: qualityOf\(args\)/g) ?? []).length, 4, "every server path forwards it");

		const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
		const aiScene = exportedFn(ops, "editorAiScene");
		assert.match(aiScene, /const quality = aiSceneQuality\(args\.quality\);/);
		assert.match(
			aiScene,
			/generate\.generateAiSceneHop\(\{[^}]*\.\.\.\(quality \? \{ quality \} : \{\}\),\n\t+\}\);/,
			"the browser path forwards the tier to the hop",
		);

		const generate = read("packages/actioneditor-editor/services/ai-scene-generate.ts");
		assert.match(generate, /\.\.\.bodyForHop\(scene, segment, index\),\n\t+\.\.\.\(opts\.quality \? \{ quality: opts\.quality \} : \{\}\),/);
		assert.match(generate, /quality: opts\.quality,\n\t+\}\);/, "earlier hops it starts get the same tier");
	}

	// ── nextStep after a preview: an optional vision layout check ───────────

	const imageUrl = "https://cdn.example.com/editor-preview-1000ms.jpg";
	{
		const step = nextStepAfterRenderPreview(imageUrl);
		// Save stays primary: the check costs a vision ask (a Free credit), so
		// it is the alternative a careful model takes on a frame it doubts.
		assert.equal(step.tool, "editor_save_template");
		assert.equal(step.workflow, "editor-authoring");
		assert.match(step.label, /optional layout check/i, "the check is offered, not imposed");
		const check = step.alternatives?.[0];
		assert.equal(check?.tool, "media_understand", "the layout check is one call away");
		assert.deepEqual(check?.args, {
			images: [imageUrl],
			mode: "ask",
			question:
				"Is any text cut off by the frame edge? Is any text inside the top 12% or bottom 18% of the frame? Is the caption readable against its background? Answer each yes/no with a one-line reason.",
		});
		// Suggested args must be real media_understand parameters.
		const schema = read("lib/mcp/tools/media-understand.ts");
		for (const key of Object.keys(check?.args ?? {})) {
			assert.match(schema, new RegExp(`\\n\\t+${key}: \\{`), `media_understand takes ${key}`);
		}
	}
	assert.equal(layoutCheckQuestion(), layoutCheckQuestion(getPreset("shorts")));
	{
		const shorts = getPreset("shorts").safeArea;
		assert.match(
			layoutCheckQuestion(),
			new RegExp(`top ${Math.round(shorts.top * 100)}% or bottom ${Math.round(shorts.bottom * 100)}%`),
			"the numbers come from the preset",
		);
	}
	// The safe area follows the canvas shape; 9:16 is the house default (shorts).
	const question = (opts: Parameters<typeof nextStepAfterRenderPreview>[1]) =>
		String(nextStepAfterRenderPreview(imageUrl, opts).alternatives?.[0]?.args?.question);
	assert.match(question({ width: 2160, height: 3840 }), /top 12% or bottom 18%/);
	assert.match(question({ width: 3840, height: 2160 }), /top 5% or bottom 10%/);
	assert.match(question({ width: 2160, height: 2700 }), /top 5% or bottom 12%/);
	assert.match(question({ preset: "tiktok-talking-head" }), /top 12% or bottom 20%/);
	assert.equal(presetForCanvas(2160, 3840).id, "shorts");
	assert.equal(presetForCanvas(3840, 2160).id, "youtube-landscape");
	assert.equal(presetForCanvas(2160, 2160).id, "square-feed");
	assert.equal(presetForCanvas(1440, 1080).id, "shorts", "a shape no preset covers falls back to the default");
	assert.equal(presetForCanvas().id, "shorts");

	// Nothing a vision model can fetch: the save stays the next step.
	assert.equal(nextStepAfterRenderPreview().tool, "editor_save_template");
	assert.equal(nextStepAfterRenderPreview("blob:https://x/1").tool, "editor_save_template");
	assert.equal(nextStepAfterEditorEdit("editor_render_preview", { ok: true })?.tool, "editor_save_template");

	// Wired where every browser result is enriched (relay → enrichToolResult).
	{
		const out = enrichToolResult("editor_render_preview", {
			ok: true,
			imageUrl,
			time: 2,
			width: 3840,
			height: 2160,
			format: "jpg",
			captionsHidden: false,
		});
		const next = out.nextStep as {
			tool: string;
			alternatives: Array<{ tool: string; args: { images: string[]; question: string } }>;
		};
		assert.equal(next.tool, "editor_save_template");
		const check = next.alternatives[0];
		assert.equal(check.tool, "media_understand");
		assert.deepEqual(check.args.images, [imageUrl]);
		assert.match(check.args.question, /top 5% or bottom 10%/, "a 16:9 preview is checked against the landscape safe area");
	}

	// ── handler wiring (browser) ─────────────────────────────────────────────

	{
		const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
		assert.doesNotMatch(ops, /function defaultCaptionFontSize/, "one copy of the default, in quality-defaults");
		assert.doesNotMatch(
			read("packages/actioneditor-editor/services/caption-generation.ts"),
			/function defaultCaptionFontSize/,
		);
		for (const name of ["editorAddCaptions", "editorCaptionsFromAudio", "editorAddVoiceover"]) {
			const body = exportedFn(ops, name);
			assert.match(body, /resolveCaptionFontSize\(args\.fontSize,/, `${name} applies the floor`);
			assert.match(body, /fontSizeCorrected/, `${name} reports a correction`);
			assert.doesNotMatch(body, /num\(args\.fontSize/, `${name} no longer takes any number`);
		}
		const fromAudio = exportedFn(ops, "editorCaptionsFromAudio");
		assert.equal(
			(fromAudio.match(/\.\.\.corrected/g) ?? []).length,
			4,
			"reused transcript, in-tab Whisper, the person's own Space and the cloud fallback all report it",
		);

		assert.match(exportedFn(ops, "editorBegin"), /canvas: canvasSummary\(width, height, format\),/);
		assert.match(exportedFn(ops, "editorOpen"), /canvas: canvasSummary\(width, height\),/);
		assert.match(
			read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"),
			/canvas: canvasSummary\(result\.width, result\.height, format\),/,
			"template_author reports the canvas it authored on",
		);

		const portrait = exportedFn(ops, "editorGeneratePortrait");
		assert.match(portrait, /const quality = portraitQuality\(args\.quality\);/);
		assert.doesNotMatch(portrait, /str\(args\.quality, "preview"\)/);
		assert.match(portrait, /\n\t\tquality,\n/, "the result states the tier used");
	}

	console.log("mcp-quality-defaults tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
