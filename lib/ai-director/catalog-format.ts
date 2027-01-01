/**
 * How the Director reads its tool catalog: names grouped by prefix in the
 * system prompt, and one tool's fields on request. Pure, so the server (from
 * the registry) and a guest's tab (from the generated browser-tool list) write
 * the same lines.
 */

export interface DirectorToolDescriptor {
	name: string;
	description: string;
	inputSchema: { type?: string; properties?: Record<string, unknown>; required?: string[] };
}

/** "editor: editor_open, editor_add_text, …" one line per prefix. */
export function catalogTextFor(names: readonly string[]): string {
	const groups = new Map<string, string[]>();
	for (const name of names) {
		const split = name.indexOf("_");
		const group = split > 0 ? name.slice(0, split) : "other";
		const list = groups.get(group) ?? [];
		list.push(name);
		groups.set(group, list);
	}
	return [...groups.entries()].map(([group, list]) => `${group}: ${list.join(", ")}`).join("\n");
}

interface FieldSpec {
	description?: string;
	enum?: unknown[];
	anyOf?: Array<{ enum?: unknown[] }>;
}

/** Shown of a long list: the decoder holds the answer to all of it. */
const VALUES_SHOWN = 20;

/**
 * A field's listed values, where its words do not name them. A model in the browser is held to them and was not
 * told them: "Make the video square" became the operation "setTiming" of ten (2026-12-30).
 */
function fieldValues(spec: FieldSpec | undefined, words: string): string {
	const values = (spec?.enum ?? spec?.anyOf?.find((either) => either.enum)?.enum ?? []).filter((value): value is string => typeof value === "string");
	if (values.every((value) => words.includes(value))) return "";
	return ` (${values.slice(0, VALUES_SHOWN).join("|")}${values.length > VALUES_SHOWN ? "|…" : ""})`;
}

/** The first sentence of the description and up to 24 fields, required ones starred, with their listed values unless `values` is off. */
export function schemaTextFor(tool: DirectorToolDescriptor, values = true): string {
	const props = (tool.inputSchema.properties ?? {}) as Record<string, FieldSpec>;
	const required = new Set(tool.inputSchema.required ?? []);
	const fields = Object.entries(props)
		.slice(0, 24)
		.map(([key, spec]) => {
			const desc = typeof spec?.description === "string" ? spec.description.slice(0, 140) : "";
			const label = `${required.has(key) ? `${key}*` : key}${values ? fieldValues(spec, desc) : ""}`;
			return desc ? `${label} — ${desc}` : label;
		});
	const blurb = tool.description.split(/(?<=\.)\s/)[0]?.slice(0, 360) ?? "";
	return [`${tool.name}: ${blurb}`, ...fields].filter(Boolean).join("\n");
}
