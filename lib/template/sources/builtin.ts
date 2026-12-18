/**
 * The site's built-in starters as a template source: the `is_builtin` rows of
 * `shotstack_templates` (seeded by scripts/seed-shotstack-builtin-templates.mjs).
 *
 * The rows come through the query the template list already runs
 * (`listTemplatesForUser`), asked as an account that owns nothing, so no
 * second copy of that query exists. Server only when the default loader is
 * used; `createBuiltinSource` with a loader of its own is pure.
 */

import { templateRequirements } from "../requires";
import { outputTypeOfEdit, pageOf, ratiosOfEdit, variablesOfEdit } from "./describe";
import type { TemplateSource, TemplateSourceItem } from "./types";

/** What the source reads of a template row. */
export interface BuiltinTemplateRow {
	id: string;
	name?: string | null;
	edit?: unknown;
	is_builtin?: boolean | null;
	kind?: string | null;
	thumbnail_url?: string | null;
}

export type BuiltinRowLoader = () => Promise<BuiltinTemplateRow[]>;

/** An account id no account has: the template list for it is the built-ins alone. */
const NOBODY = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadBuiltinRows(): Promise<BuiltinTemplateRow[]> {
	const { listTemplatesForUser } = await import("@/lib/editor/template-routes");
	const res = await listTemplatesForUser(NOBODY, { kind: "authoring" });
	if (!res.ok) throw new Error(`built-in templates: ${res.error}`);
	return res.data as BuiltinTemplateRow[];
}

function itemFromRow(row: BuiltinTemplateRow): TemplateSourceItem | null {
	// Whatever the loader returned, only a built-in row is this source's to offer.
	if (!row || row.is_builtin !== true || typeof row.id !== "string" || !row.id) return null;
	const edit = row.edit && typeof row.edit === "object" && !Array.isArray(row.edit) ? (row.edit as Record<string, unknown>) : null;
	if (!edit) return null;
	// Null for a starter nobody has made a picture of.
	const thumbnail = typeof row.thumbnail_url === "string" ? row.thumbnail_url : null;
	return {
		id: row.id,
		name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : "Untitled template",
		thumbnailUrl: thumbnail && /^https:\/\//.test(thumbnail) ? thumbnail : null,
		ratios: ratiosOfEdit(edit),
		outputType: outputTypeOfEdit(edit),
		variables: variablesOfEdit(edit),
		requires: templateRequirements(edit),
		edit,
	};
}

export function createBuiltinSource(loadRows: BuiltinRowLoader = loadBuiltinRows): TemplateSource {
	const items = async () => {
		const out: TemplateSourceItem[] = [];
		for (const row of await loadRows()) {
			const item = itemFromRow(row);
			if (item) out.push(item);
		}
		return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
	};
	return {
		id: "builtin",
		label: "Starter templates",
		ownEdits: true,
		async list(input) {
			return pageOf(await items(), input);
		},
		async get(itemId) {
			if (typeof itemId !== "string" || !UUID.test(itemId)) return null;
			return (await items()).find((item) => item.id === itemId) ?? null;
		},
	};
}

export const builtinTemplateSource: TemplateSource = createBuiltinSource();
