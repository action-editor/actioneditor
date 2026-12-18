import { defineIntegration } from "../define";

export default defineIntegration({
	id: "stripe",
	label: "Stripe",
	kind: "payment",
	summary:
		"A payment method: card payments through Stripe Checkout, embedded in the checkout sheet. Monthly plans are Stripe subscriptions and one-time purchases single payments, both at the catalog's price. It reports each payment to core payments, which owns the plan it grants.",
	enabledWhen: ["PUBLIC_STRIPE_PUBLISHABLE_KEY", "STRIPE_SECRET_KEY"],
	env: [
		{ name: "PUBLIC_STRIPE_PUBLISHABLE_KEY", secret: false, about: "Publishable key (pk_test_… or pk_live_…); public, Stripe.js loads with it." },
		{ name: "STRIPE_SECRET_KEY", secret: true, about: "Secret key (sk_test_… or sk_live_…), or a restricted key that can write Checkout Sessions and Subscriptions and read Invoices and Charges." },
		{ name: "STRIPE_WEBHOOK_SECRET", secret: true, about: "Signing secret (whsec_…) of the webhook endpoint posting to /api/stripe/webhook; without it every delivery is refused." },
		{ name: "STRIPE_PORTAL_URL", secret: false, about: "Optional: the customer portal's login link (https://billing.stripe.com/p/login/…), shown as where a buyer manages their card." },
	],
	routes: ["stripe"],
	webhooks: [{ path: "/api/stripe/webhook", verifiedBy: "Stripe-Signature (HMAC-SHA256 of the timestamp and body) with STRIPE_WEBHOOK_SECRET" }],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/payments (the catalog, payment_subscriptions/payment_orders/payment_events, what a payment does to the plan)"],
	operatorSetup: {
		url: "https://dashboard.stripe.com/apikeys",
		label: "Stripe: API keys",
		steps: "Copy the Publishable key and a Secret key from Developers → API keys. Under Developers → Webhooks add https://<your site>/api/stripe/webhook and copy its Signing secret (whsec_…).",
	},
});
