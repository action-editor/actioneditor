import { defineIntegration } from "../define";

export default defineIntegration({
	id: "upload-post",
	label: "Upload-Post",
	kind: "publishing",
	summary:
		"People paste their own Upload-Post API key (free or paid) and post to the social accounts under it, including X, Threads, Bluesky, Discord, Telegram, Mastodon and WordPress. This install holds no Upload-Post key: each person's plan there decides what they can post. Without it, posting goes through HighLevel only.",
	enabledWhen: [],
	env: [
		{
			name: "UPLOAD_POST_SIGNUP_URL",
			secret: false,
			about: "Optional. Where the 'get a free Upload-Post account' link goes (an affiliate link); defaults to ours, https://upload-post.com/?ref=TDXZ8KPC, which carries a coupon for up to 30% off the monthly subscription.",
		},
		{ name: "UPLOAD_POST_API_BASE", secret: false, about: "Optional. Upload-Post's API address; defaults to https://api.upload-post.com/api." },
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/posting (the publisher contract, the post history in publish_receipts, and publisher_connections: the record of a person's key)",
		"SOCIAL_PUBLISHERS (a comma list of publisher ids; leaving upload-post out removes it)",
	],
	operatorSetup: {
		url: "https://app.upload-post.com/api-keys",
		label: "Upload-Post: API keys",
		steps: "Optional. People add their own Upload-Post key in Settings; these are only for a shared test key or a sign-up link.",
	},
});
