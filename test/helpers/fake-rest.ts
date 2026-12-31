/**
 * The tables of ./fake-tables.ts behind the addresses the Supabase client calls (/rest/v1/<table>),
 * for code that makes its own client: a route, or a whole server run beside it. Knows eq, neq, is, not is null,
 * like, ilike, or, in, gt(e), lt(e), order, limit, offset, one row, counts and upserts. Of columns named plainly it
 * answers those alone. A database function (/rest/v1/rpc/<name>) is the one in the tables' `rpc`.
 */
import type { FakeTables } from "./fake-tables";

const OPS = ["eq", "neq", "is", "in", "gt", "gte", "lt", "lte", "like", "ilike"];

export async function fakeRest(db: FakeTables, request: Request): Promise<Response> {
	const url = new URL(request.url);
	const [, called] = url.pathname.match(/\/rest\/v1\/rpc\/([a-z0-9_]+)$/) ?? [];
	if (called) {
		const { data, error } = await db.client.rpc(called, JSON.parse((await request.text()) || "{}"));
		return error ? Response.json(error, { status: 400 }) : Response.json(data);
	}
	const [, table] = url.pathname.match(/\/rest\/v1\/([a-z0-9_]+)$/) ?? [];
	if (!table) return Response.json({ message: `not found: ${url.pathname}` }, { status: 404 });
	db.tables[table] ??= [];
	const body = request.method === "GET" || request.method === "HEAD" ? null : JSON.parse((await request.text()) || "null");
	const prefer = request.headers.get("prefer") ?? "";
	const from = db.client.from(table);
	const back = prefer.includes("return=representation");
	const counted = prefer.includes("count=") ? { count: "exact", head: request.method === "HEAD" } : undefined;
	const merge = prefer.includes("resolution=") ? { onConflict: url.searchParams.get("on_conflict") ?? undefined, ignoreDuplicates: prefer.includes("ignore-duplicates") } : null;
	let q = request.method === "POST" ? (merge ? from.upsert(body, merge) : from.insert(body)) : request.method === "PATCH" ? from.update(body) : request.method === "DELETE" ? from.delete() : from.select(url.searchParams.get("select") ?? "*", counted);
	if (back) q = q.select(url.searchParams.get("select") ?? "*");
	/** A filter's text as the column holds it: a number where the column's values are numbers. */
	const typed = (column: string, v: string) =>
		v === "null" ? null : v === "true" ? true : v === "false" ? false : typeof db.tables[table].find((row) => row[column] != null)?.[column] === "number" ? Number(v) : v;
	const most = url.searchParams.get("limit");
	for (const [key, value] of url.searchParams) {
		if (["select", "columns", "limit", "on_conflict"].includes(key)) continue;
		if (key === "offset") q = q.range(Number(value), Number(value) + Number(most ?? Number.POSITIVE_INFINITY) - 1);
		else if (key === "or") q = q.or(value.slice(1, -1));
		else if (value === "not.is.null") q = q.not(key, "is", null);
		else if (/^not\.like\.[^%]*%$/.test(value)) q = q.not(key, "like", value.slice("not.like.".length));
		else if (key === "order") {
			const [col, dir] = value.split(",")[0].split(".");
			q = q.order(col, { ascending: dir !== "desc" });
		} else {
			const [op, ...rest] = value.split(".");
			if (!OPS.includes(op)) throw new Error(`fake-rest: unsupported ${key}=${value}`);
			const given = rest.join(".");
			q = op === "in" ? q.in(key, given.slice(1, -1).split(",").map((v) => typed(key, v.replace(/^"|"$/g, "")))) : q[op](key, op.endsWith("like") ? given : typed(key, given));
		}
	}
	if (most !== null && !url.searchParams.has("offset")) q = q.limit(Number(most));
	const { data, error, count } = await q;
	if (error) return Response.json(error, { status: 409 });
	const columns = url.searchParams.get("select")?.replaceAll(" ", "") ?? "";
	const named = /^[a-z0-9_,]+$/.test(columns) ? columns.split(",") : null;
	const rows = (Array.isArray(data) ? data : data ? [data] : []).map((row) => (named ? Object.fromEntries(named.filter((col) => col in row).map((col) => [col, row[col]])) : row));
	const headers = { "content-type": "application/json", "content-range": `0-${rows.length}/${count ?? rows.length}` };
	if (request.method === "HEAD") return new Response(null, { status: 200, headers });
	if (request.headers.get("accept")?.includes("pgrst.object")) {
		return rows.length === 1 ? new Response(JSON.stringify(rows[0]), { headers }) : Response.json({ code: "PGRST116", message: `${rows.length} rows`, details: `The result contains ${rows.length} rows` }, { status: 406 });
	}
	return new Response(body && !back ? null : JSON.stringify(rows), { status: request.method === "POST" ? 201 : body && !back ? 204 : 200, headers });
}
