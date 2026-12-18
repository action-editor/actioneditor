import { heuristicProductPlan } from "./heuristic";
import { parsePlannedBy } from "./planned-by";
import { parseStackItem, recalcTotalValue } from "./stack";
import { TYPE_CATALOG, ensureListingExtras } from "./templates";
import { CALENDAR_MAX_DAYS, calendarLayout } from "./starter-outline";
import {
	type CalendarLayout,
	type OutlineLinks,
	type OutlineSection,
	clampPrice,
	isProductType,
	type ProductLabIntake,
	type ProductLabPlan,
	type ProductLabStackItem,
} from "./types";

export function extractJsonObject(text: string): unknown | null {
	const raw = (text || "").trim();
	if (!raw) return null;
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	if (start < 0 || end <= start) return null;
	try {
		return JSON.parse(raw.slice(start, end + 1));
	} catch {
		return null;
	}
}

function parseLinks(raw: unknown): OutlineLinks | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const links: OutlineLinks = {};
	if (typeof r.pipelineId === "string" && r.pipelineId.trim()) {
		links.pipelineId = r.pipelineId.trim();
		if (typeof r.pipelineName === "string" && r.pipelineName.trim()) links.pipelineName = r.pipelineName.trim();
		if (Array.isArray(r.templateGroups)) {
			const groups = r.templateGroups
				.filter((g): g is Record<string, unknown> => !!g && typeof g === "object" && typeof (g as { id?: unknown }).id === "string")
				.map((g) => ({ id: String(g.id), name: String(g.name ?? "").trim() || "Template group" }));
			if (groups.length) links.templateGroups = groups;
		}
	}
	if (Array.isArray(r.itemIds)) {
		const ids = [...new Set(r.itemIds.filter((x): x is string => typeof x === "string" && x.length > 0))];
		if (ids.length) links.itemIds = ids;
	}
	return Object.keys(links).length ? links : undefined;
}

function parseOutline(raw: unknown): ProductLabPlan["outline"] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
		.map((row) => {
			const section: OutlineSection = {
				title: String(row.title ?? "").trim() || "Section",
				body: String(row.body ?? "").trim(),
			};
			const day = Number(row.day);
			if (Number.isInteger(day) && day >= 1 && day <= CALENDAR_MAX_DAYS) section.day = day;
			if (typeof row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) section.date = row.date;
			const links = parseLinks(row.links);
			if (links) section.links = links;
			return section;
		})
		.filter((row) => row.body || row.title);
}

function parseCalendar(raw: unknown): CalendarLayout | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.theme === "string" || typeof r.start === "string" || (r.month == null && Number(r.days) !== 28)) {
		return calendarLayout({
			days: Number(r.days),
			theme: typeof r.theme === "string" ? r.theme : undefined,
			start: typeof r.start === "string" ? r.start : undefined,
		});
	}
	return calendarLayout(typeof r.month === "string" ? r.month : null);
}

function parseWhere(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
}

export function parseProductPlan(raw: unknown): ProductLabPlan | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	if (!isProductType(r.productType)) return null;
	const name = String(r.name ?? "").trim();
	const promise = String(r.promise ?? "").trim();
	if (!name || !promise) return null;

	const assets: ProductLabStackItem[] = [];
	if (Array.isArray(r.assets)) {
		r.assets.forEach((row, i) => {
			const item = parseStackItem(row, i);
			if (item) assets.push(item);
		});
	}
	if (assets.length === 0) return null;

	const stackRaw =
		r.offerStack && typeof r.offerStack === "object"
			? (r.offerStack as Record<string, unknown>)
			: {};
	const coreName =
		stackRaw.core && typeof stackRaw.core === "object"
			? String((stackRaw.core as Record<string, unknown>).name ?? "").trim()
			: "";
	const coreValue =
		stackRaw.core && typeof stackRaw.core === "object"
			? Number((stackRaw.core as Record<string, unknown>).valueUsd)
			: Number.NaN;
	const bonuses = Array.isArray(stackRaw.bonuses)
		? stackRaw.bonuses
				.filter((b): b is Record<string, unknown> => !!b && typeof b === "object")
				.map((b) => ({
					name: String(b.name ?? "").trim() || "Bonus",
					valueUsd: Number.isFinite(Number(b.valueUsd)) ? Number(b.valueUsd) : 0,
					assetKind: assets.find((a) => a.title === b.name)?.kind ?? "pdf",
				}))
		: assets
				.filter((a) => a.role !== "core")
				.map((a) => ({ name: a.title, valueUsd: a.valueUsd, assetKind: a.kind }));

	const core = assets.find((a) => a.role === "core") ?? assets[0];
	const priceUsd = clampPrice(r.priceUsd);
	const plannedBy = parsePlannedBy(r.plannedBy);

	return {
		productType: r.productType,
		name,
		promise,
		priceUsd,
		whyItSells: String(r.whyItSells ?? "").trim() || promise,
		whereToSell: parseWhere(r.whereToSell),
		outline: parseOutline(r.outline),
		offerStack: {
			core: {
				name: coreName || core.title,
				valueUsd: Number.isFinite(coreValue) ? coreValue : core.valueUsd,
			},
			bonuses,
			nextOffer:
				typeof stackRaw.nextOffer === "string" && stackRaw.nextOffer.trim()
					? stackRaw.nextOffer.trim()
					: undefined,
			totalValueUsd: recalcTotalValue(assets),
		},
		assets,
		heuristic: r.heuristic === true,
		...(plannedBy ? { plannedBy } : {}),
		...(r.productType === "calendar" ? { calendar: parseCalendar(r.calendar) ?? calendarLayout(null) } : {}),
	};
}

/** Merge a model plan onto the type catalog so Qwen cannot drop promised slots. */
export function ensureCatalogAssets(plan: ProductLabPlan, intake: ProductLabIntake): ProductLabPlan {
	const catalog = TYPE_CATALOG[plan.productType];
	let next = plan;
	if (plan.assets.length < catalog.slots.length) {
		const fallback = heuristicProductPlan({ ...intake, productType: plan.productType });
		const have = new Set(plan.assets.map((a) => `${a.role}:${a.kind}`));
		const extra = fallback.assets.filter(
			(a) => !have.has(`${a.role}:${a.kind}`) && !(a.kind === "images" && /cover/i.test(a.title)),
		);
		const assets = [...plan.assets, ...extra].map((a, i) => ({ ...a, sortOrder: i }));
		next = {
			...plan,
			assets,
			offerStack: {
				...plan.offerStack,
				totalValueUsd: recalcTotalValue(assets),
			},
		};
	}
	return ensureListingExtras(next);
}
