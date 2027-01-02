/**
 * What to enter in a HighLevel marketplace app (Modules → Workflows) for every
 * trigger and action in the catalog, for one site's address. Read by
 * scripts/highlevel-workflow-modules.ts and Admin → Webhooks, so the setup
 * instructions cannot drift from the routes.
 *
 * Every module carries the header X-AE-Workflow-Secret, whose value is the
 * site's GHL_WORKFLOW_ACTION_SECRET: never filled in here, the owner pastes it.
 */

import { siteName } from "@/lib/site/name";
import { ACTION_BRANCHES, ACTIONS, type OptionsSource, TRIGGERS, type Variables } from "./catalog";

export const WORKFLOW_SECRET_HEADER_NAME = "X-AE-Workflow-Secret";

/**
 * HighLevel's type "Dynamic": one field, or filter, whose content HighLevel asks this site for, naming the location.
 * It takes one per entry, so all lists of the location's own things are in it. Its key is the same everywhere.
 */
export const DYNAMIC_FIELD = "DYNAMIC";

/** Of the type Dynamic: the address HighLevel asks, which needs the secret header too, and the names of the lists in it. */
interface Asked {
	url?: string;
	shows?: string[];
}

export interface ModuleFilter extends Asked {
	field: string;
	title: string;
	type: string;
	options?: { label: string; value: string }[];
}

export interface ModuleField extends Asked {
	referenceKey: string;
	label: string;
	type: string;
	required: boolean;
	options?: { label: string; value: string }[];
	help?: string;
}

/** A value the later steps of a workflow can use: HighLevel's "custom variable". */
export interface ModuleVariable {
	name: string;
	/** The field of the sample it is. */
	reference: string;
	type: "string" | "numerical" | "boolean" | "array";
}

export interface TriggerModule {
	key: string;
	name: string;
	description: string;
	subscriptionUrl: string;
	filters: ModuleFilter[];
	samplePayload: Record<string, unknown>;
	variables: ModuleVariable[];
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
	variables: ModuleVariable[];
}

export interface WorkflowModules {
	site: string;
	header: string;
	triggers: TriggerModule[];
	actions: ActionModule[];
}

/** An entry's fields in their order, with its lists as one Dynamic field at the place of the first. */
function withDynamic<T extends { dynamic?: OptionsSource }, M>(all: readonly T[], plain: (field: T) => M, dynamic: (lists: T[]) => M): M[] {
	const lists = all.filter((f) => f.dynamic);
	return all.filter((f) => !f.dynamic || f === lists[0]).map((f) => (f.dynamic ? dynamic(lists) : plain(f)));
}

/** HighLevel wants a variable's type to be that of its value in the sample. */
function moduleVariables(variables: Variables, sample: Record<string, unknown>): ModuleVariable[] {
	return Object.entries(variables).map(([reference, name]) => {
		const value = sample[reference];
		const type = Array.isArray(value) ? "array" : typeof value === "number" ? "numerical" : typeof value === "boolean" ? "boolean" : "string";
		return { name, reference, type };
	});
}

/** A text of the catalog, with this site's name in place of Action Editor's. */
export function inSiteName(text: string, name = siteName()): string {
	return text.replaceAll("Action Editor", () => name);
}

/** `name`: what the steps call this site, as their choices do (options.ts). */
export function workflowModules(siteAddress: string, name = siteName()): WorkflowModules {
	const site = siteAddress.replace(/\/+$/, "");
	// HighLevel's portal refuses a text that names HighLevel, so a site with such a name keeps the catalog's own words.
	const named = (text: string) => (/highlevel|\bghl\b/i.test(name) ? text : inSiteName(text, name));
	const optionsUrl = (kind: "action" | "trigger", key: string) => `${site}/api/highlevel-workflows/options?${kind}=${key}`;
	return {
		site,
		header: WORKFLOW_SECRET_HEADER_NAME,
		triggers: TRIGGERS.map((t) => ({
			key: t.key,
			name: t.name,
			description: named(t.description),
			subscriptionUrl: `${site}/api/highlevel-workflows/subscriptions`,
			filters: withDynamic<(typeof t.filters)[number], ModuleFilter>(
				t.filters,
				(f) => ({ field: f.field, title: f.title, type: f.type, ...(f.options ? { options: f.options } : {}) }),
				(lists) => ({ field: DYNAMIC_FIELD, title: lists.map((f) => f.title).join(", "), type: DYNAMIC_FIELD, url: optionsUrl("trigger", t.key), shows: lists.map((f) => f.title) }),
			),
			samplePayload: t.sample,
			variables: moduleVariables(t.variables, t.sample),
		})),
		actions: ACTIONS.map((a) => {
			const sampleResponse = { ok: true, branchId: "done", reason: "", ...a.sample };
			return {
				key: a.key,
				name: a.name,
				description: named(a.description),
				url: `${site}/api/highlevel-workflows/actions?action=${a.key}`,
				pauseExecution: !!a.long,
				branches: ACTION_BRANCHES.map((b) => ({ id: b.id, name: b.name })),
				fields: withDynamic<(typeof a.fields)[number], ModuleField>(
					a.fields,
					(f) => ({
						referenceKey: f.key,
						label: f.label,
						type: f.type,
						required: !!f.required,
						...(f.options ? { options: f.options } : {}),
						...(f.help ? { help: named(f.help) } : {}),
					}),
					(lists) => ({ referenceKey: DYNAMIC_FIELD, label: "From your account", type: DYNAMIC_FIELD, required: false, url: optionsUrl("action", a.key), shows: lists.map((f) => f.label) }),
				),
				sampleResponse,
				variables: moduleVariables(a.variables, sampleResponse),
			};
		}),
	};
}
