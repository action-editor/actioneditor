/**
 * Page kinds. Stage 1 has one,
 * the homepage, defined here in code; stage 3 moves kinds into the
 * `page_kinds` table so an operator can change them in /admin.
 */

import { blockType } from "./blocks";
import { planPipelineBlocks } from "./blocks/plan-pipeline";
import { PLAN_COMMENTS, PROMOTION_SECTIONS, type SectionDef, UGC_SECTIONS } from "./sections";
import { type PageBlock, PageInputError } from "./types";

export interface PageKind {
	id: string;
	name: string;
	/** The block types a page of this kind may hold. */
	blockTypes: readonly string[];
	/** Types a page must hold exactly once, never hidden. No built-in kind has one since the homepage's live editor became optional (2026-12-16). */
	required: readonly string[];
	/** Types a page may hold at most once (the homepage's header, footer and live editor). */
	once?: readonly string[];
	maxBlocks: number;
	/**
	 * A page drawn by its own code whose sections the owner orders and hides
	 * (stage 5: promotion and UGC plans). Its "blocks" are these sections,
	 * one each, never edited as blocks.
	 */
	sections?: readonly SectionDef[];
}

export const HOMEPAGE_KIND: PageKind = {
	id: "homepage",
	name: "Homepage",
	blockTypes: ["header", "hero", "editor", "heading", "text", "image", "video", "embed", "button", "features", "cards", "quote", "facts", "downloads", "contact", "plans", "faq", "cta", "footer"],
	// The live editor is optional: without a shown one the homepage is an
	// ordinary page whose buttons open the editor (homepageHasEditor).
	required: [],
	once: ["header", "footer", "editor"],
	maxBlocks: 60,
};

/** What a plan holds and no other page fills in: research, and what its pipeline has. */
const PLAN_BLOCKS: readonly string[] = ["client-plan", ...planPipelineBlocks.map((b) => b.type)];

/**
 * A page of the site owner's own at any free address (/press, /about): the
 * homepage's blocks without the live editor (lib/pages/site.ts). Made and
 * edited only in /admin → Pages.
 */
export const SITE_KIND: PageKind = {
	id: "site",
	name: "Site page",
	blockTypes: [...HOMEPAGE_KIND.blockTypes.filter((t) => t !== "editor"), "packages", "estimator", ...PLAN_BLOCKS, "plan-platforms", PLAN_COMMENTS],
	required: [],
	once: ["header", "footer"],
	maxBlocks: 60,
};

/**
 * A member's own page at /u/<handle> (stage 2): text, pictures, links, cards
 * and questions, and (stage 4) their own clips, exports, templates and
 * storylines. Not the homepage's blocks that open the editor or sell the
 * site's plans; a member's own plans come with selling (layered settings D5).
 */
export const MEMBER_KIND: PageKind = {
	id: "member",
	name: "Member page",
	blockTypes: ["heading", "text", "image", "video", "embed", "button", "cards", "quote", "facts", "contact", "faq", "clips", "renders", "template", "storyline"],
	required: [],
	maxBlocks: 40,
};

/**
 * A plan at /plan/<name> (stage 5): anyone with the link creates and edits it unless its maker keeps
 * it to themselves (plan-access.ts). Without blocks of its own it is drawn with its sections in the
 * owner's order; "Edit this page" starts from those, and the page is then its blocks.
 */
export const PROMOTION_KIND: PageKind = {
	id: "promotion",
	name: "Promotion plan",
	blockTypes: ["hero", "heading", "text", "image", "video", "embed", "button", "features", "cards", "quote", "facts", "contact", "faq", "cta", "packages", "estimator", ...PLAN_BLOCKS, ...PROMOTION_SECTIONS.map((s) => s.type), PLAN_COMMENTS],
	required: [],
	maxBlocks: 60,
	sections: PROMOTION_SECTIONS,
};

/** A UGC plan at /ugc/<name> (stage 5): made by signed-in members, edited by its creator, read by anyone with the link, as before. */
export const UGC_KIND: PageKind = {
	id: "ugc",
	name: "UGC plan",
	blockTypes: UGC_SECTIONS.map((s) => s.type),
	required: [],
	maxBlocks: UGC_SECTIONS.length,
	sections: UGC_SECTIONS,
};

