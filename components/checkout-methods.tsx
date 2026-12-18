"use client";

import type { ComponentType } from "react";
import { AgentCashCheckout } from "@/integrations/agentcash/client";
import { HighLevelPaymentsCheckout } from "@/integrations/highlevel-payments/client";
import { PayPalCheckout } from "@/integrations/paypal/client";
import { StripeCheckout } from "@/integrations/stripe/client";
import type { CheckoutButtonProps } from "@/lib/payments/checkout";

/**
 * Each payment method's checkout button, by method id (lib/payments/methods.ts
 * on the server says which are on). A method with no button here is not
 * offered in the checkout sheet. Adding a method (Stripe, …) is a line here.
 */
export const CHECKOUT_BUTTONS: Readonly<Record<string, ComponentType<CheckoutButtonProps>>> = {
	paypal: PayPalCheckout,
	stripe: StripeCheckout,
	agentcash: AgentCashCheckout,
	"highlevel-payments": HighLevelPaymentsCheckout,
};
