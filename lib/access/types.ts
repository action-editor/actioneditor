/**
 * Access products: what a
 * site owner sells to open locked training and community. Pure and
 * browser-safe.
 *
 * A product unlocks any of:
 *   everything      all training and all community on this site
 *   training:all    every course, including ones added later
 *   community:all   every board, including ones added later
 *   course:<id>     one course
 *   board:<id>      one board
 *
 * It is sold under the product id `access_<uuid>` through the site's own
 * checkout, so a purchase is an ordinary payment row; who holds what is read
 * from those rows (lib/access/store.ts).
 *
 * A product can also add cloud credits (`cloud_credits`, a credit pack): each
 * purchase adds that many credits for cloud work the buyer's plan does not
 * cover (lib/plan/trial-credits.ts). A pack is paid once, and may unlock
 * nothing else.
 */

import type { CatalogEntry } from "@/lib/payments/catalog";
import { orderAccessStatus, subscriptionAccessStatus } from "@/lib/payments/status";

export const ACCESS_BILLING = ["one_time", "monthly"] as const;
export type AccessBilling = (typeof ACCESS_BILLING)[number];

/** The product id a payment carries for an access product. */
export const ACCESS_PRODUCT_PREFIX = "access_";

export const ACCESS_NAME_MAX = 80;
export const ACCESS_SUMMARY_MAX = 400;
export const ACCESS_AMOUNT_MIN = 1;
export const ACCESS_AMOUNT_MAX = 10000;
export const GRANT_NOTE_MAX = 200;
export const CLOUD_CREDITS_MAX = 100000;

export interface AccessProductRow {
	id: string;
	name: string;
	summary: string;
	/** Decimal string, two places: "97.00". Per month when monthly. */
	amount: string;
	currency: "USD";
	billing: AccessBilling;
	unlocks: string[];
	on_sale: boolean;
	position: number;
	/** Cloud credits each purchase adds; 0 for a product that is not a credit pack. */
	cloud_credits: number;
	/** Paid once with the first month: "500.00", or "0.00" for none. */
	setup_fee: string;
}

/** A product offered next to a locked lesson or board. */
export interface AccessOffer {
	productId: string;
	name: string;
	summary: string;
	amount: string;
	currency: "USD";
	billing: AccessBilling;
}

/** Characters in a locked board's or course's sales page. */
export const SALES_PAGE_MAX = 20_000;

/** What sells a locked board or course: shown in its place, so it never carries a thread, a post or a lesson. */
export interface SalesPage {
	title: string;
	summary: string;
	/** Markdown the owner wrote; empty when they wrote none. */
	body: string;
}

/** An access product's checkout page (components/checkout-page.tsx), for links from anywhere: `/buy/<link name or id>`. */
export const BUY_PATH = "/buy";
/** On a checkout page: open the payment sheet at once. Where sign-in brings a buyer back. */
export const BUY_NOW_PARAM = "pay";

/** On a checkout page: the plan page (/plan/<name>) its buyer comes from, which then knows of the purchase (lib/pages/plan-sales.ts). */
export const BUY_PLAN_PARAM = "plan";

/** Pure: the checkout page of a product, by its link name when it has one. `now` opens the payment sheet; `plan`: the plan page it is bought from. */
export function buyPath(product: { id: string; link_name?: string | null }, opts: { now?: boolean; plan?: string | null } = {}): string {
	const query = new URLSearchParams({ ...(opts.now ? { [BUY_NOW_PARAM]: "1" } : {}), ...(opts.plan ? { [BUY_PLAN_PARAM]: opts.plan } : {}) }).toString();
	return `${BUY_PATH}/${product.link_name || product.id}${query ? `?${query}` : ""}`;
}

/** Pure: the same page from a payment's product id (`access_<id>`), opening the payment sheet; null for any other product. */
export function buyNowPath(productId: string, plan?: string | null): string | null {
	const id = accessProductUuid(productId);
	return id ? buyPath({ id }, { now: true, plan }) : null;
}

