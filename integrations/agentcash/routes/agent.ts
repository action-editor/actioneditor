/**
 * The AgentCash API at /api/agent/*: discovery (openapi.json, llms.txt, health, .well-known/x402)
 * stays open so agents can probe; paid routes answer 503 until the payee and CDP keys are set.
 * Mounted by app/api/agent/[[...route]]/route.ts. Root aliases for discovery are rewrites in
 * src/site-rules.ts.
 */
import "../register-routes";
import { isAgentCashConfigured, router } from "../router";
import { nextHandlers } from "@agentcash/router/next";

const handlers = nextHandlers(router);

const DISCOVERY_CACHE_CONTROL =
	"public, s-maxage=300, stale-while-revalidate=3600";
/** The documents by path. Their text, not the answer: on Cloudflare's runtime a request cannot use one that another request made. */
const discoveryMemo = new Map<string, { text: string; status: number; headers: Headers }>();

function isDiscoveryPath(path: string): boolean {
	return (
		path.endsWith("/openapi.json") ||
		path.endsWith("/llms.txt") ||
		path.endsWith("/health") ||
		path.endsWith("/.well-known/x402")
	);
}

async function withConfigGate(
	method: keyof typeof handlers,
	request: Request,
): Promise<Response> {
	const url = new URL(request.url);
	const path = url.pathname;
	// Discovery + health remain available so agents can probe before env is wired.
	const isDiscovery = isDiscoveryPath(path);
	if (!isDiscovery && !isAgentCashConfigured()) {
		return Response.json(
			{
				error:
					"AgentCash is not configured. Set EVM_PAYEE_ADDRESS, CDP_API_KEY_ID, and CDP_API_KEY_SECRET.",
				discovery: {
					openapi: "/api/agent/openapi.json",
					llms: "/api/agent/llms.txt",
				},
			},
			{ status: 503 },
		);
	}
	return handlers[method](request);
}

export async function GET(request: Request) {
	const path = new URL(request.url).pathname;
	if (isDiscoveryPath(path)) {
		let kept = discoveryMemo.get(path);
		if (!kept) {
			const res = await withConfigGate("GET", request);
			kept = { text: await res.text(), status: res.status, headers: new Headers(res.headers) };
			kept.headers.set("Cache-Control", DISCOVERY_CACHE_CONTROL);
			discoveryMemo.set(path, kept);
		}
		return new Response(kept.text, kept);
	}
	return withConfigGate("GET", request);
}
export async function POST(request: Request) {
	return withConfigGate("POST", request);
}
export async function PUT(request: Request) {
	return withConfigGate("PUT", request);
}
export async function PATCH(request: Request) {
	return withConfigGate("PATCH", request);
}
export async function DELETE(request: Request) {
	return withConfigGate("DELETE", request);
}
