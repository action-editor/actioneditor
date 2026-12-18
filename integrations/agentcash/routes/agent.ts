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
const discoveryMemo = new Map<string, Response>();

function isDiscoveryPath(path: string): boolean {
	return (
		path.endsWith("/openapi.json") ||
		path.endsWith("/llms.txt") ||
		path.endsWith("/health") ||
		path.endsWith("/.well-known/x402")
	);
}

function withDiscoveryCache(res: Response): Response {
	const headers = new Headers(res.headers);
	headers.set("Cache-Control", DISCOVERY_CACHE_CONTROL);
	return new Response(res.body, {
		status: res.status,
		statusText: res.statusText,
		headers,
	});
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
		const cached = discoveryMemo.get(path);
		if (cached) return cached.clone();
		const res = withDiscoveryCache(await withConfigGate("GET", request));
		discoveryMemo.set(path, res.clone());
		return res;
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
