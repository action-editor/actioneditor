"use client";

import { useCallback, useEffect, useState } from "react";
import {
	BILLING_CANCEL_PATH,
	BILLING_PATH,
	type BillingOrderView as OrderView,
	type BillingSubscriptionView as SubscriptionView,
} from "@/lib/payments/checkout";

/**
 * The account's billing, whatever method took the money (lib/payments): each
 * subscription or prepaid month with its plan, state and access date, each
 * one-time purchase, a cancel that keeps access to the end of the paid period
 * (for a method that renews), and a link to the method's own page.
 */

type Billing = { subscriptions: SubscriptionView[]; orders: OrderView[] };

function formatDate(iso: string | null): string {
	if (!iso) return "";
	const d = new Date(iso);
	if (!Number.isFinite(d.getTime())) return "";
	return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** Pure: one line on what a subscription row means for the buyer. */
export function subscriptionLine(sub: SubscriptionView): string {
	const until = formatDate(sub.currentPeriodEnd);
	const via = sub.providerLabel;
	if (!sub.autoRenews) {
		return sub.accessStatus === "active" && until ? `Paid with ${via} until ${until}. Does not renew.` : "Ended.";
	}
	switch (sub.status.toLowerCase()) {
		case "active":
			return until ? `Active (${via}). Renews ${until}.` : `Active (${via}).`;
		case "cancelled":
			return sub.accessStatus === "active" && until ? `Cancelled. Access until ${until}.` : "Cancelled.";
		case "past_due":
			return until && sub.accessStatus === "past_due"
				? `Payment failed. Access until ${until}; update your payment method on ${via}.`
				: `Payment failed. Renew on ${via} to continue.`;
		case "expired":
			return "Expired.";
		case "pending":
			return `Waiting for ${via} to activate it.`;
		default:
			return sub.status;
	}
}

/** Pure: one line on a one-time purchase. */
export function orderLine(order: OrderView): string {
	const amount =
		order.amount !== null && order.currency ? `${order.currency} ${order.amount.toFixed(2)}` : null;
	if (order.reversedAt) return `Refunded ${formatDate(order.reversedAt)}.`;
	if (order.accessStatus === "completed") {
		return `Paid${amount ? ` ${amount}` : ""} with ${order.providerLabel}${order.paidAt ? ` on ${formatDate(order.paidAt)}` : ""}.`;
	}
	return "Payment pending.";
}

/** The dark panel's classes, and what each becomes on a light page (tone="light"). */
const LIGHT: Readonly<Record<string, string>> = {
	"rounded-2xl border border-gray-6 bg-gray-3 p-5": "rounded-2xl border border-gray-8 bg-gray-1 p-6 shadow-sm",
	"text-4 font-bold text-white": "text-4 font-bold text-gray-12",
	"text-2 font-semibold text-indigo-11 hover:text-indigo-9": "text-2 font-semibold text-indigo-11 hover:text-indigo-11",
	"flex flex-col gap-2 rounded-xl border border-gray-6 bg-gray-2/40 p-4 sm:flex-row sm:items-center sm:justify-between":
		"flex flex-col gap-2 rounded-xl border border-gray-6 bg-gray-1 p-4 sm:flex-row sm:items-center sm:justify-between",
	"font-semibold text-white": "font-semibold text-gray-12",
	"rounded-lg border border-gray-8 px-3 py-1.5 font-semibold text-white hover:bg-gray-11":
		"rounded-lg border border-gray-6 px-3 py-1.5 font-semibold text-gray-12 hover:bg-gray-3",
	"self-start rounded-lg border border-gray-8 px-3 py-1.5 text-2 font-semibold text-white hover:bg-gray-11 sm:self-auto":
		"self-start rounded-lg border border-gray-6 px-3 py-1.5 text-2 font-semibold text-gray-12 hover:bg-gray-3 sm:self-auto",
	"rounded-xl border border-gray-8 bg-gray-12/40 p-4": "rounded-xl border border-gray-6 bg-gray-1 p-4",
};

export function BillingPanel({ className, tone = "dark" }: { className?: string; tone?: "dark" | "light" }) {
	/** A class list as written for the dark panel, or its light counterpart. */
	const c = (dark: keyof typeof LIGHT): string => (tone === "light" ? (LIGHT[dark] ?? dark) : dark);
	const [billing, setBilling] = useState<Billing | null>(null);
	const [state, setState] = useState<"loading" | "ready" | "signed-out" | "error">("loading");
	const [confirming, setConfirming] = useState<string | null>(null);
	const [cancelling, setCancelling] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await fetch(BILLING_PATH, { credentials: "include", cache: "no-store" });
			if (res.status === 401) {
				setState("signed-out");
				return;
			}
			if (!res.ok) throw new Error();
			setBilling((await res.json()) as Billing);
			setState("ready");
		} catch {
			setState("error");
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const cancel = async (id: string) => {
		setCancelling(id);
		setNotice(null);
		try {
			const res = await fetch(BILLING_CANCEL_PATH, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ subscriptionId: id }),
			});
			const body = (await res.json().catch(() => ({}))) as { accessUntil?: string | null; error?: string };
			if (!res.ok) throw new Error(body.error || "Could not cancel the subscription.");
			const until = formatDate(body.accessUntil ?? null);
			setNotice(until ? `Cancelled. You keep access until ${until}.` : "Cancelled.");
			setConfirming(null);
			await load();
		} catch (err) {
			setNotice(err instanceof Error ? err.message : "Could not cancel. Try again shortly.");
		} finally {
			setCancelling(null);
		}
	};

	const subscriptions = billing?.subscriptions ?? [];
	const orders = billing?.orders ?? [];
	// One link per method page the account's subscriptions live on (PayPal's autopay page, …).
	const manageLinks = [
		...new Map(
			subscriptions.filter((s) => s.manageUrl).map((s) => [s.manageUrl as string, s.providerLabel] as const),
		),
	];

	return (
		<section className={className ?? c("rounded-2xl border border-gray-6 bg-gray-3 p-5")} data-billing>
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 className={c("text-4 font-bold text-white")}>Billing</h2>
				{manageLinks.map(([url, label]) => (
					<a
						key={url}
						href={url}
						target="_blank"
						rel="noopener noreferrer"
						className={c("text-2 font-semibold text-indigo-11 hover:text-indigo-9")}
					>
						Manage on {label} →
					</a>
				))}
			</div>
			{state === "loading" ? (
				<p className={c("mt-3 text-2 text-gray-11")}>Loading your billing…</p>
			) : state === "signed-out" ? (
				<p className={c("mt-3 text-2 text-gray-11")}>
					<a href="/login?next=/upgrade" className={c("font-semibold text-indigo-11")}>
						Log in
					</a>{" "}
					to see your subscriptions.
				</p>
			) : state === "error" ? (
				<p className={c("mt-3 text-2 text-gray-11")}>Could not read your billing. Try again shortly.</p>
			) : subscriptions.length === 0 && orders.length === 0 ? (
				<p className={c("mt-3 text-2 text-gray-11")}>No subscriptions or purchases on this account yet.</p>
			) : (
				<>
					{subscriptions.length > 0 ? (
						<ul className="mt-3 flex flex-col gap-3">
							{subscriptions.map((sub) => {
								const cancellable = sub.canCancel;
								return (
									<li
										key={sub.id}
										data-subscription-id={sub.id}
										className={c("flex flex-col gap-2 rounded-xl border border-gray-6 bg-gray-2/40 p-4 sm:flex-row sm:items-center sm:justify-between")}
									>
										<div>
											<p className={c("font-semibold text-white")}>{sub.name}</p>
											<p className={c("text-2 text-gray-11")}>{subscriptionLine(sub)}</p>
										</div>
										{cancellable ? (
											confirming === sub.id ? (
												<div className="flex flex-wrap items-center gap-2 text-2">
													<span className={c("text-gray-11")}>Stop renewing? You keep access until the period ends.</span>
													<button
														type="button"
														disabled={cancelling === sub.id}
														onClick={() => void cancel(sub.id)}
														className="rounded-lg bg-red-9 px-3 py-1.5 font-semibold text-white hover:bg-red-10 disabled:opacity-50"
													>
														{cancelling === sub.id ? "Cancelling…" : "Yes, cancel"}
													</button>
													<button
														type="button"
														disabled={cancelling === sub.id}
														onClick={() => setConfirming(null)}
														className={c("rounded-lg border border-gray-8 px-3 py-1.5 font-semibold text-white hover:bg-gray-11")}
													>
														Keep it
													</button>
												</div>
											) : (
												<button
													type="button"
													onClick={() => setConfirming(sub.id)}
													className={c("self-start rounded-lg border border-gray-8 px-3 py-1.5 text-2 font-semibold text-white hover:bg-gray-11 sm:self-auto")}
												>
													Cancel
												</button>
											)
										) : null}
									</li>
								);
							})}
						</ul>
					) : null}
					{orders.length > 0 ? (
						<ul className="mt-3 flex flex-col gap-3">
							{orders.map((order) => (
								<li
									key={order.id}
									data-order-id={order.id}
									className={c("rounded-xl border border-gray-6 bg-gray-2/40 p-4")}
								>
									<p className={c("font-semibold text-white")}>{order.name}</p>
									<p className={c("text-2 text-gray-11")}>{orderLine(order)}</p>
								</li>
							))}
						</ul>
					) : null}
				</>
			)}
			{notice ? <p className={c("mt-3 text-2 text-gray-11")}>{notice}</p> : null}
		</section>
	);
}
