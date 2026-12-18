import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Pure helpers for the public, link-shareable UGC Distribution Plan
 * feature (`/ugc/[ugcId]`). Mirrors the architecture of
 * `lib/social/promotion-plan.ts`.
 *
 * The companion API routes live under `app/api/ugc/[ugcId]/*` and the
 * UI under `app/(shared)/ugc/[ugcId]/*`. Schema lives in
 * supabase/schema.sql.
 */

// ---------------------------------------------------------------------------
// Constants & validators
// ---------------------------------------------------------------------------

const UGC_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

/** Reserved at the top level of `app/(shared)/ugc/` so we never let a plan claim them. */
const RESERVED_UGC_IDS = new Set([
	"new",
	"create",
	"admin",
	"api",
	"_next",
	"favicon",
]);

export type UgcIdParseResult =
	| { ok: true; id: string }
	| { ok: false; error: string };

/**
 * Normalises a slug from URL params or request bodies. Returns the
 * canonical (lowercased, trimmed) id or a structured error.
 */
export function parseUgcId(raw: unknown): UgcIdParseResult {
	if (typeof raw !== "string") {
		return { ok: false, error: "ugc id is required" };
	}
	const id = raw.trim().toLowerCase();
	if (!id) return { ok: false, error: "ugc id is required" };
	if (id.length < 3) return { ok: false, error: "ugc id must be at least 3 characters" };
	if (id.length > 64) return { ok: false, error: "ugc id must be at most 64 characters" };
	if (!UGC_ID_RE.test(id)) {
		return {
			ok: false,
			error: "ugc id may only contain lowercase letters, digits, and dashes",
		};
	}
	if (RESERVED_UGC_IDS.has(id)) {
		return { ok: false, error: `"${id}" is a reserved ugc id` };
	}
	return { ok: true, id };
}

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

export interface UgcInfluencer {
	name: string;
	city: string;
	country: string;
	ig: string;
	tt: string;
	yt: string;
	fb: string;
	li: string;
	pin: string;
	threads: string;
	upwork: string;
	fiverr: string;
	comments: string;
	ugcCost: number;
	ugcCostType: "est" | "act";
	status: "pending" | "approved" | "rejected";
}

export interface UgcCoworkingSpace {
	name: string;
	contact: string;
	email: string;
	phone: string;
	website: string;
	address: string;
	comments: string;
	qty: number;
	shipping: number;
	shippingType: "est" | "act";
	fee: number;
	feeType: "est" | "act";
	status: "pending" | "approved" | "rejected";
}

export interface UgcEvent {
	name: string;
	email: string;
	phone: string;
	comments: string;
	qty: number;
	shipping: number;
	shippingType: "est" | "act";
	fee: number;
	feeType: "est" | "act";
	status: "pending" | "approved" | "rejected";
}

export interface UgcPlanData {
	// Campaign Goals
	productName: string;
	productPrice: number;
	profitMargin: number;
	targetInfluencers: number;
	appAcceptanceRate: number;

	// Acquisition & Setup Costs
	shippingPrice: number;
	shippingPriceType: "est" | "act";
	adBudgetPerApp: number;
	whopFee: number;
	whopFeeType: "est" | "act";
	craiUsers: number;
	craiFeeType: "est" | "act";

	// Content Creators
	influencers: UgcInfluencer[];

	// Alternative Distribution
	coworking: UgcCoworkingSpace[];
	events: UgcEvent[];

	// Funnel & ROI
	funnelType: "leads" | "sales";
	funnel: {
		ctr: number;
		lpConv: number;
		leadConv: number;
		saleConv: number;
	};
	ugcClipping: {
		budget: number;
		cpm: number;
	};
	repurposedClipping: {
		budget: number;
		cpm: number;
	};
	managementPercentage: {
		ugc: { val: number; type: "est" | "act" };
		repurposed: { val: number; type: "est" | "act" };
	};
}

