import { defineIntegration } from "../define";

export default defineIntegration({
	id: "hosted-store",
	label: "Hosted search store",
	kind: "search",
	summary:
		"The search store of another Action Editor site, for an install with no turbopuffer key of its own. That site keeps this install's records apart from everyone else's and charges a prepaid balance for what is indexed, kept and searched. A turbopuffer key of your own, when set, is used instead.",
	enabledWhen: ["SOURCE_STORE_HOSTED_KEY"],
	env: [
		{ name: "SOURCE_STORE_HOSTED_KEY", secret: true, about: "The key the hosting site made for this install (it starts aest_). It is shown there once." },
		{ name: "SOURCE_STORE_HOSTED_URL", secret: false, about: "Optional: the address of the site that hosts the store. Unset uses the Action Editor project's own site." },
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/source/store/endpoint.ts (where store requests go)", "lib/store-hosting (the hosting site's side)", "lib/settings/checks.ts (the Test button)"],
});