/** Pure: a link on a plan page, with the plan's name on it when it leads to a checkout page. */
export function linkFromPlan(href: string, plan: string | undefined): string {
	if (!plan || !href.startsWith(`${BUY_PATH}/`)) return href;
	const url = new URL(href, "https://site.invalid");
	url.searchParams.set(BUY_PLAN_PARAM, plan);
	return url.pathname + url.search + url.hash;
}

/** Pure: the plan page a checkout was opened from, by the page's own query. */
export const planBoughtFor = (query: string): string | null => new URLSearchParams(query).get(BUY_PLAN_PARAM) || null;

/** Pure: whether an address on this site is a checkout page's. */
export const isBuyPath = (path: string): boolean => path.startsWith(`${BUY_PATH}/`);

const LINK_NAME = /^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$/;

/** Pure: what a checkout address names: a product's id (with or without `access_`) or its link name, or null. */
export function parseBuyKey(raw: unknown): { id: string } | { linkName: string } | null {
	if (typeof raw !== "string") return null;
	const v = raw.trim().toLowerCase();
	if (UUID.test(v)) return { id: v };
	const id = accessProductUuid(v);
	if (id) return { id };
	return LINK_NAME.test(v) ? { linkName: v } : null;
}

/** Pure: a link name suggested by a product's name ("Action Editor unlock" → "action-editor-unlock"), or "" when it gives none. */
export function suggestLinkName(name: string): string {
	const v = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 60)
		.replace(/^-+|-+$/g, "");
	return LINK_NAME.test(v) ? v : "";
}

/** A link name as typed, or null for none. Throws when it is not one. */
export function linkNameInput(value: unknown): string | null {
	const v = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (!v) return null;
	if (!LINK_NAME.test(v)) throw new AccessInputError("A link name is 3 to 60 letters, numbers and dashes, like ads-course.");
	if (UUID.test(v)) throw new AccessInputError("Choose a link name that isn't an id.");
	return v;
}

/** What a checkout page shows. Never more than a visitor may know: names and prices, no content. */
/** What the owner wrote for after a product is bought, for its buyers alone (lib/payments/purchase-email.ts); empty: nothing of it. */
export interface AfterPurchase {
	text: string;
	link: string;
	/** The words on the link's button. */
	label: string;
}
export const NOTHING_AFTER: AfterPurchase = { text: "", link: "", label: "" };
/** The longest each may be: they are a newsletter's fields too, which hold a line and not a page. */
export const AFTER_MAX = { text: 400, link: 300, label: 40 } as const;

/** Pure: a product's kept words, whatever is there. */
export function afterPurchaseOf(kept: unknown): AfterPurchase {
	const of = (kept && typeof kept === "object" ? kept : {}) as Record<string, unknown>;
	const words = (key: keyof AfterPurchase) => (typeof of[key] === "string" ? of[key].trim().slice(0, AFTER_MAX[key]) : "");
	return { text: words("text"), link: words("link"), label: words("label") };
}

/** Pure: those words as they were typed, or null for none. The link opens from an email, so it is a whole address. */
export function afterPurchaseInput(v: unknown): AfterPurchase | null {
	const after = afterPurchaseOf(v);
	if (after.link && !(URL.canParse(after.link) && new URL(after.link).protocol === "https:")) throw new AccessInputError("The link is a whole address that starts with https://.");
	return after.text || after.link ? after : null;
}

export interface CheckoutPageData {
	/** `setupFee`: paid once with the first month, or null. */
	product: AccessOffer & { setupFee: string | null };
	/** On sale, and a payment method here sells it. */
	canBuy: boolean;
	/** What it opens, in the order it is shown. */
	includes: CheckoutInclude[];
	/** The viewer opens all of it already, or pays for it by the month. Never for a credit pack, which can be bought again. */
	held: boolean;
	/** Its buyers are told what to do next, by email. */
	next: boolean;
	/** The same words and link, for somebody who has it. */
	after: AfterPurchase | null;
	signedIn: boolean;
	/** The viewer's own address, so they see which account gets it. */
	email: string | null;
	/** Where someone who bought it elsewhere claims it (/claim/…), or null when it takes no claims. */
	claimPath: string | null;
}

