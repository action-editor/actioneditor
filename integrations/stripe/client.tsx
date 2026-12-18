"use client";

import { useEffect, useRef, useState } from "react";
import type { CheckoutButtonProps } from "@/lib/payments/checkout";
import { publicSetting } from "@/lib/settings/public";

/**
 * Stripe's checkout (the checkout sheet, components/checkout-host.tsx, draws
 * it when Stripe is on): Stripe Checkout embedded in the sheet, so the card
 * form is Stripe's and the buyer never leaves the page. The session is made by
 * our route (so the signed-in account and the catalog's price are on it) and
 * confirmed by our route once Checkout says the buyer finished, which reports
 * it to core payments and resyncs the plan.
 *
 * Stripe.js is loaded from js.stripe.com on first use, as Stripe requires; no
 * package is bundled.
 */

interface StripeEmbeddedCheckout {
	mount(target: HTMLElement): void;
	destroy(): void;
}

interface StripeInstance {
	initEmbeddedCheckout(options: {
		fetchClientSecret: () => Promise<string>;
		onComplete?: () => void;
	}): Promise<StripeEmbeddedCheckout>;
}

type StripeFactory = (publishableKey: string) => StripeInstance;

const STRIPE_JS = "https://js.stripe.com/v3/";

let sdkLoad: Promise<StripeFactory> | null = null;

function loadStripeJs(): Promise<StripeFactory> {
	const existing = (window as unknown as { Stripe?: StripeFactory }).Stripe;
	if (existing) return Promise.resolve(existing);
	if (sdkLoad) return sdkLoad;
	const load = new Promise<StripeFactory>((resolve, reject) => {
		const done = () => {
			const factory = (window as unknown as { Stripe?: StripeFactory }).Stripe;
			if (factory) resolve(factory);
			else reject(new Error("Stripe.js loaded without Stripe"));
		};
		const fail = () => reject(new Error("Stripe.js failed to load"));
		const found = document.querySelector<HTMLScriptElement>(`script[src="${STRIPE_JS}"]`);
		const script = found ?? document.createElement("script");
		script.addEventListener("load", done, { once: true });
		script.addEventListener("error", fail, { once: true });
		if (!found) {
			script.src = STRIPE_JS;
			script.async = true;
			document.head.appendChild(script);
		}
	});
	load.catch(() => {
		sdkLoad = null;
	});
	sdkLoad = load;
	return load;
}

/** Thrown when our routes answer 401: nobody is signed in, so there is no account to bill. */
class SignedOutError extends Error {}

async function postJson<T>(path: string, body: unknown): Promise<T> {
	const res = await fetch(path, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const json = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (res.status === 401) throw new SignedOutError("Log in first, then choose a plan.");
	if (!res.ok) throw new Error(json.error || `Card checkout request failed (${res.status})`);
	return json;
}

/**
 * Stripe allows one embedded Checkout on a page at a time. Each mount waits
 * here for the one before it to be taken down, which also covers React
 * running an effect twice in development.
 */
let lastTeardown: Promise<void> = Promise.resolve();

export function StripeCheckout({ productId, onApproved, onError, onSignedOut }: CheckoutButtonProps) {
	const container = useRef<HTMLDivElement>(null);
	const approved = useRef(onApproved);
	const failed = useRef(onError);
	const signedOut = useRef(onSignedOut);
	approved.current = onApproved;
	failed.current = onError;
	signedOut.current = onSignedOut;
	const [state, setState] = useState<"loading" | "ready" | "working" | "failed">("loading");

	const publishableKey = publicSetting("PUBLIC_STRIPE_PUBLISHABLE_KEY", process.env.PUBLIC_STRIPE_PUBLISHABLE_KEY);

	useEffect(() => {
		if (!publishableKey) return;
		let cancelled = false;
		let sessionId = "";
		setState("loading");

		const report = (err: unknown, fallback: string) => {
			if (cancelled) return;
			if (err instanceof SignedOutError) {
				signedOut.current();
				return;
			}
			setState("failed");
			failed.current(err instanceof Error ? err.message : fallback);
		};

		const mounted = lastTeardown.then(async (): Promise<StripeEmbeddedCheckout | null> => {
			if (cancelled) return null;
			const factory = await loadStripeJs();
			if (cancelled) return null;
			const checkout = await factory(publishableKey).initEmbeddedCheckout({
				fetchClientSecret: async () => {
					const made = await postJson<{ clientSecret: string; sessionId: string }>("/api/stripe/checkout/create", {
						productId,
					});
					sessionId = made.sessionId;
					return made.clientSecret;
				},
				onComplete: () => {
					if (cancelled) return;
					setState("working");
					postJson<{ features?: string[] }>("/api/stripe/checkout/confirm", { sessionId })
						.then((r) => {
							if (!cancelled) approved.current({ features: r.features });
						})
						// Paid, but our confirm failed: with no features the sheet re-reads the
						// plan, and the webhook records the payment if the confirm did not.
						.catch(() => {
							if (!cancelled) approved.current({});
						});
				},
			});
			if (cancelled || !container.current) {
				checkout.destroy();
				return null;
			}
			checkout.mount(container.current);
			setState("ready");
			return checkout;
		});
		mounted.catch((err: unknown) => report(err, "The card checkout could not be loaded."));

		return () => {
			cancelled = true;
			lastTeardown = mounted.then(
				(checkout) => checkout?.destroy(),
				() => {},
			);
		};
	}, [productId, publishableKey]);

	if (!publishableKey) {
		return (
			<p className="py-6 text-center text-2 text-red-11">
				Stripe is not set up here (PUBLIC_STRIPE_PUBLISHABLE_KEY is unset).
			</p>
		);
	}

	return (
		<div className="pt-2" data-stripe-checkout={productId}>
			{state === "loading" ? (
				<p className="py-6 text-center text-2 text-gray-11">Loading the card form…</p>
			) : state === "working" ? (
				<p className="py-6 text-center text-2 text-gray-11">Confirming your payment…</p>
			) : null}
			<div ref={container} className={state === "working" ? "hidden" : ""} />
		</div>
	);
}
