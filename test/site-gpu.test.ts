/**
 * The site's cloud as a place work runs (lib/site/site-gpu.ts): who sees "Cloud GPU" for AI images
 * and video and "Cloud" for transcription (only where someone could run it there: the backend runs
 * it, and a plan is on sale, Free accounts get credits, or their plan has it), the settings the owner
 * picks, the manifest field pages read, the Run on choices and routing without it, free credits
 * opening it without a plan, and MCP runOn refusing "site" when it is hidden.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn, schemaFunction, schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";
import { routeGoesToCloudFirst, routeOptions, shownRoute, workRunOptions, workRunUp, type WorkRunOnContext } from "../lib/browser-ai/run-on";
import { pickRunner } from "../lib/compute/work-routes";
import { resolveRunOn, scheduledRunOnFor, withRunOnPick } from "../lib/mcp/run-on-arg";
import { RunOnError } from "../lib/mcp/scheduled-run-on";
import { buildSiteManifest } from "../lib/site/manifest";
import {
	cloudSoldNow,
	parseSiteSetting,
	SITE_SETTING_DEFAULTS,
	setCreditPacksOnSaleForTests,
	siteCloudOffersNow,
	siteGpuOfferNow,
	setSiteSettingsSnapshot,
	siteSettingsFromRows,
} from "../lib/site/settings";
import { AccessInputError, boughtCreditsTotal, checkProductShape, cloudCreditsInput, unlocksInput } from "../lib/access/types";
import { parseSiteCloudOffers, parseSiteGpuOffer, siteCloudOffer, siteCloudUnlock, siteGpuOffer, siteGpuShown } from "../lib/site/site-gpu";
import { trialAdmission } from "../lib/plan/trial-credits";
import { _resetSiteGpuOfferForTests, siteCloudForEveryoneKnown, siteCloudForMe } from "../packages/actioneditor-editor/services/site-gpu-offer";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

test("shown only where someone could run it: served, then sold or credits for everyone, else the entitled", () => {
	assert.equal(siteGpuOffer("auto", { serves: true, sold: true, credits: false }), "everyone");
	assert.equal(siteGpuOffer("auto", { serves: true, sold: false, credits: true }), "everyone");
	assert.equal(siteGpuOffer("auto", { serves: true, sold: false, credits: false }), "entitled");
	// The backend off: nobody could run it here, whatever is sold.
	assert.equal(siteGpuOffer("auto", { serves: false, sold: true, credits: true }), "nobody");
	assert.equal(siteCloudOffer({ serves: false, sold: true, credits: true }), "nobody");
});

test("hide wins over what the site serves, sells and gives", () => {
	assert.equal(siteGpuOffer("hide", { serves: true, sold: true, credits: true }), "nobody");
});

test("free credits open the cloud without a plan until they are spent", () => {
	assert.equal(siteCloudUnlock({ guest: true, cloud: false, creditsLeft: 5 }), "signup");
	assert.equal(siteCloudUnlock({ guest: false, cloud: true }), undefined);
	assert.equal(siteCloudUnlock({ guest: false, cloud: false, creditsLeft: 3 }), undefined);
	assert.equal(siteCloudUnlock({ guest: false, cloud: false, creditsLeft: 0 }), "upgrade");
	assert.equal(siteCloudUnlock({ guest: false, cloud: false }), "upgrade");
	const imageCtx: WorkRunOnContext = { guest: false, cloud: false, desktopUp: false, inDesktopApp: false, machineConnected: false, hfUp: false, creditsLeft: 2 };
	assert.equal(workRunOptions("imageGen", imageCtx).find((o) => o.value === "site")?.unlock, undefined);
	assert.equal(workRunOptions("imageGen", { ...imageCtx, creditsLeft: 0 }).find((o) => o.value === "site")?.unlock, "upgrade");
});

test("Cloud beside Transcribe follows the same rule", () => {
	const shown = { guest: false, cloud: true, onMachine: false };
	assert.ok(routeOptions(shown).some((o) => o.value === "box-first"));
	assert.deepEqual(
		routeOptions({ ...shown, cloudShown: false }).map((o) => o.value),
		["auto", "browser-first"],
	);
	assert.equal(shownRoute("box-first", { ...shown, cloudShown: false }), "browser-first");
	assert.equal(routeGoesToCloudFirst("box-first", { ...shown, cloudShown: false }), false);
	// A Free account with transcription credits left may keep Cloud first.
	assert.equal(routeGoesToCloudFirst("box-first", { guest: false, cloud: false, creditsLeft: 4 }), true);
	assert.equal(routeGoesToCloudFirst("box-first", { guest: false, cloud: false, creditsLeft: 0 }), false);
});

test("an account sees it when offered to everyone, or to the entitled and it has cloud", () => {
	assert.equal(siteGpuShown("everyone", false), true);
	assert.equal(siteGpuShown("entitled", true), true);
	assert.equal(siteGpuShown("entitled", false), false);
	assert.equal(siteGpuShown("nobody", true), false);
	assert.equal(parseSiteGpuOffer("nobody"), "nobody");
	assert.equal(parseSiteGpuOffer("maybe"), null);
});

test("the settings: auto by default, auto or hide, credits on by default", () => {
	assert.equal(SITE_SETTING_DEFAULTS.siteGpuChoice, "auto");
	assert.equal(parseSiteSetting("siteGpuChoice", "hide"), "hide");
	// "show" was a choice once: read as auto.
	assert.equal(parseSiteSetting("siteGpuChoice", "show"), "auto");
	assert.equal(parseSiteSetting("siteGpuChoice", "off"), undefined);
	assert.equal(siteSettingsFromRows([{ key: "siteGpuChoice", value: "hide" }]).siteGpuChoice, "hide");
	assert.equal(SITE_SETTING_DEFAULTS.freeCloudCredits, true);
	assert.equal(parseSiteSetting("freeCloudCredits", false), false);
	assert.equal(siteSettingsFromRows([{ key: "freeCloudCredits", value: false }]).freeCloudCredits, false);
});

test("siteGpuOfferNow and siteCloudOffersNow read each lane, plans on sale and credits", () => {
	const base = { ...SITE_SETTING_DEFAULTS, listedSites: [] };
	const noCredits = { ...base, freeCloudCredits: false };
	assert.equal(siteGpuOfferNow({ ...base, backend: false }, true), "nobody");
	assert.equal(siteGpuOfferNow({ ...base, backendLanes: ["transcribe"] }, true), "nobody");
	assert.equal(siteGpuOfferNow({ ...noCredits, backendLanes: ["comfy"] }, false), "entitled");
	assert.equal(siteGpuOfferNow({ ...noCredits, backendLanes: ["comfy"] }, true), "everyone");
	assert.equal(siteGpuOfferNow({ ...base, backendLanes: ["comfy"] }, false), "everyone");
	assert.equal(siteGpuOfferNow({ ...base, siteGpuChoice: "hide" }, true), "nobody");
	assert.deepEqual(siteCloudOffersNow({ ...noCredits, backendLanes: ["transcribe"], siteGpuChoice: "hide" }, false), { comfy: "nobody", transcribe: "entitled" });
	assert.deepEqual(siteCloudOffersNow({ ...base, siteGpuChoice: "hide" }, false), { comfy: "nobody", transcribe: "everyone" });
});

test("the manifest carries the offers for pages", () => {
	const settings = { ...SITE_SETTING_DEFAULTS, listedSites: [], backend: false };
	const off = buildSiteManifest({ origin: "https://site.example", env: {}, settings, payments: [] }).backend;
	assert.equal(off.siteGpu, "nobody");
	assert.deepEqual(off.cloud, { comfy: "nobody", transcribe: "nobody" });
	const on = buildSiteManifest({ origin: "https://site.example", env: {}, settings: { ...settings, backend: true }, payments: [] }).backend;
	assert.deepEqual(on.cloud, { comfy: "everyone", transcribe: "everyone" });
	assert.deepEqual(parseSiteCloudOffers({ comfy: "nobody" }), { comfy: "nobody", transcribe: "entitled" });
});

test("free credits off on the site: no account is eligible for them", () => {
	const src = read("lib/plan/entitlements-read.ts");
	assert.match(src, /!siteSettings\(\)\.freeCloudCredits \? \{ \.\.\.value, trialEligible: false \}/);
	assert.match(src, /return withSiteCredits\(hit\.value\)/);
	assert.match(src, /return withSiteCredits\(value\)/);
});

const ctx: WorkRunOnContext = { guest: false, cloud: false, desktopUp: false, inDesktopApp: false, machineConnected: false, hfUp: true };

test("Run on leaves Cloud GPU out when the site does not offer it", () => {
	assert.ok(workRunOptions("imageGen", ctx).some((o) => o.value === "site"));
	const without = workRunOptions("imageGen", { ...ctx, siteGpu: false });
	assert.deepEqual(
		without.map((o) => o.value),
		["gpu", "huggingface"],
	);
	assert.equal(workRunUp({ ...ctx, siteGpu: false }).site, false);
});

test("pickRunner never lands on a site that is not up", () => {
	assert.equal(pickRunner(["gpu", "site"], { gpu: false, site: false }), "gpu");
	assert.equal(pickRunner(["gpu", "huggingface", "site"], { huggingface: true, site: false }), "huggingface");
	assert.equal(pickRunner(["gpu", "site"], { gpu: false }), "site");
	assert.equal(pickRunner(["site"], { site: false }), "site");
});

test("MCP runOn: site is refused for GPU work when hidden, and kept for other work", () => {
	assert.equal(resolveRunOn("editor_generate_image", {}, "site"), "cloud");
	assert.throws(() => resolveRunOn("editor_generate_image", {}, "site", { siteGpu: false }), (e: unknown) => e instanceof RunOnError && /does not run editor_generate_image/.test(e.message));
	assert.throws(() => withRunOnPick("editor_generate_image", {}, "site", { siteGpu: false }), RunOnError);
	assert.throws(() => scheduledRunOnFor("editor_generate_image", {}, "site", { siteGpu: false }), RunOnError);
	assert.equal(resolveRunOn("editor_generate_image", {}, "hf", { siteGpu: false }), "hf");
	// Transcription is not GPU work: the site's own CPU lanes stay as they are.
	assert.equal(resolveRunOn("source_transcribe", {}, "site", { siteGpu: false }), "cloud");
});

test("the routes pass the site's offer; the menus and settings rows read it", () => {
	assert.match(read("app/api/mcp/route.ts"), /siteGpu: siteGpuOfferNow\(\) !== "nobody"/);
	assert.match(read("lib/mcp/invoke-core.ts"), /siteGpu: siteGpuOfferNow\(\) !== "nobody"/);
	assert.match(read("packages/actioneditor-editor/components/RunOnChoice.tsx"), /siteGpuShown\(useSiteGpuOffer\(\), cloud\)/);
	assert.match(read("packages/actioneditor-editor/editor/settings/GenerationRoutes.tsx"), /useSiteGpuOffer\(\)/);
	assert.match(read("packages/actioneditor-editor/services/gpu-machine.ts"), /siteGpu: await siteGpuForMe\(\)/);
	assert.match(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"), /siteGpuForMe\(\)/);
	assert.match(read("app/(workspace)/workspace/settings/site/site-client.tsx"), /site-gpu-choice/);
	assert.match(read("app/(workspace)/workspace/settings/site/site-client.tsx"), /free-cloud-credits/);
	assert.match(read("packages/actioneditor-editor/components/RunOnChoice.tsx"), /useRunOnContext\(field\)/);
	assert.match(read("components/transcribe-button.tsx"), /siteCloudOfferKnown\("transcribe"\)/);
});

// ─── Credit packs (Admin → Access products that add cloud credits) ─────────────

test("a credit pack on sale counts as selling cloud processing", () => {
	const base = { ...SITE_SETTING_DEFAULTS, listedSites: [], freeCloudCredits: false, backendLanes: ["comfy", "transcribe"] };
	setCreditPacksOnSaleForTests(false);
	assert.equal(cloudSoldNow(), false);
	assert.equal(siteGpuOfferNow(base), "entitled");
	setCreditPacksOnSaleForTests(true);
	assert.equal(cloudSoldNow(), true);
	assert.equal(siteGpuOfferNow(base), "everyone");
	assert.deepEqual(siteCloudOffersNow(base), { comfy: "everyone", transcribe: "everyone" });
	// Still nobody where the backend does not run it, and hide still wins.
	assert.equal(siteGpuOfferNow({ ...base, backend: false }), "nobody");
	assert.equal(siteGpuOfferNow({ ...base, siteGpuChoice: "hide" }), "nobody");
	setCreditPacksOnSaleForTests(false);
	assert.match(read("lib/site/settings.ts"), /\.gt\("cloud_credits", 0\)/);
	assert.match(read("app/api/site/settings/route.ts"), /cloudOnSale: cloudSoldNow\(\)/);
});

test("a pack's credits: whole numbers, paid once, and it may unlock nothing else", () => {
	assert.equal(cloudCreditsInput(50), 50);
	assert.equal(cloudCreditsInput("100"), 100);
	assert.equal(cloudCreditsInput(0), 0);
	assert.throws(() => cloudCreditsInput(-1), AccessInputError);
	assert.throws(() => cloudCreditsInput(2.5), AccessInputError);
	assert.throws(() => cloudCreditsInput("lots"), AccessInputError);
	assert.deepEqual(unlocksInput([], { allowNone: true }), []);
	assert.throws(() => unlocksInput([]), AccessInputError);
	checkProductShape({ unlocks: [], cloud_credits: 50, billing: "one_time" });
	checkProductShape({ unlocks: ["everything"], cloud_credits: 0, billing: "monthly" });
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 50, billing: "monthly" }), /paid once/);
	assert.throws(() => checkProductShape({ unlocks: [], cloud_credits: 0, billing: "one_time" }), /unlocks, or give it cloud credits/);
});

test("bought credits add up per paid order and per grant", () => {
	assert.equal(boughtCreditsTotal([], []), 0);
	assert.equal(
		boughtCreditsTotal(
			[
				{ product: "a", credits: 50 },
				{ product: "a", credits: 50 },
			],
			[{ product: "b", credits: 20 }],
		),
		120,
	);
});

test("the schema has the pack column, the spend ledger and its atomic spend", () => {
	assert.equal(schemaColumn("access_products", "cloud_credits"), '"cloud_credits" integer DEFAULT 0 NOT NULL');
	assert.match(schemaTableStatements("cloud_credit_spends"), /UNIQUE \("user_id", "bucket", "ref_id"\);/);
	assert.match(schemaFunction("consume_bought_credit"), /pg_advisory_xact_lock/);
	assert.ok(schemaHasRls("cloud_credit_spends"));
	const grants = schemaPrivileges("consume_bought_credit");
	assert.match(grants, /^REVOKE ALL ON FUNCTION "public"\."consume_bought_credit"\(.*\) FROM PUBLIC;$/m);
	assert.doesNotMatch(grants, /TO "(anon|authenticated)"/);
});

test("bought credits are spent after the free ones, by every credit path", () => {
	const credits = read("lib/plan/trial-credits.ts");
	assert.match(credits, /if \(await freeCreditsUsable\(userId, supabase\)\) \{[\s\S]*consume_trial_credit[\s\S]*return consumeBoughtCredit\(/);
	assert.match(credits, /consume_bought_credit/);
	assert.match(credits, /remaining: \(eligible \? remaining : 0\) \+ bought/);
	assert.match(credits, /!\(await freeCreditsUsable\(job\.userId, supabase\)\) && \(await boughtCreditsLeft\(job\.userId, supabase\)\) <= 0/);
	assert.match(read("app/api/ai-director/ask/route.ts"), /cloudCreditsUsable\(userId\)/);
	// A Director question's credit names its job, so a failed question gives it back.
	const ask = read("app/api/ai-director/ask/route.ts");
	assert.match(ask, /consumeTrialCharges\(userId, directorTrialCharges\(turn\.threadId, turn\.turn\), \{ jobId \}\)/);
	assert.match(ask, /\.insert\(\{\s*id: jobId,/);
	assert.match(ask, /if \(tookCredit\) \{[\s\S]*status: "error"/);
});

test("packs are sold on Settings → Plan and in the upgrade prompt, and set in Admin → Access", () => {
	assert.match(read("packages/actioneditor-editor/editor/settings/PlanPanel.tsx"), /<CreditPackOffers \/>/);
	assert.match(read("components/feature-upgrade-dialog.tsx"), /<CreditPackOffers \/>/);
	assert.match(read("components/credit-pack-offers.tsx"), /\/api\/access\/credit-packs/);
	assert.match(read("app/api/access/credit-packs/route.ts"), /creditPackOffers\(\)/);
	assert.match(read("src/screens/admin-access.tsx"), /access-cloud-credits/);
	assert.match(read("lib/access/admin.ts"), /its credits stay/);
});

test("a site that runs nothing on its own machines offers no credit, however many the account holds", async () => {
	try {
		// Answered before any balance is read: this test has no database to read one from.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, backend: false });
		assert.equal(await trialAdmission("u1", "cloud_transcribe"), null);
		assert.equal(await trialAdmission("u1", "vision_index"), null);
		// The backend on, but not for transcription.
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, backend: true, backendLanes: ["comfy"] });
		assert.equal(await trialAdmission("u1", "cloud_transcribe"), null);
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}
});

test("a transcription that fails names the site's cloud only where it is open to the account", async () => {
	try {
		_resetSiteGpuOfferForTests("nobody", "nobody");
		assert.equal(await siteCloudForMe("transcribe"), false);
		assert.equal(siteCloudForEveryoneKnown(), false);
		_resetSiteGpuOfferForTests("nobody", "everyone");
		assert.equal(await siteCloudForMe("transcribe"), true);
		assert.equal(siteCloudForEveryoneKnown(), true);
		// On a machine that runs HighLevel workflow steps nothing goes there: a step's work runs where the step says.
		const onMachine = async (id: string) => {
			Object.assign(globalThis, { window: { __workerInstanceId: id } });
			return siteCloudForMe("transcribe");
		};
		assert.deepEqual([await onMachine("wf-hfspace-c-co1"), await onMachine("wf-clore-c-house-editor-1"), await onMachine("hfspace-u1")], [false, false, true]);
	} finally {
		delete (globalThis as { window?: unknown }).window;
		_resetSiteGpuOfferForTests();
	}
	const button = read("components/transcribe-button.tsx");
	assert.match(button, /const cloudOpen = await siteCloudForMe\("transcribe"\);\s*if \(cloudOpen && getEditorHost\(\)\.identity\.promptForAccount\)/);
	assert.match(button, /if \(cloudOpen && cloudHandoff && localFailureGoesToCloud\(msg\)\)/);
	assert.match(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /if \(await siteCloudForMe\("transcribe"\)\) \{\s*cloudRetryRef\.current\?\.\(\);/);
	assert.match(read("lib/clip/pipeline.ts"), /!localFailureGoesToCloud\(msg\) \|\| !\(await siteCloudForMe\("transcribe"\)\)/);
	for (const f of ["caption-generation.ts", "mcp-editor-ops/captions.ts"]) {
		assert.match(read(`packages/actioneditor-editor/services/${f}`), /compute\.cloud && \(await .*siteCloudForMe\("transcribe"\)\)/, f);
	}
});
