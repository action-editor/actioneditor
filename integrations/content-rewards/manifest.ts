import { defineIntegration } from "../define";

// The public pages of campaigns that pay people for posting clips. No key and no account: a person reads
// them on a computer of their own with scripts/campaigns.ts, and the site keeps the list that makes.
export default defineIntegration({
	id: "content-rewards",
	label: "Content Rewards",
	kind: "data",
	summary: "Reads what the public page of a campaign says, so that a plan can name the campaigns that fit a business.",
	enabledWhen: [],
	env: [],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["scripts/campaigns.ts (reads the pages and loads the list)", "lib/business/campaigns.ts (the list, and what fits an industry)"],
});
