import { recalcTotalValue } from "./stack";
import {
	newStackItemId,
	type AssetKind,
	type ProductLabIntake,
	type ProductLabPlan,
	type ProductLabStackItem,
	type ProductType,
	type StackRole,
} from "./types";

export type CatalogSlot = {
	role: StackRole;
	kind: AssetKind;
	titleSuffix: string;
	brief: string;
	valueUsd: number;
	prompts?: string[];
};

export type TypeCatalogEntry = {
	label: string;
	summary: string;
	slots: CatalogSlot[];
};

const HOW_TO = (
	title: string,
	brief: string,
	valueUsd: number,
): CatalogSlot => ({
	role: "bonus",
	kind: "pdf",
	titleSuffix: title,
	brief,
	valueUsd,
});

export const TYPE_CATALOG: Record<ProductType, TypeCatalogEntry> = {
	checklist: {
		label: "Checklist",
		summary: "Numbered steps with checkbox rows so the buyer can work the process once.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "checklist",
				brief: "Numbered steps with a checkbox on each line. One page per stage if needed.",
				valueUsd: 27,
			},
			HOW_TO("how to use this", "One page: when to use the checklist and how to work it in one sitting.", 9),
		],
	},
	planner: {
		label: "Planner",
		summary: "Break a goal into phases the buyer fills in.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "planner",
				brief: "Phased sections with fill-in lines for goals, dates, and next actions.",
				valueUsd: 37,
			},
			{
				role: "bonus",
				kind: "worksheet",
				titleSuffix: "weekly tracker",
				brief: "Sheet: days across, habits/tasks down, simple totals.",
				valueUsd: 17,
			},
		],
	},
	tracker: {
		label: "Tracker",
		summary: "A dated grid so the buyer can see they showed up.",
		slots: [
			{
				role: "core",
				kind: "worksheet",
				titleSuffix: "tracker",
				brief: "Dates across, habits down, checkbox or number cells, a totals row.",
				valueUsd: 27,
			},
			HOW_TO("how to read this", "One page: how to mark a day, what a streak means, when to reset.", 9),
		],
	},
	journal: {
		label: "Journal",
		summary: "Prompt pages the buyer writes into after each lesson or day.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "journal",
				brief: "One prompt per page with lined write-in space.",
				valueUsd: 27,
			},
			{
				role: "bonus",
				kind: "worksheet",
				titleSuffix: "7-day starter tracker",
				brief: "Seven-day habit grid to pair with the journal prompts.",
				valueUsd: 11,
			},
		],
	},
	worksheet: {
		label: "Worksheet",
		summary: "Questions and answer lines so they do the work, not just read.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "worksheet",
				brief: "Questions with answer lines. Keep one idea per page.",
				valueUsd: 27,
			},
			HOW_TO("example filled page", "One worked example so they know what a good answer looks like.", 9),
		],
	},
	toolkit: {
		label: "Toolkit",
		summary: "A small set of simple tools: checklist, template, and tracker.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "checklist",
				brief: "The spine of the toolkit: steps they run every time.",
				valueUsd: 27,
			},
			{
				role: "bonus",
				kind: "pdf",
				titleSuffix: "template",
				brief: "Fill-in-the-blank template with [bracket] placeholders.",
				valueUsd: 17,
			},
			{
				role: "bonus",
				kind: "worksheet",
				titleSuffix: "tracker",
				brief: "Sheet to log each time they use the toolkit.",
				valueUsd: 11,
			},
			{
				role: "extra",
				kind: "slideshow",
				titleSuffix: "60s how-to",
				brief: "Short narrated slideshow walking through the three tools.",
				valueUsd: 19,
			},
		],
	},
	resource_guide: {
		label: "Resource guide",
		summary: "Grouped resources with a notes column so they can find the next click.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "resource guide",
				brief: "Grouped list of resources with a notes column under each group.",
				valueUsd: 27,
			},
			HOW_TO("start here", "One page: the three resources to open first and why.", 9),
		],
	},
	calendar: {
		label: "Calendar",
		summary: "A ready month grid for promos or editorial planning.",
		slots: [
			{
				role: "core",
				kind: "worksheet",
				titleSuffix: "calendar",
				brief: "Month grid, seven days across, with each day's theme and what goes out.",
				valueUsd: 27,
			},
			HOW_TO("how to fill this calendar", "Checklist of what to put on each week before the month starts.", 9),
		],
	},
	template: {
		label: "Template",
		summary: "A customizable document they can plug key facts into.",
		slots: [
			{
				role: "core",
				kind: "pdf",
				titleSuffix: "template",
				brief: "Document with [bracket] placeholders they replace with their facts.",
				valueUsd: 27,
			},
			HOW_TO("example filled version", "Same template filled with sample facts so they see the shape.", 9),
		],
	},
	mini_membership: {
		label: "Mini membership pack",
		summary: "Four weeks of content plus a how-to for running it as a 30-day pass. Not a paywall we host.",
		slots: [
			{
				role: "core",
				kind: "worksheet",
				titleSuffix: "4-week pack",
				brief: "Workbook with four weekly sheets (Week 1–4): lesson, task, reflection.",
				valueUsd: 47,
			},
			{
				role: "bonus",
				kind: "slideshow",
				titleSuffix: "welcome",
				brief: "Welcome slideshow: what they get this month and how to use each week.",
				valueUsd: 19,
			},
			{
				role: "bonus",
				kind: "worksheet",
				titleSuffix: "progress tracker",
				brief: "30-day tracker for the pass.",
				valueUsd: 11,
			},
			HOW_TO(
				"how to run this as a 30-day pass",
				"Copy-only: list it on your own store or community, set a 30-day window, upload the pack. We do not create a membership SKU.",
				9,
			),
		],
	},
};

