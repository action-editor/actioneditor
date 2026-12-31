/**
 * Whom a plan page is for. Somebody new is shown where they are, what posting more could do and what the site
 * sells; somebody the site works with comes back to approve, to see what was posted and what is next. Each has
 * a layout of its own (client-plan-seed.ts, and /admin → Pages). Browser-safe.
 */
import { BUY_PATH, parseBuyKey } from "@/lib/access/types";
import type { PlanPackage } from "@/lib/business/client-plan";
import { BLOCK_ID, type PageBlock } from "./types";

export const PLAN_STAGES = ["new", "client"] as const;
export type PlanStage = (typeof PLAN_STAGES)[number];

/** What is set for a plan by hand. */
export interface PlanTerms {
	/** Null: the page goes by what was bought from it and by what its pipeline posted. */
	stage: PlanStage | null;
	/** The product they paid for outside this site, and when that was marked. Only a site's owner marks it. */
	paid: { product: string; at: string } | null;
	/** Ids of the offers ("packages" blocks) of its layout that this plan leaves out. */
	hide: string[];
}

export const NO_TERMS: PlanTerms = { stage: null, paid: null, hide: [] };

/** A product bought from a plan's page that they still have or, with `wish`, one they ask to move up to. */
export interface PlanSale {
	productId: string;
	at: string;
	wish: boolean;
}

/** A product somebody has, on sale or not. */
export type HeldProduct = Pick<PlanPackage, "id" | "name" | "amount" | "currency" | "monthly">;

/** What its own people and the site's owner see and set of a plan: whom it is for, what was bought and what is offered. */
export interface PlanDeal {
	terms: PlanTerms;
	/** Whom it is for while that is not set by hand. */
	usual: PlanStage;
	/** What was bought, paid for elsewhere or asked for. */
	facts: Array<{ what: "bought" | "paid" | "asked"; name: string; at: string }>;
	/** For the site's owner, to mark what was paid for elsewhere: what the site sells, and what is marked now. Null for anybody else. */
	products: HeldProduct[] | null;
}

/** Whether a page is for somebody the site works with. `posted`: its pipeline has posted, or has something scheduled. */
export const stageOf = (terms: PlanTerms, known: { bought: boolean; posted: boolean }): PlanStage => terms.stage ?? (terms.paid || known.bought || known.posted ? "client" : "new");

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** A product's id as it was sent; null when it is none. */
export const productId = (sent: unknown): string | null => (typeof sent === "string" && UUID.test(sent) ? sent.toLowerCase() : null);

/** As a page keeps them; what is none of it is left out. */
export function planTerms(kept: Record<string, unknown> | null | undefined): PlanTerms {
	const { stage, hide } = kept ?? {};
	const paid = (kept?.paid ?? {}) as { product?: unknown; at?: unknown };
	const product = productId(paid.product);
	return {
		stage: PLAN_STAGES.find((s) => s === stage) ?? null,
		paid: product && typeof paid.at === "string" && !Number.isNaN(Date.parse(paid.at)) ? { product, at: paid.at } : null,
		hide: Array.isArray(hide) ? [...new Set(hide.filter((id): id is string => typeof id === "string" && BLOCK_ID.test(id)))].slice(0, 20) : [],
	};
}

/** The product a button leads to, by its id or its link name, however the address is written. */
export function productOf(link: string, products: readonly PlanPackage[]): PlanPackage | undefined {
	const key = link.startsWith(`${BUY_PATH}/`) ? parseBuyKey(link.slice(BUY_PATH.length + 1).split(/[/?#]/)[0]) : null;
	return key ? products.find((p) => ("id" in key ? p.id === key.id : p.linkName === key.linkName)) : undefined;
}

/**
 * What is still offered to somebody who has `held`: not what they have, nor a monthly product that costs no
 * more than theirs. A dearer monthly one is asked for (`move`): a second checkout would bill them for both.
 */
export function offersLeft(products: readonly PlanPackage[], held: readonly HeldProduct[]): PlanPackage[] {
	const paying = Math.max(0, ...held.filter((p) => p.monthly).map((p) => Number(p.amount)));
	return products
		.filter((p) => !held.some((h) => h.id === p.id) && !(p.monthly && Number(p.amount) <= paying))
		.map((p) => (p.monthly && paying > 0 ? { ...p, move: true } : p));
}

/** The offers in a layout, for its plan's people to leave some out. */
export const offerBlocks = (blocks: readonly PageBlock[]): PageBlock[] => blocks.filter((b) => b.type === "packages" && !b.hidden);
