/**
 * Side-effect barrel: importing this module registers every AgentCash route
 * on the shared router instance.
 */
import "./shotstack-routes";
import "./checkout-routes";

import { router } from "./router";
import { registerRunRoutes } from "./run-routes";

registerRunRoutes(router);

/** Lightweight health check (no payment / SIWX). */
router
	.route({ path: "health", method: "GET" })
	.unprotected()
	.description("Agent API health check.")
	.handler(async () => ({
		ok: true,
		service: "extensible-content-agent",
	}));
