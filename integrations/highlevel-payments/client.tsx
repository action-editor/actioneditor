"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckoutButtonProps } from "@/lib/payments/checkout";

/**
 * HighLevel payments' checkout (the checkout sheet, components/checkout-host.tsx,
 * draws it when the method is on). Our route makes an invoice in the
 * operator's HighLevel sub-account at the catalog's price; the buyer pays it
 * on HighLevel's page in a new tab (it cannot be framed), with whatever
 * payment provider the operator connected there. Meanwhile this asks our
 * status route every few seconds, which reads the invoice back from HighLevel,
 * and unlocks the purchase as soon as it is paid.
 */

const CREATE_PATH = "/api/highlevel-payments/checkout/create";
const STATUS_PATH = "/api/highlevel-payments/checkout/status";
const POLL_MS = 4_000;
/** Stop asking after this long; the buyer can press "Check again". */
const POLL_FOR_MS = 30 * 60_000;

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
	if (!res.ok) throw new Error(json.error || `Invoice checkout request failed (${res.status})`);
	return json;
}

type Status = { status: "pending" | "paid" | "refunded" | "voided" | "mismatch"; invoiceUrl: string | null; features?: string[] };
type Phase = "idle" | "starting" | "preparing" | "waiting" | "confirming" | "stopped" | "failed";

export function HighLevelPaymentsCheckout({ productId, onApproved, onError, onSignedOut }: CheckoutButtonProps) {
	const [phase, setPhase] = useState<Phase>("idle");
	const [orderId, setOrderId] = useState<string | null>(null);
	const [invoiceUrl, setInvoiceUrl] = useState<string | null>(null);
	const tab = useRef<Window | null>(null);
	const pollUntil = useRef(0);
	const approved = useRef(onApproved);
	const failed = useRef(onError);
	const signedOut = useRef(onSignedOut);
	approved.current = onApproved;
	failed.current = onError;
	signedOut.current = onSignedOut;

	const report = useCallback((err: unknown, fallback: string) => {
		if (err instanceof SignedOutError) {
			signedOut.current();
			return;
		}
		setPhase("failed");
		failed.current(err instanceof Error ? err.message : fallback);
	}, []);

	const showPage = useCallback((url: string) => {
		setInvoiceUrl(url);
		const t = tab.current;
		if (t && !t.closed) t.location.href = url;
		tab.current = null;
	}, []);

	// A new product starts over (reset while rendering, React's pattern for a changed prop).
	const [forProduct, setForProduct] = useState(productId);
	if (forProduct !== productId) {
		setForProduct(productId);
		setPhase("idle");
		setOrderId(null);
		setInvoiceUrl(null);
	}

	const check = useCallback(
		async (id: string): Promise<boolean> => {
			const s = await postJson<Status>(STATUS_PATH, { orderId: id });
			if (s.invoiceUrl) {
				if (!invoiceUrl) showPage(s.invoiceUrl);
				setPhase((p) => (p === "preparing" ? "waiting" : p));
			}
			if (s.status === "paid") {
				setPhase("confirming");
				approved.current({ features: s.features });
				return true;
			}
			if (s.status === "voided") throw new Error("This invoice was cancelled. Start again to get a new one.");
			if (s.status === "refunded") throw new Error("This invoice was refunded.");
			if (s.status === "mismatch") throw new Error("This invoice does not match the purchase. Contact the site's team.");
			return false;
		},
		[invoiceUrl, showPage],
	);

	// While the buyer pays in the other tab, ask every few seconds.
	useEffect(() => {
		if (!orderId || (phase !== "preparing" && phase !== "waiting")) return;
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const tick = async () => {
			if (cancelled) return;
			if (Date.now() > pollUntil.current) {
				setPhase("stopped");
				return;
			}
			try {
				if (await check(orderId)) return;
			} catch (err) {
				if (!cancelled) report(err, "The invoice could not be checked.");
				return;
			}
			if (!cancelled) timer = setTimeout(tick, POLL_MS);
		};
		timer = setTimeout(tick, POLL_MS);
		return () => {
			cancelled = true;
			if (timer) clearTimeout(timer);
		};
	}, [orderId, phase, check, report]);

	const start = async () => {
		// Open the tab now, while the click still allows it; it is pointed at the invoice once there is one.
		const opened = window.open("", "_blank");
		if (opened) opened.opener = null;
		tab.current = opened;
		setPhase("starting");
		try {
			const made = await postJson<{ orderId: string; invoiceUrl: string | null }>(CREATE_PATH, { productId });
			setOrderId(made.orderId);
			pollUntil.current = Date.now() + POLL_FOR_MS;
			if (made.invoiceUrl) {
				showPage(made.invoiceUrl);
				setPhase("waiting");
			} else {
				setPhase("preparing");
			}
		} catch (err) {
			tab.current?.close();
			tab.current = null;
			report(err, "The invoice could not be made.");
		}
	};

	const checkNow = async () => {
		if (!orderId) return;
		pollUntil.current = Date.now() + POLL_FOR_MS;
		try {
			if (!(await check(orderId))) setPhase(invoiceUrl ? "waiting" : "preparing");
		} catch (err) {
			report(err, "The invoice could not be checked.");
		}
	};

	return (
		<div className="flex flex-col gap-3 py-4 text-2" data-highlevel-checkout={productId}>
			{phase === "idle" || phase === "failed" ? (
				<>
					<p className="text-gray-11">You pay on a secure invoice page in a new tab. The ways to pay are the ones the seller offers there.</p>
					<button type="button" className="w-full rounded-xl bg-accent-9 px-5 py-3 font-bold text-white hover:bg-accent-10" onClick={() => void start()}>
						{phase === "failed" ? "Try again" : "Open the payment page"}
					</button>
				</>
			) : phase === "starting" || phase === "preparing" ? (
				<output className="block text-center text-gray-11">
					Preparing your invoice… this can take up to a minute.
				</output>
			) : phase === "confirming" ? (
				<output className="block text-center text-gray-11">
					Paid. Unlocking your purchase…
				</output>
			) : (
				<>
					<output className="block text-gray-11">
						{phase === "stopped"
							? "Still waiting for the payment. If you have paid, check again."
							: "Finish paying in the other tab. This updates on its own once the payment goes through."}
					</output>
					{invoiceUrl ? (
						<a className="text-accent-11 underline" href={invoiceUrl} target="_blank" rel="noopener noreferrer">
							Open the payment page again
						</a>
					) : null}
					<button type="button" className="w-full rounded-xl border border-gray-6 px-5 py-3 font-medium hover:bg-gray-3" onClick={() => void checkNow()}>
						I've paid, check now
					</button>
				</>
			)}
		</div>
	);
}
