import { defineIntegration } from "../define";

export default defineIntegration({
	id: "highlevel",
	label: "HighLevel (marketing and posting)",
	kind: "marketing",
	summary:
		"Every account as a contact on the app's shared HighLevel location, tagged with how it arrived, its site, its newsletter choice, the plans it bought and its lifetime licences, for HighLevel workflows to act on. HighLevel's tokens, the marketplace app and the contacts API are core (lib/ghl); its account storage is this plugin's (storage.ts and the files behind it).",
	enabledWhen: [],
	env: [
		{
			name: "HIGHLEVEL_SIGNUP_URL",
			secret: false,
			about: "Optional. Where the 'start a HighLevel trial' link in Settings goes; defaults to the app's HighLevel referral link.",
		},
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/posting (the publisher contract and the post history in publish_receipts; this plugin is also a publisher)",
		"lib/ghl (tokens for the shared location and for locations people link)",
		"lib/marketing (the events it acts on and marketing_subscriptions)",
		"lib/ghl/contact-mirror.ts (the contacts API on the shared location, and users.ghl_contact_id)",
	],
	operatorSetup: {
		url: "https://marketplace.gohighlevel.com/apps",
		label: "HighLevel Marketplace: My Apps",
		steps: "Only to connect people's HighLevel accounts (social posting, media): create an app, add the redirect URI https://<your site>/api/ghl/auth/callback, and copy its Client ID and Client Secret into the HIGHLEVEL secret.",
	},
});
