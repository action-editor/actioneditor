/**
 * One browser AI preference: device defaults, the migration from the three
 * legacy keys, per-scope resolution, and the per-task mirror.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	BROWSER_DIRECTOR_MODEL_ID,
	choiceValidFor,
	defaultBrowserAiPreference,
	migrateLegacyPreference,
	normalizeBrowserAiPreference,
	resolveLlmChoice,
	toTaskModelPreferences,
	withChoice,
} from "../lib/browser-ai/browser-ai-preference";
import { candidateChoices } from "../lib/browser-ai/llm-session";
import { GB } from "../lib/browser-ai/types";
import { DEFAULT_MODEL_ID, DEFAULT_SVG_MODEL_ID } from "../lib/llm/backends/model-catalog";

const big = { isMobile: false, ramBudgetBytes: 6 * GB };
const small = { isMobile: false, ramBudgetBytes: 3 * GB };
const phone = { isMobile: true, ramBudgetBytes: 1 * GB };

test("device default: the 4B model on a capable machine, the 0.6B one elsewhere; SVG gets its own model", () => {
	const large = defaultBrowserAiPreference(big);
	assert.equal(large.primary.modelId, BROWSER_DIRECTOR_MODEL_ID);
	assert.equal(large.directorMode, "builtin", "Built In AI stays the Director default");
	assert.equal(large.preload, "idle");
	// Qwen 3.5 4B is SVG-capable, so no override is needed for it.
	assert.equal(large.overrides.svgGraphics, undefined);

	const weak = defaultBrowserAiPreference(small);
	assert.equal(weak.primary.modelId, DEFAULT_MODEL_ID);
	assert.equal(weak.overrides.svgGraphics?.modelId, DEFAULT_SVG_MODEL_ID, "the 0.6B model cannot draw SVG");

	const mobile = defaultBrowserAiPreference(phone);
	assert.equal(mobile.primary.modelId, DEFAULT_MODEL_ID);
	assert.equal(mobile.preload, "off");
});

test("validity: SVG needs an SVG-capable model, the Director needs 3B+ and never a remote model", () => {
	assert.equal(choiceValidFor("svgGraphics", { modelId: DEFAULT_MODEL_ID, backendId: "wllama" }), false);
	assert.equal(choiceValidFor("svgGraphics", { modelId: DEFAULT_SVG_MODEL_ID, backendId: "wllama" }), true);
	assert.equal(choiceValidFor("director", { modelId: DEFAULT_MODEL_ID, backendId: "wllama" }), false);
	assert.equal(choiceValidFor("director", { modelId: BROWSER_DIRECTOR_MODEL_ID, backendId: "wllama" }), true);
	assert.equal(choiceValidFor("director", { modelId: "qwen38-27b", backendId: "remote" }), false);
	assert.equal(choiceValidFor("clipping", { modelId: "not-a-model", backendId: "wllama" }), false);
});

test("migration: an untouched legacy default is not a choice; a changed writing model becomes the primary", () => {
	const untouched = migrateLegacyPreference({
		taskModelPreferences: {
			clipping: { modelId: DEFAULT_MODEL_ID, backendId: "wllama" },
			contentWriting: { modelId: DEFAULT_MODEL_ID, backendId: "wllama" },
			svgGraphics: { modelId: DEFAULT_SVG_MODEL_ID, backendId: "wllama" },
		},
		directorModel: "builtin",
		device: big,
	});
	assert.equal(untouched.primary.modelId, BROWSER_DIRECTOR_MODEL_ID, "device default stands");
	assert.deepEqual(Object.keys(untouched.overrides), []);

	const changed = migrateLegacyPreference({
		taskModelPreferences: {
			clipping: { modelId: "qwen3-1.7b", backendId: "wllama" },
			contentWriting: { modelId: "phi3.5-mini-instruct", backendId: "wllama" },
		},
		directorModel: BROWSER_DIRECTOR_MODEL_ID,
		device: small,
	});
	assert.equal(changed.primary.modelId, "phi3.5-mini-instruct");
	assert.equal(changed.overrides.clipping?.modelId, "qwen3-1.7b", "a differing category keeps its override");
	assert.equal(changed.directorMode, "browser");
	assert.equal(changed.overrides.director?.modelId, BROWSER_DIRECTOR_MODEL_ID);
	assert.equal(changed.overrides.svgGraphics?.modelId, DEFAULT_SVG_MODEL_ID, "Phi 3.5 cannot draw SVG, so SVG keeps its own model");

	const tinyWriter = migrateLegacyPreference({
		taskModelPreferences: { contentWriting: { modelId: "qwen3-0.6b", backendId: "wllama" } },
		device: small,
	});
	assert.equal(tinyWriter.primary.modelId, "qwen3-0.6b");
	assert.equal(tinyWriter.overrides.svgGraphics?.modelId, DEFAULT_SVG_MODEL_ID, "a 0.6B primary cannot draw SVG");
});

test("resolution: explicit > override > primary > legacy > scope default", () => {
	const pref = withChoice(defaultBrowserAiPreference(big), "clipping", { modelId: "qwen3-1.7b", backendId: "wllama" });
	assert.equal(resolveLlmChoice("clipping", { pref }).modelId, "qwen3-1.7b");
	assert.equal(resolveLlmChoice("contentWriting", { pref }).modelId, BROWSER_DIRECTOR_MODEL_ID);
	assert.equal(resolveLlmChoice("director", { pref }).modelId, BROWSER_DIRECTOR_MODEL_ID);
	assert.equal(resolveLlmChoice("clipping", { pref, explicit: { modelId: "phi3.5-mini-instruct" } }).modelId, "phi3.5-mini-instruct");
	// A pasted GGUF URL is its own model on wllama.
	const url = resolveLlmChoice("clipping", { pref, explicit: { modelId: "https://example.com/m.gguf" } });
	assert.equal(url.backendId, "wllama");
	assert.equal(url.customGgufUrl, "https://example.com/m.gguf");
	// No new preference yet: the legacy per-task map answers.
	assert.equal(
		resolveLlmChoice("clipping", { pref: null, taskModelPreferences: { clipping: { modelId: "qwen3-0.6b", backendId: "wllama" } } }).modelId,
		"qwen3-0.6b",
	);
	// A primary that cannot draw SVG never serves the SVG scope.
	const tiny = defaultBrowserAiPreference(small);
	assert.equal(resolveLlmChoice("svgGraphics", { pref: tiny }).modelId, DEFAULT_SVG_MODEL_ID);
});

test("the per-task mirror and the primary switch", () => {
	let pref = defaultBrowserAiPreference(small);
	pref = withChoice(pref, "clipping", { modelId: "qwen3-1.7b", backendId: "wllama" });
	const mirror = toTaskModelPreferences(pref);
	assert.equal(mirror.clipping.modelId, "qwen3-1.7b");
	assert.equal(mirror.contentWriting.modelId, DEFAULT_MODEL_ID);
	assert.equal(mirror.svgGraphics.modelId, DEFAULT_SVG_MODEL_ID);
	// Choosing the primary for a scope removes that scope's override.
	pref = withChoice(pref, "clipping", pref.primary);
	assert.equal(pref.overrides.clipping, undefined);
	// A new primary keeps only the overrides that still differ.
	pref = withChoice(pref, "svgGraphics", { modelId: "qwen3.5-4b", backendId: "wllama" });
	pref = withChoice(pref, "primary", { modelId: "qwen3.5-4b", backendId: "wllama" });
	assert.equal(pref.primary.modelId, "qwen3.5-4b");
	assert.equal(pref.overrides.svgGraphics, undefined, "same as the new primary");
});

test("a stored preference is validated against today's catalog", () => {
	const raw = {
		primary: { modelId: "gone-model", backendId: "wllama" },
		overrides: { clipping: { modelId: "qwen3-1.7b", backendId: "webllm" }, director: { modelId: DEFAULT_MODEL_ID } },
		directorMode: "browser",
		policy: "pin",
		ramBudgetGb: 12,
		vramBudgetGb: -1,
		aiWindow: "sometimes",
	};
	const pref = normalizeBrowserAiPreference(raw, small);
	assert.ok(pref);
	assert.equal(pref.primary.modelId, DEFAULT_MODEL_ID, "unknown primary falls to the device default");
	assert.equal(pref.overrides.clipping?.backendId, "wllama", "the catalog's backend wins over a stale one");
	assert.equal(pref.overrides.director, undefined, "a 0.6B Director override is dropped");
	assert.equal(pref.directorMode, "builtin", "browser mode needs a valid Director model");
	assert.equal(pref.policy, "pin");
	assert.equal(pref.ramBudgetGb, 12);
	assert.equal(pref.vramBudgetGb, null);
	assert.equal(pref.aiWindow, "ask");
	assert.equal(pref.transcribeInBrowser, "auto");
	assert.equal(pref.translateInBrowser, "auto");
	assert.equal(pref.indexStillSec, 0.5, "the still interval defaults to the rate the box reads text at");
	assert.equal(pref.nudenetLocal, "default");
	assert.equal(pref.nudenetCloud, "default");
	assert.equal(normalizeBrowserAiPreference("nope", small), null);
});

test("fallback candidates: scope default after the choice; remote SVG and the Salad worker never fall through", () => {
	const chosen = { modelId: "phi3.5-mini-instruct", backendId: "wllama" as const };
	assert.deepEqual(
		candidateChoices("clipping", chosen).map((c) => c.modelId),
		["phi3.5-mini-instruct", DEFAULT_MODEL_ID],
	);
	assert.deepEqual(
		candidateChoices("clipping", chosen, { workerFallback: { modelId: "qwen3-1.7b", backendId: "wllama" } }).map((c) => c.modelId),
		["phi3.5-mini-instruct", "qwen3-1.7b", DEFAULT_MODEL_ID],
	);
	assert.equal(candidateChoices("clipping", chosen, { noFallback: true }).length, 1);
	const remote = { modelId: "qwen38-27b", backendId: "remote" as const };
	assert.equal(candidateChoices("svgGraphics", remote).length, 1);
	assert.equal(candidateChoices("clipping", remote, { salad: true }).length, 1);
	assert.equal(candidateChoices("clipping", remote).length, 2, "a remote clipping model in a real tab may fall back");
});