export type CheckoutInclude =
	| { kind: "everything" | "training" | "community" }
	| { kind: "course" | "board"; title: string }
	| { kind: "credits"; count: number }
	/** Dollars of search storage: the buyer's own on this site, or their hosted search store's. */
	| { kind: "storage" | "siteStorage"; dollars: number };

/** Pure: whether someone already opens everything a product does. */
export function holdsAll(set: AccessSet, unlocks: readonly string[]): boolean {
	const all = unlocks.map(parseUnlock).filter((u): u is string => u !== null);
	return (
		all.length > 0 &&
		all.every((u) => {
			if (u === "everything") return set.everything;
			if (u === "training:all") return set.everything || set.training;
			if (u === "community:all") return set.everything || set.community;
			return u.startsWith("course:") ? coversCourse(set, u.slice(7)) : coversBoard(set, u.slice(6));
		})
	);
}

/** What someone holds, folded from every product they bought or were given. */
export interface AccessSet {
	everything: boolean;
	training: boolean;
	community: boolean;
	courses: string[];
	boards: string[];
}

export const NO_ACCESS: AccessSet = Object.freeze({
	everything: false,
	training: false,
	community: false,
	courses: [],
	boards: [],
}) as AccessSet;

/** The site's owners: everything. */
export const ALL_ACCESS: AccessSet = Object.freeze({
	everything: true,
	training: true,
	community: true,
	courses: [],
	boards: [],
}) as AccessSet;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function accessProductId(id: string): string {
	return `${ACCESS_PRODUCT_PREFIX}${id}`;
}

/** The access product's own id inside a payment's product id, or null for any other product. */
export function accessProductUuid(productId: string | null | undefined): string | null {
	if (!productId?.startsWith(ACCESS_PRODUCT_PREFIX)) return null;
	const id = productId.slice(ACCESS_PRODUCT_PREFIX.length);
	return UUID.test(id) ? id.toLowerCase() : null;
}

/** One unlock as stored, or null when it is not one. */
export function parseUnlock(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const v = value.trim();
	if (v === "everything" || v === "training:all" || v === "community:all") return v;
	const m = /^(course|board):(.+)$/.exec(v);
	return m && UUID.test(m[2]) ? `${m[1]}:${m[2].toLowerCase()}` : null;
}

/** A product's unlocks, cleaned and without repeats. Throws when there are none, unless `allowNone` (a credit pack). */
export function unlocksInput(value: unknown, opts: { allowNone?: boolean } = {}): string[] {
	if (opts.allowNone && Array.isArray(value) && value.length === 0) return [];
	if (!Array.isArray(value)) throw new AccessInputError("Choose what the product unlocks.");
	const out: string[] = [];
	for (const item of value) {
		const unlock = parseUnlock(item);
		if (!unlock) throw new AccessInputError(`Not something a product can unlock: ${String(item).slice(0, 60)}`);
		if (!out.includes(unlock)) out.push(unlock);
	}
	if (out.length === 0) throw new AccessInputError("Choose what the product unlocks.");
	return out.includes("everything") ? ["everything"] : out;
}

/**
 * A product's unlocks after one box is ticked or cleared in /admin → Access.
 * Any number of courses and boards go together. A wide choice and what it
 * already covers never sit side by side, so the last one ticked wins: "all
 * community" drops single boards, and a single board drops "all community".
 */
