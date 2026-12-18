import { defineIntegration } from "../define";

// Hosts: external programs that open the hosted editor for their own users (WordPress first; later
// Framer, Shopify, other developers' apps). Connections, signed launches, the narrow host session,
// own-account linking and the cloud gate. README.md here.
export default defineIntegration({
	id: "hosts",
	label: "Hosts",
	kind: "host",
	summary: "External apps that open the hosted editor: host app registry, connections proved by key, signed launches into /host/editor, a narrow host session for cloud work, own-account linking and the cloud gate.",
	enabledWhen: [],
	// No variables: whether /host/editor is served is the hostEditor site setting (/admin → Site).
	env: [],
	routes: ["hosts"],
	webhooks: [],
	crons: [],
	tables: ["host_apps", "host_connections", "host_users", "host_launch_nonces", "host_usage"],
	mcpTools: [],
	dependsOn: [
		"lib/oauth (a host connects through the app's OAuth server, scope host:connect)",
		"GHL_SHARED_SECRET (host sessions are signed with a key derived from it)",
	],
});
