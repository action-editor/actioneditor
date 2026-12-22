import { defineIntegration } from "../define";

export default defineIntegration({
	id: "anthropic",
	label: "Claude (Anthropic)",
	kind: "llm",
	summary:
		"Answers AI Director, clip idea, writing and SVG requests with Claude, on the Anthropic key a person adds to their own account.",
	enabledWhen: [],
	// No env var switches it on: each person brings their own key. These seal the stored keys, and
	// every other credential kept on an account (lib/credentials/provider-credentials.ts): one secret for all.
	env: [
		{
			name: "CREDENTIALS_KEY",
			secret: true,
			about: "Seals the keys people add to their accounts (lib/credentials/seal.ts). Derived from GHL_SHARED_SECRET when unset.",
		},
		{
			name: "CREDENTIALS_KEY_PREVIOUS",
			secret: true,
			about: "Optional. The old CREDENTIALS_KEY during a rotation, so rows sealed with it still open.",
		},
	],
	// Its routes are core's and re-export nothing from here, so none are listed:
	// app/api/user/ai-keys and app/api/llm/own-key/complete.
	routes: [],
	webhooks: [],
	crons: [],
	// Core's tables (user_llm_keys, user_llm_key_uses, provider_usage), shared by every "your own AI key" provider.
	tables: ["user_llm_keys", "user_llm_key_uses", "provider_usage"],
	mcpTools: [],
	dependsOn: [
		"lib/llm/own-keys (the contract, the stored key, the uses and the routes app/api/user/ai-keys and app/api/llm/own-key/complete)",
		"lib/credentials/seal.ts (how a stored key is sealed)",
	],
});
