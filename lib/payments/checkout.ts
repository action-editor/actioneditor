/**
 * The browser side of checkout (components/checkout-host.tsx). Pure and
 * browser-safe.
 *
 * The sheet asks `/api/payments/methods?productId=…` which methods sell the
 * product here, then draws each method's own button
 * (`integrations/<id>/client.tsx`) with these props. A button takes the money
 * through its method's routes, which report it to core; it calls `onApproved`
 * with the account's features when its route returned them, else with none
 * (the sheet then re-reads the plan).
 */

import type { SaleMode } from "@/lib/payments/types";

export interface CheckoutButtonProps {
	productId: string;
	/** How this method sells the product: renewing, a prepaid month, or once. */
	mode: SaleMode;
	onApproved: (result: { features?: string[] }) => void;
	onError: (message: string) => void;
	/** A route answered 401: nobody is signed in, so there is no account to bill. */
	onSignedOut: () => void;
}

/** One method that sells the product, as `/api/payments/methods` answers. */
export interface MethodOffer {
	id: string;
	label: string;
	mode: SaleMode;
}

export interface MethodsAnswer {
	signedIn: boolean;
	methods: MethodOffer[];
	/**
	 * Public settings the buttons need that are not in the bundle: the ones
	 * entered on the setup page after the build (lib/settings/public.ts).
	 * Absent when every key is an environment variable.
	 */
	settings?: Record<string, string>;
	/** Its buyer goes on this site's newsletter (after-purchase.ts): said before they pay. */
	emails?: boolean;
}

export const PAYMENT_METHODS_PATH = "/api/payments/methods";
export const BILLING_PATH = "/api/payments/billing";
export const BILLING_CANCEL_PATH = "/api/payments/billing/cancel";

/** A subscription or prepaid month, as `/api/payments/billing` answers. */
export interface BillingSubscriptionView {
	id: string;
	provider: string;
	providerLabel: string;
	productId: string;
	name: string;
	/** Core's status: active, past_due, cancelled, expired, pending. */
	status: string;
	/** What it grants now: active, past_due, canceled, expired, pending. */
	accessStatus: string;
	/** False for a prepaid period: it simply ends. */
	autoRenews: boolean;
	/** The method can stop it renewing from here. */
	canCancel: boolean;
	manageUrl: string | null;
	currentPeriodEnd: string | null;
	startedAt: string | null;
	cancelledAt: string | null;
}

/** A one-time purchase, as `/api/payments/billing` answers. */
export interface BillingOrderView {
	id: string;
	provider: string;
	providerLabel: string;
	productId: string;
	name: string;
	status: string;
	accessStatus: string;
	amount: number | null;
	currency: string | null;
	paidAt: string | null;
	reversedAt: string | null;
}
