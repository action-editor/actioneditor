/**
 * What a HighLevel location or agency pastes for each workflow backend
 * (integrations/highlevel-workflows/settings.ts checks it): used by Settings → Keys and the
 * Workflows card. Labels are message keys in `highLevelWorkflows`. Browser-safe, no I/O.
 */

export type WorkflowFieldLabel =
	| "fieldApiKey"
	| "fieldToken"
	| "fieldOrganization"
	| "fieldUrl"
	| "fieldSecret"
	| "fieldKeep"
	| "fieldMax"
	| "fieldCap"
	| "fieldProject"
	| "fieldMediaKeep"
	| "fieldMediaMax";

export interface WorkflowField {
	name: string;
	/** A password input, never shown again. */
	secret: boolean;
	label: WorkflowFieldLabel;
	optional?: boolean;
	number?: boolean;
	placeholder?: string;
}

export const WORKFLOW_BACKEND_PROVIDERS = ["anthropic", "openai", "gemini", "huggingface", "clore", "salad", "site"] as const;
export type WorkflowBackendProvider = (typeof WORKFLOW_BACKEND_PROVIDERS)[number];

/** A Clore or SaladCloud pool's sizes (integrations/highlevel-workflows/pool.ts): optional, with defaults. */
export const WORKFLOW_POOL_FIELDS: readonly WorkflowField[] = [
	{ name: "keep", secret: false, label: "fieldKeep", optional: true, number: true, placeholder: "1" },
	{ name: "max", secret: false, label: "fieldMax", optional: true, number: true, placeholder: "2" },
	{ name: "mediaKeep", secret: false, label: "fieldMediaKeep", optional: true, number: true, placeholder: "0" },
	{ name: "mediaMax", secret: false, label: "fieldMediaMax", optional: true, number: true, placeholder: "1" },
	{ name: "cap", secret: false, label: "fieldCap", optional: true, number: true, placeholder: "" },
];

export const WORKFLOW_FIELDS: Readonly<Record<WorkflowBackendProvider, readonly WorkflowField[]>> = {
	anthropic: [{ name: "apiKey", secret: true, label: "fieldApiKey" }],
	openai: [{ name: "apiKey", secret: true, label: "fieldApiKey" }],
	gemini: [{ name: "apiKey", secret: true, label: "fieldApiKey" }],
	huggingface: [{ name: "token", secret: true, label: "fieldToken" }],
	clore: [{ name: "apiKey", secret: true, label: "fieldApiKey" }, ...WORKFLOW_POOL_FIELDS],
	salad: [
		{ name: "apiKey", secret: true, label: "fieldApiKey" },
		{ name: "organization", secret: false, label: "fieldOrganization" },
		{ name: "project", secret: false, label: "fieldProject", optional: true, placeholder: "default" },
		...WORKFLOW_POOL_FIELDS,
	],
	site: [
		{ name: "url", secret: false, label: "fieldUrl" },
		{ name: "secret", secret: true, label: "fieldSecret" },
	],
};

/** What was typed into the fields. An empty one is not sent: when a key is replaced, its machines keep their sizes and cap. */
export function typedFields(values: Readonly<Record<string, string>>): Record<string, string> {
	return Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== ""));
}

export function isWorkflowBackendProvider(v: unknown): v is WorkflowBackendProvider {
	return typeof v === "string" && (WORKFLOW_BACKEND_PROVIDERS as readonly string[]).includes(v);
}
