import { defineIntegration } from "../define";

export default defineIntegration({
	id: "turbopuffer",
	label: "turbopuffer",
	kind: "search",
	summary:
		"The search store for files kept in accounts: the cards, what was said and seen, and the vectors that find a moment by its meaning or its look. With a key of your own, this install keeps them in your turbopuffer account.",
	enabledWhen: ["TURBOPUFFER_API_KEY"],
	env: [
		{ name: "TURBOPUFFER_API_KEY", secret: true, about: "A turbopuffer API key of your own organization. It needs to read, write and list namespaces." },
		{ name: "TURBOPUFFER_REGION", secret: false, about: "Optional: the region the namespaces live in (default aws-us-east-1). Choose it once: records do not move with it." },
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/source/store/turbopuffer.ts (every request to the store)", "lib/settings/checks.ts (the Test button)"],
	operatorSetup: {
		url: "https://turbopuffer.com/dashboard",
		label: "turbopuffer: dashboard",
		steps: "Make an organization, then an API key that may read, write and list. Enter the key here; the region only if your namespaces are not in aws-us-east-1.",
	},
});
