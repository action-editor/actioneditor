/**
 * What a person or an agent is shown of the template sources, and taking a
 * template from one: the one way in for the HTTP routes
 * (app/api/template-sources/**) and the MCP tools (lib/mcp/tools/templates.ts:
 * `template_sources_list`, `template_from_source`). Both call these two
 * functions, so both validate, refuse and make the template the same way.
 *
 * Every call is for an account: an empty `userId` is a 401, as the template
 * routes answer a request with no session. What is listed is the same for
 * every account (the site's starters and the packs its owner approved), so
 * nothing here reads another account's rows. A template made here is made by
 * `instantiateFromSource`, which goes through `createTemplateForUser`: the
 * same path, with the same rules, as a template made any other way.
 *
 * Server only with the default sources; tested with its own in
 * test/template-source-catalog.test.ts.
 */

import type { TemplateRequirements } from "../requires";
import { durationOfEdit, RATIO } from "./describe";
import { type InstantiateDeps, instantiateFromSource } from "./instantiate";
import type { TemplateOutputType, TemplateSource, TemplateSourceItem, TemplateVariableType } from "./types";

/** The most items one answer holds, whatever a source hands back. */
export const TEMPLATE_CATALOG_PAGE_MAX = 48;
export const TEMPLATE_CATALOG_QUERY_MAX = 100;
const SOURCE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ITEM_ID_MAX = 200;
const CURSOR_MAX = 200;
const MAX_VARIABLES_BYTES = 256 * 1024;

export interface TemplateSourceSummary {
	id: string;
	label: string;
	capabilities: {
		/** `q` narrows its items by words in the name. */
		search: boolean;
		/** `ratio` narrows its items by shape. */
		ratio: boolean;
		/**
		 * Its items are the site's own starter templates, which the template
		 * list already shows. A gallery that lists starters does not list
		 * these a second time.
		 */
		starters: boolean;
	};
}

/** One item as a gallery or an agent reads it: everything but the edit. */
export interface TemplateCatalogItem {
	id: string;
	title: string;
	/** Sources hold no description today: null. */
	description: string | null;
	thumbnail: string | null;
	/** The shape it is first made for, `W:H`, or null. */
	ratio: string | null;
	ratios: string[];
	/** Seconds, or null when the edit does not say. */
	duration: number | null;
	outputType: TemplateOutputType;
	variables: { id: string; label: string; type: TemplateVariableType; default?: string }[];
	requires: TemplateRequirements;
}

export type TemplateCatalogErrorCode =
	| "unauthorized"
	| "bad_request"
	| "unknown_source"
	| "source_unavailable"
	| "unknown_item"
	| "invalid_edit"
	| "invalid_variables"
	| "create_failed";

export interface TemplateCatalogRefusal {
	ok: false;
	status: number;
	error: string;
	code: TemplateCatalogErrorCode;
	problems?: string[];
}

export interface TemplateCatalogDeps extends InstantiateDeps {
	/**
	 * Leave a `data:` thumbnail out (null instead): an agent's answer stays
	 * small. A gallery keeps them.
	 */
	httpsThumbnailsOnly?: boolean;
}

function refuse(status: number, code: TemplateCatalogErrorCode, error: string, problems?: string[]): TemplateCatalogRefusal {
	return { ok: false, status, error, code, ...(problems?.length ? { problems } : {}) };
}

async function sourcesOf(deps: TemplateCatalogDeps): Promise<readonly TemplateSource[]> {
	return deps.sources ?? (await import("./index")).activeTemplateSources();
}

export function summarizeTemplateSource(source: TemplateSource): TemplateSourceSummary {
	return { id: source.id, label: source.label, capabilities: { search: true, ratio: true, starters: source.ownEdits === true } };
}