export function toggleUnlock(unlocks: readonly string[], unlock: string, on: boolean): string[] {
	if (!on) return unlocks.filter((u) => u !== unlock);
	if (unlock === "everything") return ["everything"];
	const side = (u: string) => (u === "training:all" || u.startsWith("course:") ? "training" : "community");
	const wide = (u: string) => u.endsWith(":all");
	const kept = unlocks.filter((u) => u !== "everything" && u !== unlock && (side(u) !== side(unlock) || (!wide(u) && !wide(unlock))));
	return [...kept, unlock];
}

/** Fold a product's unlocks into a set. */
export function addUnlocks(set: AccessSet, unlocks: readonly string[]): AccessSet {
	const out: AccessSet = { ...set, courses: [...set.courses], boards: [...set.boards] };
	for (const raw of unlocks) {
		const u = parseUnlock(raw);
		if (!u) continue;
		if (u === "everything") out.everything = true;
		else if (u === "training:all") out.training = true;
		else if (u === "community:all") out.community = true;
		else if (u.startsWith("course:")) {
			if (!out.courses.includes(u.slice(7))) out.courses.push(u.slice(7));
		} else if (!out.boards.includes(u.slice(6))) out.boards.push(u.slice(6));
	}
	return out;
}

export function coversCourse(set: AccessSet, courseId: string): boolean {
	return set.everything || set.training || set.courses.includes(courseId.toLowerCase());
}

export function coversBoard(set: AccessSet, boardId: string): boolean {
	return set.everything || set.community || set.boards.includes(boardId.toLowerCase());
}

/** What a locked lesson or board is: `course:<id>` or `board:<id>`. */
export function parseTarget(value: unknown): { kind: "course" | "board"; id: string } | null {
	const u = parseUnlock(value);
	if (!u || !(u.startsWith("course:") || u.startsWith("board:"))) return null;
	const [kind, id] = u.split(":") as ["course" | "board", string];
	return { kind, id };
}

/** Whether a product's unlocks open a course or board. */
export function productCovers(unlocks: readonly string[], target: { kind: "course" | "board"; id: string }): boolean {
	const set = addUnlocks(NO_ACCESS, unlocks);
	return target.kind === "course" ? coversCourse(set, target.id) : coversBoard(set, target.id);
}

/** Whether a stored order still grants what it bought: paid and not refunded or charged back. */
export function orderGrants(row: { status?: string | null; reversed_at?: string | null }): boolean {
	return orderAccessStatus(row) === "completed";
}

/**
 * Whether a stored subscription grants right now: paid, or cancelled but in
 * the month already paid for, or a failed renewal still in its grace days
 * (`periodEndAfterPayment` adds them to the period end).
 */
export function subscriptionGrants(
	row: { status?: string | null; current_period_end?: string | null; auto_renews?: boolean | null },
	now: Date = new Date(),
): boolean {
	const s = subscriptionAccessStatus(row, now);
	return s === "active" || s === "past_due";
}

/** How checkout sells a product: the same shape as the fixed catalog. */
export function catalogEntryForProduct(p: Pick<AccessProductRow, "id" | "name" | "amount" | "billing"> & { setup_fee?: string }): CatalogEntry {
	return {
		productId: accessProductId(p.id),
		key: "ACCESS",
		name: p.name,
		amount: p.amount,
		currency: "USD",
		...(p.billing === "monthly" && Number(p.setup_fee ?? 0) > 0 ? { setupFee: p.setup_fee } : {}),
		kind: p.billing === "monthly" ? "subscription" : "one_time",
	};
}

/** A price as stored: "97" or "97.5" → "97.00", "97.50". Throws when out of range. */
export function amountInput(value: unknown): string {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim().replace(/^\$/, "")) : Number.NaN;
	if (!Number.isFinite(n) || n < ACCESS_AMOUNT_MIN || n > ACCESS_AMOUNT_MAX) {
		throw new AccessInputError(`The price is between $${ACCESS_AMOUNT_MIN} and $${ACCESS_AMOUNT_MAX}.`);
	}
	return (Math.round(n * 100) / 100).toFixed(2);
}

