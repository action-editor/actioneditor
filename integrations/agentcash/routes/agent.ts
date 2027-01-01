/**
 * The AgentCash API at /api/agent/*: discovery (openapi.json, llms.txt, health, .well-known/x402)
 * stays open so agents can probe; paid routes answer 503 until the payee and CDP keys are set.
 * Mounted by app/api/agent/[[...route]]/route.ts. Root aliases for discovery are rewrites in
 * src/site-rules.ts.
 */
import "../register-routes";
import { nextHandlers } from "@agentcash/router/next";
import { appOrigin } from "@/lib/site/app-origin";
import { NOTHING_SOLD, published, type PublishedAt } from "../published";
import { isAgentCashConfigured, router } from "../router";
import { beforePayment, runsOnOffer } from "../run-routes";

const handlers = nextHandlers(router);

const DISCOVERY_CACHE_CONTROL =
	"public, s-maxage=300, stale-while-revalidate=3600";
/** The documents by path, address and prices. Their text, not the answer: on Cloudflare's runtime a request cannot use one that another request made. */
const discoveryMemo = new Map<string, { text: string; status: number; headers: Headers }>();

function isDocument(path: string): boolean {
	return (
		path.endsWith("/openapi.json") ||
		path.endsWith("/llms.txt") ||
		path.endsWith("/.well-known/x402")
	);
}

/** An answer of the router's as this site publishes it. */
async function asPublished(res: Response, path: string, at: PublishedAt): Promise<Response> {
	return new Response(published(path, await res.text(), at), {
		status: res.status,
		statusText: res.statusText,
		headers: res.headers,
	});
}

async function withConfigGate(
	method: keyof typeof handlers,
	request: Request,
): Promise<Response> {
	const path = new URL(request.url).pathname;
	// Discovery + health remain available so agents can probe before env is wired.
	const isDiscovery = isDocument(path) || path.endsWith("/health");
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
	const res = await handlers[method](request);
	// There is no such route: the answer, JSON whatever was asked for, says where the documents are.
	const lost = res.status === 404 && (await res.clone().json().catch(() => null))?.code === "route_not_found";
	return lost ? asPublished(res, "", { origin: appOrigin({ request }), ...NOTHING_SOLD }) : res;
}

export async function GET(request: Request) {
	const path = new URL(request.url).pathname;
	if (!isDocument(path) && !path.endsWith("/health")) return withConfigGate("GET", request);
	const at: PublishedAt = { origin: appOrigin({ request }), ...(isDocument(path) ? await runsOnOffer() : NOTHING_SOLD) };
	const key = JSON.stringify([path, at]);
	let kept = discoveryMemo.get(key);
	if (!kept) {
		const made = await withConfigGate("GET", request);
		// An error is this reader's alone: the next one may get an answer.
		if (!made.ok) return made;
		const res = isDocument(path) ? await asPublished(made, path, at) : made;
		kept = { text: await res.text(), status: res.status, headers: new Headers(res.headers) };
		kept.headers.set("Cache-Control", DISCOVERY_CACHE_CONTROL);
		// A site that nothing names is asked at any host name: they are not all kept.
		if (discoveryMemo.size >= 20) discoveryMemo.clear();
		discoveryMemo.set(key, kept);
	}
	return new Response(kept.text, kept);
}
export async function POST(request: Request) {
	const asked = isAgentCashConfigured() ? await beforePayment(request) : request;
	return asked instanceof Response ? asked : withConfigGate("POST", asked);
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
