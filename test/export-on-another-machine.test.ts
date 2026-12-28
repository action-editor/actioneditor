/**
 * An export another machine writes gets the frame rate, the bitrates and the sound chosen in the window.
 * Until 2026-12-27 only its size, format and codec were sent, so an archive preset (MOV with uncompressed
 * sound at 65 Mbps and up) came back with AAC at 192 kbps and the machine's own bitrate.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { bitrateForCappedExport, planVideoExportCap, recommendedVideoBitrateKbps, type VideoExportSettings } from "@actioneditor/core";
import { editorTools } from "../lib/mcp/tools/editor";
import { generationTools } from "../lib/mcp/tools/generation";
import { exportQualityArgs, exportQualityFromArgs } from "../packages/actioneditor-editor/services/export-quality-args";
import { ALL_EXPORT_PRESETS } from "../packages/actioneditor-editor/services/export-presets";
import { resolveVideoFormat } from "../packages/actioneditor-editor/services/mcp-export-ops";
import { spaceExportArgs } from "../packages/actioneditor-editor/services/space-render";

const read = (path: string) => readFileSync(path, "utf8");
const VIDEO_PRESETS = ALL_EXPORT_PRESETS.flatMap(({ id, settings }) => ("audioSettings" in settings ? [{ id, settings }] : []));

test("every preset reaches the other machine with its sound, and with its bitrate where that is the higher one", () => {
	let uncompressed = 0;
	for (const { id, settings } of VIDEO_PRESETS) {
		const got = exportQualityFromArgs(JSON.parse(JSON.stringify(exportQualityArgs(settings))));
		assert.equal(got.frameRate, settings.frameRate, id);
		const own = recommendedVideoBitrateKbps(settings.width, settings.height, settings.frameRate);
		assert.equal(got.bitrate ?? own, Math.max(settings.bitrate, own), id);
		if (settings.audioSettings.format === "wav") {
			uncompressed++;
			assert.deepEqual(got.sound, { format: "wav", bitDepth: settings.audioSettings.bitDepth }, id);
		} else assert.deepEqual(got.sound, { bitrate: settings.audioSettings.bitrate }, id);
	}
	assert.ok(uncompressed >= 2, "the archive presets are among them");
});

/** What a render tool takes for an argument: its possible values, when it lists them. */
const taken = (name: string) => {
	const tool = [...generationTools, ...editorTools].find((t) => t.name === name);
	return (tool?.inputSchema as { properties: Record<string, { enum?: unknown[] }> }).properties;
};

test("the job carries them all the way: the window, the route, the tool and the page that renders", () => {
	const toolbar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.equal(toolbar.match(/\.\.\.exportQualityArgs\(settings\)/g)?.length, 2, "an export sent now, and one kept for later");
	const route = read("app/api/editor/export/offload/route.ts");
	for (const name of ["codec", "frameRate", "videoBitrate", "audioBitrate", "uncompressedSoundBits"]) {
		assert.ok(route.includes(`args.${name} = `), `${name} is sent on`);
	}
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /exportWithFallback\(width, height, \{\s*format,\s*codec,\s*\.\.\.exportQualityFromArgs\(args\),/);
	assert.match(read("packages/actioneditor-editor/services/mcp-export-ops.ts"), /chosen = exportQualityFromArgs\(args\);[\s\S]*exportWithFallback\(width, height, \{\s*format,\s*codec,\s*\.\.\.chosen,/);
});

test("both render tools take every preset as it is sent, also one that names ProRes", () => {
	const prores = { ...(VIDEO_PRESETS[0].settings as VideoExportSettings), format: "mov", codec: "prores" } as const;
	for (const { id, settings } of [...VIDEO_PRESETS, { id: "a saved ProRes preset", settings: prores }]) {
		for (const [tool, args] of [
			["template_render_video", { format: settings.format, width: settings.width, height: settings.height, ...exportQualityArgs(settings) }],
			// To the person's own Space, or the desktop app.
			["editor_export_video", spaceExportArgs(settings)],
		] as const) {
			const takes = taken(tool);
			for (const [name, value] of Object.entries(args)) {
				assert.ok(takes[name], `${tool} has no ${name} (${id})`);
				if (takes[name].enum && name !== "fastExport") assert.ok(takes[name].enum.includes(value), `${tool} does not take ${name}: ${value} (${id})`);
			}
			assert.deepEqual(exportQualityFromArgs(args), exportQualityFromArgs(exportQualityArgs(settings)), id);
			assert.deepEqual(resolveVideoFormat(args), { format: settings.format, codec: exportQualityArgs(settings).codec }, id);
		}
	}
	assert.equal(exportQualityArgs(prores).codec, "h264");
});

test("a long timeline gets the bitrate there that it gets here", () => {
	// lib/render/export-strategy.ts plans the size before the engine does, and hands it that size and this bitrate.
	assert.match(read("lib/render/export-strategy.ts"), /bitrateForCappedExport\(opts\.bitrate, plan\.requested, \{ width, height, frameRate \}\)/);
	let held = 0;
	for (const { id, settings } of VIDEO_PRESETS) {
		const written = planVideoExportCap({ ...settings, durationSec: 600 });
		const chosen = exportQualityFromArgs(exportQualityArgs(settings)).bitrate;
		if (!chosen) continue;
		const here = written.capped ? bitrateForCappedExport(settings.bitrate, settings, written) : settings.bitrate;
		const there = bitrateForCappedExport(chosen, settings, written);
		assert.equal(there, here, id);
		assert.equal(planVideoExportCap({ ...written, codec: settings.codec, durationSec: 600 }).capped, false, `${id} is not held twice`);
		if (written.capped) held++;
	}
	assert.ok(held >= 2, "some presets are larger than a long timeline is written");
});

test("nothing sent is the machine's own choice, and nonsense is left out", () => {
	assert.deepEqual(exportQualityFromArgs({ templateId: "t" }), {});
	assert.deepEqual(exportQualityFromArgs({ frameRate: 0, videoBitrate: -5, audioBitrate: "256", uncompressedSoundBits: 8 }), {});
	assert.deepEqual(exportQualityFromArgs({ frameRate: 29.97 }), { frameRate: 29.97 });
	assert.deepEqual(exportQualityFromArgs({ videoBitrate: 9e9 }), { bitrate: 200_000 });
	for (const bitDepth of [16, 24, 32]) assert.deepEqual(exportQualityFromArgs({ uncompressedSoundBits: bitDepth }), { sound: { format: "wav", bitDepth } });
});
