/**
 * Making a template from a source's item: the one place a source's edit
 * becomes a row.
 *
 * The item's edit is checked and tidied (./edit.ts), the person's values are
 * put into its merge fields, and the row is made by `createTemplateForUser`
 * (lib/editor/template-routes.ts), as for every template a person makes. A
 * source never writes a row itself.
 *
 * Server only with the default `createTemplate`; tested with one of its own
 * in test/template-sources.test.ts.
 */

import { isReservedMergeField, variableValueRefusal } from "../packs";
import { type TemplateRequirements, templateRequirements } from "../requires";
import { normalizeSourceEdit } from "./edit";
import type { TemplateSource, TemplateSourceItem } from "./types";

type CreateTemplate = (
	userId: string,
	body: { name: string; edit: Record<string, unknown>; parentTemplateId?: string | null },
) => Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string }>;

export interface InstantiateDeps {
	/** The sources to look in. Defaults to the ones present on this install. */
	sources?: readonly TemplateSource[];
	/** Defaults to `createTemplateForUser`. */
	createTemplate?: CreateTemplate;
}

export type InstantiateResult =
	| { ok: true; data: Record<string, unknown>; requires: TemplateRequirements }
	| { ok: false; status: number; error: string; code: InstantiateErrorCode; problems?: string[] };

export type InstantiateErrorCode = "bad_request" | "unknown_source" | "unknown_item" | "invalid_edit" | "invalid_variables" | "create_failed";

const MAX_VALUES = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function refuse(status: number, code: InstantiateErrorCode, error: string, problems?: string[]): InstantiateResult {
	return { ok: false, status, error, code, ...(problems?.length ? { problems } : {}) };
}

/**
 * The item's edit with the person's values in its merge fields. `values` is
 * keyed by a variable's id or its merge field; a key that names no variable
 * is refused, so a caller cannot write to a merge field the item did not
 * offer (the editor's own data is one).
 */
export function applySourceVariables(
	item: Pick<TemplateSourceItem, "variables">,
	edit: Record<string, unknown>,
	values: Record<string, unknown> | null | undefined,
): { ok: true; edit: Record<string, unknown> } | { ok: false; problems: string[] } {
	const entries = Object.entries(values ?? {});
	if (entries.length === 0) return { ok: true, edit };
	if (entries.length > MAX_VALUES) return { ok: false, problems: [`variables: more than ${MAX_VALUES} values`] };
	const problems: string[] = [];
	const set = new Map<string, string>();
	for (const [key, value] of entries) {
		const variable = item.variables.find((v) => v.id === key) ?? item.variables.find((v) => v.mergeField === key);
		if (!variable || isReservedMergeField(variable.mergeField)) {
			problems.push(`variables.${key}: is not a value this template takes`);
			continue;
		}
		const text = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
		if (text === null) {
			problems.push(`variables.${key}: must be text`);
			continue;
		}
		const refusal = variableValueRefusal(variable.type, text);
		if (refusal) {
			problems.push(`variables.${key}: ${refusal}`);
			continue;
		}
		if (set.has(variable.mergeField)) {
			problems.push(`variables.${key}: ${variable.mergeField} is given twice`);
			continue;
		}
		set.set(variable.mergeField, text);
		// Starters carry the value a second time under the variable's id.
		if (variable.id !== variable.mergeField && !isReservedMergeField(variable.id)) set.set(`\u0000${variable.id}`, text);
	}
	if (problems.length) return { ok: false, problems };

	const merge = Array.isArray(edit.merge) ? edit.merge.map((entry) => ({ ...(entry as Record<string, unknown>) })) : [];
	for (const [field, text] of set) {
		const onlyIfPresent = field.startsWith("\u0000");
		const find = onlyIfPresent ? field.slice(1) : field;
		const at = merge.findIndex((entry) => entry.find === find);
		if (at >= 0) merge[at] = { ...merge[at], replace: text };
		else if (!onlyIfPresent) merge.push({ find, replace: text });
	}
	return { ok: true, edit: { ...edit, merge } };
}

/**
 * Make `userId` a template from item `itemId` of source `sourceId`, with
 * `variables` filled in. Returns the new row as `createTemplateForUser`
 * returns it, and what the template needs.
 */
export async function instantiateFromSource(
	userId: string,
	sourceId: string,
	itemId: string,
	variables?: Record<string, unknown> | null,
	deps: InstantiateDeps = {},
): Promise<InstantiateResult> {
	if (typeof userId !== "string" || !userId) return refuse(400, "bad_request", "userId is required");
	if (typeof sourceId !== "string" || typeof itemId !== "string" || !sourceId || !itemId || itemId.length > 200) {
		return refuse(400, "bad_request", "sourceId and itemId are required");
	}
	if (variables != null && (typeof variables !== "object" || Array.isArray(variables))) {
		return refuse(400, "invalid_variables", "variables must be an object");
	}
	const sources = deps.sources ?? (await import("./index")).activeTemplateSources();
	const source = sources.find((s) => s.id === sourceId);
	if (!source) return refuse(404, "unknown_source", `No template source "${sourceId.slice(0, 40)}" here.`);

	const item = await source.get(itemId);
	if (!item) return refuse(404, "unknown_item", "That template is not offered here.");

	// Checked here whatever the source did: this is the last stop before a row.
	const normalized = normalizeSourceEdit(item.edit, { strict: source.ownEdits !== true });
	if (!normalized.ok) return refuse(422, "invalid_edit", "That template cannot be used: its contents did not pass the check.", normalized.errors);

	const filled = applySourceVariables(item, normalized.edit, variables);
	if (!filled.ok) return refuse(400, "invalid_variables", "Some values cannot be used.", filled.problems);

	const createTemplate: CreateTemplate = deps.createTemplate ?? ((await import("@/lib/editor/template-routes")).createTemplateForUser as unknown as CreateTemplate);
	const created = await createTemplate(userId, {
		name: item.name,
		edit: filled.edit,
		// A copy of a starter names the starter it came from, as a clone does.
		...(source.ownEdits && UUID.test(item.id) ? { parentTemplateId: item.id } : {}),
	});
	if (!created.ok) return refuse(created.status, "create_failed", created.error);
	return { ok: true, data: created.data, requires: templateRequirements(filled.edit) };
}
