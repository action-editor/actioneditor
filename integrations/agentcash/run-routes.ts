/**
 * Runs of this site's own models and AI, sold to AI agents in USDC over x402. Which ones is the list in ./runs.ts.
 * Whether each is sold, and for how much, the site's owner sets in /admin → Paid workflow runs beside the price of the
 * same run in HighLevel's workflows (lib/site/paid-ways.ts). Where a workflow run itself has a price, an order pays that
 * once as well: both are one amount, and one payment.
 *
 * The order: the payment is checked, the run is written down and made, and only then is the payment collected. So a run
 * that gives nothing costs its buyer nothing, and one that is not paid for has cost this site its machine's time or its
 * AI. How many of those a wallet, and all wallets together, may leave is in the way's `limits` (lib/site/paid-ways.ts).
 */

import { HttpError, type ServiceRouter } from "@agentcash/router";
import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { type NotSold, waySale } from "@/integrations/highlevel-workflows";
import { dropPaidRun, type HoldRefusal, holdPaidRun, limitsOf, notePaid, notePaymentSent, notePaymentUnknown, type PaidRunStanding, paidRunOf } from "@/lib/site/paid-runs";
import { X402_WAY } from "@/lib/site/paid-ways";
import { WORKFLOW_PRICE_MAX_MICROS } from "@/lib/site/workflow-paid";
import { siteSettings } from "@/lib/site/settings";
import { type PricedStep, stepAction, wholeRunParts } from "@/lib/site/workflow-price-table";
import { getServiceSupabase } from "@/lib/supabase/service";
import { endInOrder } from "@/lib/util/wait-until";
import { collected, noteAnswers, paymentKey, paymentOf } from "./payment";
import { usdcFromMicros } from "./pricing";
import type { Offered } from "./published";
import { type Made, RUN_ROUTES, type RunRoute } from "./runs";

const STOPPED = "This site starts no more runs right now: too many are going on, or too many in the last 24 hours gave nothing or were not paid for. Try again later. Nothing was charged.";
const OLDER: [number, string] = [503, "Runs are not set up on this site. Nothing was charged."];
const NOTHING_WORKS: [number, string] = [503, "This site has nothing that works to make this run with right now. Try again later. Nothing was charged."];

/** Why a run cannot be ordered right now, and the status that is answered with. */
const NOT_SOLD: Record<NotSold, [number, string]> = {
	unpriced: [404, "This run is not sold on this site right now."],
	unread: [503, "What this site sells could not be read. Send this again in a minute. Nothing was charged."],
	payment: [503, "This site cannot take a payment over x402 right now. Nothing was charged."],
	older: OLDER,
	secret: NOTHING_WORKS,
	house: NOTHING_WORKS,
	closed: [503, STOPPED],
	busy: [503, STOPPED],
};

const LIMITS = limitsOf(X402_WAY);

/** Why a run did not start although its payment was checked. */
const REFUSALS: Record<Exclude<HoldRefusal, "repeat">, [number, string]> = {
	busy: [429, `${LIMITS.open} runs paid from this wallet are going on. Send this one again when one of them has ended. Nothing was charged.`],
	unpaid: [429, `${LIMITS.lost} runs ordered from this wallet in the last 24 hours gave nothing or were not paid for. Try again tomorrow. Nothing was charged.`],
	stopped: [503, STOPPED],
	older: OLDER,
};

/** What became of a payment that was used for a run already: a word for a program (docs/AGENTCASH_API.md lists them), and a text. */
const USED: Record<PaidRunStanding, [string, string]> = {
	going: ["in_progress", "The run this payment was sent for is not over yet. Its answer goes to the request that started it. Nothing was run again."],
	paid: ["collected", "This payment was used for a run already, and it was collected. The run's answer was sent once, to the request that started it, and is not kept. Sign a new payment for another run."],
	unknown: ["unknown", "This payment was used for a run already. Whether it was collected is not known. Look at the wallet before you sign another one."],
	over: ["not_collected", "This payment was used for a run already that gave nothing or was not paid for. It was not collected, and it will not be. Sign a new payment for another run."],
};
/** For one that was collected as this site's owner found out later: the answer may never have been sent. */
const FOUND_OUT = "This payment was used for a run already, and it was collected. If no answer reached you, ask this site's owner for the money back and name the run.";

/** Why a run is let go that its buyer did not wait for, and what the request is answered then. */
const BUYER_GONE = "The buyer's connection ended before the payment was collected.";
const NOBODY_THERE = "The connection ended before the payment was collected. Nothing was charged.";

/** What a test puts in place of the database, and of what makes the runs. */
export interface RunRouteDeps {
	supabase?: () => SupabaseClient;
	runs?: readonly RunRoute[];
}

