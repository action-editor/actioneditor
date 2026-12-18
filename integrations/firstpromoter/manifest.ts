import { defineIntegration } from "../define";

export default defineIntegration({
	id: "firstpromoter",
	label: "FirstPromoter",
	kind: "affiliate",
	summary:
		"The feed for HighLevel referral access: receives the HighLevel Affiliate Portal's postbacks (it runs on FirstPromoter) and hands each referral's state to the core, which decides what access it grants.",
	enabledWhen: ["FIRSTPROMOTER_POSTBACK_SECRET"],
	env: [
		{
			name: "FIRSTPROMOTER_POSTBACK_SECRET",
			secret: true,
			about: "Shared token in the postback URLs (?token=) or the Authorization: Bearer header.",
		},
	],
	routes: ["firstpromoter"],
	webhooks: [{ path: "/api/firstpromoter/postbacks", verifiedBy: "FIRSTPROMOTER_POSTBACK_SECRET token" }],
	crons: [],
	tables: ["firstpromoter_events"],
	mcpTools: [],
	dependsOn: ["lib/ghl/referral-lifecycle.ts (recordGhlReferralUpdate, applyGhlReferralLifecycle)"],
	requiredFor: [
		"HighLevel referral access: without it, people who sign up to HighLevel through the affiliate link never get access",
	],
	operatorSetup: {
		url: "https://app.firstpromoter.com",
		label: "FirstPromoter",
		steps: "Optional affiliate tracking: FIRSTPROMOTER_POSTBACK_SECRET is any long random string, also entered in FirstPromoter's postback settings.",
	},
});
