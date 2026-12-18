/**
 * What to enter in a HighLevel marketplace app (Modules → Workflows) for every
 * trigger and action in the catalog, for one site's address. Read by
 * scripts/highlevel-workflow-modules.ts and Admin → Webhooks, so the setup
 * instructions cannot drift from the routes.
 *
 * Every module carries the header X-AE-Workflow-Secret, whose value is the
 * site's GHL_WORKFLOW_ACTION_SECRET: never filled in here, the owner pastes it.
 */

import { ACTION_BRANCHES, ACTIONS, TRIGGERS } from "./catalog";

export const WORKFLOW_SECRET_HEADER_NAME = "X-AE-Workflow-Secret";

export interface ModuleFilter {
	field: string;
	title: string;
	type: string;
	options?: { label: string; value: string }[];
	optionsUrl?: string;
}

export interface ModuleField {
	referenceKey: string;
	label: string;
	type: string;
	required: boolean;
	options?: { label: string; value: string }[];
	optionsUrl?: string;
	help?: string;
}

export interface TriggerModule {
	key: string;
	name: string;
	description: string;
	subscriptionUrl: string;
	filters: ModuleFilter[];
	samplePayload: Record<string, unknown>;
}

export interface ActionModule {
	key: string;
	name: string;
	description: string;
	url: string;
	pauseExecution: boolean;
	branches: { id: string; name: string }[];
	fields: ModuleField[];
	sampleResponse: Record<string, unknown>;
}

export interface WorkflowModules {
	site: string;
	header: string;
	triggers: TriggerModule[];
	actions: ActionModule[];
}

export function workflowModules(siteAddress: string): WorkflowModules {
	const site = siteAddress.replace(/\/+$/, "");
	const optionsUrl = (source: string) => `${site}/api/highlevel-workflows/options?source=${source}`;
	return {
		site,
		header: WORKFLOW_SECRET_HEADER_NAME,
		triggers: TRIGGERS.map((t) => ({
			key: t.key,
			name: t.name,
			description: t.description,
			subscriptionUrl: `${site}/api/highlevel-workflows/subscriptions`,
			filters: t.filters.map((f) => ({
				field: f.field,
				title: f.title,
				type: f.type,
				...(f.options ? { options: f.options } : {}),
				...(f.dynamic ? { optionsUrl: optionsUrl(f.dynamic) } : {}),
			})),
			samplePayload: t.sample,
		})),
		actions: ACTIONS.map((a) => ({
			key: a.key,
			name: a.name,
			description: a.description,
			url: `${site}/api/highlevel-workflows/actions?action=${a.key}`,
			pauseExecution: !!a.long,
			branches: ACTION_BRANCHES.map((b) => ({ id: b.id, name: b.name })),
			fields: a.fields.map((f) => ({
				referenceKey: f.key,
				label: f.label,
				type: f.type,
				required: !!f.required,
				...(f.options ? { options: f.options } : {}),
				...(f.dynamic ? { optionsUrl: optionsUrl(f.dynamic) } : {}),
				...(f.help ? { help: f.help } : {}),
			})),
			sampleResponse: { ok: true, branchId: "done", reason: "", ...a.sample },
		})),
	};
}
