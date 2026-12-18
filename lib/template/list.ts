export type ShotstackTemplateListItem = {
	id: string;
	name: string;
	is_builtin?: boolean;
	user_id?: string | null;
	kind?: string;
};

/**
 * GET /api/{editor,ghl,extension}/shotstack-templates returns a raw array.
 * A few callers historically expected `{ templates: [...] }`. Accept both
 * (and `{ data: [...] }`) so a shape mismatch cannot empty the Generate picker.
 */
export function parseShotstackTemplateList(
	body: unknown,
): ShotstackTemplateListItem[] {
	const raw = Array.isArray(body)
		? body
		: body && typeof body === "object"
			? ((body as { templates?: unknown }).templates ??
				(body as { data?: unknown }).data)
			: null;
	if (!Array.isArray(raw)) return [];
	const out: ShotstackTemplateListItem[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const id = (item as { id?: unknown }).id;
		if (typeof id !== "string" || !id) continue;
		const name = (item as { name?: unknown }).name;
		const row: ShotstackTemplateListItem = {
			id,
			name: typeof name === "string" && name.trim() ? name : "Untitled template",
		};
		if ("is_builtin" in item) row.is_builtin = !!(item as { is_builtin?: unknown }).is_builtin;
		const kind = (item as { kind?: unknown }).kind;
		if (typeof kind === "string" && kind) row.kind = kind;
		const userId = (item as { user_id?: unknown }).user_id;
		if (typeof userId === "string") row.user_id = userId;
		else if (userId === null) row.user_id = null;
		out.push(row);
	}
	return out;
}
