import { isNotFound, isRedirect, createFileRoute } from "@tanstack/react-router";
import { fromCrossJSON, toCrossJSON } from "seroval";
import { serverActionModules } from "virtual:server-actions";
import { runServerAction } from "@/src/web/cache";
import { requestPublicHost } from "@/lib/auth/request-host";

/**
 * Runs a function from a `"use server"` file for the browser (see
 * src/web/vite-use-server.ts for the whole arrangement, which lasts until
 * these functions become server functions of their own).
 *
 * Only an exported async function of a file that starts with "use server" can
 * be called, and only from a page of the same site: a request from another
 * origin is refused. Who may do what is checked inside each function.
 */

type Action = (...args: unknown[]) => Promise<unknown>;

/**
 * The only caller is this site's own pages (src/web/server-actions.client.ts, a fetch
 * from the browser). A browser names the page's origin on every POST (`Origin`), or at
 * least says where the request came from (`Sec-Fetch-Site`); a request with neither is not
 * one of our pages and is refused. The host compared with is the request's own (see
 * lib/auth/request-host.ts), not a forwarded host a client could send.
 */
function sameOrigin(request: Request): boolean {
	const origin = request.headers.get("origin");
	if (origin) {
		try {
			return new URL(origin).host === requestPublicHost(request);
		} catch {
			return false;
		}
	}
	const site = request.headers.get("sec-fetch-site");
	if (site) return site === "same-origin";
	return false;
}

function reply(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(toCrossJSON(body)), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export const Route = createFileRoute("/api/server-action")({
	server: {
		handlers: {
			POST: async ({ request }) => {
				if (!sameOrigin(request)) return reply({ ok: false, error: "Forbidden" }, 403);

				let action: Action | undefined;
				let args: unknown[];
				try {
					const body = await request.formData();
					const { moduleId, name } = JSON.parse(String(body.get("__action")));
					const load = (serverActionModules as Record<string, () => Promise<Record<string, unknown>>>)[moduleId];
					const candidate = load ? (await load())[name] : undefined;
					if (typeof candidate === "function") action = candidate as Action;

					const plain = fromCrossJSON(JSON.parse(String(body.get("__args"))), { refs: new Map() }) as unknown[];
					args = plain.map((arg) => {
						const index = (arg as { $form?: number } | null)?.$form;
						if (typeof index !== "number") return arg;
						const form = new FormData();
						const prefix = `${index}:`;
						for (const [key, value] of body.entries()) {
							if (key.startsWith(prefix)) form.append(key.slice(prefix.length), value);
						}
						return form;
					});
				} catch {
					return reply({ ok: false, error: "Bad request" }, 400);
				}
				if (!action) return reply({ ok: false, error: "Unknown action" }, 404);

				try {
					const run = action;
					const { value, refresh } = await runServerAction(() => run(...args));
					return reply({ ok: true, value, refresh });
				} catch (err) {
					if (isRedirect(err)) {
						return reply({ ok: false, redirect: String(err.options.href ?? err.headers.get("location") ?? "/") });
					}
					if (isNotFound(err)) return reply({ ok: false, notFound: true });
					console.error("[server-action] failed", err);
					// The cause stays in the server log.
					const message =
						process.env.NODE_ENV === "production"
							? "An error occurred in a server action. The details are in the server log."
							: err instanceof Error
								? err.message
								: String(err);
					return reply({ ok: false, error: message }, 500);
				}
			},
		},
	},
});