export interface UgcPlanRow {
	id: string;
	title: string;
	data: UgcPlanData;
	created_at: string;
	updated_at: string;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export function defaultUgcData(): UgcPlanData {
	return {
		productName: "",
		productPrice: 99,
		profitMargin: 50,
		targetInfluencers: 50,
		appAcceptanceRate: 10,
		shippingPrice: 10,
		shippingPriceType: "est",
		adBudgetPerApp: 1,
		whopFee: 250,
		whopFeeType: "act",
		craiUsers: 1,
		craiFeeType: "act",
		influencers: [],
		coworking: [],
		events: [],
		funnelType: "sales",
		funnel: {
			ctr: 1.5,
			lpConv: 60,
			leadConv: 25,
			saleConv: 3,
		},
		ugcClipping: {
			budget: 500,
			cpm: 5,
		},
		repurposedClipping: {
			budget: 200,
			cpm: 3,
		},
		managementPercentage: {
			ugc: { val: 25, type: "act" },
			repurposed: { val: 15, type: "act" },
		},
	};
}

/**
 * Coerces an unknown JSON value into a fully-typed `UgcPlanData`,
 * filling in any missing fields with defaults.
 */
export function sanitiseUgcData(raw: unknown): UgcPlanData {
	const base = defaultUgcData();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const r = raw as Record<string, unknown>;

	const num = (v: unknown, fallback: number): number => {
		const n = Number(v);
		return Number.isFinite(n) ? n : fallback;
	};
	const nonNeg = (v: unknown, fallback: number): number => {
		const n = num(v, fallback);
		return n < 0 ? fallback : n;
	};
	const str = (v: unknown, fallback: string): string =>
		typeof v === "string" ? v : fallback;
	const estAct = (v: unknown, fallback: "est" | "act"): "est" | "act" =>
		v === "est" || v === "act" ? v : fallback;
	const status = (v: unknown, fallback: "pending" | "approved" | "rejected"): "pending" | "approved" | "rejected" =>
		v === "pending" || v === "approved" || v === "rejected" ? v : fallback;

	const sanitiseInfluencer = (inf: unknown): UgcInfluencer => {
		const d: UgcInfluencer = {
			name: "", city: "", country: "",
			ig: "", tt: "", yt: "", fb: "", li: "",
			pin: "", threads: "", upwork: "", fiverr: "",
			comments: "", ugcCost: 0, ugcCostType: "est", status: "pending",
		};
		if (!inf || typeof inf !== "object") return d;
		const i = inf as Record<string, unknown>;
		return {
			name: str(i.name, d.name),
			city: str(i.city, d.city),
			country: str(i.country, d.country),
			ig: str(i.ig, d.ig),
			tt: str(i.tt, d.tt),
			yt: str(i.yt, d.yt),
			fb: str(i.fb, d.fb),
			li: str(i.li, d.li),
			pin: str(i.pin, d.pin),
			threads: str(i.threads, d.threads),
			upwork: str(i.upwork, d.upwork),
			fiverr: str(i.fiverr, d.fiverr),
			comments: str(i.comments, d.comments),
			ugcCost: nonNeg(i.ugcCost, d.ugcCost),
			ugcCostType: estAct(i.ugcCostType, d.ugcCostType),
			status: status(i.status, d.status),
		};
	};

	const sanitiseCoworking = (cw: unknown): UgcCoworkingSpace => {
		const d: UgcCoworkingSpace = {
			name: "", contact: "", email: "", phone: "", website: "", address: "",
			comments: "", qty: 0, shipping: 0, shippingType: "est",
			fee: 0, feeType: "est", status: "pending",
		};
		if (!cw || typeof cw !== "object") return d;
		const c = cw as Record<string, unknown>;
		return {
			name: str(c.name, d.name),
			contact: str(c.contact, d.contact),
			email: str(c.email, d.email),
			phone: str(c.phone, d.phone),
			website: str(c.website, d.website),
			address: str(c.address, d.address),
			comments: str(c.comments, d.comments),
			qty: nonNeg(c.qty, d.qty),
			shipping: nonNeg(c.shipping, d.shipping),
			shippingType: estAct(c.shippingType, d.shippingType),
			fee: nonNeg(c.fee, d.fee),
			feeType: estAct(c.feeType, d.feeType),
			status: status(c.status, d.status),
		};
	};

	const sanitiseEvent = (ev: unknown): UgcEvent => {
		const d: UgcEvent = {
			name: "", email: "", phone: "", comments: "",
			qty: 0, shipping: 0, shippingType: "est",
			fee: 0, feeType: "est", status: "pending",
		};
		if (!ev || typeof ev !== "object") return d;
		const e = ev as Record<string, unknown>;
		return {
			name: str(e.name, d.name),
			email: str(e.email, d.email),
			phone: str(e.phone, d.phone),
			comments: str(e.comments, d.comments),
			qty: nonNeg(e.qty, d.qty),
			shipping: nonNeg(e.shipping, d.shipping),
			shippingType: estAct(e.shippingType, d.shippingType),
			fee: nonNeg(e.fee, d.fee),
			feeType: estAct(e.feeType, d.feeType),
			status: status(e.status, d.status),
		};
	};

	const rawFunnel = (r.funnel ?? {}) as Record<string, unknown>;
	const rawUgc = (r.ugcClipping ?? {}) as Record<string, unknown>;
	const rawRepurposed = (r.repurposedClipping ?? {}) as Record<string, unknown>;
	const rawMgmt = (r.managementPercentage ?? {}) as Record<string, unknown>;
	const rawMgmtUgc = (rawMgmt.ugc ?? {}) as Record<string, unknown>;
	const rawMgmtRepurposed = (rawMgmt.repurposed ?? {}) as Record<string, unknown>;

	return {
		productName: str(r.productName, base.productName),
		productPrice: nonNeg(r.productPrice, base.productPrice),
		profitMargin: nonNeg(r.profitMargin, base.profitMargin),
		targetInfluencers: nonNeg(r.targetInfluencers, base.targetInfluencers),
		appAcceptanceRate: nonNeg(r.appAcceptanceRate, base.appAcceptanceRate),
		shippingPrice: nonNeg(r.shippingPrice, base.shippingPrice),
		shippingPriceType: estAct(r.shippingPriceType, base.shippingPriceType),
		adBudgetPerApp: nonNeg(r.adBudgetPerApp, base.adBudgetPerApp),
		whopFee: nonNeg(r.whopFee, base.whopFee),
		whopFeeType: estAct(r.whopFeeType, base.whopFeeType),
		craiUsers: nonNeg(r.craiUsers, base.craiUsers),
		craiFeeType: estAct(r.craiFeeType, base.craiFeeType),
		influencers: Array.isArray(r.influencers)
			? r.influencers.map(sanitiseInfluencer)
			: base.influencers,
		coworking: Array.isArray(r.coworking)
			? r.coworking.map(sanitiseCoworking)
			: base.coworking,
		events: Array.isArray(r.events)
			? r.events.map(sanitiseEvent)
			: base.events,
		funnelType: r.funnelType === "leads" || r.funnelType === "sales"
			? r.funnelType
			: base.funnelType,
		funnel: {
			ctr: nonNeg(rawFunnel.ctr, base.funnel.ctr),
			lpConv: nonNeg(rawFunnel.lpConv, base.funnel.lpConv),
			leadConv: nonNeg(rawFunnel.leadConv, base.funnel.leadConv),
			saleConv: nonNeg(rawFunnel.saleConv, base.funnel.saleConv),
		},
		ugcClipping: {
			budget: nonNeg(rawUgc.budget, base.ugcClipping.budget),
			cpm: nonNeg(rawUgc.cpm, base.ugcClipping.cpm),
		},
		repurposedClipping: {
			budget: nonNeg(rawRepurposed.budget, base.repurposedClipping.budget),
			cpm: nonNeg(rawRepurposed.cpm, base.repurposedClipping.cpm),
		},
		managementPercentage: {
			ugc: {
				val: nonNeg(rawMgmtUgc.val, base.managementPercentage.ugc.val),
				type: estAct(rawMgmtUgc.type, base.managementPercentage.ugc.type),
			},
			repurposed: {
				val: nonNeg(rawMgmtRepurposed.val, base.managementPercentage.repurposed.val),
				type: estAct(rawMgmtRepurposed.type, base.managementPercentage.repurposed.type),
			},
		},
	};
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------

/**
 * Loads a UGC plan by slug. Returns null if not found.
 * Uses the service-role client — no RLS reliance.
 */
export async function getUgcPlan(
	supabase: SupabaseClient,
	ugcId: string,
): Promise<UgcPlanRow | null> {
	// Kept in `pages` since stage 7 (lib/pages/plan-store.ts).
	const { getUgcPlanRow } = await import("@/lib/pages/plan-store");
	const row = await getUgcPlanRow(supabase, ugcId);
	if (!row) return null;
	const { createdBy: _createdBy, ...plan } = row;
	return plan;
}
