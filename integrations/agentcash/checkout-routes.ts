import { randomUUID } from "node:crypto";
import { HttpError } from "@agentcash/router";
import { z } from "zod";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { logPaymentEvent, reportOrder, reportPrepaidPeriod } from "@/lib/payments";
import { catalogEntry } from "@/lib/payments/catalog";
import {
	ensureUserForGuestCheckout,
	guestCheckoutCaller,
	guestCheckoutEmail,
	guestCheckoutRateLimited,
	guestCheckoutUserIdForEmail,
} from "@/lib/payments/guest-checkout";
import { getServiceSupabase } from "@/lib/supabase/service";
import { AGENTCASH } from "./method";
import { router } from "./router";

/**
 * `POST /api/agent/checkout`: buy one of our plans in USDC.
 *
 * Body `{ productId, email? }`. The price is the catalog's (lib/payments/catalog.ts),
 * quoted in the 402 challenge; nothing the caller sends changes it. The plan goes on:
 *   - the signed-in account, when the request carries our session cookie (the checkout
 *     sheet in the browser), else
 *   - the account with `email`, made now if there is none (an agent buying for someone,
 *     like the guest checkout on the sales page). Paying for an address only ever adds
 *     the purchase to it; using it still takes a sign-in that proves the address.
 *
 * A monthly plan is a prepaid month (`reportPrepaidPeriod`): paying again extends it.
 * A one-time product is an order (`reportOrder`). Nothing is recorded until the payment
 * has settled: the record is written in `afterSettle`, keyed by the settlement's
 * transaction, which the router awaits before it answers.
 */

const CheckoutBody = z.object({
	productId: z.string().min(1).max(100),
	email: z.string().max(254).optional(),
});
type CheckoutBodyT = z.infer<typeof CheckoutBody>;

/** Pure: the USDC price of a product, or null when it is not on sale. */
export function checkoutPrice(productId: string): string | null {
	return catalogEntry(productId)?.amount ?? null;
}

/** The account a checkout is for: the signed-in one, else the one with the body's email. */
async function buyerFor(body: CheckoutBodyT, opts: { create: boolean }): Promise<string | null> {
	const signedIn = await getCookieUserId().catch(() => null);
	if (signedIn) return signedIn;
	const email = guestCheckoutEmail(body.email);
	if (!email) return null;
	const supabase = getServiceSupabase();
	if (opts.create) return (await ensureUserForGuestCheckout(supabase, email)).userId;
	return guestCheckoutUserIdForEmail(supabase, email);
}

router
	.route({ path: "checkout", method: "POST" })
	.paid(
		(body: CheckoutBodyT) => {
			const price = checkoutPrice(body.productId);
			if (!price) throw new HttpError("Not a product on sale", 400);
			return price;
		},
		{ maxPrice: "500.00" },
	)
	.body(CheckoutBody)
	.validate(async (body) => {
		if (!checkoutPrice(body.productId)) throw new HttpError("Not a product on sale", 400);
		const signedIn = await getCookieUserId().catch(() => null);
		if (signedIn) return;
		if (!guestCheckoutEmail(body.email)) {
			throw new HttpError("Sign in, or send the email of the account to put the plan on", 401);
		}
	})
	.description(
		"Buy an Action Editor plan in USDC. Body { productId, email? }: the plan goes on the signed-in account, else on the account with that email (made if there is none). Monthly plans are a prepaid month; paying again extends it.",
	)
	.settlement({
		afterSettle: async ({ body, payment, request }) => {
			const parsed = CheckoutBody.parse(body);
			const entry = catalogEntry(parsed.productId);
			const userId = await buyerFor(parsed, { create: false });
			const tx = payment.transaction || payment.receipt || null;
			if (!entry || !userId) {
				// Paid, but the account vanished between the handler and now: keep the proof.
				console.error("[agentcash-checkout] settled with no account to credit", { productId: parsed.productId, tx });
				throw new Error("Settled checkout has no account to credit");
			}
			const supabase = getServiceSupabase();
			const eventId = tx ?? `${payment.payer}:${Date.now()}`;
			const logged = await logPaymentEvent(supabase, {
				provider: AGENTCASH,
				eventId,
				eventType: "checkout.settled",
				resourceType: entry.kind,
				resourceId: entry.productId,
				signatureValid: true,
				payload: { productId: entry.productId, userId, payment, caller: guestCheckoutCaller(request.headers) },
			});
			if (logged === "duplicate") return;
			const paidAt = new Date().toISOString();
			// The settlement's own amount is in the token's smallest units; the catalog price is what was quoted.
			const amount = Number(entry.amount);
			if (entry.kind === "one_time") {
				await reportOrder(supabase, {
					provider: AGENTCASH,
					id: randomUUID(),
					userId,
					productId: entry.productId,
					status: "paid",
					amount: entry.amount,
					currency: "USDC",
					paymentRef: tx,
					paidAt,
					raw: { payment },
				});
			} else {
				await reportPrepaidPeriod(supabase, {
					provider: AGENTCASH,
					userId,
					productId: entry.productId,
					amount,
					paidAt,
					newId: randomUUID(),
					raw: { payment },
				});
			}
		},
		onSettlementError: async ({ error, phase, payment, body }) => {
			console.error("[agentcash-checkout] settlement step failed", { phase, payment, body }, error);
		},
	})
	.handler(async ({ body, request }) => {
		const signedIn = await getCookieUserId().catch(() => null);
		if (!signedIn && guestCheckoutRateLimited(`agentcash:${guestCheckoutCaller(request.headers)}`)) {
			throw new HttpError("Too many checkouts from here; try again in a few minutes", 429);
		}
		// Make the account now (for an email), so the settlement has one to credit.
		const userId = await buyerFor(body, { create: true });
		if (!userId) throw new HttpError("No account to put the plan on", 401);
		const entry = catalogEntry(body.productId);
		return {
			ok: true,
			productId: body.productId,
			kind: entry?.kind === "one_time" ? "one_time" : "prepaid",
		};
	});
