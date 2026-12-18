/**
 * Where a new template can come from: the contract every template source
 * meets. A source lists what it offers and hands one item over; it never
 * writes a template row. Making the row is `instantiateFromSource`
 * (./instantiate.ts), which checks the edit and goes through
 * `createTemplateForUser`.
 *
 * The contract of the "template sources" seam; the list and the steps to add
 * one are in ./index.ts.
 *
 * Types only, browser-safe: a gallery reads these.
 */

import type { TemplateRequirements } from "../requires";

export type TemplateOutputType = "video" | "image" | "audio";
export const TEMPLATE_OUTPUT_TYPES: readonly TemplateOutputType[] = ["video", "image", "audio"];

export type TemplateVariableType = "text" | "color" | "number" | "image" | "video" | "audio" | "url";
export const TEMPLATE_VARIABLE_TYPES: readonly TemplateVariableType[] = ["text", "color", "number", "image", "video", "audio", "url"];

/**
 * A value the person fills in when they take the template: one merge field of
 * the edit. The same shape as an entry of a starter's `__CFS_INPUT_SCHEMA`.
 */
export interface TemplateVariable {
	id: string;
	label: string;
	type: TemplateVariableType;
	/** The edit's merge field (`find`) this fills. */
	mergeField: string;
	default?: string;
}

export interface TemplateSourceItem {
	/** Unique within its source. */
	id: string;
	name: string;
	thumbnailUrl: string | null;
	/** The shapes it is made for, `W:H` (`9:16`), widest use first. */
	ratios: string[];
	outputType: TemplateOutputType;
	variables: TemplateVariable[];
	/** The plugin clip kinds its edit needs (lib/template/requires.ts). */
	requires: TemplateRequirements;
	/** The ShotStack-format edit, as the source holds it: not yet checked. */
	edit: Record<string, unknown>;
}

export interface TemplateSourceListInput {
	/** Words to find in the name, any case. */
	query?: string | null;
	/** Only items made for this shape, `W:H`. */
	ratio?: string | null;
	/** `nextCursor` of the page before. */
	cursor?: string | null;
}

export interface TemplateSourcePage {
	items: TemplateSourceItem[];
	nextCursor: string | null;
}

export interface TemplateSource {
	id: string;
	label: string;
	/**
	 * The site's own rows (the built-in starters). Their edits are checked
	 * less strictly than anything brought in from outside: a relative path or a
	 * `data:` image the site seeded is let through.
	 */
	ownEdits?: boolean;
	list(input?: TemplateSourceListInput): Promise<TemplateSourcePage>;
	get(itemId: string): Promise<TemplateSourceItem | null>;
}

export const TEMPLATE_SOURCE_PAGE_SIZE = 24;
