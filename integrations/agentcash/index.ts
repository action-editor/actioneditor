/**
 * AgentCash's public surface. Its pay-per-call API is mounted by
 * app/api/agent/[[...route]]/route.ts from ./routes/; its checkout for plans
 * is a payment method (lib/payments/methods.ts reaches it through here) whose
 * browser button is ./client.tsx. The prices are here for a page that wants to
 * quote them without loading the payment router.
 */
export { AGENTCASH, agentCashPaymentMethod } from "./method";
export {
	SHOTSTACK_FRAME_MAX_PRICE_USD,
	SHOTSTACK_V1_USD_PER_MINUTE,
} from "./pricing";
