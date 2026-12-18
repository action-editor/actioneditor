import { defineIntegration } from "../define";

export default defineIntegration({
	id: "highlevel-payments",
	label: "HighLevel payments",
	kind: "payment",
	summary:
		"A payment method: the buyer pays a HighLevel invoice in the operator's own HighLevel sub-account, with whatever payment provider that sub-account has connected (Stripe, PayPal, NMI, …). The install uses a Private Integration token the operator made there, never our HighLevel app, and reads each invoice back from HighLevel to learn it was paid. One-time purchases only for now.",
	enabledWhen: ["HIGHLEVEL_PAYMENTS_TOKEN"],
	env: [
		{
			name: "HIGHLEVEL_PAYMENTS_TOKEN",
			secret: true,
			about:
				"A Private Integration token from the operator's own sub-account (Settings → Private Integrations) with invoices.readonly, invoices.write, contacts.readonly, contacts.write and users.readonly.",
		},
		{
			name: "HIGHLEVEL_PAYMENTS_LOCATION_ID",
			secret: false,
			about:
				"The sub-account (location) id that takes the money, from Settings → Business Profile or the address bar. Unset: the site's shared HighLevel location (GHL_SHARED_LOCATION_ID, else Admin → Site).",
		},
		{
			name: "HIGHLEVEL_PAYMENTS_LIVE_MODE",
			secret: false,
			about: "true to take real money. Anything else makes test-mode invoices, paid with the payment provider's test cards.",
		},
		{
			name: "HIGHLEVEL_PAYMENTS_USER_ID",
			secret: false,
			about: "Optional: the HighLevel user invoices are made as. Unset: on the site's shared HighLevel location, the user posts are made as; elsewhere the sub-account's first admin (needs users.readonly).",
		},
	],
	routes: ["highlevel-payments"],
	webhooks: [
		{
			path: "/api/highlevel-payments/notify",
			verifiedBy: "nothing to verify: it only makes the install read its pending invoices back from HighLevel with its own token (optional, from a HighLevel workflow)",
		},
	],
	crons: ["/api/cron/highlevel-payments-sweep"],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/payments (the catalog and access products, payment_orders, what a payment does to the plan)"],
	operatorSetup: {
		url: "https://app.gohighlevel.com/",
		label: "HighLevel: Settings → Private Integrations",
		steps:
			"In your own sub-account, connect a payment provider under Payments → Integrations. Then under Settings → Private Integrations create one with the scopes listed above, copy its token, and enter it here with the location id. Leave live mode off until a test-card payment has gone through.",
	},
});
