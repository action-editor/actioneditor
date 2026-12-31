"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { useCallback, useEffect, useState } from "react";
import { CHECKOUT_BUTTONS } from "@/components/checkout-methods";
import { useTranslations } from "use-intl";
import { buyNowPath, planBoughtFor } from "@/lib/access/types";
import { guestSignInHref } from "@/lib/editor/session";
import { type MethodOffer, type MethodsAnswer, PAYMENT_METHODS_PATH } from "@/lib/payments/checkout";
import { setPublicSettings } from "@/lib/settings/public";
import { publicSite } from "@/lib/site/public-site";
import { OPEN_CHECKOUT_EVENT, type OpenCheckoutDetail } from "@/lib/plan/open-checkout";
import { ENTITLEMENTS_CHANGED_EVENT } from "@/lib/plan/upgrade-offers";
import { UPGRADE_PLAN_PARAM, UPGRADE_PLAN_PATH } from "@/lib/plan/upgrade-link";

type Phase = "loading" | "paying" | "signed-out" | "activating" | "done" | "sign-in" | "pending";

/**
 * Log in (or sign up), then come back with this checkout open again: an access
 * product's own page (/buy/<id>), or /upgrade for a plan
 * (components/upgrade-plan-from-link.tsx).
 */
function signInHref(productId: string): string {
	return guestSignInHref({ next: buyNowPath(productId, planBoughtFor(window.location.search)) ?? `${UPGRADE_PLAN_PATH}?${UPGRADE_PLAN_PARAM}=${productId}` });
}

/**
 * Every "Choose" button opens checkout here (`openCheckoutForProduct` in
 * lib/plan/open-checkout.ts), so buying never leaves the page: a sheet of ours
 * holding the button of each payment method that sells the product here
 * (`/api/payments/methods`; the buttons are components/checkout-methods.tsx).
 * Afterwards the plan is re-read at once, so what was bought unlocks without
 * waiting on the payment webhook.
 */
