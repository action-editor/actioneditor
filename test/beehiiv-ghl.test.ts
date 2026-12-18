import assert from "node:assert/strict";
import { test } from "node:test";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import {
	BEEHIIV_GHL_AFFILIATE_TAG,
	GHL_SAAS_LEVEL_TAGS,
	beehiivGhlReminderAutomationId,
	beehiivGhlWelcomeAutomationId,
	beehiivTagsForGhlPhase,
	beehiivTagsForGhlReferral,
} from "../integrations/beehiiv/referral";
import { ghlSaasLevelFromReferral } from "../lib/ghl/referral-level";
import { reminderAutomationKey } from "../lib/ghl/referral-access";

test("GHL phase tags always keep ghl-affiliate and swap the status tag", () => {
	const trial = beehiivTagsForGhlPhase("trial");
	assert.ok(trial.add.includes(BEEHIIV_GHL_AFFILIATE_TAG));
	assert.ok(trial.add.includes("ghl-trial"));
	assert.ok(trial.remove.includes("ghl-paid"));
	assert.ok(trial.remove.includes("ghl-unpaid"));

	const paid = beehiivTagsForGhlPhase("active");
	assert.ok(paid.add.includes("ghl-paid"));
	assert.ok(paid.remove.includes("ghl-trial"));
});

test("maps HighLevel Starter / Unlimited / SaaS prices onto BeeHiiv tags", () => {
	assert.equal(ghlSaasLevelFromReferral({ planName: "Starter" }), "97");
	assert.equal(ghlSaasLevelFromReferral({ planName: "Agency Starter $97" }), "97");
	assert.equal(ghlSaasLevelFromReferral({ planName: "Unlimited" }), "297");
	assert.equal(ghlSaasLevelFromReferral({ planName: "Agency Unlimited" }), "297");
	assert.equal(ghlSaasLevelFromReferral({ planName: "SaaS Pro" }), "497-saas");
	assert.equal(ghlSaasLevelFromReferral({ planName: "Agency Pro" }), "497-saas");
	assert.equal(ghlSaasLevelFromReferral({ conversionAmountCents: 29700 }), "297");
	assert.equal(ghlSaasLevelFromReferral({ conversionAmountCents: 497000 }), "497-saas");
	assert.equal(
		ghlSaasLevelFromReferral({ campaignName: "Supercharged SaaS Program" }),
		"497-saas",
	);
	assert.equal(
		ghlSaasLevelFromReferral({
			planName: "Starter",
			campaignName: "Supercharged SaaS Program",
		}),
		"97",
	);
	assert.equal(
		ghlSaasLevelFromReferral({ campaignName: "HighLevel Affiliate Program" }),
		null,
	);

	const saas = beehiivTagsForGhlReferral({
		phase: "trial",
		planName: "Agency Pro",
	});
	assert.ok(saas.add.includes(GHL_SAAS_LEVEL_TAGS["497-saas"]));
	assert.ok(saas.add.includes("ghl-trial"));
	assert.ok(saas.remove.includes(GHL_SAAS_LEVEL_TAGS["97"]));
	assert.ok(saas.remove.includes(GHL_SAAS_LEVEL_TAGS["297"]));

	const unknown = beehiivTagsForGhlReferral({
		phase: "lead",
		campaignName: "HighLevel Affiliate Program",
	});
	assert.ok(!unknown.add.includes(GHL_SAAS_LEVEL_TAGS["97"]));
	assert.ok(!unknown.remove.includes(GHL_SAAS_LEVEL_TAGS["97"]));
});

test("reminder kinds map to the matching BeeHiiv automation", () => {
	assert.equal(reminderAutomationKey("unpaid_7d"), "unpaid");
	assert.equal(reminderAutomationKey("grace_1d"), "grace");
	assert.equal(reminderAutomationKey("failed_billing_30d"), "failed_billing");
	// No automation is built in: each comes from the build's variable, else /admin → Site → Newsletter.
	assert.equal(beehiivGhlWelcomeAutomationId(), null);
	assert.equal(beehiivGhlReminderAutomationId("unpaid"), null);
	setSiteSettingsSnapshot({
		...SITE_SETTING_DEFAULTS,
		newsletter: { welcomeAutomationId: "aut_w", unpaidAutomationId: "aut_u", graceAutomationId: "aut_g", failedBillingAutomationId: "aut_f" },
	});
	try {
		assert.equal(beehiivGhlWelcomeAutomationId(), "aut_w");
		assert.equal(beehiivGhlReminderAutomationId("unpaid"), "aut_u");
		assert.equal(beehiivGhlReminderAutomationId("grace"), "aut_g");
		assert.equal(beehiivGhlReminderAutomationId("failed_billing"), "aut_f");
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}
});
