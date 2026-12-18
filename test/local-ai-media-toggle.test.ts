/**
 * The local AI media toggles: they live on the browser AI preference, default
 * on, normalise, and the gate turns them into tab / box / plate.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultBrowserAiPreference, normalizeBrowserAiPreference } from "../lib/browser-ai/browser-ai-preference";
import { localMediaDecision, localMediaEnabled } from "../lib/browser-ai/local-media-gate";
import { GB } from "../lib/browser-ai/types";
import { aiModelTools } from "../lib/mcp/tools/ai-models";

const device = { isMobile: false, ramBudgetBytes: 6 * GB };
const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

test("the preference carries localImages / localVideos, on by default, normalised", () => {
	const pref = defaultBrowserAiPreference(device);
	assert.equal(pref.localImages, "on");
	assert.equal(pref.localVideos, "on");
	const stored = normalizeBrowserAiPreference({ localImages: "off", localVideos: "nonsense" }, device);
	assert.equal(stored?.localImages, "off");
	assert.equal(stored?.localVideos, "on", "an unknown value falls back to on");
	assert.equal(normalizeBrowserAiPreference({}, device)?.localImages, "on");
	assert.equal(localMediaEnabled(null, "ai_image"), true, "no preference yet counts as on");
	assert.equal(localMediaEnabled({ localImages: "off", localVideos: "on" }, "ai_image"), false);
	assert.equal(localMediaEnabled({ localImages: "off", localVideos: "on" }, "ai_video"), true);
});

test("videos: off → plate; on with WebGPU → tab; on without WebGPU → plate with a note", () => {
	const off = { localImages: "off" as const, localVideos: "off" as const };
	const on = { localImages: "on" as const, localVideos: "on" as const };
	assert.deepEqual(localMediaDecision({ slot: "ai_video", pref: off, hasWebGPU: true, signedIn: false, boxUp: false }), {
		run: "plate",
		note: "Turn on local AI videos, or sign in for cloud videos.",
	});
	assert.equal(localMediaDecision({ slot: "ai_video", pref: off, hasWebGPU: true, signedIn: true, boxUp: false }).run, "plate");
	assert.deepEqual(localMediaDecision({ slot: "ai_video", pref: on, hasWebGPU: true, signedIn: false, boxUp: false }), { run: "tab" });
	const noGpu = localMediaDecision({ slot: "ai_video", pref: on, hasWebGPU: false, signedIn: false, boxUp: false });
	assert.equal(noGpu.run, "plate");
	assert.match(noGpu.note ?? "", /WebGPU/);
	assert.match(noGpu.note ?? "", /sign in for cloud videos/);
	assert.deepEqual(localMediaDecision({ slot: "ai_video", pref: on, hasWebGPU: true, signedIn: true, boxUp: true }), { run: "box" });
	assert.deepEqual(localMediaDecision({ slot: "ai_video", pref: on, hasWebGPU: true, signedIn: true, boxUp: true, forceLocal: true }), { run: "tab" }, "this device can still be asked for a video");
	assert.equal(localMediaDecision({ slot: "ai_video", pref: on, hasWebGPU: false, signedIn: true, boxUp: false }).run, "plate");
});

test("a picture is never made in the tab: a box when signed in and one is up, otherwise a plate, whatever the toggle says", () => {
	const guestNote = "Sign in for AI images: they are made on a cloud box.";
	const waitNote = "AI images are made on a cloud box; this one fills in when a box is up.";
	const prefs = [
		null,
		{ localImages: "on" as const, localVideos: "on" as const },
		{ localImages: "off" as const, localVideos: "on" as const },
	];
	for (const pref of prefs) {
		for (const hasWebGPU of [true, false]) {
			for (const forceLocal of [false, true]) {
				const ask = (signedIn: boolean, boxUp: boolean) =>
					localMediaDecision({ slot: "ai_image", pref, hasWebGPU, signedIn, boxUp, forceLocal });
				assert.deepEqual(ask(true, true), { run: "box" }, "forceLocal no longer keeps a picture off the box");
				assert.deepEqual(ask(true, false), { run: "plate", note: waitNote });
				assert.deepEqual(ask(false, false), { run: "plate", note: guestNote });
				assert.deepEqual(ask(false, true), { run: "plate", note: guestNote }, "a guest with boxUp (a stale flag) still never routes to a box");
			}
		}
	}
});

test("Settings → AI Models shows the videos checkbox and the MCP tools expose the toggles", () => {
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	// Pictures are never made here (SD-Turbo was removed), so they have no checkbox.
	const text = read("lib/i18n/messages/en/aiModels.json");
	assert.ok(!text.includes("Local in-browser AI images"));
	assert.ok(text.includes('"toggle": "Local in-browser AI videos"'));
	assert.ok(panel.includes('t("localVideos.toggle")'));
	const videosText = JSON.stringify(JSON.parse(text).panel.localVideos);
	assert.ok(!/SD-Turbo|Wan|sd-turbo/.test(videosText), "the checkboxes never name the model");
	assert.ok(!panel.includes("localImages: e.target.checked"));
	assert.ok(panel.includes("localVideos: e.target.checked"));
	const get = aiModelTools.find((t) => t.name === "ai_get_model_preferences");
	const set = aiModelTools.find((t) => t.name === "ai_set_model_for_task");
	assert.ok(get && set);
	const getOut = (get.outputSchema as { properties: Record<string, unknown> }).properties;
	assert.ok("localImages" in getOut && "localVideos" in getOut);
	const setIn = (set.inputSchema as { properties: Record<string, unknown>; required?: string[] });
	assert.ok("localImages" in setIn.properties && "localVideos" in setIn.properties);
	assert.ok(!(setIn.required ?? []).includes("category"), "the toggles can be set without a category");
});
