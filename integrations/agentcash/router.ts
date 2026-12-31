import {
	createRouter,
	routerConfigFromEnv,
	type ServiceRouter,
} from "@agentcash/router";

import {
	agentCashConfigured,
	discoveryContact,
	mppDecision,
	type MppDecision,
	PLACEHOLDER_CDP,
	PLACEHOLDER_PAYEE,
} from "./config";
import { createLoggingPlugin } from "./error-logging";
// Before the router is made: it notes what the payment service answers.
import "./payment";

/** Tempo USDC, the token MPP charges in unless MPP_CURRENCY says otherwise. */
const DEFAULT_MPP_CURRENCY = "0x20c000000000000000000000b9537d11c60e8b50";

function applyMppDefaults(): MppDecision {
	// The router's env check asks for a currency whenever MPP_SECRET_KEY is set,
	// even when MPP stays off below.
	if (process.env.MPP_SECRET_KEY?.trim()) process.env.MPP_CURRENCY ??= DEFAULT_MPP_CURRENCY;
	const decision = mppDecision(process.env);
	if (!decision.enabled && process.env.MPP_SECRET_KEY?.trim()) {
		console.warn(`[agentcash] MPP is off: ${decision.reason}`);
	}
	return decision;
}

/**
 * Mutate process.env (not a copy) so everything that reads it afterwards,
 * routerConfigFromEnv included, sees the values. Unknown env keys are often missing
 * from `{ ...process.env }` snapshots in the server bundle.
 */
function ensureBuildPlaceholders(): void {
	if (!process.env.EVM_PAYEE_ADDRESS?.trim()) {
		process.env.EVM_PAYEE_ADDRESS = PLACEHOLDER_PAYEE;
	}
	if (!process.env.CDP_API_KEY_ID?.trim() || !process.env.CDP_API_KEY_SECRET?.trim()) {
		process.env.CDP_API_KEY_ID = process.env.CDP_API_KEY_ID?.trim() || PLACEHOLDER_CDP;
		process.env.CDP_API_KEY_SECRET =
			process.env.CDP_API_KEY_SECRET?.trim() || PLACEHOLDER_CDP;
	}
	if (
		!process.env.BASE_URL?.trim() &&
		!process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim() &&
		!process.env.VERCEL_URL?.trim()
	) {
		process.env.BASE_URL =
			process.env.PUBLIC_APP_ORIGIN?.trim() || "http://localhost:3000";
	}
}

/** True when real (non-placeholder) payment credentials are present. */
export function isAgentCashConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
	return agentCashConfigured(env);
}

const loggingPlugin = createLoggingPlugin();

function buildRouter(): ServiceRouter {
	ensureBuildPlaceholders();
	const mpp = applyMppDefaults();
	const contact = discoveryContact(process.env);

	const base = routerConfigFromEnv({
		title: "Action Editor Video API",
		description:
			"Pay-per-call video rendering on x402/MPP: watermarked staging, production at $0.10/min, frame stills for QC.",
		...(contact ? { contact } : {}),
		// x402 is always served (placeholder CDP keys keep the build working);
		// MPP only with a real secret (mppDecision).
		protocols: mpp.enabled ? ["x402", "mpp"] : ["x402"],
		guidance:
			"Action Editor Video API. Discovery: GET /openapi.json, GET /llms.txt, GET /.well-known/x402 (also under /api/agent/). " +
			"Edit JSON docs (construct from scratch — slideshows, trim/clip source video, captions, overlays, html text): " +
			"https://shotstack.io/docs/api/ (Edit API schema), " +
			"https://shotstack.io/docs/guide/getting-started/hello-world-using-curl/ (minimal render), " +
			"https://shotstack.io/docs/guide/architecting-an-application/editing/ (timeline, clips, assets), " +
			"https://github.com/shotstack/json-examples (worked JSON examples). " +
			"Prefer html text with padding on vertical (9:16) videos; title assets often clip. " +
			"Workflow: (1) Author edit JSON per those docs. " +
			"(2) POST /api/agent/shotstack/render/stage (SIWX) free watermarked test. " +
			"(3) GET /api/agent/shotstack/render/{id} until done; optionally POST /api/agent/shotstack/render/{id}/frames (SIWX, free stills) or POST /api/agent/shotstack/frames { render_id, times } for production stills at $0.002/frame. " +
			"(4) POST /api/agent/shotstack/render for production at $0.10/min USDC of the edit's own timeline (latest clip start + length; numeric lengths or \"end\", at most 1 hour, up to 1080p), billed by the second, rounded to $0.001. " +
			"Pay USDC via x402/MPP. This is the only paid ShotStack path — subscriptions do not include render minutes.",
		serviceName: "ActionEditor",
		tags: ["video", "slideshow", "frames", "render"],
		plugin: loggingPlugin,
	});

	return createRouter({
		...base,
		basePath: "api/agent",
	});
}

export const router = buildRouter();