export const TYPE_LABELS: Record<ProductType, string> = Object.fromEntries(
	(Object.keys(TYPE_CATALOG) as ProductType[]).map((k) => [k, TYPE_CATALOG[k].label]),
) as Record<ProductType, string>;

export function topicFromIntake(intake: ProductLabIntake): string {
	const niche = intake.niche.trim() || "your niche";
	const problem = intake.problem.trim() || "this problem";
	return `${niche}: ${problem}`;
}

export function productNameFromIntake(intake: ProductLabIntake, type: ProductType): string {
	const niche = intake.niche.trim() || "Starter";
	const label = TYPE_CATALOG[type].label;
	if (type === "mini_membership") return `${niche} 30-day pack`;
	return `${niche} ${label.toLowerCase()}`;
}

export function slotsToItems(
	type: ProductType,
	intake: ProductLabIntake,
	opts?: { startOrder?: number },
): ProductLabStackItem[] {
	const topic = topicFromIntake(intake);
	const name = productNameFromIntake(intake, type);
	const start = opts?.startOrder ?? 0;
	return TYPE_CATALOG[type].slots.map((slot, i) => {
		const title =
			slot.role === "core"
				? `${name}`
				: `${name} — ${slot.titleSuffix}`;
		return {
			id: newStackItemId(),
			role: slot.role,
			kind: slot.kind,
			source: "generated",
			title,
			brief: `${slot.brief} Audience: ${intake.audience.trim() || "buyers"}. Topic: ${topic}.`,
			valueUsd: slot.valueUsd,
			status: "draft",
			sortOrder: start + i,
			prompts: slot.prompts ?? [`${slot.brief} Visual for: ${topic}. Clean, readable, no logos.`],
		};
	});
}

export function ensureListingExtras(plan: ProductLabPlan): ProductLabPlan {
	if (plan.assets.some((a) => a.kind === "images" && /cover/i.test(a.title))) return plan;
	const cover: ProductLabStackItem = {
		id: newStackItemId(),
		role: "extra",
		kind: "images",
		source: "generated",
		title: `${plan.name} cover`,
		brief: `Cover still for ${plan.name}. ${plan.promise} Clean, readable title treatment. No logos, no real people.`,
		valueUsd: 0,
		status: "draft",
		sortOrder: plan.assets.length,
		prompts: [
			`Product cover image: "${plan.name}". ${plan.promise} Clean typography on a simple background. No logos, no watermarks, no real people's faces.`,
		],
	};
	const assets = [...plan.assets, cover].map((a, i) => ({ ...a, sortOrder: i }));
	return {
		...plan,
		assets,
		offerStack: {
			...plan.offerStack,
			totalValueUsd: recalcTotalValue(assets),
		},
	};
}
