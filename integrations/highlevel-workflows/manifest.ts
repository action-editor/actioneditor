import { defineIntegration } from "../define";

export default defineIntegration({
	id: "highlevel-workflows",
	label: "HighLevel workflow triggers and actions",
	kind: "automation",
	summary:
		"Optional building blocks in HighLevel's workflow builder: Action Editor events start a location's workflows (custom triggers), and workflow steps start Action Editor work (custom actions), on the location where the app is installed.",
	enabledWhen: ["GHL_WORKFLOW_ACTION_SECRET"],
	env: [
		{
			name: "GHL_WORKFLOW_ACTION_SECRET",
			secret: true,
			about:
				"Any long random string. Set the same value as the X-AE-Workflow-Secret header on every action, the subscription URL and the options URL in the marketplace app's Workflow modules. Unset: the routes refuse every call.",
		},
		{
			name: "GHL_WORKFLOW_RESUME_URL",
			secret: false,
			about:
				"Optional. HighLevel's resume address for actions with Pause execution on; unset uses https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action. \"off\": long actions answer at once with a jobId instead of pausing the workflow.",
		},
		{
			name: "GHL_WORKFLOWS_ON_SHARED_LOCATION",
			secret: false,
			about:
				"1 lets the site's shared HighLevel location (GHL_SHARED_LOCATION_ID) use the triggers and actions too, on that location's HighLevel bill. Unset: only people's own locations.",
		},
	],
	routes: ["highlevel-workflows"],
	webhooks: [
		{ path: "/api/highlevel-workflows/subscriptions", verifiedBy: "X-AE-Workflow-Secret header (GHL_WORKFLOW_ACTION_SECRET), and the location must have the app installed" },
		{ path: "/api/highlevel-workflows/actions", verifiedBy: "X-AE-Workflow-Secret header, and the location must have the app installed and be linked to an account" },
		{ path: "/api/highlevel-workflows/options", verifiedBy: "X-AE-Workflow-Secret header" },
	],
	crons: [],
	tables: ["ghl_workflow_subscriptions", "ghl_workflow_runs", "ghl_workflow_limits", "ghl_workflow_sweeps", "ghl_workflow_backends"],
	// ghl_workflow_payers (who pays, policy.ts), ghl_workflow_paid and paid_runs (paid runs, paid-store.ts)
	// too: add them here once supabase/schema.sql is rebuilt with their migrations.
	mcpTools: [],
	dependsOn: [
		"lib/ghl (location tokens, SSO payload, installs)",
		"lib/mcp/invoke-core.ts (actions run the same tools a person or agent runs)",
		"lib/fleet/upkeep.ts (the trigger sweep and resumes run on traffic)",
		"lib/plan/entitlements-read.ts and lib/storage/usage.ts",
	],
	operatorSetup: {
		url: "https://marketplace.gohighlevel.com",
		label: "HighLevel developer portal",
		steps:
			"Set GHL_WORKFLOW_ACTION_SECRET. Run `pnpm exec tsx scripts/highlevel-workflow-modules.ts` and create each trigger and action it prints under Modules → Workflow in the marketplace app, with the X-AE-Workflow-Secret header. Submit them for review. Locations installed before the workflows.readonly and workflows.write scopes were added must reinstall the app. Paid runs on this site's own machines and AI are set up in /admin → Paid workflow runs; they also need the charges.readonly and charges.write scopes on the app, and every location to be installed again after a meter was saved there.",
	},
});
