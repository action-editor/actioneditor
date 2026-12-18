import { defineIntegration } from "../define";

// Action Editor for WordPress: the first host app (integrations/hosts). A site with the Action Editor
// plugin (a separate, GPL plugin) connects through /api/hosts, opens the hosted editor for its users at
// /host/editor, and keeps projects and media on the site. This folder is the browser side: the site's
// REST client, project sync, media source and the WordPress panels. README.md has how the pieces fit.
export default defineIntegration({
	id: "wordpress",
	label: "WordPress",
	kind: "host",
	summary: "WordPress sites with the Action Editor plugin, as a host app (integrations/hosts): the editor page a site opens, projects and media kept on the site, exports saved to its Media Library.",
	enabledWhen: [],
	env: [],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["integrations/hosts (connections, launches and the host session)"],
});
