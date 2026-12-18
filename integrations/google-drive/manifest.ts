import { defineIntegration } from "../define";

export default defineIntegration({
	id: "google-drive",
	label: "Google Drive",
	kind: "storage",
	summary:
		"Google Drive folders and files shared as 'Anyone with the link' become linked media, read in place through the Drive API with an API key. Without a key, public links are still read from Google's own pages, best-effort. With this install's OAuth client, people connect their own Drive (drive.file only) to save their uploads or what they make in a folder the app makes there.",
	enabledWhen: ["GOOGLE_DRIVE_API_KEY"],
	env: [
		{
			name: "GOOGLE_DRIVE_API_KEY",
			secret: true,
			about: "Drive API key the server lists and reads public links with (restricted to the Drive API).",
		},
		{
			name: "GOOGLE_DRIVE_API_REFERER",
			secret: false,
			about: "Sent as Referer when the server's key is restricted to a site.",
		},
		{
			name: "PUBLIC_GOOGLE_DRIVE_API_KEY",
			secret: false,
			about: "Browser key for a guest's tab and the desktop app, locked to this site's referrers.",
		},
		{
			name: "GOOGLE_DRIVE_CLIENT_ID",
			secret: false,
			about: "Optional. OAuth client (Web application) people connect their own Drive with, to save files there (scope drive.file). The Drive API must be on in its project. Unset: the Google sign-in client (GOOGLE_SIGN_IN_CLIENT_ID and _SECRET) is used.",
		},
		{ name: "GOOGLE_DRIVE_CLIENT_SECRET", secret: true, about: "That client's secret." },
		{
			name: "GOOGLE_DRIVE_REDIRECT_URI",
			secret: false,
			about: "Optional. Where Google returns people; defaults to this site's /api/google-drive/callback. It must be listed on the OAuth client.",
		},
	],
	routes: ["google-drive"],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/storage/providers (the storage provider contract and registry)",
		"lib/share/links.ts (share_links: the record of a pasted link and its linked files)",
		"lib/share/folder-files.ts (reads Google's pages for no-app mode, each address checked)",
		"lib/storage/connections.ts (storage_connections: the record of a person's Drive sign-in)",
		"lib/storage/output-destination.ts (a destination in the person's Drive: ./writer.ts)",
	],
	operatorSetup: {
		url: "https://console.cloud.google.com/apis/credentials",
		label: "Google Cloud: Credentials",
		steps: "Turn on the Google Drive API (APIs & Services → Library), make an API key restricted to it, and on your Web application OAuth client add https://<your site>/api/google-drive/callback as a redirect URI. The client of Sign in with Google is used when GOOGLE_DRIVE_CLIENT_* are unset.",
	},
});
