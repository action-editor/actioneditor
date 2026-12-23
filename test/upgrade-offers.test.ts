import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FEATURES, grantsForProduct, grantsHaveFeature, upgradeProductsForFeature } from "../lib/plan/grants";
import { plansOnSale, UPGRADE_TIERS } from "../lib/plan/tiers";
import {
	FEATURE_COPY,
	featureFromUpgradeBody,
	featureLocked,
	upgradeOffersForFeature,
} from "../lib/plan/upgrade-offers";
import { upgradePlanHref } from "../lib/plan/upgrade-link";

test("every offer is a plan on sale, with a link, that unlocks its feature", () => {
	const onSale = new Set(UPGRADE_TIERS.map((t) => t.productId));
	for (const feature of FEATURES) {
		// The grants still name the products that unlock it, sold or not.
		assert.ok(upgradeProductsForFeature(feature).length > 0, feature);
		for (const offer of upgradeOffersForFeature(feature)) {
			assert.ok(onSale.has(offer.productId), `${feature} → ${offer.productId} is on sale`);
			assert.equal(offer.url, upgradePlanHref(offer.productId), `${feature} → ${offer.productId}`);
			const grants = grantsForProduct(offer.productId);
			assert.ok(grants && grantsHaveFeature(grants, feature), `${feature} → ${offer.productId}`);
		}
	}
});

test("nothing is on sale since 2026-12-11: no offers, and each feature's copy says where it runs instead", () => {
	assert.equal(plansOnSale(), false);
	for (const feature of FEATURES) {
		assert.deepEqual(upgradeOffersForFeature(feature), [], feature);
		assert.match(FEATURE_COPY[feature].body, /^No plan with .+ is sold on this site\./, feature);
		assert.doesNotMatch(FEATURE_COPY[feature].body, /unmetered|\$\d/i, feature);
	}
	assert.match(FEATURE_COPY.cloud_compute.body, /your own device.*your own Hugging Face Space/);
	assert.match(FEATURE_COPY.comfy.body, /your own GPU machine/);
});

test("a 402 body names its feature; anything else is ignored", () => {
	assert.equal(featureFromUpgradeBody({ upgrade: { feature: "comfy", productIds: [] } }), "comfy");
	assert.equal(featureFromUpgradeBody({ upgrade: { feature: "nope" } }), null);
	assert.equal(featureFromUpgradeBody({ error: "Payment required" }), null);
	assert.equal(featureFromUpgradeBody(null), null);
});

test("nothing locks before enforcement, or when the plan is unknown", () => {
	assert.equal(featureLocked({ features: [], enforced: false }, "comfy"), false);
	assert.equal(featureLocked({ features: null, enforced: true }, "comfy"), false);
	assert.equal(featureLocked({ features: ["cloud_compute"], enforced: true }, "comfy"), true);
	assert.equal(featureLocked({ features: ["cloud_compute"], enforced: true }, "cloud_compute"), false);
});

/** Server-only modules: they read secrets through the service Supabase client. */
const SERVER_ONLY = [
	"@/lib/plan/entitlements-read",
	"@/lib/fleet/entitlement-gate",
	"@/lib/plan/entitlements",
	"@/lib/editor/billing",
];

function* sourceFiles(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) yield* sourceFiles(path);
		else if (/\.(ts|tsx|mts)$/.test(name)) yield path;
	}
}

