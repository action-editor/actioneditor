import { defineIntegration } from "../define";

// ShotStack's cloud render API (shotstack.io). Staging renders (watermarked, free) come from a
// workspace action; production renders are sold through AgentCash.
// README.md has what is and is not ShotStack here.
export default defineIntegration({
	id: "shotstack",
	label: "ShotStack",
	kind: "compute",
	summary: "Cloud renders on ShotStack: staging renders from the workspace, production renders through AgentCash.",
	enabledWhen: [],
	env: [
		{ name: "SHOTSTACK_STAGING_API_KEY", secret: true, about: "Staging (watermarked) renders." },
		{ name: "SHOTSTACK_API_KEY", secret: true, about: "Production renders (AgentCash sells them)." },
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"shotstack_renders (core's render record; this integration writes its own renders there)",
		"users.shotstack_api_key_encrypted (a person's own ShotStack key, use_own_key)",
		"lib/template/normalize.ts (toTextBackground, the template format's text-background shape)",
	],
	operatorSetup: {
		url: "https://dashboard.shotstack.io",
		label: "Shotstack dashboard",
		steps: "Optional cloud rendering: copy the Stage and Production API keys from the dashboard.",
	},
});
