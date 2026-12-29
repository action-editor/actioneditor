/**
 * The tables of ./fake-tables.ts behind the addresses the Supabase client calls (/rest/v1/<table>),
 * for code that makes its own client: a route, or a whole server run beside it. Knows eq, neq, is,
 * in, gt(e), lt(e), order, limit, one row, and counts.
 */
import type { FakeTables } from "./fake-tables";

const OPS = ["eq", "neq", "is", "in", "gt", "gte", "lt", "lte"];
const typed = (v: string) => (v === "null" ? null : v === "true" ? true : v === "false" ? false : v);

export async function fakeRest(db: FakeTables, request: Request): Promise<Response> {
	const url = new URL(request.url);
	const [, table] = url.pathname.match(/\/rest\/v1\/([a-z0-9_]+)$/) ?? [];
	if (!table) return Response.json({ message: `not found: ${url.pathname}` }, { status: 404 });
	db.tables[table] ??= [];
	const body = request.method === "GET" || request.method === "HEAD" ? null : JSON.parse((await request.text()) || "null");
	const prefer = request.headers.get("prefer") ?? "";
	const from = db.client.from(table);
	const back = prefer.includes("return=representation");
	const counted = prefer.includes("count=") ? { count: "exact", head: request.method === "HEAD" } : undefined;
	let q = request.method === "POST" ? from.insert(body) : request.method === "PATCH" ? from.update(body) : request.method === "DELETE" ? from.delete() : from.select("*", counted);
	if (body && back) q = q.select();
	for (const [key, value] of url.searchParams) {
		if (key === "select" || key === "columns" || key === "offset" || key === "or") continue;
		if (key === "limit") q = q.limit(Number(value));
		else if (key === "order") {
			const [col, dir] = value.split(",")[0].split(".");
			q = q.order(col, { ascending: dir !== "desc" });
		} else {
			const [op, ...rest] = value.split(".");
			if (!OPS.includes(op)) continue;
			const given = rest.join(".");
			q = op === "in" ? q.in(key, given.slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, ""))) : q[op](key, typed(given));
		}
	}
	const { data, error, count } = await q;
	if (error) return Response.json(error, { status: 409 });
	const rows = Array.isArray(data) ? data : data ? [data] : [];
	const headers = { "content-type": "application/json", "content-range": `0-${rows.length}/${count ?? rows.length}` };
	if (request.method === "HEAD") return new Response(null, { status: 200, headers });
	if (request.headers.get("accept")?.includes("pgrst.object")) {
		return rows.length === 1 ? new Response(JSON.stringify(rows[0]), { headers }) : Response.json({ code: "PGRST116", message: `${rows.length} rows`, details: `The result contains ${rows.length} rows` }, { status: 406 });
	}
	return new Response(body && !back ? null : JSON.stringify(rows), { status: request.method === "POST" ? 201 : body && !back ? 204 : 200, headers });
}