/** A setup fee as stored; empty or 0 is none. */
export function setupFeeInput(value: unknown): string {
	const text = typeof value === "string" ? value.trim().replace(/^\$/, "") : value;
	if (text === "" || Number(text) === 0) return "0.00";
	return amountInput(text);
}

export function nameInput(value: unknown): string {
	const v = typeof value === "string" ? value.trim() : "";
	if (!v) throw new AccessInputError("Give the product a name.");
	if (v.length > ACCESS_NAME_MAX) throw new AccessInputError(`The name is at most ${ACCESS_NAME_MAX} characters.`);
	return v;
}

export function summaryInput(value: unknown): string {
	const v = typeof value === "string" ? value.trim() : "";
	if (v.length > ACCESS_SUMMARY_MAX) throw new AccessInputError(`The summary is at most ${ACCESS_SUMMARY_MAX} characters.`);
	return v;
}

export function billingInput(value: unknown): AccessBilling {
	if (value === "one_time" || value === "monthly") return value;
	throw new AccessInputError("Billing is one-time or monthly.");
}

/** Cloud credits a purchase adds: a whole number, 0 to {@link CLOUD_CREDITS_MAX}. */
export function cloudCreditsInput(value: unknown): number {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
	if (!Number.isInteger(n) || n < 0 || n > CLOUD_CREDITS_MAX) {
		throw new AccessInputError(`Cloud credits are a whole number from 0 to ${CLOUD_CREDITS_MAX}.`);
	}
	return n;
}

/** The most search storage one purchase adds, in dollars. */
export const STORAGE_DOLLARS_MAX = 10_000;

/** Search storage a purchase adds, in dollars: 0 to {@link STORAGE_DOLLARS_MAX}, to the cent. */
export function storageDollarsInput(value: unknown): number {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value.trim()) : Number.NaN;
	if (!Number.isFinite(n) || n < 0 || n > STORAGE_DOLLARS_MAX || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
		throw new AccessInputError(`Search storage is an amount from 0 to ${STORAGE_DOLLARS_MAX}, to the cent.`);
	}
	return Math.round(n * 100) / 100;
}

/** What a product adds to a search storage balance (lib/store-billing/orders.ts): the buyer's own on this site, and their hosted store's. */
export interface ProductStorage {
	account: number;
	site: number;
}

/** A product as it would be saved: work done for the buyer (`service`, shown on client plans), something to open, or credits or search storage to add, and those only when paid once. */
export function checkProductShape(p: { unlocks: readonly string[]; cloud_credits: number; billing: AccessBilling; storage?: number; service?: boolean; setupFee?: string }): void {
	const storage = p.storage ?? 0;
	if (Number(p.setupFee ?? 0) > 0 && (p.billing !== "monthly" || !p.service || p.unlocks.length > 0)) {
		// A lesson or board offers what opens it by its price alone, so a fee there would be a surprise.
		throw new AccessInputError("A setup fee goes on a monthly product shown on client plans that unlocks nothing. Set the fee to 0 first.");
	}
	if (p.cloud_credits > 0 && p.billing !== "one_time") throw new AccessInputError("A credit pack is paid once: set billing to one-time.");
	if (storage > 0 && p.billing !== "one_time") throw new AccessInputError("Search storage is paid once: set billing to one-time.");
	if (p.unlocks.length === 0 && p.cloud_credits <= 0 && storage <= 0 && !p.service) throw new AccessInputError("Choose what the product unlocks, or give it cloud credits or search storage.");
}

/** Cloud credits bought: each paid order of a pack adds its credits, and so does an owner's grant of one. */
export function boughtCreditsTotal(
	orders: readonly { product: string; credits: number }[],
	grants: readonly { product: string; credits: number }[],
): number {
	let total = 0;
	for (const o of orders) total += Math.max(o.credits, 0);
	for (const g of grants) total += Math.max(g.credits, 0);
	return total;
}

export class AccessInputError extends Error {}