const say = (status: number, error: string, more: object = {}) => Response.json({ success: false, error, ...more }, { status });

/** The answer to a payment that was used for a run already, or of which that cannot be read. Null: it was used for none. */
async function usedAlready(key: string, database: () => SupabaseClient): Promise<Response | null> {
	try {
		const run = await paidRunOf(database(), X402_WAY, key);
		if (!run) return null;
		const [payment, text] = USED[run.standing];
		return say(409, run.standing === "paid" && run.error ? FOUND_OUT : text, { payment, runId: run.id });
	} catch (e) {
		console.error("[agentcash-runs] not known whether a payment was used:", e instanceof Error ? e.message : e);
		return say(503, "Whether this payment was used for a run already could not be read. Send the same request again in a minute.");
	}
}

/** Micros for an order of this many units. Throws the answer to somebody who orders a run that cannot be sold right now. */
async function priceOf(run: PricedStep, units: number, database: () => SupabaseClient): Promise<number> {
	const { runs, feeMicros } = await waySale(X402_WAY, database);
	const sale = runs[run];
	if (sale && !sale.not && sale.micros !== null) return sale.micros * units + feeMicros;
	const [status, text] = NOT_SOLD[sale?.not ?? "unpriced"];
	throw new HttpError(text, status);
}

/**
 * An order's payment as the price of a unit and that of the run itself (`fee`, as it is now). Either may have changed
 * since the buyer asked for the price: what is written down is what is paid.
 */
export function partsOfPayment(paid: number, units: number, fee: number): { unitMicros: number; feeMicros: number } {
	const unitMicros = Math.max(1, Math.round((paid - fee) / units));
	return { unitMicros, feeMicros: fee && Math.max(0, paid - unitMicros * units) };
}

/**
 * What the documents offer. A reader may keep a document for an hour, so a run that cannot be ordered only at this
 * moment is in it all the same.
 */
export async function runsOnOffer(database: () => SupabaseClient = getServiceSupabase): Promise<Offered> {
	const { runs, feeMicros } = await waySale(X402_WAY, database);
	return { feeMicros, runs: Object.fromEntries(Object.entries(runs).flatMap(([run, { micros, not }]) => (micros !== null && (!not || not === "busy" || not === "unread") ? [[run, micros] as const] : []))) };
}

/**
 * A request for a run, before the payment library sees it. Answered here is what that one gets wrong:
 *
 * - A payment that was used for a run already. The payment service refuses it, and the library then asks for a new
 *   one, as if nothing had been paid.
 * - An order without a payment that does not fit. The library quotes the highest price it may ever ask for it.
 *
 * A request without a body is given the least order there is, and is quoted for that.
 */
export async function beforePayment(request: Request, deps: RunRouteDeps = {}): Promise<Request | Response> {
	const database = deps.supabase ?? getServiceSupabase;
	const path = new URL(request.url).pathname;
	const route = (deps.runs ?? RUN_ROUTES).find((r) => path.endsWith(`/${r.path}`));
	if (!route) return request;
	if (paymentOf(request)) {
		const key = paymentKey(request);
		// The library says what is wrong with it.
		if (!key) return request;
		const used = await usedAlready(key, database);
		if (used) return used;
		// Somebody who has signed a payment is not sent away by what was read some seconds ago.
		if ((await waySale(X402_WAY, database)).runs[route.run]?.not) await waySale(X402_WAY, database, true);
		return request;
	}
	const sent = await request.clone().text();
	if (!sent.trim()) {
		const headers = new Headers(request.headers);
		headers.set("content-type", "application/json");
		headers.delete("content-length");
		return new Request(request.url, { method: request.method, headers, body: JSON.stringify(route.least) });
	}
	let order: unknown;
	try {
		order = JSON.parse(sent);
	} catch {
		return say(400, "The request is not JSON.", { issues: [] });
	}
	const read = route.order.safeParse(order);
	if (read.success) return request;
	const { issues } = read.error;
	return say(400, [issues[0].path.join("."), issues[0].message].filter(Boolean).join(": "), { issues });
}

const runIdOf = (result: unknown) => (result as { runId: string }).runId;

