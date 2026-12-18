/**
 * Runs a route handler file (app/**\/route.ts: `export async function
 * GET(request, { params })`, the shape Next.js gave them) as a TanStack Start
 * server route. The files under src/routes that call this are written by
 * scripts/tanstack/generate-server-routes.mjs.
 */
import { AppRequest } from "./http";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
type RouteHandler = (request: AppRequest, ctx: { params: Promise<Record<string, unknown>> }) => Response | Promise<Response>;
type RouteModule = Partial<Record<Method, RouteHandler>>;
/** A handler file's exports, before they are read as handlers by method. */
type AnyRouteModule = Record<string, unknown>;
type StartHandler = (ctx: { request: Request; params: Record<string, string | undefined> }) => Promise<Response>;

type Options = {
	/** The name of a catch-all segment (`[...slug]`): the handler gets its parts, as an array. */
	splat?: string;
};

export function appRoute(
	load: () => Promise<AnyRouteModule>,
	methods: readonly Method[],
	options: Options = {},
): Record<string, StartHandler> {
	const run = (method: Method): StartHandler => async ({ request, params }) => {
		const mod = (await load()) as RouteModule;
		const handler = mod[method];
		if (!handler) return new Response(null, { status: 405 });
		return handler(new AppRequest(request), { params: Promise.resolve(nextParams(params, options)) });
	};

	const handlers: Record<string, StartHandler> = {};
	for (const method of methods) handlers[method] = run(method);

	// HEAD is answered from GET when a route has no HEAD of its own.
	if (handlers.GET && !handlers.HEAD) {
		handlers.HEAD = async (ctx) => {
			const response = await run("GET")({
				...ctx,
				request: new Request(ctx.request.url, { method: "GET", headers: ctx.request.headers }),
			});
			return new Response(null, { status: response.status, headers: response.headers });
		};
	}
	// OPTIONS is answered here, and so is a method the file does not export
	// (405). Without these Start would go on to render a page for the address.
	const allow = [...new Set([...Object.keys(handlers), "OPTIONS"])].join(", ");
	if (!handlers.OPTIONS) {
		handlers.OPTIONS = async () => new Response(null, { status: 204, headers: { allow } });
	}
	for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
		handlers[method] ??= async () => new Response(null, { status: 405, headers: { allow } });
	}
	return handlers;
}

function nextParams(params: Record<string, string | undefined>, options: Options): Record<string, unknown> {
	const { _splat, ...rest } = params;
	const out: Record<string, unknown> = { ...rest };
	if (options.splat) {
		out[options.splat] = _splat ? _splat.split("/").filter(Boolean) : undefined;
	}
	return out;
}