export function CheckoutHost() {
	const [productId, setProductId] = useState<string | null>(null);
	const [methods, setMethods] = useState<MethodOffer[]>([]);
	const [methodId, setMethodId] = useState<string | null>(null);
	const [payError, setPayError] = useState<string | null>(null);
	const [emails, setEmails] = useState(false);
	const t = useTranslations("access.buy");
	const [phase, setPhase] = useState<Phase>("loading");

	const activate = useCallback(async () => {
		setPhase("activating");
		try {
			const res = await fetch("/api/entitlements/refresh", { method: "POST" });
			if (res.status === 401) {
				setPhase("sign-in");
				return;
			}
			const body = (await res.json()) as { features?: string[] };
			if (!res.ok || !Array.isArray(body.features)) throw new Error();
			window.dispatchEvent(new CustomEvent(ENTITLEMENTS_CHANGED_EVENT, { detail: { features: body.features } }));
			setPhase("done");
		} catch {
			// Paid, but the plan could not be read yet: the payment webhook catches up.
			setPhase("pending");
		}
	}, []);

	useEffect(() => {
		const onOpen = (event: Event) => {
			const wanted = (event as CustomEvent<OpenCheckoutDetail>).detail?.productId ?? "";
			if (!wanted) {
				window.location.assign("/upgrade");
				return;
			}
			setPayError(null);
			setMethods([]);
			setMethodId(null);
			setPhase("loading");
			setProductId(wanted);
			fetch(`${PAYMENT_METHODS_PATH}?productId=${encodeURIComponent(wanted)}`, { credentials: "include", cache: "no-store" })
				.then((res) => (res.ok ? (res.json() as Promise<MethodsAnswer>) : Promise.reject(new Error(String(res.status)))))
				.then((answer) => {
					// Before any button is drawn: a button reads its public key as it mounts.
					setPublicSettings(answer.settings);
					const offered = answer.methods.filter((m) => CHECKOUT_BUTTONS[m.id]);
					if (offered.length === 0) {
						// Not sold here (or no payment method set up for it): the plans page explains.
						window.location.assign("/upgrade");
						return;
					}
					setEmails(answer.emails === true);
					setMethods(offered);
					setMethodId(offered[0].id);
					// Checked before any button is drawn: pressed while signed out, a
					// payment window opens and closes again at once, which reads as a broken login.
					setPhase(answer.signedIn ? "paying" : "signed-out");
				})
				.catch(() => {
					setPayError("Checkout could not load. Try again in a moment.");
					setPhase("paying");
				});
		};
		window.addEventListener(OPEN_CHECKOUT_EVENT, onOpen);
		return () => window.removeEventListener(OPEN_CHECKOUT_EVENT, onOpen);
	}, []);

	const close = () => {
		setProductId(null);
		setPayError(null);
	};

	const onApproved = useCallback(
		(result: { features?: string[] }) => {
			if (Array.isArray(result.features)) {
				window.dispatchEvent(new CustomEvent(ENTITLEMENTS_CHANGED_EVENT, { detail: { features: result.features } }));
				setPhase("done");
				return;
			}
			void activate();
		},
		[activate],
	);

	const open = productId !== null;
	const method = methods.find((m) => m.id === methodId) ?? null;
	const Button = method ? CHECKOUT_BUTTONS[method.id] : null;

	// A Radix dialog, so it stacks over the upgrade prompt (also one) instead
	// of being blocked by it.
	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next && phase !== "activating") close();
			}}
		>
			<DialogContent
				className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-lg overflow-y-auto rounded-2xl border-0 bg-gray-1 p-4 text-gray-12 shadow-2xl"
				aria-describedby={undefined}
			>
				<DialogTitle className="sr-only">Checkout</DialogTitle>
				{phase === "loading" ? (
					<p className="py-10 text-center text-2 text-gray-11">Loading checkout…</p>
				) : phase === "signed-out" && productId ? (
					<div className="px-2 py-6 text-center" data-checkout-signed-out={productId}>
						<p className="text-4 font-bold">Log in to continue</p>
						<p className="mt-2 text-2 text-gray-11">
							A plan is added to your account, so log in or sign up free first. You come straight back to this
							checkout.
						</p>
						<a
							href={signInHref(productId)}
							className="mt-6 inline-block rounded-xl bg-indigo-9 px-5 py-2.5 text-2 font-bold text-white hover:bg-indigo-10"
						>
							Log in or sign up
						</a>
					</div>
				) : phase === "paying" && productId ? (
					<div className="pt-6">
						{methods.length > 1 ? (
							<div className="mb-4 flex justify-center gap-2" role="tablist" aria-label="Pay with">
								{methods.map((m) => (
									<button
										key={m.id}
										type="button"
										role="tab"
										aria-selected={m.id === methodId}
										onClick={() => {
											setPayError(null);
											setMethodId(m.id);
										}}
										className={`rounded-full px-4 py-1.5 text-2 font-semibold ${
											m.id === methodId ? "bg-gray-12 text-gray-1" : "bg-gray-2 text-gray-11 hover:bg-gray-4"
										}`}
									>
										{m.label}
									</button>
								))}
							</div>
						) : null}
						{Button && method ? (
							<Button
								key={method.id}
								productId={productId}
								mode={method.mode}
								onApproved={onApproved}
								onError={setPayError}
								onSignedOut={() => setPhase("signed-out")}
							/>
						) : null}
						{payError ? <p className="mt-3 text-center text-2 text-red-11">{payError}</p> : null}
						{emails ? <p className="mt-3 text-center text-1 text-gray-11">{t("emails", { site: publicSite().name })}</p> : null}
					</div>
				) : (
					<div className="px-2 py-10 text-center">
						{phase === "activating" ? (
							<p className="text-2 text-gray-11">Setting up your plan…</p>
						) : phase === "done" ? (
							<>
								<p className="text-4 font-bold">You&apos;re all set.</p>
								<p className="mt-2 text-2 text-gray-11">What you bought is ready. Pick up where you left off.</p>
								<button
									type="button"
									onClick={close}
									className="mt-6 rounded-xl bg-indigo-9 px-5 py-2.5 text-2 font-bold text-white hover:bg-indigo-10"
								>
									Continue
								</button>
							</>
						) : phase === "sign-in" ? (
							<>
								<p className="text-4 font-bold">Payment complete.</p>
								<p className="mt-2 text-2 text-gray-11">
									Sign in with the same email to start using your plan.
								</p>
								<a
									href="/login?next=/app"
									className="mt-6 inline-block rounded-xl bg-indigo-9 px-5 py-2.5 text-2 font-bold text-white hover:bg-indigo-10"
								>
									Log in
								</a>
							</>
						) : (
							<>
								<p className="text-4 font-bold">Payment complete.</p>
								<p className="mt-2 text-2 text-gray-11">
									Your plan can take a minute to show up. It unlocks on its own.
								</p>
								<button
									type="button"
									onClick={close}
									className="mt-6 rounded-xl bg-indigo-9 px-5 py-2.5 text-2 font-bold text-white hover:bg-indigo-10"
								>
									Continue
								</button>
							</>
						)}
					</div>
				)}
			</DialogContent>
		</Dialog>
	);
}
