import { defineIntegration } from "../define";

export default defineIntegration({
	id: "highlevel-chat",
	label: "HighLevel chat",
	kind: "support",
	summary:
		"\"Ask our team\" in the AI Director: a person's question goes to the site's HighLevel Conversations inbox on their contact, and the team's replies come back to the Director's Help view (and by email when they have left).",
	enabledWhen: [],
	env: [],
	routes: ["highlevel-chat"],
	webhooks: [{ path: "/api/highlevel-chat/webhook", verifiedBy: "X-GHL-Signature (HighLevel's Ed25519 key)" }],
	crons: [],
	tables: ["support_threads", "support_messages", "help_facts"],
	mcpTools: [],
	dependsOn: [
		"lib/ghl (location tokens, webhook signature)",
		"lib/site/settings.ts (supportChat, supportChatLocationId, supportChatProviderId, supportChatInvite, supportChatDailyLimit, supportChatEmailAway, supportChatWidgetId)",
		"lib/support-chat/widget.ts (HighLevel's chat widget on the landing page, for people with no account)",
		"lib/plan/entitlements-read.ts (who may ask)",
		"lib/help/learned*.ts (help facts learned from answered questions: admin → Questions)",
	],
	requiredFor: ["\"Ask our team\" in the AI Director: off until the site owner picks who can ask (admin → Site)"],
	operatorSetup: {
		url: "https://marketplace.gohighlevel.com",
		label: "HighLevel developer portal",
		steps:
			"Reinstall this site's HighLevel app on the location that receives questions, so it holds the conversations permissions. Optional: add a conversation provider to the app with delivery URL <site>/api/highlevel-chat/webhook and put its id on the Site page. Then choose who can ask on the Site page. For people with no account, paste a HighLevel chat widget's code (Sites → Chat Widget → Get Code) on the Site page: it shows on the landing page only.",
	},
});