export function registerRunRoutes(router: ServiceRouter, deps: RunRouteDeps = {}): void {
	const database = deps.supabase ?? getServiceSupabase;
	/** The run ends here, and its payment is not collected. */
	const letGo = (id: string, why: string, countsFor?: "nobody") =>
		dropPaidRun(database(), id, why, countsFor).catch((e: unknown) => console.error("[agentcash-runs] not let go:", id, e));

	for (const route of deps.runs ?? RUN_ROUTES) {
		router
			.route({ path: route.path, method: "POST" })
			.paid(async (order: unknown) => usdcFromMicros(await priceOf(route.run, route.units(order), database)), {
				// A price above this would be cut down to it, so it is the most that can be asked at all: every unit, and the run itself.
				maxPrice: usdcFromMicros(WORKFLOW_PRICE_MAX_MICROS * (route.mostUnits + 1)),
				protocols: ["x402"],
			})
			.body(route.order)
			.inputExample(route.example.order)
			.output(z.object({ runId: z.string() }).extend(route.answer.shape))
			.outputExample({ runId: "0b0f8a5e-6f0c-4f0e-9d5e-1f2a3b4c5d6e", ...route.example.answer })
			.description(route.description)
			.settlement({
				beforeSettle: async ({ request, result }) => {
					const id = runIdOf(result);
					try {
						if (!request.signal.aborted) await notePaymentSent(database(), id);
					} catch (e) {
						console.error("[agentcash-runs] not collected, because it could not be written down:", id, e);
						await letGo(id, "That its payment is collected next could not be written down, so it was not collected.");
						throw new HttpError("This run could not be written down, so its payment was not collected. Order it again with a new payment.", 503);
					}
					// The answer would reach nobody, and it is not kept.
					if (request.signal.aborted) {
						await letGo(id, BUYER_GONE);
						throw new HttpError(NOBODY_THERE, 408);
					}
					noteAnswers(paymentKey(request) as string);
				},
				afterSettle: async ({ request, result, payment }) => {
					collected(paymentKey(request) as string);
					await notePaid(database(), runIdOf(result), payment.transaction ?? payment.receipt ?? null);
				},
				onSettlementError: async ({ error, phase, payment, request, result }) => {
					const id = runIdOf(result);
					if (phase === "afterSettle") {
						console.error("[agentcash-runs] paid, but not written down:", { id, transaction: payment.transaction, payer: payment.payer }, error);
						return;
					}
					const { refusal, said } = collected(paymentKey(request) as string);
					if (refusal) await dropPaidRun(database(), id, `The payment was not made: ${refusal}.`);
					else await notePaymentUnknown(database(), id, `The payment service did not say whether the payment was made: ${said}`);
				},
			})
			.handler(async ({ body: order, wallet, request, requestId: id, payment }) => {
				if (request.signal.aborted) throw new HttpError("The connection ended before the run started. Nothing was charged.", 408);
				const key = paymentKey(request);
				if (!key) throw new HttpError("This payment can be read in more than one way. Its payload has to have exactly one of authorization, permit2Authorization and transaction, with one from and one nonce. Nothing was charged.", 400);
				const units = route.units(order);
				const { workflowPaidAiSteps: aiSteps, workflowPaidRunMicros } = siteSettings();
				const paid = partsOfPayment(Math.round(Number(payment?.amount) * 1_000_000), units, workflowPaidRunMicros ?? 0);
				const refusal = await holdPaidRun(database(), { id, way: X402_WAY, payer: wallet as string, action: stepAction(route.run), ...wholeRunParts(route.run, aiSteps), ...paid, units, payment: key }).catch((e: unknown) => {
					console.error("[agentcash-runs] not started:", e instanceof Error ? e.message : e);
					throw new HttpError("This run could not be written down. Send it again in a minute. Nothing was charged.", 503);
				});
				// The same payment came twice at the same moment.
				if (refusal === "repeat") return (await usedAlready(key, database)) ?? say(409, USED.unknown[1], { payment: USED.unknown[0] });
				if (refusal) {
					// So that whoever asks for the price next is told before signing a payment.
					if (refusal === "stopped") await waySale(X402_WAY, database, true);
					throw new HttpError(REFUSALS[refusal][1], REFUSALS[refusal][0]);
				}
				const make = async (): Promise<Made> => {
					let made = await route.make(database(), id, order, request.signal).catch((e: unknown): Made => {
						console.error("[agentcash-runs] run failed:", id, e);
						return { refusal: "The run failed. Nothing was charged." };
					});
					if (made.refusal === undefined && request.signal.aborted) made = { refusal: BUYER_GONE };
					if (made.refusal !== undefined) await letGo(id, made.refusal, made.countsFor);
					return made;
				};
				// A buyer who hangs up is not worked for any longer, and the run no longer counts as going on.
				const made = await endInOrder(make(), request.signal);
				if (made.refusal !== undefined) throw request.signal.aborted ? new HttpError(NOBODY_THERE, 408) : new HttpError(made.refusal, 503);
				return { runId: id, ...made };
			});
	}
}
