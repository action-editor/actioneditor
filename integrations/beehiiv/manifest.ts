import { defineIntegration } from "../define";

export default defineIntegration({
	id: "beehiiv",
	label: "BeeHiiv",
	kind: "marketing",
	summary:
		"The newsletter list: subscribes the people who say yes, tags paying members, and runs the HighLevel referral welcome and reminder automations. Its webhook reports subscription changes back to the core's marketing record.",
	enabledWhen: ["BEEHIIV_API_KEY"],
	env: [
		{ name: "BEEHIIV_API_KEY", secret: true, about: "BeeHiiv API key." },
		{ name: "BEEHIIV_PUBLICATION_ID", secret: false, about: "The publication people subscribe to (pub_…), unless /admin → Site names it. Without one, nobody is subscribed." },
		{ name: "BEEHIIV_WEBHOOK_TOKEN", secret: true, about: "Shared token in the webhook URL (?token=…): BeeHiiv does not sign deliveries." },
		{ name: "BEEHIIV_GHL_WELCOME_AUTOMATION_ID", secret: false, about: "Optional: the HighLevel referral welcome automation (aut_…)." },
		{ name: "BEEHIIV_GHL_UNPAID_AUTOMATION_ID", secret: false, about: "Optional: the unpaid-after-trial reminder automation." },
		{ name: "BEEHIIV_GHL_GRACE_AUTOMATION_ID", secret: false, about: "Optional: the grace-period reminder automation." },
		{ name: "BEEHIIV_GHL_FAILED_BILLING_AUTOMATION_ID", secret: false, about: "Optional: the failed-billing reminder automation." },
	],
	routes: ["beehiiv"],
	webhooks: [{ path: "/api/beehiiv/webhook", verifiedBy: "shared token (?token=) matching BEEHIIV_WEBHOOK_TOKEN" }],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/marketing (the events it acts on, consent, marketing_subscriptions and marketing_events)",
		"lib/ghl/referral-access.ts and lib/ghl/referral-level.ts (referral phases and plan levels)",
	],
	operatorSetup: {
		url: "https://developers.beehiiv.com/welcome/create-an-api-key",
		label: "beehiiv: create an API key",
		steps: "In beehiiv's Settings → Integrations → API, create a key. The publication id (pub_…) is shown on the same page. BEEHIIV_WEBHOOK_TOKEN is any long random string you make up and put in the webhook's address.",
	},
});