test("browser code never imports the server-side entitlement modules", () => {
	const roots = ["packages/actioneditor-editor", "components", "app", "lib"];
	const offenders: string[] = [];
	for (const root of roots) {
		for (const file of sourceFiles(root)) {
			const src = readFileSync(file, "utf8");
			const isClient =
				file.startsWith("packages/actioneditor-editor") || /^\s*["']use client["']/.test(src);
			if (!isClient) continue;
			for (const mod of SERVER_ONLY) {
				const value = new RegExp(`^import\\s+(?!type\\b)[^;]*from\\s+["']${mod}["']`, "m");
				if (value.test(src)) offenders.push(`${file} → ${mod}`);
			}
		}
	}
	assert.deepEqual(offenders, []);
});

test("a 402 for used-up trial credits says which ones", async () => {
	const { upgradeFromBody } = await import("../lib/plan/upgrade-offers");
	assert.deepEqual(
		upgradeFromBody({ upgrade: { feature: "comfy", trial: { bucket: "comfy_generation", remaining: 0 } } }),
		{ feature: "comfy", trial: { bucket: "comfy_generation", remaining: 0 } },
	);
	assert.deepEqual(upgradeFromBody({ upgrade: { feature: "comfy", trial: { bucket: "nope" } } }), {
		feature: "comfy",
	});
});

test("a trial note survives the response header, counted after the use", async () => {
	const { formatTrialNote, parseTrialNote } = await import("../lib/plan/upgrade-offers");
	const note = { bucket: "cloud_transcribe" as const, remaining: 6, limit: 10 };
	assert.deepEqual(parseTrialNote(formatTrialNote(note)), note);
	assert.equal(parseTrialNote(null), null);
	assert.equal(parseTrialNote("nope:1:10"), null);
	assert.equal(parseTrialNote("vision_index:-1:10"), null);
	assert.equal(parseTrialNote("vision_index:3:0"), null);
	assert.deepEqual(parseTrialNote("vision_index:12:10"), { bucket: "vision_index", remaining: 10, limit: 10 });
});

test("the trial note names what is left and, with no plan on sale, where the work runs instead", async () => {
	const { trialNoteCopy } = await import("../lib/plan/upgrade-offers");
	const mid = trialNoteCopy({ bucket: "comfy_generation", remaining: 7, limit: 10 });
	assert.equal(mid.title, "That used 1 of your 10 free generations this month. 7 left.");
	assert.equal(mid.body, FEATURE_COPY.comfy.body);
	assert.equal(mid.urgent, false);
	assert.equal(trialNoteCopy({ bucket: "cloud_transcribe", remaining: 3, limit: 10 }).urgent, true);
	const last = trialNoteCopy({ bucket: "vision_index", remaining: 0, limit: 30 });
	assert.equal(last.title, "That was your last free cloud credit this month.", "one monthly pool across every cloud task");
	assert.equal(trialNoteCopy({ bucket: "cloud_transcribe", remaining: 29, limit: 30 }).title, "That used 1 of your 30 free cloud credits this month. 29 left.");
	assert.equal(last.body, FEATURE_COPY.cloud_compute.body);
	assert.doesNotMatch(last.body, /\$\d|unmetered/i, "no plan is offered");
	const out = trialNoteCopy({ bucket: "director_revision", remaining: 0, limit: 0, exhausted: true });
	assert.match(out.title, /^You've used your free cloud director revisions/);
	assert.match(out.body, /free model in this tab/);
	assert.equal(out.urgent, true);
});

test("bought credits are not called free", async () => {
	const { trialLeftLabel, trialNoteCopy } = await import("../lib/plan/upgrade-offers");
	assert.equal(trialLeftLabel(5), "5 free left");
	assert.equal(trialLeftLabel(5, false), "5 credits left");
	assert.equal(trialLeftLabel(1, false), "1 credit left");
	const used = trialNoteCopy({ bucket: "vision_index", remaining: 4, limit: 5, resetsAt: "2027-01-10" }, false);
	assert.equal(used.title, "That used 1 of your 5 cloud credits. 4 left.", "no 'free', no month");
	const last = trialNoteCopy({ bucket: "cloud_transcribe", remaining: 0, limit: 5, resetsAt: "2027-01-10" }, false);
	assert.equal(last.title, "That was your last cloud credit.");
	assert.doesNotMatch(last.body, /reset/i, "bought credits do not come back on a day of the month");
	// The balance says which they are, and the badge, the index's line and the note read it.
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	assert.match(read("lib/plan/trial-credits.ts"), /resetsAt, free: eligible \}/);
	assert.match(read("packages/actioneditor-editor/editor/feature-lock.tsx"), /trialLeftLabel\(trialLeft, free\)/);
	assert.match(read("components/trial-left-badge.tsx"), /trialLeftLabel\(left, trialFree\(bucket\)\)/);
	assert.match(read("components/upgrade-required-listener.tsx"), /trialNoteCopy\(note, trialFree\(note\.bucket\)\)/);
	assert.match(read("packages/actioneditor-editor/editor/VisionIndexControl.tsx"), /lock\.trialFree \? "runsTrial" : "runsCredit"/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const vision = JSON.parse(read(`lib/i18n/messages/${lang}/workProgress.json`)).vision;
		assert.ok(vision.runsCredit, `${lang} has the line`);
		assert.notEqual(vision.runsCredit, vision.runsTrial, lang);
	}
	assert.doesNotMatch(JSON.parse(read("lib/i18n/messages/en/workProgress.json")).vision.runsCredit, /free/i);
});

test("no credit is counted for the vision index where no cloud worker can run it", () => {
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	assert.match(read("lib/plan/editor-trial-meter.ts"), /return isContainerFallbackEnabled\(\) \? meter : \{ \.\.\.meter, vision_index: null \};/);
	// Both reads the editor counts from go through it.
	assert.match(read("app/api/entitlements/trial/route.ts"), /await getEditorTrialMeter\(userId\)/);
	assert.match(read("app/api/ai-director/entitlements/route.ts"), /getEditorTrialMeter\(userId, supabase\)/);
});

test("the transcribe offer, the agent's notice and the tool text do not call bought credits free", () => {
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	const button = read("components/transcribe-button.tsx");
	assert.match(button, /const creditsFree = trialFree\("cloud_transcribe"\);/);
	assert.match(button, /t\(creditsFree \? "trialOfferPlan" : "creditOfferPlan"/);
	assert.match(button, /t\(creditsFree \? "trialOfferDevice" : "creditOfferDevice"/);
	assert.match(button, /t\(creditsFree \? "useFreeCredit" : "useCredit"\)/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const text = read(`lib/i18n/messages/${lang}/pipelineSources.json`);
		for (const key of ["creditOfferPlan", "creditOfferDevice", "useCredit"]) assert.ok(text.includes(`"${key}"`), `${lang} ${key}`);
	}
	const en = read("lib/i18n/messages/en/pipelineSources.json");
	for (const key of ["creditOfferPlan", "creditOfferDevice", "useCredit"]) {
		assert.doesNotMatch(en.split("\n").find((l) => l.includes(`"${key}"`)) ?? "free", /free/i, key);
	}
	assert.match(read("lib/plan/trial-credits.ts"), /credits\.free === false\s*\? credits\.remaining > 0\s*\? `\$\{credits\.remaining\} bought /);
	assert.doesNotMatch(read("lib/mcp/image-provider-rule.ts"), /free credit/);
	assert.doesNotMatch(read("lib/mcp/tools/editor/generation.ts"), /free credits are spent/);
	assert.match(read("lib/i18n/messages/en/editorPanelsB.json"), /It needs a plan with cloud processing, or cloud credits\./);
});

test("a site that runs nothing on its own machines shows no credit counts and no Upgrade mark where no plan is sold", () => {
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	const meter = read("lib/plan/editor-trial-meter.ts");
	assert.match(meter, /if \(!siteSettings\(\)\.backend\) \{/);
	assert.match(meter, /if \(meter\[bucket\]\) meter\[bucket\] = \{ limit: 0, remaining: 0, resetsAt: null, free: false \};/);
	assert.match(read("packages/actioneditor-editor/editor/feature-lock.tsx"), /if \(!guest && upgradeOffersForFeature\(feature\)\.length === 0\) return null;/);
	assert.match(read("components/trial-left-badge.tsx"), /left <= 0 && upgradeOffersForFeature\(TRIAL_BUCKET_FEATURE\[bucket\]\)\.length === 0\) return null;/);
	// The one-press button says where the step can run instead of asking for a plan nobody sells.
	const button = read("packages/actioneditor-editor/editor/FullySearchableButton.tsx");
	assert.match(button, /upgradeOffersForFeature\("cloud_compute"\)\.length > 0 \? "upgrade" : "siteRunsNone"/);
	assert.equal(button.match(/reason: upgradeReason\(\)/g)?.length, 2);
	assert.match(read("lib/i18n/messages/en/editorPanelsB.json"), /"siteRunsNone": "This site does not run it on its own machines\. It runs in this browser/);
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		assert.match(read(`lib/i18n/messages/${lang}/editorPanelsB.json`), /"siteRunsNone": ".+"/, lang);
	}
});
