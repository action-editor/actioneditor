/**
 * A route of the site, called as a signed-in person (or as nobody, with headers of its own) over a
 * database held in memory. The database is played as PostgREST answers it (eq and in filters, one
 * object for .single(), PATCH and POST writes), and the handler is answered inside Start's request
 * scope, where it reads its cookies.
 */
import assert from "node:assert/strict";
import { AppRequest } from "../../src/web/http";

export const TEST_SUPABASE_URL = "https://sb.test";

export type DbRow = Record<string, unknown>;
export type Asked = { url: URL; method: string; body: Record<string, unknown> | null };

/** A column, or a value inside a json one (`args->stamp->>instance`). */
const valueAt = (row: DbRow, path: string): unknown => path.split(/->>?/).reduce<unknown>((value, key) => (value as DbRow | null | undefined)?.[key], row);

/** The tables a route reads and writes. Answers what was asked, in order; any other host fails the test. */
export function restDatabase(tables: Record<string, DbRow[]>): Asked[] {
	const asked: Asked[] = [];
	let made = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		assert.equal(url.origin, TEST_SUPABASE_URL, `unexpected request to ${url.host}`);
		const method = (init?.method ?? "GET").toUpperCase();
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as DbRow) : null;
		asked.push({ url, method, body });
		const table = url.pathname.replace("/rest/v1/", "");
		let hit = (tables[table] ?? []).filter((r) =>
			[...url.searchParams].every(([key, raw]) => {
				if (raw.startsWith("eq.")) return String(valueAt(r, key)) === raw.slice(3);
				if (raw.startsWith("neq.")) return String(valueAt(r, key)) !== raw.slice(4);
				if (raw.startsWith("in.(")) return raw.slice(4, -1).split(",").map((v) => v.replace(/^"|"$/g, "")).includes(String(valueAt(r, key)));
				return true;
			}),
		);
		if (method === "PATCH" && body) for (const r of hit) Object.assign(r, body);
		if (method === "POST" && body && !table.startsWith("rpc/")) {
			hit = [{ id: `made-${++made}`, ...body }];
			tables[table] = [...(tables[table] ?? []), ...hit];
		}
		// Only the columns asked for, when they are plain names.
		const columns = url.searchParams.get("select")?.replaceAll(" ", "") ?? "*";
		if (/^[a-z_0-9,]+$/.test(columns)) {
			const names = columns.split(",");
			hit = hit.map((r) => Object.fromEntries(names.filter((name) => name in r).map((name) => [name, r[name]])));
		}
		const single = new Headers(init?.headers).get("accept")?.includes("vnd.pgrst.object");
		const reply = (status: number, answer: unknown) => new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
		if (single && hit.length !== 1) return reply(406, { code: "PGRST116", message: "no row", details: `The result contains ${hit.length} rows`, hint: null });
		return reply(200, single ? hit[0] : hit);
	}) as typeof fetch;
	return asked;
}

export type RouteHandler = (request: AppRequest, context: { params: Promise<never> }) => Promise<Response>;

export async function callRoute(
	handler: unknown,
	path: string,
	/** `userId`: who the browser is signed in as; left out, no session cookie is sent. */
	init: { userId?: string; headers?: Record<string, string>; method?: string; body?: unknown; params?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
	const { signSessionCookie, SESSION_COOKIE } = await import("../../lib/ghl/sso");
	const { createServerEntry } = await import("@tanstack/react-start/server");
	const request = new AppRequest(`https://app.test${path}`, {
		method: init.method ?? "GET",
		headers: {
			...(init.userId ? { cookie: `${SESSION_COOKIE}=${signSessionCookie(init.userId)}` } : {}),
			"content-type": "application/json",
			...init.headers,
		},
		...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
	});
	const params = Promise.resolve(init.params ?? {}) as Promise<never>;
	const res = await createServerEntry({ fetch: () => (handler as RouteHandler)(request, { params }) }).fetch(request);
	return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}
