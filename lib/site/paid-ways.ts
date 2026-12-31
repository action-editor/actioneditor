/**
 * PLUGGABLE SEAM: ways to sell a run (index: docs/PLUGGABLE-SEAMS.md)
 *
 * A run on this site's own machines and AI (a render, a transcript, captions, a translation, …) can be
 * sold in more than one way: as a step of a HighLevel workflow, charged to HighLevel's wallet, and as a
 * request of an AI agent, paid in USDC over x402. This is the list of those ways. The site's owner sets
 * what a run costs in each one in /admin → Paid workflow runs: the same as HighLevel's price, or its own.
 *
 * What plugs in: an entry of PAID_WAYS, from code in this repository. No plugin and no pack adds one.
 *
 * To add a way (docs/developers/selling-runs.md has each step):
 * 1. The integration that takes the payment, with a method in lib/payments/methods.ts that tells whether it can.
 * 2. Its entry here, with the runs it sells, what /admin says of it and how much it may lose (`shop`). /admin
 *    then has its prices.
 * 3. The code that takes the payment. It asks `waySale` (integrations/highlevel-workflows/sale.ts) whether a run
 *    can be sold right now and for how much, keeps a row of `paid_runs` from before the run starts, and says there
 *    how the payment ended (./paid-runs.ts).
 * To sell one more run in a way that is here: its entry in the integration's list of runs
 * (integrations/agentcash/runs.ts for x402), and its name in `runs` here.
 *
 * Keep in step:
 * - ./workflow-price-table.ts, which names the runs, and ./workflow-paid.ts, which has HighLevel's prices;
 * - the integration's README, and the page where its buyers read what they can order
 *   (docs/AGENTCASH_API.md for x402).
 *
 * Do not: write a price or a way's id at a place that sells or shows runs; read them from here. Do not
 * name a run in `runs` whose request cannot bring all it needs: a HighLevel step works on its location's
 * templates, files and keys, and a buyer without an account has none.
 *
 * Not on the seam: HighLevel's own runs. They have a price for the machine and one for an AI account, and their
 * charges are made and settled in integrations/highlevel-workflows. Their entry is here for its name.
 *
 * Pure, and safe in a browser.
 */

import { isWorkflowPrice, type WorkflowPrices } from "@/lib/site/workflow-paid";
import { type AiSteps, PRICED_STEPS, type PricedStep, wholeRunPrice } from "@/lib/site/workflow-price-table";

/**
 * How much a way may lose. A payment is collected after its run, so a run that gave nothing, whose buyer went
 * away, or whose payment did not go through, has cost this site its AI or a machine's time. No further run starts
 * once there are that many in 24 hours, unless more were paid for.
 */
export interface PaidRunLimits {
	/** Runs of one payer that go on at the same time. */
	open: number;
	/** Runs of one payer that were lost in this way. */
	lost: number;
	/** The same for all payers together. The runs that go on count as lost ones here: each may still become one. */
	lostAll: number;
}

export interface PaidWay {
	/** Kept in `paid_runs.way` and in the `workflowPaidWays` setting. */
	id: string;
	/** As /admin names it. */
	label: string;
	/** The integration that takes the payments (integrations/<id>). */
	integration: string;
	/** What it can sell. */
	runs: readonly PricedStep[];
	/** For a way that sells for a price of its own and is paid within its request. HighLevel has none. */
	shop?: {
		/** Who buys there, and how. */
		about: string;
		/** On this site, the page where its buyers read what they can order. */
		orders: string;
		/** Where the money goes, after "Look for the payment in". */
		paidTo: string;
		limits: PaidRunLimits;
	};
}

/** HighLevel's: the way every run in its workflows is sold. */
export const HIGHLEVEL_WAY = "highlevel";
export const X402_WAY = "x402";

export const PAID_WAYS: readonly PaidWay[] = [
	{ id: HIGHLEVEL_WAY, label: "HighLevel", integration: "highlevel-workflows", runs: PRICED_STEPS },
	{
		id: X402_WAY,
		label: "x402",
		integration: "agentcash",
		runs: ["translate"],
		shop: {
			about: "AI agents and other programs order the same run at this site's address and pay for it in USDC, without an account here.",
			orders: "/llms.txt",
			paidTo: "the wallet in EVM_PAYEE_ADDRESS",
			limits: { open: 5, lost: 5, lostAll: 20 },
		},
	},
];

/** The ways with a price of their own for a run, in the order /admin shows them. */
export const OTHER_WAYS: readonly PaidWay[] = PAID_WAYS.filter((w) => w.id !== HIGHLEVEL_WAY);

/** What is sold in the other ways, by way and run: micros for one run (a translation: for each language), or null for the same as HighLevel's. */
export type WayPrices = Partial<Record<string, Partial<Record<PricedStep, number | null>>>>;

/** The prices when each is of a way and a run that are here; null when nothing is sold; undefined when one is wrong. */
export function parseWayPrices(raw: unknown): WayPrices | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: WayPrices = {};
	for (const [id, prices] of Object.entries(raw)) {
		const way = OTHER_WAYS.find((w) => w.id === id);
		if (!way || !prices || typeof prices !== "object" || Array.isArray(prices)) return undefined;
		const sold: Partial<Record<PricedStep, number | null>> = {};
		for (const [run, price] of Object.entries(prices)) {
			if (!(way.runs as readonly string[]).includes(run) || (price !== null && !isWorkflowPrice(price))) return undefined;
			sold[run as PricedStep] = price;
		}
		if (Object.keys(sold).length) out[id] = sold;
	}
	return Object.keys(out).length ? out : null;
}

/** Micros for one run sold this way (a translation: for each language). Null: it is not sold there, or is to cost what HighLevel's does and that has no price. */
export function wayPrice(way: string, run: PricedStep, site: { ways: WayPrices | null; prices: WorkflowPrices | null; aiSteps: AiSteps }): number | null {
	const own = site.ways?.[way]?.[run];
	return own === null ? wholeRunPrice(run, site.prices, site.aiSteps) : (own ?? null);
}
