import { defineIntegration } from "../define";

export default defineIntegration({
	id: "webhook-publisher",
	label: "Webhook",
	kind: "publishing",
	summary:
		"People give an https address and a signing secret, and each post is sent there as signed JSON: for Zapier, Make, n8n, a vendor's shim or their own script. This install holds no key. Posts now only: a post cannot be scheduled through it. Without it, posting goes through HighLevel and Upload-Post only.",
	enabledWhen: [],
	env: [],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/posting (the publisher contract, the post history in publish_receipts, and publisher_connections: the record of a person's address and secret)",
		"lib/rss/public-url.ts (requestPublicUrl: public addresses only, no redirects, sent to the address that was checked)",
		"SOCIAL_PUBLISHERS (a comma list of publisher ids; leaving webhook-publisher out removes it)",
	],
});
