import { defineIntegration } from "../define";

export default defineIntegration({
	id: "agentcash",
	label: "AgentCash",
	kind: "paid-api",
	summary:
		"A pay-per-call API for AI agents at /api/agent (ShotStack renders, and translations by this site's AI where its owner sells them, paid per call in USDC over x402 or MPP), and a payment method: plans paid in USDC from a browser wallet or by an agent (/api/agent/checkout), monthly plans as prepaid months. It reports each payment to core payments.",
	enabledWhen: ["EVM_PAYEE_ADDRESS", "CDP_API_KEY_ID", "CDP_API_KEY_SECRET"],
	env: [
		{ name: "EVM_PAYEE_ADDRESS", secret: false, about: "Wallet that receives the USDC payments." },
		{ name: "CDP_API_KEY_ID", secret: true, about: "Coinbase Developer Platform key id (x402 facilitator)." },
		{ name: "CDP_API_KEY_SECRET", secret: true, about: "Coinbase Developer Platform key secret." },
		{ name: "BASE_URL", secret: false, about: "Public origin for the 402 realm; PUBLIC_APP_ORIGIN when unset. The published documents name the site's own address (lib/site/app-origin.ts)." },
		{ name: "MPP_SECRET_KEY", secret: true, about: "Optional. MPP (Tempo) challenge secret, 32+ random characters (openssl rand -hex 32). Unset: MPP is off; x402 still works. In production MPP also needs the KV store." },
		{ name: "MPP_OPERATOR_KEY", secret: true, about: "Optional. Private key of the payee; enables MPP session routes." },
	],
	routes: ["agent"],
	webhooks: [],
	crons: [],
	tables: ["agent_jobs"],
	mcpTools: [],
	dependsOn: [
		"integrations/shotstack (renderShotStack, getShotStackStatus, creditsFromSeconds through its index.ts; SHOTSTACK_API_KEY)",
		"lib/payments (the catalog, reportOrder, reportPrepaidPeriod, logPaymentEvent)",
		"integrations/highlevel-workflows (waySale, translateOnHouse, LANGUAGE_CHOICES, PAID_LIMITS through its index.ts: whether a run can be sold now, the site's own machines and AI, and its table paid_runs through lib/site/paid-runs.ts)",
		"lib/site/paid-ways.ts (which runs are sold here, and for how much)",
	],
	operatorSetup: {
		url: "https://portal.cdp.coinbase.com/projects/api-keys",
		label: "Coinbase Developer Platform: API keys",
		steps: "Optional USDC payments: create a CDP API key (id and secret) and set EVM_PAYEE_ADDRESS to the wallet that receives payments. The KV_* store is an Upstash Redis database (console.upstash.com).",
	},
});
