"use client";

import { useEffect, useRef, useState } from "react";
import type { CheckoutButtonProps } from "@/lib/payments/checkout";
import { publicSetting } from "@/lib/settings/public";
import { accessProductUuid } from "@/lib/access/types";
import { paypalButtonKind, type PayPalCheckoutKind, paypalPlanIdForProduct } from "./plans";

/**
 * PayPal's checkout button (the checkout sheet, components/checkout-host.tsx,
 * draws it when PayPal is on and sells the product): PayPal's Smart Buttons,
 * a subscription for the monthly plans, a one-time order for a one-time
 * purchase. The subscription or order is created by our routes (so the signed-in
 * user is on it) and confirmed or captured by them after approval, which
 * reports it to core payments and resyncs the plan.
 *
 * The SDK is loaded once per intent under its own namespace
 * (`window.paypal_sub`, `window.paypal_order`), so both can sit on one page.
 */

interface PayPalButtonsActions {
	render(target: HTMLElement): Promise<void>;
	close?(): Promise<void>;
	isEligible?(): boolean;
}

interface PayPalNamespace {
	Buttons(options: Record<string, unknown>): PayPalButtonsActions;
}

const NAMESPACES: Record<PayPalCheckoutKind, string> = {
	subscription: "paypal_sub",
	order: "paypal_order",
};

const sdkLoads = new Map<PayPalCheckoutKind, Promise<PayPalNamespace>>();

function sdkSrc(kind: PayPalCheckoutKind, clientId: string): string {
	const params = new URLSearchParams({ "client-id": clientId, components: "buttons", currency: "USD" });
	if (kind === "subscription") {
		params.set("vault", "true");
		params.set("intent", "subscription");
	} else {
		params.set("intent", "capture");
	}
	return `https://www.paypal.com/sdk/js?${params.toString()}`;
}

function loadSdk(kind: PayPalCheckoutKind, clientId: string): Promise<PayPalNamespace> {
	const namespace = NAMESPACES[kind];
	const existing = (window as unknown as Record<string, PayPalNamespace | undefined>)[namespace];
	if (existing) return Promise.resolve(existing);
	const pending = sdkLoads.get(kind);
	if (pending) return pending;
	const load = new Promise<PayPalNamespace>((resolve, reject) => {
		const done = () => {
			const ns = (window as unknown as Record<string, PayPalNamespace | undefined>)[namespace];
			if (ns) resolve(ns);
			else reject(new Error("PayPal SDK loaded without its namespace"));
		};
		const found = document.querySelector<HTMLScriptElement>(`script[data-namespace="${namespace}"]`);
		if (found) {
			found.addEventListener("load", done, { once: true });
			found.addEventListener("error", () => reject(new Error("PayPal SDK failed to load")), { once: true });
			return;
		}
		const script = document.createElement("script");
		script.src = sdkSrc(kind, clientId);
		script.async = true;
		script.dataset.namespace = namespace;
		script.addEventListener("load", done, { once: true });
		script.addEventListener("error", () => reject(new Error("PayPal SDK failed to load")), { once: true });
		document.head.appendChild(script);
	});
	load.catch(() => sdkLoads.delete(kind));
	sdkLoads.set(kind, load);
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
	if (!res.ok) throw new Error(json.error || `PayPal request failed (${res.status})`);
	return json;
}