export function catalogItemOf(item: TemplateSourceItem, opts: { httpsThumbnailsOnly?: boolean } = {}): TemplateCatalogItem {
	const thumbnail = item.thumbnailUrl && (!opts.httpsThumbnailsOnly || /^https:\/\//.test(item.thumbnailUrl)) ? item.thumbnailUrl : null;
	return {
		id: item.id,
		title: item.name,
		description: null,
		thumbnail,
		ratio: item.ratios[0] ?? null,
		ratios: item.ratios,
		duration: durationOfEdit(item.edit),
		outputType: item.outputType,
		variables: item.variables.map((v) => ({ id: v.id, label: v.label, type: v.type, ...(v.default !== undefined ? { default: v.default } : {}) })),
		requires: item.requires,
	};
}

/** The sources present on this install, for a signed-in account. */
export async function listTemplateSources(
	userId: string | null | undefined,
	deps: TemplateCatalogDeps = {},
): Promise<{ ok: true; sources: TemplateSourceSummary[] } | TemplateCatalogRefusal> {
	if (typeof userId !== "string" || !userId) return refuse(401, "unauthorized", "Unauthorized");
	return { ok: true, sources: (await sourcesOf(deps)).map(summarizeTemplateSource) };
}

export interface TemplateSourceItemsInput {
	/** Which source. Left out: the first one present here. */
	sourceId?: unknown;
	query?: unknown;
	ratio?: unknown;
	cursor?: unknown;
}

export type TemplateSourceItemsResult =
	| { ok: true; sources: TemplateSourceSummary[]; sourceId: string | null; items: TemplateCatalogItem[]; nextCursor: string | null }
	| TemplateCatalogRefusal;

function optionalText(value: unknown, name: string, max: number): { ok: true; text: string } | TemplateCatalogRefusal {
	if (value == null || value === "") return { ok: true, text: "" };
	if (typeof value !== "string") return refuse(400, "bad_request", `${name} must be text`);
	const text = value.trim();
	if (text.length > max) return refuse(400, "bad_request", `${name} is longer than ${max} characters`);
	return { ok: true, text };
}

/**
 * One page of one source's items, with the sources beside it. A source that
 * cannot be read (its store is down) is a 503, never an empty page that looks
 * like "nothing here".
 */
export async function listTemplateSourceItems(
	userId: string | null | undefined,
	input: TemplateSourceItemsInput = {},
	deps: TemplateCatalogDeps = {},
): Promise<TemplateSourceItemsResult> {
	if (typeof userId !== "string" || !userId) return refuse(401, "unauthorized", "Unauthorized");
	const sourceId = optionalText(input.sourceId, "source", 64);
	if (!sourceId.ok) return sourceId;
	const query = optionalText(input.query, "q", TEMPLATE_CATALOG_QUERY_MAX);
	if (!query.ok) return query;
	const ratio = optionalText(input.ratio, "ratio", 16);
	if (!ratio.ok) return ratio;
	const cursor = optionalText(input.cursor, "cursor", CURSOR_MAX);
	if (!cursor.ok) return cursor;
	if (ratio.text && !RATIO.test(ratio.text)) return refuse(400, "bad_request", "ratio must be written W:H, as 9:16");
	const wanted = sourceId.text.toLowerCase();
	if (wanted && !SOURCE_ID.test(wanted)) return refuse(400, "bad_request", "source is not a source id");

	const sources = await sourcesOf(deps);
	const summaries = sources.map(summarizeTemplateSource);
	const source = wanted ? sources.find((s) => s.id === wanted) : sources[0];
	if (!source) {
		if (wanted) return refuse(404, "unknown_source", `No template source "${wanted}" here.`);
		return { ok: true, sources: summaries, sourceId: null, items: [], nextCursor: null };
	}
	let page: Awaited<ReturnType<TemplateSource["list"]>>;
	try {
		page = await source.list({ query: query.text || null, ratio: ratio.text || null, cursor: cursor.text || null });
	} catch (err) {
		console.error(`[template-sources] ${source.id}:`, err instanceof Error ? err.message : err);
		return refuse(503, "source_unavailable", `The ${source.label.toLowerCase()} could not be read. Try again.`);
	}
	const items = (Array.isArray(page?.items) ? page.items : []).slice(0, TEMPLATE_CATALOG_PAGE_MAX);
	return {
		ok: true,
		sources: summaries,
		sourceId: source.id,
		items: items.map((item) => catalogItemOf(item, deps)),
		nextCursor: typeof page?.nextCursor === "string" && page.nextCursor.length <= CURSOR_MAX ? page.nextCursor : null,
	};
}

export interface TemplateFromSourceInput {
	sourceId?: unknown;
	itemId?: unknown;
	variables?: unknown;
}

export type TemplateFromSourceResult =
	| {
			ok: true;
			/** The new template: the account's own row. */
			templateId: string;
			name: string;
			requires: TemplateRequirements;
			/** Where the editor opens it, on this site. */
			editorPath: string;
	  }
	| TemplateCatalogRefusal;

/** The signed-in editor's address for a template (`/app/media/editor/:id`). */
export function editorPathForTemplate(templateId: string): string {
	return `/app/media/editor/${encodeURIComponent(templateId)}`;
}

/**
 * Make the account a template of its own from one item of one source. The
 * values go only into the merge fields the item declares
 * (`applySourceVariables`), and the row is made by `instantiateFromSource`.
 */
export async function templateFromSource(
	userId: string | null | undefined,
	input: TemplateFromSourceInput,
	deps: TemplateCatalogDeps = {},
): Promise<TemplateFromSourceResult> {
	if (typeof userId !== "string" || !userId) return refuse(401, "unauthorized", "Unauthorized");
	const body = input && typeof input === "object" && !Array.isArray(input) ? input : {};
	const sourceId = typeof body.sourceId === "string" ? body.sourceId.trim().toLowerCase() : "";
	const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
	if (!sourceId || !SOURCE_ID.test(sourceId)) return refuse(400, "bad_request", "sourceId is required: an id from the list of sources");
	if (!itemId || itemId.length > ITEM_ID_MAX) return refuse(400, "bad_request", "itemId is required: an item's id from that source");
	const variables = body.variables;
	if (variables != null && (typeof variables !== "object" || Array.isArray(variables))) {
		return refuse(400, "invalid_variables", "variables must be an object of values, keyed by a variable's id");
	}
	if (variables != null && JSON.stringify(variables).length > MAX_VARIABLES_BYTES) return refuse(400, "invalid_variables", "variables is too large");

	let made: Awaited<ReturnType<typeof instantiateFromSource>>;
	try {
		made = await instantiateFromSource(userId, sourceId, itemId, (variables ?? null) as Record<string, unknown> | null, {
			sources: await sourcesOf(deps),
			...(deps.createTemplate ? { createTemplate: deps.createTemplate } : {}),
		});
	} catch (err) {
		console.error(`[template-sources] ${sourceId}:`, err instanceof Error ? err.message : err);
		return refuse(503, "source_unavailable", "That template could not be read. Try again.");
	}
	if (!made.ok) return refuse(made.status, made.code, made.error, made.problems);
	const templateId = typeof made.data.id === "string" ? made.data.id : "";
	if (!templateId) return refuse(500, "create_failed", "The template was not made.");
	return {
		ok: true,
		templateId,
		name: typeof made.data.name === "string" ? made.data.name : "",
		requires: made.requires,
		editorPath: editorPathForTemplate(templateId),
	};
}
