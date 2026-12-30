import { defineIntegration } from "../define";

// A person's own Apify account, reached with the API key they add in Settings → Keys. No env var
// switches it on, and whoever uses Apify pays Apify themselves. One thing can run on a key of the
// site's, where its owner adds one: the first reading of a new person's own posts (lib/site-ai/apify.ts).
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
		"lib/site-ai/apify.ts (the site's own key)",
	],
});
