/**
 * Phase 2 of the browser AI plan: social copy and clip ideas in the user's tab.
 *
 * The rule is pure (lib/mcp/language-route.ts); the relay consults it before
 * the language-box enqueue, and only when no Lightning studio is connected.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { DeviceCapabilities } from "../lib/mcp/device-capability-routing";
import {
	parseLanguagePreference,
	readyLlmModelId,
	routeLanguageToBrowser,
	tabCanWriteLanguage,
} from "../lib/mcp/language-route";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const GB = 1024 ** 3;
const bigModelTab: DeviceCapabilities = {
	isMobile: false,
	ready: ["llm:wllama:qwen3.5-4b", "whisper:"],
	budgetBytes: 6 * GB,
	loadedBytes: 3 * GB,
	llmBytes: 3 * GB,
	pressure: "ok",
};
const tinyModelTab: DeviceCapabilities = { ...bigModelTab, ready: ["llm:wllama:qwen3-0.6b"] };
const idleTab: DeviceCapabilities = { ...bigModelTab, ready: [] };

test("the ready model id is read out of the ledger key, custom URL and all", () => {
	assert.equal(readyLlmModelId(bigModelTab), "qwen3.5-4b");
	assert.equal(readyLlmModelId({ ready: ["llm:wllama:qwen3.5-4b@https://hf.co/x.gguf"] }), "qwen3.5-4b");
	assert.equal(readyLlmModelId({ ready: ["whisper:"] }), null);
	assert.equal(readyLlmModelId(null), null);
});

test("a tab qualifies with a desktop, a model of at least 3B ready, and room to run", () => {
	assert.equal(tabCanWriteLanguage("generate_social_meta", bigModelTab), true);
	assert.equal(tabCanWriteLanguage("generate_social_meta", tinyModelTab), false, "0.6B is below the floor");
	const threeB = { ...bigModelTab, ready: ["llm:wllama:phi3.5-mini-instruct"] };
	assert.equal(tabCanWriteLanguage("clip_generate_ideas", threeB), true, "a model at the 3B floor");
	const under3 = { ...bigModelTab, ready: ["llm:wllama:qwen3-1.7b"] };
	assert.equal(tabCanWriteLanguage("clip_generate_ideas", under3), false);
	assert.equal(tabCanWriteLanguage("generate_social_meta", idleTab), false, "no model ready: no cold 3 GB load for a job");
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...bigModelTab, isMobile: true }), false);
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...bigModelTab, headless: true }), false);
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...bigModelTab, pressure: "critical" }), false);
	assert.equal(tabCanWriteLanguage("generate_social_meta", { ...bigModelTab, degraded: ["model"] }), false);
});

test("auto takes the tab only when no box is live; browser-first whenever it qualifies; box-first never", () => {
	const tool = "clip_generate_ideas";
	assert.equal(routeLanguageToBrowser({ tool, devices: [bigModelTab], preference: "auto", boxLive: false }).browser, true);
	assert.equal(routeLanguageToBrowser({ tool, devices: [bigModelTab], preference: "auto", boxLive: true }).browser, false);
	assert.equal(routeLanguageToBrowser({ tool, devices: [bigModelTab], preference: "browser-first", boxLive: true }).browser, true);
	assert.equal(routeLanguageToBrowser({ tool, devices: [bigModelTab], preference: "box-first", boxLive: false }).browser, false);
	assert.equal(routeLanguageToBrowser({ tool, devices: [tinyModelTab, idleTab], preference: "browser-first", boxLive: false }).browser, false);
	assert.equal(routeLanguageToBrowser({ tool: "director_ask", devices: [bigModelTab], preference: "browser-first", boxLive: false }).browser, false);
	// The person's own AI key answers the prompts: an open desktop tab with no model runs it, machine or not.
	assert.equal(tabCanWriteLanguage(tool, idleTab, true), true);
	assert.equal(tabCanWriteLanguage(tool, { ...idleTab, isMobile: true }, true), false);
	assert.equal(tabCanWriteLanguage(tool, { ...idleTab, headless: true }, true), false, "a machine's page is not the person's tab");
	assert.equal(tabCanWriteLanguage(tool, { ...idleTab, pressure: "critical" }, true), false);
	assert.equal(routeLanguageToBrowser({ tool, devices: [idleTab], preference: "auto", boxLive: true, ownKey: true }).browser, true);
	assert.equal(routeLanguageToBrowser({ tool, devices: [idleTab], preference: "auto", boxLive: false, ownKey: false }).browser, false);
	assert.equal(routeLanguageToBrowser({ tool, devices: [idleTab], preference: "box-first", boxLive: true, ownKey: true }).browser, false, "a set preference is kept");
	assert.equal(routeLanguageToBrowser({ tool, devices: [], preference: "auto", boxLive: false, ownKey: true }).browser, false, "no tab open");
	assert.match(readFileSync("lib/mcp/relay.ts", "utf8"), /ownKeyAnswersTool\(supabase, opts\.userId, opts\.tool\)\.catch\(\(\) => false\),\s*\]\);[\s\S]{0,400}?ownKey,\s*\}\);/);
});

test("the preference parses defensively", () => {
	assert.equal(parseLanguagePreference("browser-first"), "browser-first");
	assert.equal(parseLanguagePreference("box-first"), "box-first");
	assert.equal(parseLanguagePreference("whatever"), "auto");
	assert.equal(parseLanguagePreference(undefined), "auto");
});

test("the relay consults the route before the language-box enqueue", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /needsLanguageBox && isQwen38TextTool\(opts\.tool\)\s*\n?\s*\? await browserLanguageRoute\(supabase, opts\)/);
	assert.match(relay, /if \(!route\.browser && tabPick\) throw new McpToolError\(RUN_ON_TAB_MISSING, 503\);/, "a browser pick with no capable tab says so");
	assert.match(relay, /\} else if \(needsLanguageBox\) \{/);
	assert.match(relay, /boxLive: readyBrowserEditor\(machines, now\) !== null/);
	// The preference comes from device_ai_preferences.browser_ai through the shared
	// reader (the index route reads its own field the same way).
	// The reader moved to lib/mcp/vision-tab-route.ts (the account's newest row that has the field).
	assert.match(read("lib/mcp/vision-tab-route.ts"), /export async function browserAiPreferenceField\([\s\S]{0,400}\.from\("device_ai_preferences"\)/);
	assert.match(relay, /browserAiPreferenceField\(supabase, userId, "languageInBrowser"\)/);
	// A worker-only job (the retry after a tab stall) never comes back to the tab.
	assert.match(relay, /if \(opts\.args\?\.__workerOnly === true\) return null;/);
	// The box path still exists for everyone else.
	assert.match(relay, /enqueueForWorker\(supabase, opts, "browser-editor-9b"\)/);
});
