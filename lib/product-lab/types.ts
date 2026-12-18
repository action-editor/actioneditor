/** Product Lab plan / stack types. Pure — no I/O. */

import type { ProductLabPlannedBy } from "./planned-by";

export const PRODUCT_TYPES = [
	"checklist",
	"planner",
	"tracker",
	"journal",
	"worksheet",
	"toolkit",
	"resource_guide",
	"calendar",
	"template",
	"mini_membership",
] as const;

export type ProductType = (typeof PRODUCT_TYPES)[number];

export const ASSET_KINDS = [
	"pdf",
	"worksheet",
	"images",
	"slideshow",
	"talking_avatar",
	"t2v",
	"i2v",
	"file",
] as const;

export type AssetKind = (typeof ASSET_KINDS)[number];

export const STACK_ROLES = ["core", "bonus", "extra"] as const;
export type StackRole = (typeof STACK_ROLES)[number];

export const STACK_SOURCES = ["generated", "attached", "uploaded"] as const;
export type StackItemSource = (typeof STACK_SOURCES)[number];

export const ITEM_STATUSES = ["draft", "generating", "ready", "failed"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];

/** Quick picks on the price row. Any price from PRICE_MIN to PRICE_MAX is allowed. */
export const PRICE_BANDS = [7, 17, 27] as const;
export type PriceBand = (typeof PRICE_BANDS)[number];
export const PRICE_MIN = 1;
export const PRICE_MAX = 999;
/** The range the planner and the price label call low-ticket. */
export const PRICE_SWEET_SPOT = { min: 5, max: 27 } as const;
export const DEFAULT_PRICE_USD = 17;

/** A pipeline template group linked to an offer (its videos sell or deliver the product). */
export type ProductLabTemplateGroupLink = {
	id: string;
	name: string;
};

export type ProductLabIntake = {
	niche: string;
	problem: string;
	audience: string;
	priceUsd: number;
	productType?: ProductType | "auto";
	media?: Array<Exclude<AssetKind, "file">>;
	presenterId?: string;
	/** Pipeline whose template groups this offer uses. */
	pipelineId?: string;
	pipelineName?: string;
	templateGroups?: ProductLabTemplateGroupLink[];
	/** Calendar length: "YYYY-MM" for that month's days, empty or missing for 4 weeks (28 days). */
	calendarMonth?: string;
	/** A "N days of …" calendar (12 days of Christmas, an advent calendar): overrides calendarMonth. */
	calendarDays?: number;
	/** What the days are "of": "Christmas", "Advent". */
	calendarTheme?: string;
	/** Optional first day, "YYYY-MM-DD"; the days get dates from it. */
	calendarStart?: string;
};

/** A whole-dollar or cents price inside PRICE_MIN..PRICE_MAX; anything else is the default. */
export function clampPrice(value: unknown): number {
	const n = Number(value);
	if (!Number.isFinite(n) || n < PRICE_MIN) return DEFAULT_PRICE_USD;
	return Math.min(PRICE_MAX, Math.round(n * 100) / 100);
}

/** What a section (a calendar day, a week) uses: a pipeline, its template groups, files in the stack. */
export type OutlineLinks = {
	pipelineId?: string;
	pipelineName?: string;
	templateGroups?: ProductLabTemplateGroupLink[];
	/** Stack item ids. */
	itemIds?: string[];
};

export type OutlineSection = {
	title: string;
	body: string;
	/** Calendar day number, 1-based. */
	day?: number;
	/** ISO date when the calendar is a real month. */
	date?: string;
	links?: OutlineLinks;
};

/** A calendar plan's grid: `days` cells, the first on `startWeekday` (0 = Monday). */
export type CalendarLayout = {
	month: string | null;
	days: number;
	startWeekday: number;
	/** First day's date for a "N days of …" calendar that has one. */
	start?: string;
	/** What a "N days of …" calendar counts: "Christmas". */
	theme?: string;
};

/** How long a calendar is: a month, 4 weeks (nothing set), or N days of a theme. */
export type CalendarSpec = {
	month?: string | null;
	days?: number;
	theme?: string;
	start?: string;
};

export type ProductLabStackItem = {
	id: string;
	role: StackRole;
	kind: AssetKind;
	source: StackItemSource;
	title: string;
	brief: string;
	valueUsd: number;
	status: ItemStatus;
	sortOrder: number;
	prompts?: string[];
	documentId?: string;
	libraryFileId?: string;
	libraryFileUrl?: string;
	pipelineId?: string;
	jobId?: string;
	lastBuiltBy?: string;
	/**
	 * A slideshow built on this device (an offer kept in the browser): its template among the
	 * device's projects, and its template group in `pipelineId`, a pipeline on this device.
	 * A server offer has neither: its slideshow is a pipeline run.
	 */
	templateId?: string;
	templateGroupId?: string;
};

export type ProductLabOfferStack = {
	core: { name: string; valueUsd: number };
	bonuses: { name: string; valueUsd: number; assetKind: AssetKind }[];
	nextOffer?: string;
	totalValueUsd: number;
};

export type ProductLabPlan = {
	productType: ProductType;
	name: string;
	promise: string;
	priceUsd: number;
	whyItSells: string;
	whereToSell: string[];
	outline: OutlineSection[];
	offerStack: ProductLabOfferStack;
	assets: ProductLabStackItem[];
	heuristic?: boolean;
	calendar?: CalendarLayout;
	/** Which model wrote this plan (lib/product-lab/planned-by.ts). Absent on plans made before it was kept. */
	plannedBy?: ProductLabPlannedBy;
};

export type ProductLabListingKit = {
	readme: string;
	salesCopy: string;
	emailSwipe: string;
	socialPosts: string;
	listingChecklist: string;
};

export type ProductLabStrategy = {
	whyLowTicket: string[];
	stackRule: string;
	whereToSell: string[];
	nextOffer?: string;
	listingKit?: ProductLabListingKit;
};

export function isProductType(value: unknown): value is ProductType {
	return typeof value === "string" && (PRODUCT_TYPES as readonly string[]).includes(value);
}

export function isAssetKind(value: unknown): value is AssetKind {
	return typeof value === "string" && (ASSET_KINDS as readonly string[]).includes(value);
}

export function isStackRole(value: unknown): value is StackRole {
	return typeof value === "string" && (STACK_ROLES as readonly string[]).includes(value);
}

export function isItemStatus(value: unknown): value is ItemStatus {
	return typeof value === "string" && (ITEM_STATUSES as readonly string[]).includes(value);
}

export function newStackItemId(): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return crypto.randomUUID();
	}
	return "00000000-0000-4000-8000-000000000000".replace(/0/g, () =>
		Math.floor(Math.random() * 16).toString(16),
	);
}
