/**
 * lib/mcp/tools/templates.ts — Server-runtime MCP tools for template CRUD.
 *
 * These are the non-render half of template authoring: list, inspect, rename,
 * and delete templates. They reuse the same access-scoped helpers as the app
 * editor routes (lib/editor/template-routes.ts), operating on the
 * caller's internal user id (ctx.userId).
 *
 * The heavy authoring op — actually composing images/videos/text/backgrounds
 * with transitions into a template — runs browser-side (`template_author`,
 * defined in ./generation.ts) so it goes through the exact editor pipeline that
 * saves a re-editable, renderable template. Verify results with
 * `template_render_image`.
 */

import {
	cloneTemplateForUser,
	deleteTemplateForUser,
	getTemplateByIdForUser,
	listTemplatesForUser,
	patchTemplateForUser,
} from "@/lib/editor/template-routes";
import { listTemplateSourceItems, templateFromSource } from "@/lib/template/sources/catalog";
import {
	type JsonSchemaNode,
	type ToolDef,
	McpToolError,
	reqString,
} from "../types";

/** A template summary row from template_list. */
const TEMPLATE_SUMMARY: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		width: { type: ["number", "null"] },
		height: { type: ["number", "null"] },
		isBuiltin: { type: "boolean" },
		updatedAt: { type: "string" },
		kind: { type: "string" },
		parentTemplateId: { type: ["string", "null"] },
		pipelineId: { type: ["string", "null"] },
		mergeRowId: { type: ["string", "null"] },
	},
	required: ["id", "name"],
};

interface ShotstackClipLike {
	asset?: { type?: string; src?: string; text?: string };
	start?: number | string;
	length?: number | string;
	position?: string;
	transition?: { in?: string; out?: string };
}
interface ShotstackEditLike {
	timeline?: { tracks?: Array<{ clips?: ShotstackClipLike[] }>; background?: string };
	output?: { size?: { width?: number; height?: number } };
}

function num(v: unknown, fallback = 0): number {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) {
		return Number(v);
	}
	return fallback;
}

/**
 * Resolve a dot/bracket path against an object, e.g.
 * "timeline.tracks[0].clips[1].asset.text" or "output.size.width".
 * Returns { found, value }.
 */
function getByPath(
	root: unknown,
	path: string,
): { found: boolean; value: unknown } {
	const segments = path
		.replace(/\[(\w+)\]/g, ".$1")
		.split(".")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	let cur: unknown = root;
	for (const seg of segments) {
		if (cur == null || typeof cur !== "object") return { found: false, value: undefined };
		const idx = /^\d+$/.test(seg) ? Number(seg) : seg;
		cur = (cur as Record<string | number, unknown>)[idx];
		if (cur === undefined) return { found: false, value: undefined };
	}
	return { found: true, value: cur };
}

/**
 * Accept either `templateId` or `id` — template_list returns rows keyed as
 * `id`, so clients naturally pass `id` back into get/rename/delete.
 */
function requireTemplateId(args: Record<string, unknown>): string {
	const v = args.templateId ?? args.id;
	if (typeof v !== "string" || !v.trim()) {
		throw new McpToolError('"templateId" (or "id") is required', 400);
	}
	return v.trim();
}

/** Compact, model-friendly summary of a template's ShotStack edit. */
function summarizeEdit(edit: ShotstackEditLike | null | undefined) {
	const tracks = edit?.timeline?.tracks ?? [];
	const size = edit?.output?.size;
	let clipCount = 0;
	const layers = tracks.map((track, trackIndex) => {
		const clips = (track.clips ?? []).map((c) => {
			clipCount++;
			return {
				type: c.asset?.type ?? "unknown",
				start: num(c.start),
				length: num(c.length, 5),
				...(c.asset?.src ? { src: c.asset.src } : {}),
				...(c.asset?.text ? { text: c.asset.text } : {}),
				...(c.position ? { position: c.position } : {}),
				...(c.transition?.in ? { transitionIn: c.transition.in } : {}),
				...(c.transition?.out ? { transitionOut: c.transition.out } : {}),
			};
		});
		return { trackIndex, clips };
	});
	return {
		width: size?.width ?? null,
		height: size?.height ?? null,
		background: edit?.timeline?.background ?? null,
		trackCount: tracks.length,
		clipCount,
		layers,
	};
}

