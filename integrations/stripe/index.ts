/**
 * Stripe's public surface: its payment method (lib/payments/methods.ts reaches
 * it through here). Its routes are mounted from app/api/stripe/ and its
 * browser button is ./client.tsx.
 */
export { checkStripeSetup } from "./api";
export { stripePaymentMethod } from "./method";
