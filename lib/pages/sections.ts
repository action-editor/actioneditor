/**
 * Sections of the pages whose layout is fixed code: a promotion plan at /plan/<name> and a UGC plan at /ugc/<name>.
 * Each section is drawn by its page's own component, reading the page's own
 * tables, exactly as before; what a kind's settings change is their order
 * within the column they sit in, and whether they are shown.
 *
 * Shared by the server and the browser: nothing here reaches the database.
 */

/** Where a section sits: the wide column, the narrow one beside it, or the full width below both. */
export type SectionArea = "main" | "side" | "full";

export interface SectionDef {
	type: string;
	/** In /admin → Pages → Page kinds. */
	label: string;
	area: SectionArea;
}

export const PROMOTION_SECTIONS: readonly SectionDef[] = [
	{ type: "plan-summary", label: "Summary and comments", area: "main" },
	{ type: "plan-objective", label: "Objective and budget", area: "main" },
	{ type: "plan-comparison", label: "Distribution comparison and estimates", area: "main" },
	{ type: "plan-insights", label: "Insights", area: "side" },
	{ type: "plan-platforms", label: "Platforms and content", area: "full" },
];

/** Comments alone: a block for a plan laid out by its maker. The summary section holds them too. */
export const PLAN_COMMENTS = "plan-comments";

/** Whether a block is a working part of a plan, drawn by the plan itself. */
export const isPlanSection = (type: string): boolean => type === PLAN_COMMENTS || PROMOTION_SECTIONS.some((s) => s.type === type);

export const UGC_SECTIONS: readonly SectionDef[] = [
	{ type: "ugc-costs", label: "Objective and budgeting", area: "main" },
	{ type: "ugc-creators", label: "Potential creators", area: "main" },
	{ type: "ugc-distribution", label: "Alternative distribution", area: "main" },
	{ type: "ugc-clipping", label: "Clipping campaigns", area: "main" },
	{ type: "ugc-allocation", label: "Target allocation", area: "side" },
	{ type: "ugc-funnel", label: "Funnel and ROI", area: "side" },
];

/**
 * Blocks visitors may be allowed to add to a promotion plan, below its
 * sections (decision D5: none unless the owner widens it). Text, pictures,
 * links, cards and questions: nothing that loads someone's files.
 */
export const VISITOR_BLOCK_TYPES: readonly string[] = ["heading", "text", "image", "video", "embed", "button", "cards", "faq"];

/** What a page with sections is drawn with: its shown sections in order, by column. */
export interface SectionLayout {
	main: string[];
	side: string[];
	full: string[];
}

/** What visitors may add to a promotion plan (the owner's settings for the kind). */
export interface VisitorRules {
	/** Comments on the plan and on each post or ad. */
	comments: boolean;
	/** New posts and ads under a platform. */
	contentRows: boolean;
	/** Blocks visitors may add below the sections (page_entries). */
	blocks: string[];
	/** Visitors' blocks wait for the site owner's approval (/admin → Pages) before they show. */
	review?: boolean;
	/** False: only signed-in people lay a plan out with blocks. Missing: anyone who may edit it does. */
	build?: boolean;
}

/** A plan's own narrowing of the rules: false turns that kind of contribution off on this plan. */
export interface PlanVisitorSwitches {
	comments?: boolean;
	contentRows?: boolean;
	blocks?: boolean;
}

/** The rules on one plan: the site's, narrowed by the plan's own switches (never widened). */
export function planVisitorRules(site: VisitorRules, plan: PlanVisitorSwitches | null | undefined): VisitorRules {
	return {
		comments: site.comments && plan?.comments !== false,
		contentRows: site.contentRows && plan?.contentRows !== false,
		blocks: plan?.blocks === false ? [] : site.blocks,
		review: site.review === true,
		...(site.build === false ? { build: false } : {}),
	};
}

/** One block a visitor added to a page (page_entries). */
export interface PageEntryView {
	id: string;
	block: { id: string; type: string; props: Record<string, unknown> };
	authorName: string;
	createdAt: string;
	/** Member pages: the viewer added it, so they may take it away. */
	mine?: boolean;
}

/** What a page with sections needs from its kind, given to its component by both route trees. */
export interface SectionPageView {
	layout: SectionLayout;
	/** What visitors may add on this page: the site's rules narrowed by the page's own switches. */
	visitors: VisitorRules | null;
	entries: PageEntryView[];
	/** Promotion plans: the site's rules, and the plan's own switches (for the plan's editors). */
	siteVisitors?: VisitorRules;
	planVisitors?: PlanVisitorSwitches;
}

export function sectionLayoutOf(sections: readonly SectionDef[], order: { type: string; hidden?: boolean }[]): SectionLayout {
	const out: SectionLayout = { main: [], side: [], full: [] };
	for (const item of order) {
		const def = sections.find((s) => s.type === item.type);
		if (def && !item.hidden) out[def.area].push(def.type);
	}
	return out;
}

/** Today's layout: every section, in the order the page was written. */
export function defaultSectionLayout(sections: readonly SectionDef[]): SectionLayout {
	return sectionLayoutOf(sections, [...sections]);
}
