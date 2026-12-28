import { defineIntegration } from "../define";

// A person's own Apify account, reached with the API key they add in Settings → Keys. No env var
// switches it on and nothing runs on a key of the site's: whoever uses Apify pays Apify themselves.
export default defineIntegration({
	id: "apify",
	label: "Apify",
	kind: "data",
	summary: "Keeps a person's own Apify API key, in their browser or on their account, where they can share it with other people.",
	enabledWhen: [],
	env: [],
	// Its routes are core's: app/api/keys, app/api/keys/service and app/api/keys/shares.
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/keys/service-keys.ts (the list of keys of this kind)",
		"lib/credentials/provider-credentials.ts (the key kept on an account)",
		"lib/keys/device-service-keys.ts (the key kept in a browser)",
	],
});