export function PayPalCheckout({ productId, mode, onApproved, onError, onSignedOut }: CheckoutButtonProps) {
	const container = useRef<HTMLDivElement>(null);
	const approved = useRef(onApproved);
	const failed = useRef(onError);
	const signedOutRef = useRef(onSignedOut);
	approved.current = onApproved;
	failed.current = onError;
	signedOutRef.current = onSignedOut;
	const [state, setState] = useState<"loading" | "ready" | "working" | "failed">("loading");

	const clientId = publicSetting("PUBLIC_PAYPAL_CLIENT_ID", process.env.PUBLIC_PAYPAL_CLIENT_ID);
	const kind = paypalButtonKind(productId, mode);
	const planId = kind === "subscription" ? paypalPlanIdForProduct(productId) : null;
	const configProblem = !clientId
		? "PayPal is not set up here (PUBLIC_PAYPAL_CLIENT_ID is unset)."
		: !kind
			? "This plan is not sold through PayPal."
			: kind === "subscription" && !planId && !accessProductUuid(productId)
				? "This plan has no PayPal plan id yet (PUBLIC_PAYPAL_PLAN_*)."
				: null;

	useEffect(() => {
		if (configProblem || !kind) return;
		let cancelled = false;
		let buttons: PayPalButtonsActions | null = null;
		setState("loading");
		loadSdk(kind, clientId)
			.then((ns) => {
				if (cancelled || !container.current) return;
				container.current.innerHTML = "";
				// PayPal may hand its own error to onError in place of the one thrown, so note a 401 here.
				let wasSignedOut = false;
				const signedOut = (err: unknown): never => {
					if (err instanceof SignedOutError) {
						wasSignedOut = true;
						signedOutRef.current();
					}
					throw err;
				};
				const common = {
					style: { layout: "vertical", shape: "rect", label: kind === "subscription" ? "subscribe" : "pay" },
					onError: (err: unknown) => {
						if (wasSignedOut || err instanceof SignedOutError) return;
						setState("failed");
						failed.current(err instanceof Error ? err.message : "PayPal could not complete the payment.");
					},
					onCancel: () => setState("ready"),
				};
				buttons = ns.Buttons(
					kind === "subscription"
						? {
								...common,
								createSubscription: async () => {
									const r = await postJson<{ id: string }>("/api/paypal/subscriptions/create", { productId }).catch(signedOut);
									return r.id;
								},
								onApprove: async (data: { subscriptionID?: string }) => {
									setState("working");
									try {
										const r = await postJson<{ features?: string[] }>("/api/paypal/subscriptions/confirm", {
											subscriptionId: data.subscriptionID,
										});
										approved.current({ features: r.features });
									} catch (err) {
										setState("failed");
										failed.current(err instanceof Error ? err.message : "Could not confirm the subscription.");
									}
								},
							}
						: {
								...common,
								createOrder: async () => {
									const r = await postJson<{ id: string }>("/api/paypal/orders/create", { productId }).catch(signedOut);
									return r.id;
								},
								onApprove: async (data: { orderID?: string }) => {
									setState("working");
									try {
										const r = await postJson<{ features?: string[] }>("/api/paypal/orders/capture", {
											orderId: data.orderID,
										});
										approved.current({ features: r.features });
									} catch (err) {
										setState("failed");
										failed.current(err instanceof Error ? err.message : "Could not capture the payment.");
									}
								},
							},
				);
				if (buttons.isEligible && !buttons.isEligible()) {
					setState("failed");
					failed.current("PayPal is not available in this browser.");
					return;
				}
				return buttons.render(container.current).then(() => {
					if (!cancelled) setState("ready");
				});
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setState("failed");
				failed.current(err instanceof Error ? err.message : "PayPal could not be loaded.");
			});
		return () => {
			cancelled = true;
			buttons?.close?.().catch(() => {});
		};
	}, [productId, kind, clientId, configProblem]);

	if (configProblem) {
		return <p className="py-6 text-center text-2 text-red-11">{configProblem}</p>;
	}

	return (
		<div className="pt-2" data-paypal-checkout={productId}>
			{state === "loading" ? (
				<p className="py-6 text-center text-2 text-gray-11">Loading PayPal…</p>
			) : state === "working" ? (
				<p className="py-6 text-center text-2 text-gray-11">Confirming your payment…</p>
			) : null}
			<div ref={container} className={state === "working" ? "hidden" : ""} />
		</div>
	);
}
