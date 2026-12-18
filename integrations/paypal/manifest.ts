import { defineIntegration } from "../define";

export default defineIntegration({
	id: "paypal",
	label: "PayPal",
	kind: "payment",
	summary:
		"A payment method: monthly plans as PayPal subscriptions and one-time purchases as PayPal orders. It reports each payment to core payments, which owns the plan it grants.",
	enabledWhen: ["PUBLIC_PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"],
	env: [
		{ name: "PAYPAL_ENV", secret: false, about: "sandbox (default) or live: which PayPal API the server calls, and the browser's links to PayPal." },
		{ name: "PUBLIC_PAYPAL_CLIENT_ID", secret: false, about: "REST app client id; public, the JS SDK loads with it." },
		{ name: "PAYPAL_CLIENT_SECRET", secret: true, about: "REST app secret." },
		{ name: "PAYPAL_WEBHOOK_ID", secret: false, about: "The webhook posting to /api/paypal/webhook; without it every delivery is refused." },
		{ name: "PUBLIC_PAYPAL_PLAN_STARTER", secret: false, about: "PayPal plan (P-…) billing Action Editor monthly." },
		{ name: "PUBLIC_PAYPAL_PLAN_TEAM", secret: false, about: "PayPal plan billing Team monthly." },
	],
	routes: ["paypal"],
	webhooks: [{ path: "/api/paypal/webhook", verifiedBy: "PayPal's verify-webhook-signature API against PAYPAL_WEBHOOK_ID" }],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/payments (the catalog, payment_subscriptions/payment_orders/payment_events, what a payment does to the plan)",
	],
	operatorSetup: {
		url: "https://developer.paypal.com/dashboard/applications/live",
		label: "PayPal Developer: Apps & Credentials",
		steps: "Open Apps & Credentials (Live), create or open a REST app: its Client ID is PUBLIC_PAYPAL_CLIENT_ID and its Secret is PAYPAL_CLIENT_SECRET. On the same app add a webhook for https://<your site>/api/paypal/webhook (all events) and copy its Webhook ID. Settings → Install setup can create the plans (PUBLIC_PAYPAL_PLAN_*) for you.",
	},
});
