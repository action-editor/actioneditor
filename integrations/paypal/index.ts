/**
 * PayPal's public surface: its payment method (lib/payments/methods.ts reaches
 * it through here). Its routes are mounted from app/api/paypal/ and its
 * browser button is ./client.tsx.
 */
export { paypalPaymentMethod } from "./method";
export { checkPayPalSetup } from "./setup";
