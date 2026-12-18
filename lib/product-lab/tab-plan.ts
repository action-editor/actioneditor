/**
 * Planning in the tab with the content-writing model (the one social copy
 * uses). The stack comes from the type catalog (heuristicProductPlan); the
 * model writes the words: name, promise, why it sells, the outline in the
 * type's shape, and a brief per file. Pure — the model call lives in
 * plan-in-tab.ts.
 */

import { heuristicProductPlan } from "./heuristic";
import { applyMediaPreference } from "./media";
import { extractJsonObject } from "./plan";
import { shapeOutline } from "./starter-outline";
import { TYPE_GUIDE } from "./type-guide";
import { isProductType, PRODUCT_TYPES, type ProductLabIntake, type ProductLabPlan, type ProductType } from "./types";

const MAX_NAME = 80;
const MAX_LINE = 400;
const MAX_BRIEF = 400;

function clean(raw: unknown, max: number): string {
	if (typeof raw !== "string") return "";
	return raw.replace(/\s+/g, " ").trim().slice(0, max);
}

/** The type id in a model reply ("checklist", "Resource guide", "type: journal"). */
export function parseTypePick(text: string): ProductType | null {
	const lower = (text || "").toLowerCase();
	const normalized = lower.replace(/[\s-]+/g, "_");
	// Longest ids first so "mini_membership" wins over a stray "membership".
	const byLength = [...PRODUCT_TYPES].sort((a, b) => b.length - a.length);
	for (const id of byLength) {
		if (normalized.includes(id)) return id;
	}
	return null;
}

/** The catalog plan for this intake and type, media preference applied. */
export function basePlanFor(intake: ProductLabIntake, productType: ProductType): ProductLabPlan {
	return applyMediaPreference(heuristicProductPlan({ ...intake, productType }), intake);
}

/**
 * Lay the model's words over the catalog plan. Anything missing or malformed
 * keeps the catalog value, so a weak reply still leaves a usable plan.
 * Returns null when the reply has nothing usable.
 */
export function mergeTabOutline(
	base: ProductLabPlan,
	replyText: string,
	intake: ProductLabIntake,
): ProductLabPlan | null {
	const raw = extractJsonObject(replyText);
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const guide = TYPE_GUIDE[base.productType];

	const name = clean(r.name, MAX_NAME);
	const promise = clean(r.promise, MAX_LINE);
	const whyItSells = clean(r.whyItSells, MAX_LINE);
	const outline = Array.isArray(r.outline)
		? r.outline
				.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
				.map((row) => ({ title: clean(row.title, MAX_NAME), body: clean(row.body, MAX_BRIEF * 2) }))
				.filter((row) => row.title || row.body)
				.map((row, i) => ({
					title: row.title || `${guide.sectionNoun[0].toUpperCase()}${guide.sectionNoun.slice(1)} ${i + 1}`,
					body: row.body,
				}))
				.slice(0, guide.sections.max)
		: [];
	const briefs = Array.isArray(r.briefs) ? r.briefs.map((b) => clean(b, MAX_BRIEF)) : [];

	if (!name && !promise && outline.length === 0 && !briefs.some(Boolean)) return null;

	const oldName = base.name;
	const nextName = name || oldName;
	const assets = base.assets.map((a, i) => {
		const brief = briefs[i];
		// Catalog titles start with the catalog name; carry the model's name into them.
		const title = nextName !== oldName && a.title.startsWith(oldName) ? nextName + a.title.slice(oldName.length) : a.title;
		return { ...a, title, brief: brief || a.brief };
	});
	const core = assets.find((a) => a.role === "core") ?? assets[0];

	const outlineRows = outline.length >= Math.min(2, guide.sections.min) ? outline : base.outline;
	// A calendar's rows are days in order: number them so shapeOutline lays them on the grid.
	const shaped =
		base.productType === "calendar"
			? outlineRows.map((row, i) => ({ ...row, day: i + 1 }))
			: outlineRows;
	return shapeOutline({
		...base,
		name: nextName,
		promise: promise || base.promise,
		whyItSells: whyItSells || base.whyItSells,
		outline: shaped,
		assets,
		offerStack: {
			...base.offerStack,
			core: { name: core?.title ?? nextName, valueUsd: base.offerStack.core.valueUsd },
			bonuses: assets
				.filter((a) => a.role !== "core")
				.map((a) => ({ name: a.title, valueUsd: a.valueUsd, assetKind: a.kind })),
		},
		heuristic: false,
	}, intake);
}

/** The type to plan: the one the user picked, else the model's pick, else keywords. */
export function resolvePlanType(intake: ProductLabIntake, modelPick: ProductType | null): ProductType {
	if (intake.productType && intake.productType !== "auto" && isProductType(intake.productType)) {
		return intake.productType;
	}
	return modelPick ?? heuristicProductPlan(intake).productType;
}
