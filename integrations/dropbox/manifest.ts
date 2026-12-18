import { defineIntegration } from "../define";

export default defineIntegration({
	id: "dropbox",
	label: "Dropbox",
	kind: "storage",
	summary:
		"People sign in to their own Dropbox account, and Dropbox shared links they paste become linked media, read through Dropbox's API. They can also choose a Dropbox folder for what they upload or make (./writer.ts). Without the app, Dropbox sign-in is not offered: public file links still download (dl=1) and a public folder's share page can be read for reference imports.",
	enabledWhen: ["DROPBOX_APP_KEY", "DROPBOX_APP_SECRET"],
	env: [
		{
			name: "DROPBOX_APP_KEY",
			secret: false,
			about: "App key of the Dropbox app people sign in to.",
		},
		{ name: "DROPBOX_APP_SECRET", secret: true, about: "That app's secret." },
		{
			name: "DROPBOX_REDIRECT_URI",
			secret: false,
			about: "Optional. Where Dropbox returns people; defaults to this site's /api/dropbox/callback. It must be listed in the Dropbox app.",
		},
	],
	routes: ["dropbox"],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/storage/providers (the storage provider contract and registry)",
		"lib/share/links.ts (share_links: the record of a pasted link and its linked files)",
		"lib/storage/connections.ts (storage_connections: the record of a person's Dropbox sign-in)",
		"lib/share/folder-files.ts (reads the share page for no-app mode, each address checked)",
	],
	operatorSetup: {
		url: "https://www.dropbox.com/developers/apps",
		label: "Dropbox App Console",
		steps: "Create app → Scoped access → Full Dropbox. Permissions: account_info.read, files.metadata.read, files.content.read, files.content.write, sharing.read (then Submit). Settings: add https://<your site>/api/dropbox/callback as a redirect URI; copy the App key and App secret.",
	},
});