export const templateTools: ToolDef[] = [
	{
		name: "template_list",
		description:
			"List the caller's video templates (ShotStack edits), newest first. Returns id, name, dimensions, updatedAt, and whether it's a read-only built-in. Optional `search` filters by name. Also returns `total` and `returned`. Use template_get to inspect one, or pipeline_set_generate_section to assign it to an aspect ratio a pipeline generates.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				search: { type: "string", description: "Case-insensitive name substring filter." },
				kind: {
					type: "string",
					enum: ["authoring", "instance", "all"],
					description:
						"authoring = masters + forks + builtins; instance = generate outputs; all = everything.",
					default: "authoring",
				},
				limit: { type: "number", description:
					"Max templates to return (cap 500).",
				default: 50, },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				total: { type: "number" },
				returned: { type: "number" },
				templates: { type: "array", items: TEMPLATE_SUMMARY },
			},
			required: ["total", "returned", "templates"],
		},
		async handler(args, ctx) {
			const kindArg =
				args.kind === "instance" || args.kind === "all" || args.kind === "authoring"
					? args.kind
					: "authoring";
			const res = await listTemplatesForUser(ctx.userId, { kind: kindArg });
			if (!res.ok) throw new McpToolError(res.error, res.status);
			const rows = res.data as Array<{
				id: string;
				name: string;
				is_builtin: boolean;
				updated_at: string;
				edit: ShotstackEditLike | null;
				kind?: string;
				parent_template_id?: string | null;
				pipeline_id?: string | null;
				merge_row_id?: string | null;
			}>;
			const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
			const filtered = rows.filter((r) => {
				if (search && !(r.name ?? "").toLowerCase().includes(search)) return false;
				return true;
			});
			const limit = Math.max(1, Math.min(500, Math.round(num(args.limit, 50))));
			const page = filtered.slice(0, limit);
			return {
				total: filtered.length,
				returned: page.length,
				templates: page.map((r) => {
					const size = r.edit?.output?.size;
					return {
						id: r.id,
						name: r.name,
						width: size?.width ?? null,
						height: size?.height ?? null,
						isBuiltin: !!r.is_builtin,
						updatedAt: r.updated_at,
						kind: r.kind ?? "master",
						parentTemplateId: r.parent_template_id ?? null,
						pipelineId: r.pipeline_id ?? null,
						mergeRowId: r.merge_row_id ?? null,
					};
				}),
			};
		},
	},
	{
		name: "template_get",
		description:
			"Inspect a saved template by id. By default returns a compact summary of its layers (each clip's type, start, length, src/text, position, transitions) plus dimensions and background. Pass `path` to read the exact value of a single field from the raw ShotStack edit (dot/bracket notation, e.g. \"timeline.tracks[0].clips[0].asset.text\", \"output.size.width\", \"timeline.background\") — returns { path, found, value }. Pass `raw:true` to return the entire edit JSON. Use this to ask for a specific field's value on any of your templates.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				templateId: { type: "string", description: "Template id (the `id` from template_list; `id` is also accepted)." },
				id: { type: "string", description: "Alias for templateId." },
				path: {
					type: "string",
					description:
						"Optional dot/bracket path into the raw edit JSON to return a single field value (e.g. \"timeline.tracks[1].clips[0].length\").",
				},
				raw: {
					type: "boolean",
					description: "Return the full raw ShotStack edit JSON instead of a summary.",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			description:
				"Base fields (id, name, isBuiltin, updatedAt) plus either a layer summary, a single { path, found, value } lookup, or the raw { edit } depending on the input.",
			properties: {
				id: { type: "string" },
				name: { type: "string" },
				isBuiltin: { type: "boolean" },
				updatedAt: { type: "string" },
				width: { type: ["number", "null"] },
				height: { type: ["number", "null"] },
				background: { type: ["string", "null"] },
				trackCount: { type: "number" },
				clipCount: { type: "number" },
				layers: { type: "array", items: { type: "object", additionalProperties: true } },
				path: { type: "string" },
				found: { type: "boolean" },
				value: {},
				edit: { type: ["object", "null"], additionalProperties: true },
			},
			required: ["id", "name"],
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const templateId = requireTemplateId(args);
			const res = await getTemplateByIdForUser(ctx.userId, templateId);
			if (!res.ok) throw new McpToolError(res.error, res.status);
			const row = res.data as {
				id: string;
				name: string;
				is_builtin: boolean;
				updated_at: string;
				edit: ShotstackEditLike | null;
			};
			const base = {
				id: row.id,
				name: row.name,
				isBuiltin: !!row.is_builtin,
				updatedAt: row.updated_at,
			};
			if (typeof args.path === "string" && args.path.trim()) {
				const { found, value } = getByPath(row.edit, args.path.trim());
				return { ...base, path: args.path.trim(), found, value: found ? value : null };
			}
			if (args.raw === true) {
				return { ...base, edit: row.edit ?? null };
			}
			return { ...base, ...summarizeEdit(row.edit) };
		},
	},
	{
		name: "template_clone",
		description:
			"Copy a template you can read into a new row you own. Required before overwriting a builtin (PATCH is 409 BUILTIN_READONLY). Optional name defaults to \"{source} (copy)\".",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				templateId: { type: "string" },
				id: { type: "string", description: "Alias for templateId." },
				name: { type: "string" },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				id: { type: "string" },
				name: { type: "string" },
			},
			required: ["ok", "id"],
		},
		async handler(args, ctx) {
			const templateId = requireTemplateId(args);
			const name = typeof args.name === "string" ? args.name : undefined;
			const res = await cloneTemplateForUser(ctx.userId, templateId, { name });
			if (!res.ok) throw new McpToolError(res.error, res.status);
			const row = res.data as { id: string; name: string };
			return { ok: true, id: row.id, name: row.name };
		},
	},
	{
		name: "template_rename",
		description:
			"Rename a template. Built-in templates are read-only (clone first).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				templateId: { type: "string", description: "Template id (the `id` from template_list; `id` is also accepted)." },
				id: { type: "string", description: "Alias for templateId." },
				name: { type: "string", description: "New template name" },
			},
			required: ["name"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				id: { type: "string" },
				name: { type: "string" },
			},
			required: ["ok", "id", "name"],
		},
		async handler(args, ctx) {
			const templateId = requireTemplateId(args);
			const name = reqString(args, "name");
			const res = await patchTemplateForUser(ctx.userId, templateId, {
				name,
			});
			if (!res.ok) throw new McpToolError(res.error, res.status);
			const row = res.data as { id: string; name: string };
			return { ok: true, id: row.id, name: row.name };
		},
	},
	{
		name: "template_delete",
		description:
			"Delete one of the caller's templates by id. Built-in templates cannot be deleted. This is permanent. The template leaves any pipeline group holding it, and a group left with no templates is deleted (removedGroups), except a pipeline's last video group.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				templateId: { type: "string", description: "Template id (the `id` from template_list; `id` is also accepted)." },
				id: { type: "string", description: "Alias for templateId." },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				deletedId: { type: "string" },
				removedGroups: { type: "array", items: { type: "object" } },
			},
			required: ["ok", "deletedId"],
		},
		async handler(args, ctx) {
			const templateId = requireTemplateId(args);
			const res = await deleteTemplateForUser(ctx.userId, templateId);
			if (!res.ok) throw new McpToolError(res.error, res.status);
			return {
				ok: true,
				deletedId: templateId,
				removedGroups: res.removedGroups,
			};
		},
	},
	{
		name: "template_sources_list",
		description:
			"List the places a new template can be taken from on this site (the site's starter templates, and template packs its owner approved) with one page of one source's items. No sourceId lists the first source; `query` matches words in the title, `ratio` is W:H, `cursor` is the nextCursor of the page before (24 items a page). An item's `variables` are the values template_from_source can fill; `requires.clipKinds` are plugin clip kinds that draw only where that plugin runs, so a cloud render refuses such a template. Read-only, no browser tab. Returns { sources: [{ id, label, capabilities }], sourceId, items: [{ id, title, description, thumbnail, ratio, ratios, duration, outputType, variables, requires: { clipKinds, plugins } }], nextCursor }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				sourceId: { type: "string", description: "A source's id from `sources` (builtin, pack). Left out: the first source." },
				query: { type: "string", description: "Words to find in the title, any case." },
				ratio: { type: "string", description: "Only items made for this shape, W:H (9:16)." },
				cursor: { type: "string", description: "nextCursor of the page before." },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				sources: { type: "array", items: { type: "object" } },
				sourceId: { type: ["string", "null"] },
				items: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							title: { type: "string" },
							description: { type: ["string", "null"] },
							thumbnail: { type: ["string", "null"] },
							ratio: { type: ["string", "null"] },
							ratios: { type: "array", items: { type: "string" } },
							duration: { type: ["number", "null"] },
							outputType: { type: "string" },
							variables: { type: "array", items: { type: "object" } },
							requires: { type: "object" },
						},
						required: ["id", "title", "requires"],
					},
				},
				nextCursor: { type: ["string", "null"] },
			},
			required: ["sources", "items", "nextCursor"],
		},
		async handler(args, ctx) {
			// A pack's `data:` thumbnail can be 200 KB: an agent gets https ones only.
			const res = await listTemplateSourceItems(
				ctx.userId,
				{ sourceId: args.sourceId, query: args.query, ratio: args.ratio, cursor: args.cursor },
				{ httpsThumbnailsOnly: true },
			);
			if (!res.ok) throw new McpToolError(res.error, res.status);
			return { sources: res.sources, sourceId: res.sourceId, items: res.items, nextCursor: res.nextCursor };
		},
	},
	{
		name: "template_from_source",
		description:
			"Make the caller a template of their own from one item of a template source (template_sources_list): a copy they can edit, rename and delete, made the same way as any new template. `variables` fills the item's declared values, keyed by a variable's id; a key the item does not declare is refused. Open it with editor_open (templateId), or inspect it with template_get. No browser tab needed. Returns { ok, templateId, name, requires: { clipKinds, plugins }, editorPath, open: { tool, args } }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				sourceId: { type: "string", description: "The source's id (builtin, pack)." },
				itemId: { type: "string", description: "The item's id from template_sources_list." },
				variables: {
					type: "object",
					description: "Values for the item's variables, keyed by variable id: text or a number each.",
					additionalProperties: true,
				},
			},
			required: ["sourceId", "itemId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				templateId: { type: "string" },
				name: { type: "string" },
				requires: { type: "object" },
				editorPath: { type: "string" },
				open: { type: "object" },
			},
			required: ["ok", "templateId"],
		},
		async handler(args, ctx) {
			const res = await templateFromSource(ctx.userId, { sourceId: args.sourceId, itemId: args.itemId, variables: args.variables });
			if (!res.ok) throw new McpToolError(res.problems?.length ? `${res.error} ${res.problems.join("; ")}` : res.error, res.status);
			return {
				ok: true,
				templateId: res.templateId,
				name: res.name,
				requires: res.requires,
				editorPath: res.editorPath,
				open: { tool: "editor_open", args: { templateId: res.templateId } },
			};
		},
	},
];
