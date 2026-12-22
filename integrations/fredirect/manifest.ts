import { defineIntegration } from "../define";

// A person's own fRedirect account (fredirect.com, its own app since 2026-12-02), connected with
// the Connect button: fRedirect hands back an API key on that account, kept sealed with the
// person's account here. README.md has the setup.
export default defineIntegration({
	id: "fredirect",
	label: "fRedirect",
	kind: "marketing",
	summary: "Short links from a person's own fRedirect accounts (this site's fRedirect and any copies they run, one the default): list, make and count them in the editor, the pipeline agent's call to action and the MCP link tools.",
	enabledWhen: ["FREDIRECT_CLIENT_SECRET"],
	env: [
		{ name: "FREDIRECT_ORIGIN", secret: false, about: "fRedirect's address. Default https://fredirect.com." },
		{ name: "FREDIRECT_CLIENT_ID", secret: false, about: "This app's id in fRedirect's CONNECT_CLIENTS secret. Default actioneditor." },
		{ name: "FREDIRECT_CLIENT_SECRET", secret: true, about: "The secret listed for this app in fRedirect's CONNECT_CLIENTS." },
	],
	routes: ["fredirect"],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: ["link_list", "link_domains", "link_create", "link_stats"],
	dependsOn: ["lib/credentials/provider-credentials.ts (the person's key, provider 'fredirect')"],
	operatorSetup: {
		url: "https://fredirect.com",
		label: "fRedirect",
		steps: "Optional short links through fRedirect: the client secret must match the one listed for this app in fRedirect's CONNECT_CLIENTS.",
	},
});
