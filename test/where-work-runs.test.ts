/**
 * Settings → AI Models lets the user say where transcription, the vision
 * index, describe / ask / compare, social copy and translation run: this
 * device first, a cloud box first, or the documented rule. The cloud choices
 * appear only on a plan with cloud processing. The routes and the cloud
 * nudity level are the account's: every device row carries them
 * (lib/browser-ai/account-route-fields.ts), so a fresh profile's defaults
 * never reset what another browser chose. The vision index also takes a still interval, default
 * every 0.5 s (the rate the box reads text at), which scales the still cap so
 * a finer interval does not multiply the work on a long video.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	DEFAULT_INDEX_STILL_SEC,
	INDEX_STILL_SEC_CHOICES,
	defaultBrowserAiPreference,
	normalizeBrowserAiPreference,
	normalizeIndexStillSec,
} from "../lib/browser-ai/browser-ai-preference";
import {
	ACCOUNT_ROUTE_FIELDS,
	mergeAccountRoutes,
	newestAccountField,
	parseAccountRoutes,
	withAccountRoutes,
} from "../lib/browser-ai/account-route-fields";
import { parseThreeWay, transcribeRoute, translateOrder } from "../lib/mcp/where-work-runs";
import { MAX_STILLS, STRIDE_SEC, stillCapFor, stillStride, stillTimes } from "../lib/source/vision/shared/decode";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const device = { isMobile: false, ramBudgetBytes: 8 * 1024 ** 3 };

test("the preference carries a route for each kind of work and a still interval", () => {
	const pref = defaultBrowserAiPreference(device);
	assert.equal(pref.transcribeInBrowser, "auto");
	assert.equal(pref.translateInBrowser, "auto");
	assert.equal(pref.languageInBrowser, "auto");
	assert.equal(pref.indexInBrowser, "auto");
	assert.equal(pref.indexStillSec, 0.5);
	assert.equal(DEFAULT_INDEX_STILL_SEC, 0.5);
	assert.ok(INDEX_STILL_SEC_CHOICES.includes(0.5) && INDEX_STILL_SEC_CHOICES.includes(2));

	const stored = normalizeBrowserAiPreference(
		{ transcribeInBrowser: "box-first", translateInBrowser: "browser-first", indexStillSec: 1 },
		device,
	);
	assert.ok(stored);
	assert.equal(stored.transcribeInBrowser, "box-first");
	assert.equal(stored.translateInBrowser, "browser-first");
	assert.equal(stored.indexStillSec, 1);
	const junk = normalizeBrowserAiPreference({ transcribeInBrowser: "cloud", indexStillSec: "fast" }, device);
	assert.ok(junk);
	assert.equal(junk.transcribeInBrowser, "auto");
	assert.equal(junk.indexStillSec, 0.5, "an unreadable interval falls back to the default");
	assert.equal(normalizeIndexStillSec(0), 0.5);
	assert.equal(normalizeIndexStillSec(60), 0.5);
	assert.equal(normalizeIndexStillSec(0.25), 0.25);
	assert.equal(parseThreeWay("box-first"), "box-first");
	assert.equal(parseThreeWay(null), "auto");
});

test("transcription: box-first is worker-only, browser-first leaves the tab its grace, auto follows the studio", () => {
	assert.equal(transcribeRoute({ preference: "box-first" }), "worker");
	assert.equal(transcribeRoute({ preference: "browser-first" }), "tab");
	assert.equal(transcribeRoute({ preference: "auto" }), "tab");
	assert.equal(transcribeRoute({ preference: "browser-first", workerOnly: true }), "worker", "a retry already stamped worker-only stays off the tab");
});

test("translation: the tab and the box swap order with the preference; no capable tab means the box only", () => {
	const base = { tabOk: true, textLength: 500, maxTabChars: 2000 };
	assert.deepEqual(translateOrder({ ...base, preference: "auto" }), ["tab", "box"]);
	assert.deepEqual(translateOrder({ ...base, preference: "auto", textLength: 5000 }), ["box", "tab"]);
	assert.deepEqual(translateOrder({ ...base, preference: "box-first" }), ["box", "tab"]);
	assert.deepEqual(translateOrder({ ...base, preference: "browser-first", textLength: 5000 }), ["tab", "box"]);
	assert.deepEqual(translateOrder({ ...base, preference: "browser-first", tabOk: false }), ["box"]);
});

test("a finer still interval scales the cap so work per second of video stays bounded", () => {
	assert.equal(stillCapFor(STRIDE_SEC), MAX_STILLS);
	assert.equal(stillCapFor(0.5), 3600);
	assert.equal(stillCapFor(1), 1800);
	assert.deepEqual(stillTimes(3, 0.5, stillCapFor(0.5)), [0, 0.5, 1, 1.5, 2, 2.5]);
	assert.equal(stillStride(3, 0.5, stillCapFor(0.5)), 0.5);
	// Half a second holds for half an hour of video.
	assert.equal(stillStride(1799, 0.5, stillCapFor(0.5, 1799)), 0.5);
	const long = stillTimes(3600, 0.5, stillCapFor(0.5));
	assert.equal(long.length, 3600);
	assert.equal(stillStride(3600, 0.5, stillCapFor(0.5)), 1);
	// With the file's length the cap keeps a still at least every 2 s.
	assert.equal(stillStride(14400, 0.5, stillCapFor(0.5)), 4);
	assert.equal(stillStride(14400, 0.5, stillCapFor(0.5, 14400)), 2);
	assert.equal(stillTimes(14400, 0.5, stillCapFor(0.5, 14400)).length, 7200);
	// The defaults are the box's rule.
	assert.deepEqual(stillTimes(7), [0, 1, 2, 3, 4, 5, 6]);
	assert.equal(stillStride(3600), 2);
});

test("the relay and the translate tool read the preference; the tab reads its interval", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /transcribeRoute\(\{/);
	assert.match(relay, /browserAiPreferenceField\(supabase, opts\.userId, "transcribeInBrowser"\)/);
	assert.match(relay, /isSaladTranscribeTool\(opts\.tool\) && transcribeWhere === "worker"/);
	assert.match(relay, /enqueueForWorker\(supabase, opts, "transcribe-box-first"\)/);
	assert.match(read("lib/mcp/vision-tab-route.ts"), /export async function userBrowserAiPreference\(userId: string, field: BrowserAiRouteField\)/);
	const tool = read("lib/mcp/tools/ai-models.ts");
	assert.match(tool, /userBrowserAiPreference\(userId, "translateInBrowser"\)/);
	assert.match(tool, /translateOrder\(\{ preference, tabOk, textLength: text\.length, maxTabChars: TAB_TRANSLATE_MAX_CHARS \}\)/);
	const client = read("packages/actioneditor-editor/services/browser-vision-index/client.ts");
	assert.match(client, /export function preferredStillSec\(\)/);
	assert.match(client, /normalizeIndexStillSec\(useSettingsStore\.getState\(\)\.browserAi\?\.indexStillSec\)/);
	assert.match(client, /stillTimes\(durationSec, interval, cap\)/);
	assert.match(client, /stillStride\(durationSec, interval, cap\)/);
});

test("Settings → AI Models offers the routes and the interval, cloud choices only with cloud processing", () => {
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(panel, /const WhereWorkRuns: React\.FC/);
	assert.match(panel, /<WhereWorkRuns pref=\{browserAi\} setPref=\{setBrowserAi\} setRoutes=\{setBrowserAiRoutes\} \/>/);
	// The rows, in list form (lib/compute/device-rows.ts, settings/DeviceRoutes.tsx).
	assert.match(panel, /<DeviceRoutes pref=\{pref\} setRoutes=\{setRoutes\} cloud=\{cloud\} onMachine=\{onMachine\} \/>/);
	const rows = read("lib/compute/device-rows.ts");
	for (const field of ["transcribeInBrowser", "indexInBrowser", "understandInBrowser", "languageInBrowser", "translateInBrowser", "voiceInBrowser"]) {
		assert.match(rows, new RegExp(`: "${field}"`));
	}
	assert.match(panel, /features\.includes\("cloud_compute"\)/);
	assert.match(panel, /features\?\.includes\("comfy"\) === true/);
	assert.match(panel, /INDEX_STILL_SEC_CHOICES/);
	assert.match(panel, /indexStillSec: Number\(e\.target\.value\)/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /"Auto: the site decides each time"/);
	assert.match(read("packages/actioneditor-editor/editor/settings/DeviceRoutes.tsx"), /\{cloud \? \(/);
	// Without cloud processing: the way to a plan (a free account for a guest) and to My GPU.
	assert.match(panel, /signUp \? requestSignup\("cloud_compute", "cloud"\) : openSettings\("plan"\)/);
	assert.match(panel, /onClick=\{\(\) => openSettings\("gpu-machine"\)\}/);
});

test("the unit chain runs this file", () => {
	const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
	assert.match(pkg.scripts["test:unit"], /tsx --test test\/where-work-runs\.test\.ts/);
});

// ─── Account-wide routes (lib/browser-ai/account-route-fields.ts) ─────────────

test("a fresh device's first save adopts the account's routes instead of its defaults", () => {
	const incoming = { version: 1, understandInBrowser: "auto", indexInBrowser: "auto", nudenetCloud: "default", primary: { modelId: "x" } };
	const account = { understandInBrowser: "browser-first", indexInBrowser: "browser-first", nudenetCloud: "strict", primary: { modelId: "y" } };
	const stored = mergeAccountRoutes({ incoming, own: null, account, explicit: null });
	assert.equal(stored.understandInBrowser, "browser-first");
	assert.equal(stored.indexInBrowser, "browser-first");
	assert.equal(stored.nudenetCloud, "strict");
	// Only the account fields come across; the device keeps its own models.
	assert.deepEqual(stored.primary, { modelId: "x" });
});

test("a device's save keeps its row's stored routes, and the user's explicit change wins over both", () => {
	const incoming = { understandInBrowser: "auto", transcribeInBrowser: "auto" };
	const own = { understandInBrowser: "box-first", transcribeInBrowser: "browser-first" };
	const account = { understandInBrowser: "browser-first" };
	assert.equal(mergeAccountRoutes({ incoming, own, account }).understandInBrowser, "box-first");
	assert.equal(mergeAccountRoutes({ incoming, own, account }).transcribeInBrowser, "browser-first");
	const explicit = mergeAccountRoutes({ incoming, own, account, explicit: { understandInBrowser: "browser-first" } });
	assert.equal(explicit.understandInBrowser, "browser-first");
	// An explicit change carries only what changed; the rest is the incoming copy.
	assert.equal(explicit.transcribeInBrowser, "auto");
	assert.deepEqual(mergeAccountRoutes({ incoming, own: null, account: null }), incoming);
});

test("parseAccountRoutes keeps only the account fields with valid values", () => {
	assert.deepEqual(
		parseAccountRoutes({
			understandInBrowser: "browser-first",
			indexInBrowser: "sideways",
			nudenetCloud: "off",
			translateInBrowser: "box-first",
			primary: { modelId: "x" },
			indexStillSec: 2,
		}),
		{ understandInBrowser: "browser-first", translateInBrowser: "box-first" },
	);
	assert.deepEqual(parseAccountRoutes({ nudenetCloud: "strict" }), { nudenetCloud: "strict" });
	assert.deepEqual(parseAccountRoutes(null), {});
	assert.deepEqual([...ACCOUNT_ROUTE_FIELDS], [
		"languageInBrowser",
		"indexInBrowser",
		"understandInBrowser",
		"transcribeInBrowser",
		"translateInBrowser",
		"voiceInBrowser",
		"nudenetCloud",
		// The generation rows (lib/compute/work-routes.ts, test/work-routes.test.ts).
		"imageGenRun",
		"imageEditRun",
		"videoRun",
		"talkingRun",
		"interviewRun",
		"meshRun",
		"room3dRun",
		"imageEditModel",
		"videoModel",
		// Each row's choice when the person's own runners are down (D4).
		"imageGenWhenDown",
		"imageEditWhenDown",
		"videoWhenDown",
		"talkingWhenDown",
		"interviewWhenDown",
		"meshWhenDown",
		"room3dWhenDown",
		"peerOrder",
		"peerAddresses",
	]);
});

test("an explicit change is written to every other device row that has a preference", () => {
	assert.deepEqual(withAccountRoutes({ understandInBrowser: "auto", primary: { modelId: "p" } }, { understandInBrowser: "browser-first" }), {
		understandInBrowser: "browser-first",
		primary: { modelId: "p" },
	});
	assert.equal(withAccountRoutes({ understandInBrowser: "browser-first" }, { understandInBrowser: "browser-first" }), null);
	assert.equal(withAccountRoutes(null, { understandInBrowser: "browser-first" }), null);
	assert.equal(withAccountRoutes({ understandInBrowser: "auto" }, {}), null);
});

test("the relay reads the newest row that has the field, not a bare newer row", () => {
	const rows = [
		{ browser_ai: { localImages: "on" } },
		{ browser_ai: null },
		{ browser_ai: { understandInBrowser: "browser-first" } },
		{ browser_ai: { understandInBrowser: "box-first" } },
	];
	assert.equal(newestAccountField(rows, "understandInBrowser"), "browser-first");
	assert.equal(newestAccountField(rows, "indexInBrowser"), undefined);
	assert.equal(newestAccountField([], "indexInBrowser"), undefined);
});

test("the preferences route merges the account fields and fans an explicit change out; the store sends it and adopts the reply", () => {
	const route = read("app/api/user/device-ai-preferences/route.ts");
	assert.match(route, /explicit = parseAccountRoutes\(body\.routes\)/);
	assert.match(route, /stored = mergeAccountRoutes\(\{\s*incoming: browserAi as Record<string, unknown>,\s*own:/);
	assert.match(route, /\.\.\.\(stored \? \{ browser_ai: stored \} : \{\}\)/);
	assert.match(route, /const next = withAccountRoutes\(row\.browser_ai, explicit\);/);
	assert.match(route, /return Response\.json\(\{ ok: true, browserAi: stored \}\)/);
	const store = read("packages/actioneditor-editor/stores/settings-store.ts");
	assert.match(store, /setBrowserAiRoutes: \(routes: AccountRoutes\) => \{\s*const \{ browserAi \} = get\(\);\s*if \(!browserAi\) return;\s*pendingRoutes = \{ \.\.\.pendingRoutes, \.\.\.routes \};/);
	assert.match(store, /\.\.\.\(Object\.keys\(routes\)\.length > 0 \? \{ routes \} : \{\}\)/);
	assert.match(store, /if \(syncTimer !== null \|\| !body\?\.browserAi/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /import \{ browserAiPreferenceField, browserAiPreferenceFields, lacksCloudCompute, tabVisionArgs \} from "\.\/vision-tab-route";/);
	const reader = read("lib/mcp/vision-tab-route.ts");
	assert.match(reader, /\.limit\(PREFERENCE_ROWS_READ\);\s*return newestAccountField\(/);
});

test("the panel's route rows and the cloud nudity level are account changes, and the vision row describes what the tab runs", () => {
	const panel = read("packages/actioneditor-editor/editor/AiModelsPanel.tsx");
	assert.match(panel, /<WhereWorkRuns pref=\{browserAi\} setPref=\{setBrowserAi\} setRoutes=\{setBrowserAiRoutes\} \/>/);
	assert.match(read("packages/actioneditor-editor/editor/settings/DeviceRoutes.tsx"), /setRoutes\(\{ \[field\]: threeWayForOrder\(next\) \}\)/);
	assert.match(panel, /setRoutes\(\{ nudenetCloud: e\.target\.value as BrowserAiPreference\["nudenetCloud"\] \}\)/);
	assert.doesNotMatch(panel, /540 MB|always run on a box/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /Qwen3-VL 2B in this browser \(about 1\.5 GB, downloaded once\)/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /objects, OCR and compare, the scene timeline, the layout check after a render and the face compare/);
	assert.match(read("lib/i18n/messages/en/aiModels.json"), /follow your account into every browser/);
});

test("the background layout QC and the compare follow the Describe, ask and compare setting", () => {
	for (const p of ["lib/pipeline/agent/finish-render.ts", "lib/pipeline/agent/dispatch.ts"]) {
		const src = read(p);
		assert.match(src, /import \{ tabRoutedArgs \} from "@\/lib\/mcp\/vision-tab-route";/, p);
		assert.match(src, /tabRoutedArgs\((opts\.)?supabase, (opts\.)?userId, "queue_qc_render", \{/, p);
	}
	const route = read("lib/mcp/vision-tab-route.ts");
	assert.match(route, /if \(!TAB_VISION_TOOLS\.includes\(input\.tool\)\) return null;\s*if \(args\.__workerOnly === true\) return null;/);
	assert.match(route, /browserAiPreferenceField\(supabase, input\.userId, "understandInBrowser"\)/);
	assert.match(route, /__browserIndex: true,\s*preferContainer: false,\s*\.\.\.\(tabOnly \? \{ __tabOnly: true \} : \{\}\)/);
	const editor = readSource("lib/mcp/tools/editor.ts");
	assert.match(editor, /userBrowserAiPreference\(ctx\.userId, "understandInBrowser"\)[\s\S]{0,80}"browser-first" && \(await userTabCanRun\(ctx\.userId, "editor_compare_media"\)/);
	// A box whose heartbeat reports a face recognition model (the Salad vision image, or a Comfy box).
	assert.match(editor, /if \(!deviceFirst\) \{[\s\S]{0,500}pickIdleControlBox\(\{ needFeature: "face_compare" \}\)/);
	const docs = read("docs/mcp/where-jobs-run.md");
	assert.doesNotMatch(docs, /The user's tab does not run either/);
	assert.match(docs, /describe \/ ask \/ compare \(every `media_understand` mode, the scene timeline, the layout QC and the face compare\)/);
	assert.match(docs, /`understandInBrowser` preference, "Describe, ask and compare"/);
	assert.match(docs, /takes the same rule through `lib\/mcp\/vision-tab-route\.ts`/);
});