export const PAGE_KINDS: readonly PageKind[] = [HOMEPAGE_KIND, SITE_KIND, MEMBER_KIND, PROMOTION_KIND, UGC_KIND];

/** A saved page's blocks, all props checked, at most this big as JSON. */
export const MAX_PAGE_BYTES = 200_000;

const BLOCK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * What someone sent as a page's blocks, checked against its kind: known types
 * the kind allows, unique ids, each block's props through its sanitize, the
 * kind's required blocks present once and shown. Throws PageInputError.
 */
export function sanitizePageBlocks(kind: PageKind, raw: unknown): PageBlock[] {
	if (!Array.isArray(raw)) throw new PageInputError("Send the page's blocks as a list.");
	if (raw.length > kind.maxBlocks) throw new PageInputError(`A ${kind.name.toLowerCase()} holds at most ${kind.maxBlocks} blocks.`);
	const ids = new Set<string>();
	const blocks = raw.map((item, index): PageBlock => {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new PageInputError(`Block ${index + 1} is not a block.`);
		const { id, type, props, hidden } = item as Record<string, unknown>;
		if (typeof id !== "string" || !BLOCK_ID.test(id)) throw new PageInputError(`Block ${index + 1} has no usable id.`);
		if (ids.has(id)) throw new PageInputError(`Two blocks share the id ${id}.`);
		ids.add(id);
		const definition = typeof type === "string" && kind.blockTypes.includes(type) ? blockType(type) : undefined;
		if (!definition) throw new PageInputError(`Block ${index + 1}: a ${kind.name.toLowerCase()} cannot hold "${String(type)}".`);
		const given = props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>) : {};
		let clean: PageBlock["props"];
		try {
			clean = definition.sanitize(given);
		} catch (e) {
			if (e instanceof PageInputError) throw new PageInputError(`${definition.label} (block ${index + 1}): ${e.message}`);
			throw e;
		}
		return hidden === true ? { id, type: definition.type, props: clean, hidden: true } : { id, type: definition.type, props: clean };
	});
	for (const type of kind.required) {
		const found = blocks.filter((b) => b.type === type);
		const label = blockType(type)?.label ?? type;
		if (found.length !== 1) throw new PageInputError(`A ${kind.name.toLowerCase()} holds exactly one ${label} block.`);
		if (found[0].hidden) throw new PageInputError(`The ${label} block cannot be hidden.`);
	}
	for (const type of kind.once ?? []) {
		if (blocks.filter((b) => b.type === type).length > 1) {
			throw new PageInputError(`A ${kind.name.toLowerCase()} holds at most one ${blockType(type)?.label ?? type} block.`);
		}
	}
	if (JSON.stringify(blocks).length > MAX_PAGE_BYTES) throw new PageInputError("This page is too large to save.");
	return blocks;
}

/**
 * Whether stored homepage blocks can be drawn: a list of blocks with at most
 * one live editor. Saving already checks this; a page read back that fails it
 * (edited by hand in the database) gives way to the seed.
 */
export function homepageBlocksUsable(blocks: unknown): blocks is PageBlock[] {
	if (!Array.isArray(blocks)) return false;
	const valid = blocks.every(
		(b) => b && typeof b === "object" && typeof b.id === "string" && typeof b.type === "string" && b.props && typeof b.props === "object",
	);
	if (!valid) return false;
	return (blocks as PageBlock[]).filter((b) => b.type === "editor").length <= 1;
}

/**
 * Whether the homepage runs the live editor in the page: the seed (null) and
 * any saved page with its Live editor block shown. Without one the homepage
 * is "page-only": an ordinary page at "/", whose Open the editor buttons lead
 * to the editor on its own (/guest), and the editor is never loaded there.
 */
export function homepageHasEditor(blocks: readonly PageBlock[] | null): boolean {
	return blocks === null || blocks.some((b) => b.type === "editor" && !b.hidden);
}
