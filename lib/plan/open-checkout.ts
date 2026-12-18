/**
 * Opening a plan's checkout inside our own pages: callers send the product
 * id, and the checkout host (components/checkout-host.tsx) sells it through
 * whichever payment methods are on (lib/payments). Pure, so the editor bundle and tests read it.
 */

/** Ask the checkout host to open a plan's checkout. */
export const OPEN_CHECKOUT_EVENT = "ec:open-checkout";

/** The `ec:open-checkout` event's detail: the product to sell. */
export interface OpenCheckoutDetail {
	productId: string;
}

/** Open `productId`'s checkout without leaving the page. No-op on the server. */
export function openCheckoutForProduct(productId: string): void {
	if (!productId || typeof window === "undefined") return;
	window.dispatchEvent(
		new CustomEvent<OpenCheckoutDetail>(OPEN_CHECKOUT_EVENT, { detail: { productId } }),
	);
}
